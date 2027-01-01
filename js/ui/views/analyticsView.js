import { buildMonthlyReportData, computeStreaks } from '../../domain/analytics.js';
import { computePeriodCashflow } from '../../domain/balances.js';
import { formatPaiseINR } from '../../domain/money.js';
import { getActivePeriod, getSortedPeriods } from '../../domain/periods.js';
import { selectSavingsGoalsViewModel, selectSmartSpendingInsights } from '../../state/selectors.js';
import { generateMonthlyReportPdf } from '../../storage/pdfReport.js';
import { animateCountUpPaise, applyRouteEntrance } from '../animate.js';
import {
  createCategoryDonutChart,
  createDailySpendingChart,
  createIncomeExpenseBarChart,
} from '../charts.js';
import { downloadBlob, el, showToast } from '../dom.js';
import { CATEGORY_LABELS, formatCivilDateHuman } from '../formatters.js';
import { createIcon } from '../icons.js';
import { createSmartInsightsSection, resolveInsightHistoryPreset } from '../smartInsights.js';

function shortPeriodLabel(period) {
  const parts = formatCivilDateHuman(period.startDate).split(' ');
  return `${parts[1]} '${parts[2].slice(-2)}`;
}

function shortDayLabel(dateStr) {
  const parts = formatCivilDateHuman(dateStr).split(' ');
  return `${parts[0]} ${parts[1]}`;
}

/**
 * Renders the Analytics & Financial Insights view using existing domain calculators.
 * @param {object} store
 * @param {{
 *   summaryPeriodKey?: string | null,
 *   onSelectSummaryPeriod?: (key: string) => void,
 *   onNavigate?: (route: string) => void,
 *   animateEntrance?: boolean
 * }} [options]
 */
export function renderAnalyticsView(
  store,
  { initialState = null, summaryPeriodKey = null, onSelectSummaryPeriod, onNavigate, animateEntrance = false } = {}
) {
  const state = initialState ?? store.getState();
  const today = store.getToday();
  const showPaise = state.settings.showPaiseInSummary;
  const fmt = (p) => formatPaiseINR(p, { showPaise });
  const fmtExact = (p) => formatPaiseINR(p, { showPaise: true });

  const sortedPeriods = getSortedPeriods(state);
  const availablePeriods = [...sortedPeriods].reverse();
  const activePeriod = getActivePeriod(state);
  const selectedKey =
    summaryPeriodKey && state.periods?.[summaryPeriodKey]
      ? summaryPeriodKey
      : activePeriod?.periodKey ?? availablePeriods[0]?.periodKey ?? null;

  const root = el('div', { className: 'analytics-shell bm-page-enter' });

  if (!selectedKey) {
    root.appendChild(
      el(
        'section',
        { className: 'glass-card empty-state' },
        el('div', { className: 'empty-state__icon' }, createIcon('analytics', 22)),
        el('h1', { className: 'page-title' }, 'No analytics data yet'),
        el('p', {}, 'Record your first transactions to inspect spending trends and cash flow.')
      )
    );
    applyRouteEntrance(root, { animateEntrance });
    return root;
  }

  const report = buildMonthlyReportData(state, selectedKey, { today });
  const streaks = computeStreaks(state, today);
  const goalsVm = selectSavingsGoalsViewModel(state);
  const smartInsights = selectSmartSpendingInsights(state, today, { periodKey: selectedKey });
  const handleInsightAction = onNavigate
    ? (action, card) => {
        if (!action || typeof action !== 'object' || !action.route) return;
        if (action.route === 'history') {
          onNavigate('history', {
            historyPreset: resolveInsightHistoryPreset(action, card, smartInsights),
          });
          return;
        }
        if (action.route === 'dashboard') {
          if (card?.id === 'suggestion_meet_savings_target') {
            onNavigate('dashboard', { dashboardIntent: 'transfer' });
            return;
          }
          if (card?.id === 'suggestion_allocate_goal') {
            onNavigate('dashboard', { dashboardIntent: 'allocate_goal' });
            return;
          }
        }
        onNavigate(action.route);
      }
    : null;
  const smartInsightsSection = createSmartInsightsSection(smartInsights, {
    wide: true,
    idPrefix: 'analytics-insights',
    onAction: handleInsightAction,
  });

  const periodSelect = el('select', {
    id: 'analytics-period-select',
    className: 'summary-period-select',
    'aria-label': 'Select budget period for analytics',
    onChange: () => onSelectSummaryPeriod?.(periodSelect.value),
  });
  for (const p of availablePeriods) {
    periodSelect.appendChild(
      el(
        'option',
        { value: p.periodKey, selected: p.periodKey === selectedKey },
        `${formatCivilDateHuman(p.startDate)} – ${formatCivilDateHuman(p.endDate)}${p.status === 'active' ? ' (Active)' : ''}`
      )
    );
  }

  const exportPdfBtn = el(
    'button',
    {
      type: 'button',
      className: 'btn btn--secondary btn--sm',
      onClick: () => {
        try {
          const pdf = generateMonthlyReportPdf(report);
          downloadBlob(pdf.blob, 'application/pdf', pdf.filename);
          showToast(`Downloaded ${pdf.filename}`, 'success');
        } catch (err) {
          showToast(err?.message || 'Unable to generate PDF report.', 'danger');
        }
      },
    },
    createIcon('download', 15),
    'Export PDF'
  );

  root.appendChild(
    el(
      'section',
      { className: 'glass-card analytics-header-card' },
      el(
        'div',
        { className: 'analytics-header-title' },
        el(
          'div',
          { className: 'card-title-wrap' },
          el('span', { className: 'card-badge card-badge--violet' }, createIcon('analytics', 16)),
          el('h1', { className: 'page-title' }, `Analytics · ${report.monthYearLabel}`)
        ),
        el(
          'span',
          { className: 'field-hint' },
          `${formatCivilDateHuman(report.startDate)} – ${formatCivilDateHuman(report.endDate)} · Cycle Day ${report.cycleStartDay}`
        )
      ),
      el(
        'div',
        { className: 'summary-head-actions' },
        periodSelect,
        exportPdfBtn,
        onNavigate
          ? el(
              'button',
              { type: 'button', className: 'btn btn--ghost btn--sm', onClick: () => onNavigate('history') },
              'Ledger'
            )
          : null
      )
    )
  );

  // KPI Cards
  let periodSavedBig = 0n;
  for (const e of state.ledger || []) {
    if (e.periodKey === selectedKey && e.type === 'transfer') {
      if (e.transferKind === 'save') periodSavedBig += BigInt(e.amountPaise);
      else if (e.transferKind === 'withdraw_savings') periodSavedBig -= BigInt(e.amountPaise);
    }
  }
  const periodSavedPaise = Number(periodSavedBig > 0n ? periodSavedBig : 0n);

  const incomeValEl = el('strong', { className: 'metric-box__val tabular text-positive' });
  animateCountUpPaise(incomeValEl, report.totalIncomePaise, fmt, { shouldAnimate: animateEntrance });
  const spentValEl = el('strong', { className: 'metric-box__val tabular text-danger' });
  animateCountUpPaise(spentValEl, report.totalExpensesPaise, fmt, { shouldAnimate: animateEntrance });
  const remValEl = el('strong', {
    className: `metric-box__val tabular ${report.remainingBudgetPaise < 0 ? 'text-danger' : ''}`,
  });
  animateCountUpPaise(remValEl, report.remainingBudgetPaise, fmt, { shouldAnimate: animateEntrance });
  const savingsValEl = el('strong', { className: 'metric-box__val tabular text-savings' });
  animateCountUpPaise(savingsValEl, report.savingsSnapshot.totalSavingsPaise, fmtExact, {
    shouldAnimate: animateEntrance,
  });

  root.appendChild(
    el(
      'section',
      { className: 'glass-card', 'aria-label': 'Period financial metrics' },
      el(
        'div',
        { className: 'analytics-kpis' },
        el(
          'div',
          { className: 'metric-box metric-box--income' },
          el('span', { className: 'metric-box__label' }, 'Total Income'),
          incomeValEl,
          el(
            'span',
            { className: 'metric-box__sub' },
            `Allowance ${fmt(report.receivedAllowancePaise)}${report.extraIncomePaise > 0 ? ` · Extra ${fmt(report.extraIncomePaise)}` : ''}`
          )
        ),
        el(
          'div',
          { className: 'metric-box metric-box--expense' },
          el('span', { className: 'metric-box__label' }, 'Total Expenses'),
          spentValEl,
          el('span', { className: 'metric-box__sub' }, 'Variable + Fixed bills (net of refunds)')
        ),
        el(
          'div',
          { className: `metric-box ${report.remainingBudgetPaise < 0 ? 'metric-box--expense' : 'metric-box--budget'}` },
          el('span', { className: 'metric-box__label' }, 'Budget Remaining'),
          remValEl,
          el(
            'span',
            { className: 'metric-box__sub' },
            `Baseline ${fmt(report.allowanceBaselinePaise)} · Saved ${fmt(periodSavedPaise)}`
          )
        ),
        el(
          'div',
          { className: 'metric-box metric-box--savings' },
          el('span', { className: 'metric-box__label' }, 'Savings Balance'),
          savingsValEl,
          el(
            'span',
            { className: 'metric-box__sub' },
            `${goalsVm.items.length} ${goalsVm.items.length === 1 ? 'goal' : 'goals'} · ${fmt(goalsVm.unallocatedSavingsPaise)} unallocated`
          )
        )
      )
    )
  );

  // Historical Period Comparison (up to 6 periods)
  const historyPeriods = sortedPeriods.slice(-6).map((p) => {
    const cf = computePeriodCashflow(state.ledger || [], p.periodKey);
    const inc = cf.allowancePaise + cf.extraIncomePaise;
    const gross = BigInt(cf.variableExpensePaise) + BigInt(cf.fixedExpensePaise);
    const exp = Number(gross > BigInt(cf.refundPaise) ? gross - BigInt(cf.refundPaise) : 0n);
    let savedBig = 0n;
    for (const e of state.ledger || []) {
      if (e.periodKey === p.periodKey && e.type === 'transfer') {
        if (e.transferKind === 'save' || e.transferKind === 'rollover_sweep') {
          savedBig += BigInt(e.amountPaise);
        } else if (e.transferKind === 'withdraw_savings') {
          savedBig -= BigInt(e.amountPaise);
        }
      }
    }
    return {
      label: shortPeriodLabel(p),
      incomePaise: inc,
      expensePaise: exp,
      savedPaise: Number(savedBig > 0n ? savedBig : 0n),
    };
  });

  const comparisonCard = el(
    'section',
    { className: 'glass-card card-accent--emerald' },
    el(
      'div',
      { className: 'card-head' },
      el(
        'div',
        { className: 'card-title-wrap' },
        el('span', { className: 'card-badge card-badge--emerald' }, createIcon('income', 15)),
        el('h2', { className: 'card-title' }, 'Income, Expenses & Savings Across Periods')
      ),
      el('span', { className: 'field-hint' }, `Last ${historyPeriods.length} ${historyPeriods.length === 1 ? 'period' : 'periods'}`)
    ),
    createIncomeExpenseBarChart({
      periods: historyPeriods,
      fmt,
      emptyText: 'No period income, expenses, or savings movements yet.',
    })
  );

  // Daily Spending Trend Card
  const dailyChartDays = report.dailySummary.map((d) => ({
    date: d.date,
    label: shortDayLabel(d.date),
    weekdayName: d.weekdayName,
    amountPaise: d.amountPaise,
    txCount: d.txCount,
  }));
  const activeDailyCap =
    selectedKey === activePeriod?.periodKey
      ? state.dailyCapSnapshots?.[today] ?? null
      : null;

  const dailyCard = el(
    'section',
    { className: 'glass-card card-accent--violet' },
    el(
      'div',
      { className: 'card-head' },
      el(
        'div',
        { className: 'card-title-wrap' },
        el('span', { className: 'card-badge card-badge--violet' }, createIcon('analytics', 15)),
        el('h2', { className: 'card-title' }, 'Daily Spending Trend')
      ),
      report.highestSpendingDay
        ? el('span', { className: 'pill pill--analytics tabular' }, `Peak ${fmt(report.highestSpendingDay.amountPaise)}`)
        : null
    ),
    createDailySpendingChart({ days: dailyChartDays, dailyCapPaise: activeDailyCap, fmt })
  );

  // Category Breakdown Donut Card
  const catCard = el(
    'section',
    { className: 'glass-card card-accent--blue' },
    el(
      'div',
      { className: 'card-head' },
      el(
        'div',
        { className: 'card-title-wrap' },
        el('span', { className: 'card-badge card-badge--blue' }, createIcon('target', 15)),
        el('h2', { className: 'card-title' }, 'Category Distribution')
      ),
      el('span', { className: 'field-hint tabular' }, fmt(report.totalExpensesPaise))
    ),
    createCategoryDonutChart({
      categories: report.categories,
      totalPaise: report.totalExpensesPaise,
      labels: CATEGORY_LABELS,
      fmt,
    }),
    report.hasExpenses
      ? el(
          'div',
          { className: 'split-ratio' },
          el(
            'div',
            { className: 'category-bar__meta split-legend tabular' },
            el(
              'span',
              { className: 'split-legend__item' },
              el('span', { className: 'split-legend__dot split-legend__dot--cash' }),
              `Cash ${fmt(report.cashSpentPaise)} (${report.cashPercent}%)`
            ),
            el(
              'span',
              { className: 'split-legend__item' },
              el('span', { className: 'split-legend__dot split-legend__dot--upi' }),
              `UPI ${fmt(report.upiSpentPaise)} (${report.upiPercent}%)`
            )
          ),
          el(
            'div',
            { className: 'split-bar', role: 'img', 'aria-label': `Cash ${report.cashPercent}% vs UPI ${report.upiPercent}%` },
            el('div', { className: 'split-bar__cash', style: `width: ${report.cashPercent}%` }),
            el('div', { className: 'split-bar__upi', style: `width: ${report.upiPercent}%` })
          )
        )
      : null
  );

  // Weekday Pattern Card
  const weekdayTotals = new Map();
  for (const d of report.dailySummary) {
    weekdayTotals.set(d.weekdayName, (weekdayTotals.get(d.weekdayName) ?? 0) + d.amountPaise);
  }
  const rankedWeekdays = Array.from(weekdayTotals.entries())
    .filter(([, amt]) => amt > 0)
    .sort((a, b) => b[1] - a[1]);
  const maxWeekdayAmt = rankedWeekdays[0]?.[1] || 1;

  const weekdayCard = el(
    'section',
    { className: 'glass-card card-accent--amber' },
    el(
      'div',
      { className: 'card-head' },
      el(
        'div',
        { className: 'card-title-wrap' },
        el('span', { className: 'card-badge card-badge--amber' }, createIcon('calendar', 15)),
        el('h2', { className: 'card-title' }, 'Spending by Day of Week')
      ),
      report.highestWeekday
        ? el('span', { className: 'pill pill--budget' }, report.highestWeekday.weekdayName)
        : null
    ),
    rankedWeekdays.length === 0
      ? el('p', { className: 'empty-hint' }, 'No weekday spending data in this period yet.')
      : el(
          'div',
          { className: 'category-bars' },
          ...rankedWeekdays.map(([wd, amt], idx) =>
            el(
              'div',
              { className: 'category-bar' },
              el(
                'div',
                { className: 'category-bar__meta' },
                el('span', { className: 'category-bar__name' }, wd),
                el('span', { className: 'category-bar__val tabular' }, fmt(amt))
              ),
              el(
                'div',
                { className: 'category-bar__track' },
                el('div', {
                  className: 'category-bar__fill',
                  style: `width: ${Math.max(4, Math.round((amt / maxWeekdayAmt) * 100))}%; --cat-color: var(--color-cat-${(idx % 6) + 1})`,
                })
              )
            )
          )
        )
  );

  // Financial Insights Card
  const insights = [];
  if (report.topCategory) {
    const sharePct =
      report.totalExpensesPaise > 0
        ? Math.round((report.topCategory.amountPaise * 100) / report.totalExpensesPaise)
        : 0;
    insights.push(
      `${CATEGORY_LABELS[report.topCategory.category] || report.topCategory.category} accounts for ${sharePct}% (${fmt(report.topCategory.amountPaise)}) of expenses this period.`
    );
  }
  if (report.highestSpendingDay) {
    insights.push(
      `Highest single-day spend was ${fmt(report.highestSpendingDay.amountPaise)} on ${formatCivilDateHuman(report.highestSpendingDay.date)} (${report.highestSpendingDay.weekdayName}).`
    );
  }
  insights.push(
    `Budget streaks: ${streaks.withinBudgetStreak} day${streaks.withinBudgetStreak === 1 ? '' : 's'} within daily budget · ${streaks.noSpendStreak} no-spend day${streaks.noSpendStreak === 1 ? '' : 's'}.`
  );
  if (report.pendingSettlements.totalOutstandingPaise > 0) {
    insights.push(
      `${fmt(report.pendingSettlements.totalOutstandingPaise)} pending across ${report.pendingSettlements.items.length} open friend split${report.pendingSettlements.items.length === 1 ? '' : 's'}.`
    );
  }

  const insightsCard = el(
    'section',
    { className: 'glass-card analytics-card--wide card-accent--violet' },
    el(
      'div',
      { className: 'card-head' },
      el(
        'div',
        { className: 'card-title-wrap' },
        el('span', { className: 'card-badge card-badge--violet' }, createIcon('info', 15)),
        el('h2', { className: 'card-title' }, 'Period Insights')
      )
    ),
    el(
      'div',
      { className: 'insight-list' },
      ...insights.map((msg) => el('div', { className: 'insight-item' }, createIcon('info', 15), el('span', {}, msg)))
    )
  );

  root.appendChild(
    el(
      'div',
      { className: 'analytics-grid' },
      smartInsightsSection,
      comparisonCard,
      dailyCard,
      catCard,
      weekdayCard,
      insightsCard
    )
  );

  applyRouteEntrance(root, { animateEntrance });
  return root;
}
