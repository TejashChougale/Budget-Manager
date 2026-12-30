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
 * Probes host `localStorage` access safely without throwing `SecurityError`.
 * @param {typeof globalThis | Window | null | undefined} [scope]
 * @returns {{ storage: Storage | null, error: Error | null }}
 */
export function probeLocalStorage(scope = globalThis) {
  try {
    const storage = scope?.localStorage ?? null;
    if (!storage) {
      return { storage: null, error: new Error('No storage backend available') };
    }
    return { storage, error: null };
  } catch (err) {
    return {
      storage: null,
      error: err instanceof Error ? err : new Error(String(err || 'Storage access blocked')),
    };
  }
}

/**
 * Safely resolves host `localStorage` without throwing when browser storage is blocked.
 * @param {typeof globalThis | Window | null | undefined} [scope]
 * @returns {Storage | null}
 */
export function getSafeLocalStorage(scope = globalThis) {
  return probeLocalStorage(scope).storage;
}

/**
 * Wraps browser localStorage (or a test Storage mock) behind a single-key adapter.
 * Note: localStorage is a synchronous single-key string store and does not provide
 * multi-key ACID transactions; all primary state lives under STORAGE_KEYS.PRIMARY.
 * @param {Storage | null} [backend]
 */
export function createStorageAdapter(backend = undefined) {
  const resolvedBackend = backend === undefined ? getSafeLocalStorage() : backend;
  if (!resolvedBackend) {
    throw new Error('No storage backend available');
  }

  return {
    /**
     * Reads and JSON-parses the primary key.
     * @returns {{ status: 'empty' } | { status: 'ok', data: unknown, raw: string } | { status: 'corrupt', raw: string, error: Error } | { status: 'error', error: Error }}
     */
    loadPrimaryRaw() {
      let raw;
      try {
        raw = resolvedBackend.getItem(STORAGE_KEYS.PRIMARY);
      } catch (err) {
        return {
          status: 'error',
          error: err instanceof Error ? err : new Error(String(err || 'Storage read failed')),
        };
      }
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
      resolvedBackend.setItem(STORAGE_KEYS.PRIMARY, serialized);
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
      resolvedBackend.setItem(STORAGE_KEYS.RECOVERY, payload);
    },

    /**
     * Reads the recovery snapshot if one exists and is structurally valid.
     * Returns null safely on corrupted JSON or malformed snapshot shapes.
     * @returns {{ capturedAt: string, state: object } | null}
     */
    loadRecoverySnapshot() {
      try {
        const raw = resolvedBackend.getItem(STORAGE_KEYS.RECOVERY);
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
     * Deduplicates exact raw payloads and avoids overwriting distinct payloads
     * written within the same millisecond.
     * @param {number} oldVersion
     * @param {string} rawPayload
     * @returns {string} The storage key holding the backup
     */
    saveMigrationBackup(oldVersion, rawPayload) {
      const prefix = STORAGE_KEYS.MIGRATION_BACKUP_PREFIX;
      for (let i = 0; i < resolvedBackend.length; i += 1) {
        const existingKey = resolvedBackend.key(i);
        if (typeof existingKey === 'string' && existingKey.startsWith(prefix)) {
          if (resolvedBackend.getItem(existingKey) === rawPayload) {
            return existingKey;
          }
        }
      }

      const baseKey = `${prefix}${oldVersion}_${Date.now()}`;
      let key = baseKey;
      let suffix = 1;
      while (resolvedBackend.getItem(key) !== null) {
        key = `${baseKey}_${suffix}`;
        suffix += 1;
      }
      resolvedBackend.setItem(key, rawPayload);
      return key;
    },

    /**
     * Prunes older migration backups, keeping at most `maxCount` entries
     * sorted by numeric timestamp descending while always preserving `preserveKey`.
     * @param {string | null} [preserveKey]
     * @param {number} [maxCount]
     */
    pruneMigrationBackups(preserveKey = null, maxCount = 3) {
      const prefix = STORAGE_KEYS.MIGRATION_BACKUP_PREFIX;
      const keys = [];
      for (let i = 0; i < resolvedBackend.length; i += 1) {
        const k = resolvedBackend.key(i);
        if (typeof k === 'string' && k.startsWith(prefix)) {
          keys.push(k);
        }
      }
      if (keys.length <= maxCount) return;

      function parseBackupSortMeta(key) {
        const rest = key.slice(prefix.length);
        const parts = rest.split('_');
        const ts = Number(parts[1]);
        const seq = parts.length > 2 ? Number(parts[2]) : 0;
        return {
          ts: Number.isFinite(ts) ? ts : -1,
          seq: Number.isFinite(seq) ? seq : 0,
        };
      }

      keys.sort((a, b) => {
        const ma = parseBackupSortMeta(a);
        const mb = parseBackupSortMeta(b);
        if (mb.ts !== ma.ts) return mb.ts - ma.ts;
        if (mb.seq !== ma.seq) return mb.seq - ma.seq;
        return b.localeCompare(a);
      });

      const keep = new Set();
      if (preserveKey && keys.includes(preserveKey)) {
        keep.add(preserveKey);
      }
      for (const k of keys) {
        if (keep.size >= maxCount) break;
        keep.add(k);
      }
      for (const k of keys) {
        if (!keep.has(k)) {
          try {
            resolvedBackend.removeItem(k);
          } catch {
            // Best-effort cleanup after primary state is already persisted.
          }
        }
      }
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
      resolvedBackend.setItem(STORAGE_KEYS.QUARANTINE, payload);
    },

    /**
     * Reads quarantined corrupt data if present and validates its envelope shape.
     * Falls back to wrapping the raw quarantined text when envelope metadata is malformed.
     * @returns {{ quarantinedAt: string, reason: string, rawPayload: string } | null}
     */
    loadQuarantinedPayload() {
      let raw;
      try {
        raw = resolvedBackend.getItem(STORAGE_KEYS.QUARANTINE);
      } catch {
        return null;
      }
      if (raw === null) return null;
      try {
        const parsed = JSON.parse(raw);
        if (isPlainRecord(parsed) && typeof parsed.rawPayload === 'string') {
          return {
            quarantinedAt:
              typeof parsed.quarantinedAt === 'string' ? parsed.quarantinedAt : '',
            reason: typeof parsed.reason === 'string' ? parsed.reason : '',
            rawPayload: parsed.rawPayload,
          };
        }
        return {
          quarantinedAt: '',
          reason: 'Malformed quarantine metadata',
          rawPayload: raw,
        };
      } catch {
        return { quarantinedAt: '', reason: 'Unparseable quarantine', rawPayload: raw };
      }
    },

    /**
     * Clears primary key (used only during explicit reset).
     */
    clearPrimaryState() {
      resolvedBackend.removeItem(STORAGE_KEYS.PRIMARY);
    },
  };
}
