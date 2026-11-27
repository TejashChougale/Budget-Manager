import { computeBucketBalances } from '../domain/balances.js';
import { MAX_NOTE_LENGTH, ROLLOVER_MODES, SPEND_BUCKETS } from '../domain/constants.js';
import { getTodayLocal, isValidCivilDate } from '../domain/dates.js';
import { assertSafePaiseInt, toSafePaiseNumber } from '../domain/money.js';
import {
  advancePeriodsCarryForward,
  assertCycleStartDay,
  createInitialPeriod,
} from '../domain/periods.js';
import { validateEntryMutation, validateStateInvariants } from '../domain/validation.js';
import { exportBackupJSON, parseAndValidateBackup } from '../storage/backup.js';
import { createInitialAppState, migrateState } from '../storage/migrations.js';
import { createStorageAdapter } from '../storage/storageAdapter.js';

let idCounter = 0;

function generateId(prefix = 'txn') {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID()}`;
  }
  idCounter += 1;
  return `${prefix}_${Date.now()}_${idCounter}_${Math.random().toString(16).slice(2, 8)}`;
}

/**
 * Creates the centralized application store with strict
 * clone -> validate -> persist -> update-in-memory mutation flow.
 * @param {{ storage?: Storage, getToday?: () => string }} [options]
 */
export function createStore({ storage = globalThis.localStorage, getToday = getTodayLocal } = {}) {
  const adapter = createStorageAdapter(storage);
  const listeners = new Set();

  let currentState = createInitialAppState();
  let startupNotice = null;

  function notify() {
    const snapshot = structuredClone(currentState);
    for (const listener of listeners) {
      listener(snapshot);
    }
  }

  function init() {
    const today = getToday();
    const rawResult = adapter.loadPrimaryRaw();

    if (rawResult.status === 'empty') {
      currentState = createInitialAppState();
      return { status: 'fresh', notice: null };
    }

    if (rawResult.status === 'corrupt') {
      adapter.quarantineCorruptPayload(rawResult.raw, rawResult.error.message);
      currentState = createInitialAppState();
      startupNotice = {
        type: 'corrupt_quarantined',
        message: 'Stored data was corrupted and quarantined for recovery.',
      };
      return { status: 'quarantined', notice: startupNotice };
    }

    try {
      const { state: migrated, migratedFromVersion } = migrateState(rawResult.data);
      validateStateInvariants(migrated, { today });

      if (migratedFromVersion !== null) {
        adapter.saveMigrationBackup(migratedFromVersion, rawResult.raw);
        adapter.savePrimaryState(migrated);
      }

      currentState = migrated;
      startupNotice = null;
      return { status: 'loaded', notice: null };
    } catch (err) {
      adapter.quarantineCorruptPayload(rawResult.raw, err.message);
      currentState = createInitialAppState();
      startupNotice = {
        type: 'invalid_quarantined',
        message: `Stored data failed validation (${err.message}) and was quarantined.`,
      };
      return { status: 'quarantined', notice: startupNotice };
    }
  }

  function commitMutation(mutatorFn, { saveRecovery = false, todayOverride } = {}) {
    const today = todayOverride ?? getToday();
    const draft = structuredClone(currentState);
    const result = mutatorFn(draft, today);
    draft.lastModifiedAt = new Date().toISOString();

    validateStateInvariants(draft, { today });

    if (saveRecovery) {
      adapter.saveRecoverySnapshot(currentState);
    }

    adapter.savePrimaryState(draft);
    currentState = draft;
    notify();
    return result;
  }

  function reloadFromStorage() {
    const result = init();
    notify();
    return result;
  }

  function completeOnboarding({
    onboardingDate = getToday(),
    cycleStartDay = 1,
    openingCashPaise = 0,
    openingUpiPaise = 0,
    openingSavingsPaise = 0,
    includeOpeningSpendableInBudget = true,
    protectedReservePaise,
    expectedMonthlyAllowancePaise = 0,
    monthlySavingsTargetPaise = 0,
    defaultSpendBucket = 'upi',
  }) {
    return commitMutation(
      (draft, today) => {
        if (draft.onboardingCompleted) {
          throw new Error('Onboarding has already been completed');
        }
        if (!isValidCivilDate(onboardingDate) || onboardingDate > today) {
          throw new RangeError(`Invalid onboardingDate: "${onboardingDate}"`);
        }

        const s = assertCycleStartDay(cycleStartDay);
        assertSafePaiseInt(openingCashPaise, { allowZero: true, allowNegative: false, label: 'openingCashPaise' });
        assertSafePaiseInt(openingUpiPaise, { allowZero: true, allowNegative: false, label: 'openingUpiPaise' });
        assertSafePaiseInt(openingSavingsPaise, { allowZero: true, allowNegative: false, label: 'openingSavingsPaise' });
        assertSafePaiseInt(expectedMonthlyAllowancePaise, { allowZero: true, allowNegative: false, label: 'expectedMonthlyAllowancePaise' });
        assertSafePaiseInt(monthlySavingsTargetPaise, { allowZero: true, allowNegative: false, label: 'monthlySavingsTargetPaise' });

        if (typeof includeOpeningSpendableInBudget !== 'boolean') {
          throw new TypeError('includeOpeningSpendableInBudget must be boolean');
        }

        let resolvedProtectedReserve = 0;
        if (!includeOpeningSpendableInBudget) {
          resolvedProtectedReserve = toSafePaiseNumber(
            BigInt(openingCashPaise) + BigInt(openingUpiPaise),
            'Protected opening reserve'
          );
        } else if (protectedReservePaise !== undefined) {
          assertSafePaiseInt(protectedReservePaise, {
            allowZero: true,
            allowNegative: false,
            label: 'protectedReservePaise',
          });
          resolvedProtectedReserve = protectedReservePaise;
        }

        const p0 = createInitialPeriod(onboardingDate, s);
        draft.periods[p0.periodKey] = p0;
        draft.fixedExpenseInstances[p0.periodKey] = [];
        draft.settings.cycleStartDay = s;
        draft.settings.pendingCycleStartDay = null;
        draft.settings.includeOpeningSpendableInBudget = includeOpeningSpendableInBudget;
        draft.settings.protectedReservePaise = resolvedProtectedReserve;
        draft.settings.monthlySavingsTargetPaise = monthlySavingsTargetPaise;
        draft.settings.defaultSpendBucket = defaultSpendBucket;

        draft.allowancePlan.expectedMonthlyPaise = expectedMonthlyAllowancePaise;
        draft.allowancePlan.expectedDay = s;
        draft.allowancePlan.defaultBucket = defaultSpendBucket;

        const nowIso = new Date().toISOString();
        const seeds = [
          ['cash', openingCashPaise],
          ['upi', openingUpiPaise],
          ['savings', openingSavingsPaise],
        ];

        for (const [bucket, amountPaise] of seeds) {
          if (amountPaise > 0) {
            draft.ledger.push({
              id: generateId('open'),
              type: 'adjustment',
              bucket,
              direction: 'credit',
              reason: 'opening_balance',
              amountPaise,
              effectiveDate: onboardingDate,
              periodKey: p0.periodKey,
              note: `Opening ${bucket} balance`,
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          }
        }

        draft.onboardingCompleted = true;
        return { initialPeriodKey: p0.periodKey };
      },
      { saveRecovery: false }
    );
  }

  function syncPeriodsToDate(targetDate = getToday()) {
    if (!currentState.onboardingCompleted) {
      return { changed: false, closedPeriodKeys: [], activePeriodKey: null };
    }
    const active = Object.values(currentState.periods).find((p) => p.status === 'active');
    if (!active || active.endDate >= targetDate) {
      return { changed: false, closedPeriodKeys: [], activePeriodKey: active?.periodKey ?? null };
    }
    return commitMutation(
      (draft) => advancePeriodsCarryForward(draft, targetDate),
      { saveRecovery: true, todayOverride: targetDate }
    );
  }

  function addEntry(entryInput) {
    return commitMutation((draft, today) => {
      const nowIso = new Date().toISOString();
      const entry = {
        ...structuredClone(entryInput),
        id: generateId('txn'),
        note: typeof entryInput.note === 'string' ? entryInput.note.trim().slice(0, MAX_NOTE_LENGTH) : '',
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      validateEntryMutation({ state: draft, action: 'create', entry, today });
      draft.ledger.push(entry);
      return entry;
    });
  }

  function editEntry(entryId, updates) {
    return commitMutation((draft, today) => {
      const idx = draft.ledger.findIndex((e) => e.id === entryId);
      const previousEntry = idx >= 0 ? draft.ledger[idx] : null;
      const updated = {
        ...structuredClone(previousEntry),
        ...structuredClone(updates),
        id: previousEntry?.id,
        createdAt: previousEntry?.createdAt,
        updatedAt: new Date().toISOString(),
      };
      if (typeof updated.note === 'string') {
        updated.note = updated.note.trim().slice(0, MAX_NOTE_LENGTH);
      }
      validateEntryMutation({
        state: draft,
        action: 'edit',
        entry: updated,
        previousEntry,
        today,
      });
      draft.ledger[idx] = updated;
      return updated;
    });
  }

  function deleteEntry(entryId) {
    return commitMutation((draft, today) => {
      const idx = draft.ledger.findIndex((e) => e.id === entryId);
      const previousEntry = idx >= 0 ? draft.ledger[idx] : null;
      validateEntryMutation({
        state: draft,
        action: 'delete',
        previousEntry,
        today,
      });
      draft.ledger.splice(idx, 1);
      return previousEntry;
    });
  }

  function updateSettings({
    expectedMonthlyAllowancePaise,
    monthlySavingsTargetPaise,
    protectedReservePaise,
    pendingCycleStartDay,
    defaultSpendBucket,
    showPaiseInSummary,
    rolloverMode,
  }) {
    return commitMutation((draft) => {
      if (!draft.onboardingCompleted) {
        throw new Error('Complete onboarding before updating settings');
      }
      if (expectedMonthlyAllowancePaise !== undefined) {
        assertSafePaiseInt(expectedMonthlyAllowancePaise, { allowZero: true, allowNegative: false });
        draft.allowancePlan.expectedMonthlyPaise = expectedMonthlyAllowancePaise;
      }
      if (monthlySavingsTargetPaise !== undefined) {
        assertSafePaiseInt(monthlySavingsTargetPaise, { allowZero: true, allowNegative: false });
        draft.settings.monthlySavingsTargetPaise = monthlySavingsTargetPaise;
      }
      if (protectedReservePaise !== undefined) {
        assertSafePaiseInt(protectedReservePaise, { allowZero: true, allowNegative: false });
        draft.settings.protectedReservePaise = protectedReservePaise;
      }
      if (pendingCycleStartDay !== undefined) {
        if (pendingCycleStartDay === null || pendingCycleStartDay === draft.settings.cycleStartDay) {
          draft.settings.pendingCycleStartDay = null;
        } else {
          draft.settings.pendingCycleStartDay = assertCycleStartDay(pendingCycleStartDay);
        }
      }
      if (defaultSpendBucket !== undefined) {
        if (!SPEND_BUCKETS.includes(defaultSpendBucket)) {
          throw new TypeError('Invalid defaultSpendBucket');
        }
        draft.settings.defaultSpendBucket = defaultSpendBucket;
        draft.allowancePlan.defaultBucket = defaultSpendBucket;
      }
      if (showPaiseInSummary !== undefined) {
        draft.settings.showPaiseInSummary = Boolean(showPaiseInSummary);
      }
      if (rolloverMode !== undefined) {
        if (!ROLLOVER_MODES.includes(rolloverMode)) {
          throw new TypeError('Invalid rolloverMode');
        }
        draft.settings.rolloverMode = rolloverMode;
        if (rolloverMode !== 'cap_carryover') {
          draft.settings.carryoverCapPaise = null;
        } else if (draft.settings.carryoverCapPaise === null) {
          draft.settings.carryoverCapPaise = 0;
        }
      }
    });
  }

  function exportBackup() {
    commitMutation((draft) => {
      draft.lastBackupAt = new Date().toISOString();
    });
    return exportBackupJSON(currentState);
  }

  function restoreCompleteBackup(rawJson) {
    const today = getToday();
    const validatedBackup = parseAndValidateBackup(rawJson, { today });
    validatedBackup.lastModifiedAt = new Date().toISOString();

    adapter.saveRecoverySnapshot(currentState);
    adapter.savePrimaryState(validatedBackup);
    currentState = validatedBackup;
    startupNotice = null;
    notify();
    return structuredClone(currentState);
  }

  function resetAllData() {
    const fresh = createInitialAppState();
    adapter.saveRecoverySnapshot(currentState);
    adapter.savePrimaryState(fresh);
    currentState = fresh;
    startupNotice = null;
    notify();
    return structuredClone(currentState);
  }

  return {
    init,
    reloadFromStorage,
    completeOnboarding,
    syncPeriodsToDate,
    addEntry,
    editEntry,
    deleteEntry,
    updateSettings,
    exportBackup,
    restoreCompleteBackup,
    resetAllData,
    getToday,
    getState() {
      return structuredClone(currentState);
    },
    getBalances() {
      return computeBucketBalances(currentState.ledger);
    },
    getStartupNotice() {
      return startupNotice;
    },
    getQuarantinedPayload() {
      return adapter.loadQuarantinedPayload();
    },
    getRecoverySnapshot() {
      return adapter.loadRecoverySnapshot();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
