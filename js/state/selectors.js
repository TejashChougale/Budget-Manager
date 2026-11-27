import {
  computeBucketBalances,
  computePeriodCashflow,
  getNegativeSpendWarnings,
  sortLedgerChronologically,
} from '../domain/balances.js';
import { addPaise, subPaise, toSafePaiseNumber } from '../domain/money.js';
import { getActivePeriod } from '../domain/periods.js';
import { computeSafeToSpend } from '../domain/safeToSpend.js';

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
  return { editable: true, deletable: true, lockReason: null };
}

/**
 * Selects complete dashboard metrics purely from state and civil today.
 * @param {object} state
 * @param {string} today
 */
export function selectDashboardViewModel(state, today) {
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
  const totalSpentThisMonthPaise = toSafePaiseNumber(
    BigInt(cashflow.variableExpensePaise) + BigInt(cashflow.fixedExpensePaise),
    'Total spent this month'
  );
  const totalIncomeThisMonthPaise = addPaise(cashflow.allowancePaise, cashflow.extraIncomePaise);

  const allowanceBaselinePaise =
    expectedAllowancePaise > 0 ? expectedAllowancePaise : cashflow.allowancePaise;
  const remainingAllowancePaise = subPaise(allowanceBaselinePaise, totalSpentThisMonthPaise);

  // Net saved this active period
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

  return {
    activePeriod,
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
