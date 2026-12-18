import { MAX_ISO_DATE_LENGTH, STORAGE_KEYS } from '../domain/constants.js';

/**
 * Creates a lightweight in-memory Storage implementation for non-browser tests.
 * @returns {Storage}
 */
export function createMemoryStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    key(index) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key) {
      map.delete(key);
    },
    setItem(key, value) {
      map.set(String(key), String(value));
    },
  };
}

function isPlainRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidIsoTimestamp(value) {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_ISO_DATE_LENGTH &&
    !Number.isNaN(Date.parse(value))
  );
}

/**
 * Wraps browser localStorage (or a test Storage mock) behind a single-key adapter.
 * Note: localStorage is a synchronous single-key string store and does not provide
 * multi-key ACID transactions; all primary state lives under STORAGE_KEYS.PRIMARY.
 * @param {Storage} [backend]
 */
export function createStorageAdapter(backend = globalThis.localStorage) {
  if (!backend) {
    throw new Error('No storage backend available');
  }

  return {
    /**
     * Reads and JSON-parses the primary key.
     * @returns {{ status: 'empty' } | { status: 'ok', data: unknown, raw: string } | { status: 'corrupt', raw: string, error: Error }}
     */
    loadPrimaryRaw() {
      const raw = backend.getItem(STORAGE_KEYS.PRIMARY);
      if (raw === null) {
        return { status: 'empty' };
      }
      try {
        return { status: 'ok', data: JSON.parse(raw), raw };
      } catch (err) {
        return { status: 'corrupt', raw, error: err };
      }
    },

    /**
     * Atomically replaces the single primary state key.
     * Throws on QuotaExceededError or security errors without modifying prior persisted value.
     * @param {object} state
     * @returns {string} The serialized JSON payload persisted to primary storage
     */
    savePrimaryState(state) {
      const serialized = JSON.stringify(state);
      backend.setItem(STORAGE_KEYS.PRIMARY, serialized);
      return serialized;
    },

    /**
     * Saves a pre-operation recovery snapshot (never loaded as committed primary state).
     * @param {object} state
     */
    saveRecoverySnapshot(state) {
      const payload = JSON.stringify({
        capturedAt: new Date().toISOString(),
        state,
      });
      backend.setItem(STORAGE_KEYS.RECOVERY, payload);
    },

    /**
     * Reads the recovery snapshot if one exists and is structurally valid.
     * Returns null safely on corrupted JSON or malformed snapshot shapes.
     * @returns {{ capturedAt: string, state: object } | null}
     */
    loadRecoverySnapshot() {
      try {
        const raw = backend.getItem(STORAGE_KEYS.RECOVERY);
        if (raw === null) return null;
        const parsed = JSON.parse(raw);
        if (
          !isPlainRecord(parsed) ||
          !isValidIsoTimestamp(parsed.capturedAt) ||
          !isPlainRecord(parsed.state)
        ) {
          return null;
        }
        return parsed;
      } catch {
        return null;
      }
    },

    /**
     * Saves a pre-migration backup for older schema versions.
     * @param {number} oldVersion
     * @param {string} rawPayload
     */
    saveMigrationBackup(oldVersion, rawPayload) {
      const key = `${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}${oldVersion}_${Date.now()}`;
      backend.setItem(key, rawPayload);
    },

    /**
     * Quarantines corrupt raw primary text so it is preserved for inspection/export.
     * @param {string} rawPayload
     * @param {string} reason
     */
    quarantineCorruptPayload(rawPayload, reason) {
      const payload = JSON.stringify({
        quarantinedAt: new Date().toISOString(),
        reason,
        rawPayload,
      });
      backend.setItem(STORAGE_KEYS.QUARANTINE, payload);
    },

    /**
     * Reads quarantined corrupt data if present.
     * @returns {{ quarantinedAt: string, reason: string, rawPayload: string } | null}
     */
    loadQuarantinedPayload() {
      const raw = backend.getItem(STORAGE_KEYS.QUARANTINE);
      if (raw === null) return null;
      try {
        return JSON.parse(raw);
      } catch {
        return { quarantinedAt: '', reason: 'Unparseable quarantine', rawPayload: raw };
      }
    },

    /**
     * Clears primary key (used only during explicit reset).
     */
    clearPrimaryState() {
      backend.removeItem(STORAGE_KEYS.PRIMARY);
    },
  };
}
