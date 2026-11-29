import { computeMonthlySummary, computeStreaks } from '../domain/analytics.js';
import {
  computeBucketBalances,
  computePeriodCashflow,
  getNegativeSpendWarnings,
  sortLedgerChronologically,
} from '../domain/balances.js';
import { deriveFixedInstanceState } from '../domain/fixedExpenses.js';
import {
  computeGoalProgress,
  computeLeftoverForGoalTransfer,
  computeTotalAllocatedGoalsPaise,
} from '../domain/goals.js';
import { addPaise, subPaise, toSafePaiseNumber } from '../domain/money.js';
import { getActivePeriod, getSortedPeriods } from '../domain/periods.js';
import { computeSafeToSpend } from '../domain/safeToSpend.js';
import { selectSplitSummary } from '../domain/splits.js';

/**
 * Determines whether a ledger entry can be edited or deleted under Revision 7 rules.
 * @param {object} entry
 * @param {object} state
 * @returns {{ editable: boolean, deletable: boolean, lockReason: string | null }}
 */
export function getEntryPermissions(entry, state) {
  if (entry.type === 'adjustment' && entry.reason === 'opening_balance') {
    return {
      editable: false,
      deletable: false,
      lockReason: 'Opening balances are locked after onboarding.',
    };
  }
  if (entry.type === 'transfer' && entry.transferKind === 'rollover_sweep') {
    return {
      editable: false,
      deletable: false,
      lockReason: 'Rollover entries are system-managed.',
    };
  }
  const period = state.periods[entry.periodKey];
  if (!period || period.status !== 'active') {
    return {
      editable: false,
      deletable: false,
      lockReason: 'Closed period transactions cannot be modified.',
    };
  }
  const hasLinkedRefund = state.ledger.some(
    (e) => e.type === 'refund' && e.relatedEntryId === entry.id
  );
  if (hasLinkedRefund) {
    return {
      editable: true,
      deletable: false,
      lockReason: 'Delete linked repayments/refunds before deleting this transaction.',
    };
  }
  return { editable: true, deletable: true, lockReason: null };
}

/**
 * Computes net category spending breakdown for the active period from ledger entries.
 * Net category totals subtract linked/category refunds and clamp bar display at >= 0.
 * @param {object[]} ledger
 * @param {string | null} periodKey
 * @returns {{ totalNetSpentPaise: number, categories: Array<{ category: string, amountPaise: number, percent: number }> }}
 */
export function selectCategoryBreakdown(ledger, periodKey) {
  if (!periodKey) return { totalNetSpentPaise: 0, categories: [] };

  const sumsByCategory = new Map();
  for (const e of ledger) {
    if (e.periodKey !== periodKey) continue;
    if (e.type === 'expense' || e.type === 'fixed_expense') {
      const prev = sumsByCategory.get(e.category) ?? 0n;
      sumsByCategory.set(e.category, prev + BigInt(e.amountPaise));
    } else if (e.type === 'refund') {
      const prev = sumsByCategory.get(e.category) ?? 0n;
      sumsByCategory.set(e.category, prev - BigInt(e.amountPaise));
    }
  }

  let totalPositiveBig = 0n;
  const rows = [];
  for (const [category, netBig] of sumsByCategory.entries()) {
    const clampedBig = netBig > 0n ? netBig : 0n;
    if (clampedBig > 0n) {
      totalPositiveBig += clampedBig;
      rows.push({
        category,
        amountBig: clampedBig,
        amountPaise: toSafePaiseNumber(clampedBig, `Category ${category}`),
      });
    }
  }

  rows.sort((a, b) => (a.amountBig > b.amountBig ? -1 : a.amountBig < b.amountBig ? 1 : 0));

  const categories = rows.map((r) => ({
    category: r.category,
    amountPaise: r.amountPaise,
    percent:
      totalPositiveBig > 0n
        ? Number((r.amountBig * 100n) / totalPositiveBig)
        : 0,
  }));

  return {
    totalNetSpentPaise: toSafePaiseNumber(totalPositiveBig, 'Total net category spend'),
    categories,
  };
}

/**
 * Selects enriched fixed-bill instances and rules for the active period.
 * @param {object} state
 */
export function selectFixedBillsViewModel(state) {
  const activePeriod = getActivePeriod(state);
  const periodKey = activePeriod?.periodKey ?? null;
  const rawInstances = periodKey ? state.fixedExpenseInstances?.[periodKey] ?? [] : [];

  const instances = rawInstances.map((inst) => ({
    instance: inst,
    derived: deriveFixedInstanceState(inst, state.ledger),
  }));

  let unpaidCount = 0;
  let unpaidTotalBig = 0n;
  for (const item of instances) {
    if (item.derived.status === 'pending' || item.derived.status === 'partial') {
      unpaidCount += 1;
      unpaidTotalBig += BigInt(item.derived.remainingUnpaidPaise);
    }
  }

  return {
    activePeriod,
    rules: state.fixedExpenseRules || [],
    instances,
    unpaidCount,
    unpaidTotalPaise: toSafePaiseNumber(unpaidTotalBig, 'Unpaid fixed total'),
  };
}

/**
 * Selects enriched Savings Goals view model alongside unallocated Savings and eligible surplus.
 * @param {object} state
 */
export function selectSavingsGoalsViewModel(state) {
  const balances = computeBucketBalances(state.ledger || []);
  const rawGoals = state.savingsGoals || [];
  const totalAllocatedPaise = computeTotalAllocatedGoalsPaise(rawGoals);
  const unallocatedSavingsPaise = toSafePaiseNumber(
    BigInt(balances.savings) > BigInt(totalAllocatedPaise)
      ? BigInt(balances.savings) - BigInt(totalAllocatedPaise)
      : 0n,
    'Unallocated savings'
  );
  const leftoverSurplus = computeLeftoverForGoalTransfer(state);

  const items = rawGoals.map((goal) => ({
    goal,
    progress: computeGoalProgress(goal),
  }));

  return {
    items,
    totalSavingsPaise: balances.savings,
    totalAllocatedPaise,
    unallocatedSavingsPaise,
    leftoverSurplus,
  };
}

/**
 * Selects complete dashboard metrics purely from state and civil today.
 * @param {object} state
 * @param {string} today
 * @param {{ summaryPeriodKey?: string | null }} [options]
 */
export function selectDashboardViewModel(state, today, { summaryPeriodKey = null } = {}) {
  const balances = computeBucketBalances(state.ledger);
  const activePeriod = getActivePeriod(state);
  const safeToSpend = computeSafeToSpend(state, today);
  const warnings = getNegativeSpendWarnings(balances);

  const periodKey = activePeriod?.periodKey ?? null;
  const cashflow = periodKey
    ? computePeriodCashflow(state.ledger, periodKey)
    : {
        allowancePaise: 0,
        extraIncomePaise: 0,
        variableExpensePaise: 0,
        fixedExpensePaise: 0,
        refundPaise: 0,
      };

  const expectedAllowancePaise = state.allowancePlan.expectedMonthlyPaise;
  const grossSpentBig =
    BigInt(cashflow.variableExpensePaise) + BigInt(cashflow.fixedExpensePaise);
  const netSpentBig =
    grossSpentBig > BigInt(cashflow.refundPaise)
      ? grossSpentBig - BigInt(cashflow.refundPaise)
      : 0n;

  const totalSpentThisMonthPaise = toSafePaiseNumber(netSpentBig, 'Total spent this month');
  const totalIncomeThisMonthPaise = addPaise(cashflow.allowancePaise, cashflow.extraIncomePaise);

  const allowanceBaselinePaise =
    expectedAllowancePaise > 0 ? expectedAllowancePaise : cashflow.allowancePaise;
  const remainingAllowancePaise = subPaise(allowanceBaselinePaise, totalSpentThisMonthPaise);

  let netSavedBig = 0n;
  if (periodKey) {
    for (const e of state.ledger) {
      if (e.periodKey === periodKey && e.type === 'transfer') {
        if (e.transferKind === 'save') netSavedBig += BigInt(e.amountPaise);
        else if (e.transferKind === 'withdraw_savings') netSavedBig -= BigInt(e.amountPaise);
      }
    }
  }
  const netSavedThisPeriodPaise = toSafePaiseNumber(
    netSavedBig > 0n ? netSavedBig : 0n,
    'Net saved this period'
  );

  const reverseOrdered = [...sortLedgerChronologically(state.ledger)].reverse();
  const recentTransactions = reverseOrdered.slice(0, 5).map((entry) => ({
    entry,
    permissions: getEntryPermissions(entry, state),
  }));

  const sortedPeriods = getSortedPeriods(state);
  const availablePeriods = [...sortedPeriods].reverse();
  const resolvedSummaryPeriodKey =
    summaryPeriodKey && state.periods?.[summaryPeriodKey] ? summaryPeriodKey : periodKey;

  const categoryBreakdown = selectCategoryBreakdown(state.ledger, periodKey);
  const fixedBills = selectFixedBillsViewModel(state);
  const splitSummary = selectSplitSummary(state);
  const streaks = computeStreaks(state, today);
  const monthlySummary = computeMonthlySummary(state, resolvedSummaryPeriodKey);
  const savingsGoals = selectSavingsGoalsViewModel(state);

  const rolloverKey = state.lastCompletedRolloverPeriodKey;
  const previousPeriodSummary =
    rolloverKey && state.dismissedRolloverSummaryKey !== rolloverKey
      ? state.periods[rolloverKey]?.summary ?? null
      : null;

  const closedPeriods = sortedPeriods
    .filter((p) => p.status === 'closed' && p.summary)
    .reverse();

  return {
    activePeriod,
    availablePeriods,
    summaryPeriodKey: resolvedSummaryPeriodKey,
    balances,
    safeToSpend,
    warnings,
    expectedAllowancePaise,
    receivedAllowancePaise: cashflow.allowancePaise,
    extraIncomePaise: cashflow.extraIncomePaise,
    totalIncomeThisMonthPaise,
    totalSpentThisMonthPaise,
    remainingAllowancePaise,
    allowanceBaselinePaise,
    savingsTargetPaise: state.settings.monthlySavingsTargetPaise,
    netSavedThisPeriodPaise,
    protectedReservePaise: state.settings.protectedReservePaise,
    quickSpendShortcuts: state.quickSpendShortcuts || [],
    categoryBreakdown,
    fixedBills,
    splitSummary,
    streaks,
    monthlySummary,
    savingsGoals,
    previousPeriodSummary,
    closedPeriods,
    recentTransactions,
  };
}

/**
 * Selects filtered and date-grouped transaction history.
 * @param {object} state
 * @param {{ typeFilter?: string, bucketFilter?: string, query?: string }} [filters]
 */
export function selectHistoryGroups(
  state,
  { typeFilter = 'all', bucketFilter = 'all', query = '' } = {}
) {
  const q = query.trim().toLowerCase();
  const reverseOrdered = [...sortLedgerChronologically(state.ledger)].reverse();

  const filtered = reverseOrdered.filter((entry) => {
    if (typeFilter === 'income') {
      if (entry.type !== 'allowance' && entry.type !== 'income') return false;
    } else if (typeFilter === 'expense') {
      if (entry.type !== 'expense' && entry.type !== 'fixed_expense') return false;
    } else if (typeFilter === 'transfer') {
      if (entry.type !== 'transfer') return false;
    } else if (typeFilter === 'refund') {
      if (entry.type !== 'refund') return false;
    } else if (typeFilter === 'adjustment') {
      if (entry.type !== 'adjustment') return false;
    }

    if (bucketFilter !== 'all') {
      if (entry.type === 'transfer') {
        if (entry.fromBucket !== bucketFilter && entry.toBucket !== bucketFilter) return false;
      } else if (entry.bucket !== bucketFilter) {
        return false;
      }
    }

    if (q.length > 0) {
      const hay = [
        entry.note || '',
        entry.category || '',
        entry.source || '',
        entry.type || '',
        entry.bucket || '',
        entry.fromBucket || '',
        entry.toBucket || '',
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }

    return true;
  });

  const groupsMap = new Map();
  for (const entry of filtered) {
    if (!groupsMap.has(entry.effectiveDate)) {
      groupsMap.set(entry.effectiveDate, []);
    }
    groupsMap.get(entry.effectiveDate).push({
      entry,
      permissions: getEntryPermissions(entry, state),
    });
  }

  return Array.from(groupsMap.entries()).map(([date, items]) => ({
    date,
    items,
  }));
}
