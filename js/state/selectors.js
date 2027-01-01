import { computeMonthlySummary, computeStreaks } from '../domain/analytics.js';
import { computeSmartSpendingInsights } from '../domain/insights.js';
import {
  computeBucketBalances,
  computePeriodCashflow,
  getNegativeSpendWarnings,
  sortLedgerChronologically,
} from '../domain/balances.js';
import { isValidCivilDate } from '../domain/dates.js';
import { deriveFixedInstanceState } from '../domain/fixedExpenses.js';
import {
  computeGoalProgress,
  computeLeftoverForGoalTransfer,
  computeTotalAllocatedGoalsPaise,
} from '../domain/goals.js';
import { addPaise, formatPaiseINR, parseINRToPaise, subPaise, toSafePaiseNumber } from '../domain/money.js';
import { getActivePeriod, getSortedPeriods } from '../domain/periods.js';
import {
  derivePendingRecurringOccurrences,
  deriveUpcomingRecurringOccurrences,
} from '../domain/recurring.js';
import { computeSafeToSpend } from '../domain/safeToSpend.js';
import { selectSplitSummary } from '../domain/splits.js';
import { isEntryDuplicable } from '../domain/validation.js';
import {
  BUCKET_LABELS,
  CATEGORY_LABELS,
  INCOME_SOURCE_LABELS,
  describeLedgerEntry,
} from '../ui/formatters.js';

const MAX_SELECTOR_CACHE_ENTRIES = 4;
const dashboardViewModelCache = [];
const historySearchContextCache = [];
const historyResultsCache = [];
const smartSpendingInsightsCache = [];

function hashNum(acc, n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) {
    acc.a = Math.imul(acc.a ^ 0x7f, 0x01000193) >>> 0;
    acc.b = Math.imul(acc.b ^ 0x3d, 0x85ebca6b) >>> 0;
    return;
  }
  const lo = n | 0;
  const hi = Math.floor(n / 4294967296) | 0;
  acc.a = Math.imul(acc.a ^ lo, 0x01000193) >>> 0;
  acc.b = Math.imul(acc.b ^ (lo ^ Math.imul(hi, 0x9e3779b1)), 0x85ebca6b) >>> 0;
  acc.b = Math.imul(acc.b ^ hi, 0xc2b2ae35) >>> 0;
}

function hashStr(acc, str) {
  if (typeof str !== 'string') {
    const tag =
      str === null ? 0x11 : str === undefined ? 0x22 : str === false ? 0x33 : str === true ? 0x44 : 0x55;
    acc.a = Math.imul(acc.a ^ tag, 0x01000193) >>> 0;
    acc.b = Math.imul(acc.b ^ tag, 0x85ebca6b) >>> 0;
    return;
  }
  const len = str.length;
  acc.a = Math.imul(acc.a ^ len, 0x01000193) >>> 0;
  acc.b = Math.imul(acc.b ^ (len + 0x51), 0x85ebca6b) >>> 0;
  for (let i = 0; i < len; i += 1) {
    const ch = str.charCodeAt(i);
    acc.a = Math.imul(acc.a ^ ch, 0x01000193) >>> 0;
    acc.b = Math.imul(acc.b ^ (ch + i), 0x85ebca6b) >>> 0;
  }
}

function hashValue(acc, val) {
  if (val === null || val === undefined || typeof val === 'boolean' || typeof val === 'string') {
    hashStr(acc, val);
    return;
  }
  if (typeof val === 'number') {
    hashNum(acc, val);
    return;
  }
  if (Array.isArray(val)) {
    hashNum(acc, val.length);
    for (let i = 0; i < val.length; i += 1) {
      hashValue(acc, val[i]);
    }
    return;
  }
  if (typeof val === 'object') {
    const keys = Object.keys(val);
    hashNum(acc, keys.length);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      hashStr(acc, k);
      hashValue(acc, val[k]);
    }
  }
}

function computeStateDigest(state) {
  if (!state || typeof state !== 'object') return 'invalid';
  const acc = { a: 0x811c9dc5, b: 0x9e3779b9 };
  hashNum(acc, state.schemaVersion);
  hashValue(acc, state.onboardingCompleted);
  hashStr(acc, state.onboardingDate);
  hashStr(acc, state.lastCompletedRolloverPeriodKey);
  hashStr(acc, state.dismissedRolloverSummaryKey);
  hashValue(acc, state.settings);
  hashValue(acc, state.allowancePlan);
  hashValue(acc, state.periods);
  hashValue(acc, state.fixedExpenseRules);
  hashValue(acc, state.fixedExpenseInstances);
  hashValue(acc, state.splitRecords);
  hashValue(acc, state.savingsGoals);
  hashValue(acc, state.recurringRules);
  hashValue(acc, state.recurringOccurrences);
  hashValue(acc, state.quickSpendShortcuts);

  const ledger = state.ledger;
  if (Array.isArray(ledger)) {
    hashNum(acc, ledger.length);
    for (let i = 0; i < ledger.length; i += 1) {
      const e = ledger[i];
      if (!e || typeof e !== 'object') {
        hashStr(acc, null);
        continue;
      }
      hashStr(acc, e.id);
      hashStr(acc, e.type);
      hashNum(acc, e.amountPaise);
      hashStr(acc, e.effectiveDate);
      hashStr(acc, e.periodKey);
      hashStr(acc, e.createdAt);
      hashStr(acc, e.updatedAt);
      hashStr(acc, e.bucket);
      hashStr(acc, e.fromBucket);
      hashStr(acc, e.toBucket);
      hashStr(acc, e.category);
      hashStr(acc, e.source);
      hashStr(acc, e.transferKind);
      hashStr(acc, e.reason);
      hashStr(acc, e.direction);
      hashStr(acc, e.relatedEntryId);
      hashStr(acc, e.relatedEffectiveDate);
      hashStr(acc, e.instanceId);
      hashValue(acc, e.settleOnPayment);
      hashValue(acc, e.confirmCrossBucket);
      hashStr(acc, e.splitId);
      hashStr(acc, e.goalId);
      hashStr(acc, e.recurringRuleId);
      hashStr(acc, e.recurringScheduledDate);
      hashStr(acc, e.note);
    }
  } else {
    hashNum(acc, -1);
  }
  return `${acc.a.toString(36)}:${acc.b.toString(36)}:${Array.isArray(ledger) ? ledger.length : -1}`;
}

function lruGet(cache, digest, extraKey) {
  for (let i = 0; i < cache.length; i += 1) {
    const item = cache[i];
    if (item.digest === digest && item.extraKey === extraKey) {
      if (i > 0) {
        cache.splice(i, 1);
        cache.unshift(item);
      }
      return item.value;
    }
  }
  return undefined;
}

function lruSet(cache, digest, extraKey, value) {
  for (let i = cache.length - 1; i >= 0; i -= 1) {
    if (cache[i].digest === digest && cache[i].extraKey === extraKey) {
      cache.splice(i, 1);
    }
  }
  cache.unshift({ digest, extraKey, value });
  while (cache.length > MAX_SELECTOR_CACHE_ENTRIES) {
    cache.pop();
  }
}

function selectRecentEntriesAndLinkedParents(ledger, limit = 5) {
  const top = [];
  const linkedRefundParents = new Set();
  for (let i = ledger.length - 1; i >= 0; i -= 1) {
    const entry = ledger[i];
    if (entry.type === 'refund' && entry.relatedEntryId) {
      linkedRefundParents.add(entry.relatedEntryId);
    }
    if (top.length === limit && compareChronoDesc(entry, top[limit - 1]) >= 0) {
      continue;
    }
    let insertAt = top.length;
    while (insertAt > 0 && compareChronoDesc(entry, top[insertAt - 1]) < 0) {
      insertAt -= 1;
    }
    top.splice(insertAt, 0, entry);
    if (top.length > limit) {
      top.pop();
    }
  }
  return { topEntries: top, linkedRefundParents };
}

export const HISTORY_PAGE_SIZE = 50;

export const DEFAULT_HISTORY_FILTERS = Object.freeze({
  typeFilter: 'all',
  bucketFilter: 'all',
  categoryFilter: 'all',
  fromDate: '',
  toDate: '',
  minAmountText: '',
  maxAmountText: '',
  sortBy: 'newest',
  query: '',
  visibleLimit: HISTORY_PAGE_SIZE,
  advancedOpen: false,
});

/**
 * Returns a fresh mutable filter state object initialized to default history settings.
 * @returns {object}
 */
export function createDefaultHistoryFilters() {
  return { ...DEFAULT_HISTORY_FILTERS };
}

/**
 * Determines whether any filter, query, or non-default sort is active.
 * @param {object} [filters]
 * @returns {boolean}
 */
export function hasActiveHistoryFilters(filters = {}) {
  return (
    (filters.typeFilter ?? 'all') !== 'all' ||
    (filters.bucketFilter ?? 'all') !== 'all' ||
    (filters.categoryFilter ?? 'all') !== 'all' ||
    Boolean(filters.fromDate) ||
    Boolean(filters.toDate) ||
    Boolean(String(filters.minAmountText ?? '').trim()) ||
    Boolean(String(filters.maxAmountText ?? '').trim()) ||
    (filters.sortBy ?? 'newest') !== 'newest' ||
    Boolean(String(filters.query ?? '').trim())
  );
}

/**
 * Counts active controls inside the expandable advanced filter drawer.
 * @param {object} [filters]
 * @returns {number}
 */
export function countAdvancedHistoryFilters(filters = {}) {
  let count = 0;
  if ((filters.bucketFilter ?? 'all') !== 'all') count += 1;
  if ((filters.categoryFilter ?? 'all') !== 'all') count += 1;
  if (filters.fromDate || filters.toDate) count += 1;
  if (String(filters.minAmountText ?? '').trim() || String(filters.maxAmountText ?? '').trim()) {
    count += 1;
  }
  return count;
}

function getEntryPermissionsFast(entry, state, linkedRefundParents) {
  const { duplicable, reason: duplicateLockReason } = isEntryDuplicable(entry, state);
  if (entry.type === 'adjustment' && entry.reason === 'opening_balance') {
    return {
      editable: false,
      deletable: false,
      duplicable,
      duplicateLockReason,
      lockReason: 'Opening balances are locked after onboarding.',
    };
  }
  if (entry.type === 'transfer' && entry.transferKind === 'rollover_sweep') {
    return {
      editable: false,
      deletable: false,
      duplicable,
      duplicateLockReason,
      lockReason: 'Rollover entries are system-managed.',
    };
  }
  const period = state.periods[entry.periodKey];
  if (!period || period.status !== 'active') {
    return {
      editable: false,
      deletable: false,
      duplicable,
      duplicateLockReason,
      lockReason: 'Closed period transactions cannot be modified.',
    };
  }
  if (linkedRefundParents.has(entry.id)) {
    return {
      editable: true,
      deletable: false,
      duplicable,
      duplicateLockReason,
      lockReason: 'Delete linked repayments/refunds before deleting this transaction.',
    };
  }
  return {
    editable: true,
    deletable: true,
    duplicable,
    duplicateLockReason,
    lockReason: null,
  };
}

/**
 * Determines whether a ledger entry can be edited, deleted, or duplicated.
 * @param {object} entry
 * @param {object} state
 * @returns {{ editable: boolean, deletable: boolean, duplicable: boolean, duplicateLockReason: string | null, lockReason: string | null }}
 */
export function getEntryPermissions(entry, state) {
  const linkedRefundParents = new Set();
  for (const e of state.ledger || []) {
    if (e.type === 'refund' && e.relatedEntryId) {
      linkedRefundParents.add(e.relatedEntryId);
    }
  }
  return getEntryPermissionsFast(entry, state, linkedRefundParents);
}

/**
 * Computes net category spending breakdown for the active period from ledger entries.
 * Net category totals subtract linked/category refunds and clamp bar display at >= 0.
 * @param {object[]} ledger
 * @param {string | null} periodKey
 * @returns {{ totalNetSpentPaise: number, categories: Array<{ category: string, amountPaise: number, percent: number }> }}
 */
export function selectCategoryBreakdown(ledger, periodKey) {
  if (!periodKey) return { totalNetSpentPaise: 0, categories: [] };

  const sumsByCategory = new Map();
  for (const e of ledger) {
    if (e.periodKey !== periodKey) continue;
    if (e.type === 'expense' || e.type === 'fixed_expense') {
      const prev = sumsByCategory.get(e.category) ?? 0n;
      sumsByCategory.set(e.category, prev + BigInt(e.amountPaise));
    } else if (e.type === 'refund') {
      const prev = sumsByCategory.get(e.category) ?? 0n;
      sumsByCategory.set(e.category, prev - BigInt(e.amountPaise));
    }
  }

  let totalPositiveBig = 0n;
  const rows = [];
  for (const [category, netBig] of sumsByCategory.entries()) {
    const clampedBig = netBig > 0n ? netBig : 0n;
    if (clampedBig > 0n) {
      totalPositiveBig += clampedBig;
      rows.push({
        category,
        amountBig: clampedBig,
        amountPaise: toSafePaiseNumber(clampedBig, `Category ${category}`),
      });
    }
  }

  rows.sort((a, b) => (a.amountBig > b.amountBig ? -1 : a.amountBig < b.amountBig ? 1 : 0));

  const categories = rows.map((r) => ({
    category: r.category,
    amountPaise: r.amountPaise,
    percent:
      totalPositiveBig > 0n
        ? Number((r.amountBig * 100n) / totalPositiveBig)
        : 0,
  }));

  return {
    totalNetSpentPaise: toSafePaiseNumber(totalPositiveBig, 'Total net category spend'),
    categories,
  };
}

/**
 * Selects enriched fixed-bill instances and rules for the active period.
 * @param {object} state
 */
export function selectFixedBillsViewModel(state) {
  const activePeriod = getActivePeriod(state);
  const periodKey = activePeriod?.periodKey ?? null;
  const rawInstances = periodKey ? state.fixedExpenseInstances?.[periodKey] ?? [] : [];

  const instances = rawInstances.map((inst) => ({
    instance: inst,
    derived: deriveFixedInstanceState(inst, state.ledger),
  }));

  let unpaidCount = 0;
  let unpaidTotalBig = 0n;
  for (const item of instances) {
    if (item.derived.status === 'pending' || item.derived.status === 'partial') {
      unpaidCount += 1;
      unpaidTotalBig += BigInt(item.derived.remainingUnpaidPaise);
    }
  }

  return {
    activePeriod,
    rules: state.fixedExpenseRules || [],
    instances,
    unpaidCount,
    unpaidTotalPaise: toSafePaiseNumber(unpaidTotalBig, 'Unpaid fixed total'),
  };
}

/**
 * Selects enriched Savings Goals view model alongside unallocated Savings and eligible surplus.
 * @param {object} state
 */
export function selectSavingsGoalsViewModel(state) {
  const balances = computeBucketBalances(state.ledger || []);
  const rawGoals = state.savingsGoals || [];
  const totalAllocatedPaise = computeTotalAllocatedGoalsPaise(rawGoals);
  const unallocatedSavingsPaise = toSafePaiseNumber(
    BigInt(balances.savings) > BigInt(totalAllocatedPaise)
      ? BigInt(balances.savings) - BigInt(totalAllocatedPaise)
      : 0n,
    'Unallocated savings'
  );
  const leftoverSurplus = computeLeftoverForGoalTransfer(state);

  const items = rawGoals.map((goal) => ({
    goal,
    progress: computeGoalProgress(goal),
  }));

  return {
    items,
    totalSavingsPaise: balances.savings,
    totalAllocatedPaise,
    unallocatedSavingsPaise,
    leftoverSurplus,
  };
}

/**
 * Selects complete dashboard metrics purely from state and civil today.
 * @param {object} state
 * @param {string} today
 * @param {{ summaryPeriodKey?: string | null }} [options]
 */
export function selectDashboardViewModel(state, today, { summaryPeriodKey = null } = {}) {
  const digest = computeStateDigest(state);
  const cacheKey = `${today ?? ''}\u0000${summaryPeriodKey ?? ''}`;
  const cached = lruGet(dashboardViewModelCache, digest, cacheKey);
  if (cached !== undefined) {
    return structuredClone(cached);
  }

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
  const grossSpentBig =
    BigInt(cashflow.variableExpensePaise) + BigInt(cashflow.fixedExpensePaise);
  const netSpentBig =
    grossSpentBig > BigInt(cashflow.refundPaise)
      ? grossSpentBig - BigInt(cashflow.refundPaise)
      : 0n;

  const totalSpentThisMonthPaise = toSafePaiseNumber(netSpentBig, 'Total spent this month');
  const totalIncomeThisMonthPaise = addPaise(cashflow.allowancePaise, cashflow.extraIncomePaise);

  const allowanceBaselinePaise =
    expectedAllowancePaise > 0 ? expectedAllowancePaise : cashflow.allowancePaise;
  const remainingAllowancePaise = subPaise(allowanceBaselinePaise, totalSpentThisMonthPaise);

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

  const { topEntries, linkedRefundParents } = selectRecentEntriesAndLinkedParents(state.ledger || [], 5);
  const recentTransactions = topEntries.map((entry) => ({
    entry,
    permissions: getEntryPermissionsFast(entry, state, linkedRefundParents),
  }));

  const sortedPeriods = getSortedPeriods(state);
  const availablePeriods = [...sortedPeriods].reverse();
  const resolvedSummaryPeriodKey =
    summaryPeriodKey && state.periods?.[summaryPeriodKey] ? summaryPeriodKey : periodKey;

  const categoryBreakdown = selectCategoryBreakdown(state.ledger, periodKey);
  const fixedBills = selectFixedBillsViewModel(state);
  const splitSummary = selectSplitSummary(state);
  const streaks = computeStreaks(state, today);
  const monthlySummary = computeMonthlySummary(state, resolvedSummaryPeriodKey);
  const savingsGoals = selectSavingsGoalsViewModel(state);
  const recurring = {
    pending: selectPendingRecurringOccurrences(state, today),
    upcoming: selectUpcomingRecurringOccurrences(state, today, { horizonDays: 30 }),
  };

  const rolloverKey = state.lastCompletedRolloverPeriodKey;
  const previousPeriodSummary =
    rolloverKey && state.dismissedRolloverSummaryKey !== rolloverKey
      ? state.periods[rolloverKey]?.summary ?? null
      : null;

  const closedPeriods = sortedPeriods
    .filter((p) => p.status === 'closed' && p.summary)
    .reverse();

  const result = {
    activePeriod,
    availablePeriods,
    summaryPeriodKey: resolvedSummaryPeriodKey,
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
    quickSpendShortcuts: state.quickSpendShortcuts || [],
    categoryBreakdown,
    fixedBills,
    splitSummary,
    streaks,
    monthlySummary,
    savingsGoals,
    recurring,
    previousPeriodSummary,
    closedPeriods,
    recentTransactions,
  };
  lruSet(dashboardViewModelCache, digest, cacheKey, result);
  return structuredClone(result);
}

const INCOMPLETE_TRAILING_DOT_INR_REGEX = /^(?:\d+|\d{1,2}(?:,\d{2})*,\d{3})\.$/;

function classifyInvalidAmountReason(trimmed) {
  if (trimmed.startsWith('-')) return 'negative';
  if (/[^\d.,]/.test(trimmed)) return 'unsupported_chars';
  if (trimmed.includes('.') && /\.\d{3,}$/.test(trimmed)) return 'too_many_decimals';
  return 'malformed';
}

function buildAmountValidationIssue(fieldKey, fieldLabel, bound) {
  if (bound.status === 'incomplete') {
    const tentativeHint = `using ${fieldKey === 'minAmount' ? 'minimum' : 'maximum'} ${formatPaiseINR(bound.paise, { showPaise: false })} until decimals are finished`;
    return {
      code: fieldKey === 'minAmount' ? 'incomplete_min_amount' : 'incomplete_max_amount',
      severity: 'warning',
      fields: [fieldKey],
      message: `${fieldLabel} is incomplete (e.g. 120 or 120.50); ${tentativeHint}.`,
    };
  }

  let message;
  switch (bound.reason) {
    case 'negative':
      message = `${fieldLabel} cannot be negative. Enter 0 or a positive INR amount (e.g. 120 or 1,200.50).`;
      break;
    case 'unsupported_chars':
      message = `${fieldLabel} contains unsupported characters. Enter digits in INR only (e.g. 120 or 1,200.50).`;
      break;
    case 'too_many_decimals':
      message = `${fieldLabel} supports at most 2 decimal places (e.g. 120.50).`;
      break;
    default:
      message = `Enter a valid ${fieldLabel} in INR format (e.g. 120 or 1,200.50).`;
      break;
  }

  return {
    code: fieldKey === 'minAmount' ? 'invalid_min_amount' : 'invalid_max_amount',
    severity: 'error',
    fields: [fieldKey],
    message,
  };
}

function parseAmountFilterBound(rawText) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) {
    return { status: 'empty', valid: true, incomplete: false, paise: null, reason: null };
  }
  try {
    return {
      status: 'valid',
      valid: true,
      incomplete: false,
      paise: parseINRToPaise(trimmed, { allowZero: true }),
      reason: null,
    };
  } catch {
    if (INCOMPLETE_TRAILING_DOT_INR_REGEX.test(trimmed)) {
      try {
        const basePaise = parseINRToPaise(trimmed.slice(0, -1), { allowZero: true });
        return {
          status: 'incomplete',
          valid: false,
          incomplete: true,
          paise: basePaise,
          reason: 'trailing_dot',
        };
      } catch {
        return {
          status: 'invalid',
          valid: false,
          incomplete: false,
          paise: null,
          reason: 'malformed',
        };
      }
    }
    return {
      status: 'invalid',
      valid: false,
      incomplete: false,
      paise: null,
      reason: classifyInvalidAmountReason(trimmed),
    };
  }
}

function compareChronoDesc(a, b) {
  if (a.effectiveDate !== b.effectiveDate) {
    return a.effectiveDate > b.effectiveDate ? -1 : 1;
  }
  if (a.createdAt !== b.createdAt) {
    return a.createdAt > b.createdAt ? -1 : 1;
  }
  if (a.id !== b.id) {
    return a.id > b.id ? -1 : 1;
  }
  return 0;
}

function normalizeSearchText(value) {
  return String(value ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function isSearchBoundaryChar(code) {
  return (
    code <= 32 ||
    (code >= 33 && code <= 47) ||
    (code >= 58 && code <= 64) ||
    (code >= 91 && code <= 96) ||
    (code >= 123 && code <= 126)
  );
}

function hasWordStartMatch(hay, token) {
  let fromIdx = 0;
  while (fromIdx <= hay.length - token.length) {
    const idx = hay.indexOf(token, fromIdx);
    if (idx === -1) return false;
    if (idx === 0 || isSearchBoundaryChar(hay.charCodeAt(idx - 1))) {
      return true;
    }
    fromIdx = idx + 1;
  }
  return false;
}

function matchesHistoryQuery(hay, normalizedQuery, queryTokens) {
  if (queryTokens.length === 0) return true;
  if (queryTokens.length === 1) {
    return hay.includes(queryTokens[0]);
  }
  if (hay.includes(normalizedQuery)) {
    return true;
  }
  return queryTokens.every((token) => hasWordStartMatch(hay, token));
}

function buildPostedRecurringEntryIds(state) {
  const postedRecurringEntryIds = new Set();
  for (const occ of state?.recurringOccurrences || []) {
    if (
      occ?.status === 'posted' &&
      typeof occ.ledgerEntryId === 'string' &&
      occ.ledgerEntryId.trim().length > 0
    ) {
      postedRecurringEntryIds.add(occ.ledgerEntryId);
    }
  }
  return postedRecurringEntryIds;
}

function isRecurringLedgerEntry(entry, postedRecurringEntryIds) {
  return Boolean(entry?.recurringRuleId) || postedRecurringEntryIds.has(entry?.id);
}

/**
 * Builds single-pass lookup tables and pre-lowercased search strings for History filtering,
 * avoiding repeated state cloning, Intl formatting, and split/bill scans while typing.
 * @param {object} state
 */
function buildHistorySearchContext(state) {
  const ledger = state?.ledger || [];
  const linkedRefundParents = new Set();
  for (const e of ledger) {
    if (e.type === 'refund' && e.relatedEntryId) {
      linkedRefundParents.add(e.relatedEntryId);
    }
  }

  const fixedTitleByInstanceId = new Map();
  if (state?.fixedExpenseInstances) {
    for (const instances of Object.values(state.fixedExpenseInstances)) {
      if (!Array.isArray(instances)) continue;
      for (const inst of instances) {
        if (inst?.instanceId && inst.titleSnapshot) {
          fixedTitleByInstanceId.set(inst.instanceId, inst.titleSnapshot);
        }
      }
    }
  }

  const splitById = new Map();
  const friendsBySourceEntryId = new Map();
  for (const split of state?.splitRecords || []) {
    splitById.set(split.id, split);
    if (!friendsBySourceEntryId.has(split.sourceEntryId)) {
      friendsBySourceEntryId.set(split.sourceEntryId, []);
    }
    friendsBySourceEntryId.get(split.sourceEntryId).push(split.friendName);
  }

  const postedRecurringEntryIds = buildPostedRecurringEntryIds(state);

  const hayByEntryId = new Map();
  for (const entry of ledger) {
    const desc = describeLedgerEntry(entry, { includeAmount: false });
    const fixedTitle =
      entry.type === 'fixed_expense' && entry.instanceId
        ? fixedTitleByInstanceId.get(entry.instanceId) || ''
        : '';
    const isRecurring = isRecurringLedgerEntry(entry, postedRecurringEntryIds);
    const splitFriends = [];
    const isSplitRepayment = entry.type === 'refund' && Boolean(entry.splitId);
    if (isSplitRepayment) {
      const sp = splitById.get(entry.splitId);
      if (sp?.friendName) splitFriends.push(sp.friendName);
    }
    const attachedFriends = friendsBySourceEntryId.get(entry.id);
    if (attachedFriends) splitFriends.push(...attachedFriends);
    const isSplitEntry = isSplitRepayment || Boolean(attachedFriends?.length);

    const rawFields = [
      entry.note,
      desc.title,
      desc.typeLabel,
      desc.walletLabel,
      CATEGORY_LABELS[entry.category],
      INCOME_SOURCE_LABELS[entry.source],
      BUCKET_LABELS[entry.bucket],
      BUCKET_LABELS[entry.fromBucket],
      BUCKET_LABELS[entry.toBucket],
      fixedTitle,
      isRecurring ? 'Recurring' : '',
      isSplitEntry ? 'Split' : '',
      ...splitFriends,
    ];
    const searchFields = new Set();
    for (const rawField of rawFields) {
      const normalized = normalizeSearchText(rawField);
      if (normalized) {
        searchFields.add(normalized);
      }
    }
    hayByEntryId.set(entry.id, Array.from(searchFields).join('\n'));
  }

  return {
    linkedRefundParents,
    fixedTitleByInstanceId,
    splitById,
    friendsBySourceEntryId,
    postedRecurringEntryIds,
    hayByEntryId,
  };
}

function getCachedHistorySearchContext(state, digest = computeStateDigest(state)) {
  const cached = lruGet(historySearchContextCache, digest, '');
  if (cached !== undefined) {
    return cached;
  }
  const built = buildHistorySearchContext(state);
  lruSet(historySearchContextCache, digest, '', built);
  return built;
}

function cloneHistorySearchContext(ctx) {
  return {
    linkedRefundParents: new Set(ctx.linkedRefundParents),
    fixedTitleByInstanceId: new Map(ctx.fixedTitleByInstanceId),
    splitById: new Map(Array.from(ctx.splitById, ([k, v]) => [k, { ...v }])),
    friendsBySourceEntryId: new Map(
      Array.from(ctx.friendsBySourceEntryId, ([k, arr]) => [k, [...arr]])
    ),
    postedRecurringEntryIds: new Set(ctx.postedRecurringEntryIds),
    hayByEntryId: new Map(ctx.hayByEntryId),
  };
}

/**
 * Builds single-pass lookup tables and pre-lowercased search strings for History filtering,
 * avoiding repeated state cloning, Intl formatting, and split/bill scans while typing.
 * @param {object} state
 */
export function prepareHistorySearchContext(state) {
  return cloneHistorySearchContext(getCachedHistorySearchContext(state));
}

/**
 * Evaluates read-only search, multi-criteria filters, sorting, and incremental pagination
 * over the ledger while keeping balances, refunds, and accounting calculations untouched.
 *
 * @param {object} state
 * @param {object} [filters]
 * @param {ReturnType<typeof prepareHistorySearchContext>} [preparedContext]
 */
export function selectHistoryResults(state, filters = {}, preparedContext = null) {
  const digest = computeStateDigest(state);
  const ledger = state?.ledger || [];
  const typeFilter = filters.typeFilter ?? 'all';
  const bucketFilter = filters.bucketFilter ?? 'all';
  const categoryFilter = filters.categoryFilter ?? 'all';
  const fromDateRaw = String(filters.fromDate ?? '').trim();
  const toDateRaw = String(filters.toDate ?? '').trim();
  const minAmountRaw = String(filters.minAmountText ?? '').trim();
  const maxAmountRaw = String(filters.maxAmountText ?? '').trim();
  const sortBy = filters.sortBy ?? 'newest';
  const normalizedQuery = normalizeSearchText(filters.query);
  const queryTokens = normalizedQuery ? normalizedQuery.split(' ') : [];
  const visibleLimit =
    Number.isInteger(filters.visibleLimit) && filters.visibleLimit > 0
      ? filters.visibleLimit
      : HISTORY_PAGE_SIZE;

  const canUseCache = !preparedContext;
  const filterKey = canUseCache
    ? JSON.stringify([
        typeFilter,
        bucketFilter,
        categoryFilter,
        fromDateRaw,
        toDateRaw,
        minAmountRaw,
        maxAmountRaw,
        sortBy,
        normalizedQuery,
        visibleLimit,
      ])
    : '';
  if (canUseCache) {
    const cached = lruGet(historyResultsCache, digest, filterKey);
    if (cached !== undefined) {
      return structuredClone(cached);
    }
  }

  const minBound = parseAmountFilterBound(filters.minAmountText);
  const maxBound = parseAmountFilterBound(filters.maxAmountText);

  const fromValid = !fromDateRaw || isValidCivilDate(fromDateRaw);
  const toValid = !toDateRaw || isValidCivilDate(toDateRaw);

  const validationIssues = [];
  if (!fromValid) {
    validationIssues.push({
      code: 'invalid_from_date',
      severity: 'error',
      fields: ['fromDate'],
      message: 'From Date must be a valid calendar date (YYYY-MM-DD).',
    });
  }
  if (!toValid) {
    validationIssues.push({
      code: 'invalid_to_date',
      severity: 'error',
      fields: ['toDate'],
      message: 'To Date must be a valid calendar date (YYYY-MM-DD).',
    });
  }
  if (fromValid && toValid && fromDateRaw && toDateRaw && fromDateRaw > toDateRaw) {
    validationIssues.push({
      code: 'inverted_date_range',
      severity: 'error',
      fields: ['fromDate', 'toDate'],
      message: 'From date cannot be later than To date.',
    });
  }

  if (minBound.status === 'invalid' || minBound.status === 'incomplete') {
    validationIssues.push(buildAmountValidationIssue('minAmount', 'Min Amount', minBound));
  }
  if (maxBound.status === 'invalid' || maxBound.status === 'incomplete') {
    validationIssues.push(buildAmountValidationIssue('maxAmount', 'Max Amount', maxBound));
  }
  if (
    minBound.paise !== null &&
    maxBound.paise !== null &&
    BigInt(minBound.paise) > BigInt(maxBound.paise)
  ) {
    validationIssues.push({
      code: 'inverted_amount_range',
      severity: 'error',
      fields: ['minAmount', 'maxAmount'],
      message: 'Minimum amount cannot exceed maximum amount (Min Amount vs Max Amount).',
    });
  }

  const validationMessages = validationIssues.map((issue) => issue.message);
  const invalidFields = Array.from(new Set(validationIssues.flatMap((issue) => issue.fields)));
  const validationMessage = validationMessages.length > 0 ? validationMessages.join(' ') : null;
  const hasBlockingValidationError = validationIssues.some((issue) => issue.severity === 'error');

  const ctx = preparedContext ?? getCachedHistorySearchContext(state, digest);
  const {
    linkedRefundParents,
    fixedTitleByInstanceId,
    splitById,
    friendsBySourceEntryId,
    postedRecurringEntryIds,
    hayByEntryId,
  } = ctx;
  const effectivePostedRecurringIds =
    postedRecurringEntryIds ?? buildPostedRecurringEntryIds(state);

  const minBig = minBound.status !== 'invalid' && minBound.paise !== null ? BigInt(minBound.paise) : null;
  const maxBig = maxBound.status !== 'invalid' && maxBound.paise !== null ? BigInt(maxBound.paise) : null;

  const matching = [];
  if (!hasBlockingValidationError) {
    for (const entry of ledger) {
      if (typeFilter === 'income') {
        if (entry.type !== 'allowance' && entry.type !== 'income') continue;
      } else if (typeFilter === 'expense') {
        if (entry.type !== 'expense' && entry.type !== 'fixed_expense') continue;
      } else if (typeFilter === 'transfer') {
        if (entry.type !== 'transfer') continue;
      } else if (typeFilter === 'refund') {
        if (entry.type !== 'refund') continue;
      } else if (typeFilter === 'adjustment') {
        if (entry.type !== 'adjustment') continue;
      }

      if (bucketFilter !== 'all') {
        if (entry.type === 'transfer') {
          if (entry.fromBucket !== bucketFilter && entry.toBucket !== bucketFilter) continue;
        } else if (entry.bucket !== bucketFilter) {
          continue;
        }
      }

      if (categoryFilter !== 'all') {
        if (entry.category !== categoryFilter) continue;
      }

      if (fromValid && fromDateRaw && entry.effectiveDate < fromDateRaw) continue;
      if (toValid && toDateRaw && entry.effectiveDate > toDateRaw) continue;

      const amtBig = BigInt(entry.amountPaise);
      if (minBig !== null && amtBig < minBig) continue;
      if (maxBig !== null && amtBig > maxBig) continue;

      if (queryTokens.length > 0) {
        const hay = hayByEntryId.get(entry.id) || '';
        if (!matchesHistoryQuery(hay, normalizedQuery, queryTokens)) continue;
      }

      matching.push(entry);
    }
  }

  matching.sort((a, b) => {
    if (sortBy === 'oldest') {
      return compareChronoDesc(b, a);
    }
    if (sortBy === 'highest_amount') {
      const diff = BigInt(b.amountPaise) - BigInt(a.amountPaise);
      if (diff !== 0n) return diff > 0n ? 1 : -1;
      return compareChronoDesc(a, b);
    }
    if (sortBy === 'lowest_amount') {
      const diff = BigInt(a.amountPaise) - BigInt(b.amountPaise);
      if (diff !== 0n) return diff > 0n ? 1 : -1;
      return compareChronoDesc(a, b);
    }
    return compareChronoDesc(a, b);
  });

  const totalMatchingCount = matching.length;
  const visibleEntries = matching.slice(0, visibleLimit);
  const isAmountSort = sortBy === 'highest_amount' || sortBy === 'lowest_amount';

  const enrichEntry = (entry) => {
    const fixedTitle =
      entry.type === 'fixed_expense' && entry.instanceId
        ? fixedTitleByInstanceId.get(entry.instanceId) || null
        : null;
    const recurringLabel = isRecurringLedgerEntry(entry, effectivePostedRecurringIds)
      ? 'Recurring'
      : null;
    let friendLabel = null;
    if (entry.type === 'refund' && entry.splitId) {
      const friendName = String(splitById.get(entry.splitId)?.friendName ?? '').trim();
      friendLabel = friendName ? `Split: ${friendName}` : 'Split';
    } else if (friendsBySourceEntryId.has(entry.id)) {
      const uniqueFriends = [];
      const seenFriends = new Set();
      for (const rawName of friendsBySourceEntryId.get(entry.id)) {
        const trimmed = String(rawName ?? '').trim();
        if (!trimmed) continue;
        const key = trimmed.toLowerCase();
        if (!seenFriends.has(key)) {
          seenFriends.add(key);
          uniqueFriends.push(trimmed);
        }
      }
      friendLabel = uniqueFriends.length > 0 ? `Split: ${uniqueFriends.join(', ')}` : 'Split';
    }
    const metaParts = [];
    if (recurringLabel) metaParts.push(recurringLabel);
    if (fixedTitle) metaParts.push(fixedTitle);
    if (friendLabel) metaParts.push(friendLabel);
    const metaLabel = metaParts.length > 0 ? metaParts.join(' · ') : null;
    return {
      entry,
      info: describeLedgerEntry(entry, { showPaise: true }),
      permissions: getEntryPermissionsFast(entry, state, linkedRefundParents),
      metaLabel,
      metaParts,
    };
  };

  let groups;
  if (isAmountSort) {
    groups =
      visibleEntries.length > 0
        ? [{ date: null, items: visibleEntries.map(enrichEntry) }]
        : [];
  } else {
    const groupsMap = new Map();
    for (const entry of visibleEntries) {
      if (!groupsMap.has(entry.effectiveDate)) {
        groupsMap.set(entry.effectiveDate, []);
      }
      groupsMap.get(entry.effectiveDate).push(enrichEntry(entry));
    }
    groups = Array.from(groupsMap.entries()).map(([date, items]) => ({ date, items }));
  }

  const result = {
    layout: isAmountSort ? 'flat' : 'grouped',
    groups,
    totalLedgerCount: ledger.length,
    totalMatchingCount,
    visibleCount: visibleEntries.length,
    hasMore: visibleEntries.length < totalMatchingCount,
    remainingCount: totalMatchingCount - visibleEntries.length,
    validationMessage,
    validationMessages,
    validationIssues,
    invalidFields,
    hasBlockingValidationError,
  };
  if (canUseCache) {
    lruSet(historyResultsCache, digest, filterKey, result);
    return structuredClone(result);
  }
  return result;
}

/**
 * Backward-compatible selector returning grouped filtered transaction history arrays.
 * @param {object} state
 * @param {object} [filters]
 */
export function selectHistoryGroups(state, filters = {}) {
  return selectHistoryResults(state, filters).groups;
}

/**
 * Selects pending (due/overdue) recurring occurrences for active rules as of `today`.
 * Exposes the oldest due occurrence first per overdue rule without mutating ledger or state.
 * @param {object} state
 * @param {string} today
 */
export function selectPendingRecurringOccurrences(state, today) {
  return derivePendingRecurringOccurrences(state, today);
}

/**
 * Selects future upcoming recurring occurrences in `(today, today + horizonDays]`
 * for active rules without mutating ledger or state.
 * @param {object} state
 * @param {string} today
 * @param {{ horizonDays?: number, maxPerRule?: number }} [options]
 */
export function selectUpcomingRecurringOccurrences(state, today, options = {}) {
  return deriveUpcomingRecurringOccurrences(state, today, options);
}

/**
 * Selects persisted recurring occurrence history records (posted and skipped),
 * surviving edits, pauses, or deletion of the source rule.
 * @param {object} state
 * @param {{ ruleId?: string }} [options]
 */
export function selectRecurringOccurrencesHistory(state, { ruleId } = {}) {
  const list = Array.isArray(state?.recurringOccurrences) ? state.recurringOccurrences : [];
  const filtered = ruleId ? list.filter((occ) => occ.ruleId === ruleId) : list;
  return structuredClone(filtered).sort(
    (a, b) =>
      b.scheduledDate.localeCompare(a.scheduledDate) ||
      b.processedAt.localeCompare(a.processedAt) ||
      a.id.localeCompare(b.id)
  );
}

/**
 * Joins persisted recurring occurrence history with existing rules and ledger entries
 * purely from verifiable historical facts:
 * - Posted occurrences use the linked ledger entry's actual type and amount when present.
 * - Skipped occurrences and posted occurrences missing their linked ledger entry return
 *   null for amountPaise and kind rather than falling back to mutable current rule values.
 * @param {object} state
 * @param {{ ruleId?: string }} [options]
 */
export function selectRecurringHistoryViewModel(state, { ruleId } = {}) {
  const occurrences = selectRecurringOccurrencesHistory(state, { ruleId });
  const rulesById = new Map((state?.recurringRules || []).map((r) => [r.id, r]));
  const entriesById = new Map((state?.ledger || []).map((e) => [e.id, e]));

  return occurrences.map((occ) => {
    const rule = rulesById.get(occ.ruleId) ?? null;
    const entry =
      occ.status === 'posted' && occ.ledgerEntryId
        ? entriesById.get(occ.ledgerEntryId) ?? null
        : null;
    const title = rule ? rule.title : null;
    const kind = entry ? entry.type : null;
    const amountPaise = entry ? entry.amountPaise : null;

    return {
      occurrence: occ,
      ruleExists: Boolean(rule),
      ruleStatus: rule?.status ?? null,
      title,
      kind,
      amountPaise,
      entryExists: Boolean(entry),
    };
  });
}

/**
 * Selects Smart Spending Insights for the requested or active period using human category labels
 * and user summary decimal formatting preference.
 *
 * @param {object} state
 * @param {string | null} [today]
 * @param {{ periodKey?: string | null }} [options]
 */
export function selectSmartSpendingInsights(
  state,
  today = null,
  { periodKey = null } = {}
) {
  const isOptionsObj = typeof today === 'object' && today !== null && !Array.isArray(today);
  const resolvedToday = isOptionsObj ? today.today ?? null : today;
  const resolvedPeriodKey = isOptionsObj ? today.periodKey ?? null : periodKey;

  const digest = computeStateDigest(state);
  const cacheKey = `${resolvedToday ?? ''}\u0000${resolvedPeriodKey ?? ''}`;
  const cached = lruGet(smartSpendingInsightsCache, digest, cacheKey);
  if (cached !== undefined) {
    return structuredClone(cached);
  }

  const result = computeSmartSpendingInsights(state, resolvedPeriodKey, {
    today: resolvedToday,
    categoryLabels: CATEGORY_LABELS,
    showPaise: Boolean(state?.settings?.showPaiseInSummary),
  });
  lruSet(smartSpendingInsightsCache, digest, cacheKey, result);
  return structuredClone(result);
}
