import {
  APP_VERSION,
  DEFAULT_QUICK_SPEND_SHORTCUTS,
  SCHEMA_VERSION,
} from '../domain/constants.js';
import { isValidCivilDate } from '../domain/dates.js';
import {
  buildDeterministicRecurringLedgerEntryId,
  buildDeterministicRecurringOccurrenceId,
  validateRecurringOccurrencesCollection,
} from '../domain/recurring.js';

function isPlainObject(val) {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function cloneDefaultShortcuts() {
  return DEFAULT_QUICK_SPEND_SHORTCUTS.map((item) => ({ ...item }));
}

/**
 * Returns a clean pre-onboarding AppState at SCHEMA_VERSION.
 * @param {string} [nowIso]
 * @returns {object}
 */
export function createInitialAppState(nowIso = new Date().toISOString()) {
  return {
    schemaVersion: SCHEMA_VERSION,
    appVersion: APP_VERSION,
    lastModifiedAt: nowIso,
    lastBackupAt: null,
    onboardingCompleted: false,
    onboardingDate: null,
    lastCompletedRolloverPeriodKey: null,
    dismissedRolloverSummaryKey: null,
    settings: {
      cycleStartDay: 1,
      pendingCycleStartDay: null,
      rolloverMode: 'carry_forward',
      carryoverCapPaise: null,
      monthlySavingsTargetPaise: 0,
      includeOpeningSpendableInBudget: true,
      protectedReservePaise: 0,
      defaultSpendBucket: 'upi',
      showPaiseInSummary: false,
    },
    allowancePlan: {
      expectedMonthlyPaise: 0,
      expectedDay: 1,
      defaultBucket: 'upi',
    },
    quickSpendShortcuts: cloneDefaultShortcuts(),
    dailyCapSnapshots: {},
    savingsGoals: [],
    fixedExpenseRules: [],
    fixedExpenseInstances: {},
    recurringRules: [],
    recurringOccurrences: [],
    splitRecords: [],
    periods: {},
    ledger: [],
  };
}

/**
 * Sequential pure migrators keyed by source schemaVersion (v -> v + 1).
 * Maintains full backward compatibility with Phase 1 (v1) data and backups.
 * @type {Record<number, (state: object) => object>}
 */
export const MIGRATIONS = Object.freeze({
  1: (state) => {
    const next = structuredClone(state);
    next.appVersion = APP_VERSION;
    if (next.splitRecords === undefined) {
      next.splitRecords = [];
    } else if (!Array.isArray(next.splitRecords)) {
      throw new TypeError('splitRecords must be an array');
    }
    if (next.lastCompletedRolloverPeriodKey === undefined) {
      next.lastCompletedRolloverPeriodKey = null;
    }
    if (next.dismissedRolloverSummaryKey === undefined) {
      next.dismissedRolloverSummaryKey = null;
    }
    if (!isPlainObject(next.periods)) {
      throw new TypeError('periods must be an object');
    }
    for (const [periodKey, period] of Object.entries(next.periods)) {
      if (!isPlainObject(period)) {
        throw new TypeError(`Period "${periodKey}" must be an object`);
      }
      if (period.summary === undefined) {
        period.summary = null;
      }
    }
    if (!isPlainObject(next.fixedExpenseInstances)) {
      throw new TypeError('fixedExpenseInstances must be an object');
    }
    for (const [periodKey, list] of Object.entries(next.fixedExpenseInstances)) {
      if (!Array.isArray(list)) {
        throw new TypeError(`fixedExpenseInstances["${periodKey}"] must be an array`);
      }
      for (const inst of list) {
        if (!isPlainObject(inst)) {
          throw new TypeError('FixedExpenseInstance must be an object');
        }
        if (inst.isSkipped === undefined) inst.isSkipped = false;
        if (inst.isCarriedOver === undefined) inst.isCarriedOver = false;
        if (inst.originPeriodKey === undefined) inst.originPeriodKey = null;
        if (inst.manualSettlement === undefined) inst.manualSettlement = null;
      }
    }
    if (!Array.isArray(next.ledger)) {
      throw new TypeError('ledger must be an array');
    }
    for (const entry of next.ledger) {
      if (!isPlainObject(entry)) {
        throw new TypeError('Ledger entry must be an object');
      }
    }
    return next;
  },
  2: (state) => {
    const next = structuredClone(state);
    next.appVersion = APP_VERSION;

    if (!Array.isArray(next.ledger)) {
      throw new TypeError('ledger must be an array');
    }
    for (const entry of next.ledger) {
      if (!isPlainObject(entry)) {
        throw new TypeError('Ledger entry must be an object');
      }
    }
    if (!isPlainObject(next.periods)) {
      throw new TypeError('periods must be an object');
    }
    for (const [periodKey, period] of Object.entries(next.periods)) {
      if (!isPlainObject(period)) {
        throw new TypeError(`Period "${periodKey}" must be an object`);
      }
    }

    if (next.onboardingDate === undefined) {
      if (!next.onboardingCompleted) {
        next.onboardingDate = null;
      } else {
        for (const entry of next.ledger) {
          if (!isValidCivilDate(entry.effectiveDate)) {
            throw new TypeError(`Invalid entry.effectiveDate: "${entry.effectiveDate}"`);
          }
        }
        const openingDates = next.ledger
          .filter((e) => e.type === 'adjustment' && e.reason === 'opening_balance')
          .map((e) => e.effectiveDate)
          .sort();
        if (openingDates.length > 0) {
          next.onboardingDate = openingDates[0];
        } else if (next.ledger.length > 0) {
          next.onboardingDate = next.ledger.map((e) => e.effectiveDate).sort()[0];
        } else {
          const periodStarts = [];
          for (const [periodKey, p] of Object.entries(next.periods)) {
            if (!isValidCivilDate(p.startDate)) {
              throw new TypeError(`Invalid period "${periodKey}" startDate: "${p.startDate}"`);
            }
            periodStarts.push(p.startDate);
          }
          periodStarts.sort();
          next.onboardingDate = periodStarts[0] ?? null;
        }
      }
    }

    if (next.quickSpendShortcuts === undefined) {
      next.quickSpendShortcuts = cloneDefaultShortcuts();
    } else if (!Array.isArray(next.quickSpendShortcuts)) {
      throw new TypeError('quickSpendShortcuts must be an array');
    }
    if (next.dailyCapSnapshots === undefined) {
      next.dailyCapSnapshots = {};
    } else if (!isPlainObject(next.dailyCapSnapshots)) {
      throw new TypeError('dailyCapSnapshots must be an object');
    }
    if (next.savingsGoals === undefined) {
      next.savingsGoals = [];
    } else if (!Array.isArray(next.savingsGoals)) {
      throw new TypeError('savingsGoals must be an array');
    }
    return next;
  },
  3: (state) => {
    const next = structuredClone(state);
    next.appVersion = APP_VERSION;
    if (next.recurringRules === undefined) {
      next.recurringRules = [];
    } else if (!Array.isArray(next.recurringRules)) {
      throw new TypeError('recurringRules must be an array');
    }
    return next;
  },
  4: (state) => {
    const next = structuredClone(state);
    next.appVersion = APP_VERSION;
    if (next.recurringOccurrences === undefined) {
      next.recurringOccurrences = [];
    } else if (!Array.isArray(next.recurringOccurrences)) {
      throw new TypeError('recurringOccurrences must be an array');
    }
    return next;
  },
});

/**
 * Migrates a parsed AppState document up to SCHEMA_VERSION.
 * Refuses downgrades when stored schemaVersion > SCHEMA_VERSION.
 * @param {unknown} rawState
 * @returns {{ state: object, migratedFromVersion: number | null }}
 */
export function migrateState(rawState) {
  if (typeof rawState !== 'object' || rawState === null || Array.isArray(rawState)) {
    throw new TypeError('Persisted state must be a JSON object');
  }

  const version = rawState.schemaVersion;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new TypeError(`Invalid schemaVersion: ${version}`);
  }
  if (version > SCHEMA_VERSION) {
    throw new Error(
      `Stored schemaVersion (${version}) is newer than supported version (${SCHEMA_VERSION})`
    );
  }

  if (version === SCHEMA_VERSION) {
    return { state: structuredClone(rawState), migratedFromVersion: null };
  }

  let current = structuredClone(rawState);
  let v = version;
  while (v < SCHEMA_VERSION) {
    const migrator = MIGRATIONS[v];
    if (typeof migrator !== 'function') {
      throw new Error(`Missing schema migration for v${v} -> v${v + 1}`);
    }
    current = migrator(current);
    v += 1;
    current.schemaVersion = v;
  }

  return { state: current, migratedFromVersion: version };
}

/**
 * Normalizes pre-Phase-4B-3 schema-v5 live storage states where a user deleted a confirmed
 * recurring ledger transaction from History without tombstoning its `posted` occurrence.
 *
 * Strictly opt-in for `store.js` live-storage loading/sync (`init` / external sync) only:
 * deliberately excluded from `migrateState()` so backup validation remains strict and rejects
 * truncated/damaged backups missing referenced ledger entries.
 *
 * @param {unknown} rawState
 * @returns {{ state: object, normalizedCount: number }}
 */
export function normalizeLegacyOrphanedPostedOccurrences(rawState) {
  if (!isPlainObject(rawState) || rawState.schemaVersion !== SCHEMA_VERSION) {
    return { state: rawState, normalizedCount: 0 };
  }
  if (!Array.isArray(rawState.recurringOccurrences) || !Array.isArray(rawState.ledger)) {
    return { state: rawState, normalizedCount: 0 };
  }
  if (rawState.splitRecords !== undefined && !Array.isArray(rawState.splitRecords)) {
    return { state: rawState, normalizedCount: 0 };
  }
  if (!rawState.recurringOccurrences.some((occ) => occ?.status === 'posted')) {
    return { state: rawState, normalizedCount: 0 };
  }

  try {
    validateRecurringOccurrencesCollection(rawState.recurringOccurrences);
  } catch {
    return { state: rawState, normalizedCount: 0 };
  }

  const entriesById = new Map();
  const conflictingRuleDateKeys = new Set();
  const referencedEntryIds = new Set();

  for (const entry of rawState.ledger) {
    if (!isPlainObject(entry) || typeof entry.id !== 'string' || entry.id.trim().length === 0) {
      return { state: rawState, normalizedCount: 0 };
    }
    if (entriesById.has(entry.id)) {
      return { state: rawState, normalizedCount: 0 };
    }
    entriesById.set(entry.id, entry);

    if (
      typeof entry.recurringRuleId === 'string' &&
      entry.recurringRuleId.trim().length > 0 &&
      typeof entry.recurringScheduledDate === 'string' &&
      entry.recurringScheduledDate.trim().length > 0
    ) {
      conflictingRuleDateKeys.add(`${entry.recurringRuleId}\0${entry.recurringScheduledDate}`);
    }

    if (
      entry.type === 'refund' &&
      typeof entry.relatedEntryId === 'string' &&
      entry.relatedEntryId.length > 0
    ) {
      referencedEntryIds.add(entry.relatedEntryId);
    }
  }

  if (Array.isArray(rawState.splitRecords)) {
    for (const split of rawState.splitRecords) {
      if (!isPlainObject(split)) {
        return { state: rawState, normalizedCount: 0 };
      }
      if (typeof split.sourceEntryId === 'string' && split.sourceEntryId.length > 0) {
        referencedEntryIds.add(split.sourceEntryId);
      }
    }
  }

  let nextState = null;
  let normalizedCount = 0;

  for (let i = 0; i < rawState.recurringOccurrences.length; i += 1) {
    const occ = rawState.recurringOccurrences[i];
    if (occ.status !== 'posted') {
      continue;
    }
    if (entriesById.has(occ.ledgerEntryId)) {
      continue;
    }

    const expectedOccId = buildDeterministicRecurringOccurrenceId(occ.ruleId, occ.scheduledDate);
    const expectedEntryId = buildDeterministicRecurringLedgerEntryId(occ.ruleId, occ.scheduledDate);
    if (occ.id !== expectedOccId || occ.ledgerEntryId !== expectedEntryId) {
      continue;
    }

    if (conflictingRuleDateKeys.has(`${occ.ruleId}\0${occ.scheduledDate}`)) {
      continue;
    }
    if (referencedEntryIds.has(occ.ledgerEntryId)) {
      continue;
    }

    if (!nextState) {
      nextState = structuredClone(rawState);
    }
    nextState.recurringOccurrences[i].status = 'deleted';
    nextState.recurringOccurrences[i].ledgerEntryId = null;
    normalizedCount += 1;
  }

  return { state: nextState ?? rawState, normalizedCount };
}
