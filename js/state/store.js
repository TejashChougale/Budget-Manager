import {
  createHistoricalDailyCapResolver,
  createPeriodLookup,
  resolveTrackingStartDate,
} from '../domain/analytics.js';
import { computeBucketBalances } from '../domain/balances.js';
import {
  EXPENSE_CATEGORIES,
  MAX_FRIEND_NAME_LENGTH,
  MAX_GOAL_NAME_LENGTH,
  MAX_NOTE_LENGTH,
  MAX_QUICK_SPEND_SHORTCUTS,
  MAX_SHORTCUT_NAME_LENGTH,
  MAX_TITLE_LENGTH,
  RECURRING_KINDS,
  RECURRING_STATE_LOCK_NAME,
  ROLLOVER_MODES,
  SCHEMA_VERSION,
  SPEND_BUCKETS,
  STORAGE_KEYS,
} from '../domain/constants.js';
import { addDays, getTodayLocal, isValidCivilDate, parseCivilDate } from '../domain/dates.js';
import {
  createInstanceFromRule,
  deriveFixedInstanceState,
  findFixedInstanceById,
  materializeRulesForPeriod,
} from '../domain/fixedExpenses.js';
import {
  computeLeftoverForGoalTransfer,
  computeTotalAllocatedGoalsPaise,
  createSavingsGoalRecord,
} from '../domain/goals.js';
import { assertSafePaiseInt, formatPaiseINR, toSafePaiseNumber } from '../domain/money.js';
import {
  advancePeriodsWithRollover,
  assertCycleStartDay,
  createInitialPeriod,
  getActivePeriod,
} from '../domain/periods.js';
import {
  ALLOWED_RECURRING_UPDATE_FIELDS,
  PROTECTED_RECURRING_FIELDS,
  buildDeterministicRecurringLedgerEntryId,
  buildDeterministicRecurringOccurrenceId,
  calculateNextRecurringDueDate,
  createRecurringOccurrenceRecord,
  createRecurringRuleRecord,
  findRecurringOccurrence,
  nextMonotonicIso,
  validateRecurringOccurrenceAction,
  validateRecurringRuleShape,
} from '../domain/recurring.js';
import { computeSafeToSpend } from '../domain/safeToSpend.js';
import { deriveSplitRecordState } from '../domain/splits.js';
import {
  sanitizeCreateEntryFields,
  validateEntryMutation,
  validateStateInvariants,
} from '../domain/validation.js';
import {
  exportBackupJSON,
  exportImportableLedgerCSV,
  exportLedgerCSV,
  parseAndValidateBackup,
  parseAndValidateCSVImport,
} from '../storage/backup.js';
import {
  createInitialAppState,
  migrateState,
  normalizeLegacyOrphanedPostedOccurrences,
} from '../storage/migrations.js';
import { createStorageAdapter, probeLocalStorage } from '../storage/storageAdapter.js';

let idCounter = 0;
const MAX_RECURRING_ID_RETRIES = 8;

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
 * @param {{
 *   storage?: Storage,
 *   getToday?: () => string,
 *   generateRecurringId?: () => string,
 *   locks?: { request: Function } | null,
 *   nowMs?: () => number,
 *   undoTtlMs?: number
 * }} [options]
 */
export function createStore(options = {}) {
  const {
    getToday = getTodayLocal,
    generateRecurringId = () => generateId('rec'),
    locks = undefined,
    nowMs = () => Date.now(),
    undoTtlMs = 7000,
  } = options && typeof options === 'object' ? options : {};

  const hasExplicitStorage =
    options && typeof options === 'object' && Object.prototype.hasOwnProperty.call(options, 'storage');
  let storage = null;
  let storageAccessError = null;
  if (hasExplicitStorage) {
    storage = options.storage ?? null;
    if (!storage) {
      storageAccessError = new Error('No storage backend available');
    }
  } else {
    const probe = probeLocalStorage();
    storage = probe.storage;
    storageAccessError = probe.error;
  }

  const adapter = storage ? createStorageAdapter(storage) : null;
  const listeners = new Set();

  let currentState = createInitialAppState();
  let startupNotice = null;
  let lastQuickSpendTap = null;
  let pendingUndo = null;
  let lastPersistedRaw = null;
  let quarantinedRawAtInit = null;
  let quarantinedPayloadFallback = null;
  let migrationPersistenceBlocked = false;
  let storageAccessBlocked = !adapter;
  let recurringLockDepth = 0;

  function generateUniqueRecurringId(existingRules, existingOccurrences = []) {
    const existingIds = new Set((existingRules || []).map((r) => r.id));
    for (const occ of existingOccurrences || []) {
      if (occ && typeof occ.ruleId === 'string') {
        existingIds.add(occ.ruleId);
      }
    }
    for (let attempt = 0; attempt < MAX_RECURRING_ID_RETRIES; attempt += 1) {
      const candidate = generateRecurringId();
      if (
        typeof candidate === 'string' &&
        candidate.trim().length > 0 &&
        candidate.length <= 100 &&
        !existingIds.has(candidate)
      ) {
        return candidate;
      }
    }
    throw new Error(
      `Unable to generate unique recurringRule id after ${MAX_RECURRING_ID_RETRIES} attempts`
    );
  }

  /**
   * Seals missing completed-day caps up to yesterday without ever overwriting
   * previously sealed past dates.
   * @param {object} draft
   * @param {string} today
   * @returns {boolean} True if any past snapshot was added
   */
  function sealMissingPastDailyCaps(draft, today) {
    if (!draft?.onboardingCompleted) return false;
    if (!draft.dailyCapSnapshots || typeof draft.dailyCapSnapshots !== 'object') {
      draft.dailyCapSnapshots = {};
    }
    let changed = false;
    const startDate = resolveTrackingStartDate(draft);
    if (startDate && startDate < today) {
      const yesterday = addDays(today, -1);
      const findPeriod = createPeriodLookup(draft);
      const capResolver = createHistoricalDailyCapResolver(draft, { findPeriod });
      for (let d = yesterday; d >= startDate; d = addDays(d, -1)) {
        if (Object.prototype.hasOwnProperty.call(draft.dailyCapSnapshots, d)) {
          continue;
        }
        const period = findPeriod(d);
        if (!period) {
          break;
        }
        const historicalCap = capResolver.getCapForDate(d, period);
        if (historicalCap !== null) {
          draft.dailyCapSnapshots[d] = historicalCap;
          changed = true;
        }
      }
    }
    return changed;
  }

  /**
   * Updates today's active cap snapshot without touching any completed past days.
   * @param {object} draft
   * @param {string} today
   * @returns {boolean}
   */
  function refreshTodayDailyCap(draft, today) {
    if (!draft?.onboardingCompleted) return false;
    if (!draft.dailyCapSnapshots || typeof draft.dailyCapSnapshots !== 'object') {
      draft.dailyCapSnapshots = {};
    }
    const todayCap = computeSafeToSpend(draft, today).dailyCapTodayPaise;
    if (draft.dailyCapSnapshots[today] !== todayCap) {
      draft.dailyCapSnapshots[today] = todayCap;
      return true;
    }
    return false;
  }

  function syncDailyCapSnapshots(draft, today) {
    const pastChanged = sealMissingPastDailyCaps(draft, today);
    const todayChanged = refreshTodayDailyCap(draft, today);
    return pastChanged || todayChanged;
  }

  function notify(meta = null) {
    const snapshot = structuredClone(currentState);
    for (const listener of listeners) {
      listener(snapshot, meta);
    }
  }

  function enterQuarantineState(rawPayload, reason, noticeType, baseMessage) {
    let quarantinePersisted = true;
    try {
      adapter.quarantineCorruptPayload(rawPayload, reason);
      quarantinedPayloadFallback = null;
    } catch {
      quarantinePersisted = false;
      quarantinedPayloadFallback = {
        quarantinedAt: new Date().toISOString(),
        reason,
        rawPayload,
      };
    }
    currentState = createInitialAppState();
    lastPersistedRaw = null;
    quarantinedRawAtInit = rawPayload;
    migrationPersistenceBlocked = false;
    startupNotice = {
      type: noticeType,
      message: quarantinePersisted
        ? baseMessage
        : `${baseMessage} Browser storage prevented saving a quarantine copy; use Download Quarantined Data now before replacing or clearing storage.`,
    };
    return { status: 'quarantined', notice: startupNotice };
  }

  function persistMigratedState(
    migrated,
    migratedFromVersion,
    rawPayload,
    { compatibilityV5 = false } = {}
  ) {
    const backupVersion = compatibilityV5 ? SCHEMA_VERSION : migratedFromVersion;
    const sourceLabel = compatibilityV5
      ? `Migrated schema v${SCHEMA_VERSION} compatibility data`
      : `Migrated from schema v${migratedFromVersion}`;
    let backupSaved = false;
    let backupKey = null;
    let primarySaved = false;
    let persistenceError = null;
    try {
      backupKey = adapter.saveMigrationBackup(backupVersion, rawPayload);
      backupSaved = true;
      lastPersistedRaw = adapter.savePrimaryState(migrated);
      primarySaved = true;
    } catch (err) {
      persistenceError = err;
    }

    currentState = migrated;
    quarantinedRawAtInit = null;
    quarantinedPayloadFallback = null;

    if (!backupSaved || !primarySaved) {
      lastPersistedRaw = rawPayload;
      migrationPersistenceBlocked = true;
      const stageLabel = !backupSaved ? 'migration backup' : 'migrated data';
      startupNotice = {
        type: 'migration_persistence_failed',
        message: `${sourceLabel} in memory, but saving the ${stageLabel} failed (${persistenceError?.message || 'storage write error'}). Original stored data is preserved and edits are locked until persistence is resolved.`,
      };
      return { persisted: false, notice: startupNotice };
    }

    if (typeof adapter.pruneMigrationBackups === 'function') {
      adapter.pruneMigrationBackups(backupKey, 3);
    }

    migrationPersistenceBlocked = false;
    startupNotice = null;
    return { persisted: true, notice: null };
  }

  function assertStorageAccessible() {
    if (!adapter || !storage) {
      throw storageAccessError || new Error('Browser storage is unavailable; cannot persist changes.');
    }
    if (storageAccessBlocked) {
      throw (
        storageAccessError ||
        new Error('Browser storage read failed; cannot persist changes until storage is accessible.')
      );
    }
  }

  function assertMigrationPersistenceUnblocked() {
    if (migrationPersistenceBlocked) {
      throw new Error(
        'Cannot modify data because migration persistence failed; original stored data is preserved until persistence is resolved.'
      );
    }
  }

  function prepareLoadedStorageState(rawData) {
    const migrationResult = migrateState(rawData);
    let migrated = migrationResult.state;
    const migratedFromVersion = migrationResult.migratedFromVersion;
    let compatNormalizedCount = 0;
    if (migratedFromVersion === null) {
      const compatResult = normalizeLegacyOrphanedPostedOccurrences(migrated);
      migrated = compatResult.state;
      compatNormalizedCount = compatResult.normalizedCount;
    }
    const compatibilityV5 = migratedFromVersion === null && compatNormalizedCount > 0;
    return {
      migrated,
      migratedFromVersion,
      compatibilityV5,
      needsPersistence: migratedFromVersion !== null || compatibilityV5,
    };
  }

  function init() {
    pendingUndo = null;
    const today = getToday();
    if (!adapter) {
      currentState = createInitialAppState();
      lastPersistedRaw = null;
      quarantinedRawAtInit = null;
      quarantinedPayloadFallback = null;
      migrationPersistenceBlocked = false;
      storageAccessBlocked = true;
      startupNotice = {
        type: 'storage_unavailable',
        message: `Browser storage is unavailable (${storageAccessError?.message || 'SecurityError'}). Changes cannot be saved until storage access is enabled.`,
      };
      return { status: 'storage_unavailable', notice: startupNotice };
    }

    const rawResult = adapter.loadPrimaryRaw();

    if (rawResult.status === 'error') {
      currentState = createInitialAppState();
      lastPersistedRaw = null;
      quarantinedRawAtInit = null;
      quarantinedPayloadFallback = null;
      migrationPersistenceBlocked = false;
      storageAccessBlocked = true;
      storageAccessError = rawResult.error;
      startupNotice = {
        type: 'storage_unavailable',
        message: `Unable to access browser storage (${rawResult.error?.message || 'SecurityError'}). Changes cannot be saved until storage permissions allow reading saved data.`,
      };
      return { status: 'storage_unavailable', notice: startupNotice };
    }

    storageAccessBlocked = false;
    storageAccessError = null;

    if (rawResult.status === 'empty') {
      currentState = createInitialAppState();
      lastPersistedRaw = null;
      quarantinedRawAtInit = null;
      quarantinedPayloadFallback = null;
      migrationPersistenceBlocked = false;
      startupNotice = null;
      return { status: 'fresh', notice: null };
    }

    if (rawResult.status === 'corrupt') {
      return enterQuarantineState(
        rawResult.raw,
        rawResult.error.message,
        'corrupt_quarantined',
        'Stored data was corrupted and quarantined for recovery.'
      );
    }

    let migrated;
    let migratedFromVersion;
    let compatibilityV5;
    let needsPersistence;
    let sealedOnInit;
    try {
      const prepared = prepareLoadedStorageState(rawResult.data);
      migrated = prepared.migrated;
      migratedFromVersion = prepared.migratedFromVersion;
      compatibilityV5 = prepared.compatibilityV5;
      needsPersistence = prepared.needsPersistence;
      sealedOnInit = syncDailyCapSnapshots(migrated, today);
      validateStateInvariants(migrated, { today });
    } catch (err) {
      return enterQuarantineState(
        rawResult.raw,
        err.message,
        'invalid_quarantined',
        `Stored data failed validation (${err.message}) and was quarantined.`
      );
    }

    if (needsPersistence) {
      const { persisted, notice } = persistMigratedState(
        migrated,
        migratedFromVersion,
        rawResult.raw,
        { compatibilityV5 }
      );
      return persisted
        ? { status: 'loaded', notice: null }
        : { status: 'loaded_persistence_warning', notice };
    }

    if (sealedOnInit) {
      try {
        lastPersistedRaw = adapter.savePrimaryState(migrated);
      } catch (err) {
        currentState = migrated;
        lastPersistedRaw = rawResult.raw;
        quarantinedRawAtInit = null;
        quarantinedPayloadFallback = null;
        migrationPersistenceBlocked = false;
        startupNotice = {
          type: 'persistence_warning',
          message: `Loaded stored data, but daily cap snapshot persistence failed (${err?.message || 'storage write error'}). Original stored data remains intact.`,
        };
        return { status: 'loaded_persistence_warning', notice: startupNotice };
      }
    } else {
      lastPersistedRaw = rawResult.raw;
    }

    currentState = migrated;
    quarantinedRawAtInit = null;
    quarantinedPayloadFallback = null;
    migrationPersistenceBlocked = false;
    startupNotice = null;
    return { status: 'loaded', notice: null };
  }

  function syncFromExternalStorageIfChanged() {
    assertStorageAccessible();
    const rawResult = adapter.loadPrimaryRaw();
    if (rawResult.status === 'error') {
      throw rawResult.error;
    }
    if (rawResult.status === 'empty') {
      return false;
    }
    if (quarantinedRawAtInit !== null && rawResult.raw === quarantinedRawAtInit) {
      return false;
    }
    if (rawResult.status === 'corrupt') {
      throw new Error(
        `Persisted state is corrupted (${rawResult.error.message}); refusing mutation over corrupt persisted state`
      );
    }
    if (rawResult.raw === lastPersistedRaw) {
      return false;
    }
    const today = getToday();
    const {
      migrated,
      migratedFromVersion,
      compatibilityV5,
      needsPersistence,
    } = prepareLoadedStorageState(rawResult.data);
    if (needsPersistence) {
      syncDailyCapSnapshots(migrated, today);
    }
    validateStateInvariants(migrated, { today });
    if (needsPersistence) {
      persistMigratedState(migrated, migratedFromVersion, rawResult.raw, { compatibilityV5 });
      notify({ reason: 'reload' });
      return true;
    }
    currentState = migrated;
    lastPersistedRaw = rawResult.raw;
    pendingUndo = null;
    quarantinedRawAtInit = null;
    quarantinedPayloadFallback = null;
    migrationPersistenceBlocked = false;
    startupNotice = null;
    notify({ reason: 'reload' });
    return true;
  }

  function getRecurringLocksApi() {
    if (locks !== undefined) {
      if (locks === null) {
        return null;
      }
      if (typeof locks.request === 'function') {
        return locks;
      }
      throw new TypeError('locks option must be null or expose request(name, callback)');
    }
    if (
      typeof globalThis.navigator !== 'undefined' &&
      globalThis.navigator?.locks &&
      typeof globalThis.navigator.locks.request === 'function'
    ) {
      return globalThis.navigator.locks;
    }
    return null;
  }

  function getRecurringCoordinationCapabilities() {
    const webLocksSupported = getRecurringLocksApi() !== null;
    // localStorage is synchronous single-key storage and does NOT provide atomic compare-and-swap (CAS).
    // Safe multi-tab coordination for recurring processing requires Web Locks; when unavailable,
    // recurring confirmation and skipping are disabled rather than running uncoordinated writes.
    return {
      webLocksSupported,
      recurringProcessingEnabled: webLocksSupported,
      localStorageAtomicCAS: false,
      lockName: RECURRING_STATE_LOCK_NAME,
      fallbackPolicy: 'disable_when_web_locks_unavailable',
    };
  }

  function createConcurrentWriteError(message) {
    const conflictErr = new Error(message);
    conflictErr.code = 'CONCURRENT_STORAGE_WRITE';
    return conflictErr;
  }

  function hasExternalStorageDiverged(expectedPreWriteRaw, latestPrimaryRaw) {
    const isReplacingStartupQuarantine =
      expectedPreWriteRaw === null &&
      quarantinedRawAtInit !== null &&
      latestPrimaryRaw === quarantinedRawAtInit;
    return latestPrimaryRaw !== expectedPreWriteRaw && !isReplacingStartupQuarantine;
  }

  async function runWithGlobalRecurringLock(taskFn) {
    const locksApi = getRecurringLocksApi();
    if (!locksApi) {
      throw new Error(
        'Recurring occurrence processing is disabled because the Web Locks API is unavailable; multi-tab safety cannot be guaranteed with localStorage alone.'
      );
    }
    const maxConflictRetries = 3;
    return locksApi.request(RECURRING_STATE_LOCK_NAME, async () => {
      recurringLockDepth += 1;
      try {
        for (let attempt = 0; attempt < maxConflictRetries; attempt += 1) {
          syncFromExternalStorageIfChanged();
          try {
            return taskFn();
          } catch (err) {
            if (err?.code === 'CONCURRENT_STORAGE_WRITE' && attempt + 1 < maxConflictRetries) {
              continue;
            }
            throw err;
          }
        }
        throw new Error(
          'Recurring occurrence operation aborted after repeated concurrent storage updates'
        );
      } finally {
        recurringLockDepth -= 1;
      }
    });
  }

  /**
   * Coordinates store-wide destructive operations (backup restore / reset) with the shared
   * global Web Lock (`RECURRING_STATE_LOCK_NAME`) when available. Preserves restore/reset
   * functionality when Web Locks are unavailable while keeping same-tab re-entrancy guards
   * and external-storage conflict detection active in every path.
   *
   * Note: When Web Locks are unavailable (`locks: null`), localStorage provides no cross-process
   * atomic CAS; synchronous `getItem()` -> `setItem()` checks catch prior external writes cleanly
   * but retain an unavoidable browser microsecond TOCTOU window across processes.
   */
  async function runWithOptionalGlobalLock(taskFn) {
    if (recurringLockDepth > 0) {
      throw new Error(
        'Cannot execute restore or reset while this store holds the recurring Web Lock'
      );
    }
    const locksApi = getRecurringLocksApi();
    if (!locksApi) {
      return taskFn();
    }
    return locksApi.request(RECURRING_STATE_LOCK_NAME, async () => {
      recurringLockDepth += 1;
      try {
        return await taskFn();
      } finally {
        recurringLockDepth -= 1;
      }
    });
  }

  function commitMutation(
    mutatorFn,
    {
      saveRecovery = false,
      todayOverride,
      allowDuringRecurringLock = false,
      onPersistenceError = null,
    } = {}
  ) {
    if (recurringLockDepth > 0 && !allowDuringRecurringLock) {
      throw new Error(
        'Cannot execute an uncoordinated store mutation while this store holds the recurring Web Lock'
      );
    }
    assertStorageAccessible();
    assertMigrationPersistenceUnblocked();

    syncFromExternalStorageIfChanged();
    assertMigrationPersistenceUnblocked();
    const expectedPreWriteRaw = lastPersistedRaw;

    const today = todayOverride ?? getToday();
    const draft = structuredClone(currentState);
    const wasOnboarded = Boolean(draft.onboardingCompleted);

    // Seal any unsealed completed days (< today) BEFORE applying the new mutation
    if (wasOnboarded) {
      sealMissingPastDailyCaps(draft, today);
    }

    const result = mutatorFn(draft, today);
    draft.lastModifiedAt = new Date().toISOString();

    if (!wasOnboarded && draft.onboardingCompleted) {
      sealMissingPastDailyCaps(draft, today);
    }
    refreshTodayDailyCap(draft, today);

    validateStateInvariants(draft, { today });

    const latestPrimaryRaw = storage.getItem(STORAGE_KEYS.PRIMARY);
    if (hasExternalStorageDiverged(expectedPreWriteRaw, latestPrimaryRaw)) {
      throw createConcurrentWriteError(
        'Concurrent state write detected in storage during mutation; aborting to prevent data loss'
      );
    }

    const prevCommitted = currentState;
    let savedRaw;
    try {
      savedRaw = adapter.savePrimaryState(draft);
    } catch (err) {
      if (typeof onPersistenceError === 'function') {
        return onPersistenceError(err);
      }
      throw err;
    }
    const shouldSaveRecovery =
      typeof saveRecovery === 'function' ? Boolean(saveRecovery(result, draft)) : Boolean(saveRecovery);
    if (shouldSaveRecovery) {
      try {
        adapter.saveRecoverySnapshot(prevCommitted);
      } catch {
        // Primary state already committed atomically; non-fatal recovery write failure must not diverge state
      }
    }

    currentState = draft;
    lastPersistedRaw = savedRaw;
    quarantinedRawAtInit = null;
    quarantinedPayloadFallback = null;
    startupNotice = null;
    notify({ reason: 'mutation' });
    return result;
  }

  function reloadFromStorage() {
    const result = init();
    notify({ reason: 'reload' });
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
    rolloverMode = 'carry_forward',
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

        if (!ROLLOVER_MODES.includes(rolloverMode)) {
          throw new TypeError('Invalid rolloverMode');
        }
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
        draft.settings.rolloverMode = rolloverMode;
        draft.settings.carryoverCapPaise = rolloverMode === 'cap_carryover' ? 0 : null;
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
        draft.onboardingDate = onboardingDate;
        return { initialPeriodKey: p0.periodKey };
      },
      { saveRecovery: false }
    );
  }

  function advanceExpiredPeriodDraft(draft, targetDate, closedAtIso = new Date().toISOString()) {
    const activePeriod = getActivePeriod(draft);
    if (!activePeriod || activePeriod.endDate >= targetDate) {
      return { changed: false, closedPeriodKeys: [], activePeriod };
    }
    const rollover = advancePeriodsWithRollover(draft, targetDate, closedAtIso);
    sealMissingPastDailyCaps(draft, targetDate);
    const nextActivePeriod = getActivePeriod(draft);
    if (!nextActivePeriod) {
      throw new Error('No active period available');
    }
    return {
      changed: Boolean(rollover.changed),
      closedPeriodKeys: rollover.closedPeriodKeys,
      activePeriod: nextActivePeriod,
    };
  }

  function syncPeriodsToDate(targetDate = getToday()) {
    if (!currentState.onboardingCompleted || migrationPersistenceBlocked || storageAccessBlocked || !adapter) {
      return {
        changed: false,
        closedPeriodKeys: [],
        activePeriodKey: currentState.onboardingCompleted ? getActivePeriod(currentState)?.periodKey ?? null : null,
      };
    }
    const active = getActivePeriod(currentState);
    if (!active || active.endDate >= targetDate) {
      return { changed: false, closedPeriodKeys: [], activePeriodKey: active?.periodKey ?? null };
    }
    const hasStartupPersistenceWarning = startupNotice?.type === 'persistence_warning';
    return commitMutation(
      (draft) => {
        const syncRes = advanceExpiredPeriodDraft(draft, targetDate);
        return {
          changed: syncRes.changed,
          closedPeriodKeys: syncRes.closedPeriodKeys,
          activePeriodKey: syncRes.activePeriod?.periodKey ?? null,
        };
      },
      {
        saveRecovery: true,
        todayOverride: targetDate,
        onPersistenceError: hasStartupPersistenceWarning
          ? (err) => {
              startupNotice = {
                type: 'persistence_warning',
                message: `Loaded stored data, but daily cap snapshot and period rollover persistence failed (${err?.message || 'storage write error'}). Original stored data remains intact.`,
              };
              notify({ reason: 'persistence_warning' });
              return {
                changed: false,
                closedPeriodKeys: [],
                activePeriodKey: active?.periodKey ?? null,
              };
            }
          : null,
      }
    );
  }

  /**
   * Centralized logTransaction() service supporting income, allowance, expense
   * (with optional Lent / Split with Friend), transfers, fixed bill payments, and refunds.
   */
  function logTransaction(input, { syncExpiredPeriod = false } = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new TypeError('Transaction input must be an object');
    }
    let didAdvancePeriod = false;
    return commitMutation(
      (draft, today) => {
        const nowIso = new Date().toISOString();
        let activePeriod = getActivePeriod(draft);
        if (!activePeriod) {
          throw new Error('No active period available');
        }

        const { split, ...rawEntryFields } = structuredClone(input);
        const entryFields = sanitizeCreateEntryFields(rawEntryFields);
        const effectiveDate = entryFields.effectiveDate || today;

        if (
          syncExpiredPeriod &&
          !entryFields.periodKey &&
          activePeriod.endDate < today &&
          isValidCivilDate(effectiveDate) &&
          effectiveDate > activePeriod.endDate &&
          effectiveDate <= today
        ) {
          const syncResult = advanceExpiredPeriodDraft(draft, today, nowIso);
          didAdvancePeriod = syncResult.changed;
          activePeriod = syncResult.activePeriod;
        }

        const entry = {
          ...entryFields,
          id: generateId('txn'),
          periodKey: entryFields.periodKey || activePeriod.periodKey,
          effectiveDate,
          note:
            typeof entryFields.note === 'string'
              ? entryFields.note.trim().slice(0, MAX_NOTE_LENGTH)
              : '',
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        if (entry.type === 'fixed_expense') {
          const inst = findFixedInstanceById(draft, entry.instanceId);
          if (!inst) {
            throw new Error('Target fixed bill instance not found');
          }
          inst.isSkipped = false;
          inst.manualSettlement = null;
          if (entry.settleOnPayment === undefined) {
            entry.settleOnPayment = false;
          }
        }

        validateEntryMutation({ state: draft, action: 'create', entry, today });
        draft.ledger.push(entry);

        let createdSplit = null;
        if (split && entry.type === 'expense') {
          const friendName =
            typeof split.friendName === 'string' ? split.friendName.trim() : '';
          if (!friendName || friendName.length > MAX_FRIEND_NAME_LENGTH) {
            throw new TypeError(`Friend name is required (max ${MAX_FRIEND_NAME_LENGTH} chars)`);
          }
          assertSafePaiseInt(split.owedPaise, {
            allowZero: false,
            allowNegative: false,
            label: 'split.owedPaise',
          });
          if (split.owedPaise > entry.amountPaise) {
            throw new RangeError('Amount owed by friend cannot exceed total expense amount');
          }
          createdSplit = {
            id: generateId('split'),
            sourceEntryId: entry.id,
            friendName,
            owedPaise: split.owedPaise,
            effectiveDate: entry.effectiveDate,
            createdAt: nowIso,
          };
          draft.splitRecords.push(createdSplit);
        }

        return { entry, split: createdSplit };
      },
      { saveRecovery: () => didAdvancePeriod }
    );
  }

  function addEntry(entryInput) {
    return logTransaction(entryInput).entry;
  }

  function editEntry(entryId, updates) {
    if (typeof updates !== 'object' || updates === null || Array.isArray(updates)) {
      throw new TypeError('Edit updates must be an object');
    }

    return commitMutation((draft, today) => {
      const idx = draft.ledger.findIndex((e) => e.id === entryId);
      const previousEntry = idx >= 0 ? draft.ledger[idx] : null;
      if (!previousEntry) {
        throw new Error('Target entry does not exist');
      }

      const { split: splitUpdate, ...entryUpdates } = structuredClone(updates);
      const nowIso = new Date().toISOString();

      const nextType =
        entryUpdates.type !== undefined ? entryUpdates.type : previousEntry.type;
      const isIncomeAllowanceSwitch =
        (previousEntry.type === 'income' && nextType === 'allowance') ||
        (previousEntry.type === 'allowance' && nextType === 'income');

      if (nextType !== previousEntry.type && !isIncomeAllowanceSwitch) {
        throw new TypeError(
          `Cannot change transaction type from "${previousEntry.type}" to "${nextType}"`
        );
      }

      if (previousEntry.type === 'adjustment') {
        if (entryUpdates.reason !== undefined && entryUpdates.reason !== previousEntry.reason) {
          throw new TypeError('Adjustment subtype cannot be changed');
        }
        if (entryUpdates.direction !== undefined && entryUpdates.direction !== previousEntry.direction) {
          throw new TypeError('Adjustment direction cannot be changed');
        }
      }

      if (previousEntry.type === 'fixed_expense') {
        if (
          entryUpdates.instanceId !== undefined &&
          entryUpdates.instanceId !== previousEntry.instanceId
        ) {
          throw new Error('Cannot change fixed bill instance link after creation');
        }
        const inst = findFixedInstanceById(draft, previousEntry.instanceId);
        if (inst && entryUpdates.category !== undefined && entryUpdates.category !== inst.category) {
          throw new Error('Cannot change category of a fixed bill payment');
        }
      }

      const updated = {
        ...structuredClone(previousEntry),
        ...entryUpdates,
        id: previousEntry.id,
        type: nextType,
        createdAt: previousEntry.createdAt,
        updatedAt: nowIso,
      };

      const hasPrevRecurringMeta =
        typeof previousEntry.recurringRuleId === 'string' &&
        typeof previousEntry.recurringScheduledDate === 'string' &&
        RECURRING_KINDS.includes(previousEntry.type);
      if (hasPrevRecurringMeta) {
        updated.recurringRuleId = previousEntry.recurringRuleId;
        updated.recurringScheduledDate = previousEntry.recurringScheduledDate;
      } else {
        delete updated.recurringRuleId;
        delete updated.recurringScheduledDate;
      }
      if (previousEntry.goalId !== undefined) {
        updated.goalId = previousEntry.goalId;
      } else {
        delete updated.goalId;
      }
      if (previousEntry.type === 'fixed_expense') {
        updated.instanceId = previousEntry.instanceId;
      }
      if (previousEntry.type === 'refund') {
        updated.relatedEntryId = previousEntry.relatedEntryId;
        updated.splitId = previousEntry.splitId;
      }
      if (previousEntry.type === 'adjustment') {
        updated.reason = previousEntry.reason;
        updated.direction = previousEntry.direction;
        delete updated.category;
        delete updated.source;
      }

      if (updated.type === 'allowance') {
        delete updated.source;
        delete updated.category;
      } else if (updated.type === 'income') {
        delete updated.category;
      } else if (updated.type === 'expense') {
        delete updated.source;
      } else if (updated.type === 'transfer') {
        delete updated.category;
        delete updated.source;
        if (
          (entryUpdates.fromBucket !== undefined || entryUpdates.toBucket !== undefined) &&
          entryUpdates.transferKind === undefined &&
          updated.fromBucket !== updated.toBucket
        ) {
          if (updated.toBucket === 'savings') updated.transferKind = 'save';
          else if (updated.fromBucket === 'savings') updated.transferKind = 'withdraw_savings';
          else updated.transferKind = 'internal';
        }
        if (updated.transferKind !== 'save' && updated.transferKind !== 'withdraw_savings') {
          delete updated.goalId;
        }
      }

      if (typeof updated.note === 'string') {
        updated.note = updated.note.trim().slice(0, MAX_NOTE_LENGTH);
      }

      if (updated.type === 'refund') {
        if (updated.relatedEntryId === null) {
          updated.relatedEffectiveDate = null;
          if (entryUpdates.confirmCrossBucket === undefined) {
            updated.confirmCrossBucket = false;
          }
        } else {
          const orig = draft.ledger.find((e) => e.id === updated.relatedEntryId);
          if (!orig || (orig.type !== 'expense' && orig.type !== 'fixed_expense')) {
            throw new Error('Linked original transaction does not exist');
          }
          if (entryUpdates.category !== undefined && entryUpdates.category !== orig.category) {
            throw new Error(
              'Cannot change category of a linked refund or repayment; it must match the original transaction'
            );
          }
          updated.category = orig.category;
          updated.relatedEffectiveDate = orig.effectiveDate;
          if (updated.effectiveDate < orig.effectiveDate) {
            throw new RangeError(
              `Refund or repayment date (${updated.effectiveDate}) cannot precede original transaction date (${orig.effectiveDate})`
            );
          }
          if (updated.bucket !== orig.bucket && updated.confirmCrossBucket !== true) {
            throw new Error(
              'Cross-wallet refund or repayment requires cross-bucket confirmation'
            );
          }
          if (updated.bucket === orig.bucket && entryUpdates.confirmCrossBucket === undefined) {
            updated.confirmCrossBucket = false;
          }
        }
      }

      validateEntryMutation({
        state: draft,
        action: 'edit',
        entry: updated,
        previousEntry,
        today,
      });

      const linkedRefunds =
        previousEntry.type === 'expense' || previousEntry.type === 'fixed_expense'
          ? draft.ledger.filter((e) => e.type === 'refund' && e.relatedEntryId === entryId)
          : [];

      if (linkedRefunds.length > 0) {
        if (updated.category !== previousEntry.category) {
          throw new Error(
            'Cannot change category for a transaction that already has linked refunds or repayments'
          );
        }

        let linkedRefundSumBig = 0n;
        for (const r of linkedRefunds) {
          linkedRefundSumBig += BigInt(r.amountPaise);
          if (r.effectiveDate < updated.effectiveDate) {
            throw new RangeError(
              `Cannot set date to ${updated.effectiveDate}: linked refund/repayment on ${r.effectiveDate} cannot precede it`
            );
          }
        }

        if (BigInt(updated.amountPaise) < linkedRefundSumBig) {
          throw new RangeError(
            `Amount cannot be less than linked refunds/repayments (${formatPaiseINR(toSafePaiseNumber(linkedRefundSumBig, 'Linked refunds'))})`
          );
        }

        for (const r of linkedRefunds) {
          let touched = false;
          if (
            updated.effectiveDate !== previousEntry.effectiveDate &&
            r.relatedEffectiveDate !== updated.effectiveDate
          ) {
            r.relatedEffectiveDate = updated.effectiveDate;
            touched = true;
          }
          const expectedCrossBucket = r.bucket !== updated.bucket;
          if (updated.bucket !== previousEntry.bucket && r.confirmCrossBucket !== expectedCrossBucket) {
            r.confirmCrossBucket = expectedCrossBucket;
            touched = true;
          }
          if (touched) {
            r.updatedAt = nowIso;
          }
        }
      }

      // Check split updates and repayment bounds before mutating draft
      const splitIdx = draft.splitRecords.findIndex((s) => s.sourceEntryId === entryId);
      const existingSplit = splitIdx >= 0 ? draft.splitRecords[splitIdx] : null;
      const derivedSplit = existingSplit
        ? deriveSplitRecordState(existingSplit, draft.ledger)
        : null;

      if (splitIdx >= 0 && updated.type !== 'expense') {
        throw new Error('Cannot change type of an expense that has an attached split record');
      }

      if (splitUpdate !== undefined && updated.type === 'expense') {
        if (splitUpdate === null && existingSplit) {
          if (derivedSplit.repaidPaise > 0) {
            throw new Error('Cannot remove split after repayments have been logged');
          }
          draft.splitRecords.splice(splitIdx, 1);
        } else if (splitUpdate !== null) {
          const friendName =
            typeof splitUpdate.friendName === 'string' ? splitUpdate.friendName.trim() : '';
          if (!friendName || friendName.length > MAX_FRIEND_NAME_LENGTH) {
            throw new TypeError(`Friend name is required (max ${MAX_FRIEND_NAME_LENGTH} chars)`);
          }
          assertSafePaiseInt(splitUpdate.owedPaise, {
            allowZero: false,
            allowNegative: false,
            label: 'split.owedPaise',
          });
          if (splitUpdate.owedPaise > updated.amountPaise) {
            throw new RangeError('Amount owed by friend cannot exceed total expense amount');
          }
          if (derivedSplit && splitUpdate.owedPaise < derivedSplit.repaidPaise) {
            throw new RangeError(
              `Amount owed cannot be less than already repaid amount (${formatPaiseINR(derivedSplit.repaidPaise)})`
            );
          }
          if (existingSplit) {
            existingSplit.friendName = friendName;
            existingSplit.owedPaise = splitUpdate.owedPaise;
            existingSplit.effectiveDate = updated.effectiveDate;
          } else {
            draft.splitRecords.push({
              id: generateId('split'),
              sourceEntryId: updated.id,
              friendName,
              owedPaise: splitUpdate.owedPaise,
              effectiveDate: updated.effectiveDate,
              createdAt: nowIso,
            });
          }
        }
      } else if (existingSplit) {
        if (existingSplit.owedPaise > updated.amountPaise) {
          throw new RangeError(
            `Total expense amount cannot be less than the split amount owed (${formatPaiseINR(existingSplit.owedPaise)})`
          );
        }
        existingSplit.effectiveDate = updated.effectiveDate;
      }

      if (typeof previousEntry.goalId === 'string') {
        const prevGoalContribBig = getGoalTransferSignedDeltaBigInt(previousEntry);
        const nextGoalContribBig = getGoalTransferSignedDeltaBigInt(updated);
        reconcileLinkedGoalProgress(
          draft,
          previousEntry.goalId,
          nextGoalContribBig - prevGoalContribBig,
          'update transfer'
        );
      }

      draft.ledger[idx] = updated;
      return updated;
    });
  }

  function getGoalTransferSignedDeltaBigInt(entry) {
    if (!entry || entry.type !== 'transfer') return 0n;
    if (entry.transferKind === 'save') return BigInt(entry.amountPaise);
    if (entry.transferKind === 'withdraw_savings') return -BigInt(entry.amountPaise);
    return 0n;
  }

  function reconcileLinkedGoalProgress(draft, goalId, goalDeltaBig, actionLabel) {
    if (typeof goalId !== 'string' || goalDeltaBig === 0n) return;
    const goal = (draft.savingsGoals || []).find((g) => g.id === goalId);
    if (!goal) return;
    const nextSavedBig = BigInt(goal.savedPaise) + goalDeltaBig;
    if (nextSavedBig < 0n) {
      throw new RangeError(
        `Cannot ${actionLabel}: savings goal "${goal.name}" only has ${formatPaiseINR(goal.savedPaise)} saved`
      );
    }
    goal.savedPaise = toSafePaiseNumber(nextSavedBig, 'Goal saved amount');
  }

  function deleteEntry(entryId) {
    let deletedCapture = null;
    const previousEntry = commitMutation((draft, today) => {
      const idx = draft.ledger.findIndex((e) => e.id === entryId);
      const targetEntry = idx >= 0 ? draft.ledger[idx] : null;
      validateEntryMutation({
        state: draft,
        action: 'delete',
        previousEntry: targetEntry,
        today,
      });

      if (typeof targetEntry.goalId === 'string') {
        reconcileLinkedGoalProgress(
          draft,
          targetEntry.goalId,
          -getGoalTransferSignedDeltaBigInt(targetEntry),
          'delete transfer'
        );
      }

      let tombstonedOccurrenceId = null;
      if (Array.isArray(draft.recurringOccurrences)) {
        for (const occ of draft.recurringOccurrences) {
          if (occ && occ.status === 'posted' && occ.ledgerEntryId === targetEntry.id) {
            occ.status = 'deleted';
            occ.ledgerEntryId = null;
            tombstonedOccurrenceId = occ.id;
          }
        }
      }

      draft.ledger.splice(idx, 1);

      // Remove un-repaid split record attached to deleted expense
      let removedSplit = null;
      const splitIdx = draft.splitRecords.findIndex((s) => s.sourceEntryId === entryId);
      if (splitIdx >= 0) {
        removedSplit = draft.splitRecords[splitIdx];
        draft.splitRecords.splice(splitIdx, 1);
      }

      deletedCapture = {
        previousEntry: structuredClone(targetEntry),
        removedSplit: removedSplit ? structuredClone(removedSplit) : null,
        tombstonedOccurrenceId,
        deletedOnDate: today,
      };
      return targetEntry;
    });

    pendingUndo = {
      undoId: generateId('undo'),
      entry: deletedCapture.previousEntry,
      split: deletedCapture.removedSplit,
      tombstonedOccurrenceId: deletedCapture.tombstonedOccurrenceId,
      deletedOnDate: deletedCapture.deletedOnDate,
      expectedPersistedRaw: lastPersistedRaw,
      expiresAtMs: nowMs() + undoTtlMs,
    };
    return previousEntry;
  }

  function getPendingUndoMeta() {
    if (!pendingUndo) return null;
    if (
      nowMs() > pendingUndo.expiresAtMs ||
      getToday() !== pendingUndo.deletedOnDate ||
      lastPersistedRaw !== pendingUndo.expectedPersistedRaw
    ) {
      pendingUndo = null;
      return null;
    }
    return {
      undoId: pendingUndo.undoId,
      entryId: pendingUndo.entry.id,
      type: pendingUndo.entry.type,
      amountPaise: pendingUndo.entry.amountPaise,
      expiresAtMs: pendingUndo.expiresAtMs,
    };
  }

  function undoDelete(undoId) {
    if (typeof undoId !== 'string' || !pendingUndo || pendingUndo.undoId !== undoId) {
      throw new Error('This undo option has expired or been replaced.');
    }
    if (nowMs() > pendingUndo.expiresAtMs || getToday() !== pendingUndo.deletedOnDate) {
      pendingUndo = null;
      throw new Error('Undo window has expired.');
    }

    const undoSlot = pendingUndo;
    const restoredEntry = commitMutation((draft, today) => {
      if (lastPersistedRaw !== undoSlot.expectedPersistedRaw) {
        pendingUndo = null;
        throw createConcurrentWriteError(
          'Cannot undo deletion because data changed after the transaction was deleted.'
        );
      }

      const entryToRestore = structuredClone(undoSlot.entry);
      if (draft.ledger.some((e) => e.id === entryToRestore.id)) {
        throw new Error('Transaction has already been restored.');
      }
      if (
        undoSlot.split &&
        draft.splitRecords.some(
          (s) => s.id === undoSlot.split.id || s.sourceEntryId === entryToRestore.id
        )
      ) {
        throw new Error('Split record already exists for this transaction.');
      }

      const targetPeriod = draft.periods?.[entryToRestore.periodKey];
      if (!targetPeriod || targetPeriod.status !== 'active') {
        throw new Error('Cannot undo deletion because its budget period is no longer active.');
      }

      if (typeof entryToRestore.goalId === 'string') {
        reconcileLinkedGoalProgress(
          draft,
          entryToRestore.goalId,
          getGoalTransferSignedDeltaBigInt(entryToRestore),
          'undo delete transfer'
        );
      }

      if (undoSlot.tombstonedOccurrenceId !== null || entryToRestore.recurringRuleId !== undefined) {
        const occ = (draft.recurringOccurrences || []).find((o) =>
          undoSlot.tombstonedOccurrenceId
            ? o.id === undoSlot.tombstonedOccurrenceId
            : o.ruleId === entryToRestore.recurringRuleId &&
              o.scheduledDate === entryToRestore.recurringScheduledDate
        );
        if (
          !occ ||
          occ.status !== 'deleted' ||
          occ.ledgerEntryId !== null ||
          occ.ruleId !== entryToRestore.recurringRuleId ||
          occ.scheduledDate !== entryToRestore.recurringScheduledDate
        ) {
          throw new Error(
            'Cannot restore recurring transaction because its occurrence record has changed.'
          );
        }
        occ.status = 'posted';
        occ.ledgerEntryId = entryToRestore.id;
      }

      if (entryToRestore.type === 'fixed_expense' && entryToRestore.fixedInstanceId) {
        const instList = draft.fixedExpenseInstances?.[entryToRestore.periodKey] || [];
        const inst = instList.find((i) => i.instanceId === entryToRestore.fixedInstanceId);
        if (!inst || inst.isSkipped || inst.isCarriedOver) {
          throw new Error('Cannot restore fixed bill payment because the bill instance changed.');
        }
      }

      if (entryToRestore.type === 'refund' && entryToRestore.relatedEntryId) {
        const orig = draft.ledger.find((e) => e.id === entryToRestore.relatedEntryId);
        if (
          !orig ||
          orig.effectiveDate !== entryToRestore.relatedEffectiveDate ||
          orig.category !== entryToRestore.category
        ) {
          throw new Error('Cannot restore linked refund because its original expense changed.');
        }
      }

      if (
        entryToRestore.splitId &&
        !(draft.splitRecords || []).some((s) => s.id === entryToRestore.splitId)
      ) {
        throw new Error('Cannot restore split-linked entry because its split record is missing.');
      }

      draft.ledger.push(entryToRestore);
      if (undoSlot.split) {
        draft.splitRecords.push(structuredClone(undoSlot.split));
      }
      return entryToRestore;
    });

    pendingUndo = null;
    return { restored: true, entry: restoredEntry };
  }

  /**
   * Adds a recurring FixedExpenseRule and materializes it in the active period.
   */
  function addFixedRule({ title, defaultAmountPaise, category, preferredBucket, dueDay }) {
    return commitMutation((draft) => {
      if (!draft.onboardingCompleted) {
        throw new Error('Complete onboarding first');
      }
      const cleanTitle = typeof title === 'string' ? title.trim() : '';
      if (!cleanTitle || cleanTitle.length > MAX_TITLE_LENGTH) {
        throw new TypeError(`Bill title is required (max ${MAX_TITLE_LENGTH} chars)`);
      }
      assertSafePaiseInt(defaultAmountPaise, { allowZero: false, allowNegative: false });
      if (!EXPENSE_CATEGORIES.includes(category)) throw new TypeError('Invalid category');
      if (!SPEND_BUCKETS.includes(preferredBucket)) throw new TypeError('Invalid preferredBucket');
      const validDueDay = assertCycleStartDay(dueDay);

      const rule = {
        id: generateId('fxr'),
        title: cleanTitle,
        defaultAmountPaise,
        category,
        preferredBucket,
        dueDay: validDueDay,
        isActive: true,
        createdAt: new Date().toISOString(),
      };

      draft.fixedExpenseRules.push(rule);
      const active = getActivePeriod(draft);
      if (active) {
        if (!draft.fixedExpenseInstances[active.periodKey]) {
          draft.fixedExpenseInstances[active.periodKey] = [];
        }
        draft.fixedExpenseInstances[active.periodKey].push(
          createInstanceFromRule(rule, active.periodKey)
        );
      }
      return rule;
    });
  }

  /**
   * Pays a fixed monthly bill instance (partial, exact, settled-for-less, or overpayment).
   * Atomically clears skipped state before inserting the fixed_expense ledger entry.
   */
  function payFixedBill({
    instanceId,
    amountPaise,
    bucket,
    effectiveDate = getToday(),
    settleOnPayment = false,
    note = '',
  }) {
    return commitMutation((draft, today) => {
      const inst = findFixedInstanceById(draft, instanceId);
      if (!inst) {
        throw new Error('Fixed bill instance not found');
      }
      const period = draft.periods[inst.periodKey];
      if (!period || period.status !== 'active') {
        throw new Error('Cannot pay fixed bill in a closed period');
      }

      const preState = deriveFixedInstanceState(inst, draft.ledger);
      if (preState.status === 'paid' || preState.status === 'carried_over') {
        throw new Error(`Bill "${inst.titleSnapshot}" is already ${preState.status}`);
      }

      assertSafePaiseInt(amountPaise, { allowZero: false, allowNegative: false });

      // Atomically clear skipped state before recording payment
      inst.isSkipped = false;
      inst.manualSettlement = null;

      const nowIso = new Date().toISOString();
      const entry = {
        id: generateId('txn'),
        type: 'fixed_expense',
        bucket,
        category: inst.category,
        instanceId: inst.instanceId,
        settleOnPayment: Boolean(settleOnPayment),
        amountPaise,
        effectiveDate,
        periodKey: inst.periodKey,
        note: note.trim() ? note.trim().slice(0, MAX_NOTE_LENGTH) : inst.titleSnapshot,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      validateEntryMutation({ state: draft, action: 'create', entry, today });
      draft.ledger.push(entry);
      return entry;
    });
  }

  /**
   * Marks an unpaid active fixed bill instance as skipped for this period.
   */
  function skipFixedBill(instanceId) {
    return commitMutation((draft) => {
      const inst = findFixedInstanceById(draft, instanceId);
      if (!inst) throw new Error('Fixed bill instance not found');
      const period = draft.periods[inst.periodKey];
      if (!period || period.status !== 'active') {
        throw new Error('Cannot skip a bill in a closed period');
      }
      const derived = deriveFixedInstanceState(inst, draft.ledger);
      if (derived.netPaidPaise > 0) {
        throw new Error('Cannot skip a fixed bill that already has payments');
      }
      inst.isSkipped = true;
      inst.manualSettlement = null;
      return inst;
    });
  }

  /**
   * Deactivates or removes a FixedExpenseRule without breaking closed historical instances.
   */
  function removeOrDeactivateFixedRule(ruleId) {
    return commitMutation((draft) => {
      const idx = draft.fixedExpenseRules.findIndex((r) => r.id === ruleId);
      if (idx < 0) throw new Error('Fixed bill rule not found');
      draft.fixedExpenseRules[idx].isActive = false;

      const active = getActivePeriod(draft);
      if (active && draft.fixedExpenseInstances[active.periodKey]) {
        draft.fixedExpenseInstances[active.periodKey] = draft.fixedExpenseInstances[
          active.periodKey
        ].filter((inst) => {
          if (inst.ruleId !== ruleId || inst.originPeriodKey !== null) return true;
          const derived = deriveFixedInstanceState(inst, draft.ledger);
          return derived.linkedEntryIds.length > 0;
        });
      }
      materializeRulesForPeriod(draft, active?.periodKey);
    });
  }

  /**
   * Settles up a Lent / Split record by recording a linked refund repayment entry.
   * Strictly prevents over-settlement and duplicate settlement.
   */
  function settleSplit({
    splitId,
    amountPaise,
    bucket,
    effectiveDate = getToday(),
    note = '',
  }) {
    return commitMutation((draft, today) => {
      const split = draft.splitRecords.find((s) => s.id === splitId);
      if (!split) {
        throw new Error('Split record not found');
      }

      const derived = deriveSplitRecordState(split, draft.ledger);
      if (derived.outstandingPaise === 0) {
        throw new Error('This split has already been fully settled');
      }

      assertSafePaiseInt(amountPaise, { allowZero: false, allowNegative: false });
      if (amountPaise > derived.outstandingPaise) {
        throw new RangeError(
          `Settlement amount exceeds outstanding balance (${derived.outstandingPaise} paise)`
        );
      }

      const orig = draft.ledger.find((e) => e.id === split.sourceEntryId);
      if (!orig || orig.type !== 'expense') {
        throw new Error('Original split expense not found');
      }

      const active = getActivePeriod(draft);
      if (!active) {
        throw new Error('No active period available');
      }

      const nowIso = new Date().toISOString();
      const entry = {
        id: generateId('txn'),
        type: 'refund',
        bucket,
        category: orig.category,
        relatedEntryId: orig.id,
        relatedEffectiveDate: orig.effectiveDate,
        splitId: split.id,
        confirmCrossBucket: bucket !== orig.bucket,
        amountPaise,
        effectiveDate,
        periodKey: active.periodKey,
        note: note.trim()
          ? note.trim().slice(0, MAX_NOTE_LENGTH)
          : `Settled up · ${split.friendName}`,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      validateEntryMutation({ state: draft, action: 'create', entry, today });
      draft.ledger.push(entry);
      return entry;
    });
  }

  function dismissRolloverSummary(periodKey) {
    return commitMutation((draft) => {
      draft.dismissedRolloverSummaryKey = periodKey;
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
    carryoverCapPaise,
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
      }

      if (draft.settings.rolloverMode !== 'cap_carryover') {
        draft.settings.carryoverCapPaise = null;
      } else if (carryoverCapPaise !== undefined) {
        assertSafePaiseInt(carryoverCapPaise, {
          allowZero: true,
          allowNegative: false,
          label: 'carryoverCapPaise',
        });
        draft.settings.carryoverCapPaise = carryoverCapPaise;
      } else if (
        typeof draft.settings.carryoverCapPaise !== 'number' ||
        !Number.isSafeInteger(draft.settings.carryoverCapPaise) ||
        draft.settings.carryoverCapPaise < 0
      ) {
        throw new RangeError('carryoverCapPaise is required when rolloverMode is cap_carryover');
      }
    });
  }

  /**
   * Generates a complete JSON backup independently of persisting `lastBackupAt`.
   * Metadata timestamp persistence is strictly best-effort so quota exhaustion or
   * concurrent storage writes never prevent downloading valid backup data.
   *
   * @param {{ onMetadataError?: ((err: Error) => void) | null }} [options]
   * @returns {string}
   */
  function exportBackup(options = {}) {
    const { onMetadataError = null } =
      options && typeof options === 'object' ? options : {};

    const json = exportBackupJSON(currentState);
    if (typeof json !== 'string' || json.length === 0) {
      throw new Error('Failed to generate backup JSON');
    }

    const reportMetadataError = (err) => {
      if (typeof onMetadataError === 'function') {
        try {
          onMetadataError(err);
        } catch {
          // Ignore callback errors so valid backup JSON still returns cleanly
        }
      }
    };

    if (migrationPersistenceBlocked || quarantinedRawAtInit !== null || storageAccessBlocked || !adapter) {
      reportMetadataError(
        new Error(
          migrationPersistenceBlocked
            ? 'Cannot persist backup timestamp while migration persistence is locked.'
            : storageAccessBlocked || !adapter
              ? 'Cannot persist backup timestamp while browser storage is unavailable.'
              : 'Cannot persist backup timestamp while storage holds quarantined data.'
        )
      );
      return json;
    }

    let metadataUpdated = false;
    try {
      commitMutation((draft) => {
        draft.lastBackupAt = new Date().toISOString();
      });
      metadataUpdated = true;
    } catch (err) {
      reportMetadataError(err);
    }

    if (metadataUpdated) {
      const updatedJson = exportBackupJSON(currentState);
      if (typeof updatedJson !== 'string' || updatedJson.length === 0) {
        throw new Error('Failed to generate backup JSON');
      }
      return updatedJson;
    }

    return json;
  }

  function exportCSV() {
    return exportLedgerCSV(currentState);
  }

  function exportImportableCSV() {
    return exportImportableLedgerCSV(currentState);
  }

  function importTransactionsFromCSV(rawCsv) {
    return commitMutation(
      (draft, today) => {
        const result = parseAndValidateCSVImport(rawCsv, draft, { today });
        draft.ledger = result.projectedState.ledger;
        return {
          importedCount: result.rowCount,
          dateRange: result.dateRange,
          deltaBalances: result.deltaBalances,
        };
      },
      { saveRecovery: true }
    );
  }

  function assertFreshPrimaryStorageForDestructiveWrite() {
    const expectedPreWriteRaw = lastPersistedRaw;
    const latestPrimaryRaw = storage.getItem(STORAGE_KEYS.PRIMARY);
    if (hasExternalStorageDiverged(expectedPreWriteRaw, latestPrimaryRaw)) {
      let syncedExternal = false;
      try {
        syncedExternal = syncFromExternalStorageIfChanged();
      } catch {
        // External storage may be corrupt or empty; still abort destructive overwrite cleanly
      }
      throw createConcurrentWriteError(
        syncedExternal
          ? 'Concurrent state write detected in storage (another tab updated your data and this tab has now synced); aborting to prevent overwriting newer data'
          : 'Concurrent state write detected in storage; aborting to prevent overwriting newer data'
      );
    }
  }

  async function commitDestructiveReplacement({ buildNextState, reason, clearQuickSpendTap = false }) {
    return runWithOptionalGlobalLock(() => {
      assertStorageAccessible();
      assertFreshPrimaryStorageForDestructiveWrite();

      const today = getToday();
      const nextState = buildNextState(today);

      assertFreshPrimaryStorageForDestructiveWrite();

      const prevCommitted = currentState;
      const savedRaw = adapter.savePrimaryState(nextState);
      try {
        adapter.saveRecoverySnapshot(prevCommitted);
      } catch {
        // Primary state replacement already committed atomically
      }
      currentState = nextState;
      lastPersistedRaw = savedRaw;
      pendingUndo = null;
      quarantinedRawAtInit = null;
      quarantinedPayloadFallback = null;
      migrationPersistenceBlocked = false;
      startupNotice = null;
      if (clearQuickSpendTap) {
        lastQuickSpendTap = null;
      }
      notify({ reason });
      return structuredClone(currentState);
    });
  }

  /**
   * Validates/migrates a JSON backup and replaces primary state atomically, coordinated
   * with `RECURRING_STATE_LOCK_NAME` when available and checking external storage staleness
   * in all paths so newer cross-tab writes are synced and never silently overwritten.
   * @param {string} rawJson
   * @returns {Promise<object>}
   */
  function restoreCompleteBackup(rawJson) {
    return commitDestructiveReplacement({
      reason: 'backup_restore',
      buildNextState: (today) => {
        const validatedBackup = parseAndValidateBackup(rawJson, { today });
        validatedBackup.lastModifiedAt = new Date().toISOString();
        syncDailyCapSnapshots(validatedBackup, today);
        validateStateInvariants(validatedBackup, { today });
        return validatedBackup;
      },
    });
  }

  /**
   * Resets application state back to initial defaults cleanly, coordinated with
   * `RECURRING_STATE_LOCK_NAME` when available and checking external storage staleness
   * in all paths so newer cross-tab commits are synced and never silently overwritten.
   * @returns {Promise<object>}
   */
  function resetAllData() {
    return commitDestructiveReplacement({
      reason: 'reset',
      clearQuickSpendTap: true,
      buildNextState: () => createInitialAppState(),
    });
  }

  /**
   * One-tap logging for a configured Quick Spend shortcut chip, with rapid duplicate-tap guard.
   */
  function logQuickSpendShortcut(
    shortcutId,
    bucket,
    { effectiveDate, nowMs = Date.now(), cooldownMs = 1200 } = {}
  ) {
    if (!currentState.onboardingCompleted) {
      throw new Error('Complete onboarding first');
    }
    const activePeriod = getActivePeriod(currentState);
    if (!activePeriod) {
      throw new Error('No active period available');
    }
    const shortcut = (currentState.quickSpendShortcuts || []).find((s) => s.id === shortcutId);
    if (!shortcut) {
      throw new Error('Quick spend shortcut not found');
    }
    if (!SPEND_BUCKETS.includes(bucket)) {
      throw new TypeError(`Invalid spend wallet "${bucket}"`);
    }
    const targetDate = effectiveDate || getToday();
    const tapKey = `${shortcut.id}:${bucket}:${targetDate}`;
    if (
      lastQuickSpendTap &&
      lastQuickSpendTap.key === tapKey &&
      nowMs - lastQuickSpendTap.atMs < cooldownMs
    ) {
      return { duplicateBlocked: true, entry: null, shortcut };
    }

    const { entry } = logTransaction({
      type: 'expense',
      bucket,
      category: shortcut.category,
      amountPaise: shortcut.amountPaise,
      effectiveDate: targetDate,
      periodKey: activePeriod.periodKey,
      note: shortcut.name,
    });
    lastQuickSpendTap = { key: tapKey, atMs: nowMs };
    return { duplicateBlocked: false, entry, shortcut };
  }

  function addQuickSpendShortcut({ name, amountPaise, category }) {
    return commitMutation((draft) => {
      if ((draft.quickSpendShortcuts || []).length >= MAX_QUICK_SPEND_SHORTCUTS) {
        throw new RangeError(`You can save at most ${MAX_QUICK_SPEND_SHORTCUTS} quick shortcuts`);
      }
      const cleanName = typeof name === 'string' ? name.trim() : '';
      if (!cleanName || cleanName.length > MAX_SHORTCUT_NAME_LENGTH) {
        throw new TypeError(`Shortcut name must be 1–${MAX_SHORTCUT_NAME_LENGTH} characters`);
      }
      assertSafePaiseInt(amountPaise, { allowZero: false, allowNegative: false, label: 'shortcut.amountPaise' });
      if (!EXPENSE_CATEGORIES.includes(category)) {
        throw new TypeError('Invalid expense category');
      }
      const shortcut = {
        id: generateId('qs'),
        name: cleanName,
        amountPaise,
        category,
      };
      draft.quickSpendShortcuts.push(shortcut);
      return shortcut;
    });
  }

  function updateQuickSpendShortcut(shortcutId, { name, amountPaise, category }) {
    return commitMutation((draft) => {
      const sc = (draft.quickSpendShortcuts || []).find((item) => item.id === shortcutId);
      if (!sc) throw new Error('Quick spend shortcut not found');
      if (name !== undefined) {
        const cleanName = typeof name === 'string' ? name.trim() : '';
        if (!cleanName || cleanName.length > MAX_SHORTCUT_NAME_LENGTH) {
          throw new TypeError(`Shortcut name must be 1–${MAX_SHORTCUT_NAME_LENGTH} characters`);
        }
        sc.name = cleanName;
      }
      if (amountPaise !== undefined) {
        assertSafePaiseInt(amountPaise, { allowZero: false, allowNegative: false, label: 'shortcut.amountPaise' });
        sc.amountPaise = amountPaise;
      }
      if (category !== undefined) {
        if (!EXPENSE_CATEGORIES.includes(category)) {
          throw new TypeError('Invalid expense category');
        }
        sc.category = category;
      }
      return sc;
    });
  }

  function deleteQuickSpendShortcut(shortcutId) {
    return commitMutation((draft) => {
      const idx = (draft.quickSpendShortcuts || []).findIndex((item) => item.id === shortcutId);
      if (idx < 0) throw new Error('Quick spend shortcut not found');
      const [removed] = draft.quickSpendShortcuts.splice(idx, 1);
      return removed;
    });
  }

  function moveQuickSpendShortcut(shortcutId, direction) {
    return commitMutation((draft) => {
      const list = draft.quickSpendShortcuts || [];
      const idx = list.findIndex((item) => item.id === shortcutId);
      if (idx < 0) throw new Error('Quick spend shortcut not found');
      const targetIdx = direction === 'up' ? idx - 1 : direction === 'down' ? idx + 1 : -1;
      if (targetIdx < 0 || targetIdx >= list.length) {
        return list;
      }
      const [item] = list.splice(idx, 1);
      list.splice(targetIdx, 0, item);
      return list;
    });
  }

  function addSavingsGoal({ name, targetPaise, targetDate = null }) {
    return commitMutation((draft, today) => {
      if (!draft.onboardingCompleted) {
        throw new Error('Complete onboarding first');
      }
      const goal = createSavingsGoalRecord({
        id: generateId('goal'),
        name,
        targetPaise,
        savedPaise: 0,
        createdDate: today,
        targetDate: targetDate || null,
      });
      draft.savingsGoals.push(goal);
      return goal;
    });
  }

  function updateSavingsGoal(goalId, { name, targetPaise, targetDate }) {
    return commitMutation((draft) => {
      const goal = (draft.savingsGoals || []).find((g) => g.id === goalId);
      if (!goal) throw new Error('Savings goal not found');

      if (name !== undefined) {
        const cleanName = typeof name === 'string' ? name.trim() : '';
        if (!cleanName || cleanName.length > MAX_GOAL_NAME_LENGTH) {
          throw new TypeError(`Goal name must be 1–${MAX_GOAL_NAME_LENGTH} characters`);
        }
        goal.name = cleanName;
      }
      if (targetPaise !== undefined) {
        assertSafePaiseInt(targetPaise, { allowZero: false, allowNegative: false, label: 'goal.targetPaise' });
        goal.targetPaise = targetPaise;
      }
      if (targetDate !== undefined) {
        if (targetDate !== null && targetDate !== '' && !isValidCivilDate(targetDate)) {
          throw new TypeError('Invalid targetDate');
        }
        goal.targetDate = targetDate || null;
      }
      return goal;
    });
  }

  function deleteSavingsGoal(goalId) {
    return commitMutation((draft) => {
      const idx = (draft.savingsGoals || []).findIndex((g) => g.id === goalId);
      if (idx < 0) throw new Error('Savings goal not found');
      const [removed] = draft.savingsGoals.splice(idx, 1);
      return removed;
    });
  }

  function contributeToGoal({
    goalId,
    amountPaise,
    source = 'savings',
    effectiveDate = getToday(),
    note = '',
  }) {
    return commitMutation((draft, today) => {
      if (!draft.onboardingCompleted) {
        throw new Error('Complete onboarding first');
      }
      const goal = (draft.savingsGoals || []).find((g) => g.id === goalId);
      if (!goal) throw new Error('Savings goal not found');
      assertSafePaiseInt(amountPaise, { allowZero: false, allowNegative: false, label: 'Contribution amount' });

      if (source === 'savings') {
        const balances = computeBucketBalances(draft.ledger);
        const allocated = computeTotalAllocatedGoalsPaise(draft.savingsGoals);
        const unallocated = toSafePaiseNumber(
          BigInt(balances.savings) - BigInt(allocated),
          'Unallocated savings'
        );
        if (amountPaise > unallocated) {
          throw new RangeError(
            `Only ${unallocated} paise of unallocated Savings is available. Add from Cash/UPI or free up another goal.`
          );
        }
        goal.savedPaise = toSafePaiseNumber(
          BigInt(goal.savedPaise) + BigInt(amountPaise),
          'Goal saved amount'
        );
        return { goal, transferEntry: null };
      }

      if (!SPEND_BUCKETS.includes(source)) {
        throw new TypeError(`Invalid contribution source "${source}"`);
      }

      const activePeriod = getActivePeriod(draft);
      if (!activePeriod) throw new Error('No active period available');
      const nowIso = new Date().toISOString();
      const entry = {
        id: generateId('txn'),
        type: 'transfer',
        transferKind: 'save',
        fromBucket: source,
        toBucket: 'savings',
        goalId: goal.id,
        amountPaise,
        effectiveDate,
        periodKey: activePeriod.periodKey,
        note: note.trim() ? note.trim().slice(0, MAX_NOTE_LENGTH) : `Goal: ${goal.name}`.slice(0, MAX_NOTE_LENGTH),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      validateEntryMutation({ state: draft, action: 'create', entry, today });
      draft.ledger.push(entry);
      goal.savedPaise = toSafePaiseNumber(
        BigInt(goal.savedPaise) + BigInt(amountPaise),
        'Goal saved amount'
      );
      return { goal, transferEntry: entry };
    });
  }

  function withdrawFromGoal({
    goalId,
    amountPaise,
    destination = 'savings',
    effectiveDate = getToday(),
    note = '',
  }) {
    return commitMutation((draft, today) => {
      if (!draft.onboardingCompleted) {
        throw new Error('Complete onboarding first');
      }
      const goal = (draft.savingsGoals || []).find((g) => g.id === goalId);
      if (!goal) throw new Error('Savings goal not found');
      assertSafePaiseInt(amountPaise, { allowZero: false, allowNegative: false, label: 'Withdrawal amount' });
      if (amountPaise > goal.savedPaise) {
        throw new RangeError('Withdrawal exceeds goal saved amount');
      }

      if (destination === 'savings') {
        goal.savedPaise = toSafePaiseNumber(
          BigInt(goal.savedPaise) - BigInt(amountPaise),
          'Goal saved amount'
        );
        return { goal, transferEntry: null };
      }

      if (!SPEND_BUCKETS.includes(destination)) {
        throw new TypeError(`Invalid withdrawal destination "${destination}"`);
      }

      const activePeriod = getActivePeriod(draft);
      if (!activePeriod) throw new Error('No active period available');
      const nowIso = new Date().toISOString();
      const entry = {
        id: generateId('txn'),
        type: 'transfer',
        transferKind: 'withdraw_savings',
        fromBucket: 'savings',
        toBucket: destination,
        goalId: goal.id,
        amountPaise,
        effectiveDate,
        periodKey: activePeriod.periodKey,
        note: note.trim()
          ? note.trim().slice(0, MAX_NOTE_LENGTH)
          : `Goal withdrawal: ${goal.name}`.slice(0, MAX_NOTE_LENGTH),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      validateEntryMutation({ state: draft, action: 'create', entry, today });
      draft.ledger.push(entry);
      goal.savedPaise = toSafePaiseNumber(
        BigInt(goal.savedPaise) - BigInt(amountPaise),
        'Goal saved amount'
      );
      return { goal, transferEntry: entry };
    });
  }

  function moveLeftoverToGoal({
    goalId,
    upiAmountPaise = 0,
    cashAmountPaise = 0,
    effectiveDate = getToday(),
  }) {
    return commitMutation((draft, today) => {
      if (!draft.onboardingCompleted) {
        throw new Error('Complete onboarding first');
      }
      const goal = (draft.savingsGoals || []).find((g) => g.id === goalId);
      if (!goal) throw new Error('Savings goal not found');
      assertSafePaiseInt(upiAmountPaise, { allowZero: true, allowNegative: false, label: 'upiAmountPaise' });
      assertSafePaiseInt(cashAmountPaise, { allowZero: true, allowNegative: false, label: 'cashAmountPaise' });
      const totalBig = BigInt(upiAmountPaise) + BigInt(cashAmountPaise);
      if (totalBig <= 0n) {
        throw new RangeError('Select a positive leftover amount to move');
      }
      const surplus = computeLeftoverForGoalTransfer(draft);
      const totalPaise = toSafePaiseNumber(totalBig, 'Leftover goal transfer');
      if (totalPaise > surplus.totalSurplusPaise) {
        throw new RangeError('Selected amount exceeds eligible leftover surplus after reserves and unpaid bills');
      }
      const balances = computeBucketBalances(draft.ledger);
      if (upiAmountPaise > Math.max(0, balances.upi) || cashAmountPaise > Math.max(0, balances.cash)) {
        throw new RangeError('Requested wallet transfer exceeds available Cash or UPI balance');
      }

      const activePeriod = getActivePeriod(draft);
      if (!activePeriod) throw new Error('No active period available');
      const nowIso = new Date().toISOString();
      const createdEntries = [];
      for (const [fromBucket, amt] of [
        ['upi', upiAmountPaise],
        ['cash', cashAmountPaise],
      ]) {
        if (amt > 0) {
          const entry = {
            id: generateId('txn'),
            type: 'transfer',
            transferKind: 'save',
            fromBucket,
            toBucket: 'savings',
            goalId: goal.id,
            amountPaise: amt,
            effectiveDate,
            periodKey: activePeriod.periodKey,
            note: `Leftover surplus -> ${goal.name}`.slice(0, MAX_NOTE_LENGTH),
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          validateEntryMutation({ state: draft, action: 'create', entry, today });
          draft.ledger.push(entry);
          createdEntries.push(entry);
        }
      }

      goal.savedPaise = toSafePaiseNumber(
        BigInt(goal.savedPaise) + totalBig,
        'Goal saved amount'
      );
      return { goal, entries: createdEntries, movedPaise: totalPaise };
    });
  }

  function addRecurringRule(input) {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new TypeError('Recurring rule input must be an object');
    }
    return commitMutation((draft) => {
      if (!draft.onboardingCompleted) {
        throw new Error('Complete onboarding first');
      }
      let id;
      if (input.id !== undefined) {
        id = input.id;
        if ((draft.recurringRules || []).some((r) => r.id === id)) {
          throw new Error(`Duplicate recurringRule id: "${id}"`);
        }
        if ((draft.recurringOccurrences || []).some((occ) => occ.ruleId === id)) {
          throw new Error(
            `Cannot reuse recurringRule id "${id}" because historical occurrences already exist for this rule id`
          );
        }
      } else {
        id = generateUniqueRecurringId(draft.recurringRules, draft.recurringOccurrences);
      }
      const nowIso = new Date().toISOString();
      const rule = createRecurringRuleRecord({ ...input, id }, nowIso);
      draft.recurringRules.push(rule);
      return structuredClone(rule);
    });
  }

  function updateRecurringRule(ruleId, updates) {
    if (typeof ruleId !== 'string' || ruleId.trim().length === 0) {
      throw new TypeError('Recurring rule id must be a non-empty string');
    }
    if (typeof updates !== 'object' || updates === null || Array.isArray(updates)) {
      throw new TypeError('Recurring rule updates must be an object');
    }
    const updateKeys = Object.keys(updates);
    if (updateKeys.length === 0) {
      throw new TypeError('At least one recurring rule field must be provided for update');
    }
    for (const key of updateKeys) {
      if (PROTECTED_RECURRING_FIELDS.includes(key)) {
        throw new Error(`Protected field "${key}" cannot be modified through updateRecurringRule`);
      }
      if (!ALLOWED_RECURRING_UPDATE_FIELDS.includes(key)) {
        throw new TypeError(`Unknown recurring rule update field: "${key}"`);
      }
    }

    return commitMutation((draft) => {
      if (!draft.onboardingCompleted) {
        throw new Error('Complete onboarding first');
      }
      const list = draft.recurringRules || [];
      const idx = list.findIndex((r) => r.id === ruleId);
      if (idx < 0) {
        throw new Error('Recurring rule not found');
      }
      const existing = list[idx];

      const nextKind = updates.kind !== undefined ? updates.kind : existing.kind;
      const kindChanged = nextKind !== existing.kind;
      const nextFrequency =
        updates.frequency !== undefined ? updates.frequency : existing.frequency;
      const nextStartDate =
        updates.startDate !== undefined ? updates.startDate : existing.startDate;
      const nextDueDate =
        updates.nextDueDate !== undefined ? updates.nextDueDate : existing.nextDueDate;

      let nextAnchorDay;
      if (Object.prototype.hasOwnProperty.call(updates, 'anchorDay')) {
        nextAnchorDay = updates.anchorDay;
      } else if (nextFrequency === 'weekly') {
        nextAnchorDay = null;
      } else if (
        updates.frequency !== undefined ||
        updates.startDate !== undefined
      ) {
        nextAnchorDay = parseCivilDate(nextStartDate).day;
      } else {
        nextAnchorDay = existing.anchorDay;
      }

      const nextCategory =
        Object.prototype.hasOwnProperty.call(updates, 'category')
          ? updates.category
          : kindChanged
            ? null
            : existing.category;
      const nextSource =
        Object.prototype.hasOwnProperty.call(updates, 'source')
          ? updates.source
          : kindChanged
            ? null
            : existing.source;

      const rawTitle = updates.title !== undefined ? updates.title : existing.title;
      const nextTitle = typeof rawTitle === 'string' ? rawTitle.trim() : rawTitle;

      const updatedRule = {
        id: existing.id,
        title: nextTitle,
        kind: nextKind,
        frequency: nextFrequency,
        startDate: nextStartDate,
        nextDueDate,
        anchorDay: nextAnchorDay,
        amountPaise:
          updates.amountPaise !== undefined ? updates.amountPaise : existing.amountPaise,
        bucket: updates.bucket !== undefined ? updates.bucket : existing.bucket,
        category: nextCategory,
        source: nextSource,
        status: updates.status !== undefined ? updates.status : existing.status,
        createdAt: existing.createdAt,
        updatedAt: nextMonotonicIso(existing.updatedAt),
      };

      validateRecurringRuleShape(updatedRule);

      if (updates.nextDueDate !== undefined) {
        const processedOccurrence = findRecurringOccurrence(
          draft.recurringOccurrences,
          existing.id,
          updatedRule.nextDueDate
        );
        if (processedOccurrence) {
          throw new RangeError(
            `Cannot set recurring.nextDueDate to ${updatedRule.nextDueDate}: occurrence on that date has already been ${processedOccurrence.status}`
          );
        }
      }

      list[idx] = updatedRule;
      return structuredClone(updatedRule);
    });
  }

  function pauseRecurringRule(ruleId) {
    if (typeof ruleId !== 'string' || ruleId.trim().length === 0) {
      throw new TypeError('Recurring rule id must be a non-empty string');
    }
    return commitMutation((draft) => {
      if (!draft.onboardingCompleted) {
        throw new Error('Complete onboarding first');
      }
      const rule = (draft.recurringRules || []).find((r) => r.id === ruleId);
      if (!rule) {
        throw new Error('Recurring rule not found');
      }
      if (rule.status !== 'active') {
        throw new Error(`Cannot pause recurring rule that is already "${rule.status}"`);
      }
      rule.status = 'paused';
      rule.updatedAt = nextMonotonicIso(rule.updatedAt);
      validateRecurringRuleShape(rule);
      return structuredClone(rule);
    });
  }

  function resumeRecurringRule(ruleId) {
    if (typeof ruleId !== 'string' || ruleId.trim().length === 0) {
      throw new TypeError('Recurring rule id must be a non-empty string');
    }
    return commitMutation((draft) => {
      if (!draft.onboardingCompleted) {
        throw new Error('Complete onboarding first');
      }
      const rule = (draft.recurringRules || []).find((r) => r.id === ruleId);
      if (!rule) {
        throw new Error('Recurring rule not found');
      }
      if (rule.status !== 'paused') {
        throw new Error(`Cannot resume recurring rule that is already "${rule.status}"`);
      }
      rule.status = 'active';
      rule.updatedAt = nextMonotonicIso(rule.updatedAt);
      validateRecurringRuleShape(rule);
      return structuredClone(rule);
    });
  }

  function deleteRecurringRule(ruleId) {
    if (typeof ruleId !== 'string' || ruleId.trim().length === 0) {
      throw new TypeError('Recurring rule id must be a non-empty string');
    }
    return commitMutation((draft) => {
      if (!draft.onboardingCompleted) {
        throw new Error('Complete onboarding first');
      }
      const list = draft.recurringRules || [];
      const idx = list.findIndex((r) => r.id === ruleId);
      if (idx < 0) {
        throw new Error('Recurring rule not found');
      }
      const [removed] = list.splice(idx, 1);
      return structuredClone(removed);
    });
  }

  function advanceRuleAndRecordOccurrence({ draft, rule, occurrence }) {
    if (!Array.isArray(draft.recurringOccurrences)) {
      draft.recurringOccurrences = [];
    }
    draft.recurringOccurrences.push(occurrence);
    rule.nextDueDate = calculateNextRecurringDueDate({
      frequency: rule.frequency,
      currentDueDate: rule.nextDueDate,
      anchorDay: rule.anchorDay,
    });
    rule.updatedAt = nextMonotonicIso(rule.updatedAt);
    validateRecurringRuleShape(rule);
    return structuredClone(rule);
  }

  function buildRecurringLedgerEntry(rule, scheduledDate, effectiveDate, activePeriodKey, processedAt) {
    const ledgerEntryId = buildDeterministicRecurringLedgerEntryId(rule.id, scheduledDate);
    const entry = {
      id: ledgerEntryId,
      type: rule.kind,
      bucket: rule.bucket,
      amountPaise: rule.amountPaise,
      effectiveDate,
      periodKey: activePeriodKey,
      note: rule.title.slice(0, MAX_NOTE_LENGTH),
      recurringRuleId: rule.id,
      recurringScheduledDate: scheduledDate,
      createdAt: processedAt,
      updatedAt: processedAt,
    };
    if (rule.kind === 'expense') {
      entry.category = rule.category;
    } else if (rule.kind === 'income') {
      entry.source = rule.source;
    }
    return entry;
  }

  /**
   * Atomically confirms a due recurring rule occurrence under the shared global Web Lock:
   * synchronizes external storage, reads/validates the latest state, inserts the deterministic
   * ledger entry on `today` in the active period, records a `posted` occurrence, advances
   * `nextDueDate`, and persists the complete updated state inside one commitMutation().
   * Disabled explicitly when Web Locks are unavailable.
   */
  function confirmRecurringOccurrence(ruleId, scheduledDate) {
    return runWithGlobalRecurringLock(() =>
      commitMutation(
        (draft, today) => {
          const { rule } = validateRecurringOccurrenceAction({
            state: draft,
            ruleId,
            scheduledDate,
            today,
          });

          let activePeriod = getActivePeriod(draft);
          if (!activePeriod) {
            throw new Error('No active period available');
          }

          const occurrenceId = buildDeterministicRecurringOccurrenceId(rule.id, scheduledDate);
          if ((draft.recurringOccurrences || []).some((occ) => occ.id === occurrenceId)) {
            throw new Error(`Duplicate recurringOccurrence id: "${occurrenceId}"`);
          }

          const processedAt = new Date().toISOString();
          if (activePeriod.endDate < today) {
            activePeriod = advanceExpiredPeriodDraft(draft, today, processedAt).activePeriod;
          }

          const entry = buildRecurringLedgerEntry(
            rule,
            scheduledDate,
            today,
            activePeriod.periodKey,
            processedAt
          );

          if ((draft.ledger || []).some((existing) => existing.id === entry.id)) {
            throw new Error(
              `Duplicate recurring ledger transaction "${entry.id}" already exists`
            );
          }

          validateEntryMutation({ state: draft, action: 'create', entry, today });

          const occurrence = createRecurringOccurrenceRecord({
            id: occurrenceId,
            ruleId: rule.id,
            scheduledDate,
            status: 'posted',
            ledgerEntryId: entry.id,
            processedAt,
          });

          draft.ledger.push(entry);
          const updatedRule = advanceRuleAndRecordOccurrence({ draft, rule, occurrence });

          return {
            occurrence: structuredClone(occurrence),
            entry: structuredClone(entry),
            rule: updatedRule,
          };
        },
        { allowDuringRecurringLock: true }
      )
    );
  }

  /**
   * Atomically skips a due recurring rule occurrence under the shared global Web Lock:
   * synchronizes external storage, validates state, records a `skipped` occurrence with
   * `ledgerEntryId: null`, and advances `nextDueDate` without altering ledger or balances.
   * Disabled explicitly when Web Locks are unavailable.
   */
  function skipRecurringOccurrence(ruleId, scheduledDate) {
    return runWithGlobalRecurringLock(() =>
      commitMutation(
        (draft, today) => {
          const { rule } = validateRecurringOccurrenceAction({
            state: draft,
            ruleId,
            scheduledDate,
            today,
          });

          const occurrenceId = buildDeterministicRecurringOccurrenceId(rule.id, scheduledDate);
          if ((draft.recurringOccurrences || []).some((occ) => occ.id === occurrenceId)) {
            throw new Error(`Duplicate recurringOccurrence id: "${occurrenceId}"`);
          }

          const occurrence = createRecurringOccurrenceRecord({
            id: occurrenceId,
            ruleId: rule.id,
            scheduledDate,
            status: 'skipped',
            ledgerEntryId: null,
            processedAt: new Date().toISOString(),
          });

          const updatedRule = advanceRuleAndRecordOccurrence({ draft, rule, occurrence });

          return {
            occurrence: structuredClone(occurrence),
            rule: updatedRule,
          };
        },
        { allowDuringRecurringLock: true }
      )
    );
  }

  return {
    init,
    reloadFromStorage,
    completeOnboarding,
    syncPeriodsToDate,
    logTransaction,
    addEntry,
    editEntry,
    deleteEntry,
    undoDelete,
    getPendingUndoMeta,
    addFixedRule,
    payFixedBill,
    skipFixedBill,
    removeOrDeactivateFixedRule,
    settleSplit,
    dismissRolloverSummary,
    updateSettings,
    exportBackup,
    exportCSV,
    exportImportableCSV,
    importTransactionsFromCSV,
    restoreCompleteBackup,
    resetAllData,
    logQuickSpendShortcut,
    addQuickSpendShortcut,
    updateQuickSpendShortcut,
    deleteQuickSpendShortcut,
    moveQuickSpendShortcut,
    addSavingsGoal,
    updateSavingsGoal,
    deleteSavingsGoal,
    contributeToGoal,
    withdrawFromGoal,
    moveLeftoverToGoal,
    addRecurringRule,
    updateRecurringRule,
    pauseRecurringRule,
    resumeRecurringRule,
    deleteRecurringRule,
    confirmRecurringOccurrence,
    skipRecurringOccurrence,
    getRecurringCoordinationCapabilities,
    getToday,
    getStorageBackend() {
      return storage;
    },
    isOnboardingCompleted() {
      return Boolean(currentState.onboardingCompleted);
    },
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
      if (quarantinedPayloadFallback) {
        return structuredClone(quarantinedPayloadFallback);
      }
      return adapter ? adapter.loadQuarantinedPayload() : null;
    },
    getRecoverySnapshot() {
      const snapshot = adapter ? adapter.loadRecoverySnapshot() : null;
      if (!snapshot) return null;
      try {
        const { state: migrated } = migrateState(snapshot.state);
        validateStateInvariants(migrated);
        return {
          capturedAt: snapshot.capturedAt,
          state: migrated,
        };
      } catch {
        return null;
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
