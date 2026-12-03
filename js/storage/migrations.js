import {
  APP_VERSION,
  DEFAULT_QUICK_SPEND_SHORTCUTS,
  SCHEMA_VERSION,
} from '../domain/constants.js';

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
    if (!Array.isArray(next.splitRecords)) {
      next.splitRecords = [];
    }
    if (next.lastCompletedRolloverPeriodKey === undefined) {
      next.lastCompletedRolloverPeriodKey = null;
    }
    if (next.dismissedRolloverSummaryKey === undefined) {
      next.dismissedRolloverSummaryKey = null;
    }
    if (next.periods && typeof next.periods === 'object') {
      for (const period of Object.values(next.periods)) {
        if (period && period.summary === undefined) {
          period.summary = null;
        }
      }
    }
    if (next.fixedExpenseInstances && typeof next.fixedExpenseInstances === 'object') {
      for (const list of Object.values(next.fixedExpenseInstances)) {
        if (!Array.isArray(list)) continue;
        for (const inst of list) {
          if (inst.isSkipped === undefined) inst.isSkipped = false;
          if (inst.isCarriedOver === undefined) inst.isCarriedOver = false;
          if (inst.originPeriodKey === undefined) inst.originPeriodKey = null;
          if (inst.manualSettlement === undefined) inst.manualSettlement = null;
        }
      }
    }
    return next;
  },
  2: (state) => {
    const next = structuredClone(state);
    next.appVersion = APP_VERSION;

    if (next.onboardingDate === undefined) {
      if (!next.onboardingCompleted) {
        next.onboardingDate = null;
      } else {
        const ledger = Array.isArray(next.ledger) ? next.ledger : [];
        const openingDates = ledger
          .filter((e) => e.type === 'adjustment' && e.reason === 'opening_balance')
          .map((e) => e.effectiveDate)
          .sort();
        if (openingDates.length > 0) {
          next.onboardingDate = openingDates[0];
        } else if (ledger.length > 0) {
          next.onboardingDate = [...ledger].map((e) => e.effectiveDate).sort()[0];
        } else {
          const periodStarts = Object.values(next.periods || {})
            .map((p) => p?.startDate)
            .filter(Boolean)
            .sort();
          next.onboardingDate = periodStarts[0] ?? null;
        }
      }
    }

    if (!Array.isArray(next.quickSpendShortcuts)) {
      next.quickSpendShortcuts = cloneDefaultShortcuts();
    }
    if (!next.dailyCapSnapshots || typeof next.dailyCapSnapshots !== 'object' || Array.isArray(next.dailyCapSnapshots)) {
      next.dailyCapSnapshots = {};
    }
    if (!Array.isArray(next.savingsGoals)) {
      next.savingsGoals = [];
    }
    return next;
  },
  3: (state) => {
    const next = structuredClone(state);
    next.appVersion = APP_VERSION;
    if (!Array.isArray(next.recurringRules)) {
      next.recurringRules = [];
    }
    return next;
  },
  4: (state) => {
    const next = structuredClone(state);
    next.appVersion = APP_VERSION;
    if (!Array.isArray(next.recurringOccurrences)) {
      next.recurringOccurrences = [];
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
