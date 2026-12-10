import { diffDays, parseCivilDate } from './dates.js';
import { deriveFixedInstanceState } from './fixedExpenses.js';
import { assertSafePaiseInt, toSafePaiseNumber } from './money.js';
import { getActivePeriod } from './periods.js';

const EMPTY_ARRAY = Object.freeze([]);

function createZeroSafeToSpendResult() {
  return {
    hasActivePeriod: false,
    daysRemaining: 0,
    spendableBalancePaise: 0,
    unpaidFixedPaise: 0,
    unfulfilledSavingsPaise: 0,
    protectedReservePaise: 0,
    spentTodayPaise: 0,
    dailyCapTodayPaise: 0,
    safeToSpendTodayPaise: 0,
    overspentTodayPaise: 0,
    deficitPaise: 0,
    paceStatus: 'green',
  };
}

/**
 * Accumulates Cash, UPI, and Savings BigInt deltas for a single ledger entry in one switch pass.
 * Preserves the exact semantics and TypeError behavior of `getEntryBucketDeltaBigInt`.
 *
 * @param {object} entry
 * @param {bigint} amtBig
 * @param {{ cashBig: bigint, upiBig: bigint, savingsBig: bigint }} totals
 */
export function accumulateBucketDeltas(entry, amtBig, totals) {
  switch (entry.type) {
    case 'allowance':
    case 'income':
    case 'refund':
      if (entry.bucket === 'cash') totals.cashBig += amtBig;
      else if (entry.bucket === 'upi') totals.upiBig += amtBig;
      else if (entry.bucket === 'savings') totals.savingsBig += amtBig;
      break;

    case 'expense':
    case 'fixed_expense':
      if (entry.bucket === 'cash') totals.cashBig -= amtBig;
      else if (entry.bucket === 'upi') totals.upiBig -= amtBig;
      else if (entry.bucket === 'savings') totals.savingsBig -= amtBig;
      break;

    case 'transfer':
      if (entry.fromBucket === 'cash') totals.cashBig -= amtBig;
      else if (entry.fromBucket === 'upi') totals.upiBig -= amtBig;
      else if (entry.fromBucket === 'savings') totals.savingsBig -= amtBig;

      if (entry.toBucket === 'cash') totals.cashBig += amtBig;
      else if (entry.toBucket === 'upi') totals.upiBig += amtBig;
      else if (entry.toBucket === 'savings') totals.savingsBig += amtBig;
      break;

    case 'adjustment': {
      const signed = entry.direction === 'credit' ? amtBig : -amtBig;
      if (entry.bucket === 'cash') totals.cashBig += signed;
      else if (entry.bucket === 'upi') totals.upiBig += signed;
      else if (entry.bucket === 'savings') totals.savingsBig += signed;
      break;
    }

    default:
      throw new TypeError(`Unknown ledger entry type: "${entry.type}"`);
  }
}

/**
 * Evaluates Safe-to-Spend metrics from pre-aggregated BigInt bucket/period/day totals.
 * Shared by both live `computeSafeToSpend()` and historical daily cap computations.
 *
 * @param {{
 *   cashBig: bigint,
 *   upiBig: bigint,
 *   savingsBig: bigint,
 *   unpaidFixedPaise: number,
 *   savedInPeriodBig: bigint,
 *   withdrawnFromSavingsBig: bigint,
 *   monthlySavingsTargetPaise: number,
 *   protectedReservePaise: number,
 *   expensesTodayBig: bigint,
 *   sameDayRefundsTodayBig: bigint,
 *   daysRemaining: number
 * }} params
 */
export function evaluateSafeToSpendPool({
  cashBig,
  upiBig,
  savingsBig,
  unpaidFixedPaise,
  savedInPeriodBig,
  withdrawnFromSavingsBig,
  monthlySavingsTargetPaise,
  protectedReservePaise,
  expensesTodayBig,
  sameDayRefundsTodayBig,
  daysRemaining,
}) {
  toSafePaiseNumber(cashBig, 'Cash balance');
  toSafePaiseNumber(upiBig, 'UPI balance');
  toSafePaiseNumber(savingsBig, 'Savings balance');
  const spendableBig = cashBig + upiBig;
  const spendableBalancePaise = toSafePaiseNumber(spendableBig, 'Spendable balance');
  toSafePaiseNumber(spendableBig + savingsBig, 'Total net balance');

  const unpaidFixedBig = BigInt(unpaidFixedPaise);
  const netSavedBig =
    savedInPeriodBig > withdrawnFromSavingsBig
      ? savedInPeriodBig - withdrawnFromSavingsBig
      : 0n;

  const savingsTargetBig = BigInt(monthlySavingsTargetPaise);
  const unfulfilledSavingsBig =
    savingsTargetBig > netSavedBig ? savingsTargetBig - netSavedBig : 0n;

  const protectedReserveBig = BigInt(protectedReservePaise);

  const poolNowBig =
    spendableBig - unpaidFixedBig - unfulfilledSavingsBig - protectedReserveBig;

  const spentTodayBig =
    expensesTodayBig > sameDayRefundsTodayBig
      ? expensesTodayBig - sameDayRefundsTodayBig
      : 0n;

  const poolTodayBaseBig = poolNowBig + spentTodayBig;

  let dailyCapTodayPaise = 0;
  let safeToSpendBig = 0n;
  let overspentTodayBig = 0n;
  let deficitBig = 0n;

  if (poolTodayBaseBig <= 0n) {
    dailyCapTodayPaise = 0;
    safeToSpendBig = 0n;
    deficitBig = poolTodayBaseBig < 0n ? -poolTodayBaseBig : 0n;
    overspentTodayBig = spentTodayBig;
  } else {
    const poolTodayBasePaise = toSafePaiseNumber(poolTodayBaseBig, 'Start of today pool');
    dailyCapTodayPaise = calculateSafeDailySpend(poolTodayBasePaise, daysRemaining);
    const dailyCapBig = BigInt(dailyCapTodayPaise);
    deficitBig = 0n;
    if (spentTodayBig <= dailyCapBig) {
      safeToSpendBig = dailyCapBig - spentTodayBig;
      overspentTodayBig = 0n;
    } else {
      safeToSpendBig = 0n;
      overspentTodayBig = spentTodayBig - dailyCapBig;
    }
  }

  let paceStatus = 'green';
  if (deficitBig > 0n || overspentTodayBig > 0n) {
    paceStatus = 'red';
  } else if (dailyCapTodayPaise === 0) {
    paceStatus = 'yellow';
  } else {
    // Yellow when >= 75% of today's daily cap has been spent
    const dailyCapBig = BigInt(dailyCapTodayPaise);
    if (spentTodayBig * 100n >= dailyCapBig * 75n) {
      paceStatus = 'yellow';
    }
  }

  return {
    hasActivePeriod: true,
    daysRemaining,
    spendableBalancePaise,
    unpaidFixedPaise,
    unfulfilledSavingsPaise: toSafePaiseNumber(unfulfilledSavingsBig, 'Unfulfilled savings'),
    protectedReservePaise: toSafePaiseNumber(protectedReserveBig, 'Protected reserve'),
    spentTodayPaise: toSafePaiseNumber(spentTodayBig, 'Spent today'),
    dailyCapTodayPaise,
    safeToSpendTodayPaise: toSafePaiseNumber(safeToSpendBig, 'Safe to spend today'),
    overspentTodayPaise: toSafePaiseNumber(overspentTodayBig, 'Overspent today'),
    deficitPaise: toSafePaiseNumber(deficitBig, 'Deficit'),
    paceStatus,
  };
}

/**
 * Pure helper calculating daily safe-to-spend paise for a remaining balance and days count.
 * Safely handles zero, negative, or invalid day counts without division errors.
 * Always uses BigInt division and validates safe integer bounds.
 *
 * @param {number} remainingBalancePaise
 * @param {number} daysRemaining
 * @returns {number}
 */
export function calculateSafeDailySpend(remainingBalancePaise, daysRemaining) {
  assertSafePaiseInt(remainingBalancePaise, {
    allowZero: true,
    allowNegative: true,
    label: 'remainingBalancePaise',
  });
  if (
    typeof daysRemaining !== 'number' ||
    !Number.isSafeInteger(daysRemaining) ||
    daysRemaining <= 0
  ) {
    return 0;
  }
  if (remainingBalancePaise <= 0) {
    return 0;
  }
  return toSafePaiseNumber(
    BigInt(remainingBalancePaise) / BigInt(daysRemaining),
    'Safe daily spend'
  );
}

/**
 * Single-pass Safe-to-Spend calculator supporting optional historical prefix filtering
 * so `computeSafeToSpend()` and `computeHistoricalDailyCapForDate()` share one implementation
 * without scanning the ledger per fixed-expense instance.
 *
 * @param {object} state
 * @param {string} today "YYYY-MM-DD"
 * @param {{
 *   activePeriodOverride?: object | null,
 *   maxEffectiveDate?: string | null,
 *   excludeRolloverSweep?: boolean,
 *   maskHistoricalFixed?: boolean,
 *   validateToday?: boolean
 * }} [options]
 */
export function computePeriodDailyCapMetrics(
  state,
  today,
  {
    activePeriodOverride = null,
    maxEffectiveDate = null,
    excludeRolloverSweep = false,
    maskHistoricalFixed = false,
    validateToday = true,
  } = {}
) {
  if (validateToday) {
    parseCivilDate(today);
  }
  const activePeriod = activePeriodOverride ?? getActivePeriod(state);

  if (!activePeriod || !state.onboardingCompleted) {
    return createZeroSafeToSpendResult();
  }

  const rawDiff = diffDays(today, activePeriod.endDate);
  const daysRemaining = rawDiff >= 0 ? rawDiff + 1 : 1;

  const rawInstances = state.fixedExpenseInstances?.[activePeriod.periodKey] ?? EMPTY_ARRAY;
  const hasInstances = rawInstances.length > 0;
  const instanceIdSet = hasInstances ? new Set(rawInstances.map((i) => i.instanceId)) : null;

  const totals = { cashBig: 0n, upiBig: 0n, savingsBig: 0n };
  let savedInPeriodBig = 0n;
  let withdrawnFromSavingsBig = 0n;
  let expensesTodayBig = 0n;
  let sameDayRefundsTodayBig = 0n;

  const entryTypesById = new Map();
  const sameDayRefundCandidates = [];
  const fixedPaymentsByInstance = hasInstances ? new Map() : null;
  const fixedPaymentToInstance = hasInstances ? new Map() : null;
  const fixedRefundCandidates = hasInstances ? [] : null;

  for (const entry of state.ledger) {
    if (maxEffectiveDate !== null && entry.effectiveDate > maxEffectiveDate) {
      continue;
    }
    if (excludeRolloverSweep && entry.type === 'transfer' && entry.transferKind === 'rollover_sweep') {
      continue;
    }

    const amt = BigInt(
      assertSafePaiseInt(entry.amountPaise, {
        allowZero: false,
        allowNegative: false,
        label: `entry(${entry.id}).amountPaise`,
      })
    );

    accumulateBucketDeltas(entry, amt, totals);
    entryTypesById.set(entry.id, entry.type);

    if (entry.periodKey === activePeriod.periodKey && entry.type === 'transfer') {
      if (entry.transferKind === 'save') {
        savedInPeriodBig += amt;
      } else if (entry.transferKind === 'withdraw_savings') {
        withdrawnFromSavingsBig += amt;
      }
    }

    if (entry.effectiveDate === today) {
      if (entry.type === 'expense') {
        expensesTodayBig += amt;
      } else if (
        entry.type === 'refund' &&
        entry.relatedEntryId !== null &&
        entry.relatedEffectiveDate === today
      ) {
        sameDayRefundCandidates.push(entry);
      }
    }

    if (instanceIdSet !== null) {
      if (entry.type === 'fixed_expense' && instanceIdSet.has(entry.instanceId)) {
        let list = fixedPaymentsByInstance.get(entry.instanceId);
        if (!list) {
          list = [];
          fixedPaymentsByInstance.set(entry.instanceId, list);
        }
        list.push(entry);
        fixedPaymentToInstance.set(entry.id, entry.instanceId);
      } else if (entry.type === 'refund' && entry.relatedEntryId !== null) {
        fixedRefundCandidates.push(entry);
      }
    }
  }

  for (const refundEntry of sameDayRefundCandidates) {
    if (entryTypesById.get(refundEntry.relatedEntryId) === 'expense') {
      sameDayRefundsTodayBig += BigInt(refundEntry.amountPaise);
    }
  }

  let unpaidFixedBig = 0n;
  if (hasInstances) {
    const fixedRefundsByInstance = new Map();
    for (const refundEntry of fixedRefundCandidates) {
      const instanceId = fixedPaymentToInstance.get(refundEntry.relatedEntryId);
      if (!instanceId) continue;
      let list = fixedRefundsByInstance.get(instanceId);
      if (!list) {
        list = [];
        fixedRefundsByInstance.set(instanceId, list);
      }
      list.push(refundEntry);
    }

    for (const rawInst of rawInstances) {
      const payments = fixedPaymentsByInstance.get(rawInst.instanceId);
      const refunds = fixedRefundsByInstance.get(rawInst.instanceId);
      const slice =
        !payments && !refunds
          ? EMPTY_ARRAY
          : [...(payments ?? EMPTY_ARRAY), ...(refunds ?? EMPTY_ARRAY)];
      const inst = maskHistoricalFixed
        ? {
            ...rawInst,
            isCarriedOver: false,
            manualSettlement:
              rawInst.manualSettlement && rawInst.manualSettlement.effectiveDate > today
                ? null
                : rawInst.manualSettlement,
          }
        : rawInst;
      const derived = deriveFixedInstanceState(inst, slice);
      unpaidFixedBig += BigInt(derived.remainingUnpaidPaise);
    }
  }

  const unpaidFixedPaise = toSafePaiseNumber(unpaidFixedBig, 'Unpaid fixed commitments');

  return evaluateSafeToSpendPool({
    cashBig: totals.cashBig,
    upiBig: totals.upiBig,
    savingsBig: totals.savingsBig,
    unpaidFixedPaise,
    savedInPeriodBig,
    withdrawnFromSavingsBig,
    monthlySavingsTargetPaise: state.settings.monthlySavingsTargetPaise,
    protectedReservePaise: state.settings.protectedReservePaise,
    expensesTodayBig,
    sameDayRefundsTodayBig,
    daysRemaining,
  });
}

/**
 * Computes Safe-to-Spend Today, daily pace status, and related metrics for the active period.
 * All intermediate arithmetic uses BigInt and validates outputs with toSafePaiseNumber.
 * Outputs safeToSpendTodayPaise, overspentTodayPaise, and deficitPaise are always >= 0.
 *
 * @param {object} state
 * @param {string} today "YYYY-MM-DD"
 * @returns {{
 *   hasActivePeriod: boolean,
 *   daysRemaining: number,
 *   spendableBalancePaise: number,
 *   unpaidFixedPaise: number,
 *   unfulfilledSavingsPaise: number,
 *   protectedReservePaise: number,
 *   spentTodayPaise: number,
 *   dailyCapTodayPaise: number,
 *   safeToSpendTodayPaise: number,
 *   overspentTodayPaise: number,
 *   deficitPaise: number,
 *   paceStatus: 'green' | 'yellow' | 'red'
 * }}
 */
export function computeSafeToSpend(state, today) {
  return computePeriodDailyCapMetrics(state, today);
}
