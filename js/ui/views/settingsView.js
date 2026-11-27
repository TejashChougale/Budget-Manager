import { MAX_CYCLE_START_DAY, MIN_CYCLE_START_DAY } from '../../domain/constants.js';
import { parseINRToPaise } from '../../domain/money.js';
import { getActivePeriod } from '../../domain/periods.js';
import { el, showToast } from '../dom.js';
import { formatCivilDateHuman, paiseToEditableString } from '../formatters.js';
import { createIcon } from '../icons.js';

/**
 * Renders Settings, Period Information, Backup/Restore, and Reset controls.
 * @param {object} store
 */
export function renderSettingsView(store) {
  const state = store.getState();
  const activePeriod = getActivePeriod(state);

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

          store.updateSettings({
            expectedMonthlyAllowancePaise,
            monthlySavingsTargetPaise,
            protectedReservePaise,
            pendingCycleStartDay: selectedCycle,
            defaultSpendBucket: defaultBucketSelect.value,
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
      el(
        'div',
        { className: 'field' },
        el('label', { for: 'set-allowance' }, 'Monthly Allowance Target (₹)'),
        allowanceInput
      ),
      el(
        'div',
        { className: 'field' },
        el('label', { for: 'set-savings-target' }, 'Monthly Savings Target (₹)'),
        savingsTargetInput
      ),
      el(
        'div',
        { className: 'field' },
        el('label', { for: 'set-protected-reserve' }, 'Protected Reserve Buffer (₹)'),
        protectedReserveInput
      ),
      el(
        'div',
        { className: 'field' },
        el('label', { for: 'set-default-bucket' }, 'Default Payment Source'),
        defaultBucketSelect
      ),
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
      el('button', { type: 'submit', className: 'btn btn--primary' }, 'Save Preferences')
    )
  );

  // Period Information Card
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
        el('strong', {}, 'Carry Forward (Phase 1)')
      ),
      el(
        'div',
        { className: 'kv-row' },
        el('span', { className: 'text-muted' }, 'Total Periods Tracked'),
        el('strong', { className: 'tabular' }, String(Object.keys(state.periods).length))
      ),
      el(
        'div',
        { className: 'kv-row' },
        el('span', { className: 'text-muted' }, 'Ledger Entries'),
        el('strong', { className: 'tabular' }, String(state.ledger.length))
      )
    )
  );

  // Backup & Restore Card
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
      const parsed = JSON.parse(text);
      const count = Array.isArray(parsed.ledger) ? parsed.ledger.length : 0;
      pendingBackupText = text;
      restoreConfirmBox.textContent = '';
      restoreConfirmBox.append(
        el(
          'p',
          {},
          `Replace all current data with backup "${file.name}" (${count} entries, schema v${parsed.schemaVersion})?`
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
            'Confirm Replace'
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
      restoreError.textContent = `Invalid JSON file: ${err.message}`;
      restoreError.hidden = false;
    }
  });

  const backupCard = el(
    'section',
    { className: 'glass-card settings-card' },
    el('h2', { className: 'card-title' }, 'Backup & Restore'),
    el(
      'p',
      { className: 'field-hint' },
      state.lastBackupAt
        ? `Last backup: ${new Date(state.lastBackupAt).toLocaleString('en-IN')}`
        : 'Export a JSON backup regularly. Offline browser data is stored locally on this device.'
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
            const blob = new Blob([json], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `budget-manager-backup-${store.getToday()}.json`;
            a.click();
            URL.revokeObjectURL(url);
            showToast('Backup JSON downloaded.', 'success');
          },
        },
        createIcon('download', 16),
        'Export JSON Backup'
      ),
      el(
        'label',
        { for: 'restore-file-input', className: 'btn btn--secondary', tabIndex: 0 },
        createIcon('upload', 16),
        'Restore Backup JSON'
      ),
      restoreInput
    )
  );

  // Reset Data Card with explicit confirmation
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
            'This clears all transactions, periods, and settings back to onboarding. A recovery snapshot will be kept in browser storage until overwritten.'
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
