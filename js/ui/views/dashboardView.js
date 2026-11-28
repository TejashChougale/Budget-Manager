import { QUICK_EXPENSE_SHORTCUTS } from '../../domain/constants.js';
import { formatPaiseINR, parseINRToPaise } from '../../domain/money.js';
import { selectDashboardViewModel } from '../../state/selectors.js';
import { el, showToast } from '../dom.js';
import { CATEGORY_LABELS, describeLedgerEntry, formatCivilDateHuman } from '../formatters.js';
import { createIcon } from '../icons.js';

const PACE_TEXT = Object.freeze({
  green: 'On track · Comfortably within daily limit',
  yellow: 'Careful · Approaching today’s limit',
  red: 'Over limit · Slow down today',
});

/**
 * Renders the student-focused Dashboard view strictly from ledger-derived selectors.
 * @param {object} store
 * @param {{
 *   onOpenEntryModal: (opts: object) => void,
 *   onNavigate: (route: string) => void
 * }} actions
 */
export function renderDashboardView(store, { onOpenEntryModal, onNavigate }) {
  const state = store.getState();
  const today = store.getToday();
  const vm = selectDashboardViewModel(state, today);
  const showPaise = state.settings.showPaiseInSummary;
  const fmt = (p) => formatPaiseINR(p, { showPaise });
  const fmtExact = (p) => formatPaiseINR(p, { showPaise: true });

  const container = el('div', { className: 'dashboard-grid' });

  // Previous-Period Rollover Summary banner (shown after an automatic rollover)
  if (vm.previousPeriodSummary) {
    const sum = vm.previousPeriodSummary;
    const rolloverNote =
      sum.sweptToSavingsPaise > 0
        ? `Moved ${fmtExact(sum.sweptToSavingsPaise)} leftover to Savings.`
        : `Carried ${fmtExact(sum.carriedForwardPaise)} leftover forward.`;

    const summaryBanner = el(
      'div',
      { className: 'glass-card notice-banner notice-banner--info', role: 'status' },
      createIcon('check', 18),
      el(
        'div',
        { className: 'notice-banner__body notice-banner__body--row' },
        el(
          'div',
          {},
          el(
            'strong',
            {},
            `Previous Period Summary (${formatCivilDateHuman(sum.startDate)} – ${formatCivilDateHuman(sum.endDate)})`
          ),
          el(
            'p',
            {},
            `Spent ${fmt(sum.variableExpensePaise + sum.fixedExpensePaise)} · ${rolloverNote}${sum.carriedUnpaidBillsPaise > 0 ? ` · ${fmt(sum.carriedUnpaidBillsPaise)} unpaid bills carried` : ''}`
          )
        ),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--xs btn--ghost',
            onClick: () => store.dismissRolloverSummary(sum.periodKey),
          },
          'Dismiss'
        )
      )
    );
    container.appendChild(summaryBanner);
  }

  // Negative balance warnings (non-blocking)
  if (vm.warnings.length > 0) {
    const warnCard = el(
      'div',
      { className: 'glass-card notice-banner notice-banner--warning', role: 'status' },
      createIcon('alert', 18),
      el(
        'div',
        { className: 'notice-banner__body' },
        ...vm.warnings.map((w) => el('p', {}, `${w.message} (${fmtExact(w.balancePaise)})`))
      )
    );
    container.appendChild(warnCard);
  }

  // Hero Safe-to-Spend Today + Daily Pace Indicator
  const s2s = vm.safeToSpend;
  let heroMeta = `${s2s.daysRemaining} ${s2s.daysRemaining === 1 ? 'day' : 'days'} left in period · Daily cap ${fmt(s2s.dailyCapTodayPaise)}`;
  let statusBadge = null;

  if (s2s.deficitPaise > 0) {
    statusBadge = el('span', { className: 'pill pill--danger' }, `Reserve shortfall ${fmt(s2s.deficitPaise)}`);
    heroMeta = `Available Cash + UPI is below your unpaid bills, savings target, or reserve.`;
  } else if (s2s.overspentTodayPaise > 0) {
    statusBadge = el('span', { className: 'pill pill--danger' }, `Overspent today by ${fmt(s2s.overspentTodayPaise)}`);
  } else if (s2s.spentTodayPaise > 0) {
    statusBadge = el('span', { className: 'pill pill--neutral' }, `Spent today ${fmt(s2s.spentTodayPaise)}`);
  }

  const pacePill = el(
    'span',
    { className: `pace-pill pace-pill--${s2s.paceStatus}` },
    el('span', { className: `pace-dot pace-dot--${s2s.paceStatus}`, 'aria-hidden': 'true' }),
    PACE_TEXT[s2s.paceStatus]
  );

  const periodRangeText = vm.activePeriod
    ? `${formatCivilDateHuman(vm.activePeriod.startDate)} – ${formatCivilDateHuman(vm.activePeriod.endDate)}`
    : '';

  const heroCard = el(
    'section',
    { className: 'glass-card hero-card' },
    el(
      'div',
      { className: 'hero-card__top' },
      el('span', { className: 'eyebrow' }, 'Safe-to-Spend Today'),
      el('span', { className: 'period-chip' }, periodRangeText)
    ),
    el(
      'div',
      { className: 'hero-card__value-row' },
      el('div', { className: 'hero-card__amount tabular' }, fmt(s2s.safeToSpendTodayPaise)),
      statusBadge
    ),
    el('div', { className: 'hero-card__pace' }, pacePill),
    el('p', { className: 'hero-card__meta' }, heroMeta),
    el(
      'div',
      { className: 'hero-card__divider' },
      el(
        'div',
        { className: 'stat-inline' },
        el('span', { className: 'stat-inline__label' }, 'Total Available (Cash + UPI)'),
        el('strong', { className: 'tabular' }, fmtExact(vm.balances.spendableBalance))
      ),
      s2s.unpaidFixedPaise > 0
        ? el(
            'div',
            { className: 'stat-inline' },
            el('span', { className: 'stat-inline__label' }, 'Reserved for Fixed Bills'),
            el('span', { className: 'tabular text-muted' }, fmt(s2s.unpaidFixedPaise))
          )
        : null,
      vm.protectedReservePaise > 0
        ? el(
            'div',
            { className: 'stat-inline' },
            el('span', { className: 'stat-inline__label' }, 'Protected Reserve'),
            el('span', { className: 'tabular text-muted' }, fmt(vm.protectedReservePaise))
          )
        : null
    )
  );

  // Student Quick-Add Expense Bar (1-2 taps on mobile)
  let quickCategory = QUICK_EXPENSE_SHORTCUTS[0].category;
  let quickBucket = state.settings.defaultSpendBucket;
  const quickErr = el('div', { className: 'form-error', role: 'alert', hidden: true });
  const quickAmountInput = el('input', {
    id: 'quick-expense-amount',
    type: 'text',
    inputMode: 'decimal',
    placeholder: 'Amount ₹',
    'aria-label': 'Quick expense amount in rupees',
  });

  const shortcutBtns = [];
  const shortcutsRow = el('div', {
    className: 'quick-shortcuts',
    role: 'group',
    'aria-label': 'Expense category shortcuts',
  });
  for (const item of QUICK_EXPENSE_SHORTCUTS) {
    const btn = el(
      'button',
      {
        type: 'button',
        className: `filter-pill ${quickCategory === item.category ? 'filter-pill--active' : ''}`,
        onClick: () => {
          quickCategory = item.category;
          for (const b of shortcutBtns) {
            b.classList.toggle('filter-pill--active', b.dataset.cat === quickCategory);
          }
        },
      },
      item.label
    );
    btn.dataset.cat = item.category;
    shortcutBtns.push(btn);
    shortcutsRow.appendChild(btn);
  }

  const bucketBtns = {};
  const bucketToggle = el('div', { className: 'quick-bucket-toggle', role: 'group', 'aria-label': 'Payment mode' });
  for (const b of ['upi', 'cash']) {
    const btn = el(
      'button',
      {
        type: 'button',
        className: `quick-bucket-btn ${quickBucket === b ? 'quick-bucket-btn--active' : ''}`,
        onClick: () => {
          quickBucket = b;
          bucketBtns.upi.classList.toggle('quick-bucket-btn--active', quickBucket === 'upi');
          bucketBtns.cash.classList.toggle('quick-bucket-btn--active', quickBucket === 'cash');
        },
      },
      b === 'upi' ? 'UPI' : 'Cash'
    );
    bucketBtns[b] = btn;
    bucketToggle.appendChild(btn);
  }

  const quickAddCard = el(
    'form',
    {
      className: 'glass-card quick-add-card',
      noValidate: true,
      onSubmit: (e) => {
        e.preventDefault();
        quickErr.hidden = true;
        try {
          const amountPaise = parseINRToPaise(quickAmountInput.value, { allowZero: false });
          const label = QUICK_EXPENSE_SHORTCUTS.find((s) => s.category === quickCategory)?.label || '';
          store.logTransaction({
            type: 'expense',
            bucket: quickBucket,
            category: quickCategory,
            amountPaise,
            effectiveDate: today,
            periodKey: vm.activePeriod.periodKey,
            note: label,
          });
          showToast(`Logged ${formatPaiseINR(amountPaise)} (${label}).`, 'success');
        } catch (err) {
          quickErr.textContent = err.message || 'Enter a valid amount.';
          quickErr.hidden = false;
        }
      },
    },
    el(
      'div',
      { className: 'card-head card-head--compact' },
      el('h2', { className: 'card-title' }, 'Quick Expense'),
      bucketToggle
    ),
    quickErr,
    shortcutsRow,
    el(
      'div',
      { className: 'quick-add-row' },
      quickAmountInput,
      el('button', { type: 'submit', className: 'btn btn--primary' }, 'Add Expense')
    )
  );

  // Quick Actions
  const quickActions = el(
    'section',
    { className: 'quick-actions', 'aria-label': 'Quick actions' },
    el(
      'button',
      {
        type: 'button',
        className: 'glass-btn quick-action',
        onClick: () => onOpenEntryModal({ mode: 'income' }),
      },
      el('span', { className: 'quick-action__icon quick-action__icon--income' }, createIcon('income', 18)),
      el('span', {}, 'Add Income')
    ),
    el(
      'button',
      {
        type: 'button',
        className: 'glass-btn quick-action',
        onClick: () => onOpenEntryModal({ mode: 'expense' }),
      },
      el('span', { className: 'quick-action__icon quick-action__icon--expense' }, createIcon('expense', 18)),
      el('span', {}, 'Add Expense')
    ),
    el(
      'button',
      {
        type: 'button',
        className: 'glass-btn quick-action',
        onClick: () => onOpenEntryModal({ mode: 'transfer' }),
      },
      el('span', { className: 'quick-action__icon quick-action__icon--transfer' }, createIcon('transfer', 18)),
      el('span', {}, 'Transfer')
    ),
    el(
      'button',
      {
        type: 'button',
        className: 'glass-btn quick-action',
        onClick: () => onNavigate('history'),
      },
      el('span', { className: 'quick-action__icon quick-action__icon--history' }, createIcon('history', 18)),
      el('span', {}, 'View History')
    )
  );

  // Wallet Cards
  const walletsRow = el(
    'section',
    { className: 'wallets-grid', 'aria-label': 'Wallet balances' },
    el(
      'div',
      { className: 'glass-card wallet-card' },
      el('div', { className: 'wallet-card__head' }, el('span', { className: 'wallet-badge wallet-badge--cash' }, createIcon('cash', 16), 'Cash')),
      el('div', { className: `wallet-card__amount tabular ${vm.balances.cash < 0 ? 'text-danger' : ''}` }, fmtExact(vm.balances.cash))
    ),
    el(
      'div',
      { className: 'glass-card wallet-card' },
      el('div', { className: 'wallet-card__head' }, el('span', { className: 'wallet-badge wallet-badge--upi' }, createIcon('upi', 16), 'UPI')),
      el('div', { className: `wallet-card__amount tabular ${vm.balances.upi < 0 ? 'text-danger' : ''}` }, fmtExact(vm.balances.upi))
    ),
    el(
      'div',
      { className: 'glass-card wallet-card' },
      el('div', { className: 'wallet-card__head' }, el('span', { className: 'wallet-badge wallet-badge--savings' }, createIcon('savings', 16), 'Savings')),
      el('div', { className: 'wallet-card__amount tabular' }, fmtExact(vm.balances.savings))
    )
  );

  // Monthly Overview Card
  const allowanceDisplay =
    vm.expectedAllowancePaise > 0
      ? fmt(vm.expectedAllowancePaise)
      : fmt(vm.receivedAllowancePaise);

  const allowanceSub =
    vm.expectedAllowancePaise > 0
      ? `Received ${fmt(vm.receivedAllowancePaise)}${vm.extraIncomePaise > 0 ? ` · Extra ${fmt(vm.extraIncomePaise)}` : ''}`
      : `Logged this period${vm.extraIncomePaise > 0 ? ` · Extra ${fmt(vm.extraIncomePaise)}` : ''}`;

  const overviewCard = el(
    'section',
    { className: 'glass-card summary-card' },
    el(
      'div',
      { className: 'card-head' },
      el('h2', { className: 'card-title' }, 'This Period'),
      el(
        'button',
        { type: 'button', className: 'link-btn', onClick: () => onNavigate('bills') },
        vm.fixedBills.unpaidCount > 0 || vm.splitSummary.totalOutstandingPaise > 0
          ? `${vm.fixedBills.unpaidCount} Bills · ${fmt(vm.splitSummary.totalOutstandingPaise)} Owed`
          : 'Bills & Splits'
      )
    ),
    el(
      'div',
      { className: 'summary-metrics' },
      el(
        'div',
        { className: 'metric-box' },
        el('span', { className: 'metric-box__label' }, 'Monthly Allowance'),
        el('strong', { className: 'metric-box__val tabular' }, allowanceDisplay),
        el('span', { className: 'metric-box__sub' }, allowanceSub)
      ),
      el(
        'div',
        { className: 'metric-box' },
        el('span', { className: 'metric-box__label' }, 'Spent This Month'),
        el('strong', { className: 'metric-box__val tabular' }, fmt(vm.totalSpentThisMonthPaise)),
        el('span', { className: 'metric-box__sub' }, 'Net of refunds')
      ),
      el(
        'div',
        { className: 'metric-box' },
        el('span', { className: 'metric-box__label' }, 'Remaining Allowance'),
        el(
          'strong',
          { className: `metric-box__val tabular ${vm.remainingAllowancePaise < 0 ? 'text-danger' : ''}` },
          fmt(vm.remainingAllowancePaise)
        ),
        vm.savingsTargetPaise > 0
          ? el(
              'span',
              { className: 'metric-box__sub' },
              `Saved ${fmt(vm.netSavedThisPeriodPaise)} / ${fmt(vm.savingsTargetPaise)}`
            )
          : el('span', { className: 'metric-box__sub' }, 'Allowance minus spent')
      )
    )
  );

  // Category-Wise Spending Progress Bars
  const catCard = el(
    'section',
    { className: 'glass-card' },
    el(
      'div',
      { className: 'card-head' },
      el('h2', { className: 'card-title' }, 'Category Breakdown'),
      el('span', { className: 'field-hint tabular' }, fmt(vm.categoryBreakdown.totalNetSpentPaise))
    )
  );
  if (vm.categoryBreakdown.categories.length === 0) {
    catCard.appendChild(
      el('p', { className: 'empty-hint' }, 'Category bars appear once you log expenses in this period.')
    );
  } else {
    const barsList = el('div', { className: 'category-bars' });
    for (const item of vm.categoryBreakdown.categories.slice(0, 6)) {
      const pct = Math.max(4, Math.min(100, item.percent));
      const fill = el('div', { className: 'category-bar__fill' });
      fill.style.width = `${pct}%`;

      barsList.appendChild(
        el(
          'div',
          { className: 'category-bar' },
          el(
            'div',
            { className: 'category-bar__meta' },
            el('span', { className: 'category-bar__name' }, CATEGORY_LABELS[item.category] || item.category),
            el('span', { className: 'category-bar__val tabular' }, `${fmt(item.amountPaise)} (${item.percent}%)`)
          ),
          el('div', { className: 'category-bar__track', role: 'progressbar', 'aria-valuenow': String(item.percent), 'aria-valuemin': '0', 'aria-valuemax': '100' }, fill)
        )
      );
    }
    catCard.appendChild(barsList);
  }

  // Recent Transactions Card
  const recentList = el('div', { className: 'tx-list' });
  if (vm.recentTransactions.length === 0) {
    recentList.appendChild(
      el(
        'p',
        { className: 'empty-hint' },
        'No transactions recorded yet. Use Quick Expense or the buttons above.'
      )
    );
  } else {
    for (const { entry, permissions } of vm.recentTransactions) {
      const info = describeLedgerEntry(entry, { showPaise: true });
      const row = el(
        'div',
        {
          className: `tx-row ${permissions.editable ? 'tx-row--interactive' : ''}`,
          role: permissions.editable ? 'button' : undefined,
          tabIndex: permissions.editable ? 0 : undefined,
          onClick: permissions.editable ? () => onOpenEntryModal({ editingEntry: entry }) : undefined,
          onKeyDown: permissions.editable
            ? (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onOpenEntryModal({ editingEntry: entry });
                }
              }
            : undefined,
        },
        el('span', { className: `tx-icon tx-icon--${info.tone}` }, createIcon(info.icon, 16)),
        el(
          'div',
          { className: 'tx-row__main' },
          el('div', { className: 'tx-row__title' }, info.title),
          el(
            'div',
            { className: 'tx-row__sub' },
            `${formatCivilDateHuman(entry.effectiveDate)} · ${info.walletLabel}${entry.note ? ` · ${entry.note}` : ''}`
          )
        ),
        el('div', { className: `tx-row__amt tabular tx-amt--${info.tone}` }, info.signedAmount)
      );
      recentList.appendChild(row);
    }
  }

  const recentCard = el(
    'section',
    { className: 'glass-card recent-card' },
    el(
      'div',
      { className: 'card-head' },
      el('h2', { className: 'card-title' }, 'Recent Transactions'),
      el('button', { type: 'button', className: 'link-btn', onClick: () => onNavigate('history') }, 'View all')
    ),
    recentList
  );

  const leftCol = el('div', { className: 'dashboard-col' }, heroCard, quickAddCard, quickActions, walletsRow);
  const rightCol = el('div', { className: 'dashboard-col' }, overviewCard, catCard, recentCard);
  container.append(leftCol, rightCol);
  return container;
}
