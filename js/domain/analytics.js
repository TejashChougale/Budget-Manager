import {
  WEEKDAY_NAMES,
  addDays,
  getWeekdayIndex,
  isValidCivilDate,
  parseCivilDate,
} from './dates.js';
import { assertSafePaiseInt, toSafePaiseNumber } from './money.js';
import { findPeriodForDate, getSortedPeriods } from './periods.js';
import { computeSafeToSpend } from './safeToSpend.js';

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
  const period = periodKey ? state.periods?.[periodKey] ?? null : null;
  if (!period) {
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

  const refundedByOrig = buildRefundedByOriginalMap(state.ledger);
  const categorySums = new Map();
  const weekdaySums = new Map();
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
    if (netBig === 0n) continue;

    categorySums.set(entry.category, (categorySums.get(entry.category) ?? 0n) + netBig);

    if (entry.bucket === 'cash') cashBig += netBig;
    else if (entry.bucket === 'upi') upiBig += netBig;

    const wd = getWeekdayIndex(entry.effectiveDate);
    weekdaySums.set(wd, (weekdaySums.get(wd) ?? 0n) + netBig);
  }

  // Apply unlinked period refunds consistently across Cash/UPI, category, and weekday totals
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
  }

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
