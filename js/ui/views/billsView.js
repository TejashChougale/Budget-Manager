import { EXPENSE_CATEGORIES, MAX_CYCLE_START_DAY, MIN_CYCLE_START_DAY } from '../../domain/constants.js';
import { formatPaiseINR, parseINRToPaise } from '../../domain/money.js';
import { getActivePeriod } from '../../domain/periods.js';
import { selectSplitSummary } from '../../domain/splits.js';
import { selectDashboardViewModel, selectFixedBillsViewModel } from '../../state/selectors.js';
import { applyRouteEntrance } from '../animate.js';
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
 * Renders Budget Overview, Fixed Monthly Bills & Split/Lent Friends view.
 * @param {object} store
 * @param {{ onNavigate?: (route: string) => void, animateEntrance?: boolean }} [options]
 */
export function renderBillsView(
  store,
  { initialState = null, onNavigate, animateEntrance = false } = {}
) {
  const initialSnapshot = initialState ?? store.getState();
  const today = store.getToday();

  let payingInstanceId = null;
  let settlingSplitId = null;
  let showAddRuleForm = false;

  const root = el('div', { className: `bills-stack${animateEntrance ? ' bm-page-enter' : ''}` });
  const budgetContainer = el('section', { className: 'glass-card budget-overview-card' });
  const billsContainer = el('section', { className: 'glass-card settings-card card-accent--amber' });
  const splitsContainer = el('section', { className: 'glass-card settings-card card-accent--teal' });

  function renderBudgetOverviewCard(stateSnapshot = null) {
    budgetContainer.textContent = '';
    const latestState = stateSnapshot ?? store.getState();
    const dVm = selectDashboardViewModel(latestState, today);
    const showPaise = latestState.settings.showPaiseInSummary;
    const fmt = (p) => formatPaiseINR(p, { showPaise });

    const baseline = dVm.allowanceBaselinePaise;
    const spent = dVm.totalSpentThisMonthPaise;
    const committed = spent + dVm.fixedBills.unpaidTotalPaise;
    const utilPct = baseline > 0 ? Math.min(100, Math.round((spent * 100) / baseline)) : spent > 0 ? 100 : 0;
    const isOverBudget = dVm.remainingAllowancePaise < 0 || dVm.safeToSpend.deficitPaise > 0;
    const barClass =
      isOverBudget
        ? 'budget-bar__fill budget-bar__fill--danger'
        : utilPct >= 85
          ? 'budget-bar__fill budget-bar__fill--warning'
          : 'budget-bar__fill';

    const rolloverText =
      latestState.settings.rolloverMode === 'sweep_to_savings'
        ? 'Auto-sweep leftover to Savings'
        : latestState.settings.rolloverMode === 'cap_carryover'
          ? `Carryover capped at ${fmt(latestState.settings.carryoverCapPaise ?? 0)}`
          : 'Carry forward';

    budgetContainer.append(
      ...[
        el(
          'div',
          { className: 'card-head card-head--compact' },
          el(
            'div',
            { className: 'card-title-wrap' },
            el('span', { className: 'card-badge card-badge--amber' }, createIcon('target', 16)),
            el('h2', { className: 'card-title' }, 'Budget & Reserve Overview')
          ),
          onNavigate
            ? el(
                'button',
                { type: 'button', className: 'link-btn', onClick: () => onNavigate('settings') },
                'Edit Budget Rules'
              )
            : null
        ),
        isOverBudget
          ? el(
              'div',
              { className: 'confirm-box confirm-box--danger', role: 'status' },
              el(
                'p',
                {},
                dVm.safeToSpend.deficitPaise > 0
                  ? `Budget reserve shortfall of ${fmt(dVm.safeToSpend.deficitPaise)}. Review unpaid bills, savings target, or protected reserve.`
                  : `Period spending exceeds allowance baseline by ${fmt(Math.abs(dVm.remainingAllowancePaise))}.`
              )
            )
          : null,
        el(
          'div',
          { className: 'budget-bar' },
          el(
            'div',
            { className: 'category-bar__meta tabular' },
            el('span', { className: 'category-bar__name' }, `Allowance Used (${utilPct}%)`),
            el('span', { className: 'category-bar__val' }, `${fmt(spent)} / ${fmt(baseline)}`)
          ),
          el(
            'div',
            {
              className: 'budget-bar__track',
              role: 'progressbar',
              'aria-valuenow': String(utilPct),
              'aria-valuemin': '0',
              'aria-valuemax': '100',
            },
            el('div', { className: barClass, style: `width: ${utilPct}%` })
          )
        ),
        el(
          'div',
          { className: 'summary-metrics' },
          el(
            'div',
            { className: `metric-box ${dVm.remainingAllowancePaise < 0 ? 'metric-box--expense' : 'metric-box--blue'}` },
            el('span', { className: 'metric-box__label' }, 'Remaining Allowance'),
            el('strong', { className: `metric-box__val tabular ${dVm.remainingAllowancePaise < 0 ? 'text-danger' : ''}` }, fmt(dVm.remainingAllowancePaise)),
            el('span', { className: 'metric-box__sub' }, dVm.activePeriod ? `Ends ${formatCivilDateHuman(dVm.activePeriod.endDate)}` : 'Current cycle')
          ),
          el(
            'div',
            { className: 'metric-box metric-box--budget' },
            el('span', { className: 'metric-box__label' }, 'Bills Reserved'),
            el('strong', { className: 'metric-box__val tabular' }, fmt(dVm.fixedBills.unpaidTotalPaise)),
            el('span', { className: 'metric-box__sub' }, `${dVm.fixedBills.unpaidCount} unpaid · Committed ${fmt(committed)}`)
          ),
          el(
            'div',
            { className: 'metric-box metric-box--savings' },
            el('span', { className: 'metric-box__label' }, 'Reserve & Target'),
            el('strong', { className: 'metric-box__val tabular text-savings' }, fmt(dVm.protectedReservePaise + dVm.savingsTargetPaise)),
            el('span', { className: 'metric-box__sub' }, rolloverText)
          )
        ),
      ].filter(Boolean)
    );
  }

  function renderBillsCard(stateSnapshot = null) {
    billsContainer.textContent = '';
    const latestState = stateSnapshot ?? store.getState();
    const vm = selectFixedBillsViewModel(latestState);

    const header = el(
      'div',
      { className: 'card-head' },
      el(
        'div',
        { className: 'bills-card-heading' },
        el(
          'div',
          { className: 'card-title-wrap' },
          el('span', { className: 'card-badge card-badge--amber' }, createIcon('bills', 15)),
          el('h1', { className: 'page-title' }, 'Fixed Monthly Bills')
        ),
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
          el('div', { className: 'empty-state__icon' }, createIcon('bills', 20)),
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
          el('span', { className: `tx-icon ${derived.status === 'paid' ? 'tx-icon--positive' : 'tx-icon--budget'}` }, createIcon('bills', 16)),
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

  function renderSplitsCard(stateSnapshot = null) {
    splitsContainer.textContent = '';
    const latestState = stateSnapshot ?? store.getState();
    const vm = selectSplitSummary(latestState);
    const activePeriod = getActivePeriod(latestState);

    const openFriendsCount = vm.items.filter((i) => i.derived.outstandingPaise > 0).length;
    splitsContainer.appendChild(
      el(
        'div',
        { className: 'card-head' },
        el(
          'div',
          { className: 'bills-card-heading' },
          el(
            'div',
            { className: 'card-title-wrap' },
            el('span', { className: 'card-badge card-badge--teal' }, createIcon('split', 15)),
            el('h2', { className: 'page-title' }, 'Pending Paybacks & Splits')
          ),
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
          el('div', { className: 'empty-state__icon' }, createIcon('split', 20)),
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
        { className: isSettled ? 'pill pill--savings' : 'pill pill--warning' },
        isSettled ? 'Settled' : `Owes ${formatPaiseINR(derived.outstandingPaise)}`
      );

      const wrap = el('div', { className: 'bill-row-wrap' });
      wrap.appendChild(
        el(
          'div',
          { className: 'tx-row' },
          el('span', { className: `tx-icon ${isSettled ? 'tx-icon--savings' : 'tx-icon--budget'}` }, createIcon('split', 16)),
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

  renderBudgetOverviewCard(initialSnapshot);
  renderBillsCard(initialSnapshot);
  renderSplitsCard(initialSnapshot);
  root.append(budgetContainer, billsContainer, splitsContainer);
  applyRouteEntrance(root, { animateEntrance });
  return root;
}
