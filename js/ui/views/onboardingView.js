import { MAX_CYCLE_START_DAY, MIN_CYCLE_START_DAY } from '../../domain/constants.js';
import { formatPaiseINR, parseINRToPaise } from '../../domain/money.js';
import { createInitialPeriod } from '../../domain/periods.js';
import { el, showToast } from '../dom.js';
import { formatCivilDateHuman } from '../formatters.js';

/**
 * Renders the Onboarding welcome & setup view.
 * @param {object} store
 */
export function renderOnboardingView(store) {
  const today = store.getToday();
  let reserveMode = 'include';

  const errorBox = el('div', { className: 'form-error', role: 'alert', hidden: true });

  const allowanceInput = el('input', {
    id: 'ob-allowance',
    type: 'text',
    inputMode: 'decimal',
    placeholder: 'e.g. 8,000',
    value: '',
  });
  const cashInput = el('input', {
    id: 'ob-cash',
    type: 'text',
    inputMode: 'decimal',
    placeholder: '0',
    value: '0',
  });
  const upiInput = el('input', {
    id: 'ob-upi',
    type: 'text',
    inputMode: 'decimal',
    placeholder: '0',
    value: '0',
  });
  const savingsInput = el('input', {
    id: 'ob-savings',
    type: 'text',
    inputMode: 'decimal',
    placeholder: '0',
    value: '0',
  });
  const savingsTargetInput = el('input', {
    id: 'ob-savings-target',
    type: 'text',
    inputMode: 'decimal',
    placeholder: '0',
    value: '0',
  });

  const cycleSelect = el('select', { id: 'ob-cycle-day' });
  for (let d = MIN_CYCLE_START_DAY; d <= MAX_CYCLE_START_DAY; d += 1) {
    cycleSelect.appendChild(el('option', { value: String(d), selected: d === 1 }, `Day ${d} of month`));
  }

  const periodPreviewEl = el('p', { className: 'field-hint' });
  function updatePeriodPreview() {
    const day = Number(cycleSelect.value) || 1;
    const p0 = createInitialPeriod(today, day);
    periodPreviewEl.textContent = `First active period: ${formatCivilDateHuman(p0.startDate)} – ${formatCivilDateHuman(p0.endDate)}`;
  }
  cycleSelect.addEventListener('change', updatePeriodPreview);
  updatePeriodPreview();

  const customReserveWrap = el('div', { className: 'field', hidden: true });
  const customReserveInput = el('input', {
    id: 'ob-custom-reserve',
    type: 'text',
    inputMode: 'decimal',
    placeholder: '0',
    value: '0',
  });
  customReserveWrap.append(
    el('label', { for: 'ob-custom-reserve' }, 'Protected Reserve Amount (₹)'),
    customReserveInput,
    el('span', { className: 'field-hint' }, 'Held out of Safe-to-Spend Today as an untouched buffer.')
  );

  const reserveSelect = el(
    'select',
    {
      id: 'ob-reserve-mode',
      onChange: () => {
        reserveMode = reserveSelect.value;
        customReserveWrap.hidden = reserveMode !== 'custom';
      },
    },
    el('option', { value: 'include', selected: true }, 'Include opening Cash & UPI in spending budget'),
    el('option', { value: 'exclude' }, 'Exclude opening Cash & UPI (keep as protected buffer)'),
    el('option', { value: 'custom' }, 'Protect a custom buffer amount')
  );

  const rolloverSelect = el(
    'select',
    { id: 'ob-rollover-mode' },
    el('option', { value: 'carry_forward', selected: true }, 'Carry leftover Cash & UPI into next period'),
    el('option', { value: 'sweep_to_savings' }, 'Auto-move eligible leftover Cash & UPI to Savings')
  );

  const form = el(
    'form',
    {
      className: 'glass-card onboarding-card',
      noValidate: true,
      onSubmit: (event) => {
        event.preventDefault();
        errorBox.hidden = true;
        errorBox.textContent = '';

        try {
          const allowanceRaw = allowanceInput.value.trim() || '0';
          const cashRaw = cashInput.value.trim() || '0';
          const upiRaw = upiInput.value.trim() || '0';
          const savingsRaw = savingsInput.value.trim() || '0';
          const targetRaw = savingsTargetInput.value.trim() || '0';

          const expectedMonthlyAllowancePaise = parseINRToPaise(allowanceRaw, { allowZero: true });
          const openingCashPaise = parseINRToPaise(cashRaw, { allowZero: true });
          const openingUpiPaise = parseINRToPaise(upiRaw, { allowZero: true });
          const openingSavingsPaise = parseINRToPaise(savingsRaw, { allowZero: true });
          const monthlySavingsTargetPaise = parseINRToPaise(targetRaw, { allowZero: true });
          const cycleStartDay = Number(cycleSelect.value);

          let includeOpeningSpendableInBudget = true;
          let protectedReservePaise = 0;

          if (reserveMode === 'exclude') {
            includeOpeningSpendableInBudget = false;
          } else if (reserveMode === 'custom') {
            includeOpeningSpendableInBudget = true;
            const customRaw = customReserveInput.value.trim() || '0';
            protectedReservePaise = parseINRToPaise(customRaw, { allowZero: true });
          }

          store.completeOnboarding({
            onboardingDate: today,
            cycleStartDay,
            openingCashPaise,
            openingUpiPaise,
            openingSavingsPaise,
            includeOpeningSpendableInBudget,
            protectedReservePaise,
            expectedMonthlyAllowancePaise,
            monthlySavingsTargetPaise,
            rolloverMode: rolloverSelect.value,
            defaultSpendBucket: 'upi',
          });

          showToast(
            `Setup complete. Opening balances: ${formatPaiseINR(openingCashPaise + openingUpiPaise, { showPaise: false })} spendable.`,
            'success'
          );
        } catch (err) {
          errorBox.textContent = err.message || 'Please check your entries.';
          errorBox.hidden = false;
        }
      },
    },
    el(
      'div',
      { className: 'onboarding-hero' },
      el('span', { className: 'pill pill--accent' }, 'Offline-First Personal Ledger'),
      el('h1', { className: 'onboarding-title' }, 'Welcome to Budget Manager'),
      el(
        'p',
        { className: 'onboarding-subtitle' },
        'Set your monthly budget baseline, starting wallet balances, and cycle day. Opening balances stay cleanly separated from period income.'
      )
    ),
    errorBox,
    el(
      'div',
      { className: 'onboarding-section' },
      el('h2', { className: 'onboarding-section__title' }, '1. Monthly Allowance & Cycle'),
      el(
        'div',
        { className: 'form-grid' },
        el(
          'div',
          { className: 'field' },
          el('label', { for: 'ob-allowance' }, 'Monthly Allowance (₹)'),
          allowanceInput,
          el('span', { className: 'field-hint' }, 'Your expected pocket money or income per cycle.')
        ),
        el(
          'div',
          { className: 'field' },
          el('label', { for: 'ob-cycle-day' }, 'Starting Period Cycle Day'),
          cycleSelect,
          periodPreviewEl
        )
      )
    ),
    el(
      'div',
      { className: 'onboarding-section' },
      el('h2', { className: 'onboarding-section__title' }, '2. Starting Wallet Balances'),
      el(
        'div',
        { className: 'form-grid' },
        el('div', { className: 'field' }, el('label', { for: 'ob-cash' }, 'Opening Cash Balance (₹)'), cashInput),
        el('div', { className: 'field' }, el('label', { for: 'ob-upi' }, 'Opening UPI Balance (₹)'), upiInput),
        el('div', { className: 'field' }, el('label', { for: 'ob-savings' }, 'Opening Savings Balance (₹, optional)'), savingsInput),
        el(
          'div',
          { className: 'field' },
          el('label', { for: 'ob-savings-target' }, 'Monthly Savings Target (₹, optional)'),
          savingsTargetInput,
          el('span', { className: 'field-hint' }, 'Reserved from Safe-to-Spend until transferred to Savings.')
        )
      )
    ),
    el(
      'div',
      { className: 'onboarding-section' },
      el('h2', { className: 'onboarding-section__title' }, '3. Reserve & Rollover Rules'),
      el('div', { className: 'field' }, el('label', { for: 'ob-reserve-mode' }, 'Opening Cash & UPI Budget Rule'), reserveSelect),
      customReserveWrap,
      el('div', { className: 'field' }, el('label', { for: 'ob-rollover-mode' }, 'Month-End Rollover Rule'), rolloverSelect)
    ),
    el(
      'div',
      { className: 'form-actions' },
      el('button', { type: 'submit', className: 'btn btn--primary btn--full' }, 'Start Tracking')
    )
  );

  return el('section', { className: 'onboarding-wrap bm-page-enter' }, form);
}
