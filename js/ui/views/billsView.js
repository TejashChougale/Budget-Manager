import { EXPENSE_CATEGORIES, MAX_CYCLE_START_DAY, MIN_CYCLE_START_DAY } from '../../domain/constants.js';
import { formatPaiseINR, parseINRToPaise } from '../../domain/money.js';
import { selectSplitSummary } from '../../domain/splits.js';
import { selectFixedBillsViewModel } from '../../state/selectors.js';
import { el, showToast } from '../dom.js';
import {
  BUCKET_LABELS,
  CATEGORY_LABELS,
  formatCivilDateHuman,
  paiseToEditableString,
} from '../formatters.js';
import { createIcon } from '../icons.js';

const FIXED_CATEGORY_OPTIONS = [
  'utilities_recharge',
  'travel',
  'subscriptions',
  'rent_hostel',
  'food_mess',
  'academics',
  'other',
];

/**
 * Renders the Fixed Monthly Bills & Split/Lent Friends view.
 * @param {object} store
 */
export function renderBillsView(store) {
  const state = store.getState();
  const today = store.getToday();
  const billsVm = selectFixedBillsViewModel(state);
  const splitsVm = selectSplitSummary(state);

  let payingInstanceId = null;
  let settlingSplitId = null;
  let showAddRuleForm = false;

  const root = el('div', { className: 'bills-stack' });
  const billsContainer = el('section', { className: 'glass-card settings-card' });
  const splitsContainer = el('section', { className: 'glass-card settings-card' });

  function renderBillsCard() {
    billsContainer.textContent = '';
    const latestState = store.getState();
    const vm = selectFixedBillsViewModel(latestState);

    const header = el(
      'div',
      { className: 'card-head' },
      el(
        'div',
        {},
        el('h1', { className: 'page-title' }, 'Fixed Monthly Bills'),
        el(
          'span',
          { className: 'field-hint' },
          vm.unpaidCount > 0
            ? `${vm.unpaidCount} unpaid · ${formatPaiseINR(vm.unpaidTotalPaise)} reserved from Safe-to-Spend`
            : 'All fixed bills for this period are settled or skipped.'
        )
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn--sm btn--primary',
          onClick: () => {
            showAddRuleForm = !showAddRuleForm;
            renderBillsCard();
          },
        },
        showAddRuleForm ? 'Close' : '+ Add Bill'
      )
    );
    billsContainer.appendChild(header);

    if (showAddRuleForm) {
      const errBox = el('div', { className: 'form-error', role: 'alert', hidden: true });
      const titleInput = el('input', {
        id: 'bill-title',
        type: 'text',
        maxLength: 60,
        placeholder: 'e.g. Jio Recharge, Metro Pass, Spotify',
      });
      const amountInput = el('input', {
        id: 'bill-amount',
        type: 'text',
        inputMode: 'decimal',
        placeholder: 'e.g. 299',
      });
      const catSelect = el('select', { id: 'bill-category' });
      for (const cat of EXPENSE_CATEGORIES) {
        if (FIXED_CATEGORY_OPTIONS.includes(cat)) {
          catSelect.appendChild(el('option', { value: cat }, CATEGORY_LABELS[cat]));
        }
      }
      const bucketSelect = el(
        'select',
        { id: 'bill-bucket' },
        el('option', { value: 'upi', selected: true }, 'UPI'),
        el('option', { value: 'cash' }, 'Cash')
      );
      const dueSelect = el('select', { id: 'bill-due-day' });
      for (let d = MIN_CYCLE_START_DAY; d <= MAX_CYCLE_START_DAY; d += 1) {
        dueSelect.appendChild(el('option', { value: String(d), selected: d === 5 }, `Day ${d}`));
      }

      const addForm = el(
        'form',
        {
          className: 'split-subcard',
          noValidate: true,
          onSubmit: (e) => {
            e.preventDefault();
            errBox.hidden = true;
            try {
              const defaultAmountPaise = parseINRToPaise(amountInput.value, { allowZero: false });
              store.addFixedRule({
                title: titleInput.value,
                defaultAmountPaise,
                category: catSelect.value,
                preferredBucket: bucketSelect.value,
                dueDay: Number(dueSelect.value),
              });
              showAddRuleForm = false;
              showToast('Fixed monthly bill added and reserved.', 'success');
            } catch (err) {
              errBox.textContent = err.message || 'Unable to add bill.';
              errBox.hidden = false;
            }
          },
        },
        errBox,
        el(
          'div',
          { className: 'form-grid' },
          el('div', { className: 'field' }, el('label', { for: 'bill-title' }, 'Bill Name'), titleInput),
          el('div', { className: 'field' }, el('label', { for: 'bill-amount' }, 'Monthly Amount (₹)'), amountInput),
          el('div', { className: 'field' }, el('label', { for: 'bill-category' }, 'Category'), catSelect),
          el('div', { className: 'field' }, el('label', { for: 'bill-bucket' }, 'Default Wallet'), bucketSelect),
          el('div', { className: 'field' }, el('label', { for: 'bill-due-day' }, 'Due Day'), dueSelect)
        ),
        el(
          'div',
          { className: 'form-actions' },
          el('button', { type: 'submit', className: 'btn btn--sm btn--primary' }, 'Save Monthly Bill')
        )
      );
      billsContainer.appendChild(addForm);
    }

    if (vm.instances.length === 0) {
      billsContainer.appendChild(
        el(
          'div',
          { className: 'empty-state' },
          el('p', {}, 'No fixed monthly bills yet. Add mobile recharge, bus/metro pass, mess fees, or subscriptions.')
        )
      );
      return;
    }

    const listEl = el('div', { className: 'tx-list' });
    for (const { instance, derived } of vm.instances) {
      const isPaying = payingInstanceId === instance.instanceId;
      const statusLabel =
        derived.status === 'paid'
          ? 'Paid'
          : derived.status === 'partial'
            ? `Partial (${formatPaiseINR(derived.remainingUnpaidPaise)} left)`
            : derived.status === 'skipped'
              ? 'Skipped'
              : `Due Day ${instance.dueDay || 1}`;

      const badgeClass =
        derived.status === 'paid'
          ? 'pill pill--accent'
          : derived.status === 'partial'
            ? 'pill pill--warning'
            : derived.status === 'skipped'
              ? 'pill pill--neutral'
              : 'pill pill--neutral';

      const actions = el('div', { className: 'tx-actions' });
      if (derived.status === 'pending' || derived.status === 'partial' || derived.status === 'skipped') {
        actions.appendChild(
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--xs btn--primary',
              onClick: () => {
                payingInstanceId = isPaying ? null : instance.instanceId;
                renderBillsCard();
              },
            },
            isPaying ? 'Close' : 'Pay'
          )
        );
      }
      if (derived.status === 'pending' && derived.netPaidPaise === 0) {
        actions.appendChild(
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--xs btn--ghost',
              onClick: () => {
                try {
                  store.skipFixedBill(instance.instanceId);
                  showToast(`Skipped "${instance.titleSnapshot}" for this period.`, 'info');
                } catch (err) {
                  showToast(err.message, 'danger');
                }
              },
            },
            'Skip'
          )
        );
      }
      if (instance.ruleId && instance.originPeriodKey === null) {
        actions.appendChild(
          el(
            'button',
            {
              type: 'button',
              className: 'icon-btn icon-btn--danger',
              'aria-label': `Remove ${instance.titleSnapshot}`,
              title: 'Stop recurring bill',
              onClick: () => {
                store.removeOrDeactivateFixedRule(instance.ruleId);
                showToast(`Removed recurring rule "${instance.titleSnapshot}".`, 'info');
              },
            },
            createIcon('trash', 14)
          )
        );
      }

      const rowWrap = el('div', { className: 'bill-row-wrap' });
      rowWrap.appendChild(
        el(
          'div',
          { className: 'tx-row' },
          el('span', { className: 'tx-icon tx-icon--neutral' }, createIcon('bills', 16)),
          el(
            'div',
            { className: 'tx-row__main' },
            el(
              'div',
              { className: 'tx-row__title' },
              instance.titleSnapshot,
              instance.originPeriodKey ? ' (Carried)' : ''
            ),
            el(
              'div',
              { className: 'tx-row__sub' },
              `${CATEGORY_LABELS[instance.category] || 'Bill'} · Expected ${formatPaiseINR(instance.expectedAmountPaise)}`
            )
          ),
          el(
            'div',
            { className: 'tx-row__right' },
            el('span', { className: badgeClass }, statusLabel),
            actions
          )
        )
      );

      if (isPaying) {
        const payErr = el('div', { className: 'form-error', role: 'alert', hidden: true });
        const defaultPay = derived.remainingUnpaidPaise > 0
          ? derived.remainingUnpaidPaise
          : instance.expectedAmountPaise;
        const payAmount = el('input', {
          type: 'text',
          inputMode: 'decimal',
          'aria-label': 'Bill payment amount',
          value: paiseToEditableString(defaultPay),
        });
        const payBucket = el(
          'select',
          { 'aria-label': 'Bill payment wallet' },
          el('option', { value: 'upi', selected: instance.preferredBucket === 'upi' }, 'UPI'),
          el('option', { value: 'cash', selected: instance.preferredBucket === 'cash' }, 'Cash')
        );
        const payDate = el('input', {
          type: 'date',
          'aria-label': 'Bill payment date',
          min: vm.activePeriod.startDate,
          max: today,
          value: today,
        });
        const settleCheck = el('input', { type: 'checkbox', checked: true });

        rowWrap.appendChild(
          el(
            'form',
            {
              className: 'split-subcard',
              noValidate: true,
              onSubmit: (e) => {
                e.preventDefault();
                payErr.hidden = true;
                try {
                  const amountPaise = parseINRToPaise(payAmount.value, { allowZero: false });
                  store.payFixedBill({
                    instanceId: instance.instanceId,
                    amountPaise,
                    bucket: payBucket.value,
                    effectiveDate: payDate.value,
                    settleOnPayment: settleCheck.checked,
                  });
                  payingInstanceId = null;
                  showToast(`Paid ${instance.titleSnapshot}.`, 'success');
                } catch (err) {
                  payErr.textContent = err.message;
                  payErr.hidden = false;
                }
              },
            },
            payErr,
            el('div', { className: 'form-grid' }, payAmount, payBucket, payDate),
            el(
              'label',
              { className: 'checkbox-row' },
              settleCheck,
              el('span', {}, 'Mark bill settled for this period')
            ),
            el(
              'div',
              { className: 'form-actions' },
              el('button', { type: 'submit', className: 'btn btn--sm btn--primary' }, 'Confirm Payment')
            )
          )
        );
      }

      listEl.appendChild(rowWrap);
    }

    billsContainer.appendChild(listEl);
  }

  function renderSplitsCard() {
    splitsContainer.textContent = '';
    const latestState = store.getState();
    const vm = selectSplitSummary(latestState);
    const activePeriod = selectFixedBillsViewModel(latestState).activePeriod;

    const openFriendsCount = vm.items.filter((i) => i.derived.outstandingPaise > 0).length;
    splitsContainer.appendChild(
      el(
        'div',
        { className: 'card-head' },
        el(
          'div',
          {},
          el('h2', { className: 'page-title' }, 'Pending Paybacks & Splits'),
          el(
            'span',
            { className: 'field-hint' },
            vm.totalOutstandingPaise > 0
              ? `${openFriendsCount} pending · ${formatPaiseINR(vm.totalOutstandingPaise)} owed to you`
              : 'All friend splits are settled.'
          )
        )
      )
    );

    if (vm.items.length === 0) {
      splitsContainer.appendChild(
        el(
          'div',
          { className: 'empty-state' },
          el(
            'p',
            {},
            'Toggle "Lent / Split with Friend" when logging an expense to track shared bills and settle repayments.'
          )
        )
      );
      return;
    }

    const listEl = el('div', { className: 'tx-list' });
    for (const { split, sourceEntry, derived } of vm.items) {
      const isSettling = settlingSplitId === split.id;
      const isSettled = derived.outstandingPaise === 0;
      const statusBadge = el(
        'span',
        { className: isSettled ? 'pill pill--accent' : 'pill pill--warning' },
        isSettled ? 'Settled' : `Owes ${formatPaiseINR(derived.outstandingPaise)}`
      );

      const wrap = el('div', { className: 'bill-row-wrap' });
      wrap.appendChild(
        el(
          'div',
          { className: 'tx-row' },
          el('span', { className: 'tx-icon tx-icon--neutral' }, createIcon('split', 16)),
          el(
            'div',
            { className: 'tx-row__main' },
            el('div', { className: 'tx-row__title' }, split.friendName),
            el(
              'div',
              { className: 'tx-row__sub' },
              `${formatCivilDateHuman(split.effectiveDate)} · Owed ${formatPaiseINR(split.owedPaise)} · Repaid ${formatPaiseINR(derived.repaidPaise)}${sourceEntry?.note ? ` · ${sourceEntry.note}` : ''}`
            )
          ),
          el(
            'div',
            { className: 'tx-row__right' },
            statusBadge,
            !isSettled
              ? el(
                  'div',
                  { className: 'tx-actions' },
                  el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn--xs btn--primary',
                      title: `Settle full ${formatPaiseINR(derived.outstandingPaise)} into ${BUCKET_LABELS[sourceEntry?.bucket || latestState.settings.defaultSpendBucket]}`,
                      onClick: () => {
                        try {
                          const targetBucket = sourceEntry?.bucket || latestState.settings.defaultSpendBucket;
                          store.settleSplit({
                            splitId: split.id,
                            amountPaise: derived.outstandingPaise,
                            bucket: targetBucket,
                            effectiveDate: today,
                          });
                          settlingSplitId = null;
                          showToast(
                            `Settled ${formatPaiseINR(derived.outstandingPaise)} from ${split.friendName} (${BUCKET_LABELS[targetBucket]}).`,
                            'success'
                          );
                        } catch (err) {
                          showToast(err.message || 'Unable to settle split.', 'danger');
                        }
                      },
                    },
                    'Settle'
                  ),
                  el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn--xs btn--secondary',
                      onClick: () => {
                        settlingSplitId = isSettling ? null : split.id;
                        renderSplitsCard();
                      },
                    },
                    isSettling ? 'Close' : 'Partial'
                  )
                )
              : null
          )
        )
      );

      if (isSettling && !isSettled) {
        const settleErr = el('div', { className: 'form-error', role: 'alert', hidden: true });
        const settleAmt = el('input', {
          type: 'text',
          inputMode: 'decimal',
          'aria-label': 'Repayment amount',
          value: paiseToEditableString(derived.outstandingPaise),
        });
        const settleBucket = el(
          'select',
          { 'aria-label': 'Repayment destination wallet' },
          el('option', { value: 'upi', selected: true }, 'UPI'),
          el('option', { value: 'cash' }, 'Cash')
        );
        const settleDate = el('input', {
          type: 'date',
          'aria-label': 'Repayment date',
          min: activePeriod ? (split.effectiveDate > activePeriod.startDate ? split.effectiveDate : activePeriod.startDate) : split.effectiveDate,
          max: today,
          value: today,
        });

        wrap.appendChild(
          el(
            'form',
            {
              className: 'split-subcard',
              noValidate: true,
              onSubmit: (e) => {
                e.preventDefault();
                settleErr.hidden = true;
                try {
                  const amountPaise = parseINRToPaise(settleAmt.value, { allowZero: false });
                  store.settleSplit({
                    splitId: split.id,
                    amountPaise,
                    bucket: settleBucket.value,
                    effectiveDate: settleDate.value,
                  });
                  settlingSplitId = null;
                  showToast(`Recorded repayment from ${split.friendName}.`, 'success');
                } catch (err) {
                  settleErr.textContent = err.message;
                  settleErr.hidden = false;
                }
              },
            },
            settleErr,
            el('div', { className: 'form-grid' }, settleAmt, settleBucket, settleDate),
            el(
              'div',
              { className: 'form-actions' },
              el('button', { type: 'submit', className: 'btn btn--sm btn--primary' }, 'Record Repayment')
            )
          )
        );
      }

      listEl.appendChild(wrap);
    }

    splitsContainer.appendChild(listEl);
  }

  renderBillsCard();
  renderSplitsCard();
  root.append(billsContainer, splitsContainer);
  return root;
}
