import { buildMonthlyReportData } from '../../domain/analytics.js';
import { MAX_GOAL_NAME_LENGTH, QUICK_EXPENSE_SHORTCUTS } from '../../domain/constants.js';
import { diffDays } from '../../domain/dates.js';
import { formatPaiseINR, parseINRToPaise } from '../../domain/money.js';
import {
  selectDashboardViewModel,
  selectPendingRecurringOccurrences,
  selectSavingsGoalsViewModel,
  selectSmartSpendingInsights,
  selectUpcomingRecurringOccurrences,
} from '../../state/selectors.js';
import { generateMonthlyReportPdf } from '../../storage/pdfReport.js';
import { animateCountUpPaise, applyRouteEntrance } from '../animate.js';
import { createIncomeExpenseBarChart, createSpendingRing } from '../charts.js';
import { downloadBlob, el, showToast } from '../dom.js';
import {
  BUCKET_LABELS,
  CATEGORY_LABELS,
  RECURRING_FREQUENCY_LABELS,
  RECURRING_KIND_LABELS,
  describeLedgerEntry,
  formatCivilDateHuman,
  formatRecurringDetailLabel,
  paiseToEditableString,
} from '../formatters.js';
import { createIcon } from '../icons.js';
import { createSmartInsightsSection, resolveInsightHistoryPreset } from '../smartInsights.js';

const PACE_TEXT = Object.freeze({
  green: 'On track · Comfortably within daily limit',
  yellow: 'Careful · Approaching today’s limit',
  red: 'Over limit · Slow down today',
});

function getTimeGreeting() {
  try {
    const h = new Date().getHours();
    if (h < 12) return 'Good morning';
    if (h < 17) return 'Good afternoon';
    return 'Good evening';
  } catch {
    return 'Welcome back';
  }
}

/**
 * Renders the Dashboard view strictly from ledger-derived selectors.
 * @param {object} store
 * @param {{
 *   onOpenEntryModal: (opts: object) => void,
 *   onNavigate: (route: string) => void,
 *   summaryPeriodKey?: string | null,
 *   onSelectSummaryPeriod?: (key: string) => void,
 *   selectedQuickBucket?: string | null,
 *   onSelectQuickBucket?: (bucket: string) => void,
 *   recurringUiState?: { busyKeys: Map<string, string>, errorMessage: string | null } | null,
 *   onRecurringUiChange?: () => void,
 *   animateEntrance?: boolean,
 *   newlyAddedEntryId?: string | null,
 *   selectViewModel?: typeof selectDashboardViewModel
 * }} actions
 */
export function renderDashboardView(
  store,
  {
    initialState = null,
    onOpenEntryModal,
    onNavigate,
    summaryPeriodKey = null,
    onSelectSummaryPeriod,
    selectedQuickBucket = null,
    onSelectQuickBucket,
    recurringUiState = null,
    onRecurringUiChange = null,
    animateEntrance = false,
    newlyAddedEntryId = null,
    selectViewModel = selectDashboardViewModel,
  } = {}
) {
  const state = initialState ?? store.getState();
  const today = store.getToday();
  const vm = selectViewModel(state, today, { summaryPeriodKey });
  const showPaise = state.settings.showPaiseInSummary;
  const fmt = (p) => formatPaiseINR(p, { showPaise });
  const fmtExact = (p) => formatPaiseINR(p, { showPaise: true });

  const container = el('div', {
    className: `dashboard-grid${animateEntrance ? ' bm-page-enter' : ''}`,
  });

  // Previous-Period Rollover Summary banner
  if (vm.previousPeriodSummary) {
    const sum = vm.previousPeriodSummary;
    const rolloverNote =
      sum.sweptToSavingsPaise > 0
        ? `Moved ${fmtExact(sum.sweptToSavingsPaise)} leftover to Savings.`
        : `Carried ${fmtExact(sum.carriedForwardPaise)} leftover forward.`;

    container.appendChild(
      el(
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
      )
    );
  }

  // Negative balance warnings
  if (vm.warnings.length > 0) {
    container.appendChild(
      el(
        'div',
        { className: 'glass-card notice-banner notice-banner--warning', role: 'status' },
        createIcon('alert', 18),
        el(
          'div',
          { className: 'notice-banner__body' },
          ...vm.warnings.map((w) => el('p', {}, `${w.message} (${fmtExact(w.balancePaise)})`))
        )
      )
    );
  }

  // Welcome / Greeting & Active Cycle Progress Strip (spans full width cleanly above columns)
  if (vm.activePeriod) {
    const totalPeriodDays = Math.max(1, diffDays(vm.activePeriod.startDate, vm.activePeriod.endDate) + 1);
    const elapsedDays = Math.max(
      1,
      Math.min(totalPeriodDays, diffDays(vm.activePeriod.startDate, today) + 1)
    );
    const cyclePct = Math.round((elapsedDays / totalPeriodDays) * 100);

    container.appendChild(
      el(
        'header',
        { className: 'dashboard-welcome' },
        el(
          'div',
          { className: 'dashboard-welcome__left' },
          el('h1', { className: 'dashboard-welcome__title' }, `${getTimeGreeting()} · ${formatCivilDateHuman(today)}`),
          el(
            'p',
            { className: 'dashboard-welcome__sub' },
            `Cycle ${formatCivilDateHuman(vm.activePeriod.startDate)} – ${formatCivilDateHuman(vm.activePeriod.endDate)} · Income ${fmt(vm.totalIncomeThisMonthPaise)} · Expenses ${fmt(vm.totalSpentThisMonthPaise)}`
          )
        ),
        el(
          'div',
          { className: 'dashboard-welcome__right' },
          el(
            'div',
            { className: 'cycle-progress' },
            el(
              'div',
              { className: 'cycle-progress__label tabular' },
              el('span', {}, `Day ${elapsedDays} of ${totalPeriodDays}`),
              el('span', {}, `${cyclePct}%`)
            ),
            el(
              'div',
              { className: 'cycle-progress__track' },
              el('div', { className: 'cycle-progress__fill', style: `width: ${cyclePct}%` })
            )
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--secondary btn--sm',
              onClick: () => onNavigate?.('analytics'),
            },
            createIcon('analytics', 15),
            'Analytics'
          )
        )
      )
    );
  }

  // Hero Safe-to-Spend Today + Progressive Spending Ring + Daily Pace Indicator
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

  const heroAmountEl = el('div', { className: 'hero-card__amount tabular' });
  animateCountUpPaise(heroAmountEl, s2s.safeToSpendTodayPaise, fmt, { shouldAnimate: animateEntrance });

  const todayCapUsedPct =
    s2s.deficitPaise > 0
      ? 100
      : s2s.dailyCapTodayPaise > 0
        ? Math.min(100, Math.round((s2s.spentTodayPaise * 100) / s2s.dailyCapTodayPaise))
        : s2s.spentTodayPaise > 0
          ? 100
          : 0;
  const ringTone =
    s2s.paceStatus === 'red' ? 'danger' : s2s.paceStatus === 'yellow' ? 'warning' : 'normal';

  const spendingRingEl = createSpendingRing({
    percent: todayCapUsedPct,
    sublabel: s2s.deficitPaise > 0 ? 'Limit' : 'Daily',
    tone: ringTone,
    ariaLabel: `Today's daily spending usage: ${todayCapUsedPct}%`,
    animate: animateEntrance,
  });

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
      { className: 'hero-card__body' },
      el(
        'div',
        { className: 'hero-card__primary' },
        el(
          'div',
          { className: 'hero-card__value-row' },
          heroAmountEl,
          statusBadge
        ),
        el('div', { className: 'hero-card__pace' }, pacePill),
        el('p', { className: 'hero-card__meta' }, heroMeta)
      ),
      el(
        'div',
        { className: 'hero-card__ring-wrap' },
        spendingRingEl,
        el('span', { className: 'field-hint tabular' }, `${fmt(s2s.spentTodayPaise)} / ${fmt(s2s.dailyCapTodayPaise)}`)
      )
    ),
    el(
      'div',
      { className: 'hero-card__divider' },
      el(
        'div',
        { className: 'stat-inline' },
        el('span', { className: 'stat-inline__label' }, 'Total Available (Cash + UPI)'),
        el('strong', { className: 'tabular' }, fmtExact(vm.balances.spendableBalance))
      ),
      el(
        'div',
        { className: 'stat-inline' },
        el('span', { className: 'stat-inline__label' }, 'Income This Period'),
        el('strong', { className: 'tabular text-positive' }, fmt(vm.totalIncomeThisMonthPaise))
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
    ),
    el(
      'div',
      { className: 'streak-strip' },
      el(
        'span',
        {
          className: 'streak-badge streak-badge--budget',
          title: 'Consecutive completed days up to yesterday with net eligible spending within that day’s safe daily limit.',
        },
        createIcon('flame', 13),
        el('strong', { className: 'tabular' }, `${vm.streaks.withinBudgetStreak}d`),
        ' Within-Budget'
      ),
      el(
        'span',
        {
          className: 'streak-badge streak-badge--nospend',
          title: 'Consecutive completed days up to yesterday with ₹0 net eligible spending (excludes transfers & savings).',
        },
        createIcon('check', 13),
        el('strong', { className: 'tabular' }, `${vm.streaks.noSpendStreak}d`),
        ' No-Spend'
      ),
      el('span', { className: 'streak-strip__hint' }, 'Completed days (excludes today)')
    )
  );

  // Quick-Add Expense Bar
  let quickCategory = QUICK_EXPENSE_SHORTCUTS[0].category;
  let quickBucket = selectedQuickBucket || state.settings.defaultSpendBucket;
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
          onSelectQuickBucket?.(b);
          bucketBtns.upi.classList.toggle('quick-bucket-btn--active', quickBucket === 'upi');
          bucketBtns.cash.classList.toggle('quick-bucket-btn--active', quickBucket === 'cash');
        },
      },
      b === 'upi' ? 'UPI' : 'Cash'
    );
    bucketBtns[b] = btn;
    bucketToggle.appendChild(btn);
  }

  let quickChipBusy = false;
  const oneTapChipsEl = el('div', { className: 'quick-chips-wrap' });
  if (vm.quickSpendShortcuts.length > 0) {
    const chipsHead = el(
      'div',
      { className: 'quick-chips-head' },
      el('span', { className: 'field-hint' }, 'One-Tap Spend'),
      el(
        'button',
        { type: 'button', className: 'link-btn link-btn--xs', onClick: () => onNavigate('settings') },
        'Customize'
      )
    );
    const chipsRow = el('div', {
      className: 'quick-chips-row',
      role: 'group',
      'aria-label': 'One-tap frequent spend chips',
    });
    for (const sc of vm.quickSpendShortcuts) {
      const chipBtn = el(
        'button',
        {
          type: 'button',
          className: 'quick-chip',
          onClick: () => {
            if (quickChipBusy) return;
            quickChipBusy = true;
            try {
              const res = store.logQuickSpendShortcut(sc.id, quickBucket);
              if (res.duplicateBlocked) {
                showToast(`Already logged ${sc.name} — tap again in a moment.`, 'info');
              } else {
                showToast(
                  `Logged ${formatPaiseINR(sc.amountPaise, { showPaise: false })} ${sc.name} (${quickBucket.toUpperCase()}).`,
                  'success'
                );
              }
            } catch (err) {
              quickErr.textContent = err.message || 'Unable to log shortcut.';
              quickErr.hidden = false;
            } finally {
              window.setTimeout(() => {
                quickChipBusy = false;
              }, 300);
            }
          },
        },
        el('strong', { className: 'tabular' }, formatPaiseINR(sc.amountPaise, { showPaise: false })),
        el('span', {}, sc.name)
      );
      chipsRow.appendChild(chipBtn);
    }
    oneTapChipsEl.append(chipsHead, chipsRow);
  }

  const quickAddCard = el(
    'form',
    {
      className: 'glass-card quick-add-card card-accent--rose',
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
      el(
        'div',
        { className: 'card-title-wrap' },
        el('span', { className: 'card-badge card-badge--rose' }, createIcon('expense', 15)),
        el('h2', { className: 'card-title' }, 'Quick Expense')
      ),
      bucketToggle
    ),
    quickErr,
    oneTapChipsEl,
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
        dataset: { quickAction: 'transfer' },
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
  const cashValEl = el('div', { className: `wallet-card__amount tabular ${vm.balances.cash < 0 ? 'text-danger' : ''}` });
  animateCountUpPaise(cashValEl, vm.balances.cash, fmtExact, { shouldAnimate: animateEntrance });
  const upiValEl = el('div', { className: `wallet-card__amount tabular ${vm.balances.upi < 0 ? 'text-danger' : ''}` });
  animateCountUpPaise(upiValEl, vm.balances.upi, fmtExact, { shouldAnimate: animateEntrance });
  const savingsValEl = el('div', { className: 'wallet-card__amount tabular' });
  animateCountUpPaise(savingsValEl, vm.balances.savings, fmtExact, { shouldAnimate: animateEntrance });

  const walletsRow = el(
    'section',
    { className: 'wallets-grid', 'aria-label': 'Wallet balances' },
    el(
      'div',
      { className: 'glass-card glass-card--interactive wallet-card wallet-card--cash' },
      el('div', { className: 'wallet-card__head' }, el('span', { className: 'wallet-badge wallet-badge--cash' }, createIcon('cash', 16), 'Cash')),
      cashValEl,
      el('span', { className: 'wallet-card__hint' }, 'Physical spendable')
    ),
    el(
      'div',
      { className: 'glass-card glass-card--interactive wallet-card wallet-card--upi' },
      el('div', { className: 'wallet-card__head' }, el('span', { className: 'wallet-badge wallet-badge--upi' }, createIcon('upi', 16), 'UPI')),
      upiValEl,
      el('span', { className: 'wallet-card__hint' }, 'Bank & digital')
    ),
    el(
      'div',
      { className: 'glass-card glass-card--interactive wallet-card wallet-card--savings' },
      el('div', { className: 'wallet-card__head' }, el('span', { className: 'wallet-badge wallet-badge--savings' }, createIcon('savings', 16), 'Savings')),
      savingsValEl,
      el('span', { className: 'wallet-card__hint' }, 'Reserve & goals')
    )
  );

  // Pending Paybacks Card
  const openSplits = vm.splitSummary.items.filter((i) => i.derived.outstandingPaise > 0);
  const paybacksCard = el(
    'section',
    { className: 'glass-card summary-card card-accent--amber' },
    el(
      'div',
      { className: 'card-head card-head--compact' },
      el(
        'div',
        { className: 'card-title-wrap' },
        el('span', { className: 'card-badge card-badge--amber' }, createIcon('split', 15)),
        el('h2', { className: 'card-title' }, 'Pending Paybacks')
      ),
      el('button', { type: 'button', className: 'link-btn', onClick: () => onNavigate('bills') }, 'Settle in Bills')
    ),
    openSplits.length === 0
      ? el('p', { className: 'empty-hint' }, 'No pending friend paybacks right now.')
      : el(
          'div',
          { className: 'payback-summary' },
          el(
            'div',
            { className: 'payback-summary__total' },
            el('span', { className: 'text-muted' }, `${openSplits.length} ${openSplits.length === 1 ? 'friend owes' : 'friends owe'} you`),
            el('strong', { className: 'tabular' }, fmtExact(vm.splitSummary.totalOutstandingPaise))
          ),
          el(
            'div',
            { className: 'payback-chips' },
            ...openSplits.slice(0, 4).map(({ split, derived }) =>
              el('span', { className: 'pill pill--warning tabular' }, `${split.friendName}: ${fmt(derived.outstandingPaise)}`)
            )
          )
        )
  );

  // Savings Goals Card
  const goalsCard = el('section', { className: 'glass-card summary-card card-accent--teal' });
  let showAddGoalForm = false;
  let showLeftoverConfirm = false;
  let activeGoalAction = null;

  function renderGoalsCard(initialGoalsVm = null, stateSnapshot = null) {
    goalsCard.textContent = '';
    const latestState = initialGoalsVm ? stateSnapshot : (stateSnapshot ?? store.getState());
    const gVm = initialGoalsVm ?? selectSavingsGoalsViewModel(latestState);
    const goalErr = el('div', { className: 'form-error', role: 'alert', hidden: true });

    const headActions = el(
      'div',
      { className: 'tx-actions' },
      gVm.leftoverSurplus.totalSurplusPaise > 0 && gVm.items.length > 0
        ? el(
            'button',
            {
              type: 'button',
              className: 'btn btn--xs btn--secondary',
              onClick: () => {
                showLeftoverConfirm = !showLeftoverConfirm;
                showAddGoalForm = false;
                renderGoalsCard();
              },
            },
            showLeftoverConfirm ? 'Close' : 'Move Leftover'
          )
        : null,
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn--xs btn--primary',
          dataset: { goalAction: 'create' },
          onClick: () => {
            showAddGoalForm = !showAddGoalForm;
            showLeftoverConfirm = false;
            renderGoalsCard();
          },
        },
        showAddGoalForm ? 'Close' : '+ Goal'
      )
    );

    goalsCard.append(
      el(
        'div',
        { className: 'card-head card-head--compact' },
        el(
          'div',
          { className: 'card-title-wrap' },
          el('span', { className: 'card-badge card-badge--teal' }, createIcon('savings', 15)),
          el('h2', { className: 'card-title' }, 'Savings Goals')
        ),
        headActions
      ),
      el(
        'p',
        { className: 'field-hint tabular' },
        `Unallocated Savings: ${fmtExact(gVm.unallocatedSavingsPaise)} (allocations stay inside your Savings wallet)`
      ),
      goalErr
    );

    if (showAddGoalForm) {
      const gName = el('input', { type: 'text', maxLength: MAX_GOAL_NAME_LENGTH, placeholder: 'e.g. New headphones' });
      const gTarget = el('input', { type: 'text', inputMode: 'decimal', placeholder: 'Target ₹' });
      const gDate = el('input', { type: 'date', min: today, 'aria-label': 'Optional target date' });
      goalsCard.appendChild(
        el(
          'form',
          {
            className: 'split-subcard',
            noValidate: true,
            onSubmit: (e) => {
              e.preventDefault();
              goalErr.hidden = true;
              try {
                const targetPaise = parseINRToPaise(gTarget.value, { allowZero: false });
                store.addSavingsGoal({
                  name: gName.value,
                  targetPaise,
                  targetDate: gDate.value || null,
                });
                showAddGoalForm = false;
                showToast('Savings goal created.', 'success');
              } catch (err) {
                goalErr.textContent = err.message;
                goalErr.hidden = false;
              }
            },
          },
          el(
            'div',
            { className: 'form-grid' },
            el('div', { className: 'field' }, el('label', {}, 'Goal Name'), gName),
            el('div', { className: 'field' }, el('label', {}, 'Target Amount (₹)'), gTarget),
            el('div', { className: 'field' }, el('label', {}, 'Target Date (Optional)'), gDate)
          ),
          el('div', { className: 'form-actions' }, el('button', { type: 'submit', className: 'btn btn--sm btn--primary' }, 'Save Goal'))
        )
      );
    }

    if (showLeftoverConfirm && gVm.leftoverSurplus.totalSurplusPaise > 0 && gVm.items.length > 0) {
      const targetGoalSelect = el('select', { 'aria-label': 'Destination savings goal' });
      for (const { goal } of gVm.items) {
        targetGoalSelect.appendChild(el('option', { value: goal.id }, goal.name));
      }
      const s = gVm.leftoverSurplus;
      goalsCard.appendChild(
        el(
          'div',
          { className: 'confirm-box' },
          el(
            'p',
            {},
            `Move ${fmtExact(s.totalSurplusPaise)} eligible surplus (${fmt(s.upiEligiblePaise)} UPI + ${fmt(s.cashEligiblePaise)} Cash above unpaid bills & protected reserve) to Savings and allocate to:`
          ),
          targetGoalSelect,
          el(
            'div',
            { className: 'confirm-box__actions' },
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn--sm btn--primary',
                onClick: () => {
                  goalErr.hidden = true;
                  try {
                    store.moveLeftoverToGoal({
                      goalId: targetGoalSelect.value,
                      upiAmountPaise: s.upiEligiblePaise,
                      cashAmountPaise: s.cashEligiblePaise,
                      effectiveDate: today,
                    });
                    showLeftoverConfirm = false;
                    showToast(`Moved ${fmtExact(s.totalSurplusPaise)} surplus to Savings Goal.`, 'success');
                  } catch (err) {
                    goalErr.textContent = err.message;
                    goalErr.hidden = false;
                  }
                },
              },
              'Confirm Move Leftover'
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn--sm btn--ghost',
                onClick: () => {
                  showLeftoverConfirm = false;
                  renderGoalsCard();
                },
              },
              'Cancel'
            )
          )
        )
      );
    }

    if (gVm.items.length === 0) {
      goalsCard.appendChild(
        el('p', { className: 'empty-hint' }, 'Create a goal (e.g. Headphones, Emergency fund, College trip) to track progress.')
      );
      return;
    }

    const goalsList = el('div', { className: 'goal-list' });
    for (const { goal, progress } of gVm.items) {
      const fill = el('div', { className: 'category-bar__fill goal-progress__fill' });
      fill.style.width = `${progress.percent}%`;

      const row = el(
        'div',
        { className: 'goal-item' },
        el(
          'div',
          { className: 'goal-item__head' },
          el(
            'div',
            {},
            el('strong', { className: 'goal-item__name' }, goal.name),
            goal.targetDate
              ? el('span', { className: 'field-hint' }, ` · Due ${formatCivilDateHuman(goal.targetDate)}`)
              : null
          ),
          progress.isCompleted
            ? el('span', { className: 'pill pill--savings' }, 'Goal Reached')
            : el('span', { className: 'pill pill--neutral tabular' }, `${progress.percent}%`)
        ),
        el(
          'div',
          { className: 'goal-item__meta tabular' },
          el('span', {}, `${fmt(goal.savedPaise)} of ${fmt(goal.targetPaise)}`),
          !progress.isCompleted
            ? el('span', { className: 'text-muted' }, `${fmt(progress.remainingPaise)} left`)
            : null
        ),
        el(
          'div',
          {
            className: 'category-bar__track',
            role: 'progressbar',
            'aria-valuenow': String(progress.percent),
            'aria-valuemin': '0',
            'aria-valuemax': '100',
          },
          fill
        ),
        el(
          'div',
          { className: 'tx-actions' },
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--xs btn--secondary',
              dataset: {
                goalAction: 'add',
                goalIncomplete: progress.isCompleted ? 'false' : 'true',
              },
              onClick: () => {
                activeGoalAction =
                  activeGoalAction?.goalId === goal.id && activeGoalAction.mode === 'add'
                    ? null
                    : { goalId: goal.id, mode: 'add' };
                renderGoalsCard();
              },
            },
            '+ Add'
          ),
          goal.savedPaise > 0
            ? el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn--xs btn--ghost',
                  onClick: () => {
                    activeGoalAction =
                      activeGoalAction?.goalId === goal.id && activeGoalAction.mode === 'withdraw'
                        ? null
                        : { goalId: goal.id, mode: 'withdraw' };
                    renderGoalsCard();
                  },
                },
                'Withdraw'
              )
            : null,
          el(
            'button',
            {
              type: 'button',
              className: 'icon-btn',
              'aria-label': `Edit ${goal.name}`,
              onClick: () => {
                activeGoalAction =
                  activeGoalAction?.goalId === goal.id && activeGoalAction.mode === 'edit'
                    ? null
                    : { goalId: goal.id, mode: 'edit' };
                renderGoalsCard();
              },
            },
            createIcon('edit', 14)
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'icon-btn icon-btn--danger',
              'aria-label': `Delete ${goal.name}`,
              onClick: () => {
                store.deleteSavingsGoal(goal.id);
                showToast(`Deleted goal "${goal.name}". Savings wallet unchanged.`, 'info');
              },
            },
            createIcon('trash', 14)
          )
        )
      );

      if (activeGoalAction?.goalId === goal.id) {
        if (activeGoalAction.mode === 'add' || activeGoalAction.mode === 'withdraw') {
          const isAdd = activeGoalAction.mode === 'add';
          const amtInput = el('input', { type: 'text', inputMode: 'decimal', placeholder: 'Amount ₹' });
          const walletSel = el(
            'select',
            {},
            el('option', { value: 'savings' }, isAdd ? 'From Unallocated Savings' : 'To Unallocated Savings'),
            el('option', { value: 'upi' }, isAdd ? 'Transfer from UPI' : 'Withdraw to UPI'),
            el('option', { value: 'cash' }, isAdd ? 'Transfer from Cash' : 'Withdraw to Cash')
          );
          row.appendChild(
            el(
              'form',
              {
                className: 'split-subcard',
                noValidate: true,
                onSubmit: (e) => {
                  e.preventDefault();
                  goalErr.hidden = true;
                  try {
                    const amountPaise = parseINRToPaise(amtInput.value, { allowZero: false });
                    if (isAdd) {
                      store.contributeToGoal({
                        goalId: goal.id,
                        amountPaise,
                        source: walletSel.value,
                        effectiveDate: today,
                      });
                      showToast(`Added ${fmtExact(amountPaise)} to "${goal.name}".`, 'success');
                    } else {
                      store.withdrawFromGoal({
                        goalId: goal.id,
                        amountPaise,
                        destination: walletSel.value,
                        effectiveDate: today,
                      });
                      showToast(`Withdrew ${fmtExact(amountPaise)} from "${goal.name}".`, 'info');
                    }
                    activeGoalAction = null;
                  } catch (err) {
                    goalErr.textContent = err.message;
                    goalErr.hidden = false;
                  }
                },
              },
              el('div', { className: 'form-grid' }, amtInput, walletSel),
              el(
                'div',
                { className: 'form-actions' },
                el('button', { type: 'submit', className: 'btn btn--sm btn--primary' }, isAdd ? 'Confirm Add' : 'Confirm Withdraw')
              )
            )
          );
        } else if (activeGoalAction.mode === 'edit') {
          const eName = el('input', { type: 'text', maxLength: MAX_GOAL_NAME_LENGTH, value: goal.name });
          const eTarget = el('input', { type: 'text', inputMode: 'decimal', value: paiseToEditableString(goal.targetPaise) });
          const eDate = el('input', { type: 'date', value: goal.targetDate || '' });
          row.appendChild(
            el(
              'form',
              {
                className: 'split-subcard',
                noValidate: true,
                onSubmit: (e) => {
                  e.preventDefault();
                  goalErr.hidden = true;
                  try {
                    const targetPaise = parseINRToPaise(eTarget.value, { allowZero: false });
                    store.updateSavingsGoal(goal.id, {
                      name: eName.value,
                      targetPaise,
                      targetDate: eDate.value || null,
                    });
                    activeGoalAction = null;
                    showToast('Goal updated.', 'success');
                  } catch (err) {
                    goalErr.textContent = err.message;
                    goalErr.hidden = false;
                  }
                },
              },
              el('div', { className: 'form-grid' }, eName, eTarget, eDate),
              el('div', { className: 'form-actions' }, el('button', { type: 'submit', className: 'btn btn--sm btn--primary' }, 'Save Changes'))
            )
          );
        }
      }

      goalsList.appendChild(row);
    }
    goalsCard.appendChild(goalsList);
  }
  renderGoalsCard(vm.savingsGoals, state);

  // Smart Monthly Summary Card
  const ms = vm.monthlySummary;
  let summaryPeriodControl = el('span', { className: 'period-chip' }, periodRangeText);
  if (vm.availablePeriods.length > 1 && onSelectSummaryPeriod) {
    const sel = el('select', {
      className: 'summary-period-select',
      'aria-label': 'Select period for monthly summary',
      onChange: () => onSelectSummaryPeriod(sel.value),
    });
    for (const p of vm.availablePeriods) {
      sel.appendChild(
        el(
          'option',
          { value: p.periodKey, selected: p.periodKey === vm.summaryPeriodKey },
          `${formatCivilDateHuman(p.startDate)} – ${formatCivilDateHuman(p.endDate)}`
        )
      );
    }
    summaryPeriodControl = sel;
  }

  const downloadPdfBtn = el(
    'button',
    {
      type: 'button',
      className: 'btn btn--ghost btn--xs summary-pdf-btn',
      'aria-label': `Download Monthly Report PDF for ${periodRangeText}`,
      onClick: () => {
        try {
          const report = buildMonthlyReportData(store.getState(), vm.summaryPeriodKey, {
            today: store.getToday(),
          });
          const pdf = generateMonthlyReportPdf(report);
          downloadBlob(pdf.blob, 'application/pdf', pdf.filename);
          showToast(`Downloaded ${pdf.filename}`, 'success');
        } catch (err) {
          showToast(err?.message || 'Could not generate PDF report.', 'danger');
        }
      },
    },
    createIcon('download', 14),
    'Download PDF'
  );

  const monthlySummaryCard = el(
    'section',
    { className: 'glass-card summary-card card-accent--violet' },
    el(
      'div',
      { className: 'card-head' },
      el(
        'div',
        { className: 'card-title-wrap' },
        el('span', { className: 'card-badge card-badge--violet' }, createIcon('analytics', 15)),
        el('h2', { className: 'card-title' }, 'Monthly Summary')
      ),
      el('div', { className: 'summary-head-actions' }, summaryPeriodControl, downloadPdfBtn)
    )
  );

  if (!ms.hasExpenses) {
    monthlySummaryCard.appendChild(
      el('p', { className: 'empty-hint' }, 'No eligible expenses logged in this period yet.')
    );
  } else {
    const cashBar = el('div', { className: 'split-bar__cash' });
    cashBar.style.width = `${ms.cashPercent}%`;
    const upiBar = el('div', { className: 'split-bar__upi' });
    upiBar.style.width = `${ms.upiPercent}%`;
    const topSharePct =
      ms.totalSpentPaise > 0 && ms.topCategory
        ? Math.round((ms.topCategory.amountPaise * 100) / ms.totalSpentPaise)
        : 0;

    monthlySummaryCard.append(
      el(
        'div',
        { className: 'summary-highlights' },
        el(
          'div',
          { className: 'metric-box' },
          el('span', { className: 'metric-box__label' }, 'Top Category'),
          el('strong', { className: 'metric-box__val' }, CATEGORY_LABELS[ms.topCategory.category] || ms.topCategory.category),
          el('span', { className: 'metric-box__sub tabular' }, `${fmt(ms.topCategory.amountPaise)} (${topSharePct}%)`)
        ),
        el(
          'div',
          { className: 'metric-box' },
          el('span', { className: 'metric-box__label' }, 'Highest Weekday'),
          el('strong', { className: 'metric-box__val' }, ms.highestWeekday ? ms.highestWeekday.weekdayName : '—'),
          el(
            'span',
            { className: 'metric-box__sub tabular' },
            ms.highestWeekday ? fmt(ms.highestWeekday.amountPaise) : ''
          )
        )
      ),
      el(
        'div',
        { className: 'split-ratio' },
        el(
          'div',
          { className: 'category-bar__meta split-legend tabular' },
          el(
            'span',
            { className: 'split-legend__item' },
            el('span', { className: 'split-legend__dot split-legend__dot--cash', 'aria-hidden': 'true' }),
            `Cash ${fmt(ms.cashSpentPaise)} (${ms.cashPercent}%)`
          ),
          el(
            'span',
            { className: 'split-legend__item' },
            el('span', { className: 'split-legend__dot split-legend__dot--upi', 'aria-hidden': 'true' }),
            `UPI ${fmt(ms.upiSpentPaise)} (${ms.upiPercent}%)`
          )
        ),
        el('div', { className: 'split-bar', role: 'img', 'aria-label': `Cash ${ms.cashPercent} percent, UPI ${ms.upiPercent} percent` }, cashBar, upiBar)
      ),
      ms.topCategory
        ? el(
            'div',
            { className: 'insight-callout' },
            createIcon('info', 15),
            el(
              'span',
              {},
              `${CATEGORY_LABELS[ms.topCategory.category] || ms.topCategory.category} leads at ${topSharePct}% of spend${ms.highestWeekday ? `, with ${ms.highestWeekday.weekdayName} as peak day.` : '.'}`
            )
          )
        : null
    );
  }

  // Monthly Overview Card (with Cash-Flow Chart)
  const allowanceDisplay =
    vm.expectedAllowancePaise > 0
      ? fmt(vm.expectedAllowancePaise)
      : fmt(vm.receivedAllowancePaise);

  const allowanceSub =
    vm.expectedAllowancePaise > 0
      ? `Received ${fmt(vm.receivedAllowancePaise)}${vm.extraIncomePaise > 0 ? ` · Extra ${fmt(vm.extraIncomePaise)}` : ''}`
      : `Logged this period${vm.extraIncomePaise > 0 ? ` · Extra ${fmt(vm.extraIncomePaise)}` : ''}`;

  const cashFlowChart = createIncomeExpenseBarChart({
    periods: [
      {
        label: vm.activePeriod ? formatCivilDateHuman(vm.activePeriod.startDate) : 'Current Period',
        incomePaise: vm.totalIncomeThisMonthPaise,
        expensePaise: vm.totalSpentThisMonthPaise,
        savedPaise: vm.netSavedThisPeriodPaise,
      },
    ],
    fmt,
    emptyText: 'Cash-flow bars appear once income or expenses are logged this period.',
  });

  const overviewCard = el(
    'section',
    { className: 'glass-card summary-card card-accent--blue' },
    el(
      'div',
      { className: 'card-head' },
      el(
        'div',
        { className: 'card-title-wrap' },
        el('span', { className: 'card-badge card-badge--blue' }, createIcon('calendar', 15)),
        el('h2', { className: 'card-title' }, 'This Period')
      ),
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
        { className: 'metric-box metric-box--blue' },
        el('span', { className: 'metric-box__label' }, 'Monthly Allowance'),
        el('strong', { className: 'metric-box__val tabular' }, allowanceDisplay),
        el('span', { className: 'metric-box__sub' }, allowanceSub)
      ),
      el(
        'div',
        { className: 'metric-box metric-box--expense' },
        el('span', { className: 'metric-box__label' }, 'Spent This Month'),
        el('strong', { className: 'metric-box__val tabular text-danger' }, fmt(vm.totalSpentThisMonthPaise)),
        el('span', { className: 'metric-box__sub' }, 'Net of refunds')
      ),
      el(
        'div',
        { className: `metric-box ${vm.remainingAllowancePaise < 0 ? 'metric-box--expense' : 'metric-box--income'}` },
        el('span', { className: 'metric-box__label' }, 'Remaining Allowance'),
        el(
          'strong',
          { className: `metric-box__val tabular ${vm.remainingAllowancePaise < 0 ? 'text-danger' : 'text-positive'}` },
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
    ),
    el(
      'div',
      { className: 'chart-section' },
      el(
        'div',
        { className: 'chart-section__head' },
        el('h3', { className: 'chart-section__title' }, 'Period Cash Flow'),
        el('button', { type: 'button', className: 'link-btn link-btn--xs', onClick: () => onNavigate?.('analytics') }, 'Full Analytics')
      ),
      cashFlowChart
    )
  );

  // Category Breakdown Card
  const catCard = el(
    'section',
    { className: 'glass-card card-accent--violet' },
    el(
      'div',
      { className: 'card-head' },
      el(
        'div',
        { className: 'card-title-wrap' },
        el('span', { className: 'card-badge card-badge--violet' }, createIcon('target', 15)),
        el('h2', { className: 'card-title' }, 'Category Breakdown')
      ),
      el('span', { className: 'field-hint tabular' }, fmt(vm.categoryBreakdown.totalNetSpentPaise))
    )
  );
  if (vm.categoryBreakdown.categories.length === 0) {
    catCard.appendChild(
      el('p', { className: 'empty-hint' }, 'Category bars appear once you log expenses in this period.')
    );
  } else {
    const barsList = el('div', { className: 'category-bars' });
    const topCats = vm.categoryBreakdown.categories.slice(0, 6);
    topCats.forEach((item, idx) => {
      const pct = Math.max(4, Math.min(100, item.percent));
      const catColor = `var(--color-cat-${(idx % 6) + 1})`;
      const fill = el('div', { className: 'category-bar__fill' });
      fill.style.width = `${pct}%`;
      fill.style.setProperty('--cat-color', catColor);

      barsList.appendChild(
        el(
          'div',
          { className: 'category-bar' },
          el(
            'div',
            { className: 'category-bar__meta' },
            el(
              'span',
              { className: 'chart-legend__item' },
              el('span', { className: 'chart-legend__dot', style: `background: ${catColor}`, 'aria-hidden': 'true' }),
              el('span', { className: 'category-bar__name' }, CATEGORY_LABELS[item.category] || item.category)
            ),
            el('span', { className: 'category-bar__val tabular' }, `${fmt(item.amountPaise)} (${item.percent}%)`)
          ),
          el('div', { className: 'category-bar__track', role: 'progressbar', 'aria-valuenow': String(item.percent), 'aria-valuemin': '0', 'aria-valuemax': '100' }, fill)
        )
      );
    });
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
      const isNew = Boolean(newlyAddedEntryId && entry.id === newlyAddedEntryId);
      const row = el(
        'div',
        {
          className: `tx-row ${permissions.editable ? 'tx-row--interactive' : ''}${isNew ? ' tx-row--entering' : ''}`,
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
    { className: 'glass-card recent-card card-accent--blue' },
    el(
      'div',
      { className: 'card-head' },
      el(
        'div',
        { className: 'card-title-wrap' },
        el('span', { className: 'card-badge card-badge--blue' }, createIcon('history', 15)),
        el('h2', { className: 'card-title' }, 'Recent Transactions')
      ),
      el('button', { type: 'button', className: 'link-btn', onClick: () => onNavigate('history') }, 'View all')
    ),
    recentList
  );

  // Recurring Transactions Card (first card in right column)
  const localRecurringUi = recurringUiState ?? { busyKeys: new Map(), errorMessage: null };
  const recurringCard = el('section', {
    className: 'glass-card recurring-card card-accent--amber',
    'aria-label': 'Recurring Transactions',
  });

  function renderRecurringCard(initialRecurring = null, stateSnapshot = null) {
    recurringCard.textContent = '';
    let pending;
    let upcoming;
    if (initialRecurring) {
      pending = initialRecurring.pending;
      upcoming = initialRecurring.upcoming;
    } else {
      const latestState = stateSnapshot ?? store.getState();
      const latestToday = store.getToday();
      pending = selectPendingRecurringOccurrences(latestState, latestToday);
      upcoming = selectUpcomingRecurringOccurrences(latestState, latestToday, { horizonDays: 30 });
    }
    const coordination = store.getRecurringCoordinationCapabilities();
    const processingEnabled = Boolean(coordination.recurringProcessingEnabled);
    const overdueCount = pending.filter((item) => item.isOverdue).length;

    let headBadge = null;
    if (overdueCount > 0) {
      headBadge = el('span', { className: 'pill pill--danger' }, `${overdueCount} Overdue`);
    } else if (pending.length > 0) {
      headBadge = el('span', { className: 'pill pill--budget' }, `${pending.length} Due`);
    }

    recurringCard.appendChild(
      el(
        'div',
        { className: 'card-head' },
        el(
          'div',
          { className: 'recurring-card__title-wrap' },
          el('span', { className: 'card-badge card-badge--amber' }, createIcon('calendar', 15)),
          el('h2', { className: 'card-title' }, 'Recurring Transactions'),
          headBadge
        ),
        el(
          'button',
          { type: 'button', className: 'link-btn', onClick: () => onNavigate?.('settings') },
          'Manage'
        )
      )
    );

    if (!processingEnabled && pending.length > 0) {
      recurringCard.appendChild(
        el(
          'div',
          { className: 'confirm-box recurring-lock-notice', role: 'status' },
          el('strong', {}, 'Recurring actions disabled in this environment'),
          el(
            'p',
            {},
            'Safe recurring Confirm and Skip require browser Web Locks support (navigator.locks) so concurrent tabs cannot corrupt state.'
          )
        )
      );
    } else if (!processingEnabled) {
      recurringCard.appendChild(
        el(
          'p',
          { className: 'field-hint recurring-lock-hint', role: 'status' },
          'Browser Web Locks support (navigator.locks) is required before confirming or skipping due recurring transactions.'
        )
      );
    }

    if (localRecurringUi.errorMessage) {
      recurringCard.appendChild(
        el('div', { className: 'form-error', role: 'alert' }, localRecurringUi.errorMessage)
      );
    }

    if (pending.length === 0 && upcoming.length === 0) {
      recurringCard.appendChild(
        el(
          'div',
          { className: 'recurring-empty' },
          el(
            'p',
            { className: 'empty-hint' },
            'No recurring transactions are due or upcoming in the next 30 days.'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--xs btn--secondary',
              onClick: () => onNavigate?.('settings'),
            },
            'Set up recurring rules'
          )
        )
      );
      return;
    }

    async function handleRecurringAction(actionType, item) {
      const opKey = `${item.ruleId}::${item.scheduledDate}`;
      if (localRecurringUi.busyKeys.has(opKey)) return;

      const latestCaps = store.getRecurringCoordinationCapabilities();
      if (!latestCaps.recurringProcessingEnabled) {
        localRecurringUi.errorMessage =
          'Recurring processing is disabled because browser Web Locks support is unavailable.';
        showToast(localRecurringUi.errorMessage, 'danger');
        if (recurringCard.isConnected) renderRecurringCard();
        else onRecurringUiChange?.();
        return;
      }

      localRecurringUi.busyKeys.set(opKey, actionType);
      localRecurringUi.errorMessage = null;
      if (recurringCard.isConnected) renderRecurringCard();

      try {
        if (actionType === 'confirm') {
          await store.confirmRecurringOccurrence(item.ruleId, item.scheduledDate);
          showToast(
            `Confirmed "${item.title}" (${formatCivilDateHuman(item.scheduledDate)}).`,
            'success'
          );
        } else {
          await store.skipRecurringOccurrence(item.ruleId, item.scheduledDate);
          showToast(
            `Skipped "${item.title}" (${formatCivilDateHuman(item.scheduledDate)}).`,
            'info'
          );
        }
      } catch (err) {
        const msg = err?.message || `Unable to ${actionType} recurring transaction.`;
        localRecurringUi.errorMessage = msg;
        showToast(msg, 'danger');
      } finally {
        localRecurringUi.busyKeys.delete(opKey);
        if (recurringCard.isConnected) {
          renderRecurringCard();
        } else {
          onRecurringUiChange?.();
        }
      }
    }

    if (pending.length > 0) {
      const pendingHeader = el(
        'h3',
        { className: 'recurring-section-label' },
        `Due & Overdue (${pending.length})`
      );
      const pendingList = el('div', { className: 'recurring-list' });

      for (const item of pending) {
        const opKey = `${item.ruleId}::${item.scheduledDate}`;
        const activeAction = localRecurringUi.busyKeys.get(opKey) || null;
        const isRowBusy = Boolean(activeAction);
        const controlsDisabled = !processingEnabled || isRowBusy;

        const isCredit = item.kind === 'income' || item.kind === 'allowance';
        const tone = isCredit ? 'positive' : 'negative';
        const signedAmount = `${isCredit ? '+' : '-'}${fmt(item.amountPaise)}`;
        const detailLabel = formatRecurringDetailLabel(item);
        const metaParts = [
          RECURRING_KIND_LABELS[item.kind] || item.kind,
          BUCKET_LABELS[item.bucket] || item.bucket,
          detailLabel,
          RECURRING_FREQUENCY_LABELS[item.frequency] || item.frequency,
          `Scheduled ${formatCivilDateHuman(item.scheduledDate)}`,
        ].filter(Boolean);

        const dueStatusBadge = item.isOverdue
          ? el(
              'span',
              { className: 'pill pill--danger recurring-status-pill' },
              item.overdueDays > 0 ? `Overdue · ${item.overdueDays}d` : 'Overdue'
            )
          : el('span', { className: 'pill pill--budget recurring-status-pill' }, 'Due today');

        const confirmBtn = el(
          'button',
          {
            type: 'button',
            className: 'btn btn--xs btn--primary',
            disabled: controlsDisabled,
            'aria-busy': activeAction === 'confirm' ? 'true' : undefined,
            'aria-label': `Confirm ${item.title} scheduled ${formatCivilDateHuman(item.scheduledDate)}`,
            onClick: () => {
              void handleRecurringAction('confirm', item);
            },
          },
          activeAction === 'confirm' ? 'Confirming…' : 'Confirm'
        );

        const skipBtn = el(
          'button',
          {
            type: 'button',
            className: 'btn btn--xs btn--ghost',
            disabled: controlsDisabled,
            'aria-busy': activeAction === 'skip' ? 'true' : undefined,
            'aria-label': `Skip ${item.title} scheduled ${formatCivilDateHuman(item.scheduledDate)}`,
            onClick: () => {
              void handleRecurringAction('skip', item);
            },
          },
          activeAction === 'skip' ? 'Skipping…' : 'Skip'
        );

        pendingList.appendChild(
          el(
            'div',
            {
              className: `recurring-row ${item.isOverdue ? 'recurring-row--overdue' : ''}`,
              dataset: { ruleId: item.ruleId, scheduledDate: item.scheduledDate },
            },
            el(
              'div',
              { className: 'recurring-row__top' },
              el(
                'span',
                { className: `tx-icon tx-icon--${tone}` },
                createIcon(isCredit ? 'income' : 'expense', 16)
              ),
              el(
                'div',
                { className: 'tx-row__main' },
                el(
                  'div',
                  { className: 'recurring-row__title-line' },
                  el('span', { className: 'tx-row__title' }, item.title),
                  dueStatusBadge
                ),
                el('div', { className: 'tx-row__sub recurring-row__meta' }, metaParts.join(' · '))
              ),
              el('div', { className: `tx-row__amt tabular tx-amt--${tone}` }, signedAmount)
            ),
            el('div', { className: 'recurring-row__actions' }, confirmBtn, skipBtn)
          )
        );
      }

      recurringCard.append(pendingHeader, pendingList);
    } else {
      recurringCard.appendChild(
        el('p', { className: 'field-hint recurring-caught-up' }, 'All caught up — no due recurring transactions today.')
      );
    }

    if (upcoming.length > 0) {
      const visibleUpcoming = upcoming.slice(0, 8);
      const upcomingHeader = el(
        'h3',
        { className: 'recurring-section-label' },
        `Upcoming (Next 30 Days · ${upcoming.length})`
      );
      const upcomingList = el('div', { className: 'recurring-list recurring-list--upcoming' });

      for (const item of visibleUpcoming) {
        const isCredit = item.kind === 'income' || item.kind === 'allowance';
        const tone = isCredit ? 'positive' : 'negative';
        const signedAmount = `${isCredit ? '+' : '-'}${fmt(item.amountPaise)}`;
        const detailLabel = formatRecurringDetailLabel(item);
        const metaParts = [
          RECURRING_KIND_LABELS[item.kind] || item.kind,
          BUCKET_LABELS[item.bucket] || item.bucket,
          detailLabel,
          formatCivilDateHuman(item.scheduledDate),
        ].filter(Boolean);

        upcomingList.appendChild(
          el(
            'div',
            {
              className: 'recurring-row recurring-row--upcoming',
              dataset: { ruleId: item.ruleId, scheduledDate: item.scheduledDate },
            },
            el(
              'div',
              { className: 'recurring-row__top' },
              el('span', { className: 'tx-icon tx-icon--analytics' }, createIcon(isCredit ? 'income' : 'expense', 16)),
              el(
                'div',
                { className: 'tx-row__main' },
                el(
                  'div',
                  { className: 'recurring-row__title-line' },
                  el('span', { className: 'tx-row__title' }, item.title),
                  el(
                    'span',
                    { className: 'pill pill--analytics recurring-status-pill' },
                    item.daysUntilDue === 1 ? 'Tomorrow' : `In ${item.daysUntilDue}d`
                  )
                ),
                el('div', { className: 'tx-row__sub recurring-row__meta' }, metaParts.join(' · '))
              ),
              el('div', { className: `tx-row__amt tabular tx-amt--${tone}` }, signedAmount)
            )
          )
        );
      }

      recurringCard.append(upcomingHeader, upcomingList);
      if (upcoming.length > visibleUpcoming.length) {
        recurringCard.appendChild(
          el(
            'p',
            { className: 'field-hint' },
            `+${upcoming.length - visibleUpcoming.length} more scheduled within the next 30 days.`
          )
        );
      }
    }
  }
  renderRecurringCard(vm.recurring);

  const activeInsights = selectSmartSpendingInsights(state, today, {
    periodKey: vm.activePeriod?.periodKey ?? null,
  });

  function focusGoalAllocationControl() {
    const targetControl =
      goalsCard.querySelector('button[data-goal-action="add"][data-goal-incomplete="true"]') ||
      goalsCard.querySelector('button[data-goal-action="add"]') ||
      goalsCard.querySelector('button[data-goal-action="create"]') ||
      goalsCard;
    if (typeof goalsCard.scrollIntoView === 'function') {
      try {
        goalsCard.scrollIntoView({ block: 'nearest', behavior: 'auto' });
      } catch {
        goalsCard.scrollIntoView();
      }
    }
    if (targetControl && typeof targetControl.focus === 'function') {
      if (targetControl === goalsCard && !goalsCard.hasAttribute('tabindex')) {
        goalsCard.setAttribute('tabindex', '-1');
      }
      targetControl.focus();
    }
  }

  function handleDashboardInsightAction(action, card, sourceBtn) {
    if (!action || typeof action !== 'object' || typeof action.route !== 'string') {
      return;
    }
    if (action.route === 'history') {
      onNavigate?.('history', {
        historyPreset: resolveInsightHistoryPreset(action, card, activeInsights),
      });
      return;
    }
    if (action.route === 'bills') {
      onNavigate?.('bills');
      return;
    }
    if (action.route === 'dashboard') {
      if (card?.id === 'suggestion_meet_savings_target') {
        onOpenEntryModal?.({ mode: 'transfer', sourceButton: sourceBtn || null });
        return;
      }
      if (card?.id === 'suggestion_allocate_goal') {
        focusGoalAllocationControl();
      }
    }
  }

  const dashInsightsSection = createSmartInsightsSection(activeInsights, {
    compact: true,
    maxCards: 2,
    idPrefix: 'dash-insights',
    showInsufficiency: false,
    onAction: handleDashboardInsightAction,
    onViewAll: onNavigate ? () => onNavigate('analytics') : null,
    viewAllLabel: 'See all insights',
  });

  const leftCol = el(
    'div',
    { className: 'dashboard-col' },
    heroCard,
    walletsRow,
    quickActions,
    quickAddCard,
    paybacksCard,
    goalsCard
  );
  const rightCol = el(
    'div',
    { className: 'dashboard-col' },
    recurringCard,
    dashInsightsSection,
    overviewCard,
    monthlySummaryCard,
    catCard,
    recentCard
  );
  container.append(leftCol, rightCol);
  applyRouteEntrance(container, { animateEntrance });
  return container;
}
