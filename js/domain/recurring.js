import {
  EXPENSE_CATEGORIES,
  INCOME_SOURCES,
  MAX_ISO_DATE_LENGTH,
  MAX_TITLE_LENGTH,
  RECURRING_FREQUENCIES,
  RECURRING_KINDS,
  RECURRING_STATUSES,
  SPEND_BUCKETS,
} from './constants.js';
import {
  addDays,
  addMonths,
  daysInMonth,
  diffDays,
  formatCivilDate,
  isValidCivilDate,
  parseCivilDate,
} from './dates.js';
import { assertSafePaiseInt } from './money.js';

export const ALLOWED_RECURRING_UPDATE_FIELDS = Object.freeze([
  'title',
  'kind',
  'frequency',
  'startDate',
  'nextDueDate',
  'anchorDay',
  'amountPaise',
  'bucket',
  'category',
  'source',
  'status',
]);

export const PROTECTED_RECURRING_FIELDS = Object.freeze(['id', 'createdAt', 'updatedAt']);

const MAX_DATE_EPOCH_MS = 8640000000000000;

/**
 * Generates an ISO timestamp guaranteed to advance monotonically beyond a valid `prevIso`,
 * throwing explicitly if `prevIso` is already at or beyond the JavaScript Date maximum
 * (so it never silently moves backward), and safely falling back to `nowMs` when `prevIso`
 * is absent or unparseable.
 * @param {unknown} prevIso
 * @param {number} [nowMs]
 * @returns {string}
 */
export function nextMonotonicIso(prevIso, nowMs = Date.now()) {
  const safeNowMs =
    Number.isFinite(nowMs) && Math.abs(nowMs) <= MAX_DATE_EPOCH_MS ? Math.trunc(nowMs) : Date.now();
  const prevMs = typeof prevIso === 'string' ? Date.parse(prevIso) : Number.NaN;
  if (!Number.isFinite(prevMs)) {
    return new Date(safeNowMs).toISOString();
  }
  if (prevMs >= MAX_DATE_EPOCH_MS) {
    throw new RangeError('Cannot generate a later monotonic timestamp beyond JavaScript Date maximum');
  }
  if (prevMs < safeNowMs) {
    return new Date(safeNowMs).toISOString();
  }
  return new Date(prevMs + 1).toISOString();
}

function isPlainObject(val) {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function assertNonEmptyString(val, label, maxLen) {
  if (typeof val !== 'string' || val.trim().length === 0 || val.length > maxLen) {
    throw new TypeError(`${label} must be a non-empty string (max ${maxLen} chars)`);
  }
}

function assertIsoTimestamp(val, label) {
  assertNonEmptyString(val, label, MAX_ISO_DATE_LENGTH);
  if (Number.isNaN(Date.parse(val))) {
    throw new TypeError(`${label} must be a valid ISO timestamp`);
  }
}

function assertEnum(val, allowed, label) {
  if (!allowed.includes(val)) {
    throw new TypeError(`${label} must be one of [${allowed.join(', ')}], got "${val}"`);
  }
}

/**
 * Calculates the next civil due date ("YYYY-MM-DD") from a current due date and recurrence rule,
 * using pure civil-date arithmetic with anchor-day preservation and leap-year clamping.
 *
 * @param {{
 *   frequency: 'weekly' | 'monthly' | 'yearly',
 *   currentDueDate: string,
 *   anchorDay?: number | null
 * }} params
 * @returns {string}
 */
export function calculateNextRecurringDueDate({ frequency, currentDueDate, anchorDay = null }) {
  assertEnum(frequency, RECURRING_FREQUENCIES, 'recurring.frequency');
  const current = parseCivilDate(currentDueDate);

  if (frequency === 'weekly') {
    if (anchorDay !== null && anchorDay !== undefined) {
      throw new TypeError('Weekly recurring due date calculation must not specify an anchorDay');
    }
    return addDays(currentDueDate, 7);
  }

  let effectiveAnchor = current.day;
  if (anchorDay !== null && anchorDay !== undefined) {
    if (!Number.isInteger(anchorDay) || anchorDay < 1 || anchorDay > 31) {
      throw new RangeError(`recurring.anchorDay must be an integer in 1..31, got "${anchorDay}"`);
    }
    effectiveAnchor = anchorDay;
  }

  const deltaMonths = frequency === 'monthly' ? 1 : 12;
  const next = addMonths(current.year, current.month, deltaMonths);
  const maxDay = daysInMonth(next.year, next.month);
  const clampedDay = Math.min(effectiveAnchor, maxDay);
  return formatCivilDate(next.year, next.month, clampedDay);
}

/**
 * Advances a recurring due date forward by `steps` intervals (`steps >= 1`), preserving anchorDay.
 * @param {{ frequency: 'weekly' | 'monthly' | 'yearly', currentDueDate: string, anchorDay?: number | null }} params
 * @param {number} [steps]
 * @returns {string}
 */
export function advanceRecurringDueDate(
  { frequency, currentDueDate, anchorDay = null },
  steps = 1
) {
  if (!Number.isSafeInteger(steps) || steps < 1) {
    throw new RangeError('steps must be a positive integer');
  }
  let due = currentDueDate;
  const parsed = parseCivilDate(due);
  const resolvedAnchor =
    frequency === 'weekly' ? null : (anchorDay ?? parsed.day);
  for (let i = 0; i < steps; i += 1) {
    due = calculateNextRecurringDueDate({
      frequency,
      currentDueDate: due,
      anchorDay: resolvedAnchor,
    });
  }
  return due;
}

/**
 * Resolves the first due date when setting up a recurring rule safely, including future start dates.
 * @param {{ startDate: string, frequency: 'weekly' | 'monthly' | 'yearly' }} params
 * @returns {string}
 */
export function resolveInitialNextDueDate({ startDate, frequency }) {
  assertEnum(frequency, RECURRING_FREQUENCIES, 'recurring.frequency');
  parseCivilDate(startDate);
  return startDate;
}

/**
 * Validates all structural, date-consistency, category/source, wallet, and numeric invariants
 * for a single RecurringRule record.
 * @param {object} rule
 */
export function validateRecurringRuleShape(rule) {
  if (!isPlainObject(rule)) {
    throw new TypeError('RecurringRule must be an object');
  }

  assertNonEmptyString(rule.id, 'recurring.id', 100);
  assertNonEmptyString(rule.title, 'recurring.title', MAX_TITLE_LENGTH);
  assertEnum(rule.kind, RECURRING_KINDS, 'recurring.kind');
  assertEnum(rule.frequency, RECURRING_FREQUENCIES, 'recurring.frequency');
  assertEnum(rule.status, RECURRING_STATUSES, 'recurring.status');
  assertEnum(rule.bucket, SPEND_BUCKETS, 'recurring.bucket');

  assertSafePaiseInt(rule.amountPaise, {
    allowZero: false,
    allowNegative: false,
    label: 'recurring.amountPaise',
  });

  if (!isValidCivilDate(rule.startDate)) {
    throw new TypeError(`Invalid recurring.startDate: "${rule.startDate}"`);
  }
  if (!isValidCivilDate(rule.nextDueDate)) {
    throw new TypeError(`Invalid recurring.nextDueDate: "${rule.nextDueDate}"`);
  }
  if (rule.nextDueDate < rule.startDate) {
    throw new RangeError(
      `recurring.nextDueDate (${rule.nextDueDate}) cannot precede recurring.startDate (${rule.startDate})`
    );
  }

  const startParsed = parseCivilDate(rule.startDate);
  const nextParsed = parseCivilDate(rule.nextDueDate);

  if (rule.frequency === 'weekly') {
    if (rule.anchorDay !== null && rule.anchorDay !== undefined) {
      throw new TypeError('Weekly recurring rule must have anchorDay === null');
    }
    if (diffDays(rule.startDate, rule.nextDueDate) % 7 !== 0) {
      throw new RangeError(
        `Weekly recurring nextDueDate (${rule.nextDueDate}) must align with 7-day interval from startDate (${rule.startDate})`
      );
    }
  } else {
    if (!Number.isInteger(rule.anchorDay) || rule.anchorDay < 1 || rule.anchorDay > 31) {
      throw new RangeError(`recurring.anchorDay must be an integer in 1..31, got "${rule.anchorDay}"`);
    }
    if (rule.anchorDay !== startParsed.day) {
      throw new RangeError(
        `recurring.anchorDay (${rule.anchorDay}) must match startDate day (${startParsed.day})`
      );
    }

    if (rule.frequency === 'yearly' && nextParsed.month !== startParsed.month) {
      throw new RangeError(
        `Yearly recurring nextDueDate month (${nextParsed.month}) must match startDate month (${startParsed.month})`
      );
    }

    const expectedDay = Math.min(rule.anchorDay, daysInMonth(nextParsed.year, nextParsed.month));
    if (nextParsed.day !== expectedDay) {
      throw new RangeError(
        `recurring.nextDueDate day (${nextParsed.day}) is inconsistent with anchorDay ${rule.anchorDay} for ${nextParsed.year}-${String(nextParsed.month).padStart(2, '0')}`
      );
    }
  }

  if (rule.kind === 'expense') {
    assertEnum(rule.category, EXPENSE_CATEGORIES, 'recurring.category');
    if (rule.source !== null && rule.source !== undefined) {
      throw new TypeError('Expense recurring rule cannot specify an income source');
    }
  } else {
    assertEnum(rule.source, INCOME_SOURCES, 'recurring.source');
    if (rule.category !== null && rule.category !== undefined) {
      throw new TypeError(`${rule.kind} recurring rule cannot specify an expense category`);
    }
  }

  assertIsoTimestamp(rule.createdAt, 'recurring.createdAt');
  assertIsoTimestamp(rule.updatedAt, 'recurring.updatedAt');
}

/**
 * Validates the entire `state.recurringRules` collection, enforcing array typing and unique IDs.
 * @param {unknown} rules
 */
export function validateRecurringRulesCollection(rules) {
  if (!Array.isArray(rules)) {
    throw new TypeError('recurringRules must be an array');
  }
  const seenIds = new Set();
  for (const rule of rules) {
    validateRecurringRuleShape(rule);
    if (seenIds.has(rule.id)) {
      throw new Error(`Duplicate recurringRule id: "${rule.id}"`);
    }
    seenIds.add(rule.id);
  }
}

/**
 * Pure factory creating a validated RecurringRule record without side effects or ledger writes.
 * @param {object} input
 * @param {string} [nowIso]
 * @returns {object}
 */
export function createRecurringRuleRecord(input, nowIso = new Date().toISOString()) {
  if (!isPlainObject(input)) {
    throw new TypeError('Recurring rule input must be an object');
  }
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  const frequency = input.frequency;
  const startDate = input.startDate;
  assertEnum(frequency, RECURRING_FREQUENCIES, 'recurring.frequency');
  const parsedStart = parseCivilDate(startDate);
  const anchorDay =
    input.anchorDay !== undefined
      ? input.anchorDay
      : frequency === 'weekly'
        ? null
        : parsedStart.day;
  const nextDueDate =
    input.nextDueDate !== undefined
      ? input.nextDueDate
      : resolveInitialNextDueDate({ startDate, frequency });

  const rule = {
    id: input.id,
    title,
    kind: input.kind,
    frequency,
    startDate,
    nextDueDate,
    anchorDay,
    amountPaise: input.amountPaise,
    bucket: input.bucket,
    category: input.category !== undefined ? input.category : null,
    source: input.source !== undefined ? input.source : null,
    status: input.status ?? 'active',
    createdAt: input.createdAt ?? nowIso,
    updatedAt: input.updatedAt ?? nowIso,
  };

  validateRecurringRuleShape(rule);
  return rule;
}
