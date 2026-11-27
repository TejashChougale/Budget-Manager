import { formatPaiseINR } from '../../domain/money.js';
import { selectDashboardViewModel } from '../../state/selectors.js';
import { el } from '../dom.js';
import { describeLedgerEntry, formatCivilDateHuman } from '../formatters.js';
import { createIcon } from '../icons.js';

/**
 * Renders the Dashboard view from live store selectors.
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

  // Hero Safe-to-Spend Today card
  const s2s = vm.safeToSpend;
  let heroMeta = `${s2s.daysRemaining} ${s2s.daysRemaining === 1 ? 'day' : 'days'} left in period · Daily cap ${fmt(s2s.dailyCapTodayPaise)}`;
  let statusBadge = null;

  if (s2s.deficitPaise > 0) {
    statusBadge = el('span', { className: 'pill pill--danger' }, `Reserve shortfall ${fmt(s2s.deficitPaise)}`);
    heroMeta = `Available Cash + UPI is below your reserved buffer or savings target.`;
  } else if (s2s.overspentTodayPaise > 0) {
    statusBadge = el('span', { className: 'pill pill--danger' }, `Overspent today by ${fmt(s2s.overspentTodayPaise)}`);
  } else if (s2s.spentTodayPaise > 0) {
    statusBadge = el('span', { className: 'pill pill--neutral' }, `Spent today ${fmt(s2s.spentTodayPaise)}`);
  }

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
      el(
        'div',
        { className: 'wallet-card__head' },
        el('span', { className: 'wallet-badge wallet-badge--cash' }, createIcon('cash', 16), 'Cash')
      ),
      el('div', { className: `wallet-card__amount tabular ${vm.balances.cash < 0 ? 'text-danger' : ''}` }, fmtExact(vm.balances.cash))
    ),
    el(
      'div',
      { className: 'glass-card wallet-card' },
      el(
        'div',
        { className: 'wallet-card__head' },
        el('span', { className: 'wallet-badge wallet-badge--upi' }, createIcon('upi', 16), 'UPI')
      ),
      el('div', { className: `wallet-card__amount tabular ${vm.balances.upi < 0 ? 'text-danger' : ''}` }, fmtExact(vm.balances.upi))
    ),
    el(
      'div',
      { className: 'glass-card wallet-card' },
      el(
        'div',
        { className: 'wallet-card__head' },
        el('span', { className: 'wallet-badge wallet-badge--savings' }, createIcon('savings', 16), 'Savings')
      ),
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
    el('h2', { className: 'card-title' }, 'This Period'),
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
        el('span', { className: 'metric-box__sub' }, 'Excludes transfers & opening')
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

  // Recent Transactions Card
  const recentList = el('div', { className: 'tx-list' });
  if (vm.recentTransactions.length === 0) {
    recentList.appendChild(
      el(
        'p',
        { className: 'empty-hint' },
        'No transactions recorded yet. Use Add Income, Add Expense, or Transfer above.'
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
      el(
        'button',
        {
          type: 'button',
          className: 'link-btn',
          onClick: () => onNavigate('history'),
        },
        'View all'
      )
    ),
    recentList
  );

  const leftCol = el('div', { className: 'dashboard-col' }, heroCard, quickActions, walletsRow);
  const rightCol = el('div', { className: 'dashboard-col' }, overviewCard, recentCard);
  container.append(leftCol, rightCol);
  return container;
}
