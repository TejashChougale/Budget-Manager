import { computeBucketBalances } from './balances.js';
import { diffDays, parseCivilDate } from './dates.js';
import { assertSafePaiseInt, toSafePaiseNumber } from './money.js';
import { getActivePeriod } from './periods.js';

/**
 * Computes Safe-to-Spend Today and related daily budget metrics for the active period.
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
 *   deficitPaise: number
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
    };
  }

  const rawDiff = diffDays(today, activePeriod.endDate);
  const daysRemaining = rawDiff >= 0 ? rawDiff + 1 : 1;

  const balances = computeBucketBalances(state.ledger);
  const spendableBig = BigInt(balances.spendableBalance);

  // Phase 1 has no active fixed-expense UI; keep zero-sum hook for Phase 2 compatibility
  const unpaidFixedBig = 0n;

  // Savings transfers within the active period
  let savedInPeriodBig = 0n;
  let withdrawnFromSavingsBig = 0n;
  let expensesTodayBig = 0n;
  let sameDayRefundsTodayBig = 0n;

  for (const entry of state.ledger) {
    const amt = BigInt(assertSafePaiseInt(entry.amountPaise, { allowZero: false, allowNegative: false }));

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
        const linked = state.ledger.find((e) => e.id === entry.relatedEntryId);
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

  let dailyCapBig = 0n;
  let safeToSpendBig = 0n;
  let overspentTodayBig = 0n;
  let deficitBig = 0n;

  if (poolTodayBaseBig <= 0n) {
    dailyCapBig = 0n;
    safeToSpendBig = 0n;
    deficitBig = poolTodayBaseBig < 0n ? -poolTodayBaseBig : 0n;
    overspentTodayBig = spentTodayBig;
  } else {
    dailyCapBig = poolTodayBaseBig / BigInt(daysRemaining);
    deficitBig = 0n;
    if (spentTodayBig <= dailyCapBig) {
      safeToSpendBig = dailyCapBig - spentTodayBig;
      overspentTodayBig = 0n;
    } else {
      safeToSpendBig = 0n;
      overspentTodayBig = spentTodayBig - dailyCapBig;
    }
  }

  return {
    hasActivePeriod: true,
    daysRemaining,
    spendableBalancePaise: toSafePaiseNumber(spendableBig, 'Spendable balance'),
    unpaidFixedPaise: toSafePaiseNumber(unpaidFixedBig, 'Unpaid fixed'),
    unfulfilledSavingsPaise: toSafePaiseNumber(unfulfilledSavingsBig, 'Unfulfilled savings'),
    protectedReservePaise: toSafePaiseNumber(protectedReserveBig, 'Protected reserve'),
    spentTodayPaise: toSafePaiseNumber(spentTodayBig, 'Spent today'),
    dailyCapTodayPaise: toSafePaiseNumber(dailyCapBig, 'Daily cap'),
    safeToSpendTodayPaise: toSafePaiseNumber(safeToSpendBig, 'Safe to spend today'),
    overspentTodayPaise: toSafePaiseNumber(overspentTodayBig, 'Overspent today'),
    deficitPaise: toSafePaiseNumber(deficitBig, 'Deficit'),
  };
}
