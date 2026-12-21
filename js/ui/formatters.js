import { addDays, formatCivilDate, parseCivilDate } from '../domain/dates.js';
import { formatPaiseINR } from '../domain/money.js';

export const CATEGORY_LABELS = Object.freeze({
  food_mess: 'Food & Mess',
  chai_snacks: 'Chai & Snacks',
  travel: 'Travel & Pass',
  academics: 'Printouts & Books',
  groceries: 'Groceries',
  utilities_recharge: 'Mobile & Wi-Fi',
  entertainment: 'Hangouts',
  subscriptions: 'Subscriptions',
  shopping: 'Shopping',
  health: 'Health & Meds',
  rent_hostel: 'Hostel & Rent',
  other: 'Misc',
});

export const INCOME_SOURCE_LABELS = Object.freeze({
  gift: 'Gift',
  freelance: 'Freelance / Gig',
  cashback: 'Cashback / Reward',
  other: 'Other Income',
});

export const BUCKET_LABELS = Object.freeze({
  cash: 'Cash',
  upi: 'UPI',
  savings: 'Savings',
});

export const RECURRING_KIND_LABELS = Object.freeze({
  expense: 'Expense',
  income: 'Income',
  allowance: 'Allowance',
});

export const RECURRING_FREQUENCY_LABELS = Object.freeze({
  weekly: 'Weekly',
  monthly: 'Monthly',
  yearly: 'Yearly',
});

const SHORT_MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

/**
 * Formats a civil "YYYY-MM-DD" date for display (e.g., "27 Nov 2026").
 * @param {string} dateStr
 * @returns {string}
 */
export function formatCivilDateHuman(dateStr) {
  const { year, month, day } = parseCivilDate(dateStr);
  return `${day} ${SHORT_MONTHS[month - 1]} ${year}`;
}

/**
 * Formats a date group header ("Today · 27 Nov 2026", "Yesterday · ...", etc.).
 * @param {string} dateStr
 * @param {string} today
 * @returns {string}
 */
export function formatDateGroupLabel(dateStr, today) {
  const human = formatCivilDateHuman(dateStr);
  if (dateStr === today) return `Today · ${human}`;
  if (dateStr === addDays(today, -1)) return `Yesterday · ${human}`;
  return human;
}

/**
 * Formats paise input string safely for pre-populating an edit field (e.g., "120.50" or "120").
 * @param {number} paise
 * @returns {string}
 */
export function paiseToEditableString(paise) {
  const p = BigInt(paise);
  const whole = p / 100n;
  const rem = p % 100n;
  if (rem === 0n) return whole.toString();
  return `${whole.toString()}.${rem.toString().padStart(2, '0')}`;
}

/**
 * Formats an ISO timestamp into the local calendar date using human civil format (e.g., "5 Dec 2026").
 * @param {string} isoTimestamp
 * @returns {string}
 */
export function formatIsoDateLocalHuman(isoTimestamp) {
  const ms = typeof isoTimestamp === 'string' ? Date.parse(isoTimestamp) : Number.NaN;
  if (!Number.isFinite(ms)) return 'Unknown date';
  const d = new Date(ms);
  return formatCivilDateHuman(formatCivilDate(d.getFullYear(), d.getMonth() + 1, d.getDate()));
}

/**
 * Resolves a human-readable category or income source label for a recurring rule or occurrence.
 * @param {{ kind?: string | null, category?: string | null, source?: string | null }} item
 * @returns {string | null}
 */
export function formatRecurringDetailLabel({ kind, category, source }) {
  if (kind === 'expense' && category) {
    return CATEGORY_LABELS[category] || category;
  }
  if ((kind === 'income' || kind === 'allowance') && source) {
    return INCOME_SOURCE_LABELS[source] || source;
  }
  return null;
}

/**
 * Returns display title, subtitle, signed amount string, and tone for a LedgerEntry.
 * @param {object} entry
 * @param {{ showPaise?: boolean, includeAmount?: boolean }} [options]
 */
export function describeLedgerEntry(entry, { showPaise = true, includeAmount = true } = {}) {
  const formattedAmt = includeAmount ? formatPaiseINR(entry.amountPaise, { showPaise }) : '';

  switch (entry.type) {
    case 'allowance':
      return {
        title: 'Monthly Allowance',
        typeLabel: 'Allowance',
        walletLabel: BUCKET_LABELS[entry.bucket],
        signedAmount: `+${formattedAmt}`,
        tone: 'positive',
        icon: 'income',
      };
    case 'income':
      return {
        title: INCOME_SOURCE_LABELS[entry.source] || 'Extra Income',
        typeLabel: 'Extra Income',
        walletLabel: BUCKET_LABELS[entry.bucket],
        signedAmount: `+${formattedAmt}`,
        tone: 'positive',
        icon: 'income',
      };
    case 'expense':
      return {
        title: CATEGORY_LABELS[entry.category] || 'Expense',
        typeLabel: 'Expense',
        walletLabel: BUCKET_LABELS[entry.bucket],
        signedAmount: `-${formattedAmt}`,
        tone: 'negative',
        icon: 'expense',
      };
    case 'fixed_expense':
      return {
        title: CATEGORY_LABELS[entry.category] || 'Fixed Bill',
        typeLabel: 'Fixed Bill',
        walletLabel: BUCKET_LABELS[entry.bucket],
        signedAmount: `-${formattedAmt}`,
        tone: 'negative',
        icon: 'bills',
      };
    case 'transfer': {
      const from = BUCKET_LABELS[entry.fromBucket];
      const to = BUCKET_LABELS[entry.toBucket];
      const kindLabel =
        entry.transferKind === 'save'
          ? 'Saved'
          : entry.transferKind === 'withdraw_savings'
            ? 'Withdrawn from Savings'
            : entry.transferKind === 'rollover_sweep'
              ? 'Period Rollover Sweep'
              : 'Wallet Transfer';
      const isSavingsTransfer =
        entry.transferKind === 'save' ||
        entry.transferKind === 'withdraw_savings' ||
        entry.transferKind === 'rollover_sweep';
      return {
        title: `${from} → ${to}`,
        typeLabel: kindLabel,
        walletLabel: `${from} to ${to}`,
        signedAmount: formattedAmt,
        tone: isSavingsTransfer ? 'savings' : 'transfer',
        icon: isSavingsTransfer ? 'savings' : 'transfer',
      };
    }
    case 'refund':
      return {
        title: entry.splitId
          ? `Repayment · ${CATEGORY_LABELS[entry.category] || 'Split'}`
          : `Refund · ${CATEGORY_LABELS[entry.category] || 'Expense'}`,
        typeLabel: entry.splitId ? 'Settle Up' : 'Refund',
        walletLabel: BUCKET_LABELS[entry.bucket],
        signedAmount: `+${formattedAmt}`,
        tone: 'positive',
        icon: 'income',
      };
    case 'adjustment': {
      const isOpening = entry.reason === 'opening_balance';
      const sign = entry.direction === 'credit' ? '+' : '-';
      return {
        title: isOpening ? `Opening ${BUCKET_LABELS[entry.bucket]} Balance` : 'Balance Adjustment',
        typeLabel: isOpening ? 'Opening Balance' : 'Adjustment',
        walletLabel: BUCKET_LABELS[entry.bucket],
        signedAmount: `${sign}${formattedAmt}`,
        tone: isOpening ? 'neutral' : entry.direction === 'credit' ? 'positive' : 'negative',
        icon: entry.bucket,
      };
    }
    default:
      return {
        title: 'Transaction',
        typeLabel: 'Entry',
        walletLabel: '',
        signedAmount: formattedAmt,
        tone: 'neutral',
        icon: 'transfer',
      };
  }
}
