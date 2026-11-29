import { computeBucketBalances } from './balances.js';
import { MAX_GOAL_NAME_LENGTH } from './constants.js';
import { isValidCivilDate } from './dates.js';
import { computeUnpaidFixedTotal } from './fixedExpenses.js';
import { assertSafePaiseInt, sumPaiseBigInt, toSafePaiseNumber } from './money.js';
import { getActivePeriod } from './periods.js';

/**
 * Validates and constructs a SavingsGoal object.
 * @param {{ id: string, name: string, targetPaise: number, savedPaise?: number, createdDate: string, targetDate?: string | null }} input
 */
export function createSavingsGoalRecord({
  id,
  name,
  targetPaise,
  savedPaise = 0,
  createdDate,
  targetDate = null,
}) {
  if (typeof id !== 'string' || !id.trim()) {
    throw new TypeError('Goal id is required');
  }
  const cleanName = typeof name === 'string' ? name.trim() : '';
  if (!cleanName || cleanName.length > MAX_GOAL_NAME_LENGTH) {
    throw new TypeError(`Goal name must be 1–${MAX_GOAL_NAME_LENGTH} characters`);
  }
  assertSafePaiseInt(targetPaise, { allowZero: false, allowNegative: false, label: 'goal.targetPaise' });
  assertSafePaiseInt(savedPaise, { allowZero: true, allowNegative: false, label: 'goal.savedPaise' });
  if (!isValidCivilDate(createdDate)) {
    throw new TypeError(`Invalid goal.createdDate: "${createdDate}"`);
  }
  if (targetDate !== null && targetDate !== '' && !isValidCivilDate(targetDate)) {
    throw new TypeError(`Invalid goal.targetDate: "${targetDate}"`);
  }

  return {
    id: id.trim(),
    name: cleanName,
    targetPaise,
    savedPaise,
    createdDate,
    targetDate: targetDate ? targetDate : null,
  };
}

/**
 * Computes integer progress percentage (0..100), completion status, and remaining paise via BigInt.
 * @param {object} goal
 */
export function computeGoalProgress(goal) {
  const targetBig = BigInt(
    assertSafePaiseInt(goal.targetPaise, { allowZero: false, allowNegative: false, label: 'goal.targetPaise' })
  );
  const savedBig = BigInt(
    assertSafePaiseInt(goal.savedPaise, { allowZero: true, allowNegative: false, label: 'goal.savedPaise' })
  );
  const isCompleted = savedBig >= targetBig;
  const remainingBig = isCompleted ? 0n : targetBig - savedBig;
  const rawPct = Number((savedBig * 100n) / targetBig);
  const percent = Math.max(0, Math.min(100, rawPct));

  return {
    percent,
    isCompleted,
    remainingPaise: toSafePaiseNumber(remainingBig, 'Goal remaining paise'),
  };
}

/**
 * Computes total paise earmarked across all Savings Goals.
 * @param {object[]} goals
 * @returns {number}
 */
export function computeTotalAllocatedGoalsPaise(goals = []) {
  const totalBig = sumPaiseBigInt(goals, (g) => g.savedPaise, 'Total goal allocations');
  return toSafePaiseNumber(totalBig, 'Total goal allocations');
}

/**
 * Computes eligible leftover spendable surplus in Cash and UPI (excluding unpaid fixed bills
 * and protected reserve) available for manual transfer to a Savings Goal.
 * @param {object} state
 */
export function computeLeftoverForGoalTransfer(state) {
  if (!state?.onboardingCompleted) {
    return { totalSurplusPaise: 0, upiEligiblePaise: 0, cashEligiblePaise: 0 };
  }
  const active = getActivePeriod(state);
  const balances = computeBucketBalances(state.ledger);
  const unpaidFixedPaise = active ? computeUnpaidFixedTotal(state, active.periodKey) : 0;

  const spendableBig = BigInt(balances.spendableBalance);
  const reserveBig = BigInt(unpaidFixedPaise) + BigInt(state.settings.protectedReservePaise);
  const eligibleBig = spendableBig > reserveBig ? spendableBig - reserveBig : 0n;

  const posUpiBig = BigInt(balances.upi) > 0n ? BigInt(balances.upi) : 0n;
  const posCashBig = BigInt(balances.cash) > 0n ? BigInt(balances.cash) : 0n;
  const maxLiquidBig = posUpiBig + posCashBig;
  const cappedEligibleBig = eligibleBig < maxLiquidBig ? eligibleBig : maxLiquidBig;

  const upiEligibleBig = cappedEligibleBig < posUpiBig ? cappedEligibleBig : posUpiBig;
  const cashEligibleBig = cappedEligibleBig - upiEligibleBig;

  return {
    totalSurplusPaise: toSafePaiseNumber(cappedEligibleBig, 'Eligible leftover surplus'),
    upiEligiblePaise: toSafePaiseNumber(upiEligibleBig, 'Eligible UPI leftover'),
    cashEligiblePaise: toSafePaiseNumber(cashEligibleBig, 'Eligible Cash leftover'),
  };
}
