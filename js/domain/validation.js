import {
  ADJUSTMENT_DIRECTIONS,
  ADJUSTMENT_REASONS,
  BUCKETS,
  EXPENSE_CATEGORIES,
  INCOME_SOURCES,
  LEDGER_ENTRY_TYPES,
  MAX_FRIEND_NAME_LENGTH,
  MAX_GOAL_NAME_LENGTH,
  MAX_ISO_DATE_LENGTH,
  MAX_NOTE_LENGTH,
  MAX_QUICK_SPEND_SHORTCUTS,
  MAX_SHORTCUT_NAME_LENGTH,
  MAX_TITLE_LENGTH,
  PERIOD_STATUSES,
  RECURRING_KINDS,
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
import { deriveFixedInstanceState } from './fixedExpenses.js';
import { assertSafePaiseInt, sumPaiseBigInt, toSafePaiseNumber } from './money.js';
import { assertCycleStartDay, getActivePeriod, getSortedPeriods } from './periods.js';
import {
  validateRecurringOccurrencesCollection,
  validateRecurringRulesCollection,
} from './recurring.js';
import { deriveSplitRecordState } from './splits.js';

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

  if (entry.type !== 'transfer' && entry.goalId !== undefined && entry.goalId !== null) {
    throw new TypeError(`Ledger entry of type "${entry.type}" cannot reference a goalId`);
  }

  const hasRecurringRuleField = entry.recurringRuleId !== undefined;
  const hasRecurringDateField = entry.recurringScheduledDate !== undefined;
  if (hasRecurringRuleField || hasRecurringDateField) {
    if (!RECURRING_KINDS.includes(entry.type)) {
      throw new TypeError(`Ledger entry of type "${entry.type}" cannot carry recurring metadata`);
    }
    if (
      entry.recurringRuleId === null ||
      entry.recurringScheduledDate === null ||
      !hasRecurringRuleField ||
      !hasRecurringDateField
    ) {
      throw new TypeError('Recurring ledger entry must specify both recurringRuleId and recurringScheduledDate');
    }
    assertNonEmptyString(entry.recurringRuleId, 'entry.recurringRuleId', 100);
    if (!isValidCivilDate(entry.recurringScheduledDate)) {
      throw new TypeError(`Invalid entry.recurringScheduledDate: "${entry.recurringScheduledDate}"`);
    }
  }

  switch (entry.type) {
    case 'allowance':
      assertEnum(entry.bucket, SPEND_BUCKETS, 'allowance.bucket');
      if (entry.source !== undefined && entry.source !== null) {
        throw new TypeError('Allowance entry cannot specify an income source');
      }
      if (entry.category !== undefined && entry.category !== null) {
        throw new TypeError('Allowance entry cannot specify an expense category');
      }
      break;

    case 'income':
      assertEnum(entry.bucket, SPEND_BUCKETS, 'income.bucket');
      assertEnum(entry.source, INCOME_SOURCES, 'income.source');
      if (entry.category !== undefined && entry.category !== null) {
        throw new TypeError('Income entry cannot specify an expense category');
      }
      break;

    case 'expense':
      assertEnum(entry.bucket, SPEND_BUCKETS, 'expense.bucket');
      assertEnum(entry.category, EXPENSE_CATEGORIES, 'expense.category');
      if (entry.source !== undefined && entry.source !== null) {
        throw new TypeError('Expense entry cannot specify an income source');
      }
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
      if (entry.goalId !== undefined && entry.goalId !== null) {
        if (entry.transferKind !== 'save' && entry.transferKind !== 'withdraw_savings') {
          throw new TypeError(`Transfer of kind "${entry.transferKind}" cannot reference a goalId`);
        }
        assertNonEmptyString(entry.goalId, 'transfer.goalId', 80);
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
        if (entry.splitId !== undefined && entry.splitId !== null) {
          throw new TypeError('Unlinked refund cannot reference a splitId');
        }
      }
      if (typeof entry.confirmCrossBucket !== 'boolean') {
        throw new TypeError('refund.confirmCrossBucket must be boolean');
      }
      if (entry.splitId !== undefined && entry.splitId !== null) {
        assertNonEmptyString(entry.splitId, 'refund.splitId', 100);
      }
      break;

    case 'adjustment':
      assertEnum(entry.reason, ADJUSTMENT_REASONS, 'adjustment.reason');
      assertEnum(entry.direction, ADJUSTMENT_DIRECTIONS, 'adjustment.direction');
      if (entry.category !== undefined && entry.category !== null) {
        throw new TypeError('Adjustment entry cannot specify an expense category');
      }
      if (entry.source !== undefined && entry.source !== null) {
        throw new TypeError('Adjustment entry cannot specify an income source');
      }
      if (entry.reason === 'opening_balance') {
        assertEnum(entry.bucket, BUCKETS, 'opening_balance.bucket');
        if (entry.direction !== 'credit') {
          throw new TypeError('opening_balance adjustment must have direction === "credit"');
        }
      } else {
        assertEnum(entry.bucket, SPEND_BUCKETS, `${entry.reason}.bucket`);
      }
      break;

    default:
      throw new TypeError(`Unsupported entry type: "${entry.type}"`);
  }
}

/**
 * Validates all structural, period-ownership, savings-isolation, opening-balance,
 * fixed-expense, split-bill, refund, rollover, and safe-integer invariants across AppState.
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
  if (state.onboardingCompleted && (state.onboardingDate === null || state.onboardingDate === undefined)) {
    throw new Error('Onboarded state must set onboardingDate');
  }
  if (state.onboardingDate !== null && state.onboardingDate !== undefined) {
    if (!isValidCivilDate(state.onboardingDate)) {
      throw new TypeError(`Invalid onboardingDate: "${state.onboardingDate}"`);
    }
    if (!state.onboardingCompleted) {
      throw new Error('Pre-onboarding state cannot set onboardingDate');
    }
    if (today && state.onboardingDate > today) {
      throw new RangeError(`onboardingDate (${state.onboardingDate}) cannot be in the future`);
    }
  }

  // Quick-spend shortcuts validation
  if (!Array.isArray(state.quickSpendShortcuts)) {
    throw new TypeError('quickSpendShortcuts must be an array');
  }
  if (state.quickSpendShortcuts.length > MAX_QUICK_SPEND_SHORTCUTS) {
    throw new RangeError(`quickSpendShortcuts cannot exceed ${MAX_QUICK_SPEND_SHORTCUTS} items`);
  }
  const shortcutIds = new Set();
  for (const sc of state.quickSpendShortcuts) {
    if (!isPlainObject(sc)) throw new TypeError('QuickSpendShortcut must be an object');
    assertNonEmptyString(sc.id, 'shortcut.id', 80);
    if (shortcutIds.has(sc.id)) throw new Error(`Duplicate quickSpendShortcut id: "${sc.id}"`);
    shortcutIds.add(sc.id);
    assertNonEmptyString(sc.name, 'shortcut.name', MAX_SHORTCUT_NAME_LENGTH);
    assertSafePaiseInt(sc.amountPaise, { allowZero: false, allowNegative: false, label: 'shortcut.amountPaise' });
    assertEnum(sc.category, EXPENSE_CATEGORIES, 'shortcut.category');
  }

  // Sealed daily budget snapshots validation
  if (!isPlainObject(state.dailyCapSnapshots)) {
    throw new TypeError('dailyCapSnapshots must be an object');
  }
  for (const [dateKey, capPaise] of Object.entries(state.dailyCapSnapshots)) {
    if (!isValidCivilDate(dateKey)) {
      throw new TypeError(`Invalid dailyCapSnapshots date key: "${dateKey}"`);
    }
    assertSafePaiseInt(capPaise, { allowZero: true, allowNegative: false, label: `dailyCapSnapshots[${dateKey}]` });
  }

  // Savings goals validation
  if (!Array.isArray(state.savingsGoals)) {
    throw new TypeError('savingsGoals must be an array');
  }
  const goalIds = new Set();
  for (const goal of state.savingsGoals) {
    if (!isPlainObject(goal)) throw new TypeError('SavingsGoal must be an object');
    assertNonEmptyString(goal.id, 'goal.id', 80);
    if (goalIds.has(goal.id)) throw new Error(`Duplicate savingsGoal id: "${goal.id}"`);
    goalIds.add(goal.id);
    assertNonEmptyString(goal.name, 'goal.name', MAX_GOAL_NAME_LENGTH);
    assertSafePaiseInt(goal.targetPaise, { allowZero: false, allowNegative: false, label: 'goal.targetPaise' });
    assertSafePaiseInt(goal.savedPaise, { allowZero: true, allowNegative: false, label: 'goal.savedPaise' });
    if (!isValidCivilDate(goal.createdDate)) {
      throw new TypeError(`Invalid goal.createdDate: "${goal.createdDate}"`);
    }
    if (goal.targetDate !== null && goal.targetDate !== undefined && !isValidCivilDate(goal.targetDate)) {
      throw new TypeError(`Invalid goal.targetDate: "${goal.targetDate}"`);
    }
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

  // FixedExpenseRules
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

  // RecurringRules (Phase 1 schedule definitions) and RecurringOccurrences (Phase 3A history)
  validateRecurringRulesCollection(state.recurringRules);
  validateRecurringOccurrencesCollection(state.recurringOccurrences);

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
  const entriesById = new Map();
  for (const entry of state.ledger) {
    validateLedgerEntryShape(entry, { today });
    if (seenEntryIds.has(entry.id)) {
      throw new Error(`Duplicate ledger entry id: "${entry.id}"`);
    }
    seenEntryIds.add(entry.id);
    entriesById.set(entry.id, entry);
  }

  // FixedExpenseInstances validation (must reference valid periods & check contradictory flags)
  const instanceMap = new Map();
  for (const [pKey, instList] of Object.entries(state.fixedExpenseInstances)) {
    if (!state.periods[pKey]) {
      throw new Error(`fixedExpenseInstances references missing period "${pKey}"`);
    }
    if (!Array.isArray(instList)) {
      throw new TypeError(`fixedExpenseInstances["${pKey}"] must be an array`);
    }
    const period = state.periods[pKey];
    for (const inst of instList) {
      if (!isPlainObject(inst)) throw new TypeError('FixedExpenseInstance must be an object');
      assertNonEmptyString(inst.instanceId, 'inst.instanceId', 120);
      if (instanceMap.has(inst.instanceId)) {
        throw new Error(`Duplicate fixedExpenseInstance id: "${inst.instanceId}"`);
      }
      instanceMap.set(inst.instanceId, inst);
      if (inst.periodKey !== pKey) {
        throw new Error(`Instance "${inst.instanceId}" periodKey mismatch`);
      }
      assertNonEmptyString(inst.titleSnapshot, 'inst.titleSnapshot', MAX_TITLE_LENGTH);
      assertSafePaiseInt(inst.expectedAmountPaise, { allowZero: false, allowNegative: false, label: 'inst.expectedAmountPaise' });
      if (typeof inst.isSkipped !== 'boolean' || typeof inst.isCarriedOver !== 'boolean') {
        throw new TypeError('Instance flags isSkipped and isCarriedOver must be boolean');
      }
      if (inst.isSkipped && inst.isCarriedOver) {
        throw new Error(`Instance "${inst.instanceId}" cannot be both skipped and carried over`);
      }
      if (inst.manualSettlement !== null) {
        if (!isPlainObject(inst.manualSettlement)) {
          throw new TypeError('inst.manualSettlement must be an object or null');
        }
        if (!isValidCivilDate(inst.manualSettlement.effectiveDate)) {
          throw new TypeError('manualSettlement.effectiveDate must be valid civil date');
        }
        if (
          inst.manualSettlement.effectiveDate < period.startDate ||
          inst.manualSettlement.effectiveDate > period.endDate
        ) {
          throw new RangeError('manualSettlement.effectiveDate outside period bounds');
        }
        assertIsoTimestamp(inst.manualSettlement.createdAt, 'manualSettlement.createdAt');
        assertNonEmptyString(inst.manualSettlement.id, 'manualSettlement.id', 150);
      }

      const derived = deriveFixedInstanceState(inst, state.ledger);
      if (inst.isSkipped && derived.netPaidPaise > 0) {
        throw new Error(`Skipped fixed bill "${inst.instanceId}" cannot have netPaidPaise > 0`);
      }
    }
  }

  // SplitRecords validation
  if (!Array.isArray(state.splitRecords)) {
    throw new TypeError('splitRecords must be an array');
  }
  const splitIds = new Set();
  const splitsById = new Map();
  const splitSourceEntryIds = new Set();
  for (const split of state.splitRecords) {
    if (!isPlainObject(split)) throw new TypeError('SplitRecord must be an object');
    assertNonEmptyString(split.id, 'split.id', 100);
    if (splitIds.has(split.id)) throw new Error(`Duplicate splitRecord id: "${split.id}"`);
    splitIds.add(split.id);
    splitsById.set(split.id, split);
    assertNonEmptyString(split.sourceEntryId, 'split.sourceEntryId', 100);
    if (splitSourceEntryIds.has(split.sourceEntryId)) {
      throw new Error(`Duplicate splitRecord for expense "${split.sourceEntryId}"`);
    }
    splitSourceEntryIds.add(split.sourceEntryId);
    assertNonEmptyString(split.friendName, 'split.friendName', MAX_FRIEND_NAME_LENGTH);
    assertSafePaiseInt(split.owedPaise, { allowZero: false, allowNegative: false, label: 'split.owedPaise' });
    if (!isValidCivilDate(split.effectiveDate)) {
      throw new TypeError('split.effectiveDate must be a valid civil date');
    }
    assertIsoTimestamp(split.createdAt, 'split.createdAt');

    const sourceEntry = entriesById.get(split.sourceEntryId);
    if (!sourceEntry || sourceEntry.type !== 'expense') {
      throw new Error(`Split "${split.id}" must reference an existing expense entry`);
    }
    if (split.owedPaise > sourceEntry.amountPaise) {
      throw new RangeError(`Split "${split.id}" owedPaise cannot exceed expense amountPaise`);
    }
    const derivedSplit = deriveSplitRecordState(split, state.ledger);
    if (derivedSplit.repaidPaise > split.owedPaise) {
      throw new RangeError(`Split "${split.id}" repayments cannot exceed owedPaise`);
    }
  }

  // Referential integrity for active posted recurring occurrences
  const postedByEntryId = new Map();
  for (const occ of state.recurringOccurrences) {
    if (occ.status !== 'posted') continue;
    const linkedEntry = entriesById.get(occ.ledgerEntryId);
    if (!linkedEntry) {
      throw new Error(
        `Posted recurring occurrence "${occ.id}" references missing ledger entry "${occ.ledgerEntryId}"`
      );
    }
    if (!RECURRING_KINDS.includes(linkedEntry.type)) {
      throw new TypeError(
        `Posted recurring occurrence "${occ.id}" references non-recurring entry type "${linkedEntry.type}"`
      );
    }
    if (linkedEntry.recurringRuleId !== occ.ruleId) {
      throw new Error(
        `Posted recurring occurrence "${occ.id}" ruleId "${occ.ruleId}" does not match ledger entry recurringRuleId "${linkedEntry.recurringRuleId}"`
      );
    }
    if (linkedEntry.recurringScheduledDate !== occ.scheduledDate) {
      throw new Error(
        `Posted recurring occurrence "${occ.id}" scheduledDate "${occ.scheduledDate}" does not match ledger entry recurringScheduledDate "${linkedEntry.recurringScheduledDate}"`
      );
    }
    postedByEntryId.set(occ.ledgerEntryId, occ);
  }

  // Cross-entry ledger validation (period ownership, opening balances, linked refunds, fixed links, sweeps)
  const openingBucketsSeen = new Set();
  const openingDates = new Set();
  const sweepSumByPeriod = new Map();
  const sweepIdsSeen = new Set();
  const refundedSumByOrigId = new Map();
  const seenRecurringLedgerRuleDates = new Set();
  const initialPeriodKey = sortedPeriods[0]?.periodKey ?? null;

  for (const entry of state.ledger) {
    if (entry.recurringRuleId !== undefined) {
      const matchedOcc = postedByEntryId.get(entry.id);
      if (!matchedOcc) {
        throw new Error(
          `Recurring ledger entry "${entry.id}" has no matching posted recurring occurrence`
        );
      }
      if (
        matchedOcc.ruleId !== entry.recurringRuleId ||
        matchedOcc.scheduledDate !== entry.recurringScheduledDate
      ) {
        throw new Error(
          `Recurring ledger entry "${entry.id}" does not match posted occurrence "${matchedOcc.id}"`
        );
      }
      const ruleDateKey = `${entry.recurringRuleId}::${entry.recurringScheduledDate}`;
      if (seenRecurringLedgerRuleDates.has(ruleDateKey)) {
        throw new Error(
          `Duplicate recurring ledger entries for rule "${entry.recurringRuleId}" on "${entry.recurringScheduledDate}"`
        );
      }
      seenRecurringLedgerRuleDates.add(ruleDateKey);
    }
    const period = state.periods[entry.periodKey];
    if (!period) {
      throw new Error(`Ledger entry "${entry.id}" references missing period "${entry.periodKey}"`);
    }
    if (entry.effectiveDate < period.startDate || entry.effectiveDate > period.endDate) {
      throw new RangeError(
        `Ledger entry "${entry.id}" effectiveDate ${entry.effectiveDate} falls outside period "${period.periodKey}" [${period.startDate}, ${period.endDate}]`
      );
    }

    if (entry.type === 'fixed_expense') {
      const inst = instanceMap.get(entry.instanceId);
      if (!inst || inst.periodKey !== entry.periodKey) {
        throw new Error(`fixed_expense "${entry.id}" references invalid instance "${entry.instanceId}"`);
      }
    }

    if (entry.type === 'refund' && entry.relatedEntryId !== null) {
      const orig = entriesById.get(entry.relatedEntryId);
      if (!orig || (orig.type !== 'expense' && orig.type !== 'fixed_expense')) {
        throw new Error(`Refund "${entry.id}" must link to an existing expense or fixed_expense`);
      }
      if (entry.bucket !== orig.bucket && entry.confirmCrossBucket !== true) {
        throw new Error(`Cross-bucket refund "${entry.id}" requires confirmCrossBucket === true`);
      }
      if (entry.effectiveDate < orig.effectiveDate) {
        throw new RangeError(`Refund "${entry.id}" date cannot precede original entry date`);
      }
      if (entry.relatedEffectiveDate !== orig.effectiveDate) {
        throw new Error(`Refund "${entry.id}" relatedEffectiveDate must equal "${orig.effectiveDate}"`);
      }
      if (entry.category !== orig.category) {
        throw new Error(`Refund "${entry.id}" category must equal "${orig.category}"`);
      }
      if (orig.type === 'fixed_expense' && typeof entry.reopenFixedBill !== 'boolean') {
        throw new TypeError(`Refund "${entry.id}" linked to fixed_expense must specify boolean reopenFixedBill`);
      }
      if (entry.splitId !== undefined && entry.splitId !== null) {
        const linkedSplit = splitsById.get(entry.splitId);
        if (!linkedSplit) {
          throw new Error(`Refund "${entry.id}" references missing splitId "${entry.splitId}"`);
        }
        if (linkedSplit.sourceEntryId !== entry.relatedEntryId) {
          throw new Error(
            `Refund "${entry.id}" splitId "${entry.splitId}" belongs to expense "${linkedSplit.sourceEntryId}", not "${entry.relatedEntryId}"`
          );
        }
      }
      const prevRefunded = refundedSumByOrigId.get(orig.id) ?? 0n;
      const nextRefunded = prevRefunded + BigInt(entry.amountPaise);
      if (nextRefunded > BigInt(orig.amountPaise)) {
        throw new RangeError(`Total refunds for "${orig.id}" exceed original amount`);
      }
      refundedSumByOrigId.set(orig.id, nextRefunded);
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

  for (const p of sortedPeriods) {
    const actualSweepBig = sweepSumByPeriod.get(p.periodKey) ?? 0n;
    const actualSweep = toSafePaiseNumber(actualSweepBig, `Period ${p.periodKey} rollover sum`);
    if (actualSweep !== p.rolloverSweptPaise) {
      throw new Error(
        `Period "${p.periodKey}" rolloverSweptPaise (${p.rolloverSweptPaise}) does not match ledger sweeps (${actualSweep})`
      );
    }
  }

  const balances = computeBucketBalances(state.ledger);
  assertSavingsNonNegativeChronological(state.ledger);
  const totalGoalAllocatedBig = sumPaiseBigInt(
    state.savingsGoals,
    (g) => g.savedPaise,
    'Savings goal allocations'
  );
  if (totalGoalAllocatedBig > BigInt(balances.savings)) {
    throw new RangeError(
      'Allocated savings goals exceed available Savings wallet balance'
    );
  }
  for (const p of sortedPeriods) {
    computePeriodCashflow(state.ledger, p.periodKey);
  }
}

/**
 * Validates that an entry mutation (create, edit, delete) obeys all Phase 1 & Phase 2 rules.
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

    if (action === 'delete') {
      const hasLinkedRefunds = state.ledger.some(
        (e) => e.type === 'refund' && e.relatedEntryId === previousEntry.id
      );
      if (hasLinkedRefunds) {
        throw new Error('Delete linked repayments or refunds before deleting this transaction');
      }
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

export const DUPLICABLE_LEDGER_ENTRY_TYPES = Object.freeze([
  'expense',
  'income',
  'allowance',
  'transfer',
]);

export const DUPLICABLE_TRANSFER_KINDS = Object.freeze([
  'internal',
  'save',
  'withdraw_savings',
]);

const CREATE_ENTRY_ALLOWED_FIELDS = Object.freeze({
  allowance: ['type', 'amountPaise', 'effectiveDate', 'periodKey', 'note', 'bucket'],
  income: ['type', 'amountPaise', 'effectiveDate', 'periodKey', 'note', 'bucket', 'source'],
  expense: ['type', 'amountPaise', 'effectiveDate', 'periodKey', 'note', 'bucket', 'category'],
  transfer: [
    'type',
    'amountPaise',
    'effectiveDate',
    'periodKey',
    'note',
    'transferKind',
    'fromBucket',
    'toBucket',
  ],
  fixed_expense: [
    'type',
    'amountPaise',
    'effectiveDate',
    'periodKey',
    'note',
    'bucket',
    'category',
    'instanceId',
    'settleOnPayment',
  ],
  refund: [
    'type',
    'amountPaise',
    'effectiveDate',
    'periodKey',
    'note',
    'bucket',
    'category',
    'relatedEntryId',
    'relatedEffectiveDate',
    'splitId',
    'confirmCrossBucket',
    'reopenFixedBill',
  ],
  adjustment: ['type', 'amountPaise', 'effectiveDate', 'periodKey', 'note', 'reason', 'direction', 'bucket'],
});

const FALLBACK_CREATE_FIELDS = Object.freeze(['type', 'amountPaise', 'effectiveDate', 'periodKey', 'note']);

/**
 * Strips system-managed, recurring, and cross-type fields from standard creation inputs
 * while preserving legitimate fixed_expense and refund fields needed by existing callers.
 *
 * @param {object} rawFields
 * @returns {object}
 */
export function sanitizeCreateEntryFields(rawFields) {
  if (!isPlainObject(rawFields)) {
    throw new TypeError('Transaction input must be an object');
  }
  const allowedKeys = Object.prototype.hasOwnProperty.call(CREATE_ENTRY_ALLOWED_FIELDS, rawFields.type)
    ? CREATE_ENTRY_ALLOWED_FIELDS[rawFields.type]
    : FALLBACK_CREATE_FIELDS;
  const clean = {};
  for (const key of allowedKeys) {
    if (Object.prototype.hasOwnProperty.call(rawFields, key) && rawFields[key] !== undefined) {
      clean[key] = rawFields[key];
    }
  }
  return clean;
}

/**
 * Returns whether a historical or active ledger entry can be duplicated into a new transaction.
 *
 * @param {object | null | undefined} entry
 * @param {object | null | undefined} [state]
 * @returns {{ duplicable: boolean, reason: string | null }}
 */
export function isEntryDuplicable(entry, state = null) {
  if (!isPlainObject(entry)) {
    return { duplicable: false, reason: 'Transaction data is unavailable.' };
  }
  if (entry.type === 'fixed_expense') {
    return { duplicable: false, reason: 'Fixed bill payments cannot be duplicated.' };
  }
  if (entry.type === 'refund') {
    return { duplicable: false, reason: 'Refunds and split repayments cannot be duplicated.' };
  }
  if (entry.type === 'adjustment') {
    return { duplicable: false, reason: 'Balance adjustments cannot be duplicated.' };
  }
  if (entry.type === 'transfer') {
    if (entry.transferKind === 'rollover_sweep') {
      return { duplicable: false, reason: 'Period rollover sweeps cannot be duplicated.' };
    }
    if (!DUPLICABLE_TRANSFER_KINDS.includes(entry.transferKind)) {
      return { duplicable: false, reason: 'This transfer type cannot be duplicated.' };
    }
  } else if (!DUPLICABLE_LEDGER_ENTRY_TYPES.includes(entry.type)) {
    return { duplicable: false, reason: 'This transaction type cannot be duplicated.' };
  }

  if (state !== null && state !== undefined) {
    const activePeriod = getActivePeriod(state);
    if (!activePeriod) {
      return { duplicable: false, reason: 'Complete onboarding with an active period before duplicating.' };
    }
  }

  return { duplicable: true, reason: null };
}

/**
 * Builds a clean standalone creation draft (defaulted to today and activePeriod) from a source entry,
 * stripping IDs, timestamps, original period/date, recurring metadata, and repayment history.
 *
 * @param {object} sourceEntry
 * @param {{ state?: object | null, splitRecords?: Array<object> | null, activePeriod?: object | null, today: string }} opts
 * @returns {object}
 */
export function buildDuplicateEntryDraft(
  sourceEntry,
  { state = null, splitRecords = null, activePeriod = null, today = null } = {}
) {
  const eligibility = isEntryDuplicable(sourceEntry, state);
  if (!eligibility.duplicable) {
    throw new Error(eligibility.reason || 'Transaction cannot be duplicated');
  }

  const resolvedPeriod = activePeriod ?? (state ? getActivePeriod(state) : null);
  if (!resolvedPeriod || resolvedPeriod.status !== 'active') {
    throw new Error('An active period is required to duplicate a transaction');
  }
  if (!isValidCivilDate(today)) {
    throw new TypeError(`Valid civil date is required for duplicate transaction (got "${today}")`);
  }
  if (today < resolvedPeriod.startDate || today > resolvedPeriod.endDate) {
    throw new RangeError(
      `Today (${today}) falls outside active period "${resolvedPeriod.periodKey}" [${resolvedPeriod.startDate}, ${resolvedPeriod.endDate}]`
    );
  }

  const note =
    typeof sourceEntry.note === 'string'
      ? sourceEntry.note.trim().slice(0, MAX_NOTE_LENGTH)
      : '';

  const draft = sanitizeCreateEntryFields({
    ...sourceEntry,
    effectiveDate: today,
    periodKey: resolvedPeriod.periodKey,
    note,
  });

  validateLedgerEntryShape(
    {
      ...draft,
      id: 'dup_preview',
      createdAt: '2000-01-01T00:00:00.000Z',
      updatedAt: '2000-01-01T00:00:00.000Z',
    },
    { today }
  );

  if (sourceEntry.type === 'expense') {
    const resolvedSplits = Array.isArray(splitRecords)
      ? splitRecords
      : Array.isArray(state?.splitRecords)
        ? state.splitRecords
        : [];
    const linkedSplit = resolvedSplits.find((s) => s && s.sourceEntryId === sourceEntry.id);
    if (linkedSplit) {
      const friendName =
        typeof linkedSplit.friendName === 'string'
          ? linkedSplit.friendName.trim().slice(0, MAX_FRIEND_NAME_LENGTH)
          : '';
      if (
        friendName &&
        Number.isSafeInteger(linkedSplit.owedPaise) &&
        linkedSplit.owedPaise > 0 &&
        linkedSplit.owedPaise <= draft.amountPaise
      ) {
        draft.split = {
          friendName,
          owedPaise: linkedSplit.owedPaise,
        };
      }
    }
  }

  return draft;
}
