import {
  computeHistoricalDailyCapForDate,
  computeMonthlySummary,
  computeStreaks,
} from '../js/domain/analytics.js';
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
  getWeekdayIndex,
  isValidCivilDate,
  parseCivilDate,
} from '../js/domain/dates.js';
import { computeUnpaidFixedTotal, deriveFixedInstanceState } from '../js/domain/fixedExpenses.js';
import { SCHEMA_VERSION } from '../js/domain/constants.js';
import { computeGoalProgress } from '../js/domain/goals.js';
import {
  addPaise,
  floorDividePaise,
  formatPaiseINR,
  parseINRToPaise,
  subPaise,
  toSafePaiseNumber,
} from '../js/domain/money.js';
import {
  advancePeriodsWithRollover,
  computeNextPeriodDates,
  createInitialPeriod,
  getActivePeriod,
  getSortedPeriods,
} from '../js/domain/periods.js';
import { calculateSafeDailySpend, computeSafeToSpend } from '../js/domain/safeToSpend.js';
import { deriveSplitRecordState } from '../js/domain/splits.js';
import { validateStateInvariants } from '../js/domain/validation.js';
import { selectCategoryBreakdown, selectDashboardViewModel } from '../js/state/selectors.js';
import { createStore } from '../js/state/store.js';
import { parseAndValidateCSVImport, parseRFC4180CSV, previewBackupJSON } from '../js/storage/backup.js';
import { migrateState } from '../js/storage/migrations.js';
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

// --- 1. Money & Safe Daily Spend ---
test('money: parses valid ungrouped and Indian-grouped INR inputs and rejects malformed', () => {
  assertEqual(parseINRToPaise('500'), 50000);
  assertEqual(parseINRToPaise('1,23,456.75'), 12345675);
  assertEqual(parseINRToPaise('19.99'), 1999);
  assertEqual(formatPaiseINR(Number.MAX_SAFE_INTEGER), '₹9,00,71,99,25,47,409.91');
  assertEqual(formatPaiseINR(-4550), '-₹45.50');
  assertEqual(floorDividePaise(10000, 3), 3333);
  assertEqual(addPaise(150, 250), 400);
  assertEqual(subPaise(150, 250), -100);
  for (const bad of ['1,,2', '12,34,5678', '123,456', ',500', '12.345', '-100', '']) {
    assertThrows(() => parseINRToPaise(bad), `Should reject "${bad}"`);
  }
  assertThrows(() => toSafePaiseNumber(BigInt(Number.MAX_SAFE_INTEGER) + 1n));
});

test('safeToSpend: calculateSafeDailySpend handles zero, negative, and invalid days safely', () => {
  assertEqual(calculateSafeDailySpend(100000, 10), 10000);
  assertEqual(calculateSafeDailySpend(10000, 3), 3333);
  assertEqual(calculateSafeDailySpend(100000, 0), 0);
  assertEqual(calculateSafeDailySpend(100000, -5), 0);
  assertEqual(calculateSafeDailySpend(100000, NaN), 0);
  assertEqual(calculateSafeDailySpend(-5000, 5), 0);
});

test('safeToSpend: daily pace indicator (green / yellow / red) and non-negative outputs', () => {
  const storage = createMemoryStorage();
  const store = createStore({ storage, getToday: () => '2026-11-21' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-21',
    cycleStartDay: 1,
    openingUpiPaise: 100000, // ₹1,000 / 10 days = ₹100/day
  });

  // Green at ₹0 spent
  let s2s = computeSafeToSpend(store.getState(), '2026-11-21');
  assertEqual(s2s.dailyCapTodayPaise, 10000);
  assertEqual(s2s.paceStatus, 'green');

  // Yellow at ₹80 spent (80% of ₹100 cap)
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 8000,
    effectiveDate: '2026-11-21',
    note: 'Mess',
  });
  s2s = computeSafeToSpend(store.getState(), '2026-11-21');
  assertEqual(s2s.safeToSpendTodayPaise, 2000);
  assertEqual(s2s.paceStatus, 'yellow');

  // Red when overspent today (₹80 + ₹50 = ₹130 > ₹100 cap)
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'entertainment',
    amountPaise: 5000,
    effectiveDate: '2026-11-21',
    note: 'Movie',
  });
  s2s = computeSafeToSpend(store.getState(), '2026-11-21');
  assertEqual(s2s.safeToSpendTodayPaise, 0);
  assertEqual(s2s.overspentTodayPaise, 3000);
  assertEqual(s2s.paceStatus, 'red');
});

// --- 2. Dates & Periods ---
test('dates: local civil calendar arithmetic and leap years', () => {
  assert(isValidCivilDate('2024-02-29'));
  assert(!isValidCivilDate('2025-02-29'));
  assertEqual(daysInMonth(2024, 2), 29);
  assertEqual(addDays('2024-02-28', 1), '2024-02-29');
  assertEqual(diffDays('2026-11-05', '2026-12-04'), 29);
  assertEqual(compareCivilDates('2026-11-01', '2026-11-30'), -1);
  assertEqual(formatCivilDate(2026, 1, 5), '2026-01-05');
  assertEqual(parseCivilDate('2026-11-27').day, 27);
  assertEqual(getTodayLocal(new Date(2026, 10, 27, 0, 15, 0)), '2026-11-27');
  assertEqual(createInitialPeriod('2026-11-27', 5).endDate, '2026-12-04');
  assertEqual(computeNextPeriodDates({ endDate: '2024-01-31', cycleStartDaySnapshot: 1 }, null).endDate, '2024-02-29');
});

// --- 3. Fixed Monthly Bills & Double-Count Prevention ---
test('fixedExpenses: reserves once, never double-counts when paid, handles skip and partial', () => {
  const storage = createMemoryStorage();
  const store = createStore({ storage, getToday: () => '2026-11-21' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-21',
    cycleStartDay: 1,
    openingUpiPaise: 500000, // ₹5,000, 10 days left -> ₹500/day before bills
  });

  // Add ₹1,000 recharge bill -> reserved immediately -> pool = ₹4,000 -> ₹400/day
  const rule1 = store.addFixedRule({
    title: 'Mobile Recharge',
    defaultAmountPaise: 100000,
    category: 'utilities_recharge',
    preferredBucket: 'upi',
    dueDay: 25,
  });
  let s2s = computeSafeToSpend(store.getState(), '2026-11-21');
  assertEqual(s2s.unpaidFixedPaise, 100000);
  assertEqual(s2s.dailyCapTodayPaise, 40000);

  // Pay ₹1,000 bill: UPI drops to ₹4,000 AND unpaidFixed drops to ₹0 -> dailyCap stays ₹400 (not ₹300!)
  const instId = store.getState().fixedExpenseInstances['2026-11-01'][0].instanceId;
  const payTx = store.payFixedBill({
    instanceId: instId,
    amountPaise: 100000,
    bucket: 'upi',
    effectiveDate: '2026-11-21',
    settleOnPayment: true,
  });
  s2s = computeSafeToSpend(store.getState(), '2026-11-21');
  assertEqual(store.getBalances().upi, 400000);
  assertEqual(s2s.unpaidFixedPaise, 0);
  assertEqual(s2s.dailyCapTodayPaise, 40000, 'Paying reserved bill must not double-deduct');

  // Add second bill ₹500 (Transport Pass), skip it, then pay partial ₹200 (clears skip atomically)
  store.addFixedRule({
    title: 'Metro Pass',
    defaultAmountPaise: 50000,
    category: 'travel',
    preferredBucket: 'upi',
    dueDay: 26,
  });
  const inst2 = store.getState().fixedExpenseInstances['2026-11-01'][1];
  store.skipFixedBill(inst2.instanceId);
  assertEqual(computeUnpaidFixedTotal(store.getState(), '2026-11-01'), 0);

  store.payFixedBill({
    instanceId: inst2.instanceId,
    amountPaise: 20000,
    bucket: 'upi',
    effectiveDate: '2026-11-21',
    settleOnPayment: false,
  });
  const derived2 = deriveFixedInstanceState(
    store.getState().fixedExpenseInstances['2026-11-01'][1],
    store.getState().ledger
  );
  assertEqual(derived2.status, 'partial');
  assertEqual(derived2.remainingUnpaidPaise, 30000);

  // Deleting first payment restores its unpaid status cleanly
  store.deleteEntry(payTx.id);
  assertEqual(store.getBalances().upi, 480000);
  assertEqual(computeUnpaidFixedTotal(store.getState(), '2026-11-01'), 130000);
  assert(rule1.id.length > 0);
});

// --- 4. Automatic Period Rollover (carry_forward & sweep_to_savings) ---
test('rollover: sweep_to_savings sweeps eligible leftover UPI while preserving carried bills & savings isolation', () => {
  const storage = createMemoryStorage();
  const store = createStore({ storage, getToday: () => '2026-11-27' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-27',
    cycleStartDay: 1,
    openingCashPaise: 30000,  // ₹300 Cash
    openingUpiPaise: 200000,  // ₹2,000 UPI
    openingSavingsPaise: 50000, // ₹500 Savings
    rolloverMode: 'sweep_to_savings',
  });

  // Unpaid ₹500 fixed bill in Nov (will carry over to Dec and stay reserved)
  store.addFixedRule({
    title: 'Subscriptions',
    defaultAmountPaise: 50000,
    category: 'subscriptions',
    preferredBucket: 'upi',
    dueDay: 28,
  });

  // Advance to Dec 2: eligible leftover = 2300 - 500 = 1800, capped by UPI (2000) -> sweeps ₹1,800 UPI -> Savings
  const draft = store.getState();
  advancePeriodsWithRollover(draft, '2026-12-02', '2026-12-02T09:00:00.000Z');
  validateStateInvariants(draft, { today: '2026-12-02' });

  const nov = draft.periods['2026-11-01'];
  assertEqual(nov.status, 'closed');
  assertEqual(nov.rolloverSweptPaise, 180000);
  assert(nov.summary !== null);
  assertEqual(nov.summary.carriedUnpaidBillsPaise, 50000);

  const bals = computeBucketBalances(draft.ledger);
  assertEqual(bals.cash, 30000);
  assertEqual(bals.upi, 20000);
  assertEqual(bals.savings, 230000);
  assertEqual(bals.totalNetBalance, 280000, 'Total net worth preserved across rollover');

  // Carried bill + new Dec bill exist in Dec
  assertEqual(getSortedPeriods(draft).length, 2);
  assertEqual(draft.fixedExpenseInstances['2026-12-01'].length, 2);
});

// --- 5. Split Bills & Settle Up ---
test('splits: Lent/Split expense, partial Settle Up, over-settlement guard, and delete protection', () => {
  const storage = createMemoryStorage();
  const store = createStore({ storage, getToday: () => '2026-11-27' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-27',
    cycleStartDay: 1,
    openingUpiPaise: 200000,
  });

  const { entry, split } = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 60000,
    effectiveDate: '2026-11-27',
    note: 'Group dinner',
    split: { friendName: 'Aarav', owedPaise: 40000 },
  });
  assertEqual(store.getBalances().upi, 140000);

  // Over-settlement (> ₹400) must fail
  assertThrows(() =>
    store.settleSplit({ splitId: split.id, amountPaise: 45000, bucket: 'upi', effectiveDate: '2026-11-27' })
  );

  // Partial repayment ₹250 in Cash
  const repay1 = store.settleSplit({
    splitId: split.id,
    amountPaise: 25000,
    bucket: 'cash',
    effectiveDate: '2026-11-27',
  });
  assertEqual(store.getBalances().cash, 25000);
  assertEqual(deriveSplitRecordState(split, store.getState().ledger).outstandingPaise, 15000);

  // Cannot delete original expense while repayment exists
  assertThrows(() => store.deleteEntry(entry.id), 'Must block deleting expense with repayments');

  // Settle remaining ₹150
  store.settleSplit({
    splitId: split.id,
    amountPaise: 15000,
    bucket: 'upi',
    effectiveDate: '2026-11-27',
  });
  assertEqual(deriveSplitRecordState(split, store.getState().ledger).status, 'settled');
  assertEqual(store.getBalances().upi, 155000);

  // Duplicate settlement must fail
  assertThrows(() =>
    store.settleSplit({ splitId: split.id, amountPaise: 1000, bucket: 'upi', effectiveDate: '2026-11-27' })
  );

  // Deleting repay1 reopens outstanding balance cleanly
  store.deleteEntry(repay1.id);
  assertEqual(deriveSplitRecordState(split, store.getState().ledger).outstandingPaise, 25000);
});

// --- 6. Backward-Compatible v1 Backup Migration, CSV Export & Corrupted Restore Rejection ---
test('backup: v1 JSON migration, CSV export, backup preview, and corrupted import rejection', () => {
  const storage = createMemoryStorage();
  const store = createStore({ storage, getToday: () => '2026-11-27' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-27',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 100000,
  });
  store.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'academics',
    amountPaise: 4550,
    effectiveDate: '2026-11-27',
    note: '=Formula, "printout"',
  });

  const csv = store.exportCSV();
  assert(csv.includes('45.50'), 'CSV should contain decimal INR amount');
  assert(csv.includes("'=Formula"), 'CSV should neutralize formula prefix');

  // Simulated Phase 1 (v1) backup document without v2 fields
  const v1Backup = {
    schemaVersion: 1,
    appVersion: '0.1.0',
    lastModifiedAt: '2026-11-27T10:00:00.000Z',
    lastBackupAt: null,
    onboardingCompleted: true,
    settings: {
      cycleStartDay: 1,
      pendingCycleStartDay: null,
      rolloverMode: 'carry_forward',
      carryoverCapPaise: null,
      monthlySavingsTargetPaise: 0,
      includeOpeningSpendableInBudget: true,
      protectedReservePaise: 0,
      defaultSpendBucket: 'upi',
      showPaiseInSummary: false,
    },
    allowancePlan: { expectedMonthlyPaise: 500000, expectedDay: 1, defaultBucket: 'upi' },
    fixedExpenseRules: [],
    fixedExpenseInstances: { '2026-11-01': [] },
    periods: {
      '2026-11-01': {
        periodKey: '2026-11-01',
        startDate: '2026-11-01',
        endDate: '2026-11-30',
        cycleStartDaySnapshot: 1,
        status: 'active',
        rolloverApplied: false,
        rolloverSweptPaise: 0,
        closedAt: null,
      },
    },
    ledger: [
      {
        id: 'open_v1_1',
        type: 'adjustment',
        bucket: 'upi',
        direction: 'credit',
        reason: 'opening_balance',
        amountPaise: 300000,
        effectiveDate: '2026-11-27',
        periodKey: '2026-11-01',
        note: 'Opening UPI',
        createdAt: '2026-11-27T10:00:00.000Z',
        updatedAt: '2026-11-27T10:00:00.000Z',
      },
    ],
  };

  const preview = previewBackupJSON(JSON.stringify(v1Backup), { today: '2026-11-27' });
  assertEqual(preview.migratedFromV1, true);
  assertEqual(preview.balances.upi, 300000);

  store.restoreCompleteBackup(JSON.stringify(v1Backup));
  assertEqual(store.getBalances().upi, 300000);
  assertEqual(store.getState().schemaVersion, SCHEMA_VERSION);

  // Corrupted or negative-savings import must reject without overwriting existing state
  assertThrows(() => store.restoreCompleteBackup('{broken json'));
  assertThrows(() =>
    store.restoreCompleteBackup(JSON.stringify({ ...v1Backup, schemaVersion: 99 }))
  );
  assertEqual(store.getBalances().upi, 300000);
  assert(createStorageAdapter(storage) !== null);
  assert(assertSavingsNonNegativeChronological(store.getState().ledger) === 0);
  assert(getNegativeSpendWarnings(store.getBalances()).length === 0);
  assert(selectCategoryBreakdown(store.getState().ledger, '2026-11-01').totalNetSpentPaise === 0);
});

// --- 7. Full Phase 2 End-to-End UI + Reload Persistence Test ---
test('e2e ui: onboarding -> quick-add expense -> pace & category bars -> bills & splits settle -> history -> settings -> reload', () => {
  if (typeof document === 'undefined') return;

  const host = document.createElement('div');
  host.innerHTML = `
    <header class="app-header"><div class="app-header__inner"><nav id="top-nav"></nav></div></header>
    <main id="app-main"></main>
    <nav id="bottom-nav"></nav>
    <div id="modal-root"></div>
    <div id="toast-region"></div>
  `;
  const savedBody = Array.from(document.body.childNodes);
  document.body.textContent = '';
  document.body.appendChild(host);

  try {
    const storage = createMemoryStorage();
    let today = '2026-11-21';
    const store = createStore({ storage, getToday: () => today });
    const app = mountApp({ store });

    // 1. Onboarding
    document.getElementById('ob-allowance').value = '8,000';
    document.getElementById('ob-cash').value = '500';
    document.getElementById('ob-upi').value = '2,000';
    document.getElementById('ob-savings').value = '1,000';
    document.getElementById('ob-savings-target').value = '0';
    document.querySelector('#app-main form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    assert(document.body.textContent.includes('Safe-to-Spend Today'));
    assert(document.body.textContent.includes('Quick Expense'));

    // 2. Quick-Add Expense Bar (Printouts ₹50 on Cash)
    const printoutsBtn = Array.from(document.querySelectorAll('.quick-shortcuts .filter-pill')).find(
      (b) => b.textContent === 'Printouts'
    );
    printoutsBtn.click();
    const cashModeBtn = Array.from(document.querySelectorAll('.quick-bucket-btn')).find(
      (b) => b.textContent === 'Cash'
    );
    cashModeBtn.click();
    document.getElementById('quick-expense-amount').value = '50';
    document.querySelector('.quick-add-card').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    assertEqual(store.getBalances().cash, 45000);
    assert(document.body.textContent.includes('Printouts & Books'));

    // 3. Split Expense via Modal (₹400 UPI, friend Rahul owes ₹200)
    Array.from(document.querySelectorAll('.quick-action'))
      .find((b) => b.textContent.includes('Add Expense'))
      .click();
    document.getElementById('entry-amount').value = '400';
    document.getElementById('entry-note').value = 'Pizza';
    document.getElementById('entry-split-toggle').click();
    document.getElementById('entry-split-friend').value = 'Rahul';
    document.getElementById('entry-split-owed').value = '200';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    assertEqual(store.getBalances().upi, 160000);

    // 4. Bills & Splits view: Settle Rahul ₹200 -> Add fixed bill ₹300
    app.navigate('bills');
    assert(document.body.textContent.includes('Rahul'));
    Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'Partial').click();
    document.querySelector('.bills-stack form[class="split-subcard"]')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assertEqual(store.getBalances().upi, 180000);

    // Add fixed bill
    Array.from(document.querySelectorAll('button')).find((b) => b.textContent === '+ Add Bill').click();
    document.getElementById('bill-title').value = 'Metro Pass';
    document.getElementById('bill-amount').value = '300';
    document.getElementById('bill-title').closest('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assertEqual(selectDashboardViewModel(store.getState(), today).fixedBills.unpaidTotalPaise, 30000);

    // 5. History view & Reload persistence
    app.navigate('history');
    assert(document.body.textContent.includes('Pizza'));
    assert(document.body.textContent.includes('Settle Up'));

    const backupJson = store.exportBackup();
    const reloaded = createStore({ storage, getToday: () => today });
    reloaded.init();
    assertEqual(reloaded.getBalances().upi, 180000);

    app.navigate('settings');
    assert(document.body.textContent.includes('Export CSV'));
    assert(backupJson.includes('splitRecords'));
  } finally {
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }
});

// --- 8. Regression Tests: CSV Import, Mixed-Wallet Sweeps, cap_carryover & Migrations ---
test('csv import: exports RFC-4180 CSV with quotes/commas and imports cleanly into fresh active state', () => {
  const s1 = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-27' });
  s1.init();
  s1.completeOnboarding({ onboardingDate: '2026-11-27', cycleStartDay: 1 });
  s1.logTransaction({
    type: 'allowance',
    bucket: 'upi',
    amountPaise: 500000,
    effectiveDate: '2026-11-27',
    note: 'Mom, "Nov allowance"',
  });
  s1.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'subscriptions',
    amountPaise: 19900,
    effectiveDate: '2026-11-27',
    note: 'Spotify + print\nreceipt',
  });
  s1.logTransaction({
    type: 'transfer',
    transferKind: 'save',
    fromBucket: 'upi',
    toBucket: 'savings',
    amountPaise: 100000,
    effectiveDate: '2026-11-27',
    note: 'Monthly save',
  });

  const csv = s1.exportCSV();
  const parsedRows = parseRFC4180CSV(csv);
  assertEqual(parsedRows.length, 4);

  // Import into a separate clean store in the same active period
  const s2 = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-27' });
  s2.init();
  s2.completeOnboarding({ onboardingDate: '2026-11-27', cycleStartDay: 1, openingCashPaise: 25000 });

  const importRes = s2.importTransactionsFromCSV(csv);
  assertEqual(importRes.importedCount, 3);
  assertEqual(s2.getBalances().cash, 25000, 'Existing Cash preserved (not overwritten)');
  assertEqual(s2.getBalances().upi, 380100);
  assertEqual(s2.getBalances().savings, 100000);
  assertEqual(s2.getState().ledger.find((e) => e.type === 'allowance').note, 'Mom, "Nov allowance"');
});

test('csv import: rejects malformed CSV, duplicates, invalid amounts/types, and closed-period entries', () => {
  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-27' });
  store.init();
  store.completeOnboarding({ onboardingDate: '2026-11-27', cycleStartDay: 1, openingUpiPaise: 100000 });
  const existingTx = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 5000,
    effectiveDate: '2026-11-27',
    note: 'Lunch',
  });

  const validCsv = store.exportCSV();
  // Re-importing existing IDs must reject duplicates
  assertThrows(() => store.importTransactionsFromCSV(validCsv), 'Duplicate IDs must fail');

  // Unclosed quote / bad header / mismatched INR vs paise / unsupported rollover_sweep
  assertThrows(() => parseRFC4180CSV('a,"unclosed'));
  assertThrows(() =>
    parseAndValidateCSVImport('bad,header\r\n1,2', store.getState(), { today: '2026-11-27' })
  );

  const header = 'id,effectiveDate,periodKey,type,categoryOrDetail,bucket,fromBucket,toBucket,amountINR,amountPaise,note';
  const mismatchedAmt = `${header}\r\ncsv_1,2026-11-27,2026-11-01,expense,food_mess,upi,,,50.00,9999,Mismatch`;
  assertThrows(() => store.importTransactionsFromCSV(mismatchedAmt), 'Mismatched amountINR/paise must fail');

  const illegalSweep = `${header}\r\ncsv_2,2026-11-27,2026-11-01,transfer,rollover_sweep,,upi,savings,50.00,5000,Fake sweep`;
  assertThrows(() => store.importTransactionsFromCSV(illegalSweep), 'rollover_sweep in CSV must fail');

  const illegalOpening = `${header}\r\ncsv_3,2026-11-27,2026-11-01,adjustment,opening_balance,upi,,,50.00,5000,Fake open`;
  assertThrows(() => store.importTransactionsFromCSV(illegalOpening), 'opening_balance in CSV must fail');

  // Closed-period import must fail
  store.syncPeriodsToDate('2026-12-02');
  const closedTarget = `${header}\r\ncsv_4,2026-11-28,2026-11-01,expense,food_mess,upi,,,50.00,5000,Late`;
  assertThrows(() => store.importTransactionsFromCSV(closedTarget), 'Closed period CSV import must fail');
  assertEqual(store.getBalances().upi, 95000);
  assert(existingTx.entry.id.length > 0);
});

test('rollover: sweep_to_savings handles Cash-only, UPI-only, mixed wallets, protected reserve, and unpaid bills', () => {
  // 1. Cash-only sweep
  const sCash = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-27' });
  sCash.init();
  sCash.completeOnboarding({
    onboardingDate: '2026-11-27',
    cycleStartDay: 1,
    openingCashPaise: 120000,
    openingUpiPaise: 0,
    rolloverMode: 'sweep_to_savings',
  });
  sCash.syncPeriodsToDate('2026-12-01');
  assertEqual(sCash.getBalances().cash, 0);
  assertEqual(sCash.getBalances().savings, 120000);
  assertEqual(sCash.getBalances().totalNetBalance, 120000);

  // 2. UPI-only sweep
  const sUpi = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-27' });
  sUpi.init();
  sUpi.completeOnboarding({
    onboardingDate: '2026-11-27',
    cycleStartDay: 1,
    openingCashPaise: 0,
    openingUpiPaise: 150000,
    rolloverMode: 'sweep_to_savings',
  });
  sUpi.syncPeriodsToDate('2026-12-01');
  assertEqual(sUpi.getBalances().upi, 0);
  assertEqual(sUpi.getBalances().savings, 150000);

  // 3. Mixed Cash + UPI with protected reserve (₹300) + unpaid fixed bill (₹400) -> ₹700 must remain un-swept
  const sMix = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-27' });
  sMix.init();
  sMix.completeOnboarding({
    onboardingDate: '2026-11-27',
    cycleStartDay: 1,
    openingCashPaise: 100000, // ₹1,000
    openingUpiPaise: 80000,   // ₹800
    includeOpeningSpendableInBudget: true,
    protectedReservePaise: 30000, // ₹300
    rolloverMode: 'sweep_to_savings',
  });
  sMix.addFixedRule({
    title: 'Mess Bill',
    defaultAmountPaise: 40000, // ₹400
    category: 'food_mess',
    preferredBucket: 'upi',
    dueDay: 28,
  });

  // Total spendable = 1800, reserves = 300 + 400 = 700 -> eligible surplus = 1100 -> sweeps 800 UPI + 300 Cash
  sMix.syncPeriodsToDate('2026-12-01');
  const bals = sMix.getBalances();
  assertEqual(bals.upi, 0);
  assertEqual(bals.cash, 70000);
  assertEqual(bals.savings, 110000);
  assertEqual(bals.totalNetBalance, 180000, 'Total net worth preserved');
  assertEqual(sMix.getState().periods['2026-11-01'].rolloverSweptPaise, 110000);
});

test('rollover: cap_carryover enforces cap below, equal to, and above configured cap, and rejects missing cap', () => {
  const runCapCase = (cashPaise, upiPaise, capPaise) => {
    const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-27' });
    store.init();
    store.completeOnboarding({
      onboardingDate: '2026-11-27',
      cycleStartDay: 1,
      openingCashPaise: cashPaise,
      openingUpiPaise: upiPaise,
      rolloverMode: 'carry_forward',
    });
    store.updateSettings({ rolloverMode: 'cap_carryover', carryoverCapPaise: capPaise });
    store.syncPeriodsToDate('2026-12-01');
    return store;
  };

  // Below cap (300 < 500): sweeps 0
  const sBelow = runCapCase(10000, 20000, 50000);
  assertEqual(sBelow.getBalances().savings, 0);
  assertEqual(sBelow.getBalances().spendableBalance, 30000);

  // Equal to cap (500 == 500): sweeps 0
  const sEqual = runCapCase(20000, 30000, 50000);
  assertEqual(sEqual.getBalances().savings, 0);
  assertEqual(sEqual.getBalances().spendableBalance, 50000);

  // Above cap (800 Cash + 700 UPI = 1500, cap 500 -> sweeps 1000: 700 UPI + 300 Cash, leaves 500 Cash)
  const sAbove = runCapCase(80000, 70000, 50000);
  assertEqual(sAbove.getBalances().savings, 100000);
  assertEqual(sAbove.getBalances().upi, 0);
  assertEqual(sAbove.getBalances().cash, 50000);
  assertEqual(sAbove.getBalances().spendableBalance, 50000);
  assertEqual(sAbove.getState().periods['2026-11-01'].summary.capAchieved, true);

  // Missing/invalid cap in cap_carryover must fail safely instead of silently treating as carry_forward
  const badDraft = sEqual.getState();
  badDraft.periods['2026-12-01'].status = 'active';
  badDraft.settings.carryoverCapPaise = null;
  assertThrows(() => advancePeriodsWithRollover(badDraft, '2027-01-05'), 'Missing cap must throw');
});

test('migrations: Phase 1 v1 cap_carryover and Phase 2 v2 backups restore cleanly', () => {
  const v1CapBackup = {
    schemaVersion: 1,
    appVersion: '0.1.0',
    lastModifiedAt: '2026-11-27T10:00:00.000Z',
    lastBackupAt: null,
    onboardingCompleted: true,
    settings: {
      cycleStartDay: 1,
      pendingCycleStartDay: null,
      rolloverMode: 'cap_carryover',
      carryoverCapPaise: 50000,
      monthlySavingsTargetPaise: 0,
      includeOpeningSpendableInBudget: true,
      protectedReservePaise: 0,
      defaultSpendBucket: 'upi',
      showPaiseInSummary: false,
    },
    allowancePlan: { expectedMonthlyPaise: 500000, expectedDay: 1, defaultBucket: 'upi' },
    fixedExpenseRules: [],
    fixedExpenseInstances: { '2026-11-01': [] },
    periods: {
      '2026-11-01': {
        periodKey: '2026-11-01',
        startDate: '2026-11-01',
        endDate: '2026-11-30',
        cycleStartDaySnapshot: 1,
        status: 'active',
        rolloverApplied: false,
        rolloverSweptPaise: 0,
        closedAt: null,
      },
    },
    ledger: [
      {
        id: 'open_v1_cap',
        type: 'adjustment',
        bucket: 'upi',
        direction: 'credit',
        reason: 'opening_balance',
        amountPaise: 120000,
        effectiveDate: '2026-11-27',
        periodKey: '2026-11-01',
        note: 'Opening UPI',
        createdAt: '2026-11-27T10:00:00.000Z',
        updatedAt: '2026-11-27T10:00:00.000Z',
      },
    ],
  };

  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-02' });
  store.init();
  store.restoreCompleteBackup(JSON.stringify(v1CapBackup));
  assertEqual(store.getState().schemaVersion, SCHEMA_VERSION);
  assertEqual(store.getState().settings.carryoverCapPaise, 50000);

  // Advancing period enforces the migrated cap_carryover (1200 -> keeps 500, sweeps 700)
  store.syncPeriodsToDate('2026-12-02');
  assertEqual(store.getBalances().upi, 50000);
  assertEqual(store.getBalances().savings, 70000);

  // Re-export v2 backup and restore into a new store
  const v2Json = store.exportBackup();
  const s2 = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-02' });
  s2.init();
  s2.restoreCompleteBackup(v2Json);
  assertEqual(s2.getBalances().upi, 50000);
  assertEqual(s2.getBalances().savings, 70000);
});

test('splits: ordinary refund without splitId does not reduce friend debt, linked splitId reduces debt, and mismatched splitId is rejected', () => {
  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-27' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-27',
    cycleStartDay: 1,
    openingUpiPaise: 200000,
  });

  // ₹500 expense with ₹250 friend split
  const { entry: exp1, split } = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 50000,
    effectiveDate: '2026-11-27',
    note: 'Dinner',
    split: { friendName: 'Kiran', owedPaise: 25000 },
  });

  // Second unrelated ₹500 expense
  const { entry: exp2 } = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'travel',
    amountPaise: 50000,
    effectiveDate: '2026-11-27',
    note: 'Cab',
  });

  // Add ordinary ₹100 refund linked to exp1 WITHOUT splitId -> friend debt must remain ₹250
  store.logTransaction({
    type: 'refund',
    bucket: 'upi',
    category: 'food_mess',
    relatedEntryId: exp1.id,
    relatedEffectiveDate: exp1.effectiveDate,
    confirmCrossBucket: false,
    amountPaise: 10000,
    effectiveDate: '2026-11-27',
    note: 'Merchant discount refund',
  });

  let splitState = deriveSplitRecordState(split, store.getState().ledger);
  assertEqual(splitState.repaidPaise, 0, 'Ordinary refund without splitId must not count as repayment');
  assertEqual(splitState.outstandingPaise, 25000, 'Outstanding friend debt must remain ₹250');

  // Add linked ₹100 repayment WITH the correct splitId -> outstanding debt must become ₹150
  store.settleSplit({
    splitId: split.id,
    amountPaise: 10000,
    bucket: 'upi',
    effectiveDate: '2026-11-27',
  });
  splitState = deriveSplitRecordState(split, store.getState().ledger);
  assertEqual(splitState.repaidPaise, 10000);
  assertEqual(splitState.outstandingPaise, 15000, 'Outstanding friend debt must become ₹150');

  // Reject a refund whose splitId references a different expense (exp2 instead of exp1)
  assertThrows(
    () =>
      store.logTransaction({
        type: 'refund',
        bucket: 'upi',
        category: 'travel',
        relatedEntryId: exp2.id,
        relatedEffectiveDate: exp2.effectiveDate,
        splitId: split.id,
        confirmCrossBucket: false,
        amountPaise: 5000,
        effectiveDate: '2026-11-27',
        note: 'Mismatched splitId refund',
      }),
    'Refund with splitId referencing a different expense must be rejected'
  );
  assertEqual(deriveSplitRecordState(split, store.getState().ledger).outstandingPaise, 15000);
});

// --- 14. Feature 1: One-Tap Frequent Spend Chips ---
test('quickSpend: shortcut CRUD, one-tap UPI/Cash logging, validation, and duplicate-tap protection', () => {
  let today = '2026-11-10';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 100000,
  });

  // Defaults present
  assertEqual(store.getState().quickSpendShortcuts.length, 4);

  // Reject invalid shortcut data
  assertThrows(() => store.addQuickSpendShortcut({ name: '', amountPaise: 2000, category: 'chai_snacks' }));
  assertThrows(() => store.addQuickSpendShortcut({ name: 'Zero', amountPaise: 0, category: 'chai_snacks' }));
  assertThrows(() => store.addQuickSpendShortcut({ name: 'Bad', amountPaise: 1000, category: 'invalid_cat' }));

  // Create, edit, reorder, delete
  const created = store.addQuickSpendShortcut({ name: 'Metro', amountPaise: 3500, category: 'travel' });
  assertEqual(store.getState().quickSpendShortcuts.length, 5);
  store.updateQuickSpendShortcut(created.id, { name: 'Metro Pass', amountPaise: 4500 });
  assertEqual(store.getState().quickSpendShortcuts[4].amountPaise, 4500);
  store.moveQuickSpendShortcut(created.id, 'up');
  assertEqual(store.getState().quickSpendShortcuts[3].id, created.id);

  // One-tap UPI + Cash
  const tap1 = store.logQuickSpendShortcut(created.id, 'upi', { nowMs: 10000 });
  assertEqual(tap1.duplicateBlocked, false);
  assertEqual(store.getBalances().upi, 95500);

  // Rapid duplicate tap within cooldown is blocked
  const dupTap = store.logQuickSpendShortcut(created.id, 'upi', { nowMs: 10400 });
  assertEqual(dupTap.duplicateBlocked, true);
  assertEqual(store.getBalances().upi, 95500);

  // Different wallet tap or tap after cooldown succeeds
  const cashTap = store.logQuickSpendShortcut('qs_chai', 'cash', { nowMs: 10500 });
  assertEqual(cashTap.duplicateBlocked, false);
  assertEqual(store.getBalances().cash, 48000);

  store.deleteQuickSpendShortcut(created.id);
  assertEqual(store.getState().quickSpendShortcuts.length, 4);
});

// --- 15. Feature 2: Friend Splits Wallet & Income Isolation ---
test('splits: partial and full settlement update wallet & spendable balances without inflating income', () => {
  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-12' });
  store.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 20000,
    openingUpiPaise: 100000,
  });

  const { split } = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 60000,
    effectiveDate: '2026-11-10',
    note: 'Team pizza',
    split: { friendName: 'Riya', owedPaise: 30000 },
  });

  assertEqual(store.getBalances().upi, 40000);
  store.settleSplit({ splitId: split.id, amountPaise: 10000, bucket: 'cash', effectiveDate: '2026-11-11' });
  assertEqual(store.getBalances().cash, 30000);

  // Full settle remaining ₹200
  store.settleSplit({ splitId: split.id, amountPaise: 20000, bucket: 'upi', effectiveDate: '2026-11-12' });
  assertEqual(store.getBalances().upi, 60000);
  assertEqual(store.getBalances().spendableBalance, 90000);

  // Repayments must NOT count as new income
  const dash = selectDashboardViewModel(store.getState(), '2026-11-12');
  assertEqual(dash.totalIncomeThisMonthPaise, 0);
  assertEqual(dash.splitSummary.totalOutstandingPaise, 0);

  // Prevent duplicate settlement
  assertThrows(() =>
    store.settleSplit({ splitId: split.id, amountPaise: 1000, bucket: 'upi', effectiveDate: '2026-11-12' })
  );
});

// --- 16. Feature 3: No-Spend & Within-Budget Streaks ---
test('streaks: tracks completed days, excludes today/transfers, honors refunds & period transitions, and seals past limits', () => {
  let today = '2026-11-28';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.completeOnboarding({
    onboardingDate: '2026-11-25',
    cycleStartDay: 1,
    openingUpiPaise: 60000, // ₹600 across 6 remaining days = ₹100/day cap on Nov 25
  });

  // Nov 25: ₹50 expense (within ₹100 cap, breaks no-spend)
  // Nov 26: ₹0 spend + transfer to savings (excluded!) -> no-spend & within-budget
  // Nov 27: ₹200 expense refunded ₹200 -> net ₹0 spend -> no-spend & within-budget
  // Nov 28 (today): ₹500 expense (unfinished current day MUST NOT break yesterday's streak)
  const { entry: nov27Exp } = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'shopping',
    amountPaise: 20000,
    effectiveDate: '2026-11-27',
    note: 'Returned item',
  });
  store.logTransaction({
    type: 'refund',
    bucket: 'upi',
    category: 'shopping',
    relatedEntryId: nov27Exp.id,
    relatedEffectiveDate: nov27Exp.effectiveDate,
    confirmCrossBucket: false,
    amountPaise: 20000,
    effectiveDate: '2026-11-27',
    note: 'Full refund',
  });
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'chai_snacks',
    amountPaise: 5000,
    effectiveDate: '2026-11-25',
    note: 'Chai',
  });
  store.logTransaction({
    type: 'transfer',
    transferKind: 'save',
    fromBucket: 'upi',
    toBucket: 'savings',
    amountPaise: 10000,
    effectiveDate: '2026-11-26',
    note: 'Save on Nov 26',
  });
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'shopping',
    amountPaise: 25000,
    effectiveDate: '2026-11-28',
    note: 'Current day unfinished spend',
  });

  // Seal historical day snapshots cleanly and verify streaks through Nov 27
  store.syncPeriodsToDate('2026-11-28');
  let streaks = computeStreaks(store.getState(), '2026-11-28');
  assertEqual(streaks.noSpendStreak, 2, 'Nov 26 + Nov 27 had ₹0 eligible net spend');
  assertEqual(streaks.withinBudgetStreak, 3, 'Nov 25, 26, 27 stayed within daily cap');

  // Changing reserve on Nov 28 must NOT break Nov 25..27 sealed snapshots
  store.updateSettings({ protectedReservePaise: 25000 });
  streaks = computeStreaks(store.getState(), '2026-11-28');
  assertEqual(streaks.withinBudgetStreak, 3, 'Historical daily caps must not shrink retroactively');

  // Advance across month/period rollover to Dec 2 without expenses -> Dec 1 counts too
  today = '2026-12-02';
  store.syncPeriodsToDate('2026-12-02');
  const afterRolloverStreaks = computeStreaks(store.getState(), '2026-12-02');
  assert(afterRolloverStreaks.noSpendStreak >= 3, 'Streak carries across period/month boundary cleanly');
});

// --- 17. Feature 4: Savings Goals Pots ---
test('goals: create, edit, contribute, withdraw, leftover surplus move without wallet inflation', () => {
  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-20' });
  store.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 20000,
    openingUpiPaise: 80000,
    openingSavingsPaise: 50000,
    protectedReservePaise: 20000,
  });

  // Reject invalid goal inputs
  assertThrows(() => store.addSavingsGoal({ name: '', targetPaise: 10000 }));
  assertThrows(() => store.addSavingsGoal({ name: 'Zero', targetPaise: 0 }));

  const g1 = store.addSavingsGoal({ name: 'New Headphones', targetPaise: 100000, targetDate: '2026-12-31' });
  store.updateSavingsGoal(g1.id, { name: 'Headphones Pro', targetPaise: 120000 });

  const initialNet = store.getBalances().totalNetBalance; // ₹1,500
  // Allocate ₹300 from existing unallocated savings -> zero change to wallet balances!
  store.contributeToGoal({ goalId: g1.id, amountPaise: 30000, source: 'savings' });
  assertEqual(store.getBalances().savings, 50000);
  assertEqual(store.getBalances().totalNetBalance, initialNet);

  // Over-allocating beyond unallocated ₹200 savings must reject
  assertThrows(() => store.contributeToGoal({ goalId: g1.id, amountPaise: 30000, source: 'savings' }));

  // Contribute ₹300 from UPI -> creates 'save' transfer and preserves net worth
  store.contributeToGoal({ goalId: g1.id, amountPaise: 30000, source: 'upi' });
  assertEqual(store.getBalances().upi, 50000);
  assertEqual(store.getBalances().savings, 80000);
  assertEqual(store.getBalances().totalNetBalance, initialNet);

  const prog = computeGoalProgress(store.getState().savingsGoals[0]);
  assertEqual(prog.percent, 50);
  assertEqual(prog.remainingPaise, 60000);
  assertEqual(prog.isCompleted, false);

  // Withdraw ₹100 to Cash -> creates 'withdraw_savings' transfer
  store.withdrawFromGoal({ goalId: g1.id, amountPaise: 10000, destination: 'cash' });
  assertEqual(store.getBalances().cash, 30000);
  assertEqual(store.getBalances().savings, 70000);

  // Move eligible leftover surplus (UPI + Cash minus ₹200 reserve = ₹600) to goal
  store.moveLeftoverToGoal({ goalId: g1.id, upiAmountPaise: 40000, cashAmountPaise: 20000 });
  assertEqual(store.getState().savingsGoals[0].savedPaise, 110000);
  assertEqual(store.getBalances().totalNetBalance, initialNet, 'Leftover move must never inflate net worth');
});

// --- 18. Feature 5: Smart Monthly Summary Card ---
test('monthlySummary: top category, 100% Cash/UPI split, weekday, fixed bills, refunds & empty month', () => {
  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-29' });
  store.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 100000,
    openingUpiPaise: 100000,
  });

  const periodKey = '2026-11-01';
  // Empty month check
  const emptyMs = computeMonthlySummary(store.getState(), periodKey);
  assertEqual(emptyMs.hasExpenses, false);
  assertEqual(emptyMs.cashPercent, 0);
  assertEqual(emptyMs.upiPercent, 0);

  // Excluded transfer
  store.logTransaction({
    type: 'transfer',
    transferKind: 'save',
    fromBucket: 'upi',
    toBucket: 'savings',
    amountPaise: 50000,
    effectiveDate: '2026-11-25',
  });

  // Fixed expense ₹300 UPI on Friday 2026-11-27
  const rule = store.addFixedRule({
    title: 'Wi-Fi',
    defaultAmountPaise: 30000,
    category: 'utilities_recharge',
    preferredBucket: 'upi',
    dueDay: 10,
  });
  store.payFixedBill({
    instanceId: `fxi_${periodKey}_${rule.id}`,
    amountPaise: 30000,
    bucket: 'upi',
    effectiveDate: '2026-11-27',
  });

  // Normal expense ₹200 Cash with ₹100 friend repayment on Saturday 2026-11-28 -> net ₹100 Cash
  const { split } = store.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'food_mess',
    amountPaise: 20000,
    effectiveDate: '2026-11-28',
    split: { friendName: 'Amit', owedPaise: 10000 },
  });
  store.settleSplit({ splitId: split.id, amountPaise: 10000, bucket: 'upi', effectiveDate: '2026-11-29' });

  assertEqual(getWeekdayIndex('2026-11-27'), 5, '2026-11-27 must be Friday');
  const ms = computeMonthlySummary(store.getState(), periodKey);
  assertEqual(ms.hasExpenses, true);
  assertEqual(ms.totalSpentPaise, 40000);
  assertEqual(ms.topCategory.category, 'utilities_recharge');
  assertEqual(ms.cashSpentPaise, 10000);
  assertEqual(ms.upiSpentPaise, 30000);
  assertEqual(ms.cashPercent, 25);
  assertEqual(ms.upiPercent, 75);
  assertEqual(ms.cashPercent + ms.upiPercent, 100);
  assertEqual(ms.highestWeekday.weekdayName, 'Friday');
});

// --- 19. Migration v2 -> v3 & JSON Backup Round-Trip ---
test('migration & backup: upgrades v2 state cleanly and round-trips v3 JSON with goals & shortcuts', () => {
  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-29' });
  store.completeOnboarding({
    onboardingDate: '2026-11-15',
    cycleStartDay: 1,
    openingCashPaise: 10000,
    openingUpiPaise: 20000,
    openingSavingsPaise: 30000,
  });
  store.addQuickSpendShortcut({ name: 'Coffee', amountPaise: 2500, category: 'chai_snacks' });
  const g = store.addSavingsGoal({ name: 'Trip', targetPaise: 50000, targetDate: '2027-01-15' });
  store.contributeToGoal({ goalId: g.id, amountPaise: 15000, source: 'savings' });

  const exported = store.exportBackup();
  const store2 = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-29' });
  store2.restoreCompleteBackup(exported);
  assertEqual(store2.getState().quickSpendShortcuts.length, 5);
  assertEqual(store2.getState().savingsGoals[0].savedPaise, 15000);

  // Legacy v2 JSON upgrade check
  const v2State = store.getState();
  v2State.schemaVersion = 2;
  delete v2State.quickSpendShortcuts;
  delete v2State.dailyCapSnapshots;
  delete v2State.savingsGoals;
  delete v2State.onboardingDate;

  const { state: upgraded, migratedFromVersion } = migrateState(v2State);
  assertEqual(migratedFromVersion, 2);
  assertEqual(upgraded.schemaVersion, 3);
  assertEqual(upgraded.onboardingDate, '2026-11-15');
  assertEqual(upgraded.quickSpendShortcuts.length, 4);
  assertEqual(upgraded.savingsGoals.length, 0);
  validateStateInvariants(upgraded, { today: '2026-11-29' });
});

// --- 20. E2E UI Verification for All 5 Upgrade Cards ---
test('e2e ui upgrades: quick chips, streaks, pending paybacks, goals, monthly summary, and shortcut customization', () => {
  if (typeof document === 'undefined') return;

  const host = document.createElement('div');
  host.innerHTML = `
    <header class="app-header"><div class="app-header__inner"><nav id="top-nav"></nav></div></header>
    <main id="app-main"></main>
    <nav id="bottom-nav"></nav>
    <div id="modal-root"></div>
    <div id="toast-region"></div>
  `;
  const savedBody = Array.from(document.body.childNodes);
  document.body.textContent = '';
  document.body.appendChild(host);

  try {
    const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-29' });
    const app = mountApp({ store });
    store.completeOnboarding({
      onboardingDate: '2026-11-25',
      cycleStartDay: 1,
      openingCashPaise: 50000,
      openingUpiPaise: 100000,
      openingSavingsPaise: 40000,
    });

    // Dashboard renders One-Tap chips, Streaks, Pending Paybacks, Savings Goals, Monthly Summary
    const text1 = document.body.textContent;
    assert(text1.includes('One-Tap Spend') && text1.includes('Chai'));
    assert(text1.includes('Within-Budget') && text1.includes('No-Spend'));
    assert(text1.includes('Pending Paybacks'));
    assert(text1.includes('Savings Goals'));
    assert(text1.includes('Monthly Summary'));

    // Click first quick chip (₹20 Chai on UPI)
    document.querySelector('.quick-chip').click();
    assertEqual(store.getBalances().upi, 98000);
    assert(document.body.textContent.includes('Top Category'));

    // Create split & verify one-tap Settle in Bills & Splits
    store.logTransaction({
      type: 'expense',
      bucket: 'upi',
      category: 'food_mess',
      amountPaise: 40000,
      effectiveDate: '2026-11-29',
      note: 'Lunch split',
      split: { friendName: 'Meera', owedPaise: 20000 },
    });
    assert(document.body.textContent.includes('Meera'));
    app.navigate('bills');
    Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'Settle').click();
    assertEqual(store.getBalances().upi, 78000);

    // Navigate to settings & verify Quick Spend Shortcuts section renders
    app.navigate('settings');
    assert(document.body.textContent.includes('Quick Spend Shortcuts'));
  } finally {
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }
});

// --- 21. Audit Regression Tests (H-1, H-2, M-1, M-2) ---
test('streaks H-1: spending on period endDate followed by sweep_to_savings & cap_carryover preserves withinBudgetStreak', () => {
  for (const mode of ['sweep_to_savings', 'cap_carryover']) {
    let today = '2026-11-30';
    const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
    store.completeOnboarding({
      onboardingDate: '2026-11-30',
      cycleStartDay: 1,
      openingUpiPaise: 100000, // ₹1,000
      monthlySavingsTargetPaise: 50000, // ₹500 target -> ₹500 cap on Nov 30
      rolloverMode: mode === 'sweep_to_savings' ? 'sweep_to_savings' : 'carry_forward',
    });
    if (mode === 'cap_carryover') {
      store.updateSettings({ rolloverMode: 'cap_carryover', carryoverCapPaise: 10000 });
    }

    // Spend ₹100 on Nov 30 (well within ₹500 cap)
    store.logTransaction({
      type: 'expense',
      bucket: 'upi',
      category: 'food_mess',
      amountPaise: 10000,
      effectiveDate: '2026-11-30',
      note: 'End-of-period dinner',
    });

    // Clear Nov 30 snapshot to simulate offline rollover on Dec 1 without prior seal
    const raw = JSON.parse(store.exportBackup());
    delete raw.dailyCapSnapshots['2026-11-30'];
    const storeNext = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-01' });
    storeNext.restoreCompleteBackup(JSON.stringify(raw));

    // Rollover sweeps excess UPI on Dec 1 -> must NOT retroactively shrink Nov 30 cap to 0
    storeNext.syncPeriodsToDate('2026-12-01');
    const streaks = computeStreaks(storeNext.getState(), '2026-12-01');
    assertEqual(streaks.withinBudgetStreak, 1, `${mode}: Nov 30 within-budget streak must be preserved`);
    assert(storeNext.getState().dailyCapSnapshots['2026-11-30'] >= 10000, `${mode}: Nov 30 sealed cap must remain >= ₹100`);

    // Direct H-1 verification: on an unsealed rolled-over state, computeHistoricalDailyCapForDate
    // and computeStreaks must still compute the true ₹500 cap (ignoring rollover_sweep & isCarriedOver)
    const rolledOverUnsealed = storeNext.getState();
    delete rolledOverUnsealed.dailyCapSnapshots['2026-11-30'];
    assertEqual(
      computeHistoricalDailyCapForDate(rolledOverUnsealed, '2026-11-30'),
      50000,
      `${mode}: unsealed historical cap on Nov 30 must remain ₹500 after rollover`
    );
    assertEqual(
      computeStreaks(rolledOverUnsealed, '2026-12-01').withinBudgetStreak,
      1,
      `${mode}: unsealed rolled-over state must preserve withinBudgetStreak`
    );
  }
});

test('streaks H-2: restoreCompleteBackup seals missing past caps before subsequent settings change and never overwrites sealed caps', () => {
  const sOrig = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-28' });
  sOrig.completeOnboarding({
    onboardingDate: '2026-11-25',
    cycleStartDay: 1,
    openingUpiPaise: 60000, // ₹600 over 6 days = ₹100/day on Nov 25
  });
  sOrig.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'chai_snacks',
    amountPaise: 9000, // ₹90 <= ₹100 cap on Nov 27
    effectiveDate: '2026-11-27',
  });

  // Simulate unsealed v2 backup missing dailyCapSnapshots
  const unsealedBackup = JSON.parse(sOrig.exportBackup());
  unsealedBackup.schemaVersion = 2;
  delete unsealedBackup.dailyCapSnapshots;
  delete unsealedBackup.quickSpendShortcuts;
  delete unsealedBackup.savingsGoals;
  delete unsealedBackup.onboardingDate;

  const restored = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-29' });
  restored.restoreCompleteBackup(JSON.stringify(unsealedBackup));
  const sealedBeforeChange = restored.getState().dailyCapSnapshots['2026-11-27'];
  assert(sealedBeforeChange >= 9000, 'Nov 27 snapshot must be sealed immediately on restore');

  // Changing reserve on Nov 29 must NOT alter already-sealed Nov 27 snapshot
  restored.updateSettings({ protectedReservePaise: 50000 });
  assertEqual(
    restored.getState().dailyCapSnapshots['2026-11-27'],
    sealedBeforeChange,
    'Sealed snapshot must never be overwritten by settings changes'
  );
  assert(computeStreaks(restored.getState(), '2026-11-29').withinBudgetStreak >= 2);
});

test('monthlySummary M-1: cross-wallet unlinked refund keeps category, weekday, Cash and UPI totals consistent', () => {
  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-29' });
  store.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 50000,
  });

  // ₹200 Cash shopping on Monday 2026-11-23
  store.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'shopping',
    amountPaise: 20000,
    effectiveDate: '2026-11-23',
  });
  // Unlinked ₹100 refund credited to UPI on Monday 2026-11-23
  store.logTransaction({
    type: 'refund',
    bucket: 'upi',
    category: 'shopping',
    relatedEntryId: null,
    relatedEffectiveDate: null,
    confirmCrossBucket: false,
    amountPaise: 10000,
    effectiveDate: '2026-11-23',
    note: 'Cashback voucher',
  });

  const ms = computeMonthlySummary(store.getState(), '2026-11-01');
  assertEqual(ms.hasExpenses, true);
  assertEqual(ms.totalSpentPaise, 10000);
  assertEqual(ms.cashSpentPaise + ms.upiSpentPaise, ms.totalSpentPaise);
  assertEqual(ms.topCategory.amountPaise, ms.totalSpentPaise);
  assertEqual(ms.highestWeekday.amountPaise, ms.totalSpentPaise);
  assertEqual(ms.cashPercent + ms.upiPercent, 100);
});

test('quickSpend M-2: preserves selected Cash/UPI wallet across multiple consecutive Quick Spend taps', () => {
  if (typeof document === 'undefined') return;

  const host = document.createElement('div');
  host.innerHTML = `
    <header class="app-header"><div class="app-header__inner"><nav id="top-nav"></nav></div></header>
    <main id="app-main"></main>
    <nav id="bottom-nav"></nav>
    <div id="modal-root"></div>
    <div id="toast-region"></div>
  `;
  const savedBody = Array.from(document.body.childNodes);
  document.body.textContent = '';
  document.body.appendChild(host);

  try {
    const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-29' });
    mountApp({ store });
    store.completeOnboarding({
      onboardingDate: '2026-11-25',
      cycleStartDay: 1,
      openingCashPaise: 50000, // ₹500
      openingUpiPaise: 100000, // ₹1,000
      defaultSpendBucket: 'upi',
    });

    // Switch wallet toggle to Cash
    const cashBtn = Array.from(document.querySelectorAll('.quick-bucket-btn')).find((b) => b.textContent === 'Cash');
    cashBtn.click();

    // Tap two different shortcuts consecutively without re-toggling Cash
    document.querySelectorAll('.quick-chip')[0].click(); // ₹20 Chai
    document.querySelectorAll('.quick-chip')[1].click(); // ₹40 Auto/Bus

    assertEqual(store.getBalances().cash, 44000, 'Both taps must deduct from selected Cash wallet');
    assertEqual(store.getBalances().upi, 100000, 'Default UPI wallet must remain untouched');

    // Changing defaultSpendBucket in Settings clears temporary Dashboard selection
    store.updateSettings({ defaultSpendBucket: 'cash' });
    store.updateSettings({ defaultSpendBucket: 'upi' });
    document.querySelectorAll('.quick-chip')[0].click(); // logs ₹20 using new default (UPI)
    assertEqual(store.getBalances().upi, 98000, 'Updating defaultSpendBucket in Settings must take effect');

    // Resetting all data clears temporary selection
    Array.from(document.querySelectorAll('.quick-bucket-btn')).find((b) => b.textContent === 'Cash').click();
    store.resetAllData();
    store.completeOnboarding({
      onboardingDate: '2026-11-25',
      cycleStartDay: 1,
      openingCashPaise: 50000,
      openingUpiPaise: 100000,
      defaultSpendBucket: 'upi',
    });
    document.querySelectorAll('.quick-chip')[0].click();
    assertEqual(store.getBalances().upi, 98000, 'resetAllData must clear temporary quick bucket selection');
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
