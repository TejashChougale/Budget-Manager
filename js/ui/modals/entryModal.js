import { getEntryBucketDeltaBigInt } from '../../domain/balances.js';
import { EXPENSE_CATEGORIES, INCOME_SOURCES } from '../../domain/constants.js';
import { formatPaiseINR, parseINRToPaise, toSafePaiseNumber } from '../../domain/money.js';
import { getActivePeriod } from '../../domain/periods.js';
import { el, showToast } from '../dom.js';
import {
  BUCKET_LABELS,
  CATEGORY_LABELS,
  INCOME_SOURCE_LABELS,
  paiseToEditableString,
} from '../formatters.js';
import { createIcon } from '../icons.js';

function resolveTransferKind(fromBucket, toBucket) {
  if (fromBucket === toBucket) return null;
  if (toBucket === 'savings') return 'save';
  if (fromBucket === 'savings') return 'withdraw_savings';
  return 'internal';
}

/**
 * Opens an accessible Liquid Glass modal for adding or editing Income, Expense (with optional Lent/Split), or Transfer.
 * Enforces all store & domain validations cleanly.
 *
 * @param {object} store
 * @param {{ mode?: 'income' | 'expense' | 'transfer', editingEntry?: object | null }} opts
 */
export function openEntryModal(store, { mode = 'expense', editingEntry = null } = {}) {
  const modalRoot = document.getElementById('modal-root');
  if (!modalRoot) return;

  const state = store.getState();
  const activePeriod = getActivePeriod(state);
  if (!activePeriod) {
    showToast('Complete onboarding first.', 'warning');
    return;
  }

  const today = store.getToday();
  const balances = store.getBalances();
  const isEdit = Boolean(editingEntry);
  const existingSplit = isEdit
    ? (state.splitRecords || []).find((s) => s.sourceEntryId === editingEntry.id) ?? null
    : null;

  let activeMode = isEdit
    ? editingEntry.type === 'allowance' || editingEntry.type === 'income'
      ? 'income'
      : editingEntry.type === 'transfer'
        ? 'transfer'
        : 'expense'
    : mode;

  let pendingNegativeConfirm = false;

  const errorBox = el('div', { className: 'form-error', role: 'alert', hidden: true });
  const negativeWarningBox = el('div', { className: 'confirm-box', hidden: true });

  const amountInput = el('input', {
    id: 'entry-amount',
    type: 'text',
    inputMode: 'decimal',
    placeholder: 'e.g. 120 or 1,200.50',
    value: isEdit ? paiseToEditableString(editingEntry.amountPaise) : '',
    required: true,
  });

  const dateInput = el('input', {
    id: 'entry-date',
    type: 'date',
    min: activePeriod.startDate,
    max: today,
    value: isEdit ? editingEntry.effectiveDate : today,
    required: true,
  });

  const noteInput = el('input', {
    id: 'entry-note',
    type: 'text',
    maxLength: 140,
    placeholder: 'Optional note (e.g. Canteen lunch)',
    value: isEdit ? editingEntry.note || '' : '',
  });

  // Income fields
  const incomeKindSelect = el(
    'select',
    { id: 'entry-income-kind' },
    el('option', { value: 'allowance', selected: isEdit && editingEntry.type === 'allowance' }, 'Monthly Allowance'),
    el('option', { value: 'income', selected: !isEdit || editingEntry.type === 'income' }, 'Extra Income')
  );
  const incomeSourceSelect = el('select', { id: 'entry-income-source' });
  for (const src of INCOME_SOURCES) {
    incomeSourceSelect.appendChild(
      el('option', { value: src, selected: isEdit && editingEntry.source === src }, INCOME_SOURCE_LABELS[src])
    );
  }
  const incomeBucketSelect = el(
    'select',
    { id: 'entry-income-bucket' },
    el('option', { value: 'upi', selected: isEdit ? editingEntry.bucket === 'upi' : true }, 'UPI'),
    el('option', { value: 'cash', selected: isEdit && editingEntry.bucket === 'cash' }, 'Cash')
  );

  // Expense fields + Lent / Split with Friend
  const expenseBucketSelect = el(
    'select',
    { id: 'entry-expense-bucket' },
    el(
      'option',
      { value: 'upi', selected: (isEdit ? editingEntry.bucket : state.settings.defaultSpendBucket) === 'upi' },
      'UPI'
    ),
    el(
      'option',
      { value: 'cash', selected: (isEdit ? editingEntry.bucket : state.settings.defaultSpendBucket) === 'cash' },
      'Cash'
    )
  );
  const expenseCategorySelect = el('select', { id: 'entry-expense-category' });
  for (const cat of EXPENSE_CATEGORIES) {
    expenseCategorySelect.appendChild(
      el('option', { value: cat, selected: isEdit && editingEntry.category === cat }, CATEGORY_LABELS[cat])
    );
  }

  const splitToggle = el('input', {
    id: 'entry-split-toggle',
    type: 'checkbox',
    checked: Boolean(existingSplit),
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
      'Full amount paid leaves your wallet now; use Settle Up in Bills & Splits when repaid.'
    )
  );
  splitToggle.addEventListener('change', () => {
    splitFieldsWrap.hidden = !splitToggle.checked;
  });

  // Transfer fields
  const transferFromSelect = el(
    'select',
    { id: 'entry-transfer-from' },
    el('option', { value: 'upi', selected: !isEdit || editingEntry.fromBucket === 'upi' }, 'UPI'),
    el('option', { value: 'cash', selected: isEdit && editingEntry.fromBucket === 'cash' }, 'Cash'),
    el('option', { value: 'savings', selected: isEdit && editingEntry.fromBucket === 'savings' }, 'Savings')
  );
  const transferToSelect = el(
    'select',
    { id: 'entry-transfer-to' },
    el('option', { value: 'savings', selected: !isEdit || editingEntry.toBucket === 'savings' }, 'Savings'),
    el('option', { value: 'cash', selected: isEdit && editingEntry.toBucket === 'cash' }, 'Cash'),
    el('option', { value: 'upi', selected: isEdit && editingEntry.toBucket === 'upi' }, 'UPI')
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

  const canUseSplit = !isEdit || editingEntry.type === 'expense';
  const expenseSection = el(
    'div',
    { className: 'modal-fields' },
    el('div', { className: 'field' }, el('label', { for: 'entry-expense-bucket' }, 'Payment Source'), expenseBucketSelect),
    el('div', { className: 'field' }, el('label', { for: 'entry-expense-category' }, 'Category'), expenseCategorySelect),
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

  const modeTabsEl = el('div', { className: 'segmented', role: 'tablist', 'aria-label': 'Transaction type' });
  const tabButtons = {};

  function setMode(nextMode) {
    activeMode = nextMode;
    pendingNegativeConfirm = false;
    negativeWarningBox.hidden = true;
    errorBox.hidden = true;
    incomeSection.hidden = nextMode !== 'income';
    expenseSection.hidden = nextMode !== 'expense';
    transferSection.hidden = nextMode !== 'transfer';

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
        disabled: isEdit && key !== activeMode,
        onClick: () => setMode(key),
      },
      label
    );
    tabButtons[key] = btn;
    modeTabsEl.appendChild(btn);
  }
  setMode(activeMode);

  function closeModal() {
    document.removeEventListener('keydown', onKeyDown);
    modalRoot.textContent = '';
  }

  function onKeyDown(e) {
    if (e.key === 'Escape') closeModal();
  }
  document.addEventListener('keydown', onKeyDown);

  function buildPayload(amountPaise) {
    const effectiveDate = dateInput.value;
    const note = noteInput.value.trim();
    const periodKey = activePeriod.periodKey;

    if (activeMode === 'income') {
      if (incomeKindSelect.value === 'allowance') {
        return {
          type: 'allowance',
          bucket: incomeBucketSelect.value,
          amountPaise,
          effectiveDate,
          periodKey,
          note,
        };
      }
      return {
        type: 'income',
        bucket: incomeBucketSelect.value,
        source: incomeSourceSelect.value,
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
        split = { friendName, owedPaise };
      }

      return {
        type: isEdit ? editingEntry.type : 'expense',
        bucket: expenseBucketSelect.value,
        category: expenseCategorySelect.value,
        amountPaise,
        effectiveDate,
        periodKey,
        note,
        ...(split !== undefined ? { split } : {}),
      };
    }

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
      periodKey,
      note,
    };
  }

  function checkProjectedSpendNegative(candidateEntry) {
    const nextCashBig =
      BigInt(balances.cash) -
      (isEdit ? getEntryBucketDeltaBigInt(editingEntry, 'cash') : 0n) +
      getEntryBucketDeltaBigInt(candidateEntry, 'cash');
    const nextUpiBig =
      BigInt(balances.upi) -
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
        store.logTransaction(payload);
        showToast('Transaction saved.', 'success');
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
        el('span', { className: 'field-hint' }, `Allowed: ${activePeriod.startDate} to ${today}`)
      )
    ),
    incomeSection,
    expenseSection,
    transferSection,
    el('div', { className: 'field' }, el('label', { for: 'entry-note' }, 'Description (optional)'), noteInput),
    el(
      'div',
      { className: 'modal-actions' },
      el('button', { type: 'button', className: 'btn btn--ghost', onClick: closeModal }, 'Cancel'),
      el('button', { type: 'submit', className: 'btn btn--primary' }, isEdit ? 'Update' : 'Save')
    )
  );

  const dialog = el(
    'div',
    {
      className: 'modal-backdrop',
      onClick: (e) => {
        if (e.target === dialog) closeModal();
      },
    },
    el(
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
        el('h2', { id: 'entry-modal-title', className: 'card-title' }, isEdit ? 'Edit Transaction' : 'New Transaction'),
        el(
          'button',
          { type: 'button', className: 'icon-btn', 'aria-label': 'Close modal', onClick: closeModal },
          createIcon('close', 18)
        )
      ),
      form
    )
  );

  modalRoot.textContent = '';
  modalRoot.appendChild(dialog);
  amountInput.focus();
}
