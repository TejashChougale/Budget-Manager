import { computeBucketBalances, getEntryBucketDeltaBigInt } from '../../domain/balances.js';
import { EXPENSE_CATEGORIES, INCOME_SOURCES } from '../../domain/constants.js';
import { isValidCivilDate } from '../../domain/dates.js';
import { findFixedInstanceById } from '../../domain/fixedExpenses.js';
import { formatPaiseINR, parseINRToPaise, toSafePaiseNumber } from '../../domain/money.js';
import { advancePeriodsWithRollover, getActivePeriod } from '../../domain/periods.js';
import { deriveSplitRecordState } from '../../domain/splits.js';
import { buildDuplicateEntryDraft, isEntryDuplicable } from '../../domain/validation.js';
import { playNonBlockingModalExit } from '../animate.js';
import { el, showToast } from '../dom.js';
import {
  BUCKET_LABELS,
  CATEGORY_LABELS,
  INCOME_SOURCE_LABELS,
  paiseToEditableString,
} from '../formatters.js';
import { createIcon } from '../icons.js';

const ADJUSTMENT_REASON_LABELS = Object.freeze({
  opening_balance: 'Opening Balance',
  reconciliation: 'Reconciliation',
  correction: 'Correction',
});

const CREATE_MODES = new Set(['expense', 'income', 'transfer']);

function resolveInitialCreateMode(mode, entryType) {
  if (CREATE_MODES.has(mode)) return mode;
  if (mode === 'create' && CREATE_MODES.has(entryType)) return entryType;
  return 'expense';
}

let activeModalCleanup = null;

function resolveTransferKind(fromBucket, toBucket) {
  if (fromBucket === toBucket) return null;
  if (toBucket === 'savings') return 'save';
  if (fromBucket === 'savings') return 'withdraw_savings';
  return 'internal';
}

function getFocusableModalElements(container) {
  if (!container) return [];
  const candidates = Array.from(
    container.querySelectorAll(
      'button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
    )
  );
  return candidates.filter((node) => {
    if (node.hidden || node.closest('[hidden]') || node.getAttribute('aria-hidden') === 'true') {
      return false;
    }
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' && node.isConnected) {
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') {
        return false;
      }
    }
    return true;
  });
}

function findFallbackMainTarget(originContext) {
  const mainEl = document.getElementById('app-main');
  if (!mainEl) return null;

  if (originContext?.entryId) {
    const escapedId =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(originContext.entryId)
        : String(originContext.entryId).replace(/"/g, '\\"');
    const rowEl = mainEl.querySelector(`.tx-row--history[data-entry-id="${escapedId}"]`);
    if (rowEl) {
      if (originContext.historyAction) {
        const matchingBtn = rowEl.querySelector(
          `button[data-history-action="${originContext.historyAction}"]`
        );
        if (matchingBtn && !matchingBtn.disabled) return matchingBtn;
      }
      const firstRowBtn = rowEl.querySelector('.tx-actions button:not([disabled])');
      if (firstRowBtn) return firstRowBtn;
    }
  }

  const target =
    mainEl.querySelector('.history-layout input[type="search"]:not([disabled])') ||
    mainEl.querySelector('.empty-state button:not([disabled])') ||
    mainEl.querySelector('.recent-card .tx-row--interactive') ||
    mainEl.querySelector(
      'button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
    );
  if (target) return target;
  if (!mainEl.hasAttribute('tabindex')) {
    mainEl.setAttribute('tabindex', '-1');
  }
  return mainEl;
}

/**
 * Opens an accessible modal for adding, editing, or duplicating Income, Expense (with optional Lent/Split),
 * Transfer, Refund/Repayment (edit-only), Fixed Expense payment (edit-only), or Adjustment (edit-only).
 * Enforces all store & domain validations cleanly.
 *
 * @param {object} store
 * @param {{
 *   mode?: 'income' | 'expense' | 'transfer' | 'create',
 *   entryType?: 'income' | 'expense' | 'transfer' | null,
 *   editingEntry?: object | null,
 *   duplicatingEntry?: object | null,
 *   sourceButton?: HTMLElement | null
 * }} opts
 */
export function openEntryModal(
  store,
  {
    mode = 'expense',
    entryType = null,
    editingEntry = null,
    duplicatingEntry = null,
    sourceButton = null,
  } = {}
) {
  const modalRoot = document.getElementById('modal-root');
  if (!modalRoot) return;

  if (typeof activeModalCleanup === 'function') {
    activeModalCleanup({ restoreFocus: false });
  }

  if (editingEntry && duplicatingEntry) {
    showToast('Cannot edit and duplicate a transaction at the same time.', 'danger');
    return;
  }

  const rawActiveEl =
    typeof document !== 'undefined' &&
    document.activeElement &&
    document.activeElement !== document.body &&
    document.activeElement !== document.documentElement
      ? document.activeElement
      : null;

  const explicitSourceEl =
    sourceButton && sourceButton.isConnected && !sourceButton.closest('[hidden]')
      ? sourceButton
      : null;
  const triggerElement = explicitSourceEl ?? rawActiveEl;

  const originRowEl = triggerElement?.closest?.('.tx-row--history');
  const originContext = {
    element: triggerElement,
    entryId: editingEntry?.id ?? duplicatingEntry?.id ?? originRowEl?.dataset?.entryId ?? null,
    historyAction:
      triggerElement?.dataset?.historyAction ??
      (editingEntry ? 'edit' : duplicatingEntry ? 'duplicate' : null),
  };

  let state = store.getState();
  let activePeriod = getActivePeriod(state);
  if (!activePeriod) {
    showToast('Complete onboarding first.', 'warning');
    return;
  }

  const today = store.getToday();
  const isEdit = Boolean(editingEntry);
  const isDuplicate = Boolean(duplicatingEntry);

  function abortDuplicateOpen(message, tone = 'warning', restoreAfterSync = false) {
    showToast(message, tone);
    if (restoreAfterSync && originContext.element && !originContext.element.isConnected) {
      findFallbackMainTarget(originContext)?.focus?.();
    }
  }

  let duplicateSource = null;
  let duplicateDraft = null;
  if (isDuplicate) {
    const initialSource =
      (state.ledger || []).find((entry) => entry.id === duplicatingEntry?.id) ?? null;
    if (!initialSource) {
      abortDuplicateOpen('Transaction no longer exists and cannot be duplicated.');
      return;
    }

    const initialEligibility = isEntryDuplicable(initialSource, state);
    if (!initialEligibility.duplicable) {
      abortDuplicateOpen(initialEligibility.reason || 'This transaction cannot be duplicated.');
      return;
    }

    let periodSynced = false;
    if (activePeriod.endDate < today && typeof store.syncPeriodsToDate === 'function') {
      try {
        store.syncPeriodsToDate(today);
        periodSynced = true;
        state = store.getState();
        activePeriod = getActivePeriod(state);
      } catch (err) {
        abortDuplicateOpen(err?.message || 'Unable to advance expired period.', 'danger');
        return;
      }
      if (!activePeriod) {
        abortDuplicateOpen('Complete onboarding first.', 'warning', periodSynced);
        return;
      }
    }

    duplicateSource = periodSynced
      ? (state.ledger || []).find((entry) => entry.id === duplicatingEntry.id) ?? null
      : initialSource;
    if (!duplicateSource) {
      abortDuplicateOpen('Transaction no longer exists and cannot be duplicated.', 'warning', periodSynced);
      return;
    }

    const eligibility = isEntryDuplicable(duplicateSource, state);
    if (!eligibility.duplicable) {
      abortDuplicateOpen(
        eligibility.reason || 'This transaction cannot be duplicated.',
        'warning',
        periodSynced
      );
      return;
    }

    try {
      duplicateDraft = buildDuplicateEntryDraft(duplicateSource, {
        state,
        activePeriod,
        today,
      });
    } catch (err) {
      abortDuplicateOpen(
        err?.message || 'Unable to prepare duplicate transaction.',
        'danger',
        periodSynced
      );
      return;
    }
  }

  const balances = store.getBalances();

  const prefillEntry = isEdit ? editingEntry : isDuplicate ? duplicateDraft : null;
  const hasPrefill = Boolean(prefillEntry);

  const existingSplit = isEdit
    ? (state.splitRecords || []).find((s) => s.sourceEntryId === editingEntry.id) ?? null
    : isDuplicate && duplicateDraft?.split
      ? { friendName: duplicateDraft.split.friendName, owedPaise: duplicateDraft.split.owedPaise }
      : null;
  const derivedSplit =
    isEdit && existingSplit
      ? deriveSplitRecordState(existingSplit, state.ledger || [])
      : null;
  const linkedRefunds = isEdit
    ? (state.ledger || []).filter((e) => e.type === 'refund' && e.relatedEntryId === editingEntry.id)
    : [];
  const hasLinkedRefunds = linkedRefunds.length > 0;
  const earliestLinkedRefundDate = hasLinkedRefunds
    ? linkedRefunds.reduce(
        (minDate, r) => (r.effectiveDate < minDate ? r.effectiveDate : minDate),
        linkedRefunds[0].effectiveDate
      )
    : null;

  const refundOriginalEntry =
    isEdit && editingEntry.type === 'refund' && editingEntry.relatedEntryId
      ? (state.ledger || []).find((e) => e.id === editingEntry.relatedEntryId) ?? null
      : null;
  const fixedInstance =
    isEdit && editingEntry.type === 'fixed_expense' && editingEntry.instanceId
      ? findFixedInstanceById(state, editingEntry.instanceId)
      : null;

  const isSpecialEdit =
    isEdit &&
    (editingEntry.type === 'refund' ||
      editingEntry.type === 'fixed_expense' ||
      editingEntry.type === 'adjustment');

  let activeMode = hasPrefill
    ? prefillEntry.type === 'allowance' || prefillEntry.type === 'income'
      ? 'income'
      : prefillEntry.type === 'transfer'
        ? 'transfer'
        : prefillEntry.type === 'refund' ||
            prefillEntry.type === 'fixed_expense' ||
            prefillEntry.type === 'adjustment'
          ? prefillEntry.type
          : 'expense'
    : resolveInitialCreateMode(mode, entryType);

  let pendingNegativeConfirm = false;

  const errorBox = el('div', { className: 'form-error', role: 'alert', hidden: true });
  const negativeWarningBox = el('div', { className: 'confirm-box', hidden: true });

  const dateMin =
    isEdit && editingEntry.type === 'refund' && editingEntry.relatedEffectiveDate
      ? editingEntry.relatedEffectiveDate > activePeriod.startDate
        ? editingEntry.relatedEffectiveDate
        : activePeriod.startDate
      : activePeriod.startDate;
  const dateMax =
    earliestLinkedRefundDate && earliestLinkedRefundDate < today
      ? earliestLinkedRefundDate
      : today;

  const amountInput = el('input', {
    id: 'entry-amount',
    type: 'text',
    inputMode: 'decimal',
    placeholder: 'e.g. 120 or 1,200.50',
    value: hasPrefill ? paiseToEditableString(prefillEntry.amountPaise) : '',
    required: true,
  });

  const dateInput = el('input', {
    id: 'entry-date',
    type: 'date',
    min: dateMin,
    max: dateMax,
    value: isEdit ? editingEntry.effectiveDate : today,
    required: true,
  });

  const noteInput = el('input', {
    id: 'entry-note',
    type: 'text',
    maxLength: 140,
    placeholder: 'Optional note (e.g. Canteen lunch)',
    value: hasPrefill ? prefillEntry.note || '' : '',
  });

  // Income fields
  const incomeKindSelect = el(
    'select',
    { id: 'entry-income-kind', disabled: isDuplicate },
    el('option', { value: 'allowance', selected: hasPrefill && prefillEntry.type === 'allowance' }, 'Monthly Allowance'),
    el('option', { value: 'income', selected: !hasPrefill || prefillEntry.type === 'income' }, 'Extra Income')
  );
  const incomeSourceSelect = el('select', { id: 'entry-income-source' });
  for (const src of INCOME_SOURCES) {
    incomeSourceSelect.appendChild(
      el('option', { value: src, selected: hasPrefill && prefillEntry.source === src }, INCOME_SOURCE_LABELS[src])
    );
  }
  const incomeBucketSelect = el(
    'select',
    { id: 'entry-income-bucket' },
    el('option', { value: 'upi', selected: hasPrefill ? prefillEntry.bucket === 'upi' : true }, 'UPI'),
    el('option', { value: 'cash', selected: hasPrefill && prefillEntry.bucket === 'cash' }, 'Cash')
  );

  // Expense fields + Lent / Split with Friend
  const expenseBucketSelect = el(
    'select',
    { id: 'entry-expense-bucket' },
    el(
      'option',
      { value: 'upi', selected: (hasPrefill ? prefillEntry.bucket : state.settings.defaultSpendBucket) === 'upi' },
      'UPI'
    ),
    el(
      'option',
      { value: 'cash', selected: (hasPrefill ? prefillEntry.bucket : state.settings.defaultSpendBucket) === 'cash' },
      'Cash'
    )
  );
  const expenseCategorySelect = el('select', {
    id: 'entry-expense-category',
    disabled: isEdit && editingEntry.type === 'expense' && hasLinkedRefunds,
  });
  for (const cat of EXPENSE_CATEGORIES) {
    expenseCategorySelect.appendChild(
      el('option', { value: cat, selected: hasPrefill && prefillEntry.category === cat }, CATEGORY_LABELS[cat])
    );
  }

  const splitHasRepayments = Boolean(derivedSplit && derivedSplit.repaidPaise > 0);
  const splitToggle = el('input', {
    id: 'entry-split-toggle',
    type: 'checkbox',
    checked: Boolean(existingSplit),
    disabled: splitHasRepayments,
  });
  const splitFriendInput = el('input', {
    id: 'entry-split-friend',
    type: 'text',
    maxLength: 40,
    placeholder: 'e.g. Aarav',
    value: existingSplit ? existingSplit.friendName : '',
  });
  const splitOwedInput = el('input', {
    id: 'entry-split-owed',
    type: 'text',
    inputMode: 'decimal',
    placeholder: 'Amount owed by friend (₹)',
    value: existingSplit ? paiseToEditableString(existingSplit.owedPaise) : '',
  });
  const splitFieldsWrap = el(
    'div',
    { className: 'split-subcard', hidden: !existingSplit },
    el(
      'div',
      { className: 'form-grid' },
      el('div', { className: 'field' }, el('label', { for: 'entry-split-friend' }, 'Friend Name'), splitFriendInput),
      el('div', { className: 'field' }, el('label', { for: 'entry-split-owed' }, 'Amount Owed (₹)'), splitOwedInput)
    ),
    el(
      'span',
      { className: 'field-hint' },
      splitHasRepayments
        ? `Already repaid: ${formatPaiseINR(derivedSplit.repaidPaise)}. Split cannot be removed and amount owed must remain at least ${formatPaiseINR(derivedSplit.repaidPaise)}.`
        : isDuplicate && existingSplit
          ? 'New split will start open with ₹0 repaid; existing repayments are not copied.'
          : 'Full amount paid leaves your wallet now; use Settle Up in Bills & Splits when repaid.'
    )
  );
  splitToggle.addEventListener('change', () => {
    splitFieldsWrap.hidden = !splitToggle.checked;
  });

  // Refund / Repayment fields (edit-only)
  const refundBucketSelect = el(
    'select',
    { id: 'entry-refund-bucket' },
    el('option', { value: 'upi', selected: isEdit && editingEntry.bucket === 'upi' }, 'UPI'),
    el('option', { value: 'cash', selected: isEdit && editingEntry.bucket === 'cash' }, 'Cash')
  );
  const refundCategorySelect = el('select', { id: 'entry-refund-category', disabled: true });
  for (const cat of EXPENSE_CATEGORIES) {
    refundCategorySelect.appendChild(
      el('option', { value: cat, selected: isEdit && editingEntry.category === cat }, CATEGORY_LABELS[cat])
    );
  }
  const refundCrossWalletHint = el('p', { className: 'field-hint' });
  function syncRefundHint() {
    if (!refundOriginalEntry) {
      refundCrossWalletHint.textContent =
        isEdit && editingEntry.relatedEntryId === null
          ? 'Unlinked refund; destination wallet balance is credited.'
          : '';
      return;
    }
    const dest = refundBucketSelect.value;
    const origBucket = refundOriginalEntry.bucket;
    refundCrossWalletHint.textContent =
      dest !== origBucket
        ? `Cross-wallet destination confirmed: original transaction used ${BUCKET_LABELS[origBucket]}, crediting ${BUCKET_LABELS[dest]}.`
        : `Matches original ${BUCKET_LABELS[origBucket]} wallet.`;
  }
  refundBucketSelect.addEventListener('change', syncRefundHint);
  syncRefundHint();

  const refundSection = el(
    'div',
    { className: 'modal-fields' },
    el('div', { className: 'field' }, el('label', { for: 'entry-refund-bucket' }, 'Destination Wallet'), refundBucketSelect),
    el(
      'div',
      { className: 'field' },
      el('label', { for: 'entry-refund-category' }, 'Category (Locked)'),
      refundCategorySelect,
      el(
        'span',
        { className: 'field-hint' },
        editingEntry?.relatedEntryId
          ? 'Linked refunds and split repayments inherit the original transaction category.'
          : 'Category is locked on edited refunds.'
      )
    ),
    refundCrossWalletHint
  );

  // Fixed expense payment fields (edit-only)
  const fixedBucketSelect = el(
    'select',
    { id: 'entry-fixed-bucket' },
    el('option', { value: 'upi', selected: isEdit && editingEntry.bucket === 'upi' }, 'UPI'),
    el('option', { value: 'cash', selected: isEdit && editingEntry.bucket === 'cash' }, 'Cash')
  );
  const fixedCategorySelect = el('select', { id: 'entry-fixed-category', disabled: true });
  for (const cat of EXPENSE_CATEGORIES) {
    fixedCategorySelect.appendChild(
      el(
        'option',
        { value: cat, selected: isEdit && (fixedInstance?.category ?? editingEntry.category) === cat },
        CATEGORY_LABELS[cat]
      )
    );
  }
  const fixedBillTitleText = fixedInstance?.titleSnapshot || editingEntry?.note || 'Fixed Monthly Bill';
  const fixedSection = el(
    'div',
    { className: 'modal-fields' },
    el(
      'div',
      { className: 'field' },
      el('label', {}, 'Fixed Bill'),
      el('input', {
        id: 'entry-fixed-title',
        type: 'text',
        value: fixedBillTitleText,
        readOnly: true,
        'aria-readonly': 'true',
      })
    ),
    el('div', { className: 'field' }, el('label', { for: 'entry-fixed-bucket' }, 'Payment Source'), fixedBucketSelect),
    el(
      'div',
      { className: 'field' },
      el('label', { for: 'entry-fixed-category' }, 'Category (Locked)'),
      fixedCategorySelect,
      el('span', { className: 'field-hint' }, 'Fixed bill category is tied to its monthly bill definition.')
    )
  );

  // Balance adjustment fields (edit-only)
  const adjustmentBucketSelect = el(
    'select',
    { id: 'entry-adjustment-bucket' },
    el('option', { value: 'upi', selected: isEdit && editingEntry.bucket === 'upi' }, 'UPI'),
    el('option', { value: 'cash', selected: isEdit && editingEntry.bucket === 'cash' }, 'Cash')
  );
  const adjustmentSubtypeLabel =
    isEdit && editingEntry.type === 'adjustment'
      ? `${ADJUSTMENT_REASON_LABELS[editingEntry.reason] || editingEntry.reason} (${editingEntry.direction === 'credit' ? 'Credit +' : 'Debit -'})`
      : '';
  const adjustmentSection = el(
    'div',
    { className: 'modal-fields' },
    el(
      'div',
      { className: 'field' },
      el('label', {}, 'Adjustment Type'),
      el('input', {
        id: 'entry-adjustment-subtype',
        type: 'text',
        value: adjustmentSubtypeLabel,
        readOnly: true,
        'aria-readonly': 'true',
      }),
      el('span', { className: 'field-hint' }, 'Adjustment subtype and credit/debit direction cannot be changed.')
    ),
    el('div', { className: 'field' }, el('label', { for: 'entry-adjustment-bucket' }, 'Wallet'), adjustmentBucketSelect)
  );

  // Transfer fields
  const transferFromSelect = el(
    'select',
    { id: 'entry-transfer-from' },
    el('option', { value: 'upi', selected: !hasPrefill || prefillEntry.type !== 'transfer' || prefillEntry.fromBucket === 'upi' }, 'UPI'),
    el('option', { value: 'cash', selected: hasPrefill && prefillEntry.fromBucket === 'cash' }, 'Cash'),
    el('option', { value: 'savings', selected: hasPrefill && prefillEntry.fromBucket === 'savings' }, 'Savings')
  );
  const transferToSelect = el(
    'select',
    { id: 'entry-transfer-to' },
    el('option', { value: 'savings', selected: !hasPrefill || prefillEntry.type !== 'transfer' || prefillEntry.toBucket === 'savings' }, 'Savings'),
    el('option', { value: 'cash', selected: hasPrefill && prefillEntry.toBucket === 'cash' }, 'Cash'),
    el('option', { value: 'upi', selected: hasPrefill && prefillEntry.toBucket === 'upi' }, 'UPI')
  );
  const transferHint = el('p', { className: 'field-hint' });

  const incomeSourceField = el('div', { className: 'field' }, el('label', { for: 'entry-income-source' }, 'Source'), incomeSourceSelect);
  function syncIncomeFields() {
    incomeSourceField.hidden = incomeKindSelect.value !== 'income';
  }
  incomeKindSelect.addEventListener('change', syncIncomeFields);
  syncIncomeFields();

  function syncTransferHint() {
    const from = transferFromSelect.value;
    const to = transferToSelect.value;
    if (from === to) {
      transferHint.textContent = 'Source and destination must be different wallets.';
    } else if (from === 'savings') {
      transferHint.textContent = `Available in Savings: ${formatPaiseINR(balances.savings)}`;
    } else {
      transferHint.textContent = `Available in ${BUCKET_LABELS[from]}: ${formatPaiseINR(balances[from])}`;
    }
  }
  transferFromSelect.addEventListener('change', syncTransferHint);
  transferToSelect.addEventListener('change', syncTransferHint);
  syncTransferHint();

  const incomeSection = el(
    'div',
    { className: 'modal-fields' },
    el('div', { className: 'field' }, el('label', { for: 'entry-income-kind' }, 'Income Type'), incomeKindSelect),
    incomeSourceField,
    el('div', { className: 'field' }, el('label', { for: 'entry-income-bucket' }, 'Destination Wallet'), incomeBucketSelect)
  );

  const canUseSplit = !hasPrefill || prefillEntry.type === 'expense';
  const expenseSection = el(
    'div',
    { className: 'modal-fields' },
    el('div', { className: 'field' }, el('label', { for: 'entry-expense-bucket' }, 'Payment Source'), expenseBucketSelect),
    el(
      'div',
      { className: 'field' },
      el('label', { for: 'entry-expense-category' }, hasLinkedRefunds ? 'Category (Locked)' : 'Category'),
      expenseCategorySelect,
      hasLinkedRefunds
        ? el('span', { className: 'field-hint' }, 'Category cannot be changed after refunds or repayments are logged.')
        : null
    ),
    canUseSplit
      ? el(
          'div',
          { className: 'modal-fields' },
          el(
            'label',
            { className: 'checkbox-row' },
            splitToggle,
            el('span', {}, 'Lent / Split with Friend')
          ),
          splitFieldsWrap
        )
      : null
  );

  const transferSection = el(
    'div',
    { className: 'modal-fields' },
    el(
      'div',
      { className: 'form-grid' },
      el('div', { className: 'field' }, el('label', { for: 'entry-transfer-from' }, 'From Wallet'), transferFromSelect),
      el('div', { className: 'field' }, el('label', { for: 'entry-transfer-to' }, 'To Wallet'), transferToSelect)
    ),
    transferHint
  );

  const modeTabsEl = el('div', {
    className: 'segmented',
    role: 'tablist',
    'aria-label': 'Transaction type',
    hidden: isSpecialEdit,
  });
  const tabButtons = {};

  function setMode(nextMode) {
    activeMode = nextMode;
    pendingNegativeConfirm = false;
    negativeWarningBox.hidden = true;
    errorBox.hidden = true;
    incomeSection.hidden = nextMode !== 'income';
    expenseSection.hidden = nextMode !== 'expense';
    transferSection.hidden = nextMode !== 'transfer';
    refundSection.hidden = nextMode !== 'refund';
    fixedSection.hidden = nextMode !== 'fixed_expense';
    adjustmentSection.hidden = nextMode !== 'adjustment';

    for (const [key, btn] of Object.entries(tabButtons)) {
      const active = key === nextMode;
      btn.classList.toggle('segmented__btn--active', active);
      btn.setAttribute('aria-selected', String(active));
    }
  }

  for (const [key, label] of [
    ['expense', 'Expense'],
    ['income', 'Income'],
    ['transfer', 'Transfer'],
  ]) {
    const btn = el(
      'button',
      {
        type: 'button',
        role: 'tab',
        className: 'segmented__btn',
        disabled: (isEdit || isDuplicate) && key !== activeMode,
        onClick: () => setMode(key),
      },
      label
    );
    tabButtons[key] = btn;
    modeTabsEl.appendChild(btn);
  }
  setMode(activeMode);

  let closed = false;
  function closeModal({ restoreFocus = true } = {}) {
    if (closed) return;
    closed = true;
    if (activeModalCleanup === closeModal) {
      activeModalCleanup = null;
    }
    const activeBeforeClear =
      typeof document !== 'undefined' ? document.activeElement : null;
    const focusWasInsideModal = Boolean(activeBeforeClear && modalRoot.contains(activeBeforeClear));
    const focusDroppedToRoot =
      !activeBeforeClear ||
      activeBeforeClear === document.body ||
      activeBeforeClear === document.documentElement;

    document.removeEventListener('keydown', onKeyDown);
    const shouldAnimateExit = Boolean(dialog.isConnected);
    if (shouldAnimateExit) {
      playNonBlockingModalExit(dialog);
    }
    modalRoot.textContent = '';

    if (restoreFocus && (focusWasInsideModal || focusDroppedToRoot)) {
      if (originContext.element && originContext.element.isConnected) {
        originContext.element.focus();
      } else {
        const fallbackEl = findFallbackMainTarget(originContext);
        if (fallbackEl && typeof fallbackEl.focus === 'function') {
          fallbackEl.focus();
        }
      }
    }
  }
  activeModalCleanup = closeModal;

  function onKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeModal({ restoreFocus: true });
      return;
    }
    if (e.key === 'Tab') {
      const focusables = getFocusableModalElements(modalCardEl);
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const current = document.activeElement;
      if (e.shiftKey) {
        if (!modalCardEl.contains(current) || current === first) {
          e.preventDefault();
          last.focus();
        }
      } else if (!modalCardEl.contains(current) || current === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }
  document.addEventListener('keydown', onKeyDown);

  function shouldSyncExpiredAdd(effectiveDate) {
    return (
      !isEdit &&
      !isDuplicate &&
      activePeriod.endDate < today &&
      isValidCivilDate(effectiveDate) &&
      effectiveDate > activePeriod.endDate &&
      effectiveDate <= today
    );
  }

  function buildPayload(amountPaise) {
    const effectiveDate = dateInput.value;
    const note = noteInput.value.trim();
    const periodKey = shouldSyncExpiredAdd(effectiveDate) ? undefined : activePeriod.periodKey;
    const periodField = periodKey !== undefined ? { periodKey } : {};

    if (activeMode === 'income') {
      if (incomeKindSelect.value === 'allowance') {
        return {
          type: 'allowance',
          bucket: incomeBucketSelect.value,
          amountPaise,
          effectiveDate,
          ...periodField,
          note,
        };
      }
      return {
        type: 'income',
        bucket: incomeBucketSelect.value,
        source: incomeSourceSelect.value,
        amountPaise,
        effectiveDate,
        ...periodField,
        note,
      };
    }

    if (activeMode === 'refund') {
      const nextBucket = refundBucketSelect.value;
      const isLinked = editingEntry.relatedEntryId !== null;
      return {
        type: 'refund',
        bucket: nextBucket,
        category: editingEntry.category,
        relatedEntryId: editingEntry.relatedEntryId,
        relatedEffectiveDate: editingEntry.relatedEffectiveDate,
        splitId: editingEntry.splitId,
        confirmCrossBucket: isLinked
          ? refundOriginalEntry
            ? nextBucket !== refundOriginalEntry.bucket
            : editingEntry.confirmCrossBucket
          : false,
        ...(editingEntry.reopenFixedBill !== undefined
          ? { reopenFixedBill: Boolean(editingEntry.reopenFixedBill) }
          : {}),
        amountPaise,
        effectiveDate,
        periodKey,
        note,
      };
    }

    if (activeMode === 'fixed_expense') {
      return {
        type: 'fixed_expense',
        bucket: fixedBucketSelect.value,
        category: fixedInstance?.category ?? editingEntry.category,
        instanceId: editingEntry.instanceId,
        settleOnPayment: Boolean(editingEntry.settleOnPayment),
        amountPaise,
        effectiveDate,
        periodKey,
        note,
      };
    }

    if (activeMode === 'adjustment') {
      return {
        type: 'adjustment',
        reason: editingEntry.reason,
        direction: editingEntry.direction,
        bucket: adjustmentBucketSelect.value,
        amountPaise,
        effectiveDate,
        periodKey,
        note,
      };
    }

    if (activeMode === 'expense') {
      let split = isEdit ? null : undefined;
      if (canUseSplit && splitToggle.checked) {
        const friendName = splitFriendInput.value.trim();
        if (!friendName) {
          throw new Error('Enter friend name for split expense.');
        }
        const owedPaise = parseINRToPaise(splitOwedInput.value, { allowZero: false });
        if (owedPaise > amountPaise) {
          throw new Error('Amount owed by friend cannot exceed total expense amount.');
        }
        if (derivedSplit && owedPaise < derivedSplit.repaidPaise) {
          throw new Error(
            `Amount owed cannot be less than already repaid amount (${formatPaiseINR(derivedSplit.repaidPaise)}).`
          );
        }
        split = { friendName, owedPaise };
      }

      return {
        type: isEdit ? editingEntry.type : 'expense',
        bucket: expenseBucketSelect.value,
        category: hasLinkedRefunds ? editingEntry.category : expenseCategorySelect.value,
        amountPaise,
        effectiveDate,
        ...periodField,
        note,
        ...(split !== undefined ? { split } : {}),
      };
    }

    if (activeMode === 'transfer') {
      const fromBucket = transferFromSelect.value;
      const toBucket = transferToSelect.value;
      const transferKind = resolveTransferKind(fromBucket, toBucket);
      if (!transferKind) {
        throw new Error('Source and destination wallets must be different.');
      }
      return {
        type: 'transfer',
        transferKind,
        fromBucket,
        toBucket,
        amountPaise,
        effectiveDate,
        ...periodField,
        note,
      };
    }

    throw new Error('Unsupported transaction mode.');
  }

  function getEffectiveBalancesForPreview(candidateEntry) {
    if (!shouldSyncExpiredAdd(candidateEntry.effectiveDate)) {
      return balances;
    }
    const previewDraft = structuredClone(state);
    advancePeriodsWithRollover(previewDraft, today);
    return computeBucketBalances(previewDraft.ledger);
  }

  function checkProjectedSpendNegative(candidateEntry) {
    const effectiveBalances = getEffectiveBalancesForPreview(candidateEntry);
    const nextCashBig =
      BigInt(effectiveBalances.cash) -
      (isEdit ? getEntryBucketDeltaBigInt(editingEntry, 'cash') : 0n) +
      getEntryBucketDeltaBigInt(candidateEntry, 'cash');
    const nextUpiBig =
      BigInt(effectiveBalances.upi) -
      (isEdit ? getEntryBucketDeltaBigInt(editingEntry, 'upi') : 0n) +
      getEntryBucketDeltaBigInt(candidateEntry, 'upi');

    const msgs = [];
    if (nextCashBig < 0n) {
      msgs.push(`Cash balance will become ${formatPaiseINR(toSafePaiseNumber(nextCashBig))}`);
    }
    if (nextUpiBig < 0n) {
      msgs.push(`UPI balance will become ${formatPaiseINR(toSafePaiseNumber(nextUpiBig))}`);
    }
    return msgs;
  }

  function submitEntry() {
    errorBox.hidden = true;
    errorBox.textContent = '';

    try {
      const amountPaise = parseINRToPaise(amountInput.value, { allowZero: false });
      const payload = buildPayload(amountPaise);
      const { split: _ignoreSplit, ...previewEntry } = payload;

      const negWarnings = checkProjectedSpendNegative({ ...previewEntry, id: editingEntry?.id || 'preview' });
      if (negWarnings.length > 0 && !pendingNegativeConfirm) {
        pendingNegativeConfirm = true;
        negativeWarningBox.textContent = '';
        negativeWarningBox.append(
          el('p', {}, `${negWarnings.join(' and ')}. Save anyway?`),
          el(
            'div',
            { className: 'confirm-box__actions' },
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn--sm btn--primary',
                onClick: () => submitEntry(),
              },
              'Yes, Save Entry'
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn--sm btn--ghost',
                onClick: () => {
                  pendingNegativeConfirm = false;
                  negativeWarningBox.hidden = true;
                },
              },
              'Edit Amount'
            )
          )
        );
        negativeWarningBox.hidden = false;
        return;
      }

      if (isEdit) {
        store.editEntry(editingEntry.id, payload);
        showToast('Transaction updated.', 'success');
      } else {
        const syncAdd = shouldSyncExpiredAdd(payload.effectiveDate);
        const result = syncAdd
          ? store.logTransaction(payload, { syncExpiredPeriod: true })
          : store.logTransaction(payload);
        if (isDuplicate && result?.entry?.id) {
          const escapedNewId =
            typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
              ? CSS.escape(result.entry.id)
              : String(result.entry.id).replace(/"/g, '\\"');
          if (document.querySelector(`#app-main .tx-row--history[data-entry-id="${escapedNewId}"]`)) {
            originContext.element = null;
            originContext.entryId = result.entry.id;
            originContext.historyAction = 'duplicate';
          }
        }
        showToast(isDuplicate ? 'Transaction duplicated.' : 'Transaction saved.', 'success');
      }
      closeModal();
    } catch (err) {
      errorBox.textContent = err.message || 'Unable to save transaction.';
      errorBox.hidden = false;
    }
  }

  const form = el(
    'form',
    {
      className: 'modal-form',
      noValidate: true,
      onSubmit: (e) => {
        e.preventDefault();
        submitEntry();
      },
    },
    modeTabsEl,
    errorBox,
    negativeWarningBox,
    el(
      'div',
      { className: 'form-grid' },
      el('div', { className: 'field' }, el('label', { for: 'entry-amount' }, 'Amount (₹)'), amountInput),
      el(
        'div',
        { className: 'field' },
        el('label', { for: 'entry-date' }, 'Date'),
        dateInput,
        el('span', { className: 'field-hint' }, `Allowed: ${dateMin} to ${dateMax}`)
      )
    ),
    incomeSection,
    expenseSection,
    transferSection,
    refundSection,
    fixedSection,
    adjustmentSection,
    el('div', { className: 'field' }, el('label', { for: 'entry-note' }, 'Description (optional)'), noteInput),
    el(
      'div',
      { className: 'modal-actions' },
      el('button', { type: 'button', className: 'btn btn--ghost', onClick: () => closeModal({ restoreFocus: true }) }, 'Cancel'),
      el('button', { type: 'submit', className: 'btn btn--primary' }, isEdit ? 'Update' : isDuplicate ? 'Save Duplicate' : 'Save')
    )
  );

  const modalTitleText = isDuplicate
    ? 'Duplicate Transaction'
    : !isEdit
      ? 'New Transaction'
      : activeMode === 'refund'
        ? editingEntry.splitId
          ? 'Edit Repayment'
          : 'Edit Refund'
        : activeMode === 'fixed_expense'
          ? 'Edit Fixed Bill Payment'
          : activeMode === 'adjustment'
            ? 'Edit Balance Adjustment'
            : 'Edit Transaction';

  const modalEyebrow = isDuplicate
    ? 'Duplicate Entry'
    : isEdit
      ? 'Edit Entry'
      : 'Add Entry';

  const modalCardEl = el(
    'div',
    {
      className: 'glass-card modal-card',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': 'entry-modal-title',
    },
    el(
      'div',
      { className: 'modal-header' },
      el(
        'div',
        { className: 'modal-header__meta' },
        el('span', { className: 'eyebrow' }, modalEyebrow),
        el('h2', { id: 'entry-modal-title', className: 'card-title' }, modalTitleText)
      ),
      el(
        'button',
        { type: 'button', className: 'icon-btn', 'aria-label': 'Close modal', onClick: () => closeModal({ restoreFocus: true }) },
        createIcon('close', 18)
      )
    ),
    form
  );

  const dialog = el(
    'div',
    {
      className: 'modal-backdrop',
      onClick: (e) => {
        if (e.target === dialog) closeModal({ restoreFocus: true });
      },
    },
    modalCardEl
  );

  modalRoot.textContent = '';
  modalRoot.appendChild(dialog);
  amountInput.focus();
}
