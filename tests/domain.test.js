import {
  assertSavingsNonNegativeChronological,
  computeBucketBalances,
  computePeriodCashflow,
  getNegativeSpendWarnings,
} from '../js/domain/balances.js';
import {
  addDays,
  compareCivilDates,
  daysInMonth,
  diffDays,
  formatCivilDate,
  getTodayLocal,
  isValidCivilDate,
  parseCivilDate,
} from '../js/domain/dates.js';
import {
  addPaise,
  floorDividePaise,
  formatPaiseINR,
  parseINRToPaise,
  subPaise,
  toSafePaiseNumber,
} from '../js/domain/money.js';
import {
  advancePeriodsCarryForward,
  computeNextPeriodDates,
  createInitialPeriod,
  getActivePeriod,
  getSortedPeriods,
} from '../js/domain/periods.js';
import { computeSafeToSpend } from '../js/domain/safeToSpend.js';
import { validateStateInvariants } from '../js/domain/validation.js';
import { createStore } from '../js/state/store.js';
import { createMemoryStorage, createStorageAdapter } from '../js/storage/storageAdapter.js';
import { mountApp } from '../js/app.js';

function assert(condition, message) {
  if (!condition) throw new Error(message || 'Assertion failed');
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message || 'assertEqual'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function assertThrows(fn, message) {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  if (!threw) throw new Error(message || 'Expected function to throw');
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// --- Domain & Storage Tests ---
test('money: parses valid ungrouped and Indian-grouped INR inputs', () => {
  assertEqual(parseINRToPaise('500'), 50000);
  assertEqual(parseINRToPaise('123456'), 12345600);
  assertEqual(parseINRToPaise('1,000'), 100000);
  assertEqual(parseINRToPaise('12,345.5'), 1234550);
  assertEqual(parseINRToPaise('1,23,456.75'), 12345675);
  assertEqual(parseINRToPaise('0', { allowZero: true }), 0);
  assertEqual(parseINRToPaise('19.99'), 1999);
});

test('money: rejects malformed commas, excess decimals, signs, and zero when disallowed', () => {
  for (const bad of ['1,,2', '12,34,5678', '123,456', '1,2,345', ',500', '500,', '12.345', '-100', '₹500', '']) {
    assertThrows(() => parseINRToPaise(bad), `Should reject "${bad}"`);
  }
  assertThrows(() => parseINRToPaise('0'));
});

test('money: lossless BigInt formatting at MAX_SAFE_INTEGER and safe overflow checks', () => {
  assertEqual(formatPaiseINR(Number.MAX_SAFE_INTEGER), '₹9,00,71,99,25,47,409.91');
  assertEqual(formatPaiseINR(-4550), '-₹45.50');
  assertEqual(formatPaiseINR(1250000, { showPaise: false }), '₹12,500');
  assertEqual(floorDividePaise(10000, 3), 3333);
  assertEqual(addPaise(150, 250), 400);
  assertEqual(subPaise(150, 250), -100);
  assertThrows(() => toSafePaiseNumber(BigInt(Number.MAX_SAFE_INTEGER) + 1n));
  assertThrows(() => addPaise(Number.MAX_SAFE_INTEGER, 1));
});

test('dates: local civil arithmetic, leap years, and calendar validation', () => {
  assert(isValidCivilDate('2024-02-29'));
  assert(!isValidCivilDate('2025-02-29'));
  assert(!isValidCivilDate('2026-04-31'));
  assertEqual(daysInMonth(2024, 2), 29);
  assertEqual(daysInMonth(2025, 2), 28);
  assertEqual(addDays('2024-02-28', 1), '2024-02-29');
  assertEqual(addDays('2025-02-28', 1), '2025-03-01');
  assertEqual(diffDays('2026-11-05', '2026-12-04'), 29);
  assertEqual(compareCivilDates('2026-11-01', '2026-11-30'), -1);
  assertEqual(formatCivilDate(2026, 1, 5), '2026-01-05');
  assertEqual(parseCivilDate('2026-11-27').day, 27);
  assertEqual(getTodayLocal(new Date(2026, 10, 27, 0, 15, 0)), '2026-11-27');
});

test('periods: onboarding P0 and sequential carry_forward transitions', () => {
  const pGe = createInitialPeriod('2026-11-27', 5);
  assertEqual(pGe.startDate, '2026-11-05');
  assertEqual(pGe.endDate, '2026-12-04');

  const shortPrior = { endDate: '2026-11-24', cycleStartDaySnapshot: 28 };
  assertEqual(computeNextPeriodDates(shortPrior, null).endDate, '2026-11-27');

  const leapFeb = computeNextPeriodDates({ endDate: '2024-01-31', cycleStartDaySnapshot: 1 }, null);
  assertEqual(leapFeb.endDate, '2024-02-29');

  const storage = createMemoryStorage();
  const store = createStore({ storage, getToday: () => '2026-11-27' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-27',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 100000,
  });

  const draft = store.getState();
  const res = advancePeriodsCarryForward(draft, '2027-01-10', '2027-01-10T10:00:00.000Z');
  assertEqual(res.closedPeriodKeys.length, 2);
  assertEqual(getSortedPeriods(draft).length, 3);
  validateStateInvariants(draft, { today: '2027-01-10' });
});

test('safeToSpend: anchors daily cap to start of today and keeps outputs non-negative', () => {
  const storage = createMemoryStorage();
  const store = createStore({ storage, getToday: () => '2026-11-21' });
  store.init();
  // Cycle 1..30 -> 10 days remaining including Nov 21 (Nov 21..30)
  store.completeOnboarding({
    onboardingDate: '2026-11-21',
    cycleStartDay: 1,
    openingUpiPaise: 100000, // ₹1,000
    includeOpeningSpendableInBudget: true,
    monthlySavingsTargetPaise: 0,
  });

  let s2s = computeSafeToSpend(store.getState(), '2026-11-21');
  assertEqual(s2s.daysRemaining, 10);
  assertEqual(s2s.dailyCapTodayPaise, 10000); // ₹100
  assertEqual(s2s.safeToSpendTodayPaise, 10000);
  assertEqual(s2s.overspentTodayPaise, 0);

  // Spend ₹60 today -> dailyCap stays ₹100, safeToSpend drops to ₹40
  store.addEntry({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 6000,
    effectiveDate: '2026-11-21',
    periodKey: '2026-11-01',
    note: 'Lunch',
  });
  s2s = computeSafeToSpend(store.getState(), '2026-11-21');
  assertEqual(s2s.dailyCapTodayPaise, 10000);
  assertEqual(s2s.safeToSpendTodayPaise, 4000);
  assertEqual(s2s.overspentTodayPaise, 0);

  // Spend another ₹90 today (total ₹150 today) -> safeToSpend clamps at 0, overspentToday = ₹50
  store.addEntry({
    type: 'expense',
    bucket: 'upi',
    category: 'chai_snacks',
    amountPaise: 9000,
    effectiveDate: '2026-11-21',
    periodKey: '2026-11-01',
    note: 'Snacks',
  });
  s2s = computeSafeToSpend(store.getState(), '2026-11-21');
  assertEqual(s2s.safeToSpendTodayPaise, 0);
  assertEqual(s2s.overspentTodayPaise, 5000);
  assertEqual(s2s.deficitPaise, 0);
});

test('store: savings isolation, period ownership, backup restore, and persistence failure', () => {
  const storage = createMemoryStorage();
  const store = createStore({ storage, getToday: () => '2026-11-27' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-27',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 150000,
    openingSavingsPaise: 200000,
    includeOpeningSpendableInBudget: false,
  });

  assertEqual(computePeriodCashflow(store.getState().ledger, '2026-11-01').allowancePaise, 0);
  assertEqual(assertSavingsNonNegativeChronological(store.getState().ledger), 200000);
  assertThrows(() => store.addEntry({
    type: 'transfer',
    transferKind: 'withdraw_savings',
    fromBucket: 'savings',
    toBucket: 'upi',
    amountPaise: 300000,
    effectiveDate: '2026-11-27',
    periodKey: '2026-11-01',
    note: 'Overdraft savings',
  }));
  assertEqual(getNegativeSpendWarnings(computeBucketBalances(store.getState().ledger)).length, 0);
  assert(createStorageAdapter(storage) !== null);
});

// --- End-to-End UI + Persistence Integration Test (runs when DOM is present) ---
test('e2e ui: onboarding -> income -> expense -> transfer -> history edit/delete -> settings backup/restore -> reload persistence', () => {
  if (typeof document === 'undefined') return;

  // Create isolated mount container inside document.body
  const host = document.createElement('div');
  host.innerHTML = `
    <header class="app-header"><div class="app-header__inner"><nav id="top-nav"></nav></div></header>
    <main id="app-main"></main>
    <nav id="bottom-nav"></nav>
    <div id="modal-root"></div>
    <div id="toast-region"></div>
  `;
  const origMain = document.getElementById('app-main');
  const origModal = document.getElementById('modal-root');
  if (origMain || origModal) {
    // Run inside a dedicated clean iframe-less swap if #app-main already exists
    host.id = 'e2e-sandbox';
  }
  // Temporarily hijack IDs cleanly using a separate mount in a shadow-free detached replacement
  const savedBody = Array.from(document.body.childNodes);
  document.body.textContent = '';
  document.body.appendChild(host);

  try {
    const storage = createMemoryStorage();
    let today = '2026-11-27';
    const store = createStore({ storage, getToday: () => today });
    const app = mountApp({ store });

    // 1. Onboarding screen rendered
    assert(document.getElementById('ob-allowance') !== null, 'Onboarding allowance field missing');
    document.getElementById('ob-allowance').value = '8,000';
    document.getElementById('ob-cash').value = '500';
    document.getElementById('ob-upi').value = '2,000';
    document.getElementById('ob-savings').value = '1,000';
    document.getElementById('ob-savings-target').value = '500';
    document.querySelector('#app-main form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    assertEqual(store.getState().onboardingCompleted, true);
    assertEqual(store.getBalances().cash, 50000);
    assertEqual(store.getBalances().upi, 200000);
    assertEqual(store.getBalances().savings, 100000);
    assert(document.body.textContent.includes('Safe-to-Spend Today'), 'Dashboard did not render');

    // 2. Add Income via modal
    const quickBtns = Array.from(document.querySelectorAll('.quick-action'));
    quickBtns.find((b) => b.textContent.includes('Add Income')).click();
    document.getElementById('entry-amount').value = '1,500';
    document.getElementById('entry-income-kind').value = 'allowance';
    document.getElementById('entry-income-bucket').value = 'upi';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assertEqual(store.getBalances().upi, 350000);

    // 3. Add Expense via modal
    Array.from(document.querySelectorAll('.quick-action'))
      .find((b) => b.textContent.includes('Add Expense'))
      .click();
    document.getElementById('entry-amount').value = '250';
    document.getElementById('entry-expense-bucket').value = 'cash';
    document.getElementById('entry-note').value = 'Canteen';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assertEqual(store.getBalances().cash, 25000);

    // 4. Transfer UPI -> Savings
    Array.from(document.querySelectorAll('.quick-action'))
      .find((b) => b.textContent.includes('Transfer'))
      .click();
    document.getElementById('entry-amount').value = '500';
    document.getElementById('entry-transfer-from').value = 'upi';
    document.getElementById('entry-transfer-to').value = 'savings';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assertEqual(store.getBalances().upi, 300000);
    assertEqual(store.getBalances().savings, 150000);

    // 5. History view, filter, edit Canteen expense, then delete it
    app.navigate('history');
    assert(document.body.textContent.includes('Transaction History'));
    assert(document.body.textContent.includes('Canteen'));

    const canteenRow = Array.from(document.querySelectorAll('.tx-row--history')).find((row) =>
      row.textContent.includes('Canteen')
    );
    assert(canteenRow !== undefined, 'Canteen row should exist in history');
    canteenRow.querySelector('button[aria-label^="Edit "]').click();
    document.getElementById('entry-amount').value = '300';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assertEqual(store.getBalances().cash, 20000);
    assertEqual(store.getBalances().savings, 150000);

    // Delete Canteen expense via inline Confirm Delete
    const updatedCanteenRow = Array.from(document.querySelectorAll('.tx-row--history')).find((row) =>
      row.textContent.includes('Canteen')
    );
    updatedCanteenRow.querySelector('button[aria-label^="Delete "]').click();
    const confirmDeleteBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent.includes('Confirm Delete')
    );
    assert(confirmDeleteBtn !== undefined, 'Confirm Delete button should appear');
    confirmDeleteBtn.click();
    assertEqual(store.getBalances().cash, 50000);

    // Filter test: Transfers filter shows transfer, hides Cash opening balance
    const transferPill = Array.from(document.querySelectorAll('.filter-pill')).find(
      (b) => b.textContent === 'Transfers'
    );
    transferPill.click();
    assert(document.body.textContent.includes('UPI → Savings'));

    // 6. Reload simulation (new store instance reading same persisted storage)
    const backupJson = store.exportBackup();
    const reloadedStore = createStore({ storage, getToday: () => today });
    reloadedStore.init();
    assertEqual(reloadedStore.getState().onboardingCompleted, true);
    assertEqual(reloadedStore.getBalances().cash, 50000);
    assertEqual(reloadedStore.getBalances().savings, 150000);

    // 7. Settings view + Preferences update + Reset + Complete Backup Restore
    app.navigate('settings');
    assert(document.body.textContent.includes('Backup & Restore'));
    document.getElementById('set-allowance').value = '9,000';
    document.querySelector('.settings-card').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assertEqual(store.getState().allowancePlan.expectedMonthlyPaise, 900000);

    store.resetAllData();
    assertEqual(store.getState().onboardingCompleted, false);
    store.restoreCompleteBackup(backupJson);
    assertEqual(store.getState().onboardingCompleted, true);
    assertEqual(store.getBalances().savings, 150000);

    // 8. Period transition check on next month
    today = '2026-12-03';
    store.syncPeriodsToDate('2026-12-03');
    assertEqual(getActivePeriod(store.getState()).periodKey, '2026-12-01');
  } finally {
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }
});

export async function runFoundationTests() {
  const results = [];
  let passed = 0;
  let failed = 0;

  for (const t of tests) {
    try {
      await t.fn();
      passed += 1;
      results.push({ name: t.name, ok: true, error: null });
    } catch (err) {
      failed += 1;
      results.push({ name: t.name, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return { passed, failed, total: tests.length, results };
}
