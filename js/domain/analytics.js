import { computeBucketBalances, computePeriodCashflow } from './balances.js';
import { EXPENSE_CATEGORIES } from './constants.js';
import {
  WEEKDAY_NAMES,
  addDays,
  diffDays,
  getWeekdayIndex,
  isValidCivilDate,
  parseCivilDate,
} from './dates.js';
import { deriveFixedInstanceState } from './fixedExpenses.js';
import { computeGoalProgress, computeTotalAllocatedGoalsPaise } from './goals.js';
import { addPaise, assertSafePaiseInt, subPaise, toSafePaiseNumber } from './money.js';
import { findPeriodForDate } from './periods.js';
import {
  accumulateBucketDeltas,
  computePeriodDailyCapMetrics,
  evaluateSafeToSpendPool,
} from './safeToSpend.js';
import { selectSplitSummary } from './splits.js';

const EMPTY_ARRAY = Object.freeze([]);

/**
 * Aggregates refunded paise mapped by linked original expense/fixed_expense id.
 * @param {object[]} ledger
 * @returns {Map<string, bigint>}
 */
export function buildRefundedByOriginalMap(ledger) {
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

  let minOpeningDate = null;
  let minLedgerDate = null;
  for (const entry of state.ledger || []) {
    if (minLedgerDate === null || entry.effectiveDate < minLedgerDate) {
      minLedgerDate = entry.effectiveDate;
    }
    if (
      entry.type === 'adjustment' &&
      entry.reason === 'opening_balance' &&
      (minOpeningDate === null || entry.effectiveDate < minOpeningDate)
    ) {
      minOpeningDate = entry.effectiveDate;
    }
  }
  if (minOpeningDate !== null) return minOpeningDate;
  if (minLedgerDate !== null) return minLedgerDate;

  let minPeriodStart = null;
  for (const period of Object.values(state.periods || {})) {
    if (minPeriodStart === null || period.startDate < minPeriodStart) {
      minPeriodStart = period.startDate;
    }
  }
  return minPeriodStart;
}

/**
 * Builds a lazy period lookup function with last-period hit cache and binary search
 * for non-overlapping periods, falling back to linear scan if periods overlap.
 *
 * @param {object} state
 * @returns {(dateStr: string) => object | null}
 */
export function createPeriodLookup(state) {
  let initialized = false;
  let rawPeriods = null;
  let sortedPeriods = null;
  let canBinarySearch = false;
  let lastMatched = null;

  function init() {
    initialized = true;
    rawPeriods = Object.values(state.periods || {});
    if (rawPeriods.length === 0) return;

    sortedPeriods = [...rawPeriods].sort((a, b) =>
      a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0
    );
    canBinarySearch = true;
    for (let i = 0; i < sortedPeriods.length; i += 1) {
      const curr = sortedPeriods[i];
      if (
        curr.startDate > curr.endDate ||
        (i > 0 && sortedPeriods[i - 1].endDate >= curr.startDate)
      ) {
        canBinarySearch = false;
        break;
      }
    }
  }

  return function findPeriod(dateStr) {
    parseCivilDate(dateStr);
    if (!initialized) init();
    if (rawPeriods.length === 0) return null;

    if (canBinarySearch) {
      if (lastMatched && lastMatched.startDate <= dateStr && dateStr <= lastMatched.endDate) {
        return lastMatched;
      }
      let lo = 0;
      let hi = sortedPeriods.length - 1;
      let match = null;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const candidate = sortedPeriods[mid];
        if (dateStr < candidate.startDate) {
          hi = mid - 1;
        } else if (dateStr > candidate.endDate) {
          lo = mid + 1;
        } else {
          match = candidate;
          break;
        }
      }
      if (match) {
        lastMatched = match;
      }
      return match;
    }

    for (const period of rawPeriods) {
      if (period.startDate <= dateStr && dateStr <= period.endDate) {
        return period;
      }
    }
    return null;
  };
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

  return computePeriodDailyCapMetrics(state, dateStr, {
    activePeriodOverride: period,
    maxEffectiveDate: dateStr,
    excludeRolloverSweep: true,
    maskHistoricalFixed: true,
    validateToday: false,
  }).dailyCapTodayPaise;
}

const FIXED_EVENT_SORT = (a, b) => {
  if (a.effectiveDate !== b.effectiveDate) return a.effectiveDate < b.effectiveDate ? -1 : 1;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
};

function appendFixedInstanceBreakpoints(
  inst,
  payments,
  refundPairs,
  anchorDate,
  deltaByDate
) {
  const expectedBig = BigInt(
    assertSafePaiseInt(inst.expectedAmountPaise, {
      allowZero: false,
      allowNegative: false,
      label: 'instance.expectedAmountPaise',
    })
  );

  const instBaseRemaining = inst.isSkipped ? 0n : expectedBig;
  const events = [];
  for (const p of payments) {
    events.push({
      kind: 'payment',
      effectiveDate: p.effectiveDate,
      createdAt: p.createdAt,
      id: p.id,
      amountPaise: p.amountPaise,
      settleOnPayment: Boolean(p.settleOnPayment),
    });
  }
  for (const pair of refundPairs) {
    const r = pair.refund;
    events.push({
      kind: 'refund',
      effectiveDate: r.effectiveDate,
      createdAt: r.createdAt,
      id: r.id,
      amountPaise: r.amountPaise,
      reopenFixedBill: Boolean(r.reopenFixedBill),
    });
  }
  if (inst.manualSettlement && inst.manualSettlement.effectiveDate <= anchorDate) {
    events.push({
      kind: 'manual_settle',
      effectiveDate: inst.manualSettlement.effectiveDate,
      createdAt: inst.manualSettlement.createdAt,
      id: inst.manualSettlement.id,
    });
  }

  if (events.length === 0) {
    return instBaseRemaining;
  }

  events.sort(FIXED_EVENT_SORT);

  let paidBig = 0n;
  let refundedBig = 0n;
  let settled = false;
  let runningNet = 0n;
  let prevRemaining = instBaseRemaining;

  let idx = 0;
  while (idx < events.length) {
    const evDate = events[idx].effectiveDate;
    while (idx < events.length && events[idx].effectiveDate === evDate) {
      const ev = events[idx];
      if (ev.kind === 'payment') {
        const amt = BigInt(ev.amountPaise);
        paidBig += amt;
        runningNet += amt;
        if (runningNet >= expectedBig || ev.settleOnPayment) {
          settled = true;
        }
      } else if (ev.kind === 'manual_settle') {
        settled = true;
      } else if (ev.kind === 'refund') {
        const amt = BigInt(ev.amountPaise);
        refundedBig += amt;
        runningNet -= amt;
        if (ev.reopenFixedBill) {
          settled = runningNet >= expectedBig;
        }
      }
      idx += 1;
    }

    const netPaidBig = paidBig > refundedBig ? paidBig - refundedBig : 0n;
    toSafePaiseNumber(paidBig, 'paidAmountPaise');
    toSafePaiseNumber(refundedBig, 'refundedAmountPaise');
    toSafePaiseNumber(netPaidBig, 'netPaidPaise');

    let nextRemaining = 0n;
    if (!inst.isSkipped && netPaidBig < expectedBig && !settled) {
      nextRemaining = expectedBig - netPaidBig;
    }
    toSafePaiseNumber(nextRemaining, 'remainingUnpaidPaise');

    if (nextRemaining !== prevRemaining) {
      deltaByDate.set(evDate, (deltaByDate.get(evDate) ?? 0n) + (nextRemaining - prevRemaining));
      prevRemaining = nextRemaining;
    }
  }

  return instBaseRemaining;
}

/**
 * Creates a lazy incremental resolver for historical daily caps across monotonically decreasing dates.
 * Eliminates repeated O(N * F) ledger scans during long unsealed streaks and snapshot sealing
 * while falling back cleanly to `computeHistoricalDailyCapForDate()` on out-of-order calls.
 *
 * @param {object} state
 * @param {{ findPeriod?: (dateStr: string) => object | null }} [options]
 */
export function createHistoricalDailyCapResolver(state, { findPeriod } = {}) {
  const resolvePeriod = findPeriod ?? createPeriodLookup(state);
  let initialized = false;
  let anchorDate = null;
  let currentFrontierDate = null;
  let bucketTotals = null;
  let periodTransfers = null;
  let deltasByDate = null;
  let eventDates = null;
  let eventCursor = -1;
  let fixedPaymentsByInstance = null;
  let fixedRefundsByInstance = null;
  const periodFixedTrackers = new Map();

  function getOrCreateDayRec(dateStr) {
    let rec = deltasByDate.get(dateStr);
    if (!rec) {
      rec = {
        cashBig: 0n,
        upiBig: 0n,
        savingsBig: 0n,
        expensesTodayBig: 0n,
        sameDayRefundsTodayBig: 0n,
        periodTransferDeltas: null,
      };
      deltasByDate.set(dateStr, rec);
    }
    return rec;
  }

  function initAtAnchor(initialDate) {
    initialized = true;
    anchorDate = initialDate;
    currentFrontierDate = initialDate;
    bucketTotals = { cashBig: 0n, upiBig: 0n, savingsBig: 0n };
    periodTransfers = new Map();
    deltasByDate = new Map();
    fixedPaymentsByInstance = new Map();

    const entriesById = new Map();
    const sameDayRefundCandidates = [];
    const fixedPaymentById = new Map();
    const allLinkedRefunds = [];

    for (const entry of state.ledger || []) {
      if (entry.effectiveDate > anchorDate) continue;
      if (entry.type === 'transfer' && entry.transferKind === 'rollover_sweep') continue;

      const amtBig = BigInt(
        assertSafePaiseInt(entry.amountPaise, {
          allowZero: false,
          allowNegative: false,
          label: `entry(${entry.id}).amountPaise`,
        })
      );

      accumulateBucketDeltas(entry, amtBig, bucketTotals);
      const dayRec = getOrCreateDayRec(entry.effectiveDate);
      accumulateBucketDeltas(entry, amtBig, dayRec);
      entriesById.set(entry.id, entry);

      if (entry.type === 'transfer' && entry.periodKey) {
        if (entry.transferKind === 'save' || entry.transferKind === 'withdraw_savings') {
          let totalTr = periodTransfers.get(entry.periodKey);
          if (!totalTr) {
            totalTr = { savedBig: 0n, withdrawnBig: 0n };
            periodTransfers.set(entry.periodKey, totalTr);
          }
          if (!dayRec.periodTransferDeltas) {
            dayRec.periodTransferDeltas = new Map();
          }
          let dayTr = dayRec.periodTransferDeltas.get(entry.periodKey);
          if (!dayTr) {
            dayTr = { savedBig: 0n, withdrawnBig: 0n };
            dayRec.periodTransferDeltas.set(entry.periodKey, dayTr);
          }
          if (entry.transferKind === 'save') {
            totalTr.savedBig += amtBig;
            dayTr.savedBig += amtBig;
          } else {
            totalTr.withdrawnBig += amtBig;
            dayTr.withdrawnBig += amtBig;
          }
        }
      } else if (entry.type === 'expense') {
        dayRec.expensesTodayBig += amtBig;
      } else if (entry.type === 'fixed_expense' && entry.instanceId) {
        let list = fixedPaymentsByInstance.get(entry.instanceId);
        if (!list) {
          list = [];
          fixedPaymentsByInstance.set(entry.instanceId, list);
        }
        list.push(entry);
        fixedPaymentById.set(entry.id, entry);
      } else if (entry.type === 'refund' && entry.relatedEntryId !== null) {
        allLinkedRefunds.push(entry);
        if (entry.relatedEffectiveDate === entry.effectiveDate) {
          sameDayRefundCandidates.push(entry);
        }
      }
    }

    for (const refundEntry of sameDayRefundCandidates) {
      const linked = entriesById.get(refundEntry.relatedEntryId);
      if (linked && linked.type === 'expense' && linked.effectiveDate <= refundEntry.effectiveDate) {
        const dayRec = deltasByDate.get(refundEntry.effectiveDate);
        dayRec.sameDayRefundsTodayBig += BigInt(refundEntry.amountPaise);
      }
    }

    fixedRefundsByInstance = new Map();
    for (const refundEntry of allLinkedRefunds) {
      const payment = fixedPaymentById.get(refundEntry.relatedEntryId);
      if (!payment) continue;
      let list = fixedRefundsByInstance.get(payment.instanceId);
      if (!list) {
        list = [];
        fixedRefundsByInstance.set(payment.instanceId, list);
      }
      list.push({ refund: refundEntry, payment });
    }

    eventDates = [...deltasByDate.keys()].sort();
    eventCursor = eventDates.length - 1;
  }

  function createPeriodFixedTracker(periodKey) {
    const rawInstances = state.fixedExpenseInstances?.[periodKey] ?? EMPTY_ARRAY;
    if (rawInstances.length === 0) {
      return () => 0;
    }

    let baseRemainingBig = 0n;
    const deltaByDate = new Map();
    const fallbackInstances = [];

    for (const inst of rawInstances) {
      const payments = fixedPaymentsByInstance.get(inst.instanceId) ?? EMPTY_ARRAY;
      const refundPairs = fixedRefundsByInstance.get(inst.instanceId) ?? EMPTY_ARRAY;
      const hasPrePaymentRefund = refundPairs.some(
        (pair) => pair.refund.effectiveDate < pair.payment.effectiveDate
      );
      if (hasPrePaymentRefund) {
        fallbackInstances.push({ inst, payments, refundPairs });
        continue;
      }
      baseRemainingBig += appendFixedInstanceBreakpoints(
        inst,
        payments,
        refundPairs,
        anchorDate,
        deltaByDate
      );
    }

    const breakpoints = [...deltaByDate.entries()].sort((a, b) =>
      a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0
    );
    let anchorTotalBig = baseRemainingBig;
    for (const [, deltaBig] of breakpoints) {
      anchorTotalBig += deltaBig;
    }

    let currentTotalBig = anchorTotalBig;
    let bpCursor = breakpoints.length - 1;
    let lastQueryDate = anchorDate;

    return function getUnpaidForDate(dateStr) {
      if (dateStr > lastQueryDate) {
        currentTotalBig = anchorTotalBig;
        bpCursor = breakpoints.length - 1;
      }
      while (bpCursor >= 0 && breakpoints[bpCursor][0] > dateStr) {
        currentTotalBig -= breakpoints[bpCursor][1];
        bpCursor -= 1;
      }
      lastQueryDate = dateStr;

      let totalBig = currentTotalBig;
      for (const fb of fallbackInstances) {
        const filteredPayments = fb.payments.filter((p) => p.effectiveDate <= dateStr);
        const paidIdSet = new Set(filteredPayments.map((p) => p.id));
        const filteredRefunds = fb.refundPairs
          .filter((pair) => pair.refund.effectiveDate <= dateStr && paidIdSet.has(pair.payment.id))
          .map((pair) => pair.refund);
        const maskedInst = {
          ...fb.inst,
          isCarriedOver: false,
          manualSettlement:
            fb.inst.manualSettlement && fb.inst.manualSettlement.effectiveDate > dateStr
              ? null
              : fb.inst.manualSettlement,
        };
        const derived = deriveFixedInstanceState(maskedInst, [
          ...filteredPayments,
          ...filteredRefunds,
        ]);
        totalBig += BigInt(derived.remainingUnpaidPaise);
      }

      return toSafePaiseNumber(totalBig, 'Unpaid fixed commitments');
    };
  }

  function getPeriodUnpaidFixed(periodKey, dateStr) {
    let tracker = periodFixedTrackers.get(periodKey);
    if (!tracker) {
      tracker = createPeriodFixedTracker(periodKey);
      periodFixedTrackers.set(periodKey, tracker);
    }
    return tracker(dateStr);
  }

  function getCapForDate(dateStr, resolvedPeriod = undefined) {
    parseCivilDate(dateStr);
    const period = resolvedPeriod !== undefined ? resolvedPeriod : resolvePeriod(dateStr);
    if (!period) return null;
    if (!state.onboardingCompleted) return 0;

    if (!initialized) {
      initAtAnchor(dateStr);
    } else if (dateStr > currentFrontierDate) {
      return computeHistoricalDailyCapForDate(state, dateStr);
    }

    while (eventCursor >= 0 && eventDates[eventCursor] > dateStr) {
      const dropDate = eventDates[eventCursor];
      const dayRec = deltasByDate.get(dropDate);
      bucketTotals.cashBig -= dayRec.cashBig;
      bucketTotals.upiBig -= dayRec.upiBig;
      bucketTotals.savingsBig -= dayRec.savingsBig;
      if (dayRec.periodTransferDeltas) {
        for (const [pKey, pDelta] of dayRec.periodTransferDeltas.entries()) {
          const target = periodTransfers.get(pKey);
          if (target) {
            target.savedBig -= pDelta.savedBig;
            target.withdrawnBig -= pDelta.withdrawnBig;
          }
        }
      }
      eventCursor -= 1;
    }
    currentFrontierDate = dateStr;

    const rawDiff = diffDays(dateStr, period.endDate);
    const daysRemaining = rawDiff >= 0 ? rawDiff + 1 : 1;
    const unpaidFixedPaise = getPeriodUnpaidFixed(period.periodKey, dateStr);
    const pTransfers = periodTransfers.get(period.periodKey);
    const savedInPeriodBig = pTransfers ? pTransfers.savedBig : 0n;
    const withdrawnFromSavingsBig = pTransfers ? pTransfers.withdrawnBig : 0n;
    const dayRec = deltasByDate.get(dateStr);
    const expensesTodayBig = dayRec ? dayRec.expensesTodayBig : 0n;
    const sameDayRefundsTodayBig = dayRec ? dayRec.sameDayRefundsTodayBig : 0n;

    return evaluateSafeToSpendPool({
      cashBig: bucketTotals.cashBig,
      upiBig: bucketTotals.upiBig,
      savingsBig: bucketTotals.savingsBig,
      unpaidFixedPaise,
      savedInPeriodBig,
      withdrawnFromSavingsBig,
      monthlySavingsTargetPaise: state.settings.monthlySavingsTargetPaise,
      protectedReservePaise: state.settings.protectedReservePaise,
      expensesTodayBig,
      sameDayRefundsTodayBig,
      daysRemaining,
    }).dailyCapTodayPaise;
  }

  return {
    getCapForDate,
    findPeriod: resolvePeriod,
  };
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
  const findPeriod = createPeriodLookup(state);
  const capResolver = createHistoricalDailyCapResolver(state, { findPeriod });

  let noSpendStreak = 0;
  let noSpendBroken = false;
  let withinBudgetStreak = 0;
  let withinBroken = false;

  for (let cursor = yesterday; cursor >= trackingStartDate; cursor = addDays(cursor, -1)) {
    const period = findPeriod(cursor);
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
          : capResolver.getCapForDate(cursor, period);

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
export function reconcilePeriodExpenses(state, periodKey) {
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
