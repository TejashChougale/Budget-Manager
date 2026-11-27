import {
  ADJUSTMENT_DIRECTIONS,
  ADJUSTMENT_REASONS,
  BUCKETS,
  EXPENSE_CATEGORIES,
  INCOME_SOURCES,
  LEDGER_ENTRY_TYPES,
  MAX_ISO_DATE_LENGTH,
  MAX_NOTE_LENGTH,
  MAX_TITLE_LENGTH,
  PERIOD_STATUSES,
  ROLLOVER_MODES,
  SCHEMA_VERSION,
  SPEND_BUCKETS,
  TRANSFER_ALLOWLIST,
  TRANSFER_KINDS,
} from './constants.js';
import {
  assertSavingsNonNegativeChronological,
  computeBucketBalances,
  computePeriodCashflow,
} from './balances.js';
import { addDays, isValidCivilDate } from './dates.js';
import { assertSafePaiseInt, toSafePaiseNumber } from './money.js';
import { assertCycleStartDay, getSortedPeriods } from './periods.js';

function isPlainObject(val) {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function assertNonEmptyString(val, label, maxLen = 120) {
  if (typeof val !== 'string' || val.trim().length === 0 || val.length > maxLen) {
    throw new TypeError(`${label} must be a non-empty string (max ${maxLen} chars)`);
  }
}

function assertOptionalString(val, label, maxLen = MAX_NOTE_LENGTH) {
  if (typeof val !== 'string' || val.length > maxLen) {
    throw new TypeError(`${label} must be a string (max ${maxLen} chars)`);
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
 * Validates the structural shape and field invariants of a single LedgerEntry.
 * @param {object} entry
 * @param {{ today?: string }} [options]
 */
export function validateLedgerEntryShape(entry, { today } = {}) {
  if (!isPlainObject(entry)) {
    throw new TypeError('Ledger entry must be an object');
  }
  assertNonEmptyString(entry.id, 'entry.id', 100);
  assertEnum(entry.type, LEDGER_ENTRY_TYPES, 'entry.type');
  assertSafePaiseInt(entry.amountPaise, { allowZero: false, allowNegative: false, label: 'entry.amountPaise' });

  if (!isValidCivilDate(entry.effectiveDate)) {
    throw new TypeError(`Invalid entry.effectiveDate: "${entry.effectiveDate}"`);
  }
  if (today && entry.effectiveDate > today) {
    throw new RangeError(`entry.effectiveDate (${entry.effectiveDate}) cannot be in the future (today: ${today})`);
  }
  if (!isValidCivilDate(entry.periodKey)) {
    throw new TypeError(`Invalid entry.periodKey: "${entry.periodKey}"`);
  }

  assertOptionalString(entry.note ?? '', 'entry.note', MAX_NOTE_LENGTH);
  assertIsoTimestamp(entry.createdAt, 'entry.createdAt');
  assertIsoTimestamp(entry.updatedAt, 'entry.updatedAt');

  switch (entry.type) {
    case 'allowance':
      assertEnum(entry.bucket, SPEND_BUCKETS, 'allowance.bucket');
      break;

    case 'income':
      assertEnum(entry.bucket, SPEND_BUCKETS, 'income.bucket');
      assertEnum(entry.source, INCOME_SOURCES, 'income.source');
      break;

    case 'expense':
      assertEnum(entry.bucket, SPEND_BUCKETS, 'expense.bucket');
      assertEnum(entry.category, EXPENSE_CATEGORIES, 'expense.category');
      break;

    case 'fixed_expense':
      assertEnum(entry.bucket, SPEND_BUCKETS, 'fixed_expense.bucket');
      assertEnum(entry.category, EXPENSE_CATEGORIES, 'fixed_expense.category');
      assertNonEmptyString(entry.instanceId, 'fixed_expense.instanceId', 100);
      if (typeof entry.settleOnPayment !== 'boolean') {
        throw new TypeError('fixed_expense.settleOnPayment must be boolean');
      }
      break;

    case 'transfer': {
      assertEnum(entry.fromBucket, BUCKETS, 'transfer.fromBucket');
      assertEnum(entry.toBucket, BUCKETS, 'transfer.toBucket');
      if (entry.fromBucket === entry.toBucket) {
        throw new RangeError('transfer.fromBucket and transfer.toBucket must differ');
      }
      assertEnum(entry.transferKind, TRANSFER_KINDS, 'transfer.transferKind');
      const pair = `${entry.fromBucket}->${entry.toBucket}`;
      if (!TRANSFER_ALLOWLIST[entry.transferKind].includes(pair)) {
        throw new TypeError(`Invalid transfer combination "${pair}" for transferKind "${entry.transferKind}"`);
      }
      break;
    }

    case 'refund':
      assertEnum(entry.bucket, SPEND_BUCKETS, 'refund.bucket');
      assertEnum(entry.category, EXPENSE_CATEGORIES, 'refund.category');
      if (entry.relatedEntryId !== null && typeof entry.relatedEntryId !== 'string') {
        throw new TypeError('refund.relatedEntryId must be string or null');
      }
      if (entry.relatedEntryId === null) {
        if (entry.relatedEffectiveDate !== null) {
          throw new TypeError('Unlinked refund must have relatedEffectiveDate === null');
        }
        if (entry.confirmCrossBucket !== false) {
          throw new TypeError('Unlinked refund must have confirmCrossBucket === false');
        }
      }
      if (typeof entry.confirmCrossBucket !== 'boolean') {
        throw new TypeError('refund.confirmCrossBucket must be boolean');
      }
      break;

    case 'adjustment':
      assertEnum(entry.reason, ADJUSTMENT_REASONS, 'adjustment.reason');
      assertEnum(entry.direction, ADJUSTMENT_DIRECTIONS, 'adjustment.direction');
      if (entry.reason === 'opening_balance') {
        assertEnum(entry.bucket, BUCKETS, 'opening_balance.bucket');
        if (entry.direction !== 'credit') {
          throw new TypeError('opening_balance adjustment must have direction === "credit"');
        }
      } else {
        // Strict savings isolation: reconciliation and correction never target savings
        assertEnum(entry.bucket, SPEND_BUCKETS, `${entry.reason}.bucket`);
      }
      break;

    default:
      throw new TypeError(`Unsupported entry type: "${entry.type}"`);
  }
}

/**
 * Validates all structural, period-ownership, savings-isolation, opening-balance,
 * rollover, and safe-integer invariants across an entire AppState document.
 * @param {object} state
 * @param {{ today?: string }} [options]
 */
export function validateStateInvariants(state, { today } = {}) {
  if (!isPlainObject(state)) {
    throw new TypeError('AppState must be an object');
  }
  if (state.schemaVersion !== SCHEMA_VERSION) {
    throw new RangeError(`Unsupported schemaVersion: ${state.schemaVersion}`);
  }
  assertNonEmptyString(state.appVersion, 'appVersion', 32);
  assertIsoTimestamp(state.lastModifiedAt, 'lastModifiedAt');
  if (state.lastBackupAt !== null) {
    assertIsoTimestamp(state.lastBackupAt, 'lastBackupAt');
  }
  if (typeof state.onboardingCompleted !== 'boolean') {
    throw new TypeError('onboardingCompleted must be boolean');
  }

  // Settings validation
  if (!isPlainObject(state.settings)) {
    throw new TypeError('settings must be an object');
  }
  const s = state.settings;
  assertCycleStartDay(s.cycleStartDay);
  if (s.pendingCycleStartDay !== null) {
    assertCycleStartDay(s.pendingCycleStartDay);
  }
  assertEnum(s.rolloverMode, ROLLOVER_MODES, 'settings.rolloverMode');
  if (s.rolloverMode === 'cap_carryover') {
    assertSafePaiseInt(s.carryoverCapPaise, { allowZero: true, allowNegative: false, label: 'settings.carryoverCapPaise' });
  } else if (s.carryoverCapPaise !== null) {
    throw new TypeError('settings.carryoverCapPaise must be null unless rolloverMode is cap_carryover');
  }
  assertSafePaiseInt(s.monthlySavingsTargetPaise, { allowZero: true, allowNegative: false, label: 'settings.monthlySavingsTargetPaise' });
  if (typeof s.includeOpeningSpendableInBudget !== 'boolean') {
    throw new TypeError('settings.includeOpeningSpendableInBudget must be boolean');
  }
  assertSafePaiseInt(s.protectedReservePaise, { allowZero: true, allowNegative: false, label: 'settings.protectedReservePaise' });
  assertEnum(s.defaultSpendBucket, SPEND_BUCKETS, 'settings.defaultSpendBucket');
  if (typeof s.showPaiseInSummary !== 'boolean') {
    throw new TypeError('settings.showPaiseInSummary must be boolean');
  }

  // AllowancePlan validation
  if (!isPlainObject(state.allowancePlan)) {
    throw new TypeError('allowancePlan must be an object');
  }
  assertSafePaiseInt(state.allowancePlan.expectedMonthlyPaise, { allowZero: true, allowNegative: false, label: 'allowancePlan.expectedMonthlyPaise' });
  assertCycleStartDay(state.allowancePlan.expectedDay);
  assertEnum(state.allowancePlan.defaultBucket, SPEND_BUCKETS, 'allowancePlan.defaultBucket');

  // FixedExpenseRules & Instances basic structural checks
  if (!Array.isArray(state.fixedExpenseRules)) {
    throw new TypeError('fixedExpenseRules must be an array');
  }
  const ruleIds = new Set();
  for (const rule of state.fixedExpenseRules) {
    if (!isPlainObject(rule)) throw new TypeError('FixedExpenseRule must be an object');
    assertNonEmptyString(rule.id, 'rule.id', 100);
    if (ruleIds.has(rule.id)) throw new Error(`Duplicate fixedExpenseRule id: ${rule.id}`);
    ruleIds.add(rule.id);
    assertNonEmptyString(rule.title, 'rule.title', MAX_TITLE_LENGTH);
    assertSafePaiseInt(rule.defaultAmountPaise, { allowZero: false, allowNegative: false, label: 'rule.defaultAmountPaise' });
    assertEnum(rule.category, EXPENSE_CATEGORIES, 'rule.category');
    assertEnum(rule.preferredBucket, SPEND_BUCKETS, 'rule.preferredBucket');
    assertCycleStartDay(rule.dueDay);
    if (typeof rule.isActive !== 'boolean') throw new TypeError('rule.isActive must be boolean');
    assertIsoTimestamp(rule.createdAt, 'rule.createdAt');
  }

  if (!isPlainObject(state.fixedExpenseInstances)) {
    throw new TypeError('fixedExpenseInstances must be an object');
  }

  // Periods validation
  if (!isPlainObject(state.periods)) {
    throw new TypeError('periods must be an object');
  }
  const sortedPeriods = getSortedPeriods(state);
  let activeCount = 0;

  for (let i = 0; i < sortedPeriods.length; i += 1) {
    const p = sortedPeriods[i];
    if (!isPlainObject(p)) throw new TypeError('PeriodRecord must be an object');
    if (!isValidCivilDate(p.periodKey) || !isValidCivilDate(p.startDate) || !isValidCivilDate(p.endDate)) {
      throw new TypeError(`Invalid period dates on "${p.periodKey}"`);
    }
    if (p.periodKey !== p.startDate) {
      throw new Error(`Period key "${p.periodKey}" must equal startDate "${p.startDate}"`);
    }
    if (p.startDate > p.endDate) {
      throw new RangeError(`Period "${p.periodKey}" startDate exceeds endDate`);
    }
    assertCycleStartDay(p.cycleStartDaySnapshot);
    assertEnum(p.status, PERIOD_STATUSES, `periods[${p.periodKey}].status`);
    if (typeof p.rolloverApplied !== 'boolean') {
      throw new TypeError(`periods[${p.periodKey}].rolloverApplied must be boolean`);
    }
    assertSafePaiseInt(p.rolloverSweptPaise, { allowZero: true, allowNegative: false, label: `periods[${p.periodKey}].rolloverSweptPaise` });
    if (p.status === 'closed') {
      assertIsoTimestamp(p.closedAt, `periods[${p.periodKey}].closedAt`);
    } else {
      activeCount += 1;
      if (p.closedAt !== null) {
        throw new TypeError(`Active period "${p.periodKey}" must have closedAt === null`);
      }
    }

    if (i > 0) {
      const prev = sortedPeriods[i - 1];
      const expectedNextStart = addDays(prev.endDate, 1);
      if (p.startDate !== expectedNextStart) {
        throw new Error(
          `Period gap or overlap between "${prev.periodKey}" (${prev.endDate}) and "${p.periodKey}" (${p.startDate})`
        );
      }
    }
  }

  if (state.onboardingCompleted) {
    if (sortedPeriods.length === 0 || activeCount !== 1) {
      throw new Error('Completed onboarding state must contain exactly one active period');
    }
  } else if (sortedPeriods.length !== 0) {
    throw new Error('Pre-onboarding state cannot contain periods');
  }

  // Ledger validation
  if (!Array.isArray(state.ledger)) {
    throw new TypeError('ledger must be an array');
  }
  if (!state.onboardingCompleted && state.ledger.length > 0) {
    throw new Error('Pre-onboarding state cannot contain ledger entries');
  }

  const seenEntryIds = new Set();
  const openingBucketsSeen = new Set();
  const openingDates = new Set();
  const sweepSumByPeriod = new Map();
  const sweepIdsSeen = new Set();
  const initialPeriodKey = sortedPeriods[0]?.periodKey ?? null;

  for (const entry of state.ledger) {
    validateLedgerEntryShape(entry, { today });

    if (seenEntryIds.has(entry.id)) {
      throw new Error(`Duplicate ledger entry id: "${entry.id}"`);
    }
    seenEntryIds.add(entry.id);

    const period = state.periods[entry.periodKey];
    if (!period) {
      throw new Error(`Ledger entry "${entry.id}" references missing period "${entry.periodKey}"`);
    }
    if (entry.effectiveDate < period.startDate || entry.effectiveDate > period.endDate) {
      throw new RangeError(
        `Ledger entry "${entry.id}" effectiveDate ${entry.effectiveDate} falls outside period "${period.periodKey}" [${period.startDate}, ${period.endDate}]`
      );
    }

    if (entry.type === 'adjustment' && entry.reason === 'opening_balance') {
      if (!state.onboardingCompleted) {
        throw new Error('opening_balance entries require onboardingCompleted === true');
      }
      if (openingBucketsSeen.has(entry.bucket)) {
        throw new Error(`Duplicate opening_balance entry for bucket "${entry.bucket}"`);
      }
      openingBucketsSeen.add(entry.bucket);
      if (entry.periodKey !== initialPeriodKey) {
        throw new Error(`opening_balance entry "${entry.id}" must belong to initial period "${initialPeriodKey}"`);
      }
      openingDates.add(entry.effectiveDate);
      if (openingDates.size > 1) {
        throw new Error('All opening_balance entries must share the same onboarding date');
      }
    }

    if (entry.type === 'transfer' && entry.transferKind === 'rollover_sweep') {
      if (period.status !== 'closed' || !period.rolloverApplied) {
        throw new Error(`rollover_sweep "${entry.id}" must belong to a closed, rollover-applied period`);
      }
      if (entry.effectiveDate !== period.endDate) {
        throw new RangeError(`rollover_sweep "${entry.id}" effectiveDate must equal period endDate`);
      }
      const expectedSweepId = `rollover_sweep_${period.periodKey}_${entry.fromBucket}`;
      if (entry.id !== expectedSweepId) {
        throw new Error(`rollover_sweep id "${entry.id}" must match "${expectedSweepId}"`);
      }
      if (sweepIdsSeen.has(entry.id)) {
        throw new Error(`Duplicate rollover_sweep "${entry.id}"`);
      }
      sweepIdsSeen.add(entry.id);
      const prev = sweepSumByPeriod.get(period.periodKey) ?? 0n;
      sweepSumByPeriod.set(period.periodKey, prev + BigInt(entry.amountPaise));
    }
  }

  // Verify period rolloverSweptPaise consistency
  for (const p of sortedPeriods) {
    const actualSweepBig = sweepSumByPeriod.get(p.periodKey) ?? 0n;
    const actualSweep = toSafePaiseNumber(actualSweepBig, `Period ${p.periodKey} rollover sum`);
    if (actualSweep !== p.rolloverSweptPaise) {
      throw new Error(
        `Period "${p.periodKey}" rolloverSweptPaise (${p.rolloverSweptPaise}) does not match ledger sweeps (${actualSweep})`
      );
    }
  }

  // Safe-integer balance & aggregate dry-run + strict savings non-negativity
  computeBucketBalances(state.ledger);
  assertSavingsNonNegativeChronological(state.ledger);
  for (const p of sortedPeriods) {
    computePeriodCashflow(state.ledger, p.periodKey);
  }
}

/**
 * Validates that an entry mutation (create, edit, delete) obeys Phase 1 rules
 * before committing into the cloned state.
 * @param {{ state: object, action: 'create' | 'edit' | 'delete', entry?: object, previousEntry?: object, today: string }} params
 */
export function validateEntryMutation({ state, action, entry, previousEntry, today }) {
  if (!state.onboardingCompleted) {
    throw new Error('Complete onboarding before mutating ledger entries');
  }

  if (action === 'edit' || action === 'delete') {
    if (!previousEntry) {
      throw new Error('Target entry does not exist');
    }
    if (previousEntry.type === 'adjustment' && previousEntry.reason === 'opening_balance') {
      throw new Error('Opening balance entries cannot be edited or deleted after onboarding');
    }
    if (previousEntry.type === 'transfer' && previousEntry.transferKind === 'rollover_sweep') {
      throw new Error('Rollover sweep entries cannot be edited or deleted');
    }
    const prevPeriod = state.periods[previousEntry.periodKey];
    if (!prevPeriod || prevPeriod.status !== 'active') {
      throw new Error(`Closed period "${previousEntry.periodKey}" cannot be modified`);
    }
  }

  if (action === 'create' || action === 'edit') {
    validateLedgerEntryShape(entry, { today });
    if (entry.type === 'adjustment' && entry.reason === 'opening_balance') {
      throw new Error('opening_balance entries can only be created during onboarding');
    }
    if (entry.type === 'transfer' && entry.transferKind === 'rollover_sweep') {
      throw new Error('rollover_sweep entries can only be created by period close');
    }
    const targetPeriod = state.periods[entry.periodKey];
    if (!targetPeriod) {
      throw new Error(`Target period "${entry.periodKey}" does not exist`);
    }
    if (targetPeriod.status !== 'active') {
      throw new Error(`Cannot record transactions in closed period "${targetPeriod.periodKey}"`);
    }
    if (entry.effectiveDate < targetPeriod.startDate || entry.effectiveDate > targetPeriod.endDate) {
      throw new RangeError(
        `Transaction date ${entry.effectiveDate} falls outside active period "${targetPeriod.periodKey}" [${targetPeriod.startDate}, ${targetPeriod.endDate}]`
      );
    }
  }
}
