import { MAX_CYCLE_START_DAY, MIN_CYCLE_START_DAY } from '../../domain/constants.js';
import { formatPaiseINR, parseINRToPaise } from '../../domain/money.js';
import { getActivePeriod, getSortedPeriods } from '../../domain/periods.js';
import { previewBackupJSON, parseAndValidateCSVImport } from '../../storage/backup.js';
import { el, showToast } from '../dom.js';
import { formatCivilDateHuman, paiseToEditableString } from '../formatters.js';
import { createIcon } from '../icons.js';

/**
 * Renders Settings, Period Information & Closed Summaries, JSON/CSV Export,
 * Validated Backup Import with Preview, PWA Install, and Reset controls.
 * @param {object} store
 * @param {{ installPrompt?: object | null, onTriggerInstall?: () => void }} [pwaOpts]
 */
export function renderSettingsView(store, { installPrompt = null, onTriggerInstall } = {}) {
  const state = store.getState();
  const activePeriod = getActivePeriod(state);
  const closedPeriods = getSortedPeriods(state)
    .filter((p) => p.status === 'closed' && p.summary)
    .reverse();

  const errorBox = el('div', { className: 'form-error', role: 'alert', hidden: true });

  const allowanceInput = el('input', {
    id: 'set-allowance',
    type: 'text',
    inputMode: 'decimal',
    value: paiseToEditableString(state.allowancePlan.expectedMonthlyPaise),
  });
  const savingsTargetInput = el('input', {
    id: 'set-savings-target',
    type: 'text',
    inputMode: 'decimal',
    value: paiseToEditableString(state.settings.monthlySavingsTargetPaise),
  });
  const protectedReserveInput = el('input', {
    id: 'set-protected-reserve',
    type: 'text',
    inputMode: 'decimal',
    value: paiseToEditableString(state.settings.protectedReservePaise),
  });
  const defaultBucketSelect = el(
    'select',
    { id: 'set-default-bucket' },
    el('option', { value: 'upi', selected: state.settings.defaultSpendBucket === 'upi' }, 'UPI'),
    el('option', { value: 'cash', selected: state.settings.defaultSpendBucket === 'cash' }, 'Cash')
  );
  const rolloverModeSelect = el(
    'select',
    { id: 'set-rollover-mode' },
    el('option', { value: 'carry_forward', selected: state.settings.rolloverMode === 'carry_forward' }, 'Carry leftover Cash & UPI forward'),
    el('option', { value: 'sweep_to_savings', selected: state.settings.rolloverMode === 'sweep_to_savings' }, 'Auto-move eligible leftover Cash & UPI to Savings'),
    el('option', { value: 'cap_carryover', selected: state.settings.rolloverMode === 'cap_carryover' }, 'Cap leftover Cash & UPI & move excess to Savings')
  );

  const carryoverCapInput = el('input', {
    id: 'set-carryover-cap',
    type: 'text',
    inputMode: 'decimal',
    placeholder: 'e.g. 500',
    value:
      state.settings.carryoverCapPaise !== null
        ? paiseToEditableString(state.settings.carryoverCapPaise)
        : '0',
  });
  const carryoverCapField = el(
    'div',
    { className: 'field', hidden: state.settings.rolloverMode !== 'cap_carryover' },
    el('label', { for: 'set-carryover-cap' }, 'Carryover Cap (₹)'),
    carryoverCapInput,
    el('span', { className: 'field-hint' }, 'Max free Cash & UPI to keep; excess moves to Savings.')
  );
  rolloverModeSelect.addEventListener('change', () => {
    carryoverCapField.hidden = rolloverModeSelect.value !== 'cap_carryover';
  });

  const currentCycleDay = state.settings.pendingCycleStartDay ?? state.settings.cycleStartDay;
  const cycleDaySelect = el('select', { id: 'set-cycle-day' });
  for (let d = MIN_CYCLE_START_DAY; d <= MAX_CYCLE_START_DAY; d += 1) {
    cycleDaySelect.appendChild(
      el('option', { value: String(d), selected: d === currentCycleDay }, `Day ${d}`)
    );
  }

  const showPaiseCheckbox = el('input', {
    id: 'set-show-paise',
    type: 'checkbox',
    checked: state.settings.showPaiseInSummary,
  });

  const prefsForm = el(
    'form',
    {
      className: 'glass-card settings-card',
      noValidate: true,
      onSubmit: (event) => {
        event.preventDefault();
        errorBox.hidden = true;
        errorBox.textContent = '';

        try {
          const expectedMonthlyAllowancePaise = parseINRToPaise(
            allowanceInput.value.trim() || '0',
            { allowZero: true }
          );
          const monthlySavingsTargetPaise = parseINRToPaise(
            savingsTargetInput.value.trim() || '0',
            { allowZero: true }
          );
          const protectedReservePaise = parseINRToPaise(
            protectedReserveInput.value.trim() || '0',
            { allowZero: true }
          );
          const selectedCycle = Number(cycleDaySelect.value);
          const selectedRolloverMode = rolloverModeSelect.value;
          const carryoverCapPaise =
            selectedRolloverMode === 'cap_carryover'
              ? parseINRToPaise(carryoverCapInput.value.trim() || '0', { allowZero: true })
              : null;

          store.updateSettings({
            expectedMonthlyAllowancePaise,
            monthlySavingsTargetPaise,
            protectedReservePaise,
            pendingCycleStartDay: selectedCycle,
            defaultSpendBucket: defaultBucketSelect.value,
            rolloverMode: selectedRolloverMode,
            carryoverCapPaise,
            showPaiseInSummary: showPaiseCheckbox.checked,
          });
          showToast('Settings saved.', 'success');
        } catch (err) {
          errorBox.textContent = err.message || 'Invalid settings value.';
          errorBox.hidden = false;
        }
      },
    },
    el('h2', { className: 'card-title' }, 'Budget & Preferences'),
    errorBox,
    el(
      'div',
      { className: 'form-grid' },
      el('div', { className: 'field' }, el('label', { for: 'set-allowance' }, 'Monthly Allowance Target (₹)'), allowanceInput),
      el('div', { className: 'field' }, el('label', { for: 'set-savings-target' }, 'Monthly Savings Target (₹)'), savingsTargetInput),
      el('div', { className: 'field' }, el('label', { for: 'set-protected-reserve' }, 'Protected Reserve Buffer (₹)'), protectedReserveInput),
      el('div', { className: 'field' }, el('label', { for: 'set-default-bucket' }, 'Default Payment Source'), defaultBucketSelect),
      el('div', { className: 'field' }, el('label', { for: 'set-rollover-mode' }, 'Month-End Rollover Rule'), rolloverModeSelect),
      carryoverCapField,
      el(
        'div',
        { className: 'field' },
        el('label', { for: 'set-cycle-day' }, 'Cycle Start Day (next period)'),
        cycleDaySelect,
        el(
          'span',
          { className: 'field-hint' },
          state.settings.pendingCycleStartDay
            ? `Pending switch to Day ${state.settings.pendingCycleStartDay} on next period.`
            : `Currently Day ${state.settings.cycleStartDay}. Changes apply next period.`
        )
      )
    ),
    el(
      'label',
      { className: 'checkbox-row' },
      showPaiseCheckbox,
      el('span', {}, 'Always show .00 paise in summary figures')
    ),
    el(
      'div',
      { className: 'form-actions' },
      el('button', { type: 'submit', className: 'btn btn--primary' }, 'Save Preferences'),
      installPrompt && onTriggerInstall
        ? el(
            'button',
            { type: 'button', className: 'btn btn--secondary', onClick: onTriggerInstall },
            'Install App'
          )
        : null
    )
  );

  // Period Information & Closed Period Summaries
  const periodInfoCard = el(
    'section',
    { className: 'glass-card settings-card' },
    el('h2', { className: 'card-title' }, 'Period Information'),
    el(
      'div',
      { className: 'kv-list' },
      el(
        'div',
        { className: 'kv-row' },
        el('span', { className: 'text-muted' }, 'Active Period'),
        el(
          'strong',
          {},
          activePeriod
            ? `${formatCivilDateHuman(activePeriod.startDate)} – ${formatCivilDateHuman(activePeriod.endDate)}`
            : 'None'
        )
      ),
      el(
        'div',
        { className: 'kv-row' },
        el('span', { className: 'text-muted' }, 'Rollover Mode'),
        el(
          'strong',
          {},
          state.settings.rolloverMode === 'sweep_to_savings'
            ? 'Move leftover Cash & UPI to Savings'
            : state.settings.rolloverMode === 'cap_carryover'
              ? `Cap at ${formatPaiseINR(state.settings.carryoverCapPaise ?? 0)} & move excess`
              : 'Carry forward'
        )
      ),
      el(
        'div',
        { className: 'kv-row' },
        el('span', { className: 'text-muted' }, 'Total Periods / Ledger Entries'),
        el('strong', { className: 'tabular' }, `${Object.keys(state.periods).length} / ${state.ledger.length}`)
      )
    )
  );

  if (closedPeriods.length > 0) {
    const historyWrap = el('div', { className: 'kv-list' });
    historyWrap.appendChild(el('span', { className: 'field-hint' }, 'Closed Period Summaries:'));
    for (const cp of closedPeriods.slice(0, 4)) {
      const s = cp.summary;
      historyWrap.appendChild(
        el(
          'div',
          { className: 'kv-row' },
          el('span', { className: 'text-muted' }, `${formatCivilDateHuman(s.startDate)} – ${formatCivilDateHuman(s.endDate)}`),
          el(
            'span',
            { className: 'tabular' },
            `Spent ${formatPaiseINR(s.variableExpensePaise + s.fixedExpensePaise)} · Swept ${formatPaiseINR(s.sweptToSavingsPaise)}`
          )
        )
      );
    }
    periodInfoCard.appendChild(historyWrap);
  }

  // Backup & Restore Card (JSON + CSV + Validated Preview)
  const restoreInput = el('input', {
    id: 'restore-file-input',
    type: 'file',
    accept: '.json,application/json',
    className: 'sr-only',
  });
  const restoreError = el('div', { className: 'form-error', role: 'alert', hidden: true });
  const restoreConfirmBox = el('div', { className: 'confirm-box', hidden: true });
  let pendingBackupText = null;

  restoreInput.addEventListener('change', async () => {
    restoreError.hidden = true;
    restoreConfirmBox.hidden = true;
    const file = restoreInput.files?.[0];
    if (!file) return;

    try {
      const text = await file.text();
      const preview = previewBackupJSON(text, { today: store.getToday() });
      pendingBackupText = text;
      restoreConfirmBox.textContent = '';
      restoreConfirmBox.append(
        el(
          'strong',
          {},
          `Backup Preview: "${file.name}" (Schema v${preview.sourceSchemaVersion}${preview.migratedFromV1 ? ' → v2' : ''})`
        ),
        el(
          'p',
          {},
          `${preview.entryCount} entries · ${preview.periodCount} periods · ${preview.fixedRuleCount} fixed bills · ${preview.splitCount} splits`
        ),
        el(
          'p',
          { className: 'tabular' },
          `Balances: Cash ${formatPaiseINR(preview.balances.cash)} · UPI ${formatPaiseINR(preview.balances.upi)} · Savings ${formatPaiseINR(preview.balances.savings)}`
        ),
        el(
          'div',
          { className: 'confirm-box__actions' },
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--sm btn--primary',
              onClick: () => {
                try {
                  store.restoreCompleteBackup(pendingBackupText);
                  pendingBackupText = null;
                  restoreInput.value = '';
                  showToast('Backup restored successfully.', 'success');
                } catch (err) {
                  restoreError.textContent = `Restore failed: ${err.message}`;
                  restoreError.hidden = false;
                  restoreConfirmBox.hidden = true;
                }
              },
            },
            'Confirm Replace Data'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--sm btn--ghost',
              onClick: () => {
                pendingBackupText = null;
                restoreInput.value = '';
                restoreConfirmBox.hidden = true;
              },
            },
            'Cancel'
          )
        )
      );
      restoreConfirmBox.hidden = false;
    } catch (err) {
      pendingBackupText = null;
      restoreInput.value = '';
      restoreError.textContent = `Backup validation failed: ${err.message}`;
      restoreError.hidden = false;
    }
  });

  function downloadBlob(content, mimeType, filename) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  const csvInput = el('input', {
    id: 'import-csv-input',
    type: 'file',
    accept: '.csv,text/csv',
    className: 'sr-only',
  });
  const csvError = el('div', { className: 'form-error', role: 'alert', hidden: true });
  const csvConfirmBox = el('div', { className: 'confirm-box', hidden: true });
  let pendingCsvText = null;

  csvInput.addEventListener('change', async () => {
    csvError.hidden = true;
    csvConfirmBox.hidden = true;
    const file = csvInput.files?.[0];
    if (!file) return;

    try {
      const text = await file.text();
      const preview = parseAndValidateCSVImport(text, store.getState(), { today: store.getToday() });
      pendingCsvText = text;
      csvConfirmBox.textContent = '';
      csvConfirmBox.append(
        el(
          'strong',
          {},
          `CSV Transaction Import Preview: "${file.name}" (${preview.rowCount} valid rows)`
        ),
        el(
          'p',
          {},
          `Date range: ${formatCivilDateHuman(preview.dateRange.min)} – ${formatCivilDateHuman(preview.dateRange.max)}. Adds to active period without overwriting existing data.`
        ),
        el(
          'p',
          { className: 'tabular' },
          `Net wallet change: Cash ${formatPaiseINR(preview.deltaBalances.cash)} · UPI ${formatPaiseINR(preview.deltaBalances.upi)} · Savings ${formatPaiseINR(preview.deltaBalances.savings)}`
        ),
        el(
          'div',
          { className: 'confirm-box__actions' },
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--sm btn--primary',
              onClick: () => {
                try {
                  const res = store.importTransactionsFromCSV(pendingCsvText);
                  pendingCsvText = null;
                  csvInput.value = '';
                  showToast(`Imported ${res.importedCount} CSV transactions.`, 'success');
                } catch (err) {
                  csvError.textContent = `CSV import failed: ${err.message}`;
                  csvError.hidden = false;
                  csvConfirmBox.hidden = true;
                }
              },
            },
            `Confirm Import ${preview.rowCount} Transactions`
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--sm btn--ghost',
              onClick: () => {
                pendingCsvText = null;
                csvInput.value = '';
                csvConfirmBox.hidden = true;
              },
            },
            'Cancel'
          )
        )
      );
      csvConfirmBox.hidden = false;
    } catch (err) {
      pendingCsvText = null;
      csvInput.value = '';
      csvError.textContent = `CSV validation failed: ${err.message}`;
      csvError.hidden = false;
    }
  });

  const backupCard = el(
    'section',
    { className: 'glass-card settings-card' },
    el('h2', { className: 'card-title' }, 'Complete JSON Backup & Restore'),
    el(
      'p',
      { className: 'field-hint' },
      state.lastBackupAt
        ? `Last JSON backup: ${new Date(state.lastBackupAt).toLocaleString('en-IN')}. Restoring JSON replaces all app data.`
        : 'Restoring a JSON backup replaces all app data (settings, periods, fixed bills, splits, and ledger).'
    ),
    restoreError,
    restoreConfirmBox,
    el(
      'div',
      { className: 'button-row' },
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn--secondary',
          onClick: () => {
            const json = store.exportBackup();
            downloadBlob(json, 'application/json', `budget-manager-backup-${store.getToday()}.json`);
            showToast('Backup JSON downloaded.', 'success');
          },
        },
        createIcon('download', 16),
        'Export JSON'
      ),
      el(
        'label',
        { for: 'restore-file-input', className: 'btn btn--secondary', tabIndex: 0 },
        createIcon('upload', 16),
        'Restore JSON Backup'
      ),
      restoreInput
    ),
    el('h3', { className: 'card-title' }, 'CSV Transaction Export & Import'),
    el(
      'p',
      { className: 'field-hint' },
      'Import adds validated Budget Manager CSV transactions into your active period without replacing existing records or settings.'
    ),
    csvError,
    csvConfirmBox,
    el(
      'div',
      { className: 'button-row' },
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn--secondary',
          onClick: () => {
            const csv = store.exportCSV();
            downloadBlob(csv, 'text/csv;charset=utf-8', `budget-manager-ledger-${store.getToday()}.csv`);
            showToast('Ledger CSV downloaded.', 'success');
          },
        },
        createIcon('download', 16),
        'Export CSV'
      ),
      el(
        'label',
        { for: 'import-csv-input', className: 'btn btn--secondary', tabIndex: 0 },
        createIcon('upload', 16),
        'Import CSV Transactions'
      ),
      csvInput
    )
  );

  // Reset Data Card
  const resetConfirmBox = el('div', { className: 'confirm-box confirm-box--danger', hidden: true });
  const resetBtn = el(
    'button',
    {
      type: 'button',
      className: 'btn btn--danger-outline',
      onClick: () => {
        resetConfirmBox.textContent = '';
        resetConfirmBox.append(
          el(
            'p',
            {},
            'This clears all transactions, fixed bills, splits, periods, and settings back to onboarding.'
          ),
          el(
            'div',
            { className: 'confirm-box__actions' },
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn--sm btn--danger',
                onClick: () => {
                  store.resetAllData();
                  showToast('All data reset.', 'info');
                },
              },
              'Yes, Reset Everything'
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn--sm btn--ghost',
                onClick: () => {
                  resetConfirmBox.hidden = true;
                },
              },
              'Cancel'
            )
          )
        );
        resetConfirmBox.hidden = false;
      },
    },
    createIcon('trash', 16),
    'Reset All Data'
  );

  const dangerCard = el(
    'section',
    { className: 'glass-card settings-card' },
    el('h2', { className: 'card-title text-danger' }, 'Reset Data'),
    el('p', { className: 'field-hint' }, 'Export a JSON backup before resetting if you want to keep your history.'),
    resetConfirmBox,
    el('div', { className: 'button-row' }, resetBtn)
  );

  return el('div', { className: 'settings-stack' }, prefsForm, periodInfoCard, backupCard, dangerCard);
}
