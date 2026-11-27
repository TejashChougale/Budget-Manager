import { validateStateInvariants } from '../domain/validation.js';
import { migrateState } from './migrations.js';

/**
 * Serializes a complete AppState backup JSON string.
 * @param {object} state
 * @returns {string}
 */
export function exportBackupJSON(state) {
  return JSON.stringify(state, null, 2);
}

/**
 * Parses, migrates (if older schemaVersion), and validates a complete JSON backup.
 * Never merges with existing state; rejects any invalid backup cleanly.
 * @param {string} rawJson
 * @param {{ today?: string }} [options]
 * @returns {object} Validated AppState clone ready for atomic replacement
 */
export function parseAndValidateBackup(rawJson, { today } = {}) {
  if (typeof rawJson !== 'string' || rawJson.trim().length === 0) {
    throw new SyntaxError('Backup file is empty');
  }
  const parsed = JSON.parse(rawJson);
  const { state: migrated } = migrateState(parsed);
  validateStateInvariants(migrated, { today });
  return migrated;
}
