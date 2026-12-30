import { computeBucketBalances, sortLedgerChronologically } from '../domain/balances.js';
import {
  EXPENSE_CATEGORIES,
  INCOME_SOURCES,
  MAX_NOTE_LENGTH,
  SPEND_BUCKETS,
  TRANSFER_ALLOWLIST,
} from '../domain/constants.js';
import { isValidCivilDate } from '../domain/dates.js';
import { parseINRToPaise, toSafePaiseNumber } from '../domain/money.js';
import { getActivePeriod } from '../domain/periods.js';
import { validateEntryMutation, validateStateInvariants } from '../domain/validation.js';
import { migrateState } from './migrations.js';

const EXPECTED_CSV_HEADERS = Object.freeze([
  'id',
  'effectiveDate',
  'periodKey',
  'type',
  'categoryOrDetail',
  'bucket',
  'fromBucket',
  'toBucket',
  'amountINR',
  'amountPaise',
  'note',
]);

/**
 * Serializes a complete AppState backup JSON string.
 * Includes transactions, wallet balances context (derived from ledger), settings,
 * fixed bills, split records, and period summaries.
 * @param {object} state
 * @returns {string}
 */
export function exportBackupJSON(state) {
  return JSON.stringify(state, null, 2);
}

function escapeCSVCell(value) {
  let str = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

function unescapeCSVExportFormulaGuard(str) {
  return str.replace(/^'([=+\-@\t\r])/, '$1');
}

function paiseToPlainINRDecimal(paise) {
  const p = BigInt(paise);
  const sign = p < 0n ? '-' : '';
  const abs = p < 0n ? -p : p;
  const whole = abs / 100n;
  const rem = (abs % 100n).toString().padStart(2, '0');
  return `${sign}${whole.toString()}.${rem}`;
}

const IMPORTABLE_TRANSFER_KINDS = new Set(['internal', 'save', 'withdraw_savings']);

function isImportableCSVEntry(entry, activePeriodKey) {
  if (!entry || !activePeriodKey || entry.periodKey !== activePeriodKey) return false;
  if (entry.type === 'allowance' || entry.type === 'income' || entry.type === 'expense') {
    return true;
  }
  return entry.type === 'transfer' && IMPORTABLE_TRANSFER_KINDS.has(entry.transferKind);
}

function formatLedgerCSVRows(entries) {
  const header = EXPECTED_CSV_HEADERS.join(',');
  const ordered = sortLedgerChronologically(entries || []);
  const rows = [header];

  for (const e of ordered) {
    const detail =
      e.category ||
      e.source ||
      e.transferKind ||
      e.reason ||
      '';

    const row = [
      escapeCSVCell(e.id),
      escapeCSVCell(e.effectiveDate),
      escapeCSVCell(e.periodKey),
      escapeCSVCell(e.type),
      escapeCSVCell(detail),
      escapeCSVCell(e.bucket ?? ''),
      escapeCSVCell(e.fromBucket ?? ''),
      escapeCSVCell(e.toBucket ?? ''),
      paiseToPlainINRDecimal(e.amountPaise),
      String(e.amountPaise),
      escapeCSVCell(e.note ?? ''),
    ].join(',');
    rows.push(row);
  }

  return rows.join('\r\n');
}

/**
 * Exports ledger transactions to RFC-4180 CSV with BigInt INR conversion.
 * @param {object} state
 * @returns {string}
 */
export function exportLedgerCSV(state) {
  return formatLedgerCSVRows(state.ledger || []);
}

/**
 * Exports only active-period standalone transactions supported by CSV import
 * (allowance, income, expense, and internal/save/withdraw_savings transfers).
 * Excludes system-generated rows (opening_balance, rollover_sweep), fixed_expense,
 * refunds, and closed-period entries.
 * @param {object} state
 * @returns {string}
 */
export function exportImportableLedgerCSV(state) {
  const activePeriodKey = getActivePeriod(state)?.periodKey ?? null;
  const importable = (state.ledger || []).filter((e) =>
    isImportableCSVEntry(e, activePeriodKey)
  );
  return formatLedgerCSVRows(importable);
}

/**
 * Strict RFC-4180 CSV parser supporting quoted fields, escaped quotes (""),
 * embedded commas, and embedded CRLF/LF newlines. Rejects malformed quoting.
 * @param {string} rawText
 * @returns {string[][]}
 */
export function parseRFC4180CSV(rawText) {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    throw new SyntaxError('CSV file is empty');
  }

  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  let fieldStarted = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (!fieldStarted && cell.length === 0 && ch === '"') {
      inQuotes = true;
      fieldStarted = true;
      continue;
    }

    if (ch === '"') {
      throw new SyntaxError(`Unexpected quote in unquoted CSV field at row ${rows.length + 1}`);
    }

    if (ch === ',') {
      row.push(cell);
      cell = '';
      fieldStarted = false;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') {
        i += 1;
      }
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      fieldStarted = false;
      continue;
    }

    fieldStarted = true;
    cell += ch;
  }

  if (inQuotes) {
    throw new SyntaxError('Malformed CSV: unclosed quoted field');
  }

  if (fieldStarted || row.length > 0 || cell.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

/**
 * Parses and validates a Budget Manager CSV file against the current AppState without mutating it.
 * Supports importing 'allowance', 'income', 'expense', and non-rollover 'transfer' transactions
 * into active periods only, rejecting duplicates, unsupported types, and invalid period references.
 *
 * @param {string} rawCsv
 * @param {object} currentState
 * @param {{ today?: string }} [options]
 * @returns {{
 *   entries: object[],
 *   rowCount: number,
 *   dateRange: { min: string, max: string },
 *   deltaBalances: { cash: number, upi: number, savings: number },
 *   projectedState: object
 * }}
 */
export function parseAndValidateCSVImport(rawCsv, currentState, { today } = {}) {
  if (!currentState?.onboardingCompleted) {
    throw new Error('Complete onboarding before importing CSV transactions');
  }

  const rows = parseRFC4180CSV(rawCsv);
  if (rows.length < 2) {
    throw new SyntaxError('CSV must include header row and at least one transaction row');
  }

  const header = rows[0];
  if (
    header.length !== EXPECTED_CSV_HEADERS.length ||
    !EXPECTED_CSV_HEADERS.every((col, idx) => header[idx].trim() === col)
  ) {
    throw new SyntaxError(
      `Invalid CSV header. Expected: ${EXPECTED_CSV_HEADERS.join(', ')}`
    );
  }

  const draft = structuredClone(currentState);
  const existingIds = new Set(draft.ledger.map((e) => e.id));
  const importedEntries = [];
  const nowIso = new Date().toISOString();

  for (let rIdx = 1; rIdx < rows.length; rIdx += 1) {
    const row = rows[rIdx];
    const lineNum = rIdx + 1;
    if (row.length !== EXPECTED_CSV_HEADERS.length) {
      throw new SyntaxError(
        `CSV row ${lineNum} has ${row.length} columns; expected ${EXPECTED_CSV_HEADERS.length}`
      );
    }

    const [
      rawId,
      rawEffectiveDate,
      rawPeriodKey,
      rawType,
      rawCategoryOrDetail,
      rawBucket,
      rawFromBucket,
      rawToBucket,
      amountINR,
      amountPaiseStr,
      rawNote,
    ] = row;

    const id = rawId.trim();
    const effectiveDate = rawEffectiveDate.trim();
    const periodKey = rawPeriodKey.trim();
    const type = rawType.trim();
    const categoryOrDetail = rawCategoryOrDetail.trim();
    const bucket = rawBucket.trim();
    const fromBucket = rawFromBucket.trim();
    const toBucket = rawToBucket.trim();
    if (!id || id.length > 100) {
      throw new TypeError(`CSV row ${lineNum}: invalid transaction id`);
    }
    if (existingIds.has(id)) {
      throw new Error(`CSV row ${lineNum}: duplicate transaction id "${id}"`);
    }
    existingIds.add(id);

    if (!isValidCivilDate(effectiveDate)) {
      throw new TypeError(`CSV row ${lineNum}: invalid effectiveDate "${effectiveDate}"`);
    }
    if (!isValidCivilDate(periodKey)) {
      throw new TypeError(`CSV row ${lineNum}: invalid periodKey "${periodKey}"`);
    }

    if (!/^\d+$/.test(amountPaiseStr.trim())) {
      throw new TypeError(`CSV row ${lineNum}: invalid integer amountPaise "${amountPaiseStr}"`);
    }
    const paiseBig = BigInt(amountPaiseStr.trim());
    if (paiseBig <= 0n) {
      throw new RangeError(`CSV row ${lineNum}: amountPaise must be > 0`);
    }
    const amountPaise = toSafePaiseNumber(paiseBig, `CSV row ${lineNum} amountPaise`);
    const parsedFromINR = parseINRToPaise(amountINR, { allowZero: false });
    if (parsedFromINR !== amountPaise) {
      throw new RangeError(
        `CSV row ${lineNum}: amountINR (${amountINR}) does not match amountPaise (${amountPaise})`
      );
    }

    const note = unescapeCSVExportFormulaGuard(rawNote).trim().slice(0, MAX_NOTE_LENGTH);

    let entry;
    if (type === 'allowance') {
      if (!SPEND_BUCKETS.includes(bucket) || fromBucket || toBucket) {
        throw new TypeError(`CSV row ${lineNum}: invalid allowance wallet fields`);
      }
      if (categoryOrDetail && categoryOrDetail !== 'allowance') {
        throw new TypeError(`CSV row ${lineNum}: invalid allowance detail "${categoryOrDetail}"`);
      }
      entry = {
        id,
        type: 'allowance',
        bucket,
        amountPaise,
        effectiveDate,
        periodKey,
        note,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    } else if (type === 'income') {
      if (!SPEND_BUCKETS.includes(bucket) || !INCOME_SOURCES.includes(categoryOrDetail) || fromBucket || toBucket) {
        throw new TypeError(`CSV row ${lineNum}: invalid income fields`);
      }
      entry = {
        id,
        type: 'income',
        bucket,
        source: categoryOrDetail,
        amountPaise,
        effectiveDate,
        periodKey,
        note,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    } else if (type === 'expense') {
      if (!SPEND_BUCKETS.includes(bucket) || !EXPENSE_CATEGORIES.includes(categoryOrDetail) || fromBucket || toBucket) {
        throw new TypeError(`CSV row ${lineNum}: invalid expense fields`);
      }
      entry = {
        id,
        type: 'expense',
        bucket,
        category: categoryOrDetail,
        amountPaise,
        effectiveDate,
        periodKey,
        note,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    } else if (type === 'transfer') {
      if (bucket || !['internal', 'save', 'withdraw_savings'].includes(categoryOrDetail)) {
        throw new TypeError(`CSV row ${lineNum}: unsupported or invalid transfer kind "${categoryOrDetail}"`);
      }
      const pair = `${fromBucket}->${toBucket}`;
      if (!TRANSFER_ALLOWLIST[categoryOrDetail].includes(pair)) {
        throw new TypeError(`CSV row ${lineNum}: invalid transfer wallets "${pair}"`);
      }
      entry = {
        id,
        type: 'transfer',
        transferKind: categoryOrDetail,
        fromBucket,
        toBucket,
        amountPaise,
        effectiveDate,
        periodKey,
        note,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    } else {
      throw new TypeError(
        `CSV row ${lineNum}: type "${type}" is not supported for CSV transaction import (use JSON backup restore for full state)`
      );
    }

    try {
      validateEntryMutation({ state: draft, action: 'create', entry, today });
    } catch (err) {
      throw new Error(`CSV row ${lineNum}: ${err.message}`);
    }

    draft.ledger.push(entry);
    importedEntries.push(entry);
  }

  validateStateInvariants(draft, { today });

  const beforeBalances = computeBucketBalances(currentState.ledger);
  const afterBalances = computeBucketBalances(draft.ledger);
  const dates = importedEntries.map((e) => e.effectiveDate).sort();

  return {
    entries: importedEntries,
    rowCount: importedEntries.length,
    dateRange: { min: dates[0], max: dates[dates.length - 1] },
    deltaBalances: {
      cash: toSafePaiseNumber(BigInt(afterBalances.cash) - BigInt(beforeBalances.cash)),
      upi: toSafePaiseNumber(BigInt(afterBalances.upi) - BigInt(beforeBalances.upi)),
      savings: toSafePaiseNumber(BigInt(afterBalances.savings) - BigInt(beforeBalances.savings)),
    },
    projectedState: draft,
  };
}

function parseValidatedBackupJson(rawJson, { today } = {}) {
  if (typeof rawJson !== 'string' || rawJson.trim().length === 0) {
    throw new SyntaxError('Backup file is empty');
  }
  const parsed = JSON.parse(rawJson);
  const sourceSchemaVersion =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed.schemaVersion
      : undefined;
  const { state: migrated } = migrateState(parsed);
  validateStateInvariants(migrated, { today });
  return { validatedState: migrated, sourceSchemaVersion };
}

/**
 * Parses, migrates (if older schemaVersion), and validates a complete JSON backup.
 * Never merges with existing state; rejects any invalid or corrupted backup cleanly.
 * @param {string} rawJson
 * @param {{ today?: string }} [options]
 * @returns {object} Validated AppState clone ready for atomic replacement
 */
export function parseAndValidateBackup(rawJson, { today } = {}) {
  return parseValidatedBackupJson(rawJson, { today }).validatedState;
}

/**
 * Parses, migrates, validates, and summarizes a backup JSON for preview before replacement.
 * @param {string} rawJson
 * @param {{ today?: string }} [options]
 */
export function previewBackupJSON(rawJson, { today } = {}) {
  const { validatedState, sourceSchemaVersion } = parseValidatedBackupJson(rawJson, { today });
  const balances = computeBucketBalances(validatedState.ledger);

  return {
    sourceSchemaVersion,
    migratedFromV1: sourceSchemaVersion === 1,
    migratedFromOlder: sourceSchemaVersion !== validatedState.schemaVersion,
    entryCount: validatedState.ledger.length,
    periodCount: Object.keys(validatedState.periods).length,
    fixedRuleCount: validatedState.fixedExpenseRules.length,
    recurringRuleCount: (validatedState.recurringRules || []).length,
    recurringOccurrenceCount: (validatedState.recurringOccurrences || []).length,
    splitCount: validatedState.splitRecords.length,
    goalCount: (validatedState.savingsGoals || []).length,
    shortcutCount: (validatedState.quickSpendShortcuts || []).length,
    balances,
    validatedState,
  };
}
