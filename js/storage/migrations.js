import { APP_VERSION, SCHEMA_VERSION } from '../domain/constants.js';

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
    fixedExpenseRules: [],
    fixedExpenseInstances: {},
    periods: {},
    ledger: [],
  };
}

/**
 * Sequential pure migrators keyed by source schemaVersion (v -> v + 1).
 * @type {Record<number, (state: object) => object>}
 */
export const MIGRATIONS = Object.freeze({});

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
