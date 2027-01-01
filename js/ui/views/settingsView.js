import {
  EXPENSE_CATEGORIES,
  INCOME_SOURCES,
  MAX_CYCLE_START_DAY,
  MAX_QUICK_SPEND_SHORTCUTS,
  MAX_SHORTCUT_NAME_LENGTH,
  MAX_TITLE_LENGTH,
  MIN_CYCLE_START_DAY,
  RECURRING_FREQUENCIES,
} from '../../domain/constants.js';
import { isValidCivilDate, parseCivilDate } from '../../domain/dates.js';
import { formatPaiseINR, parseINRToPaise } from '../../domain/money.js';
import { getActivePeriod, getSortedPeriods } from '../../domain/periods.js';
import { selectRecurringHistoryViewModel } from '../../state/selectors.js';
import { previewBackupJSON, parseAndValidateCSVImport } from '../../storage/backup.js';
import { applyRouteEntrance } from '../animate.js';
import { downloadBlob, el, showToast } from '../dom.js';
import {
  BUCKET_LABELS,
  CATEGORY_LABELS,
  INCOME_SOURCE_LABELS,
  RECURRING_FREQUENCY_LABELS,
  RECURRING_KIND_LABELS,
  formatCivilDateHuman,
  formatIsoDateLocalHuman,
  formatRecurringDetailLabel,
  paiseToEditableString,
} from '../formatters.js';
import { createIcon } from '../icons.js';

const MONTH_SHORT_NAMES = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

function describeScheduleRule(frequency, startDateStr, existingRule = null) {
  if (frequency === 'weekly') {
    return 'Repeats every 7 days from start date (no fixed day-of-month anchor).';
  }
  const anchor = isValidCivilDate(startDateStr)
    ? parseCivilDate(startDateStr).day
    : existingRule?.anchorDay ?? null;
  if (frequency === 'monthly') {
    return anchor
      ? `Anchored to day ${anchor} of each month (clamped on shorter months).`
      : 'Repeats monthly preserving the start date day of month.';
  }
  if (isValidCivilDate(startDateStr)) {
    const parsed = parseCivilDate(startDateStr);
    return `Anchored to ${MONTH_SHORT_NAMES[parsed.month - 1]} ${parsed.day} each year (Feb 29 uses Feb 28 in non-leap years).`;
  }
  return 'Repeats yearly on the start month and day.';
}

function buildRecurringRuleForm({
  mode,
  existingRule = null,
  defaultBucket = 'upi',
  today,
  onSubmitRule,
  onCancel,
}) {
  const isEdit = mode === 'edit' && Boolean(existingRule);
  const idPrefix = isEdit ? `rec-edit-${existingRule.id}` : 'rec-create';
  const formError = el('div', { className: 'form-error', role: 'alert', hidden: true });

  const initialKind = isEdit ? existingRule.kind : 'expense';
  const titleInput = el('input', {
    id: `${idPrefix}-title`,
    type: 'text',
    maxLength: MAX_TITLE_LENGTH,
    placeholder: 'e.g. Hostel Wi-Fi, Pocket Allowance',
    value: isEdit ? existingRule.title : '',
    required: true,
  });

  const kindOptions = [
    el('option', { value: 'expense', selected: initialKind === 'expense' }, 'Expense'),
    el('option', { value: 'income', selected: initialKind === 'income' }, 'Income'),
  ];
  if (initialKind === 'allowance') {
    kindOptions.push(el('option', { value: 'allowance', selected: true }, 'Allowance'));
  }
  const kindSelect = el('select', { id: `${idPrefix}-kind` }, kindOptions);

  const amountInput = el('input', {
    id: `${idPrefix}-amount`,
    type: 'text',
    inputMode: 'decimal',
    placeholder: 'e.g. 499',
    value: isEdit ? paiseToEditableString(existingRule.amountPaise) : '',
    required: true,
  });

  const frequencySelect = el('select', { id: `${idPrefix}-frequency` });
  for (const freq of RECURRING_FREQUENCIES) {
    frequencySelect.appendChild(
      el(
        'option',
        { value: freq, selected: (isEdit ? existingRule.frequency : 'monthly') === freq },
        RECURRING_FREQUENCY_LABELS[freq]
      )
    );
  }

  const startDateInput = el('input', {
    id: `${idPrefix}-start`,
    type: 'date',
    value: isEdit ? existingRule.startDate : today,
    required: true,
  });

  const nextDueDateInput = isEdit
    ? el('input', {
        id: `${idPrefix}-next-due`,
        type: 'date',
        value: existingRule.nextDueDate,
        required: true,
      })
    : null;

  const bucketSelect = el(
    'select',
    { id: `${idPrefix}-bucket` },
    el('option', { value: 'upi', selected: (isEdit ? existingRule.bucket : defaultBucket) === 'upi' }, 'UPI'),
    el('option', { value: 'cash', selected: (isEdit ? existingRule.bucket : defaultBucket) === 'cash' }, 'Cash')
  );

  const categorySelect = el('select', { id: `${idPrefix}-category` });
  for (const cat of EXPENSE_CATEGORIES) {
    categorySelect.appendChild(
      el('option', { value: cat, selected: isEdit ? existingRule.category === cat : cat === 'other' }, CATEGORY_LABELS[cat])
    );
  }
  const categoryField = el(
    'div',
    { className: 'field recurring-category-field' },
    el('label', { for: `${idPrefix}-category` }, 'Expense Category'),
    categorySelect
  );

  const sourceSelect = el('select', { id: `${idPrefix}-source` });
  for (const src of INCOME_SOURCES) {
    sourceSelect.appendChild(
      el('option', { value: src, selected: isEdit ? existingRule.source === src : src === 'other' }, INCOME_SOURCE_LABELS[src])
    );
  }
  const sourceField = el(
    'div',
    { className: 'field recurring-source-field' },
    el('label', { for: `${idPrefix}-source` }, 'Income Source'),
    sourceSelect
  );

  function syncKindFields() {
    const isExpense = kindSelect.value === 'expense';
    categoryField.hidden = !isExpense;
    categorySelect.disabled = !isExpense;
    sourceField.hidden = isExpense;
    sourceSelect.disabled = isExpense;
  }
  syncKindFields();
  kindSelect.addEventListener('change', syncKindFields);

  const scheduleHint = el('span', { className: 'field-hint recurring-schedule-hint' });
  function syncScheduleHint() {
    scheduleHint.textContent = describeScheduleRule(
      frequencySelect.value,
      startDateInput.value,
      existingRule
    );
  }
  syncScheduleHint();
  frequencySelect.addEventListener('change', syncScheduleHint);
  startDateInput.addEventListener('change', syncScheduleHint);

  const fieldsGrid = el(
    'div',
    { className: 'form-grid' },
    el('div', { className: 'field' }, el('label', { for: `${idPrefix}-title` }, 'Title'), titleInput),
    el('div', { className: 'field' }, el('label', { for: `${idPrefix}-kind` }, 'Type'), kindSelect),
    el('div', { className: 'field' }, el('label', { for: `${idPrefix}-amount` }, 'Amount (₹)'), amountInput),
    el('div', { className: 'field' }, el('label', { for: `${idPrefix}-frequency` }, 'Frequency'), frequencySelect),
    el('div', { className: 'field' }, el('label', { for: `${idPrefix}-start` }, 'Start Date'), startDateInput),
    isEdit
      ? el('div', { className: 'field' }, el('label', { for: `${idPrefix}-next-due` }, 'Next Due Date'), nextDueDateInput)
      : null,
    el('div', { className: 'field' }, el('label', { for: `${idPrefix}-bucket` }, 'Wallet'), bucketSelect),
    categoryField,
    sourceField
  );

  const formEl = el(
    'form',
    {
      className: 'split-subcard recurring-form',
      noValidate: true,
      onKeyDown: (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          onCancel?.();
        }
      },
      onSubmit: (event) => {
        event.preventDefault();
        formError.hidden = true;
        formError.textContent = '';

        try {
          const cleanTitle = titleInput.value.trim();
          if (!cleanTitle || cleanTitle.length > MAX_TITLE_LENGTH) {
            throw new TypeError(`Title is required (max ${MAX_TITLE_LENGTH} chars).`);
          }
          const amountPaise = parseINRToPaise(amountInput.value, { allowZero: false });
          if (!isValidCivilDate(startDateInput.value)) {
            throw new TypeError('Please enter a valid start date.');
          }
          if (isEdit && !isValidCivilDate(nextDueDateInput.value)) {
            throw new TypeError('Please enter a valid next due date.');
          }

          const selectedKind = kindSelect.value;
          const selectedBucket = bucketSelect.value;
          const selectedFreq = frequencySelect.value;

          if (!isEdit) {
            const payload = {
              title: cleanTitle,
              kind: selectedKind,
              frequency: selectedFreq,
              startDate: startDateInput.value,
              amountPaise,
              bucket: selectedBucket,
            };
            if (selectedKind === 'expense') {
              payload.category = categorySelect.value;
            } else {
              payload.source = sourceSelect.value;
            }
            onSubmitRule(payload);
            return;
          }

          const updates = {};
          if (cleanTitle !== existingRule.title) updates.title = cleanTitle;
          if (selectedKind !== existingRule.kind) updates.kind = selectedKind;
          if (amountPaise !== existingRule.amountPaise) updates.amountPaise = amountPaise;
          if (selectedBucket !== existingRule.bucket) updates.bucket = selectedBucket;

          if (selectedKind === 'expense') {
            if (selectedKind !== existingRule.kind || categorySelect.value !== existingRule.category) {
              updates.category = categorySelect.value;
            }
            if (existingRule.source !== null) {
              updates.source = null;
            }
          } else {
            if (selectedKind !== existingRule.kind || sourceSelect.value !== existingRule.source) {
              updates.source = sourceSelect.value;
            }
            if (existingRule.category !== null) {
              updates.category = null;
            }
          }

          if (selectedFreq !== existingRule.frequency) {
            updates.frequency = selectedFreq;
          }
          if (startDateInput.value !== existingRule.startDate) {
            updates.startDate = startDateInput.value;
          }
          if (nextDueDateInput.value !== existingRule.nextDueDate) {
            updates.nextDueDate = nextDueDateInput.value;
          }

          onSubmitRule(updates);
        } catch (err) {
          formError.textContent = err?.message || 'Unable to save recurring rule.';
          formError.hidden = false;
        }
      },
    },
    el('strong', { className: 'recurring-form__heading' }, isEdit ? `Edit "${existingRule.title}"` : 'New Recurring Rule'),
    formError,
    fieldsGrid,
    scheduleHint,
    isEdit
      ? el(
          'span',
          { className: 'field-hint' },
          'Editing preserves historical occurrences. Schedule fields only update if explicitly modified.'
        )
      : null,
    el(
      'div',
      { className: 'form-actions' },
      el('button', { type: 'submit', className: 'btn btn--sm btn--primary' }, isEdit ? 'Save Rule Changes' : 'Create Rule'),
      el('button', { type: 'button', className: 'btn btn--sm btn--ghost', onClick: () => onCancel?.() }, 'Cancel')
    )
  );

  return formEl;
}

/**
 * Renders Settings, Period Information & Closed Summaries, JSON/CSV Export,
 * Validated Backup Import with Preview, PWA Install, and Reset controls.
 * @param {object} store
 * @param {{
 *   installPrompt?: object | null,
 *   onTriggerInstall?: () => void,
 *   settingsUiState?: { restoreError: string | null, resetError: string | null, exportWarning?: string | null, exportError?: string | null },
 *   themeController?: {
 *     getPreference: () => 'light' | 'dark' | 'system',
 *     getResolvedTheme: () => 'light' | 'dark',
 *     setPreference: (pref: 'light' | 'dark' | 'system') => void,
 *     subscribe: (fn: () => void) => () => void
 *   } | null,
 *   onCleanup?: (fn: () => void) => void,
 *   onSettingsUiChange?: () => void
 * }} [options]
 */
export function renderSettingsView(
  store,
  {
    initialState = null,
    installPrompt = null,
    onTriggerInstall,
    settingsUiState = { restoreError: null, resetError: null, exportWarning: null, exportError: null },
    themeController = null,
    onCleanup,
    onSettingsUiChange,
    animateEntrance = false,
  } = {}
) {
  const state = initialState ?? store.getState();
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
      className: 'glass-card settings-card card-accent--amber',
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
    el(
      'div',
      { className: 'card-title-wrap' },
      el('span', { className: 'card-badge card-badge--amber' }, createIcon('target', 15)),
      el('h2', { className: 'card-title' }, 'Budget & Preferences')
    ),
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
      { className: 'checkbox-row', for: 'set-show-paise' },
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
    { className: 'glass-card settings-card card-accent--blue' },
    el(
      'div',
      { className: 'card-title-wrap' },
      el('span', { className: 'card-badge card-badge--blue' }, createIcon('calendar', 15)),
      el('h2', { className: 'card-title' }, 'Period Information')
    ),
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
  const exportWarning = el(
    'div',
    { className: 'confirm-box', role: 'status', hidden: !settingsUiState.exportWarning },
    settingsUiState.exportWarning || ''
  );
  const exportError = el(
    'div',
    { className: 'form-error', role: 'alert', hidden: !settingsUiState.exportError },
    settingsUiState.exportError || ''
  );
  const restoreError = el(
    'div',
    { className: 'form-error', role: 'alert', hidden: !settingsUiState.restoreError },
    settingsUiState.restoreError || ''
  );
  const restoreConfirmBox = el('div', { className: 'confirm-box', hidden: true });
  let pendingBackupText = null;
  let isRestoring = false;
  let restoreReadSeq = 0;

  restoreInput.addEventListener('change', async () => {
    const seq = ++restoreReadSeq;
    settingsUiState.restoreError = null;
    restoreError.hidden = true;
    restoreError.textContent = '';
    pendingBackupText = null;
    restoreConfirmBox.hidden = true;
    const file = restoreInput.files?.[0];
    if (!file) {
      restoreInput.value = '';
      return;
    }

    try {
      const text = await file.text();
      if (seq !== restoreReadSeq || !restoreInput.isConnected) {
        return;
      }
      const preview = previewBackupJSON(text, { today: store.getToday() });
      pendingBackupText = text;
      restoreConfirmBox.textContent = '';
      let cancelRestoreBtn = null;
      const confirmRestoreBtn = el(
        'button',
        {
          type: 'button',
          className: 'btn btn--sm btn--primary',
          onClick: async () => {
            if (isRestoring || !pendingBackupText || !confirmRestoreBtn.isConnected) return;
            isRestoring = true;
            settingsUiState.restoreError = null;
            restoreError.hidden = true;
            confirmRestoreBtn.disabled = true;
            confirmRestoreBtn.textContent = 'Restoring...';
            if (cancelRestoreBtn) cancelRestoreBtn.disabled = true;
            restoreInput.disabled = true;
            try {
              await store.restoreCompleteBackup(pendingBackupText);
              pendingBackupText = null;
              restoreInput.value = '';
              showToast('Backup restored successfully.', 'success');
            } catch (err) {
              const isConflict = err?.code === 'CONCURRENT_STORAGE_WRITE';
              const msg = isConflict
                ? 'Restore aborted: another tab modified your data. This tab has synced to the latest data; review it before restoring again.'
                : `Restore failed: ${err?.message || 'Unable to restore backup.'}`;
              pendingBackupText = null;
              restoreInput.value = '';
              settingsUiState.restoreError = msg;
              showToast(msg, 'danger');
              if (restoreError.isConnected) {
                restoreError.textContent = msg;
                restoreError.hidden = false;
                restoreConfirmBox.hidden = true;
              } else {
                onSettingsUiChange?.();
              }
            } finally {
              isRestoring = false;
              if (confirmRestoreBtn.isConnected) {
                confirmRestoreBtn.disabled = false;
                confirmRestoreBtn.textContent = 'Confirm Replace Data';
                if (cancelRestoreBtn) cancelRestoreBtn.disabled = false;
                restoreInput.disabled = false;
              }
            }
          },
        },
        'Confirm Replace Data'
      );
      cancelRestoreBtn = el(
        'button',
        {
          type: 'button',
          className: 'btn btn--sm btn--ghost',
          onClick: () => {
            restoreReadSeq += 1;
            pendingBackupText = null;
            restoreInput.value = '';
            restoreConfirmBox.hidden = true;
          },
        },
        'Cancel'
      );
      restoreConfirmBox.append(
        el(
          'strong',
          {},
          `Backup Preview: "${file.name}" (Schema v${preview.sourceSchemaVersion}${preview.migratedFromOlder ? ` → v${preview.validatedState.schemaVersion}` : ''})`
        ),
        el(
          'p',
          {},
          `${preview.entryCount} entries · ${preview.periodCount} periods · ${preview.fixedRuleCount} fixed bills · ${preview.recurringRuleCount} recurring rules · ${preview.recurringOccurrenceCount} occurrences · ${preview.splitCount} splits`
        ),
        el(
          'p',
          { className: 'tabular' },
          `Balances: Cash ${formatPaiseINR(preview.balances.cash)} · UPI ${formatPaiseINR(preview.balances.upi)} · Savings ${formatPaiseINR(preview.balances.savings)}`
        ),
        el('div', { className: 'confirm-box__actions' }, confirmRestoreBtn, cancelRestoreBtn)
      );
      restoreConfirmBox.hidden = false;
    } catch (err) {
      if (seq !== restoreReadSeq || !restoreInput.isConnected) {
        return;
      }
      pendingBackupText = null;
      restoreInput.value = '';
      const msg = `Backup validation failed: ${err?.message || 'Invalid backup file.'}`;
      settingsUiState.restoreError = msg;
      restoreError.textContent = msg;
      restoreError.hidden = false;
    }
  });


  const csvInput = el('input', {
    id: 'import-csv-input',
    type: 'file',
    accept: '.csv,text/csv',
    className: 'sr-only',
  });
  const csvError = el(
    'div',
    { className: 'form-error', role: 'alert', hidden: !settingsUiState.csvError },
    settingsUiState.csvError || ''
  );
  const csvConfirmBox = el('div', { className: 'confirm-box', hidden: true });
  let pendingCsvText = null;
  let isImportingCsv = false;
  let csvReadSeq = 0;

  csvInput.addEventListener('change', async () => {
    const seq = ++csvReadSeq;
    settingsUiState.csvError = null;
    csvError.hidden = true;
    csvError.textContent = '';
    pendingCsvText = null;
    csvConfirmBox.hidden = true;
    const file = csvInput.files?.[0];
    if (!file) {
      csvInput.value = '';
      return;
    }

    try {
      const text = await file.text();
      if (seq !== csvReadSeq || !csvInput.isConnected) {
        return;
      }
      const preview = parseAndValidateCSVImport(text, store.getState(), { today: store.getToday() });
      pendingCsvText = text;
      csvConfirmBox.textContent = '';
      let cancelCsvBtn = null;
      const confirmCsvBtn = el(
        'button',
        {
          type: 'button',
          className: 'btn btn--sm btn--primary',
          onClick: () => {
            if (isImportingCsv || !pendingCsvText || !confirmCsvBtn.isConnected) return;
            isImportingCsv = true;
            settingsUiState.csvError = null;
            csvError.hidden = true;
            confirmCsvBtn.disabled = true;
            confirmCsvBtn.textContent = 'Importing...';
            if (cancelCsvBtn) cancelCsvBtn.disabled = true;
            csvInput.disabled = true;
            try {
              const res = store.importTransactionsFromCSV(pendingCsvText);
              pendingCsvText = null;
              csvInput.value = '';
              csvConfirmBox.hidden = true;
              showToast(`Imported ${res.importedCount} CSV transactions.`, 'success');
            } catch (err) {
              const isConflict = err?.code === 'CONCURRENT_STORAGE_WRITE';
              const msg = isConflict
                ? 'CSV import aborted: another tab modified your data. This tab has synced to the latest data; review it before importing again.'
                : `CSV import failed: ${err?.message || 'Unable to import CSV.'}`;
              pendingCsvText = null;
              csvInput.value = '';
              settingsUiState.csvError = msg;
              showToast(msg, 'danger');
              if (csvError.isConnected) {
                csvError.textContent = msg;
                csvError.hidden = false;
                csvConfirmBox.hidden = true;
              } else {
                onSettingsUiChange?.();
              }
            } finally {
              isImportingCsv = false;
              if (confirmCsvBtn.isConnected) {
                confirmCsvBtn.disabled = false;
                confirmCsvBtn.textContent = `Confirm Import ${preview.rowCount} Transactions`;
                if (cancelCsvBtn) cancelCsvBtn.disabled = false;
                csvInput.disabled = false;
              }
            }
          },
        },
        `Confirm Import ${preview.rowCount} Transactions`
      );
      cancelCsvBtn = el(
        'button',
        {
          type: 'button',
          className: 'btn btn--sm btn--ghost',
          onClick: () => {
            csvReadSeq += 1;
            pendingCsvText = null;
            csvInput.value = '';
            csvConfirmBox.hidden = true;
          },
        },
        'Cancel'
      );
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
        el('div', { className: 'confirm-box__actions' }, confirmCsvBtn, cancelCsvBtn)
      );
      csvConfirmBox.hidden = false;
    } catch (err) {
      if (seq !== csvReadSeq || !csvInput.isConnected) {
        return;
      }
      pendingCsvText = null;
      csvInput.value = '';
      const msg = `CSV validation failed: ${err?.message || 'Invalid CSV file.'}`;
      settingsUiState.csvError = msg;
      csvError.textContent = msg;
      csvError.hidden = false;
    }
  });

  function runCsvExportAction(generateCsv, filename, successMessage) {
    settingsUiState.csvError = null;
    csvError.hidden = true;
    csvError.textContent = '';
    try {
      const csv = generateCsv();
      downloadBlob(csv, 'text/csv;charset=utf-8', filename);
      showToast(successMessage, 'success');
    } catch (err) {
      const msg = `CSV export failed: ${err?.message || 'Unable to generate or download ledger CSV.'}`;
      settingsUiState.csvError = msg;
      showToast(msg, 'danger');
      if (csvError.isConnected) {
        csvError.textContent = msg;
        csvError.hidden = false;
      } else {
        onSettingsUiChange?.();
      }
    }
  }

  const backupCard = el(
    'section',
    { className: 'glass-card settings-card card-accent--teal' },
    el(
      'div',
      { className: 'card-title-wrap' },
      el('span', { className: 'card-badge card-badge--teal' }, createIcon('download', 15)),
      el('h2', { className: 'card-title' }, 'Complete JSON Backup & Restore')
    ),
    el(
      'p',
      { className: 'field-hint' },
      state.lastBackupAt
        ? `Last JSON backup: ${new Date(state.lastBackupAt).toLocaleString('en-IN')}. Restoring JSON replaces all app data.`
        : 'Restoring a JSON backup replaces all app data (settings, periods, fixed bills, splits, and ledger).'
    ),
    exportWarning,
    exportError,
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
            settingsUiState.exportWarning = null;
            settingsUiState.exportError = null;
            exportWarning.hidden = true;
            exportWarning.textContent = '';
            exportError.hidden = true;
            exportError.textContent = '';

            let metadataError = null;
            try {
              const json = store.exportBackup({
                onMetadataError: (err) => {
                  metadataError = err;
                },
              });
              downloadBlob(
                json,
                'application/json',
                `budget-manager-backup-${store.getToday()}.json`
              );

              if (metadataError) {
                const isConflict = metadataError?.code === 'CONCURRENT_STORAGE_WRITE';
                const warningMsg = isConflict
                  ? 'Backup JSON downloaded, but the last backup timestamp could not be updated because another tab modified your data.'
                  : `Backup JSON downloaded, but the last backup timestamp could not be saved (${metadataError?.message || 'storage write error'}).`;
                settingsUiState.exportWarning = warningMsg;
                showToast(warningMsg, 'warning');
                if (exportWarning.isConnected) {
                  exportWarning.textContent = warningMsg;
                  exportWarning.hidden = false;
                } else {
                  onSettingsUiChange?.();
                }
              } else {
                showToast('Backup JSON downloaded.', 'success');
              }
            } catch (err) {
              const msg = `Backup export failed: ${err?.message || 'Unable to generate or download backup JSON.'}`;
              settingsUiState.exportError = msg;
              showToast(msg, 'danger');
              if (exportError.isConnected) {
                exportError.textContent = msg;
                exportError.hidden = false;
              } else {
                onSettingsUiChange?.();
              }
            }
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
              runCsvExportAction(
                () => store.exportCSV(),
                `budget-manager-ledger-${store.getToday()}.csv`,
                'Ledger CSV downloaded.'
              );
            },
          },
          createIcon('download', 16),
          'Export CSV'
        ),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--secondary',
            onClick: () => {
              runCsvExportAction(
                () => store.exportImportableCSV(),
                `budget-manager-importable-${store.getToday()}.csv`,
                'Importable ledger CSV downloaded.'
              );
            },
          },
          createIcon('download', 16),
          'Export Importable CSV'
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
  const resetError = el(
    'div',
    { className: 'form-error', role: 'alert', hidden: !settingsUiState.resetError },
    settingsUiState.resetError || ''
  );
  const resetConfirmBox = el('div', { className: 'confirm-box confirm-box--danger', hidden: true });
  let isResetting = false;
  const resetBtn = el(
    'button',
    {
      type: 'button',
      className: 'btn btn--danger-outline',
      onClick: () => {
        settingsUiState.resetError = null;
        resetError.hidden = true;
        resetError.textContent = '';
        resetConfirmBox.textContent = '';
        let cancelResetBtn = null;
        const confirmResetBtn = el(
          'button',
          {
            type: 'button',
            className: 'btn btn--sm btn--danger',
            onClick: async () => {
              if (isResetting) return;
              isResetting = true;
              settingsUiState.resetError = null;
              resetError.hidden = true;
              confirmResetBtn.disabled = true;
              confirmResetBtn.textContent = 'Resetting...';
              if (cancelResetBtn) cancelResetBtn.disabled = true;
              resetBtn.disabled = true;
              try {
                await store.resetAllData();
                showToast('All data reset.', 'info');
              } catch (err) {
                const isConflict = err?.code === 'CONCURRENT_STORAGE_WRITE';
                const msg = isConflict
                  ? 'Reset aborted: another tab modified your data. This tab has synced to the latest data; review it before resetting again.'
                  : `Reset failed: ${err?.message || 'Unable to reset data.'}`;
                settingsUiState.resetError = msg;
                showToast(msg, 'danger');
                if (resetError.isConnected) {
                  resetError.textContent = msg;
                  resetError.hidden = false;
                  resetConfirmBox.hidden = true;
                } else {
                  onSettingsUiChange?.();
                }
              } finally {
                isResetting = false;
                if (confirmResetBtn.isConnected) {
                  confirmResetBtn.disabled = false;
                  confirmResetBtn.textContent = 'Yes, Reset Everything';
                  if (cancelResetBtn) cancelResetBtn.disabled = false;
                  resetBtn.disabled = false;
                }
              }
            },
          },
          'Yes, Reset Everything'
        );
        cancelResetBtn = el(
          'button',
          {
            type: 'button',
            className: 'btn btn--sm btn--ghost',
            onClick: () => {
              resetConfirmBox.hidden = true;
            },
          },
          'Cancel'
        );
        resetConfirmBox.append(
          el(
            'p',
            {},
            'This clears all transactions, fixed bills, splits, periods, and settings back to onboarding.'
          ),
          el('div', { className: 'confirm-box__actions' }, confirmResetBtn, cancelResetBtn)
        );
        resetConfirmBox.hidden = false;
      },
    },
    createIcon('trash', 16),
    'Reset All Data'
  );

  const dangerCard = el(
    'section',
    { className: 'glass-card settings-card reset-data-card card-accent--rose' },
    el(
      'div',
      { className: 'card-title-wrap' },
      el('span', { className: 'card-badge card-badge--rose' }, createIcon('alert', 15)),
      el('h2', { className: 'card-title text-danger' }, 'Reset Data')
    ),
    el('p', { className: 'field-hint' }, 'Export a JSON backup before resetting if you want to keep your history.'),
    resetError,
    resetConfirmBox,
    el('div', { className: 'button-row' }, resetBtn)
  );

  // Quick Spend Shortcuts Management Card
  const shortcutsCard = el('section', { className: 'glass-card settings-card card-accent--rose' });
  let editingShortcutId = null;
  let showAddShortcut = false;

  function renderShortcutsCard(stateSnapshot = null) {
    shortcutsCard.textContent = '';
    const latestState = stateSnapshot ?? store.getState();
    const shortcuts = latestState.quickSpendShortcuts || [];
    const scErr = el('div', { className: 'form-error', role: 'alert', hidden: true });

    shortcutsCard.append(
      el(
        'div',
        { className: 'card-head card-head--compact' },
        el(
          'div',
          { className: 'card-title-wrap' },
          el('span', { className: 'card-badge card-badge--rose' }, createIcon('expense', 15)),
          el('h2', { className: 'card-title' }, 'Quick Spend Shortcuts')
        ),
        shortcuts.length < MAX_QUICK_SPEND_SHORTCUTS
          ? el(
              'button',
              {
                type: 'button',
                className: 'btn btn--xs btn--primary',
                onClick: () => {
                  showAddShortcut = !showAddShortcut;
                  renderShortcutsCard();
                },
              },
              showAddShortcut ? 'Close' : '+ Add'
            )
          : el('span', { className: 'field-hint' }, `Max ${MAX_QUICK_SPEND_SHORTCUTS}`)
      ),
      el('p', { className: 'field-hint' }, 'One-tap chips on the Dashboard using your active Cash/UPI toggle.'),
      scErr
    );

    if (showAddShortcut) {
      const addName = el('input', {
        type: 'text',
        maxLength: MAX_SHORTCUT_NAME_LENGTH,
        placeholder: 'e.g. Coffee',
        'aria-label': 'Shortcut name',
      });
      const addAmt = el('input', {
        type: 'text',
        inputMode: 'decimal',
        placeholder: 'e.g. 25',
        'aria-label': 'Shortcut amount in INR',
      });
      const addCat = el('select', { 'aria-label': 'Shortcut category' });
      for (const c of EXPENSE_CATEGORIES) {
        addCat.appendChild(el('option', { value: c, selected: c === 'chai_snacks' }, CATEGORY_LABELS[c]));
      }
      shortcutsCard.appendChild(
        el(
          'form',
          {
            className: 'split-subcard',
            noValidate: true,
            onSubmit: (e) => {
              e.preventDefault();
              scErr.hidden = true;
              try {
                const amountPaise = parseINRToPaise(addAmt.value, { allowZero: false });
                store.addQuickSpendShortcut({ name: addName.value, amountPaise, category: addCat.value });
                showAddShortcut = false;
                showToast('Quick shortcut added.', 'success');
              } catch (err) {
                scErr.textContent = err.message;
                scErr.hidden = false;
              }
            },
          },
          el('div', { className: 'form-grid' }, addName, addAmt, addCat),
          el('div', { className: 'form-actions' }, el('button', { type: 'submit', className: 'btn btn--sm btn--primary' }, 'Save Shortcut'))
        )
      );
    }

    if (shortcuts.length === 0) {
      shortcutsCard.appendChild(el('p', { className: 'empty-hint' }, 'No quick shortcuts configured. Add one above.'));
      return;
    }

    const list = el('div', { className: 'tx-list' });
    shortcuts.forEach((sc, idx) => {
      const isEditing = editingShortcutId === sc.id;
      const wrap = el('div', { className: 'bill-row-wrap' });
      wrap.appendChild(
        el(
          'div',
          { className: 'tx-row' },
          el(
            'div',
            { className: 'tx-row__main' },
            el('div', { className: 'tx-row__title' }, `${formatPaiseINR(sc.amountPaise, { showPaise: false })} · ${sc.name}`),
            el('div', { className: 'tx-row__sub' }, CATEGORY_LABELS[sc.category] || sc.category)
          ),
          el(
            'div',
            { className: 'tx-actions' },
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn--xs btn--ghost',
                disabled: idx === 0,
                'aria-label': `Move ${sc.name} up`,
                onClick: () => store.moveQuickSpendShortcut(sc.id, 'up'),
              },
              createIcon('arrowUp', 13)
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn--xs btn--ghost',
                disabled: idx === shortcuts.length - 1,
                'aria-label': `Move ${sc.name} down`,
                onClick: () => store.moveQuickSpendShortcut(sc.id, 'down'),
              },
              createIcon('arrowDown', 13)
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'icon-btn',
                'aria-label': `Edit ${sc.name}`,
                onClick: () => {
                  editingShortcutId = isEditing ? null : sc.id;
                  renderShortcutsCard();
                },
              },
              createIcon('edit', 14)
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'icon-btn icon-btn--danger',
                'aria-label': `Delete ${sc.name}`,
                onClick: () => {
                  store.deleteQuickSpendShortcut(sc.id);
                  showToast(`Removed shortcut "${sc.name}".`, 'info');
                },
              },
              createIcon('trash', 14)
            )
          )
        )
      );

      if (isEditing) {
        const editName = el('input', {
          type: 'text',
          maxLength: MAX_SHORTCUT_NAME_LENGTH,
          value: sc.name,
          'aria-label': 'Edit shortcut name',
        });
        const editAmt = el('input', {
          type: 'text',
          inputMode: 'decimal',
          value: paiseToEditableString(sc.amountPaise),
          'aria-label': 'Edit shortcut amount in INR',
        });
        const editCat = el('select', { 'aria-label': 'Edit shortcut category' });
        for (const c of EXPENSE_CATEGORIES) {
          editCat.appendChild(el('option', { value: c, selected: c === sc.category }, CATEGORY_LABELS[c]));
        }
        wrap.appendChild(
          el(
            'form',
            {
              className: 'split-subcard',
              noValidate: true,
              onSubmit: (e) => {
                e.preventDefault();
                scErr.hidden = true;
                try {
                  const amountPaise = parseINRToPaise(editAmt.value, { allowZero: false });
                  store.updateQuickSpendShortcut(sc.id, { name: editName.value, amountPaise, category: editCat.value });
                  editingShortcutId = null;
                  showToast('Shortcut updated.', 'success');
                } catch (err) {
                  scErr.textContent = err.message;
                  scErr.hidden = false;
                }
              },
            },
            el('div', { className: 'form-grid' }, editName, editAmt, editCat),
            el('div', { className: 'form-actions' }, el('button', { type: 'submit', className: 'btn btn--sm btn--primary' }, 'Update Shortcut'))
          )
        );
      }

      list.appendChild(wrap);
    });
    shortcutsCard.appendChild(list);
  }
  renderShortcutsCard(state);

  // Recurring Transactions Management & Occurrence History Card
  const recurringSettingsCard = el('section', {
    className: 'glass-card settings-card recurring-settings-card card-accent--violet',
    'aria-label': 'Recurring Transactions Management',
  });
  let showAddRecurring = false;
  let editingRecurringId = null;
  let confirmDeleteRecurringId = null;
  let recurringRuleActionError = null;

  function renderRecurringSettingsCard(stateSnapshot = null) {
    recurringSettingsCard.textContent = '';
    const latestState = stateSnapshot ?? store.getState();
    const rules = latestState.recurringRules || [];
    const historyItems = selectRecurringHistoryViewModel(latestState);
    const today = store.getToday();

    recurringSettingsCard.append(
      el(
        'div',
        { className: 'card-head card-head--compact' },
        el(
          'div',
          { className: 'card-title-wrap' },
          el('span', { className: 'card-badge card-badge--violet' }, createIcon('calendar', 15)),
          el('h2', { className: 'card-title' }, 'Recurring Transactions')
        ),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--xs btn--primary',
            onClick: () => {
              showAddRecurring = !showAddRecurring;
              if (showAddRecurring) {
                editingRecurringId = null;
                confirmDeleteRecurringId = null;
              }
              recurringRuleActionError = null;
              renderRecurringSettingsCard();
            },
          },
          showAddRecurring ? 'Close' : '+ Add Rule'
        )
      ),
      el(
        'p',
        { className: 'field-hint' },
        'Manage weekly, monthly, or yearly income and expense schedules. Rules prompt you to Confirm or Skip on the Dashboard and never auto-post.'
      )
    );

    if (recurringRuleActionError) {
      recurringSettingsCard.appendChild(
        el('div', { className: 'form-error', role: 'alert' }, recurringRuleActionError)
      );
    }

    if (showAddRecurring) {
      recurringSettingsCard.appendChild(
        buildRecurringRuleForm({
          mode: 'create',
          defaultBucket: latestState.settings.defaultSpendBucket,
          today,
          onCancel: () => {
            showAddRecurring = false;
            renderRecurringSettingsCard();
          },
          onSubmitRule: (payload) => {
            store.addRecurringRule(payload);
            showAddRecurring = false;
            showToast(`Added recurring rule "${payload.title}".`, 'success');
          },
        })
      );
    }

    if (rules.length === 0) {
      recurringSettingsCard.appendChild(
        el(
          'p',
          { className: 'empty-hint' },
          'No recurring rules configured yet. Add rent, mess fees, subscriptions, or regular pocket money above.'
        )
      );
    } else {
      const ruleList = el('div', { className: 'tx-list recurring-rules-list' });
      for (const rule of rules) {
        const isEditing = editingRecurringId === rule.id;
        const isConfirmingDelete = confirmDeleteRecurringId === rule.id;
        const isPaused = rule.status === 'paused';
        const isCredit = rule.kind === 'income' || rule.kind === 'allowance';
        const tone = isCredit ? 'positive' : 'negative';
        const detailLabel = formatRecurringDetailLabel(rule);
        const freqLabel = RECURRING_FREQUENCY_LABELS[rule.frequency] || rule.frequency;
        const anchorNote =
          rule.frequency !== 'weekly' && Number.isInteger(rule.anchorDay)
            ? ` (Day ${rule.anchorDay})`
            : '';

        const metaParts = [
          RECURRING_KIND_LABELS[rule.kind] || rule.kind,
          BUCKET_LABELS[rule.bucket] || rule.bucket,
          detailLabel,
          `${freqLabel}${anchorNote}`,
          `Starts ${formatCivilDateHuman(rule.startDate)}`,
          `Next due ${formatCivilDateHuman(rule.nextDueDate)}`,
        ].filter(Boolean);

        const wrap = el('div', {
          className: `bill-row-wrap recurring-rule-wrap ${isPaused ? 'recurring-rule-wrap--paused' : ''}`,
          dataset: { ruleId: rule.id },
        });

        wrap.appendChild(
          el(
            'div',
            { className: 'tx-row' },
            el(
              'div',
              { className: 'tx-row__main' },
              el(
                'div',
                { className: 'recurring-row__title-line' },
                el('span', { className: 'tx-row__title' }, rule.title),
                el(
                  'span',
                  { className: `pill ${isPaused ? 'pill--warning' : 'pill--accent'}` },
                  isPaused ? 'Paused' : 'Active'
                )
              ),
              el('div', { className: 'tx-row__sub recurring-row__meta' }, metaParts.join(' · '))
            ),
            el(
              'div',
              { className: 'tx-row__right' },
              el(
                'div',
                { className: `tx-row__amt tabular tx-amt--${tone}` },
                `${isCredit ? '+' : '-'}${formatPaiseINR(rule.amountPaise)}`
              ),
              el(
                'div',
                { className: 'tx-actions' },
                isPaused
                  ? el(
                      'button',
                      {
                        type: 'button',
                        className: 'btn btn--xs btn--primary',
                        'aria-label': `Resume ${rule.title}`,
                        onClick: () => {
                          recurringRuleActionError = null;
                          try {
                            store.resumeRecurringRule(rule.id);
                            showToast(`Resumed "${rule.title}".`, 'success');
                          } catch (err) {
                            recurringRuleActionError = err?.message || 'Unable to resume rule.';
                            renderRecurringSettingsCard();
                          }
                        },
                      },
                      'Resume'
                    )
                  : el(
                      'button',
                      {
                        type: 'button',
                        className: 'btn btn--xs btn--ghost',
                        'aria-label': `Pause ${rule.title}`,
                        onClick: () => {
                          recurringRuleActionError = null;
                          try {
                            store.pauseRecurringRule(rule.id);
                            showToast(`Paused "${rule.title}".`, 'info');
                          } catch (err) {
                            recurringRuleActionError = err?.message || 'Unable to pause rule.';
                            renderRecurringSettingsCard();
                          }
                        },
                      },
                      'Pause'
                    ),
                el(
                  'button',
                  {
                    type: 'button',
                    className: 'icon-btn',
                    'aria-label': `Edit ${rule.title}`,
                    onClick: () => {
                      recurringRuleActionError = null;
                      editingRecurringId = isEditing ? null : rule.id;
                      if (editingRecurringId) {
                        showAddRecurring = false;
                        confirmDeleteRecurringId = null;
                      }
                      renderRecurringSettingsCard();
                    },
                  },
                  createIcon('edit', 14)
                ),
                el(
                  'button',
                  {
                    type: 'button',
                    className: 'icon-btn icon-btn--danger',
                    'aria-label': `Delete ${rule.title}`,
                    onClick: () => {
                      recurringRuleActionError = null;
                      confirmDeleteRecurringId = isConfirmingDelete ? null : rule.id;
                      if (confirmDeleteRecurringId) {
                        editingRecurringId = null;
                        showAddRecurring = false;
                      }
                      renderRecurringSettingsCard();
                    },
                  },
                  createIcon('trash', 14)
                )
              )
            )
          )
        );

        if (isEditing) {
          wrap.appendChild(
            buildRecurringRuleForm({
              mode: 'edit',
              existingRule: rule,
              defaultBucket: latestState.settings.defaultSpendBucket,
              today,
              onCancel: () => {
                editingRecurringId = null;
                renderRecurringSettingsCard();
              },
              onSubmitRule: (updates) => {
                if (Object.keys(updates).length === 0) {
                  editingRecurringId = null;
                  renderRecurringSettingsCard();
                  showToast('No changes to save.', 'info');
                  return;
                }
                store.updateRecurringRule(rule.id, updates);
                editingRecurringId = null;
                showToast(`Updated recurring rule "${updates.title || rule.title}".`, 'success');
              },
            })
          );
        }

        if (isConfirmingDelete) {
          wrap.appendChild(
            el(
              'div',
              {
                className: 'confirm-box confirm-box--danger recurring-delete-confirm',
                role: 'region',
                'aria-label': `Confirm deletion of ${rule.title}`,
                onKeyDown: (event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    confirmDeleteRecurringId = null;
                    renderRecurringSettingsCard();
                  }
                },
              },
              el(
                'p',
                {},
                `Delete recurring rule "${rule.title}"? Past occurrence records and previously posted transactions remain preserved in history.`
              ),
              el(
                'div',
                { className: 'confirm-box__actions' },
                el(
                  'button',
                  {
                    type: 'button',
                    className: 'btn btn--xs btn--danger',
                    onClick: () => {
                      recurringRuleActionError = null;
                      try {
                        const removed = store.deleteRecurringRule(rule.id);
                        confirmDeleteRecurringId = null;
                        showToast(`Deleted recurring rule "${removed.title}".`, 'info');
                      } catch (err) {
                        recurringRuleActionError = err?.message || 'Unable to delete recurring rule.';
                        renderRecurringSettingsCard();
                      }
                    },
                  },
                  'Confirm Delete'
                ),
                el(
                  'button',
                  {
                    type: 'button',
                    className: 'btn btn--xs btn--ghost',
                    onClick: () => {
                      confirmDeleteRecurringId = null;
                      renderRecurringSettingsCard();
                    },
                  },
                  'Cancel'
                )
              )
            )
          );
        }

        ruleList.appendChild(wrap);
      }
      recurringSettingsCard.appendChild(ruleList);
    }

    // Occurrence History Subsection
    const historyBlock = el(
      'div',
      { className: 'recurring-history-block', 'aria-label': 'Recurring Occurrence History' },
      el('h3', { className: 'recurring-section-label' }, `Occurrence History (${historyItems.length})`)
    );

    if (historyItems.length === 0) {
      historyBlock.appendChild(
        el(
          'p',
          { className: 'empty-hint' },
          'No recurring occurrences have been confirmed or skipped yet.'
        )
      );
    } else {
      const historyList = el('div', { className: 'tx-list recurring-history-list' });
      for (const item of historyItems) {
        const occ = item.occurrence;
        const isPosted = occ.status === 'posted';
        const isDeleted = occ.status === 'deleted';
        const isCredit = item.kind === 'income' || item.kind === 'allowance';
        const typeText = item.kind ? (RECURRING_KIND_LABELS[item.kind] || item.kind) : null;

        const metaParts = [
          typeText,
          `Scheduled ${formatCivilDateHuman(occ.scheduledDate)}`,
          `Processed ${formatIsoDateLocalHuman(occ.processedAt)}`,
        ].filter(Boolean);

        const statePill = !item.ruleExists
          ? el('span', { className: 'pill pill--neutral' }, 'Rule deleted')
          : item.ruleStatus === 'paused'
            ? el('span', { className: 'pill pill--warning' }, 'Rule paused')
            : null;

        const amountNode =
          item.amountPaise !== null
            ? el(
                'div',
                {
                  className: `tx-row__amt tabular ${
                    isPosted ? (isCredit ? 'tx-amt--positive' : 'tx-amt--negative') : 'tx-amt--neutral'
                  }`,
                },
                isCredit ? `+${formatPaiseINR(item.amountPaise)}` : `-${formatPaiseINR(item.amountPaise)}`
              )
            : el('span', { className: 'field-hint' }, 'Amount unavailable');

        historyList.appendChild(
          el(
            'div',
            {
              className: 'tx-row recurring-history-row',
              dataset: { occurrenceId: occ.id, ruleId: occ.ruleId },
            },
            el(
              'div',
              { className: 'tx-row__main' },
              el(
                'div',
                { className: 'recurring-row__title-line' },
                el(
                  'span',
                  { className: 'tx-row__title' },
                  item.title !== null ? item.title : 'Deleted recurring rule'
                ),
                el(
                  'span',
                  { className: `pill ${isPosted ? 'pill--accent' : 'pill--neutral'}` },
                  isPosted ? 'Posted' : isDeleted ? 'Deleted' : 'Skipped'
                ),
                statePill
              ),
              el('div', { className: 'tx-row__sub recurring-row__meta' }, metaParts.join(' · '))
            ),
            el('div', { className: 'tx-row__right' }, amountNode)
          )
        );
      }
      historyBlock.appendChild(historyList);
    }
    recurringSettingsCard.appendChild(historyBlock);
  }
  renderRecurringSettingsCard(state);

  // Appearance / Theme Card (saved separately from financial AppState in localStorage)
  let appearanceCard = null;
  if (themeController) {
    const themeOptions = [
      ['light', 'Light'],
      ['dark', 'Dark'],
      ['system', 'System'],
    ];
    const themeButtons = [];
    const themeStatusHint = el('span', { className: 'field-hint' });
    const segmentedEl = el('div', {
      className: 'segmented appearance-segmented',
      role: 'group',
      'aria-label': 'Theme preference',
    });

    function syncAppearanceUi() {
      const pref = themeController.getPreference();
      const resolved = themeController.getResolvedTheme();
      const resolvedLabel = resolved === 'dark' ? 'Dark' : 'Light';
      for (const btn of themeButtons) {
        const isActive = btn.dataset.themeChoice === pref;
        btn.classList.toggle('segmented__btn--active', isActive);
        btn.setAttribute('aria-pressed', String(isActive));
      }
      themeStatusHint.textContent =
        pref === 'system'
          ? `Following device preference (currently ${resolvedLabel} theme).`
          : `Using ${resolvedLabel} theme across reloads on this device.`;
    }

    let hasBeenConnected = false;
    let unsubTheme = null;

    for (const [value, label] of themeOptions) {
      const btn = el(
        'button',
        {
          type: 'button',
          className: 'segmented__btn',
          dataset: { themeChoice: value },
          onClick: () => {
            hasBeenConnected = true;
            themeController.setPreference(value);
          },
        },
        label
      );
      themeButtons.push(btn);
      segmentedEl.appendChild(btn);
    }

    syncAppearanceUi();
    unsubTheme = themeController.subscribe(() => {
      if (segmentedEl.isConnected) {
        hasBeenConnected = true;
        syncAppearanceUi();
      } else if (hasBeenConnected) {
        unsubTheme?.();
        unsubTheme = null;
      }
    });

    onCleanup?.(() => {
      unsubTheme?.();
      unsubTheme = null;
    });

    appearanceCard = el(
      'section',
      { id: 'settings-appearance-card', className: 'glass-card settings-card card-accent--violet' },
      el(
        'div',
        { className: 'card-title-wrap' },
        el('span', { className: 'card-badge card-badge--violet' }, createIcon('sun', 15)),
        el('h2', { className: 'card-title' }, 'Appearance')
      ),
      el('p', { className: 'field-hint' }, 'Switch between Light, Dark, or your device System theme.'),
      segmentedEl,
      themeStatusHint
    );
    appearanceCard._cleanup = () => {
      unsubTheme?.();
      unsubTheme = null;
    };
  }

  const stackEl = el(
    'div',
    { className: `settings-stack${animateEntrance ? ' bm-page-enter' : ''}` },
    prefsForm,
    appearanceCard,
    shortcutsCard,
    recurringSettingsCard,
    periodInfoCard,
    backupCard,
    dangerCard
  );
  if (appearanceCard?._cleanup) {
    stackEl._cleanup = appearanceCard._cleanup;
  }
  applyRouteEntrance(stackEl, { animateEntrance });
  return stackEl;
}
