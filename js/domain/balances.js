import { assertSafePaiseInt, toSafePaiseNumber } from './money.js';

/**
 * Returns the signed BigInt paise delta of a single LedgerEntry on a given bucket.
 * @param {object} entry
 * @param {'cash' | 'upi' | 'savings'} bucket
 * @returns {bigint}
 */
export function getEntryBucketDeltaBigInt(entry, bucket) {
  const amt = BigInt(
    assertSafePaiseInt(entry.amountPaise, {
      allowZero: false,
      allowNegative: false,
      label: `entry(${entry.id}).amountPaise`,
    })
  );

  switch (entry.type) {
    case 'allowance':
    case 'income':
    case 'refund':
      return entry.bucket === bucket ? amt : 0n;

    case 'expense':
    case 'fixed_expense':
      return entry.bucket === bucket ? -amt : 0n;

    case 'transfer': {
      let delta = 0n;
      if (entry.fromBucket === bucket) delta -= amt;
      if (entry.toBucket === bucket) delta += amt;
      return delta;
    }

    case 'adjustment':
      if (entry.bucket !== bucket) return 0n;
      return entry.direction === 'credit' ? amt : -amt;

    default:
      throw new TypeError(`Unknown ledger entry type: "${entry.type}"`);
  }
}

/**
 * Returns a new ledger array sorted deterministically by (effectiveDate ASC, createdAt ASC, id ASC).
 * @param {object[]} ledger
 * @returns {object[]}
 */
export function sortLedgerChronologically(ledger) {
  return [...ledger].sort((a, b) => {
    if (a.effectiveDate !== b.effectiveDate) {
      return a.effectiveDate < b.effectiveDate ? -1 : 1;
    }
    if (a.createdAt !== b.createdAt) {
      return a.createdAt < b.createdAt ? -1 : 1;
    }
    if (a.id !== b.id) {
      return a.id < b.id ? -1 : 1;
    }
    return 0;
  });
}

/**
 * Computes derived Cash, UPI, Savings, Spendable, and Total Net balances from ledger.
 * All sums use BigInt internally and validate safe-integer bounds before Number conversion.
 * @param {object[]} ledger
 * @returns {{ cash: number, upi: number, savings: number, spendableBalance: number, totalNetBalance: number }}
 */
export function computeBucketBalances(ledger) {
  let cashBig = 0n;
  let upiBig = 0n;
  let savingsBig = 0n;

  for (const entry of ledger) {
    cashBig += getEntryBucketDeltaBigInt(entry, 'cash');
    upiBig += getEntryBucketDeltaBigInt(entry, 'upi');
    savingsBig += getEntryBucketDeltaBigInt(entry, 'savings');
  }

  const cash = toSafePaiseNumber(cashBig, 'Cash balance');
  const upi = toSafePaiseNumber(upiBig, 'UPI balance');
  const savings = toSafePaiseNumber(savingsBig, 'Savings balance');
  const spendableBalance = toSafePaiseNumber(cashBig + upiBig, 'Spendable balance');
  const totalNetBalance = toSafePaiseNumber(cashBig + upiBig + savingsBig, 'Total net balance');

  return {
    cash,
    upi,
    savings,
    spendableBalance,
    totalNetBalance,
  };
}

/**
 * Verifies that Savings balance remains >= 0 across every chronological prefix
 * and stays within safe integer bounds.
 * @param {object[]} ledger
 * @returns {number} Final savings balance in paise
 */
export function assertSavingsNonNegativeChronological(ledger) {
  const ordered = sortLedgerChronologically(ledger);
  let runningSavings = 0n;

  for (const entry of ordered) {
    const delta = getEntryBucketDeltaBigInt(entry, 'savings');
    if (delta !== 0n) {
      runningSavings += delta;
      toSafePaiseNumber(runningSavings, 'Running savings balance');
      if (runningSavings < 0n) {
        throw new RangeError(
          `Savings balance became negative (${runningSavings} paise) at entry "${entry.id}" on ${entry.effectiveDate}`
        );
      }
    }
  }

  return toSafePaiseNumber(runningSavings, 'Final savings balance');
}

/**
 * Computes period cashflow aggregates in BigInt with safe-integer checks.
 * Never includes opening_balance or internal/save/withdraw transfers as income/expense.
 * @param {object[]} ledger
 * @param {string} periodKey
 * @returns {{ allowancePaise: number, extraIncomePaise: number, variableExpensePaise: number, fixedExpensePaise: number, refundPaise: number }}
 */
export function computePeriodCashflow(ledger, periodKey) {
  let allowanceBig = 0n;
  let extraIncomeBig = 0n;
  let variableExpenseBig = 0n;
  let fixedExpenseBig = 0n;
  let refundBig = 0n;

  for (const entry of ledger) {
    if (entry.periodKey !== periodKey) continue;
    const amt = BigInt(
      assertSafePaiseInt(entry.amountPaise, { allowZero: false, allowNegative: false })
    );
    switch (entry.type) {
      case 'allowance':
        allowanceBig += amt;
        break;
      case 'income':
        extraIncomeBig += amt;
        break;
      case 'expense':
        variableExpenseBig += amt;
        break;
      case 'fixed_expense':
        fixedExpenseBig += amt;
        break;
      case 'refund':
        refundBig += amt;
        break;
      default:
        break;
    }
  }

  return {
    allowancePaise: toSafePaiseNumber(allowanceBig, 'Period allowance'),
    extraIncomePaise: toSafePaiseNumber(extraIncomeBig, 'Period extra income'),
    variableExpensePaise: toSafePaiseNumber(variableExpenseBig, 'Period variable expense'),
    fixedExpensePaise: toSafePaiseNumber(fixedExpenseBig, 'Period fixed expense'),
    refundPaise: toSafePaiseNumber(refundBig, 'Period refunds'),
  };
}

/**
 * Returns non-blocking warnings when Cash or UPI balances are negative.
 * @param {{ cash: number, upi: number }} balances
 * @returns {Array<{ bucket: 'cash' | 'upi', balancePaise: number, message: string }>}
 */
export function getNegativeSpendWarnings(balances) {
  const warnings = [];
  if (balances.cash < 0) {
    warnings.push({
      bucket: 'cash',
      balancePaise: balances.cash,
      message: 'Cash balance is negative. Check for a missing ATM withdrawal or opening balance.',
    });
  }
  if (balances.upi < 0) {
    warnings.push({
      bucket: 'upi',
      balancePaise: balances.upi,
      message: 'UPI balance is negative. Check for unrecorded allowance, income, or opening balance.',
    });
  }
  return warnings;
}
