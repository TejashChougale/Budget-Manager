import { computeBucketBalances, computePeriodCashflow } from './balances.js';
import { EXPENSE_CATEGORIES } from './constants.js';
import {
  WEEKDAY_NAMES,
  addDays,
  getWeekdayIndex,
  isValidCivilDate,
  parseCivilDate,
} from './dates.js';
import { deriveFixedInstanceState } from './fixedExpenses.js';
import { computeGoalProgress, computeTotalAllocatedGoalsPaise } from './goals.js';
import { addPaise, assertSafePaiseInt, subPaise, toSafePaiseNumber } from './money.js';
import { findPeriodForDate, getSortedPeriods } from './periods.js';
import { computeSafeToSpend } from './safeToSpend.js';
import { selectSplitSummary } from './splits.js';

/**
 * Aggregates refunded paise mapped by linked original expense/fixed_expense id.
 * @param {object[]} ledger
 * @returns {Map<string, bigint>}
 */
function buildRefundedByOriginalMap(ledger) {
  const refundedByOrig = new Map();
  for (const entry of ledger) {
    if (entry.type === 'refund' && entry.relatedEntryId !== null) {
      const amt = BigInt(
        assertSafePaiseInt(entry.amountPaise, { allowZero: false, allowNegative: false })
      );
      refundedByOrig.set(entry.relatedEntryId, (refundedByOrig.get(entry.relatedEntryId) ?? 0n) + amt);
    }
  }
  return refundedByOrig;
}

/**
 * Resolves the tracking start civil date for streak evaluation without granting phantom days
 * prior to user onboarding or first recorded transaction.
 * @param {object} state
 * @returns {string | null}
 */
export function resolveTrackingStartDate(state) {
  if (!state?.onboardingCompleted) return null;
  if (isValidCivilDate(state.onboardingDate)) {
    return state.onboardingDate;
  }
  const openingDates = state.ledger
    .filter((e) => e.type === 'adjustment' && e.reason === 'opening_balance')
    .map((e) => e.effectiveDate)
    .sort();
  if (openingDates.length > 0) return openingDates[0];

  if (state.ledger.length > 0) {
    const sorted = [...state.ledger].map((e) => e.effectiveDate).sort();
    return sorted[0];
  }

  const periods = getSortedPeriods(state);
  return periods[0]?.startDate ?? null;
}

/**
 * Computes net eligible daily spending (expenses + fixed_expenses minus linked refunds)
 * keyed by civil date "YYYY-MM-DD". Excludes transfers, allowance, income, and adjustments.
 *
 * @param {object[]} ledger
 * @returns {Map<string, bigint>}
 */
export function computeDailyEligibleSpendMap(ledger) {
  const byDate = new Map();
  const refundedByOrig = buildRefundedByOriginalMap(ledger);

  for (const entry of ledger) {
    if (entry.type !== 'expense' && entry.type !== 'fixed_expense') continue;
    const grossBig = BigInt(
      assertSafePaiseInt(entry.amountPaise, { allowZero: false, allowNegative: false })
    );
    const refundedBig = refundedByOrig.get(entry.id) ?? 0n;
    const netBig = grossBig > refundedBig ? grossBig - refundedBig : 0n;
    byDate.set(entry.effectiveDate, (byDate.get(entry.effectiveDate) ?? 0n) + netBig);
  }

  // Subtract unlinked refunds cleanly on their own date (clamped >= 0)
  for (const entry of ledger) {
    if (entry.type === 'refund' && entry.relatedEntryId === null) {
      const amt = BigInt(
        assertSafePaiseInt(entry.amountPaise, { allowZero: false, allowNegative: false })
      );
      const current = byDate.get(entry.effectiveDate) ?? 0n;
      byDate.set(entry.effectiveDate, current > amt ? current - amt : 0n);
    }
  }

  return byDate;
}

/**
 * Computes deterministic historical daily cap for a completed civil date using only ledger events
 * up to dateStr when no sealed snapshot exists yet. Never overwrites sealed snapshots.
 *
 * @param {object} state
 * @param {string} dateStr
 * @returns {number | null}
 */
export function computeHistoricalDailyCapForDate(state, dateStr) {
  parseCivilDate(dateStr);
  const period = findPeriodForDate(state, dateStr);
  if (!period) return null;

  const periodCopy = { ...period, status: 'active', closedAt: null };
  const rawInstances = state.fixedExpenseInstances?.[period.periodKey] ?? [];
  const filteredInstances = rawInstances.map((inst) => ({
    ...inst,
    isCarriedOver: false,
    manualSettlement:
      inst.manualSettlement && inst.manualSettlement.effectiveDate > dateStr
        ? null
        : inst.manualSettlement,
  }));

  const projectedState = {
    ...state,
    periods: { [period.periodKey]: periodCopy },
    fixedExpenseInstances: { [period.periodKey]: filteredInstances },
    ledger: state.ledger.filter(
      (e) =>
        e.effectiveDate <= dateStr &&
        !(e.type === 'transfer' && e.transferKind === 'rollover_sweep')
    ),
  };

  return computeSafeToSpend(projectedState, dateStr).dailyCapTodayPaise;
}

/**
 * Computes completed-day Within-Budget and No-Spend streaks up through yesterday (today - 1).
 * Never counts current unfinished day or future dates, and respects sealed dailyCapSnapshots.
 *
 * @param {object} state
 * @param {string} today
 * @returns {{
 *   withinBudgetStreak: number,
 *   noSpendStreak: number,
 *   trackingStartDate: string | null,
 *   lastCompletedDate: string | null
 * }}
 */
export function computeStreaks(state, today) {
  parseCivilDate(today);
  const trackingStartDate = resolveTrackingStartDate(state);
  if (!trackingStartDate) {
    return {
      withinBudgetStreak: 0,
      noSpendStreak: 0,
      trackingStartDate: null,
      lastCompletedDate: null,
    };
  }

  const yesterday = addDays(today, -1);
  if (yesterday < trackingStartDate) {
    return {
      withinBudgetStreak: 0,
      noSpendStreak: 0,
      trackingStartDate,
      lastCompletedDate: null,
    };
  }

  const dailySpendMap = computeDailyEligibleSpendMap(state.ledger);
  const snapshots = state.dailyCapSnapshots || {};

  let noSpendStreak = 0;
  let noSpendBroken = false;
  let withinBudgetStreak = 0;
  let withinBroken = false;

  for (let cursor = yesterday; cursor >= trackingStartDate; cursor = addDays(cursor, -1)) {
    const period = findPeriodForDate(state, cursor);
    if (!period) {
      break;
    }

    const spentBig = dailySpendMap.get(cursor) ?? 0n;

    if (!noSpendBroken) {
      if (spentBig === 0n) {
        noSpendStreak += 1;
      } else {
        noSpendBroken = true;
      }
    }

    if (!withinBroken) {
      const capNum =
        typeof snapshots[cursor] === 'number' && Number.isSafeInteger(snapshots[cursor])
          ? snapshots[cursor]
          : computeHistoricalDailyCapForDate(state, cursor);

      if (capNum === null) {
        withinBroken = true;
      } else if (spentBig <= BigInt(capNum)) {
        withinBudgetStreak += 1;
      } else {
        withinBroken = true;
      }
    }

    if (noSpendBroken && withinBroken) {
      break;
    }
  }

  return {
    withinBudgetStreak,
    noSpendStreak,
    trackingStartDate,
    lastCompletedDate: yesterday,
  };
}

const FULL_MONTH_NAMES = Object.freeze([
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]);

/**
 * Shared pure reconciler for period expenses (expense + fixed_expense minus linked refunds,
 * plus unlinked refunds reconciled consistently across wallets, categories, and dates).
 * Used by both computeMonthlySummary() and buildMonthlyReportData().
 * @param {object} state
 * @param {string} periodKey
 */
function reconcilePeriodExpenses(state, periodKey) {
  const period = periodKey ? state.periods?.[periodKey] ?? null : null;
  if (!period) {
    return null;
  }

  const refundedByOrig = buildRefundedByOriginalMap(state.ledger);
  const categorySums = new Map();
  const weekdaySums = new Map();
  const dailyMap = new Map(); // date -> { netBig: bigint, count: number }
  let cashBig = 0n;
  let upiBig = 0n;

  for (const entry of state.ledger) {
    if (entry.periodKey !== periodKey) continue;
    if (entry.type !== 'expense' && entry.type !== 'fixed_expense') continue;

    const grossBig = BigInt(
      assertSafePaiseInt(entry.amountPaise, { allowZero: false, allowNegative: false })
    );
    const refundedBig = refundedByOrig.get(entry.id) ?? 0n;
    const netBig = grossBig > refundedBig ? grossBig - refundedBig : 0n;

    const dayRec = dailyMap.get(entry.effectiveDate) ?? { netBig: 0n, count: 0 };
    dayRec.count += 1;
    dayRec.netBig += netBig;
    dailyMap.set(entry.effectiveDate, dayRec);

    if (netBig === 0n) continue;

    categorySums.set(entry.category, (categorySums.get(entry.category) ?? 0n) + netBig);
    if (entry.bucket === 'cash') cashBig += netBig;
    else if (entry.bucket === 'upi') upiBig += netBig;

    const wd = getWeekdayIndex(entry.effectiveDate);
    weekdaySums.set(wd, (weekdaySums.get(wd) ?? 0n) + netBig);
  }

  // Apply unlinked period refunds consistently across Cash/UPI, category, weekday, and daily totals
  for (const entry of state.ledger) {
    if (entry.periodKey !== periodKey) continue;
    if (entry.type !== 'refund' || entry.relatedEntryId !== null) continue;
    const amt = BigInt(
      assertSafePaiseInt(entry.amountPaise, { allowZero: false, allowNegative: false })
    );
    const totalAvailableBig = cashBig + upiBig;
    if (totalAvailableBig === 0n) continue;

    const actualReductionBig = amt < totalAvailableBig ? amt : totalAvailableBig;
    if (entry.bucket === 'cash') {
      const fromCash = actualReductionBig < cashBig ? actualReductionBig : cashBig;
      cashBig -= fromCash;
      upiBig -= actualReductionBig - fromCash;
    } else {
      const fromUpi = actualReductionBig < upiBig ? actualReductionBig : upiBig;
      upiBig -= fromUpi;
      cashBig -= actualReductionBig - fromUpi;
    }

    let remCat = actualReductionBig;
    const sameCat = categorySums.get(entry.category) ?? 0n;
    const takeSameCat = remCat < sameCat ? remCat : sameCat;
    if (takeSameCat > 0n) {
      categorySums.set(entry.category, sameCat - takeSameCat);
      remCat -= takeSameCat;
    }
    if (remCat > 0n) {
      const sortedCats = [...categorySums.entries()].sort((a, b) => (a[1] > b[1] ? -1 : a[1] < b[1] ? 1 : 0));
      for (const [cat, val] of sortedCats) {
        if (remCat === 0n) break;
        const take = remCat < val ? remCat : val;
        if (take > 0n) {
          categorySums.set(cat, val - take);
          remCat -= take;
        }
      }
    }

    const wd = getWeekdayIndex(entry.effectiveDate);
    let remWd = actualReductionBig;
    const sameWd = weekdaySums.get(wd) ?? 0n;
    const takeSameWd = remWd < sameWd ? remWd : sameWd;
    if (takeSameWd > 0n) {
      weekdaySums.set(wd, sameWd - takeSameWd);
      remWd -= takeSameWd;
    }
    if (remWd > 0n) {
      const sortedWds = [...weekdaySums.entries()].sort((a, b) => (a[1] > b[1] ? -1 : a[1] < b[1] ? 1 : 0));
      for (const [dIdx, val] of sortedWds) {
        if (remWd === 0n) break;
        const take = remWd < val ? remWd : val;
        if (take > 0n) {
          weekdaySums.set(dIdx, val - take);
          remWd -= take;
        }
      }
    }

    let remDay = actualReductionBig;
    const sameDayRec = dailyMap.get(entry.effectiveDate);
    if (sameDayRec && sameDayRec.netBig > 0n) {
      const takeSameDay = remDay < sameDayRec.netBig ? remDay : sameDayRec.netBig;
      sameDayRec.netBig -= takeSameDay;
      remDay -= takeSameDay;
    }
    if (remDay > 0n) {
      const sortedDays = [...dailyMap.entries()].sort((a, b) => (a[1].netBig > b[1].netBig ? -1 : a[1].netBig < b[1].netBig ? 1 : 0));
      for (const [, dRec] of sortedDays) {
        if (remDay === 0n) break;
        const take = remDay < dRec.netBig ? remDay : dRec.netBig;
        if (take > 0n) {
          dRec.netBig -= take;
          remDay -= take;
        }
      }
    }
  }

  return { period, categorySums, weekdaySums, dailyMap, cashBig, upiBig };
}

/**
 * Computes Smart Monthly Summary metrics for a selected periodKey strictly from ledger data:
 * - Top Spending Category (net eligible expenses after linked refunds)
 * - Cash vs UPI net amounts and percentage split (guaranteed total 100% when spending > 0)
 * - Highest-Spending Weekday using pure civil calendar math
 *
 * Excludes transfers, savings movements, allowances, income, and adjustments.
 * Prevents double-counting split repayments by reconciling linked refunds once per source expense.
 *
 * @param {object} state
 * @param {string | null} periodKey
 */
export function computeMonthlySummary(state, periodKey) {
  const reconciled = reconcilePeriodExpenses(state, periodKey);
  if (!reconciled) {
    return {
      periodKey: null,
      hasExpenses: false,
      totalSpentPaise: 0,
      topCategory: null,
      cashSpentPaise: 0,
      upiSpentPaise: 0,
      cashPercent: 0,
      upiPercent: 0,
      highestWeekday: null,
    };
  }

  const { categorySums, weekdaySums, cashBig, upiBig } = reconciled;
  const totalBig = cashBig + upiBig;
  if (totalBig === 0n) {
    return {
      periodKey,
      hasExpenses: false,
      totalSpentPaise: 0,
      topCategory: null,
      cashSpentPaise: 0,
      upiSpentPaise: 0,
      cashPercent: 0,
      upiPercent: 0,
      highestWeekday: null,
    };
  }

  let topCategory = null;
  let topCategoryBig = 0n;
  for (const [category, amtBig] of categorySums.entries()) {
    if (amtBig > topCategoryBig) {
      topCategoryBig = amtBig;
      topCategory = category;
    }
  }

  let topWeekdayIdx = null;
  let topWeekdayBig = 0n;
  for (const [wd, amtBig] of weekdaySums.entries()) {
    if (amtBig > topWeekdayBig) {
      topWeekdayBig = amtBig;
      topWeekdayIdx = wd;
    }
  }

  const cashPercent = Number((cashBig * 100n + totalBig / 2n) / totalBig);
  const upiPercent = 100 - cashPercent;

  return {
    periodKey,
    hasExpenses: true,
    totalSpentPaise: toSafePaiseNumber(totalBig, 'Monthly summary total spent'),
    topCategory: topCategory
      ? {
          category: topCategory,
          amountPaise: toSafePaiseNumber(topCategoryBig, 'Top category spend'),
        }
      : null,
    cashSpentPaise: toSafePaiseNumber(cashBig, 'Monthly cash spend'),
    upiSpentPaise: toSafePaiseNumber(upiBig, 'Monthly UPI spend'),
    cashPercent,
    upiPercent,
    highestWeekday:
      topWeekdayIdx !== null
        ? {
            weekdayIndex: topWeekdayIdx,
            weekdayName: WEEKDAY_NAMES[topWeekdayIdx],
            amountPaise: toSafePaiseNumber(topWeekdayBig, 'Top weekday spend'),
          }
        : null,
  };
}

/**
 * Formats an exact period month/year title supporting custom budget cycle start days.
 * @param {string} startDate
 * @param {string} endDate
 * @returns {string}
 */
function formatPeriodMonthYearLabel(startDate, endDate) {
  const s = parseCivilDate(startDate);
  const e = parseCivilDate(endDate);
  if (s.year === e.year && s.month === e.month) {
    return `${FULL_MONTH_NAMES[s.month - 1]} ${s.year}`;
  }
  if (s.year === e.year) {
    return `${FULL_MONTH_NAMES[s.month - 1]} - ${FULL_MONTH_NAMES[e.month - 1]} ${s.year}`;
  }
  return `${FULL_MONTH_NAMES[s.month - 1]} ${s.year} - ${FULL_MONTH_NAMES[e.month - 1]} ${e.year}`;
}

/**
 * Builds complete, internally consistent report data for a selected budget period
 * reusing existing domain calculators without altering any balances or financial rules.
 *
 * @param {object} state
 * @param {string} periodKey
 * @param {{ today?: string }} [options]
 */
export function buildMonthlyReportData(state, periodKey, { today } = {}) {
  const reconciled = reconcilePeriodExpenses(state, periodKey);
  if (!reconciled) {
    throw new Error(`Period "${periodKey}" does not exist`);
  }

  const { period, categorySums, dailyMap, cashBig, upiBig } = reconciled;
  const summary = computeMonthlySummary(state, periodKey);
  const cashflow = computePeriodCashflow(state.ledger || [], periodKey);
  const totalBig = cashBig + upiBig;

  const expectedAllowancePaise = state.allowancePlan?.expectedMonthlyPaise ?? 0;
  const totalIncomePaise = addPaise(cashflow.allowancePaise, cashflow.extraIncomePaise);
  const allowanceBaselinePaise =
    expectedAllowancePaise > 0 ? expectedAllowancePaise : cashflow.allowancePaise;
  const remainingBudgetPaise = subPaise(allowanceBaselinePaise, summary.totalSpentPaise);

  // Category breakdown strictly consistent with Monthly Summary totals
  const catOrder = new Map(EXPENSE_CATEGORIES.map((c, idx) => [c, idx]));
  const categories = [...categorySums.entries()]
    .filter(([, amtBig]) => amtBig > 0n)
    .sort((a, b) => {
      if (a[1] !== b[1]) return a[1] > b[1] ? -1 : 1;
      return (catOrder.get(a[0]) ?? 999) - (catOrder.get(b[0]) ?? 999);
    })
    .map(([category, amtBig]) => ({
      category,
      amountPaise: toSafePaiseNumber(amtBig, `Report category ${category}`),
      percent: totalBig > 0n ? Number((amtBig * 100n + totalBig / 2n) / totalBig) : 0,
    }));

  // Daily spending summary (chronological) & highest spending day
  const dailySummary = [...dailyMap.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([date, info]) => ({
      date,
      weekdayName: WEEKDAY_NAMES[getWeekdayIndex(date)],
      txCount: info.count,
      amountBig: info.netBig,
      amountPaise: toSafePaiseNumber(info.netBig, `Daily spend ${date}`),
    }))
    .filter((d) => d.txCount > 0 || d.amountBig > 0n);

  let highestSpendingDay = null;
  for (const day of dailySummary) {
    if (
      day.amountBig > 0n &&
      (!highestSpendingDay || day.amountBig > highestSpendingDay.amountBig)
    ) {
      highestSpendingDay = day;
    }
  }

  // Fixed monthly bills scoped strictly to selected periodKey
  const rawInstances = state.fixedExpenseInstances?.[periodKey] ?? [];
  const fixedBills = rawInstances.map((inst) => {
    const derived = deriveFixedInstanceState(inst, state.ledger || []);
    return {
      instanceId: inst.instanceId,
      title: inst.titleSnapshot,
      category: inst.category,
      dueDay: inst.dueDay,
      expectedAmountPaise: inst.expectedAmountPaise,
      netPaidPaise: derived.netPaidPaise,
      remainingUnpaidPaise: derived.remainingUnpaidPaise,
      status: derived.status,
      originPeriodKey: inst.originPeriodKey,
    };
  });

  // Current Savings Goals snapshot (explicitly labeled non-historical in PDF)
  const balances = computeBucketBalances(state.ledger || []);
  const rawGoals = state.savingsGoals || [];
  const totalAllocatedGoalsPaise = computeTotalAllocatedGoalsPaise(rawGoals);
  const unallocatedSavingsPaise = toSafePaiseNumber(
    BigInt(balances.savings) > BigInt(totalAllocatedGoalsPaise)
      ? BigInt(balances.savings) - BigInt(totalAllocatedGoalsPaise)
      : 0n,
    'Unallocated savings'
  );
  const savingsGoals = rawGoals.map((goal) => {
    const progress = computeGoalProgress(goal);
    return {
      id: goal.id,
      name: goal.name,
      targetPaise: goal.targetPaise,
      savedPaise: goal.savedPaise,
      remainingPaise: progress.remainingPaise,
      percent: progress.percent,
      isCompleted: progress.isCompleted,
      targetDate: goal.targetDate || null,
    };
  });

  // Current Pending Friend Settlements snapshot (explicitly labeled non-historical in PDF)
  const splitSummary = selectSplitSummary(state);
  const pendingSettlements = splitSummary.items
    .filter((item) => item.derived.outstandingPaise > 0)
    .map(({ split, sourceEntry, derived }) => ({
      splitId: split.id,
      friendName: split.friendName,
      effectiveDate: split.effectiveDate,
      note: sourceEntry?.note || '',
      owedPaise: split.owedPaise,
      repaidPaise: derived.repaidPaise,
      outstandingPaise: derived.outstandingPaise,
      status: derived.status,
    }));

  return {
    periodKey,
    monthYearLabel: formatPeriodMonthYearLabel(period.startDate, period.endDate),
    startDate: period.startDate,
    endDate: period.endDate,
    cycleStartDay: period.cycleStartDaySnapshot,
    status: period.status,
    generatedDate: today || null,
    hasExpenses: summary.hasExpenses,
    receivedAllowancePaise: cashflow.allowancePaise,
    extraIncomePaise: cashflow.extraIncomePaise,
    expectedAllowancePaise,
    allowanceBaselinePaise,
    totalIncomePaise,
    totalExpensesPaise: summary.totalSpentPaise,
    remainingBudgetPaise,
    cashSpentPaise: summary.cashSpentPaise,
    upiSpentPaise: summary.upiSpentPaise,
    cashPercent: summary.cashPercent,
    upiPercent: summary.upiPercent,
    topCategory: summary.topCategory,
    highestWeekday: summary.highestWeekday,
    highestSpendingDay: highestSpendingDay
      ? {
          date: highestSpendingDay.date,
          weekdayName: highestSpendingDay.weekdayName,
          amountPaise: highestSpendingDay.amountPaise,
          txCount: highestSpendingDay.txCount,
        }
      : null,
    categories,
    dailySummary: dailySummary.map(({ date, weekdayName, txCount, amountPaise }) => ({
      date,
      weekdayName,
      txCount,
      amountPaise,
    })),
    fixedBills,
    rolloverSummary: period.summary ?? null,
    savingsSnapshot: {
      totalSavingsPaise: balances.savings,
      totalAllocatedPaise: totalAllocatedGoalsPaise,
      unallocatedSavingsPaise,
      goals: savingsGoals,
    },
    pendingSettlements: {
      totalOutstandingPaise: splitSummary.totalOutstandingPaise,
      items: pendingSettlements,
    },
  };
}
