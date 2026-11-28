import { computeBucketBalances } from './balances.js';
import { diffDays, parseCivilDate } from './dates.js';
import { computeUnpaidFixedTotal } from './fixedExpenses.js';
import { assertSafePaiseInt, toSafePaiseNumber } from './money.js';
import { getActivePeriod } from './periods.js';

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
  parseCivilDate(today);
  const activePeriod = getActivePeriod(state);

  if (!activePeriod || !state.onboardingCompleted) {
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

  const rawDiff = diffDays(today, activePeriod.endDate);
  const daysRemaining = rawDiff >= 0 ? rawDiff + 1 : 1;

  const balances = computeBucketBalances(state.ledger);
  const spendableBig = BigInt(balances.spendableBalance);

  const unpaidFixedPaise = computeUnpaidFixedTotal(state, activePeriod.periodKey);
  const unpaidFixedBig = BigInt(unpaidFixedPaise);

  let savedInPeriodBig = 0n;
  let withdrawnFromSavingsBig = 0n;
  let expensesTodayBig = 0n;
  let sameDayRefundsTodayBig = 0n;

  const entriesById = new Map(state.ledger.map((e) => [e.id, e]));

  for (const entry of state.ledger) {
    const amt = BigInt(
      assertSafePaiseInt(entry.amountPaise, { allowZero: false, allowNegative: false })
    );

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
        const linked = entriesById.get(entry.relatedEntryId);
        if (linked && linked.type === 'expense') {
          sameDayRefundsTodayBig += amt;
        }
      }
    }
  }

  const netSavedBig =
    savedInPeriodBig > withdrawnFromSavingsBig
      ? savedInPeriodBig - withdrawnFromSavingsBig
      : 0n;

  const savingsTargetBig = BigInt(state.settings.monthlySavingsTargetPaise);
  const unfulfilledSavingsBig =
    savingsTargetBig > netSavedBig ? savingsTargetBig - netSavedBig : 0n;

  const protectedReserveBig = BigInt(state.settings.protectedReservePaise);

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
    spendableBalancePaise: toSafePaiseNumber(spendableBig, 'Spendable balance'),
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
