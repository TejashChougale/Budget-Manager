import {
  EXPENSE_CATEGORIES,
  INCOME_SOURCES,
  MAX_ISO_DATE_LENGTH,
  MAX_TITLE_LENGTH,
  RECURRING_FREQUENCIES,
  RECURRING_KINDS,
  RECURRING_OCCURRENCE_STATUSES,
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

const MAX_ENTRY_ID_LENGTH = 100;
const MAX_UPCOMING_CURSOR_STEPS = 4096;

function fnv1aHex32(str, seed) {
  let hash = seed >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function buildDeterministicCompositeId(prefix, ruleId, scheduledDate) {
  assertNonEmptyString(ruleId, 'recurring.id', MAX_ENTRY_ID_LENGTH);
  if (!isValidCivilDate(scheduledDate)) {
    throw new TypeError(`Invalid recurring.scheduledDate: "${scheduledDate}"`);
  }
  const direct = `${prefix}_${ruleId}_${scheduledDate}`;
  if (direct.length <= MAX_ENTRY_ID_LENGTH) {
    return direct;
  }
  const input = `${ruleId}\0${scheduledDate}`;
  const digest = `${fnv1aHex32(input, 0x811c9dc5)}${fnv1aHex32(input, 0x9e3779b1)}`;
  return `${prefix}_${digest}_${scheduledDate}_${ruleId.slice(0, 48)}`;
}

/**
 * Computes a deterministic LedgerEntry ID (<= 100 chars) for a recurring occurrence,
 * guaranteeing stable collision checks across repeated or multi-tab confirmation attempts.
 * @param {string} ruleId
 * @param {string} scheduledDate
 * @returns {string}
 */
export function buildDeterministicRecurringLedgerEntryId(ruleId, scheduledDate) {
  return buildDeterministicCompositeId('rec_txn', ruleId, scheduledDate);
}

/**
 * Computes a deterministic RecurringOccurrence ID (<= 100 chars) for `(ruleId, scheduledDate)`.
 * @param {string} ruleId
 * @param {string} scheduledDate
 * @returns {string}
 */
export function buildDeterministicRecurringOccurrenceId(ruleId, scheduledDate) {
  return buildDeterministicCompositeId('rec_occ', ruleId, scheduledDate);
}

/**
 * Validates the structural and status invariants of a single RecurringOccurrence record.
 * @param {unknown} occurrence
 */
export function validateRecurringOccurrenceShape(occurrence) {
  if (!isPlainObject(occurrence)) {
    throw new TypeError('RecurringOccurrence must be an object');
  }
  assertNonEmptyString(occurrence.id, 'occurrence.id', MAX_ENTRY_ID_LENGTH);
  assertNonEmptyString(occurrence.ruleId, 'occurrence.ruleId', MAX_ENTRY_ID_LENGTH);
  if (!isValidCivilDate(occurrence.scheduledDate)) {
    throw new TypeError(`Invalid occurrence.scheduledDate: "${occurrence.scheduledDate}"`);
  }
  assertEnum(occurrence.status, RECURRING_OCCURRENCE_STATUSES, 'occurrence.status');
  if (occurrence.status === 'posted') {
    assertNonEmptyString(occurrence.ledgerEntryId, 'occurrence.ledgerEntryId', MAX_ENTRY_ID_LENGTH);
  } else if (occurrence.ledgerEntryId !== null) {
    throw new TypeError(`${occurrence.status} recurring occurrence must have ledgerEntryId === null`);
  }
  assertIsoTimestamp(occurrence.processedAt, 'occurrence.processedAt');
}

/**
 * Validates the entire `state.recurringOccurrences` collection, enforcing unique IDs,
 * unique `(ruleId, scheduledDate)` pairs, and unique posted `ledgerEntryId` references.
 * Historical occurrences remain valid even after the source rule is edited, paused, or deleted.
 * @param {unknown} occurrences
 */
export function validateRecurringOccurrencesCollection(occurrences) {
  if (!Array.isArray(occurrences)) {
    throw new TypeError('recurringOccurrences must be an array');
  }
  const seenIds = new Set();
  const seenRuleDates = new Set();
  const seenLedgerEntryIds = new Set();

  for (const occ of occurrences) {
    validateRecurringOccurrenceShape(occ);
    if (seenIds.has(occ.id)) {
      throw new Error(`Duplicate recurringOccurrence id: "${occ.id}"`);
    }
    seenIds.add(occ.id);

    const pairKey = `${occ.ruleId}\0${occ.scheduledDate}`;
    if (seenRuleDates.has(pairKey)) {
      throw new Error(
        `Duplicate recurring occurrence for rule "${occ.ruleId}" on ${occ.scheduledDate}`
      );
    }
    seenRuleDates.add(pairKey);

    if (occ.status === 'posted') {
      if (seenLedgerEntryIds.has(occ.ledgerEntryId)) {
        throw new Error(
          `Duplicate ledgerEntryId "${occ.ledgerEntryId}" across recurring occurrences`
        );
      }
      seenLedgerEntryIds.add(occ.ledgerEntryId);
    }
  }
}

/**
 * Pure factory creating a validated RecurringOccurrence record.
 * @param {{
 *   id?: string,
 *   ruleId: string,
 *   scheduledDate: string,
 *   status: 'posted' | 'skipped' | 'deleted',
 *   ledgerEntryId?: string | null,
 *   processedAt?: string
 * }} input
 * @returns {object}
 */
export function createRecurringOccurrenceRecord({
  id,
  ruleId,
  scheduledDate,
  status,
  ledgerEntryId = null,
  processedAt = new Date().toISOString(),
}) {
  const resolvedId =
    id === undefined ? buildDeterministicRecurringOccurrenceId(ruleId, scheduledDate) : id;
  const record = {
    id: resolvedId,
    ruleId,
    scheduledDate,
    status,
    ledgerEntryId,
    processedAt,
  };
  validateRecurringOccurrenceShape(record);
  return record;
}

/**
 * Returns `true` iff `rule` is active and its `nextDueDate` is due on or before `today`.
 * @param {object} rule
 * @param {string} today
 * @returns {boolean}
 */
export function isRecurringRuleDue(rule, today) {
  if (!isValidCivilDate(today)) {
    throw new TypeError(`Invalid civil date for today: "${today}"`);
  }
  if (!isPlainObject(rule) || rule.status !== 'active' || !isValidCivilDate(rule.nextDueDate)) {
    return false;
  }
  return rule.nextDueDate <= today;
}

/**
 * Looks up a processed occurrence record for `(ruleId, scheduledDate)`.
 * @param {Array<object> | undefined} recurringOccurrences
 * @param {string} ruleId
 * @param {string} scheduledDate
 * @returns {object | null}
 */
export function findRecurringOccurrence(recurringOccurrences, ruleId, scheduledDate) {
  if (!Array.isArray(recurringOccurrences)) {
    return null;
  }
  return (
    recurringOccurrences.find(
      (occ) => occ.ruleId === ruleId && occ.scheduledDate === scheduledDate
    ) ?? null
  );
}

/**
 * Pure guard validating whether `(ruleId, scheduledDate)` can be confirmed or skipped on `today`.
 * Enforces onboarding, active rule status, exact current `nextDueDate`, due date `<= today`,
 * and duplicate-occurrence prevention.
 * @param {{ state: object, ruleId: string, scheduledDate: string, today: string }} params
 * @returns {{ rule: object }}
 */
export function validateRecurringOccurrenceAction({ state, ruleId, scheduledDate, today }) {
  if (!isPlainObject(state)) {
    throw new TypeError('AppState must be an object');
  }
  if (!state.onboardingCompleted) {
    throw new Error('Complete onboarding first');
  }
  if (!isValidCivilDate(today)) {
    throw new TypeError(`Invalid civil date for today: "${today}"`);
  }
  assertNonEmptyString(ruleId, 'recurring.id', MAX_ENTRY_ID_LENGTH);
  if (!isValidCivilDate(scheduledDate)) {
    throw new TypeError(`Invalid recurring.scheduledDate: "${scheduledDate}"`);
  }

  const rule = (state.recurringRules || []).find((r) => r.id === ruleId);
  if (!rule) {
    throw new Error('Recurring rule not found');
  }
  if (rule.status !== 'active') {
    throw new Error(`Cannot process occurrence for "${rule.status}" recurring rule`);
  }

  const existingOccurrence = findRecurringOccurrence(
    state.recurringOccurrences,
    ruleId,
    scheduledDate
  );
  if (existingOccurrence) {
    throw new Error(
      `Recurring occurrence for rule "${ruleId}" on ${scheduledDate} has already been ${existingOccurrence.status}`
    );
  }

  if (scheduledDate !== rule.nextDueDate) {
    throw new RangeError(
      `Scheduled date (${scheduledDate}) must match rule.nextDueDate (${rule.nextDueDate})`
    );
  }
  if (!isRecurringRuleDue(rule, today)) {
    throw new RangeError(
      `Recurring occurrence scheduled for ${scheduledDate} is not due on ${today}`
    );
  }

  return { rule };
}

function buildProcessedOccurrenceKeySet(recurringOccurrences) {
  const keys = new Set();
  for (const occ of recurringOccurrences || []) {
    keys.add(`${occ.ruleId}\0${occ.scheduledDate}`);
  }
  return keys;
}

function compareDerivedOccurrences(a, b) {
  return (
    a.scheduledDate.localeCompare(b.scheduledDate) ||
    a.title.localeCompare(b.title) ||
    a.ruleId.localeCompare(b.ruleId)
  );
}

/**
 * Purely derives currently due/overdue recurring occurrences (`nextDueDate <= today`)
 * for active rules. Exposes at most one (oldest) due occurrence per active rule.
 * Does not mutate state or create ledger entries.
 * @param {object} state
 * @param {string} today
 * @returns {Array<object>}
 */
export function derivePendingRecurringOccurrences(state, today) {
  if (!isValidCivilDate(today)) {
    throw new TypeError(`Invalid civil date for today: "${today}"`);
  }
  if (!isPlainObject(state) || !state.onboardingCompleted) {
    return [];
  }

  const processedKeys = buildProcessedOccurrenceKeySet(state.recurringOccurrences);
  const pending = [];

  for (const rule of state.recurringRules || []) {
    if (!isRecurringRuleDue(rule, today)) {
      continue;
    }
    if (processedKeys.has(`${rule.id}\0${rule.nextDueDate}`)) {
      continue;
    }
    pending.push({
      occurrenceId: buildDeterministicRecurringOccurrenceId(rule.id, rule.nextDueDate),
      ruleId: rule.id,
      title: rule.title,
      kind: rule.kind,
      frequency: rule.frequency,
      scheduledDate: rule.nextDueDate,
      anchorDay: rule.anchorDay,
      amountPaise: rule.amountPaise,
      bucket: rule.bucket,
      category: rule.category,
      source: rule.source,
      isOverdue: rule.nextDueDate < today,
      overdueDays: diffDays(rule.nextDueDate, today),
    });
  }

  pending.sort(compareDerivedOccurrences);
  return pending;
}

/**
 * Purely derives future upcoming recurring occurrences in `(today, today + horizonDays]`
 * for active rules without creating occurrences or ledger entries.
 * @param {object} state
 * @param {string} today
 * @param {{ horizonDays?: number, maxPerRule?: number }} [options]
 * @returns {Array<object>}
 */
export function deriveUpcomingRecurringOccurrences(
  state,
  today,
  { horizonDays = 30, maxPerRule = 64 } = {}
) {
  if (!isValidCivilDate(today)) {
    throw new TypeError(`Invalid civil date for today: "${today}"`);
  }
  if (!Number.isSafeInteger(horizonDays) || horizonDays < 0) {
    throw new RangeError('horizonDays must be a non-negative integer');
  }
  if (!Number.isSafeInteger(maxPerRule) || maxPerRule < 1) {
    throw new RangeError('maxPerRule must be a positive integer');
  }
  if (!isPlainObject(state) || !state.onboardingCompleted || horizonDays === 0) {
    return [];
  }

  const endDate = addDays(today, horizonDays);
  const processedKeys = buildProcessedOccurrenceKeySet(state.recurringOccurrences);
  const upcoming = [];

  for (const rule of state.recurringRules || []) {
    if (!isPlainObject(rule) || rule.status !== 'active' || !isValidCivilDate(rule.nextDueDate)) {
      continue;
    }
    let cursor = rule.nextDueDate;
    let emitted = 0;

    for (
      let step = 0;
      step < MAX_UPCOMING_CURSOR_STEPS && cursor <= endDate && emitted < maxPerRule;
      step += 1
    ) {
      if (cursor > today && !processedKeys.has(`${rule.id}\0${cursor}`)) {
        upcoming.push({
          occurrenceId: buildDeterministicRecurringOccurrenceId(rule.id, cursor),
          ruleId: rule.id,
          title: rule.title,
          kind: rule.kind,
          frequency: rule.frequency,
          scheduledDate: cursor,
          anchorDay: rule.anchorDay,
          amountPaise: rule.amountPaise,
          bucket: rule.bucket,
          category: rule.category,
          source: rule.source,
          daysUntilDue: diffDays(today, cursor),
        });
        emitted += 1;
      }

      const nextCursor = calculateNextRecurringDueDate({
        frequency: rule.frequency,
        currentDueDate: cursor,
        anchorDay: rule.anchorDay,
      });
      if (nextCursor <= cursor) {
        break;
      }
      cursor = nextCursor;
    }
  }

  upcoming.sort(compareDerivedOccurrences);
  return upcoming;
}
