import {
  buildMonthlyReportData,
  computeDailyEligibleSpendMap,
  computeHistoricalDailyCapForDate,
  computeMonthlySummary,
  computeStreaks,
  createHistoricalDailyCapResolver,
  createPeriodLookup,
  resolveTrackingStartDate,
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
import { RECURRING_STATE_LOCK_NAME, SCHEMA_VERSION } from '../js/domain/constants.js';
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
import {
  advanceRecurringDueDate,
  buildDeterministicRecurringLedgerEntryId,
  buildDeterministicRecurringOccurrenceId,
  calculateNextRecurringDueDate,
  createRecurringOccurrenceRecord,
  createRecurringRuleRecord,
  derivePendingRecurringOccurrences,
  deriveUpcomingRecurringOccurrences,
  findRecurringOccurrence,
  isRecurringRuleDue,
  nextMonotonicIso,
  resolveInitialNextDueDate,
  validateRecurringOccurrenceAction,
  validateRecurringOccurrenceShape,
  validateRecurringOccurrencesCollection,
  validateRecurringRuleShape,
  validateRecurringRulesCollection,
} from '../js/domain/recurring.js';
import { deriveSplitRecordState } from '../js/domain/splits.js';
import {
  buildDuplicateEntryDraft,
  isEntryDuplicable,
  sanitizeCreateEntryFields,
  validateStateInvariants,
} from '../js/domain/validation.js';
import { MAX_RECURRING_PROJECTION_STEPS, computeSmartSpendingInsights } from '../js/domain/insights.js';
import {
  HISTORY_PAGE_SIZE,
  countAdvancedHistoryFilters,
  getEntryPermissions,
  prepareHistorySearchContext,
  selectCategoryBreakdown,
  selectDashboardViewModel,
  selectFixedBillsViewModel,
  selectHistoryGroups,
  selectHistoryResults,
  selectPendingRecurringOccurrences,
  selectRecurringHistoryViewModel,
  selectRecurringOccurrencesHistory,
  selectSavingsGoalsViewModel,
  selectSmartSpendingInsights,
  selectUpcomingRecurringOccurrences,
} from '../js/state/selectors.js';
import { createStore } from '../js/state/store.js';
import * as backupApi from '../js/storage/backup.js';
import { parseAndValidateBackup, parseAndValidateCSVImport, parseRFC4180CSV, previewBackupJSON } from '../js/storage/backup.js';
import { createInitialAppState, migrateState } from '../js/storage/migrations.js';
import { formatPaisePDF, generateMonthlyReportPdf } from '../js/storage/pdfReport.js';
import { createMemoryStorage, createStorageAdapter } from '../js/storage/storageAdapter.js';
import { mountApp, registerServiceWorker } from '../js/app.js';
import { STORAGE_KEYS } from '../js/domain/constants.js';
import {
  animateCountUpPaise,
  applyRouteEntrance,
  playNonBlockingModalExit,
  prefersReducedMotion,
} from '../js/ui/animate.js';
import { downloadBlob } from '../js/ui/dom.js';
import { openEntryModal } from '../js/ui/modals/entryModal.js';
import { createSmartInsightsSection, resolveInsightHistoryPreset } from '../js/ui/smartInsights.js';
import {
  THEME_META_COLORS,
  THEME_PREFERENCES,
  createThemeController,
  normalizeThemePreference,
  readStoredThemePreference,
  resolveEffectiveTheme,
} from '../js/ui/theme.js';
import { renderAnalyticsView } from '../js/ui/views/analyticsView.js';
import { renderBillsView } from '../js/ui/views/billsView.js';
import { renderDashboardView } from '../js/ui/views/dashboardView.js';
import { renderHistoryView } from '../js/ui/views/historyView.js';
import { renderOnboardingView } from '../js/ui/views/onboardingView.js';
import { renderSettingsView } from '../js/ui/views/settingsView.js';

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

async function assertRejects(asyncFn, message) {
  let rejected = false;
  try {
    await asyncFn();
  } catch {
    rejected = true;
  }
  if (!rejected) throw new Error(message || 'Expected async function to reject');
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
test('backup: v1 JSON migration, CSV export, backup preview, and corrupted import rejection', async () => {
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

  await store.restoreCompleteBackup(JSON.stringify(v1Backup));
  assertEqual(store.getBalances().upi, 300000);
  assertEqual(store.getState().schemaVersion, SCHEMA_VERSION);

  // Corrupted or negative-savings import must reject without overwriting existing state
  await assertRejects(() => store.restoreCompleteBackup('{broken json'));
  await assertRejects(() =>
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

test('migrations: Phase 1 v1 cap_carryover and Phase 2 v2 backups restore cleanly', async () => {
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
  await store.restoreCompleteBackup(JSON.stringify(v1CapBackup));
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
  await s2.restoreCompleteBackup(v2Json);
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
test('migration & backup: upgrades v2 state cleanly and round-trips v3 JSON with goals & shortcuts', async () => {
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
  await store2.restoreCompleteBackup(exported);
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
  assertEqual(upgraded.schemaVersion, SCHEMA_VERSION);
  assertEqual(upgraded.onboardingDate, '2026-11-15');
  assertEqual(upgraded.quickSpendShortcuts.length, 4);
  assertEqual(upgraded.savingsGoals.length, 0);
  assertEqual(upgraded.recurringRules.length, 0);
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
test('streaks H-1: spending on period endDate followed by sweep_to_savings & cap_carryover preserves withinBudgetStreak', async () => {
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
    await storeNext.restoreCompleteBackup(JSON.stringify(raw));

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

test('streaks H-2: restoreCompleteBackup seals missing past caps before subsequent settings change and never overwrites sealed caps', async () => {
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
  await restored.restoreCompleteBackup(JSON.stringify(unsealedBackup));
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

test('quickSpend M-2: preserves selected Cash/UPI wallet across multiple consecutive Quick Spend taps', async () => {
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
    await store.resetAllData();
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

function assertValidPdfStructure(pdf) {
  const { pdfAscii, bytes, pageCount, filename } = pdf;
  assert(pdfAscii.startsWith('%PDF-1.4\n'), `PDF must start with %PDF-1.4 header (${filename})`);
  assert(pdfAscii.endsWith('%%EOF\n'), 'PDF must end with %%EOF');
  assert(bytes instanceof Uint8Array && bytes.length > 200, 'PDF bytes must be non-empty Uint8Array');
  assert(pdfAscii.includes('/Type /Catalog'), 'PDF must include /Catalog');
  assert(pdfAscii.includes('/Type /Pages'), 'PDF must include /Pages');
  assert(pdfAscii.includes('/BaseFont /Helvetica'), 'PDF must reference /Helvetica');
  assert(pdfAscii.includes(`Page ${pageCount} of ${pageCount}`), 'PDF must contain final page number footer');

  // Verify xref table offsets match actual object byte positions
  const startxrefMatch = /startxref\n(\d+)\n%%EOF\n$/.exec(pdfAscii);
  assert(Boolean(startxrefMatch), 'PDF must contain valid startxref trailer');
  const xrefOffset = Number(startxrefMatch[1]);
  assertEqual(pdfAscii.slice(xrefOffset, xrefOffset + 4), 'xref', 'startxref offset must point directly to xref');

  const xrefSection = pdfAscii.slice(xrefOffset, pdfAscii.indexOf('trailer'));
  const entryLines = xrefSection.split(/\r?\n/).filter((line) => /^\d{10} \d{5} [nf] $/.test(line));
  assert(entryLines.length >= 5, 'xref must index all indirect objects');
  assert(entryLines[0].endsWith(' 65535 f '), 'xref entry 0 must be free head');
  for (let i = 1; i < entryLines.length; i++) {
    const objOffset = Number(entryLines[i].slice(0, 10));
    const expectedPrefix = `${i} 0 obj\n`;
    assertEqual(
      pdfAscii.slice(objOffset, objOffset + expectedPrefix.length),
      expectedPrefix,
      `xref object ${i} offset ${objOffset} must align with "${expectedPrefix.trim()}"`
    );
  }
}

test('buildMonthlyReportData + PDF covers active/closed cycles, custom start day, refunds, bills, goals, splits, and empty state', () => {
  let today = '2026-10-20';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-10-16',
    cycleStartDay: 15,
    expectedMonthlyAllowancePaise: 150000, // Rs. 1,500.00
    openingCashPaise: 100000, // Rs. 1,000.00
    openingUpiPaise: 200000, // Rs. 2,000.00
    openingSavingsPaise: 50000, // Rs. 500.00
    rolloverMode: 'sweep_to_savings',
  });

  // Period 1 (custom cycle 15th -> 14th): 2026-10-15 .. 2026-11-14
  const period1Key = getActivePeriod(store.getState()).periodKey;
  assertEqual(period1Key, '2026-10-15', 'Custom cycleStartDay=15 must anchor period1 start');

  // Allowance + Extra Income
  store.logTransaction({
    type: 'allowance',
    bucket: 'upi',
    amountPaise: 100000,
    effectiveDate: '2026-10-20',
    note: 'Pocket money',
  });
  store.logTransaction({
    type: 'income',
    source: 'freelance',
    bucket: 'cash',
    amountPaise: 25000,
    effectiveDate: '2026-10-20',
    note: 'Tutoring',
  });

  // Fixed Bills demonstrating Paid, Partial, Pending, Skipped
  const rulePaid = store.addFixedRule({
    title: 'Hostel WiFi Plan',
    defaultAmountPaise: 20000,
    dueDay: 16,
    category: 'utilities_recharge',
    preferredBucket: 'upi',
  });
  const rulePartial = store.addFixedRule({
    title: 'Mess Maintenance Charge',
    defaultAmountPaise: 30000,
    dueDay: 17,
    category: 'food_mess',
    preferredBucket: 'cash',
  });
  store.addFixedRule({
    title: 'Lab Fee Deposit',
    defaultAmountPaise: 10000,
    dueDay: 18,
    category: 'academics',
    preferredBucket: 'upi',
  });
  const ruleSkip = store.addFixedRule({
    title: 'Gym Locker Subscription',
    defaultAmountPaise: 15000,
    dueDay: 19,
    category: 'other',
    preferredBucket: 'upi',
  });

  const inst1 = store.getState().fixedExpenseInstances[period1Key];
  const findInst = (ruleId) => inst1.find((x) => x.ruleId === ruleId).instanceId;
  store.payFixedBill({
    instanceId: findInst(rulePaid.id),
    amountPaise: 20000,
    bucket: 'upi',
    effectiveDate: '2026-10-20',
    settleOnPayment: true,
  });
  store.payFixedBill({
    instanceId: findInst(rulePartial.id),
    amountPaise: 12000,
    bucket: 'cash',
    effectiveDate: '2026-10-20',
    settleOnPayment: false,
  });
  store.skipFixedBill(findInst(ruleSkip.id));

  // Variable expenses + linked refund + cross-wallet unlinked refund
  const lunchRes = store.logTransaction({
    type: 'expense',
    amountPaise: 30000, // Rs. 300.00
    bucket: 'upi',
    category: 'food_mess',
    effectiveDate: '2026-10-20', // Tuesday
    note: 'Team lunch (canteen)',
  });
  store.logTransaction({
    type: 'refund',
    relatedEntryId: lunchRes.entry.id,
    relatedEffectiveDate: '2026-10-20',
    confirmCrossBucket: false,
    category: 'food_mess',
    amountPaise: 5000, // Net food = Rs. 250.00 on UPI
    bucket: 'upi',
    effectiveDate: '2026-10-20',
  });
  store.logTransaction({
    type: 'expense',
    amountPaise: 12000, // Rs. 120.00
    bucket: 'cash',
    category: 'travel',
    effectiveDate: '2026-10-18', // Sunday
    note: 'Auto fare',
  });
  store.logTransaction({
    type: 'refund',
    relatedEntryId: null,
    relatedEffectiveDate: null,
    confirmCrossBucket: false,
    amountPaise: 2000, // Rs. 20.00 refunded to UPI against travel -> M-1 safe net = Rs. 100
    bucket: 'upi',
    category: 'travel',
    effectiveDate: '2026-10-20',
    note: 'Overcharge refund',
  });

  // Savings goal & friend split (Current Status snapshots)
  const goal = store.addSavingsGoal({
    name: 'Laptop & Exam Fund (2027) \\ Ready',
    targetPaise: 100000,
    targetDate: '2027-03-01',
  });
  store.contributeToGoal({ goalId: goal.id, amountPaise: 30000, source: 'savings' });
  store.logTransaction({
    type: 'expense',
    amountPaise: 40000, // Rs. 400 UPI food_mess
    bucket: 'upi',
    category: 'food_mess',
    effectiveDate: '2026-10-20',
    note: 'Dinner split',
    split: { friendName: 'Aarav & Riya (Hostel) \\ Room-12', owedPaise: 20000 },
  });

  // Check Period 1 report while Active
  // Eligible expenses on Period 1:
  // Fixed bills paid: WiFi(200 UPI) + Mess(120 Cash) = 320
  // Variable net: Lunch(250 UPI) + DinnerSplit(400 UPI) + Auto(120 Cash) - UnlinkedRefund(20 UPI) = 750
  // Total = 1,070.00 (107000 paise) -> Cash = 240.00 (24000), UPI = 830.00 (83000)
  const activeReport = buildMonthlyReportData(store.getState(), period1Key, { today: '2026-10-20' });
  assertEqual(activeReport.status, 'active', 'Period 1 report should initially reflect Active status');
  assertEqual(activeReport.monthYearLabel, 'October - November 2026', 'Custom cycle across Oct-Nov must format month/year range');
  assertEqual(activeReport.startDate, '2026-10-15');
  assertEqual(activeReport.endDate, '2026-11-14');
  assertEqual(activeReport.totalExpensesPaise, 107000, 'Reconciled expenses must combine fixed bills, variable spend, and refunds consistently');
  assertEqual(activeReport.cashSpentPaise + activeReport.upiSpentPaise, activeReport.totalExpensesPaise, 'Cash + UPI must equal total expenses');
  assertEqual(activeReport.cashPercent + activeReport.upiPercent, 100, 'Cash% + UPI% must total 100');
  const categorySum = activeReport.categories.reduce((acc, c) => acc + c.amountPaise, 0);
  assertEqual(categorySum, activeReport.totalExpensesPaise, 'Category totals must equal total expenses');
  assertEqual(activeReport.highestSpendingDay.date, '2026-10-20', '2026-10-20 should be highest spending day');
  assertEqual(activeReport.highestWeekday.weekdayName, 'Tuesday', '2026-10-20 is Tuesday -> highest spending weekday');
  assertEqual(activeReport.totalIncomePaise, 125000, 'Allowance + Extra income = Rs. 1,250.00');
  assertEqual(activeReport.remainingBudgetPaise, 43000, 'Allowance baseline 1500 - 1070 spent = 430 remaining');
  assertEqual(activeReport.fixedBills.find((b) => b.status === 'paid').title, 'Hostel WiFi Plan');
  assertEqual(activeReport.fixedBills.find((b) => b.status === 'partial').title, 'Mess Maintenance Charge');
  assertEqual(activeReport.fixedBills.find((b) => b.status === 'pending').title, 'Lab Fee Deposit');
  assertEqual(activeReport.fixedBills.find((b) => b.status === 'skipped').title, 'Gym Locker Subscription');
  assertEqual(activeReport.savingsSnapshot.goals[0].savedPaise, 30000);
  assertEqual(activeReport.pendingSettlements.totalOutstandingPaise, 20000);

  const activePdf = generateMonthlyReportPdf(activeReport);
  assertValidPdfStructure(activePdf);
  assertEqual(activePdf.filename, 'budget-manager-report-2026-10-15.pdf');
  assert(activePdf.pdfAscii.includes('October - November 2026'), 'PDF must contain period month/year title');
  assert(activePdf.pdfAscii.includes('Status: Active'), 'PDF must display Active status');
  assert(
    activePdf.pdfAscii.includes('Current Status \\(As of Report Generation\\)'),
    'PDF must label current snapshots with properly escaped literal parens'
  );
  assert(activePdf.pdfAscii.includes(formatPaisePDF(107000)), 'PDF must contain formatted Rs. total expenses');
  assert(!activePdf.pdfAscii.includes('NaN'), 'PDF must never contain NaN');

  // Advance into Period 2 (closes Period 1 and carries over Lab Fee Deposit pending bill)
  today = '2026-11-16';
  store.syncPeriodsToDate('2026-11-16');

  const closedReport = buildMonthlyReportData(store.getState(), period1Key, { today: '2026-11-16' });
  assertEqual(closedReport.status, 'closed', 'Period 1 report must reflect Closed status after rollover');
  assert(
    closedReport.fixedBills.some((b) => b.status === 'carried_over'),
    'Closed period unpaid fixed bill must carry status carried_over'
  );
  const closedPdf = generateMonthlyReportPdf(closedReport);
  assertValidPdfStructure(closedPdf);
  assert(closedPdf.pdfAscii.includes('Status: Closed'), 'Closed report PDF must show Closed status');
  assert(closedPdf.pdfAscii.includes('Carried Over'), 'Closed period PDF must label carried over fixed bills');

  const period2Key = getActivePeriod(store.getState()).periodKey;
  assertEqual(period2Key, '2026-11-15', 'Period 2 must begin on 2026-11-15');
  const emptyActiveReport = buildMonthlyReportData(store.getState(), period2Key, { today: '2026-11-16' });
  assertEqual(emptyActiveReport.totalExpensesPaise, 0, 'Empty period must have 0 paise expenses');
  assert(
    emptyActiveReport.fixedBills.some((b) => b.originPeriodKey === period1Key && b.status === 'pending'),
    'Carried-over bill must appear pending in new period 2 with Period 1 origin'
  );
  const emptyPdf = generateMonthlyReportPdf(emptyActiveReport);
  assertValidPdfStructure(emptyPdf);
  assert(emptyPdf.pdfAscii.includes('No expenses in this period'), 'Empty period PDF must render empty spending state gracefully');
});

test('PDF generator handles multi-page pagination, page numbers, special characters, and long names cleanly', () => {
  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-25' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    expectedMonthlyAllowancePaise: 500000,
    openingCashPaise: 300000,
    openingUpiPaise: 500000,
  });

  // Create 24 distinct daily spends + 8 fixed bills + 6 goals + 6 splits -> forces multi-page PDF (> 35 rows)
  for (let day = 1; day <= 24; day++) {
    const dStr = `2026-12-${String(day).padStart(2, '0')}`;
    store.logTransaction({
      type: 'expense',
      amountPaise: 1500 + day * 100,
      bucket: day % 2 === 0 ? 'upi' : 'cash',
      category: 'food_mess',
      effectiveDate: dStr,
      note: `Meal #${day} (Campus) \\ Rs. check`,
    });
  }
  for (let b = 1; b <= 8; b++) {
    store.addFixedRule({
      title: `University Dormitory Utility Maintenance Bill #${b} (Sec-A)`,
      defaultAmountPaise: 5000,
      dueDay: b,
      category: 'utilities_recharge',
      preferredBucket: 'upi',
    });
  }
  for (let g = 1; g <= 6; g++) {
    store.addSavingsGoal({
      name: `Emergency Summer Internship Laptop #${g} (2027)`,
      targetPaise: 50000,
    });
  }
  for (let f = 1; f <= 6; f++) {
    store.logTransaction({
      type: 'expense',
      amountPaise: 10000,
      bucket: 'upi',
      category: 'shopping',
      effectiveDate: '2026-12-24',
      note: `Group Order (Amazon) \\ Dec #${f}`,
      split: {
        friendName: `LongFriendName_${f} (Room \\ Hostel-B)`,
        owedPaise: 5000,
      },
    });
  }

  const report = buildMonthlyReportData(store.getState(), '2026-12-01', { today: '2026-12-25' });
  const pdf = generateMonthlyReportPdf(report);
  assertValidPdfStructure(pdf);
  assert(pdf.pageCount >= 2, `Expected multi-page PDF for dense period, got pageCount=${pdf.pageCount}`);
  assert(pdf.pdfAscii.includes(`Page 1 of ${pdf.pageCount}`), 'Page 1 footer must match total pageCount');
  assert(pdf.pdfAscii.includes(`Page ${pdf.pageCount} of ${pdf.pageCount}`), 'Last page footer must match total pageCount');
  assert(pdf.pdfAscii.includes('...'), 'Overly long names must truncate with ellipsis cleanly');
  assert(!pdf.pdfAscii.includes('₹'), 'PDF WinAnsi output must replace raw ₹ symbol with Rs.');
});

test('Dashboard Download PDF button exports PDF matching the selected Monthly Summary period', async () => {
  const host = document.createElement('div');
  host.innerHTML = `
    <header id="app-header"></header>
    <main id="app-main"></main>
    <nav id="app-nav"></nav>
    <div id="modal-root"></div>
    <div id="toast-region"></div>
  `;
  const savedBody = Array.from(document.body.childNodes);
  document.body.textContent = '';
  document.body.appendChild(host);

  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  const origAnchorClick = HTMLAnchorElement.prototype.click;

  const capturedDownloads = [];
  URL.createObjectURL = (blob) => {
    capturedDownloads.push({ blob, url: `blob:test-${capturedDownloads.length}` });
    return `blob:test-${capturedDownloads.length - 1}`;
  };
  URL.revokeObjectURL = () => {};
  HTMLAnchorElement.prototype.click = function () {
    const latest = capturedDownloads[capturedDownloads.length - 1];
    if (latest) latest.filename = this.download;
  };

  try {
    let today = '2026-10-20';
    const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
    store.init();
    store.completeOnboarding({
      onboardingDate: '2026-10-05',
      cycleStartDay: 1,
      openingCashPaise: 50000,
      openingUpiPaise: 100000,
    });
    store.logTransaction({
      type: 'expense',
      amountPaise: 12300,
      bucket: 'upi',
      category: 'food_mess',
      effectiveDate: '2026-10-15',
      note: 'October pizza',
    });

    // Roll over to November so dropdown shows both October (closed) and November (active)
    today = '2026-11-05';
    store.syncPeriodsToDate('2026-11-05');

    mountApp({ store });

    const periodSelect = document.querySelector('.summary-period-select');
    const pdfBtn = document.querySelector('.summary-pdf-btn');
    assert(Boolean(periodSelect), 'Monthly Summary must show period selector when multiple periods exist');
    assert(Boolean(pdfBtn), 'Monthly Summary must render Download PDF button beside period selector');

    // Switch Monthly Summary dropdown to October (2026-10-01)
    periodSelect.value = '2026-10-01';
    periodSelect.dispatchEvent(new Event('change', { bubbles: true }));

    // Re-query rendered button after state/view re-render and click Download PDF
    const updatedPdfBtn = document.querySelector('.summary-pdf-btn');
    updatedPdfBtn.click();

    assertEqual(capturedDownloads.length, 1, 'Clicking Download PDF must trigger one file download');
    const dl = capturedDownloads[0];
    assertEqual(dl.filename, 'budget-manager-report-2026-10-01.pdf', 'Filename must reflect selected October period');
    assertEqual(dl.blob.type, 'application/pdf', 'Downloaded Blob MIME type must be application/pdf');

    const text = await dl.blob.text();
    assert(text.startsWith('%PDF-1.4\n'), 'Downloaded Blob must contain valid PDF-1.4 header');
    assert(text.includes('October 2026'), 'Downloaded PDF must be scoped to selected October period');
    assert(text.includes('Rs. 123.00'), 'Downloaded PDF must include October expense amount');
  } finally {
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    HTMLAnchorElement.prototype.click = origAnchorClick;
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }
});

test('history selector: multi-field search, combined filters, sorting, invalid/inverted ranges, refunds, transfers, custom cycles, and accounting invariance', () => {
  let today = '2026-10-20';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-10-16',
    cycleStartDay: 15,
    expectedMonthlyAllowancePaise: 500000,
    openingCashPaise: 100000,
    openingUpiPaise: 300000,
    openingSavingsPaise: 50000,
  });

  const period1Key = getActivePeriod(store.getState()).periodKey; // 2026-10-15 .. 2026-11-14

  // Fixed bill + payment (amount: ₹90.00 = 9000 paise)
  const wifiRule = store.addFixedRule({
    title: 'Campus Fiber WiFi',
    defaultAmountPaise: 9000,
    dueDay: 18,
    category: 'utilities_recharge',
    preferredBucket: 'upi',
  });
  const wifiInst = store.getState().fixedExpenseInstances[period1Key].find((i) => i.ruleId === wifiRule.id);
  store.payFixedBill({
    instanceId: wifiInst.instanceId,
    amountPaise: 9000,
    bucket: 'upi',
    effectiveDate: '2026-10-17',
    settleOnPayment: true,
  });

  // Income entries
  store.logTransaction({
    type: 'allowance',
    bucket: 'upi',
    amountPaise: 100000,
    effectiveDate: '2026-10-16',
    note: 'October stipend',
  });
  store.logTransaction({
    type: 'income',
    source: 'freelance',
    bucket: 'cash',
    amountPaise: 45000,
    effectiveDate: '2026-10-18',
    note: 'Web design gig',
  });

  // Expenses + split + linked/unlinked refunds + transfers across Cash/UPI/Savings
  const hangoutsTx = store.logTransaction({
    type: 'expense',
    category: 'entertainment',
    bucket: 'cash',
    amountPaise: 100000, // Rs. 1,000.00 (checks integer vs lexicographical sort vs Rs. 90.00)
    effectiveDate: '2026-10-19',
    note: 'Movie night',
    split: { friendName: 'Kiran Verma', owedPaise: 40000 },
  });
  store.settleSplit({
    splitId: hangoutsTx.split.id,
    amountPaise: 40000,
    bucket: 'upi',
    effectiveDate: '2026-10-20',
  });
  store.logTransaction({
    type: 'refund',
    relatedEntryId: null,
    relatedEffectiveDate: null,
    confirmCrossBucket: false,
    category: 'academics',
    bucket: 'cash',
    amountPaise: 15000,
    effectiveDate: '2026-10-20',
    note: 'Library deposit back',
  });
  store.logTransaction({
    type: 'transfer',
    transferKind: 'internal',
    fromBucket: 'upi',
    toBucket: 'cash',
    amountPaise: 20000,
    effectiveDate: '2026-10-18',
    note: 'ATM cash draw',
  });
  store.logTransaction({
    type: 'transfer',
    transferKind: 'save',
    fromBucket: 'upi',
    toBucket: 'savings',
    amountPaise: 50000,
    effectiveDate: '2026-10-19',
    note: 'Rainy day reserve',
  });

  // Roll forward into Period 2 (2026-11-15 .. 2026-12-14)
  today = '2026-11-18';
  store.syncPeriodsToDate('2026-11-18');
  store.logTransaction({
    type: 'expense',
    category: 'academics',
    bucket: 'upi',
    amountPaise: 25000,
    effectiveDate: '2026-11-16',
    note: 'Lab spiral binding',
  });

  // Snapshot accounting metrics BEFORE heavy filtering
  const balancesBefore = store.getBalances();
  const summary1Before = computeMonthlySummary(store.getState(), period1Key);

  const state = store.getState();

  // 1. Case-insensitive multi-field search checks
  assertEqual(
    selectHistoryResults(state, { query: 'CAMPUS FIBER' }).totalMatchingCount,
    1,
    'Search must match fixed bill title case-insensitively'
  );
  assertEqual(
    selectHistoryResults(state, { query: 'hangouts' }).totalMatchingCount,
    2,
    'Search must match human-readable category label ("Hangouts") across expense and linked repayment'
  );
  assertEqual(
    selectHistoryResults(state, { typeFilter: 'expense', query: 'hangouts' }).totalMatchingCount,
    1,
    'Expense + category search must isolate the Hangouts expense'
  );
  assertEqual(
    selectHistoryResults(state, { query: 'printouts & books' }).totalMatchingCount,
    2,
    'Search must match category label across both expense and unlinked refund'
  );
  assertEqual(
    selectHistoryResults(state, { query: 'kiran verma' }).totalMatchingCount,
    2,
    'Search must match split friend name on both original expense and linked settlement refund'
  );
  assertEqual(
    selectHistoryResults(state, { query: 'freelance / gig' }).totalMatchingCount,
    1,
    'Search must match human-readable income source label'
  );
  assertEqual(
    selectHistoryResults(state, { query: 'monthly allowance' }).totalMatchingCount,
    1,
    'Search must match generated transaction title ("Monthly Allowance")'
  );

  // 2. Transfers across Cash, UPI, and Savings wallets
  const savingsTransfers = selectHistoryResults(state, {
    typeFilter: 'transfer',
    bucketFilter: 'savings',
  });
  assertEqual(savingsTransfers.totalMatchingCount, 1, 'Savings wallet transfer filter must match save transfer');
  assertEqual(savingsTransfers.groups[0].items[0].entry.amountPaise, 50000);

  const cashTransfers = selectHistoryResults(state, {
    typeFilter: 'transfer',
    bucketFilter: 'cash',
  });
  assertEqual(cashTransfers.totalMatchingCount, 1, 'Cash wallet filter must match internal transfer into Cash');

  // 3. Refunds (linked + unlinked) and combined AND filters + custom period range
  const refundsOnly = selectHistoryResults(state, { typeFilter: 'refund' });
  assertEqual(refundsOnly.totalMatchingCount, 2, 'Repayments/refunds filter must include linked settlement and unlinked refund');

  const combined = selectHistoryResults(state, {
    typeFilter: 'expense',
    bucketFilter: 'upi',
    categoryFilter: 'utilities_recharge',
    fromDate: '2026-10-15',
    toDate: '2026-11-14',
    minAmountText: '80',
    maxAmountText: '100',
  });
  assertEqual(combined.totalMatchingCount, 1, 'Combined AND filters must isolate exact matching fixed bill payment');
  assertEqual(combined.groups[0].items[0].entry.amountPaise, 9000);

  // 4. All four sorting modes + deterministic tie-breakers + backward-compatible selectHistoryGroups
  const highestRes = selectHistoryResults(state, {
    typeFilter: 'expense',
    sortBy: 'highest_amount',
  });
  assertEqual(highestRes.layout, 'flat', 'Amount sorting must return flat layout');
  assertEqual(
    highestRes.groups[0].items.map((x) => x.entry.amountPaise).join(','),
    '100000,25000,9000',
    'highest_amount must sort numerically in paise descending (100000 > 25000 > 9000)'
  );

  const lowestRes = selectHistoryResults(state, {
    typeFilter: 'expense',
    sortBy: 'lowest_amount',
  });
  assertEqual(
    lowestRes.groups[0].items.map((x) => x.entry.amountPaise).join(','),
    '9000,25000,100000',
    'lowest_amount must sort numerically in paise ascending'
  );

  const oldestRes = selectHistoryResults(state, {
    typeFilter: 'expense',
    sortBy: 'oldest',
  });
  assertEqual(oldestRes.layout, 'grouped', 'Oldest sorting must keep chronological date-grouped layout');
  assertEqual(oldestRes.groups[0].date, '2026-10-17', 'Oldest expense must appear first');
  assertEqual(
    selectHistoryGroups(state, { typeFilter: 'expense', sortBy: 'newest' })[0].date,
    '2026-11-16',
    'Backward-compatible selectHistoryGroups must return newest date group first'
  );

  // 5. Invalid, incomplete, and inverted ranges handled safely without throwing
  const incompleteAmt = selectHistoryResults(state, { minAmountText: '120.' });
  assert(Boolean(incompleteAmt.validationMessage), 'Incomplete amount string must report non-blocking warning');
  assert(incompleteAmt.totalMatchingCount > 0, 'Incomplete amount input must not crash or blank results');

  const invertedAmt = selectHistoryResults(state, { minAmountText: '500', maxAmountText: '100' });
  assertEqual(invertedAmt.totalMatchingCount, 0, 'Inverted min > max paise range must match 0 items');
  assert(invertedAmt.validationMessage.includes('Minimum amount'), 'Inverted amount range must report clear message');

  const invertedDates = selectHistoryResults(state, { fromDate: '2026-11-20', toDate: '2026-11-01' });
  assertEqual(invertedDates.totalMatchingCount, 0, 'Inverted date range must match 0 items');
  assert(invertedDates.validationMessage.includes('From date'), 'Inverted date range must report clear message');

  // 6. Verify balances & monthly summary remain untouched after all filter/sort queries
  assertEqual(JSON.stringify(store.getBalances()), JSON.stringify(balancesBefore), 'Filtering must never alter wallet balances');
  assertEqual(
    JSON.stringify(computeMonthlySummary(store.getState(), period1Key)),
    JSON.stringify(summary1Before),
    'Filtering must never alter monthly summary metrics'
  );
});

test('history UI: pagination (>50), focus retention while typing, filter persistence, edit/delete, locks, Clear All, and reset', async () => {
  const host = document.createElement('div');
  host.innerHTML = `
    <header id="app-header"><nav id="top-nav"></nav></header>
    <main id="app-main"></main>
    <nav id="bottom-nav"></nav>
    <div id="modal-root"></div>
    <div id="toast-region"></div>
  `;
  const savedBody = Array.from(document.body.childNodes);
  document.body.textContent = '';
  document.body.appendChild(host);

  try {
    const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-25' });
    store.init();
    store.completeOnboarding({
      onboardingDate: '2026-11-01',
      cycleStartDay: 1,
      openingCashPaise: 500000,
      openingUpiPaise: 500000,
    });

    // Log 56 expenses (57 total entries including opening Cash + opening UPI = 58 -> >50 pagination test)
    for (let i = 1; i <= 56; i++) {
      store.logTransaction({
        type: 'expense',
        category: i === 1 ? 'academics' : 'food_mess',
        bucket: i % 2 === 0 ? 'upi' : 'cash',
        amountPaise: 1000 + i * 100,
        effectiveDate: `2026-11-${String((i % 24) + 1).padStart(2, '0')}`,
        note: i === 1 ? 'Unique Thesis Printout' : `Meal entry #${i}`,
      });
    }

    const app = mountApp({ store });
    app.navigate('history');

    // Initial batch capped at HISTORY_PAGE_SIZE (50) with Show More button
    assertEqual(document.querySelectorAll('.tx-row--history').length, HISTORY_PAGE_SIZE, 'Initial render must paginate to 50 rows');
    const showMoreBtn = document.querySelector('.history-show-more-btn');
    assert(Boolean(showMoreBtn), 'Show More button must render when matching entries > 50');
    assert(document.querySelector('.history-results-count').textContent.includes('Showing 50 of 58'));
    showMoreBtn.click();
    assertEqual(document.querySelectorAll('.tx-row--history').length, 58, 'Show More must reveal remaining items');

    // Expand advanced filters & check category + period preset + sort UI
    document.querySelector('.history-toggle-btn').click();
    const sortUi = document.querySelector('.history-sort-select');
    sortUi.value = 'highest_amount';
    sortUi.dispatchEvent(new Event('change', { bubbles: true }));
    assert(document.querySelector('.history-group__date').textContent.includes('Highest Amount'), 'Amount sort must show flat sorted header');

    const periodUi = document.getElementById('history-filter-period');
    periodUi.value = '2026-11-01';
    periodUi.dispatchEvent(new Event('change', { bubbles: true }));
    assertEqual(document.getElementById('history-filter-from').value, '2026-11-01');
    assertEqual(document.getElementById('history-filter-to').value, '2026-11-30');

    sortUi.value = 'newest';
    sortUi.dispatchEvent(new Event('change', { bubbles: true }));

    const catSelect = document.getElementById('history-filter-category');
    catSelect.value = 'food_mess';
    catSelect.dispatchEvent(new Event('change', { bubbles: true }));
    assert(document.querySelector('.history-results-count').textContent.includes('55 matching transactions'));

    // Navigate away to Dashboard and back to History -> filter must persist
    app.navigate('dashboard');
    app.navigate('history');
    assertEqual(document.getElementById('history-filter-category').value, 'food_mess', 'Category filter must persist across navigation');

    // Live search typing preserves search input focus
    const searchEl = document.querySelector('.history-search-row input[type="search"]');
    searchEl.focus();
    searchEl.value = 'Unique Thesis';
    searchEl.dispatchEvent(new Event('input', { bubbles: true }));
    assertEqual(document.activeElement, searchEl, 'Search input must retain focus during live filtering');
    // Since category is still food_mess while Unique Thesis is academics -> empty state + Clear All CTA
    assert(document.body.textContent.includes('No matching transactions'));
    assertEqual(document.querySelector('.history-results-count').textContent.startsWith('0 matching'), true);

    // Clear All Filters restores all results cleanly
    document.querySelector('.history-clear-btn').click();
    assert(document.querySelector('.history-results-count').textContent.includes('Showing 50 of 58'));

    // Edit & Delete preserve active filter + opening_balance stays locked
    const searchForUnique = document.querySelector('.history-search-row input[type="search"]');
    searchForUnique.value = 'Unique Thesis';
    searchForUnique.dispatchEvent(new Event('input', { bubbles: true }));
    assertEqual(document.querySelectorAll('.tx-row--history').length, 1);

    // Trigger Edit modal from filtered row, update note, and confirm filter remains intact
    document.querySelector('.tx-row--history button[title="Edit transaction"]').click();
    document.getElementById('entry-note').value = 'Unique Thesis Updated';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assert(document.body.textContent.includes('Unique Thesis Updated'), 'Edit inside filtered History must apply and remain visible');

    // Delete via 2-step confirmation while filtered
    document.querySelector('.tx-row--history button[title="Delete transaction"]').click();
    document.querySelector('.tx-row--history .btn--danger').click();
    assert(document.body.textContent.includes('No matching transactions'), 'Deleted entry must disappear from active filtered view');

    // Clear filters -> filter to Opening Balances & verify lock tag renders instead of Delete
    document.querySelector('.history-clear-btn').click();
    document.querySelector('.history-search-row input[type="search"]').value = 'Opening';
    document.querySelector('.history-search-row input[type="search"]').dispatchEvent(new Event('input', { bubbles: true }));
    assertEqual(document.querySelectorAll('.tx-row--history .lock-tag').length, 2, 'Opening balances must remain locked');

    // Reset all data clears persisted historyFilters cleanly
    await store.resetAllData();
    store.completeOnboarding({ onboardingDate: '2026-11-25', cycleStartDay: 1, openingUpiPaise: 10000 });
    app.navigate('history');
    assertEqual(
      document.querySelector('.history-search-row input[type="search"]').value,
      '',
      'resetAllData must clear persisted History search query'
    );
    assertEqual(document.querySelectorAll('.tx-row--history').length, 1);
  } finally {
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }
});

test('history review: advanced filter badge ignores sorting and JSON backup restore resets all temporary History filters safely', async () => {
  // 1. Unit verification for countAdvancedHistoryFilters (excludes sortBy outside drawer)
  assertEqual(
    countAdvancedHistoryFilters({ sortBy: 'highest_amount' }),
    0,
    'Sorting outside drawer must not increase advanced Filters badge count'
  );
  assertEqual(
    countAdvancedHistoryFilters({
      typeFilter: 'expense',
      query: 'chai',
      sortBy: 'lowest_amount',
    }),
    0,
    'Top pills, search query, and sorting must not increment drawer badge'
  );
  assertEqual(
    countAdvancedHistoryFilters({
      bucketFilter: 'upi',
      categoryFilter: 'food_mess',
      sortBy: 'highest_amount',
    }),
    2,
    'Only active drawer controls (bucket, category, date range, amount range) increment badge'
  );
  assertEqual(
    countAdvancedHistoryFilters({
      bucketFilter: 'cash',
      categoryFilter: 'travel',
      fromDate: '2026-11-01',
      minAmountText: '50',
      sortBy: 'oldest',
    }),
    4,
    'All 4 drawer filter groups count up to 4'
  );

  // 2. Full UI + Backup Restoration test
  const host = document.createElement('div');
  host.innerHTML = `
    <header id="app-header"><nav id="top-nav"></nav></header>
    <main id="app-main"></main>
    <nav id="bottom-nav"></nav>
    <div id="modal-root"></div>
    <div id="toast-region"></div>
  `;
  const savedBody = Array.from(document.body.childNodes);
  document.body.textContent = '';
  document.body.appendChild(host);

  try {
    // Source store whose complete JSON backup we will restore
    const backupSrc = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-25' });
    backupSrc.init();
    backupSrc.completeOnboarding({
      onboardingDate: '2026-11-01',
      cycleStartDay: 1,
      openingCashPaise: 50000,
      openingUpiPaise: 120000,
    });
    backupSrc.logTransaction({
      type: 'expense',
      category: 'academics',
      bucket: 'upi',
      amountPaise: 18500,
      effectiveDate: '2026-11-24',
      note: 'Restored Lab Manual',
    });
    for (let k = 1; k <= 50; k++) {
      backupSrc.logTransaction({
        type: 'expense',
        category: 'travel',
        bucket: 'upi',
        amountPaise: 1500,
        effectiveDate: '2026-11-18',
        note: `Restored metro #${k}`,
      });
    }
    const backupJson = backupSrc.exportBackup();
    const expectedBalances = backupSrc.getBalances();
    const expectedSummary = computeMonthlySummary(backupSrc.getState(), '2026-11-01');

    // Live workspace store with >50 entries and active search/filters/sorting/pagination
    const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-25' });
    store.init();
    store.completeOnboarding({
      onboardingDate: '2026-11-01',
      cycleStartDay: 1,
      openingCashPaise: 300000,
      openingUpiPaise: 400000,
    });
    for (let i = 1; i <= 52; i++) {
      store.logTransaction({
        type: 'expense',
        category: i === 1 ? 'food_mess' : 'travel',
        bucket: 'cash',
        amountPaise: 5000 + i * 100,
        effectiveDate: '2026-11-20',
        note: i === 1 ? 'Temporary Workspace Meal' : `Bus trip #${i}`,
      });
    }

    const app = mountApp({ store });
    app.navigate('history');

    // Verify Show More increases pagination before filters
    document.querySelector('.history-show-more-btn').click();
    assertEqual(document.querySelectorAll('.tx-row--history').length, 54);

    // Apply sort first -> badge must remain plain 'Filters'
    const sortEl = document.querySelector('.history-sort-select');
    sortEl.value = 'highest_amount';
    sortEl.dispatchEvent(new Event('change', { bubbles: true }));
    assertEqual(document.querySelector('.history-toggle-btn').textContent, 'Filters');

    // Expand drawer and apply search, type, wallet, category, date range, min/max amounts
    document.querySelector('.history-toggle-btn').click();
    Array.from(document.querySelectorAll('.filter-pill')).find((b) => b.dataset.val === 'expense').click();
    const searchEl = document.querySelector('.history-search-row input[type="search"]');
    searchEl.value = 'Temporary Workspace';
    searchEl.dispatchEvent(new Event('input', { bubbles: true }));

    document.getElementById('history-filter-bucket').value = 'cash';
    document.getElementById('history-filter-bucket').dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('history-filter-category').value = 'food_mess';
    document.getElementById('history-filter-category').dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('history-filter-from').value = '2026-11-01';
    document.getElementById('history-filter-from').dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('history-filter-to').value = '2026-11-25';
    document.getElementById('history-filter-to').dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('history-filter-min-amount').value = '40';
    document.getElementById('history-filter-min-amount').dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('history-filter-max-amount').value = '80';
    document.getElementById('history-filter-max-amount').dispatchEvent(new Event('input', { bubbles: true }));

    assertEqual(document.querySelector('.history-toggle-btn').textContent, 'Filters (4)');
    assertEqual(document.querySelectorAll('.tx-row--history').length, 1);

    // Arm pending delete confirmation
    document.querySelector('.tx-row--history button[title="Delete transaction"]').click();
    assert(Boolean(document.querySelector('.tx-row--history .btn--danger')), 'Confirm Delete must be armed');

    // Unrelated update (Settings change) MUST NOT clear History filters
    store.updateSettings({ showPaiseInSummary: true });
    assertEqual(document.querySelector('.history-search-row input[type="search"]').value, 'Temporary Workspace');
    assertEqual(document.getElementById('history-filter-category').value, 'food_mess');

    // Invalid backup restoration fails cleanly WITHOUT wiping filters
    await assertRejects(() => store.restoreCompleteBackup('{"broken":true}'));
    assertEqual(document.querySelector('.history-search-row input[type="search"]').value, 'Temporary Workspace');

    // Successful complete JSON backup restoration resets ALL temporary History filters & pending delete
    app.navigate('settings');
    await store.restoreCompleteBackup(backupJson);
    app.navigate('history');

    assertEqual(document.querySelector('.history-search-row input[type="search"]').value, '', 'Search query must reset');
    assertEqual(document.querySelector('.history-sort-select').value, 'newest', 'Sort must reset to newest');
    assertEqual(document.querySelector('.filter-pill--active').dataset.val, 'all', 'Type pill must reset to All');
    assertEqual(document.getElementById('history-filter-bucket').value, 'all', 'Wallet filter must reset');
    assertEqual(document.getElementById('history-filter-category').value, 'all', 'Category filter must reset');
    assertEqual(document.getElementById('history-filter-from').value, '', 'From date must reset');
    assertEqual(document.getElementById('history-filter-to').value, '', 'To date must reset');
    assertEqual(document.getElementById('history-filter-min-amount').value, '', 'Min amount must reset');
    assertEqual(document.getElementById('history-filter-max-amount').value, '', 'Max amount must reset');
    assertEqual(document.querySelector('.history-toggle-btn').textContent, 'Filters', 'Badge must reset');
    assertEqual(document.querySelector('.history-advanced-filters').hidden, true, 'Drawer must collapse');
    assertEqual(document.querySelector('.history-clear-btn').hidden, true, 'Clear button must hide');
    assertEqual(document.querySelector('.tx-row--history .btn--danger'), null, 'Pending delete confirmation must clear');

    // Confirm restored entries appear cleanly, pagination reset to 50, & balances + monthly summary match restored backup
    assert(document.body.textContent.includes('Restored Lab Manual'), 'Restored transaction must be visible immediately');
    assertEqual(document.querySelectorAll('.tx-row--history').length, HISTORY_PAGE_SIZE, 'Pagination limit must reset to 50 after restore');
    assert(document.querySelector('.history-results-count').textContent.includes('Showing 50 of 53'));
    assertEqual(JSON.stringify(store.getBalances()), JSON.stringify(expectedBalances), 'Balances must match restored backup');
    assertEqual(
      JSON.stringify(computeMonthlySummary(store.getState(), '2026-11-01')),
      JSON.stringify(expectedSummary),
      'Monthly summary must match restored backup'
    );

    // Confirm cross-tab reload (meta.reason === 'reload') also resets temporary History filters cleanly
    const afterRestoreSearch = document.querySelector('.history-search-row input[type="search"]');
    afterRestoreSearch.value = 'Restored Lab';
    afterRestoreSearch.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.history-toggle-btn').click();
    document.getElementById('history-filter-category').value = 'academics';
    document.getElementById('history-filter-category').dispatchEvent(new Event('change', { bubbles: true }));
    assertEqual(document.querySelectorAll('.tx-row--history').length, 1);

    store.reloadFromStorage();
    assertEqual(document.querySelector('.history-search-row input[type="search"]').value, '', 'Cross-tab reload must reset search query');
    assertEqual(document.getElementById('history-filter-category').value, 'all', 'Cross-tab reload must reset category filter');
    assertEqual(document.querySelectorAll('.tx-row--history').length, HISTORY_PAGE_SIZE, 'Cross-tab reload must restore default History view');
  } finally {
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }
});

test('recurring Phase 1: weekly, monthly (Jan 31 -> Feb 28 -> Mar 31), leap-year yearly, and future start dates', () => {
  // 1. Weekly progression across leap Feb and year boundary
  assertEqual(
    calculateNextRecurringDueDate({ frequency: 'weekly', currentDueDate: '2024-02-25' }),
    '2024-03-03',
    'Weekly leap-year step must land on 2024-03-03'
  );
  assertEqual(
    calculateNextRecurringDueDate({ frequency: 'weekly', currentDueDate: '2026-12-28' }),
    '2027-01-04',
    'Weekly year-boundary step must land on 2027-01-04'
  );
  assertEqual(
    advanceRecurringDueDate({ frequency: 'weekly', currentDueDate: '2026-11-01' }, 3),
    '2026-11-22'
  );

  // 2. Monthly progression preserving anchorDay = 31 (Jan 31 -> Feb 28 -> Mar 31 -> Apr 30)
  const m1 = calculateNextRecurringDueDate({ frequency: 'monthly', currentDueDate: '2026-01-31', anchorDay: 31 });
  assertEqual(m1, '2026-02-28', 'Jan 31 non-leap Feb must clamp to Feb 28');
  const m2 = calculateNextRecurringDueDate({ frequency: 'monthly', currentDueDate: m1, anchorDay: 31 });
  assertEqual(m2, '2026-03-31', 'Feb 28 with anchorDay 31 must restore to Mar 31');
  const m3 = calculateNextRecurringDueDate({ frequency: 'monthly', currentDueDate: m2, anchorDay: 31 });
  assertEqual(m3, '2026-04-30', 'Mar 31 -> Apr 30 with anchorDay 31');
  assertEqual(
    calculateNextRecurringDueDate({ frequency: 'monthly', currentDueDate: '2024-01-31', anchorDay: 31 }),
    '2024-02-29',
    'Jan 31 leap year must land on Feb 29'
  );

  // 3. Leap-year & non-leap-year yearly progression (Feb 29 -> Feb 28 -> ... -> Feb 29)
  const y1 = calculateNextRecurringDueDate({ frequency: 'yearly', currentDueDate: '2024-02-29', anchorDay: 29 });
  assertEqual(y1, '2025-02-28', 'Leap day yearly rule moves to Feb 28 in non-leap 2025');
  const y2 = calculateNextRecurringDueDate({ frequency: 'yearly', currentDueDate: y1, anchorDay: 29 });
  assertEqual(y2, '2026-02-28', 'Continues on Feb 28 in 2026');
  const y4 = advanceRecurringDueDate({ frequency: 'yearly', currentDueDate: '2024-02-29', anchorDay: 29 }, 4);
  assertEqual(y4, '2028-02-29', 'Returns to Feb 29 in leap year 2028 when anchorDay 29 is preserved');
  assertEqual(
    calculateNextRecurringDueDate({ frequency: 'yearly', currentDueDate: '2026-05-10', anchorDay: 10 }),
    '2027-05-10'
  );

  // 4. Future start dates validate safely without errors
  assertEqual(
    resolveInitialNextDueDate({ startDate: '2027-03-15', frequency: 'monthly' }),
    '2027-03-15'
  );
  const futureRule = createRecurringRuleRecord({
    id: 'rec_future',
    title: 'Annual Hostel Locker',
    kind: 'expense',
    frequency: 'yearly',
    startDate: '2027-06-01',
    amountPaise: 120000,
    bucket: 'upi',
    category: 'rent_hostel',
    status: 'active',
  });
  assertEqual(futureRule.nextDueDate, '2027-06-01');
  assertEqual(futureRule.anchorDay, 1);

  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-02' });
  store.init();
  store.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 50000 });
  const state = store.getState();
  state.recurringRules.push(futureRule);
  validateStateInvariants(state, { today: '2026-12-02' });
});

test('recurring Phase 1: rejects invalid fields, categories/sources, anchor mismatches, and duplicate IDs', () => {
  const baseExpense = {
    id: 'rec_1',
    title: 'Spotify Student',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-01-31',
    nextDueDate: '2026-02-28',
    anchorDay: 31,
    amountPaise: 5900,
    bucket: 'upi',
    category: 'subscriptions',
    source: null,
    status: 'active',
    createdAt: '2026-01-31T08:00:00.000Z',
    updatedAt: '2026-01-31T08:00:00.000Z',
  };
  validateRecurringRuleShape(baseExpense);

  // Invalid date / range / weekly alignment / anchor mismatch
  assertThrows(() => validateRecurringRuleShape({ ...baseExpense, startDate: '2025-02-29' }));
  assertThrows(() => validateRecurringRuleShape({ ...baseExpense, nextDueDate: '2026-13-01' }));
  assertThrows(() => validateRecurringRuleShape({ ...baseExpense, nextDueDate: '2026-01-30' }));
  assertThrows(() => validateRecurringRuleShape({ ...baseExpense, nextDueDate: '2026-02-27' }));
  assertThrows(() => validateRecurringRuleShape({ ...baseExpense, anchorDay: 28 }));
  assertThrows(() =>
    validateRecurringRuleShape({
      ...baseExpense,
      frequency: 'weekly',
      anchorDay: null,
      startDate: '2026-12-01',
      nextDueDate: '2026-12-05', // not 7-day aligned
    })
  );
  assertThrows(() =>
    validateRecurringRuleShape({
      ...baseExpense,
      frequency: 'weekly',
      anchorDay: 31,
      nextDueDate: '2026-02-07',
    })
  );

  // Invalid frequency, kind, status, amount, wallet
  assertThrows(() => validateRecurringRuleShape({ ...baseExpense, frequency: 'daily' }));
  assertThrows(() => validateRecurringRuleShape({ ...baseExpense, kind: 'transfer' }));
  assertThrows(() => validateRecurringRuleShape({ ...baseExpense, kind: 'refund' }));
  assertThrows(() => validateRecurringRuleShape({ ...baseExpense, status: 'cancelled' }));
  assertThrows(() => validateRecurringRuleShape({ ...baseExpense, title: '   ' }));
  assertThrows(() => validateRecurringRuleShape({ ...baseExpense, amountPaise: 0 }));
  assertThrows(() => validateRecurringRuleShape({ ...baseExpense, amountPaise: -500 }));
  assertThrows(() => validateRecurringRuleShape({ ...baseExpense, amountPaise: 12.5 }));
  assertThrows(() => validateRecurringRuleShape({ ...baseExpense, amountPaise: Number.MAX_SAFE_INTEGER + 1 }));
  assertThrows(() => validateRecurringRuleShape({ ...baseExpense, bucket: 'savings' }));
  assertThrows(() => validateRecurringRuleShape({ ...baseExpense, bucket: 'card' }));

  // Invalid expense category / unexpected income source on expense
  assertThrows(() => validateRecurringRuleShape({ ...baseExpense, category: 'invalid_cat' }));
  assertThrows(() => validateRecurringRuleShape({ ...baseExpense, source: 'gift' }));

  // Valid and invalid income & allowance rules
  const baseAllowance = createRecurringRuleRecord({
    id: 'rec_allow',
    title: 'Weekly Pocket Money',
    kind: 'allowance',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 50000,
    bucket: 'cash',
    source: 'other',
  });
  assertEqual(baseAllowance.anchorDay, null);
  assertThrows(() => validateRecurringRuleShape({ ...baseAllowance, source: 'salary' }));
  assertThrows(() => validateRecurringRuleShape({ ...baseAllowance, category: 'food_mess' }));
  assertThrows(() =>
    validateRecurringRuleShape({ ...baseAllowance, kind: 'income', source: 'invalid_src' })
  );

  // Duplicate rule ID rejection (collection & full state invariants)
  assertThrows(
    () => validateRecurringRulesCollection([baseExpense, { ...baseAllowance, id: 'rec_1' }]),
    'Duplicate recurringRule id must throw'
  );
  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-02' });
  store.init();
  store.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 50000 });
  const badState = store.getState();
  badState.recurringRules.push(baseExpense, { ...baseAllowance, id: 'rec_1' });
  assertThrows(() => validateStateInvariants(badState, { today: '2026-12-02' }));
});

test('recurring Phase 1: v1, v2, and v3 backups migrate to v4 and v4 backups round-trip without affecting Fixed Bills or balances', async () => {
  // Build a v3 backup (explicitly without recurringRules) from an active store with a fixed bill
  const src = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-02' });
  src.init();
  src.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 30000,
    openingUpiPaise: 100000,
    openingSavingsPaise: 20000,
  });
  src.addFixedRule({
    title: 'Mess Bill',
    defaultAmountPaise: 25000,
    category: 'food_mess',
    preferredBucket: 'upi',
    dueDay: 5,
  });
  src.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'chai_snacks',
    amountPaise: 5000,
    effectiveDate: '2026-12-02',
    note: 'Tea',
  });
  const balancesBefore = src.getBalances();

  // Simulate legacy v3 backup without recurringRules
  const v3Backup = src.getState();
  v3Backup.schemaVersion = 3;
  delete v3Backup.recurringRules;
  const v3Migrated = migrateState(v3Backup);
  assertEqual(v3Migrated.migratedFromVersion, 3);
  assertEqual(v3Migrated.state.schemaVersion, SCHEMA_VERSION);
  assertEqual(SCHEMA_VERSION, 5);
  assertEqual(Array.isArray(v3Migrated.state.recurringRules), true);
  assertEqual(v3Migrated.state.recurringRules.length, 0);
  assertEqual(Array.isArray(v3Migrated.state.recurringOccurrences), true);
  assertEqual(v3Migrated.state.recurringOccurrences.length, 0);
  validateStateInvariants(v3Migrated.state, { today: '2026-12-02' });

  // Preview and restore v3 backup cleanly
  const preview3 = previewBackupJSON(JSON.stringify(v3Backup), { today: '2026-12-02' });
  assertEqual(preview3.sourceSchemaVersion, 3);
  assertEqual(preview3.validatedState.schemaVersion, SCHEMA_VERSION);

  // Also test v1 & v2 sequential migration directly to current SCHEMA_VERSION
  const v2State = src.getState();
  v2State.schemaVersion = 2;
  delete v2State.quickSpendShortcuts;
  delete v2State.dailyCapSnapshots;
  delete v2State.savingsGoals;
  delete v2State.onboardingDate;
  delete v2State.recurringRules;
  delete v2State.recurringOccurrences;
  const v2ToCurrent = migrateState(v2State);
  assertEqual(v2ToCurrent.migratedFromVersion, 2);
  assertEqual(v2ToCurrent.state.schemaVersion, SCHEMA_VERSION);
  assertEqual(v2ToCurrent.state.recurringRules.length, 0);
  assertEqual(v2ToCurrent.state.recurringOccurrences.length, 0);

  const v1State = src.getState();
  v1State.schemaVersion = 1;
  delete v1State.splitRecords;
  delete v1State.lastCompletedRolloverPeriodKey;
  delete v1State.dismissedRolloverSummaryKey;
  delete v1State.quickSpendShortcuts;
  delete v1State.dailyCapSnapshots;
  delete v1State.savingsGoals;
  delete v1State.onboardingDate;
  delete v1State.recurringRules;
  delete v1State.recurringOccurrences;
  const v1ToCurrent = migrateState(v1State);
  assertEqual(v1ToCurrent.migratedFromVersion, 1);
  assertEqual(v1ToCurrent.state.schemaVersion, SCHEMA_VERSION);
  assertEqual(v1ToCurrent.state.recurringRules.length, 0);
  assertEqual(v1ToCurrent.state.recurringOccurrences.length, 0);

  // Round-trip v5 JSON backup with recurringRules preserved & accounting untouched
  const v4Doc = src.getState();
  const rMonthly = createRecurringRuleRecord({
    id: 'rec_month',
    title: 'Monthly Hostel Wifi',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-01-31',
    nextDueDate: '2026-12-31',
    amountPaise: 49900,
    bucket: 'upi',
    category: 'utilities_recharge',
    status: 'active',
  });
  const rIncome = createRecurringRuleRecord({
    id: 'rec_inc',
    title: 'Weekly Tutoring Payout',
    kind: 'income',
    frequency: 'weekly',
    startDate: '2026-12-01',
    nextDueDate: '2026-12-08',
    amountPaise: 30000,
    bucket: 'cash',
    source: 'freelance',
    status: 'paused',
  });
  v4Doc.recurringRules.push(rMonthly, rIncome);

  const restoredStore = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-02' });
  restoredStore.init();
  await restoredStore.restoreCompleteBackup(JSON.stringify(v4Doc));
  const restored = restoredStore.getState();
  assertEqual(restored.schemaVersion, SCHEMA_VERSION);
  assertEqual(restored.recurringRules.length, 2);
  assertEqual(restored.recurringRules[0].anchorDay, 31);
  assertEqual(restored.recurringRules[1].status, 'paused');
  assertEqual(restored.fixedExpenseRules.length, 1, 'Fixed bills must remain intact');
  assertEqual(JSON.stringify(restoredStore.getBalances()), JSON.stringify(balancesBefore), 'Schedule definitions must never alter wallet balances');
  assertEqual(computeSafeToSpend(restored, '2026-12-02').unpaidFixedPaise, 25000, 'Safe-to-Spend fixed reservation must remain unaffected');
});

test('recurring Phase 1 fixes: rejects contradictory factory inputs and weekly anchorDay on calculateNextRecurringDueDate', () => {
  // Part A fix 1: createRecurringRuleRecord must reject contradictory category/source instead of discarding
  assertThrows(
    () =>
      createRecurringRuleRecord({
        id: 'rec_bad_exp',
        title: 'Contradictory Expense',
        kind: 'expense',
        frequency: 'monthly',
        startDate: '2026-12-01',
        amountPaise: 5000,
        bucket: 'upi',
        category: 'food_mess',
        source: 'gift',
      }),
    'Expense rule with supplied source must throw'
  );
  assertThrows(
    () =>
      createRecurringRuleRecord({
        id: 'rec_bad_inc',
        title: 'Contradictory Income',
        kind: 'income',
        frequency: 'monthly',
        startDate: '2026-12-01',
        amountPaise: 50000,
        bucket: 'upi',
        source: 'freelance',
        category: 'food_mess',
      }),
    'Income rule with supplied category must throw'
  );
  assertThrows(
    () =>
      createRecurringRuleRecord({
        id: 'rec_bad_allow',
        title: 'Contradictory Allowance',
        kind: 'allowance',
        frequency: 'weekly',
        startDate: '2026-12-01',
        amountPaise: 25000,
        bucket: 'cash',
        source: 'other',
        category: 'travel',
      }),
    'Allowance rule with supplied category must throw'
  );
  assertThrows(
    () =>
      createRecurringRuleRecord({
        id: 'rec_bad_anchor',
        title: 'Explicit Bad Weekly Anchor',
        kind: 'expense',
        frequency: 'weekly',
        startDate: '2026-12-01',
        anchorDay: 1,
        amountPaise: 5000,
        bucket: 'cash',
        category: 'travel',
      }),
    'Weekly rule with explicit anchorDay must throw'
  );

  // Part A fix 2: calculateNextRecurringDueDate rejects non-null/non-undefined anchorDay on weekly frequency
  assertThrows(
    () => calculateNextRecurringDueDate({ frequency: 'weekly', currentDueDate: '2026-12-01', anchorDay: 15 }),
    'Weekly progression with numeric anchorDay must throw'
  );
  assertThrows(
    () => calculateNextRecurringDueDate({ frequency: 'weekly', currentDueDate: '2026-12-01', anchorDay: 0 }),
    'Weekly progression with anchorDay=0 must throw'
  );
  assertEqual(
    calculateNextRecurringDueDate({ frequency: 'weekly', currentDueDate: '2026-12-01', anchorDay: null }),
    '2026-12-08',
    'Weekly progression with anchorDay=null must continue advancing by 7 days'
  );
  assertEqual(
    calculateNextRecurringDueDate({ frequency: 'weekly', currentDueDate: '2026-12-01' }),
    '2026-12-08',
    'Weekly progression with anchorDay=undefined must advance by 7 days'
  );
});

test('recurring Phase 2: Store CRUD create, update, pause, resume, delete, validation safeguards, and accounting isolation', () => {
  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-02' });
  store.init();

  // Reject pre-onboarding creation
  assertThrows(() =>
    store.addRecurringRule({
      title: 'Early Rule',
      kind: 'expense',
      frequency: 'monthly',
      startDate: '2026-12-01',
      amountPaise: 10000,
      bucket: 'upi',
      category: 'subscriptions',
    })
  );

  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 150000,
    openingSavingsPaise: 30000,
  });
  store.addFixedRule({
    title: 'Hostel Fee',
    defaultAmountPaise: 40000,
    category: 'rent_hostel',
    preferredBucket: 'upi',
    dueDay: 5,
  });
  const baseExpenseTx = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 12000,
    effectiveDate: '2026-12-02',
    note: 'Mess dinner',
  });

  const ledgerSnapshotBefore = JSON.stringify(store.getState().ledger);
  const fixedRulesBefore = JSON.stringify(store.getState().fixedExpenseRules);
  const fixedInstancesBefore = JSON.stringify(store.getState().fixedExpenseInstances);
  const balancesBefore = JSON.stringify(store.getBalances());
  const safeToSpendBefore = JSON.stringify(computeSafeToSpend(store.getState(), '2026-12-02'));

  // 1. Create valid income, allowance, and expense rules
  const expRule = store.addRecurringRule({
    title: 'Monthly Cloud Storage',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-01-31',
    nextDueDate: '2026-02-28',
    amountPaise: 19900,
    bucket: 'upi',
    category: 'subscriptions',
  });
  assert(expRule.id.startsWith('rec_'), 'Generated recurring ID must use rec_ prefix');
  assertEqual(expRule.anchorDay, 31);
  assertEqual(expRule.status, 'active');

  const incRule = store.addRecurringRule({
    id: 'rec_custom_income',
    title: 'Weekly Tutoring Income',
    kind: 'income',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 40000,
    bucket: 'cash',
    source: 'freelance',
  });
  assertEqual(incRule.id, 'rec_custom_income');
  assertEqual(incRule.anchorDay, null);

  const allowRule = store.addRecurringRule({
    title: 'Monthly Pocket Allowance',
    kind: 'allowance',
    frequency: 'monthly',
    startDate: '2026-12-05',
    amountPaise: 250000,
    bucket: 'upi',
    source: 'gift',
  });
  assertEqual(allowRule.kind, 'allowance');
  assertEqual(allowRule.nextDueDate, '2026-12-05');

  // 2. Reject invalid creation data and duplicate IDs
  assertThrows(() => store.addRecurringRule(null));
  assertThrows(() =>
    store.addRecurringRule({
      id: 'rec_custom_income',
      title: 'Dup ID',
      kind: 'expense',
      frequency: 'weekly',
      startDate: '2026-12-01',
      amountPaise: 1000,
      bucket: 'cash',
      category: 'other',
    }),
    'Duplicate recurring rule ID must be rejected'
  );
  assertThrows(() =>
    store.addRecurringRule({
      title: 'Savings wallet invalid',
      kind: 'expense',
      frequency: 'monthly',
      startDate: '2026-12-01',
      amountPaise: 1000,
      bucket: 'savings',
      category: 'other',
    })
  );
  assertThrows(() =>
    store.addRecurringRule({
      title: 'Zero amount invalid',
      kind: 'income',
      frequency: 'weekly',
      startDate: '2026-12-01',
      amountPaise: 0,
      bucket: 'cash',
      source: 'gift',
    })
  );

  // Snapshot before mutation to verify immutability of prior state copies
  const stateCopyBeforeUpdate = store.getState();

  // 3. Update existing rule: preserve id & createdAt, advance updatedAt, preserve schedule when unedited
  const updatedExp = store.updateRecurringRule(expRule.id, {
    title: 'Monthly Cloud Pro',
    amountPaise: 24900,
    bucket: 'cash',
    category: 'academics',
  });
  assertEqual(updatedExp.id, expRule.id, 'Rule ID must remain unchanged');
  assertEqual(updatedExp.createdAt, expRule.createdAt, 'createdAt must be preserved on update');
  assert(updatedExp.updatedAt > expRule.updatedAt, 'updatedAt must advance monotonically on update');
  assertEqual(updatedExp.nextDueDate, '2026-02-28', 'Editing non-date fields must preserve schedule');
  assertEqual(updatedExp.anchorDay, 31, 'anchorDay must remain preserved');
  assertEqual(stateCopyBeforeUpdate.recurringRules[0].title, 'Monthly Cloud Storage', 'Original state snapshot must not be mutated');

  // Explicit valid schedule edit passes & unrelated rules remain unchanged
  const rescheduledExp = store.updateRecurringRule(expRule.id, {
    nextDueDate: '2026-03-31',
  });
  assertEqual(rescheduledExp.nextDueDate, '2026-03-31');
  assertEqual(
    store.getState().recurringRules.find((r) => r.id === incRule.id).amountPaise,
    40000,
    'Updating one rule must leave other recurring rules unchanged'
  );

  // Reject updates on nonexistent rules, protected fields, cancelled status, and bad schedule edits
  assertThrows(() => store.updateRecurringRule('rec_missing', { title: 'Nope' }));
  assertThrows(() => store.updateRecurringRule(expRule.id, { id: 'rec_hijacked' }), 'Changing id must throw');
  assertThrows(
    () => store.updateRecurringRule(expRule.id, { createdAt: '2020-01-01T00:00:00.000Z' }),
    'Changing createdAt must throw'
  );
  assertThrows(() => store.updateRecurringRule(expRule.id, { status: 'cancelled' }), 'cancelled status must throw');
  assertThrows(() => store.updateRecurringRule(expRule.id, { nextDueDate: '2026-03-15' }), 'Mismatched anchorDay edit must throw');

  // 4. Pause & Resume transitions + rejection of invalid transitions
  const paused = store.pauseRecurringRule(incRule.id);
  assertEqual(paused.status, 'paused');
  assertEqual(paused.nextDueDate, '2026-12-01', 'Pausing must not alter nextDueDate');
  assert(paused.updatedAt > incRule.updatedAt, 'Pausing must advance updatedAt');
  assertThrows(() => store.pauseRecurringRule(incRule.id), 'Double-pause must be rejected');
  assertThrows(() => store.pauseRecurringRule('rec_missing'));

  const resumed = store.resumeRecurringRule(incRule.id);
  assertEqual(resumed.status, 'active');
  assertEqual(resumed.nextDueDate, '2026-12-01', 'Resuming must not automatically advance nextDueDate');
  assert(resumed.updatedAt > paused.updatedAt, 'Resuming must advance updatedAt');
  assertThrows(() => store.resumeRecurringRule(incRule.id), 'Double-resume must be rejected');
  assertThrows(() => store.resumeRecurringRule('rec_missing'));

  // 5. Delete rule cleanly & reject deleting nonexistent rule
  const deleted = store.deleteRecurringRule(allowRule.id);
  assertEqual(deleted.id, allowRule.id);
  assertEqual(store.getState().recurringRules.length, 2, 'Only deleted rule should be removed');
  assertThrows(() => store.deleteRecurringRule(allowRule.id), 'Deleting already-removed rule must fail');
  assertThrows(() => store.deleteRecurringRule('rec_missing'));

  // 6. Verify ledger, balances, Fixed Monthly Bills, and Safe-to-Spend remain completely unaffected
  assertEqual(JSON.stringify(store.getState().ledger), ledgerSnapshotBefore, 'Ledger must remain untouched by recurring CRUD');
  assertEqual(JSON.stringify(store.getState().fixedExpenseRules), fixedRulesBefore, 'Fixed rules must remain untouched');
  assertEqual(JSON.stringify(store.getState().fixedExpenseInstances), fixedInstancesBefore, 'Fixed instances must remain untouched');
  assertEqual(JSON.stringify(store.getBalances()), balancesBefore, 'Wallet balances must remain untouched');
  assertEqual(JSON.stringify(computeSafeToSpend(store.getState(), '2026-12-02')), safeToSpendBefore, 'Safe-to-Spend must remain untouched');
  assert(baseExpenseTx.entry.id.length > 0);
});

test('recurring hardening: ID collision retry/exhaustion, strict update validation, and monotonic timestamps', () => {
  // 1. Successful ID retry on collision & exhaustion after max retries
  const sequence = ['rec_dup', 'rec_dup', 'rec_dup', 'rec_unique_ok'];
  let idx = 0;
  const retryStore = createStore({
    storage: createMemoryStorage(),
    getToday: () => '2026-12-02',
    generateRecurringId: () => sequence[idx++] ?? 'rec_dup',
  });
  retryStore.init();
  retryStore.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 50000 });

  const first = retryStore.addRecurringRule({
    id: 'rec_dup',
    title: 'First Rule',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 5000,
    bucket: 'upi',
    category: 'food_mess',
  });
  assertEqual(first.id, 'rec_dup');

  // Auto-generated ID retries past 3 collisions and lands on rec_unique_ok
  const retried = retryStore.addRecurringRule({
    title: 'Retried Rule',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 6000,
    bucket: 'upi',
    category: 'travel',
  });
  assertEqual(retried.id, 'rec_unique_ok', 'Auto ID generation must retry past collisions');

  // Exhausted retries must fail without leaving partial state
  const countBeforeExhaust = retryStore.getState().recurringRules.length;
  assertThrows(
    () =>
      retryStore.addRecurringRule({
        title: 'Should Exhaust',
        kind: 'income',
        frequency: 'monthly',
        startDate: '2026-12-01',
        amountPaise: 10000,
        bucket: 'cash',
        source: 'gift',
      }),
    'Exhausting max ID generation retries must throw'
  );
  assertEqual(retryStore.getState().recurringRules.length, countBeforeExhaust, 'Exhausted ID failure must not add rule');

  // Explicit duplicate ID fails immediately without invoking retry generator
  let generatorCallsBefore = idx;
  assertThrows(() =>
    retryStore.addRecurringRule({
      id: 'rec_unique_ok',
      title: 'Explicit Duplicate',
      kind: 'expense',
      frequency: 'weekly',
      startDate: '2026-12-01',
      amountPaise: 2000,
      bucket: 'cash',
      category: 'other',
    })
  );
  assertEqual(idx, generatorCallsBefore, 'Explicit duplicate ID must fail immediately without retrying generator');

  // 2. Strict updateRecurringRule validation: unknown keys, malformed objects, protected fields
  const rule = retried;
  assertThrows(() => retryStore.updateRecurringRule('', { title: 'Bad Id' }));
  assertThrows(() => retryStore.updateRecurringRule(null, { title: 'Bad Id' }));
  assertThrows(() => retryStore.updateRecurringRule(rule.id, null));
  assertThrows(() => retryStore.updateRecurringRule(rule.id, undefined));
  assertThrows(() => retryStore.updateRecurringRule(rule.id, 'title'));
  assertThrows(() => retryStore.updateRecurringRule(rule.id, []));
  assertThrows(() => retryStore.updateRecurringRule(rule.id, {}), 'Empty update object must throw');
  assertThrows(
    () => retryStore.updateRecurringRule(rule.id, { title: 'Valid', unknownProp: true }),
    'Unknown update property must throw instead of being silently ignored'
  );
  assertThrows(() => retryStore.updateRecurringRule(rule.id, { id: rule.id }), 'id property must be protected even if equal');
  assertThrows(() => retryStore.updateRecurringRule(rule.id, { createdAt: rule.createdAt }), 'createdAt property must be protected even if equal');
  assertThrows(
    () => retryStore.updateRecurringRule(rule.id, { updatedAt: '2026-12-05T00:00:00.000Z' }),
    'Manual updatedAt override must throw'
  );
  assertThrows(() => retryStore.updateRecurringRule(rule.id, { title: '   ' }));
  assertThrows(() => retryStore.updateRecurringRule(rule.id, { amountPaise: 0 }));
  assertThrows(() => retryStore.updateRecurringRule(rule.id, { bucket: 'savings' }));

  // 3. Monotonic updatedAt across rapid same-millisecond updates + invalid timestamp resilience
  let prevUpdatedAt = rule.updatedAt;
  for (let n = 1; n <= 12; n += 1) {
    const next = retryStore.updateRecurringRule(rule.id, { amountPaise: 6000 + n * 100 });
    assertEqual(next.createdAt, rule.createdAt, 'createdAt must remain immutable across rapid updates');
    assert(next.updatedAt > prevUpdatedAt, `Update #${n} updatedAt (${next.updatedAt}) must exceed ${prevUpdatedAt}`);
    prevUpdatedAt = next.updatedAt;
  }
  const paused = retryStore.pauseRecurringRule(rule.id);
  assert(paused.updatedAt > prevUpdatedAt, 'pauseRecurringRule must monotonically advance updatedAt');
  const resumed = retryStore.resumeRecurringRule(rule.id);
  assert(resumed.updatedAt > paused.updatedAt, 'resumeRecurringRule must monotonically advance updatedAt');

  // Direct nextMonotonicIso checks including same-ms, invalid, one-below-max, and max-epoch boundary
  const fixedNow = Date.UTC(2026, 11, 3, 10, 0, 0, 500);
  const sameMs = new Date(fixedNow).toISOString();
  const oneBelowMaxIso = new Date(8640000000000000 - 1).toISOString();
  const maxIso = new Date(8640000000000000).toISOString();
  assertEqual(nextMonotonicIso(sameMs, fixedNow), new Date(fixedNow + 1).toISOString());
  assertEqual(nextMonotonicIso(oneBelowMaxIso, fixedNow), maxIso, 'One below JS Date max must step cleanly to max');
  assertEqual(nextMonotonicIso('not-a-timestamp', fixedNow), sameMs);
  assertEqual(nextMonotonicIso('', fixedNow), sameMs);
  assertEqual(nextMonotonicIso(null, fixedNow), sameMs);
  assertEqual(nextMonotonicIso(undefined, fixedNow), sameMs);
  assertThrows(
    () => nextMonotonicIso(maxIso, fixedNow),
    'Timestamp already at JavaScript Date maximum must throw instead of moving backward'
  );
});

test('recurring hardening: persistence failure safety, schedule edits, leap-year anchor checks, and full isolation', () => {
  // 1. Persistence failure safety (commitMutation must validate before persist and keep memory clean on storage throw)
  const mem = createMemoryStorage();
  let failPrimaryWrites = false;
  let primaryWriteAttempts = 0;
  const flakyStorage = {
    get length() {
      return mem.length;
    },
    clear() {
      mem.clear();
    },
    getItem(k) {
      return mem.getItem(k);
    },
    key(i) {
      return mem.key(i);
    },
    removeItem(k) {
      mem.removeItem(k);
    },
    setItem(k, v) {
      if (k === 'budget_manager_state_v1') {
        primaryWriteAttempts += 1;
        if (failPrimaryWrites) {
          throw new Error('QuotaExceededError: simulated disk full');
        }
      }
      mem.setItem(k, v);
    },
  };

  let today = '2026-12-02';
  const store = createStore({ storage: flakyStorage, getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 150000,
    openingSavingsPaise: 25000,
  });
  store.addFixedRule({
    title: 'Internet Bill',
    defaultAmountPaise: 50000,
    category: 'utilities_recharge',
    preferredBucket: 'upi',
    dueDay: 10,
  });
  store.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'food_mess',
    amountPaise: 8000,
    effectiveDate: '2026-12-01',
    note: 'Past day meal',
  });
  const seedRule = store.addRecurringRule({
    title: 'Gym Pass',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-01-31',
    nextDueDate: '2026-02-28',
    amountPaise: 100000,
    bucket: 'upi',
    category: 'health',
  });

  // Check subscriber count & pre-failure state snapshot
  let notifyCount = 0;
  const unsub = store.subscribe(() => {
    notifyCount += 1;
  });

  const writesBeforeInvalid = primaryWriteAttempts;
  assertThrows(() => store.updateRecurringRule(seedRule.id, { nextDueDate: '2026-02-10' }));
  assertEqual(primaryWriteAttempts, writesBeforeInvalid, 'Validation failure must abort BEFORE storage write');
  assertEqual(notifyCount, 0, 'Validation failure must NOT notify subscribers');

  const preFailureStateJson = JSON.stringify(store.getState());
  const preFailurePersistedRaw = flakyStorage.getItem('budget_manager_state_v1');

  failPrimaryWrites = true;
  assertThrows(() =>
    store.addRecurringRule({
      title: 'Should Fail Persist',
      kind: 'expense',
      frequency: 'weekly',
      startDate: '2026-12-01',
      amountPaise: 5000,
      bucket: 'cash',
      category: 'other',
    })
  );
  assertThrows(() => store.updateRecurringRule(seedRule.id, { amountPaise: 120000 }));
  assertThrows(() => store.pauseRecurringRule(seedRule.id));
  assertThrows(() => store.deleteRecurringRule(seedRule.id));
  assertThrows(() =>
    store.logTransaction({
      type: 'expense',
      bucket: 'cash',
      category: 'other',
      amountPaise: 1000,
      effectiveDate: '2026-12-02',
    })
  );

  assertEqual(notifyCount, 0, 'Failed persistence must NEVER notify subscribers');
  assertEqual(JSON.stringify(store.getState()), preFailureStateJson, 'Failed persistence must NEVER mutate in-memory state');
  assertEqual(flakyStorage.getItem('budget_manager_state_v1'), preFailurePersistedRaw, 'Persisted state must remain intact on failure');

  // Re-enable writes -> succeeding mutation persists and notifies exactly once
  failPrimaryWrites = false;
  store.updateRecurringRule(seedRule.id, { amountPaise: 110000 });
  assertEqual(notifyCount, 1, 'Successful mutation must notify subscribers once');
  unsub();

  // 2. Schedule integrity: frequency, startDate, nextDueDate, monthly anchor, yearly leap recovery & rejections
  const leapRule = store.addRecurringRule({
    title: 'Leap Yearly Insurance',
    kind: 'expense',
    frequency: 'yearly',
    startDate: '2024-02-29',
    nextDueDate: '2025-02-28',
    amountPaise: 300000,
    bucket: 'upi',
    category: 'health',
  });
  assertEqual(leapRule.anchorDay, 29);

  // Move yearly Feb 29 schedule forward to leap year 2028-02-29
  const leapRecovered = store.updateRecurringRule(leapRule.id, { nextDueDate: '2028-02-29' });
  assertEqual(leapRecovered.nextDueDate, '2028-02-29');
  // In leap year 2028 with anchorDay 29, Feb 28 is invalid!
  assertThrows(() => store.updateRecurringRule(leapRule.id, { nextDueDate: '2028-02-28' }));

  // Switch yearly -> monthly cleanly, keeping anchorDay 29 -> Apr 29 valid, Mar 31 invalid
  const asMonthly = store.updateRecurringRule(leapRule.id, {
    frequency: 'monthly',
    nextDueDate: '2026-04-29',
  });
  assertEqual(asMonthly.frequency, 'monthly');
  assertEqual(asMonthly.anchorDay, 29);
  assertThrows(() => store.updateRecurringRule(leapRule.id, { frequency: 'monthly', nextDueDate: '2026-03-31' }));

  // Switch monthly -> weekly clears anchorDay to null and requires 7-day alignment
  const asWeekly = store.updateRecurringRule(leapRule.id, {
    frequency: 'weekly',
    startDate: '2026-12-01',
    nextDueDate: '2026-12-15',
  });
  assertEqual(asWeekly.anchorDay, null);
  assertThrows(() =>
    store.updateRecurringRule(leapRule.id, { frequency: 'weekly', nextDueDate: '2026-12-16' })
  );

  // Switch weekly -> monthly with new Jan 31 startDate sets anchorDay=31 and validates Feb 28 / Mar 31
  const backMonthly = store.updateRecurringRule(leapRule.id, {
    frequency: 'monthly',
    startDate: '2026-01-31',
    nextDueDate: '2026-02-28',
  });
  assertEqual(backMonthly.anchorDay, 31);
  const toMar31 = store.updateRecurringRule(leapRule.id, { nextDueDate: '2026-03-31' });
  assertEqual(toMar31.nextDueDate, '2026-03-31');
  assertThrows(() => store.updateRecurringRule(leapRule.id, { startDate: '2026-04-01' }), 'Changing startDate leaving past nextDueDate must throw');

  // 3. Complete Financial & Backup Isolation across full recurring CRUD lifecycle
  const stripNonRecurringAndClock = (backupStr) => {
    const obj = JSON.parse(backupStr);
    delete obj.recurringRules;
    delete obj.lastModifiedAt;
    delete obj.lastBackupAt;
    return JSON.stringify(obj);
  };

  const baselineBackupNormalized = stripNonRecurringAndClock(store.exportBackup());
  const baselineSnapshots = JSON.stringify(store.getState().dailyCapSnapshots);
  const baselineLedger = JSON.stringify(store.getState().ledger);
  const baselineBalances = JSON.stringify(store.getBalances());
  const baselineFixedRules = JSON.stringify(store.getState().fixedExpenseRules);
  const baselineFixedInst = JSON.stringify(store.getState().fixedExpenseInstances);
  const baselineSafe = JSON.stringify(computeSafeToSpend(store.getState(), today));

  const isoRule = store.addRecurringRule({
    title: 'Isolation Test Stipend',
    kind: 'income',
    frequency: 'monthly',
    startDate: '2026-12-05',
    amountPaise: 500000,
    bucket: 'upi',
    source: 'freelance',
  });
  store.updateRecurringRule(isoRule.id, { title: 'Updated Stipend', amountPaise: 550000, bucket: 'cash' });
  store.pauseRecurringRule(isoRule.id);
  store.resumeRecurringRule(isoRule.id);
  store.deleteRecurringRule(isoRule.id);

  assertEqual(JSON.stringify(store.getState().ledger), baselineLedger, 'Ledger unchanged');
  assertEqual(JSON.stringify(store.getBalances()), baselineBalances, 'Cash/UPI/Savings balances unchanged');
  assertEqual(JSON.stringify(store.getState().fixedExpenseRules), baselineFixedRules, 'Fixed rules unchanged');
  assertEqual(JSON.stringify(store.getState().fixedExpenseInstances), baselineFixedInst, 'Fixed instances unchanged');
  assertEqual(JSON.stringify(computeSafeToSpend(store.getState(), today)), baselineSafe, 'Safe-to-Spend unchanged');
  assertEqual(JSON.stringify(store.getState().dailyCapSnapshots), baselineSnapshots, 'Historical & daily snapshots unchanged');
  assertEqual(
    stripNonRecurringAndClock(store.exportBackup()),
    baselineBackupNormalized,
    'Backup data beyond recurringRules and lastModifiedAt must remain identical'
  );
});

test('recurring final audit: max-boundary timestamps via store CRUD and recovery snapshot safety across primary persistence failure & reload', async () => {
  // 1. Store-level max Date boundary test (one-below-max succeeds, exact-max fails explicitly without moving backward)
  const boundaryStore = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-03' });
  boundaryStore.init();
  boundaryStore.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingUpiPaise: 50000,
  });

  const oneBelowMaxIso = new Date(8640000000000000 - 1).toISOString();
  const maxIso = new Date(8640000000000000).toISOString();
  const docNearMax = boundaryStore.getState();
  docNearMax.recurringRules.push(
    createRecurringRuleRecord(
      {
        id: 'rec_max_edge',
        title: 'Boundary Timestamp Rule',
        kind: 'expense',
        frequency: 'monthly',
        startDate: '2026-12-01',
        amountPaise: 2500,
        bucket: 'upi',
        category: 'other',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: oneBelowMaxIso,
      },
      oneBelowMaxIso
    )
  );
  await boundaryStore.restoreCompleteBackup(JSON.stringify(docNearMax));

  const steppedToMax = boundaryStore.updateRecurringRule('rec_max_edge', { title: 'At Max Now' });
  assertEqual(steppedToMax.updatedAt, maxIso, 'Update from MAX-1 must advance cleanly to MAX');

  assertThrows(
    () => boundaryStore.updateRecurringRule('rec_max_edge', { title: 'Past Max Fails' }),
    'Update when rule updatedAt is already at JS Date maximum must fail explicitly'
  );
  assertThrows(
    () => boundaryStore.pauseRecurringRule('rec_max_edge'),
    'Pause when rule updatedAt is already at JS Date maximum must fail explicitly'
  );
  assertEqual(
    boundaryStore.getState().recurringRules[0].updatedAt,
    maxIso,
    'Failed max-boundary update must leave stored updatedAt at MAX without moving backward'
  );

  // 2. Recovery snapshot + primary persistence failure + reload/recovery audit
  const mem = createMemoryStorage();
  let failPrimaryOnly = false;
  let recoveryWrites = 0;
  const splitStorage = {
    get length() {
      return mem.length;
    },
    clear() {
      mem.clear();
    },
    getItem(k) {
      return mem.getItem(k);
    },
    key(i) {
      return mem.key(i);
    },
    removeItem(k) {
      mem.removeItem(k);
    },
    setItem(k, v) {
      if (k === 'budget_manager_recovery_v1') {
        recoveryWrites += 1;
      }
      if (k === 'budget_manager_state_v1' && failPrimaryOnly) {
        throw new Error('Simulated PRIMARY storage write failure');
      }
      mem.setItem(k, v);
    },
  };

  let today = '2026-12-03';
  const live = createStore({ storage: splitStorage, getToday: () => today });
  live.init();
  live.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 40000,
    openingUpiPaise: 90000,
  });
  live.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'food_mess',
    amountPaise: 10000,
    effectiveDate: '2026-12-03',
    note: 'Committed Lunch',
  });
  live.addRecurringRule({
    id: 'rec_committed',
    title: 'Committed Subscription',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-03',
    amountPaise: 9900,
    bucket: 'upi',
    category: 'subscriptions',
  });

  // Perform one genuine committed restoreCompleteBackup so RECOVERY legitimately stores the pre-restore state
  const backupS1 = live.exportBackup();
  await live.restoreCompleteBackup(backupS1);
  assertEqual(recoveryWrites, 1, 'Successful restoreCompleteBackup should capture one recovery snapshot');
  const legitimateRecoveryRaw = splitStorage.getItem('budget_manager_recovery_v1');
  const authoritativePrimaryRaw = splitStorage.getItem('budget_manager_state_v1');
  const authoritativeBalances = JSON.stringify(live.getBalances());

  // Prepare an alternate backup (S2) and CSV import payload, then fail ONLY PRIMARY writes (while RECOVERY remains writable)
  const altSource = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-03' });
  altSource.init();
  altSource.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 999900 });
  const altBackupS2 = altSource.exportBackup();
  const csvRow =
    'id,effectiveDate,periodKey,type,categoryOrDetail,bucket,fromBucket,toBucket,amountINR,amountPaise,note\r\n' +
    'csv_uncommitted,2026-12-03,2026-12-01,expense,food_mess,upi,,,50.00,5000,Uncommitted CSV';

  failPrimaryOnly = true;
  assertThrows(() => live.importTransactionsFromCSV(csvRow));
  assertThrows(() => live.syncPeriodsToDate('2027-01-05'));
  await assertRejects(() => live.restoreCompleteBackup(altBackupS2));
  await assertRejects(() => live.resetAllData());
  assertThrows(() =>
    live.addRecurringRule({
      title: 'Uncommitted Rule',
      kind: 'expense',
      frequency: 'weekly',
      startDate: '2026-12-03',
      amountPaise: 5000,
      bucket: 'cash',
      category: 'other',
    })
  );

  // Neither PRIMARY nor RECOVERY was corrupted or overwritten by failed primary writes
  assertEqual(
    splitStorage.getItem('budget_manager_recovery_v1'),
    legitimateRecoveryRaw,
    'Failed primary persistence must never overwrite existing recovery snapshot'
  );
  assertEqual(
    splitStorage.getItem('budget_manager_state_v1'),
    authoritativePrimaryRaw,
    'Primary state must remain at prior committed S1'
  );

  // Simulate app reload & fresh restart
  failPrimaryOnly = false;
  today = '2026-12-03';
  const reloadRes = live.reloadFromStorage();
  assertEqual(reloadRes.status, 'loaded');
  assertEqual(JSON.stringify(live.getBalances()), authoritativeBalances, 'Reloaded balances must match authoritative S1');
  assertEqual(live.getState().recurringRules.length, 1);
  assertEqual(live.getState().recurringRules[0].id, 'rec_committed');

  const restarted = createStore({ storage: splitStorage, getToday: () => '2026-12-03' });
  const restartRes = restarted.init();
  assertEqual(restartRes.status, 'loaded');
  assertEqual(JSON.stringify(restarted.getBalances()), authoritativeBalances, 'Restarted balances must match authoritative S1');
  assert(
    restarted.getState().ledger.every((e) => e.id !== 'csv_uncommitted'),
    'Uncommitted CSV draft must never be recoverable after failed persistence'
  );
  assert(
    restarted.getState().recurringRules.every((r) => r.title !== 'Uncommitted Rule'),
    'Uncommitted recurring draft must never appear after reload'
  );
});

// --- 26. Recurring Transactions Phase 3A: Occurrence Engine ---
test('recurring Phase 3A: schema v5 migration, initial state, occurrence validation invariants, deterministic IDs, and backup round-trip', async () => {
  const storage = createMemoryStorage();
  let today = '2026-12-04';
  const freshStore = createStore({ storage, getToday: () => today });
  freshStore.init();
  const initial = freshStore.getState();
  assertEqual(initial.schemaVersion, 5);
  assertEqual(SCHEMA_VERSION, 5);
  assertEqual(Array.isArray(initial.recurringOccurrences), true);
  assertEqual(initial.recurringOccurrences.length, 0);

  // Build v4 state with rules and migrate v4 -> v5 preserving all fields
  const v4Source = createStore({ storage: createMemoryStorage(), getToday: () => today });
  v4Source.init();
  v4Source.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 150000,
  });
  const fixedRule = v4Source.addFixedRule({
    title: 'Mess Bill',
    defaultAmountPaise: 30000,
    category: 'food_mess',
    preferredBucket: 'upi',
    dueDay: 10,
  });
  const recRule = v4Source.addRecurringRule({
    id: 'rec_wifi_v4',
    title: 'Hostel Wifi',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-01',
    amountPaise: 49900,
    bucket: 'upi',
    category: 'utilities_recharge',
  });
  const v4State = v4Source.getState();
  v4State.schemaVersion = 4;
  delete v4State.recurringOccurrences;

  const { state: v5State, migratedFromVersion } = migrateState(v4State);
  assertEqual(migratedFromVersion, 4);
  assertEqual(v5State.schemaVersion, 5);
  assertEqual(Array.isArray(v5State.recurringOccurrences), true);
  assertEqual(v5State.recurringOccurrences.length, 0);
  assertEqual(v5State.recurringRules.length, 1);
  assertEqual(v5State.recurringRules[0].id, recRule.id);
  assertEqual(v5State.fixedExpenseRules[0].id, fixedRule.id);
  assertEqual(computeBucketBalances(v5State.ledger).upi, 150000);
  validateStateInvariants(v5State, { today });

  // Deterministic IDs stay <= 100 chars even for very long rule IDs and remain deterministic
  const longRuleId = 'rec_' + 'x'.repeat(92);
  assertEqual(longRuleId.length, 96);
  const txnIdA = buildDeterministicRecurringLedgerEntryId(longRuleId, '2026-12-04');
  const txnIdB = buildDeterministicRecurringLedgerEntryId(longRuleId, '2026-12-04');
  const occIdA = buildDeterministicRecurringOccurrenceId(longRuleId, '2026-12-04');
  const occIdB = buildDeterministicRecurringOccurrenceId(longRuleId, '2026-12-04');
  assertEqual(txnIdA, txnIdB, 'Deterministic ledger ID must repeat identically');
  assertEqual(occIdA, occIdB, 'Deterministic occurrence ID must repeat identically');
  assert(txnIdA.length <= 100, `Ledger ID length ${txnIdA.length} must be <= 100`);
  assert(occIdA.length <= 100, `Occurrence ID length ${occIdA.length} must be <= 100`);
  assert(
    txnIdA !== buildDeterministicRecurringLedgerEntryId('rec_' + 'y'.repeat(92), '2026-12-04'),
    'Different long rule IDs must produce distinct deterministic ledger IDs'
  );

  // Occurrence validation invariants
  assertThrows(() => validateRecurringOccurrencesCollection(null));
  assertThrows(() =>
    validateRecurringOccurrenceShape({
      id: 'occ_1',
      ruleId: 'rec_1',
      scheduledDate: '2026-12-04',
      status: 'posted',
      ledgerEntryId: null,
      processedAt: '2026-12-04T10:00:00.000Z',
    }),
    'posted occurrence requires non-null ledgerEntryId'
  );
  assertThrows(() =>
    validateRecurringOccurrenceShape({
      id: 'occ_2',
      ruleId: 'rec_1',
      scheduledDate: '2026-12-04',
      status: 'skipped',
      ledgerEntryId: 'txn_unexpected',
      processedAt: '2026-12-04T10:00:00.000Z',
    }),
    'skipped occurrence must have ledgerEntryId === null'
  );
  assertThrows(() =>
    validateRecurringOccurrencesCollection([
      createRecurringOccurrenceRecord({
        id: 'occ_a',
        ruleId: 'rec_1',
        scheduledDate: '2026-12-04',
        status: 'skipped',
        processedAt: '2026-12-04T10:00:00.000Z',
      }),
      createRecurringOccurrenceRecord({
        id: 'occ_b',
        ruleId: 'rec_1',
        scheduledDate: '2026-12-04',
        status: 'posted',
        ledgerEntryId: 'txn_1',
        processedAt: '2026-12-04T10:05:00.000Z',
      }),
    ]),
    'Unique (ruleId, scheduledDate) pair must be enforced'
  );
  assertThrows(() =>
    validateRecurringOccurrencesCollection([
      createRecurringOccurrenceRecord({
        id: 'occ_x1',
        ruleId: 'rec_1',
        scheduledDate: '2026-12-04',
        status: 'posted',
        ledgerEntryId: 'txn_shared',
        processedAt: '2026-12-04T10:00:00.000Z',
      }),
      createRecurringOccurrenceRecord({
        id: 'occ_x2',
        ruleId: 'rec_2',
        scheduledDate: '2026-12-05',
        status: 'posted',
        ledgerEntryId: 'txn_shared',
        processedAt: '2026-12-05T10:00:00.000Z',
      }),
    ]),
    'Duplicate ledgerEntryId across occurrences must be rejected'
  );

  // Backup preview and restore round-trip preserving occurrence history
  const confirmed = await v4Source.confirmRecurringOccurrence(recRule.id, '2026-12-01');
  assertEqual(confirmed.occurrence.status, 'posted');
  const backupJson = v4Source.exportBackup();
  const preview = previewBackupJSON(backupJson, { today });
  assertEqual(preview.sourceSchemaVersion, 5);
  assertEqual(preview.recurringRuleCount, 1);
  assertEqual(preview.recurringOccurrenceCount, 1);

  const restoredStore = createStore({ storage: createMemoryStorage(), getToday: () => today });
  restoredStore.init();
  await restoredStore.restoreCompleteBackup(backupJson);
  const restored = restoredStore.getState();
  assertEqual(restored.schemaVersion, 5);
  assertEqual(restored.recurringOccurrences.length, 1);
  assertEqual(restored.recurringOccurrences[0].scheduledDate, '2026-12-01');
  assertEqual(restored.recurringOccurrences[0].ledgerEntryId, confirmed.entry.id);
  assertEqual(restoredStore.getBalances().upi, 150000 - 49900);
});

test('recurring Phase 3A: selectors cover due, future, paused, oldest-overdue-first, and upcoming horizon with zero ledger side effects', () => {
  const storage = createMemoryStorage();
  const today = '2026-12-15';
  const store = createStore({ storage, getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 100000,
  });

  // 1. Overdue weekly rule (missed Dec 1 and Dec 8 -> Dec 1 is oldest pending)
  const overdueWeekly = store.addRecurringRule({
    id: 'rec_weekly_due',
    title: 'Weekly Laundry',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 15000,
    bucket: 'cash',
    category: 'other',
  });
  // 2. Due today rule
  const dueToday = store.addRecurringRule({
    id: 'rec_due_today',
    title: 'Mid-month Pocket Money',
    kind: 'allowance',
    frequency: 'monthly',
    startDate: '2026-12-15',
    amountPaise: 200000,
    bucket: 'upi',
    source: 'other',
  });
  // 3. Future rule inside 30-day window
  const futureRule = store.addRecurringRule({
    id: 'rec_future',
    title: 'Monthly Music Sub',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-25',
    amountPaise: 11900,
    bucket: 'upi',
    category: 'subscriptions',
  });
  // 4. Paused overdue rule (must NEVER show in pending or upcoming)
  const pausedRule = store.addRecurringRule({
    id: 'rec_paused',
    title: 'Paused Gym',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 40000,
    bucket: 'upi',
    category: 'health',
    status: 'paused',
  });

  assertEqual(isRecurringRuleDue(overdueWeekly, today), true);
  assertEqual(isRecurringRuleDue(dueToday, today), true);
  assertEqual(isRecurringRuleDue(futureRule, today), false);
  assertEqual(isRecurringRuleDue(pausedRule, today), false);

  const ledgerBefore = JSON.stringify(store.getState().ledger);
  const balancesBefore = JSON.stringify(store.getBalances());

  const pending = selectPendingRecurringOccurrences(store.getState(), today);
  assertEqual(pending.length, 2, 'Only active due/overdue rules produce one pending item each');
  assertEqual(pending[0].ruleId, overdueWeekly.id, 'Oldest overdue occurrence appears first');
  assertEqual(pending[0].scheduledDate, '2026-12-01');
  assertEqual(pending[0].isOverdue, true);
  assertEqual(pending[0].overdueDays, 14);
  assertEqual(pending[1].ruleId, dueToday.id);
  assertEqual(pending[1].scheduledDate, '2026-12-15');
  assertEqual(pending[1].isOverdue, false);
  assertEqual(pending[1].overdueDays, 0);

  const upcoming7 = selectUpcomingRecurringOccurrences(store.getState(), today, { horizonDays: 7 });
  assertEqual(
    upcoming7.map((u) => `${u.ruleId}:${u.scheduledDate}`).join(','),
    'rec_weekly_due:2026-12-22',
    '7-day window projects future active weekly date without paused or dueToday items'
  );

  const upcoming30 = selectUpcomingRecurringOccurrences(store.getState(), today, { horizonDays: 30 });
  assert(
    upcoming30.some((u) => u.ruleId === futureRule.id && u.scheduledDate === '2026-12-25'),
    '30-day window includes future monthly rule'
  );
  assert(
    upcoming30.every((u) => u.ruleId !== pausedRule.id),
    'Paused rule never appears in upcoming occurrences'
  );
  assertEqual(JSON.stringify(store.getState().ledger), ledgerBefore, 'Selectors must not create ledger entries');
  assertEqual(JSON.stringify(store.getBalances()), balancesBefore, 'Selectors must not change balances');
});

test('recurring Phase 3A: atomic confirm & skip across kinds, cadences, monthly 31st, leap-year, overdue sequence, and closed-period posting', async () => {
  const storage = createMemoryStorage();
  let today = '2026-12-20';
  const store = createStore({ storage, getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 200000,
  });
  store.addFixedRule({
    title: 'Room Rent',
    defaultAmountPaise: 50000,
    category: 'rent_hostel',
    preferredBucket: 'upi',
    dueDay: 5,
  });

  // Advance period to December so November is closed
  store.syncPeriodsToDate('2026-12-20');
  assertEqual(store.getState().periods['2026-11-01'].status, 'closed');
  assertEqual(getActivePeriod(store.getState()).periodKey, '2026-12-01');
  const baselineUnpaidFixed = computeSafeToSpend(store.getState(), today).unpaidFixedPaise;

  // 1. Overdue expense rule starting in CLOSED November period, plus 2 Dec weekly dates
  const closedWeekly = store.addRecurringRule({
    id: 'rec_nov_weekly',
    title: 'Weekly Tiffin',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-11-28',
    amountPaise: 25000,
    bucket: 'cash',
    category: 'food_mess',
  });

  let mutationNotifications = 0;
  const unsub = store.subscribe((_state, meta) => {
    if (meta?.reason === 'mutation') mutationNotifications += 1;
  });

  // Confirm oldest overdue occurrence (from closed Nov period)
  const c1 = await store.confirmRecurringOccurrence(closedWeekly.id, '2026-11-28');
  assertEqual(mutationNotifications, 1, 'Confirm must run inside ONE commitMutation');
  assertEqual(c1.occurrence.scheduledDate, '2026-11-28', 'Occurrence preserves original scheduledDate');
  assertEqual(c1.occurrence.status, 'posted');
  assertEqual(c1.entry.type, 'expense');
  assertEqual(c1.entry.category, 'food_mess');
  assertEqual(c1.entry.bucket, 'cash');
  assertEqual(c1.entry.amountPaise, 25000);
  assertEqual(c1.entry.effectiveDate, '2026-12-20', 'Closed-period overdue posts on actual confirmation date');
  assertEqual(c1.entry.periodKey, '2026-12-01', 'Closed-period overdue posts into active period');
  assertEqual(c1.occurrence.ledgerEntryId, c1.entry.id);
  assertEqual(c1.rule.nextDueDate, '2026-12-05', 'Advanced exactly one weekly interval');
  assertEqual(store.getBalances().cash, 25000);

  // Next pending for same rule is now Dec 5 -> skip it!
  let pending = selectPendingRecurringOccurrences(store.getState(), today);
  assertEqual(pending.length, 1);
  assertEqual(pending[0].scheduledDate, '2026-12-05');

  const safeBeforeSkip = JSON.stringify(computeSafeToSpend(store.getState(), today));
  const ledgerLenBeforeSkip = store.getState().ledger.length;
  const s2 = await store.skipRecurringOccurrence(closedWeekly.id, '2026-12-05');
  assertEqual(mutationNotifications, 2, 'Skip must run inside ONE commitMutation');
  assertEqual(s2.occurrence.status, 'skipped');
  assertEqual(s2.occurrence.ledgerEntryId, null);
  assertEqual(s2.rule.nextDueDate, '2026-12-12');
  assertEqual(store.getState().ledger.length, ledgerLenBeforeSkip, 'Skip creates no ledger entry');
  assertEqual(store.getBalances().cash, 25000, 'Skip leaves wallet balances untouched');
  assertEqual(
    JSON.stringify(computeSafeToSpend(store.getState(), today)),
    safeBeforeSkip,
    'Skip leaves Safe-to-Spend untouched'
  );

  // Confirm Dec 12 and skip Dec 19 sequentially -> caught up cleanly
  await store.confirmRecurringOccurrence(closedWeekly.id, '2026-12-12');
  await store.skipRecurringOccurrence(closedWeekly.id, '2026-12-19');
  assertEqual(store.getState().recurringRules[0].nextDueDate, '2026-12-26');
  assertEqual(selectPendingRecurringOccurrences(store.getState(), today).length, 0);
  unsub();

  // 2. Income & Allowance rule confirmations create exact ledger types + affect balances/Safe-to-Spend via ledger
  const incRule = store.addRecurringRule({
    id: 'rec_inc_tutor',
    title: 'Tutoring Income',
    kind: 'income',
    frequency: 'monthly',
    startDate: '2026-12-20',
    amountPaise: 80000,
    bucket: 'upi',
    source: 'freelance',
  });
  const allowRule = store.addRecurringRule({
    id: 'rec_allow_home',
    title: 'Pocket Allowance',
    kind: 'allowance',
    frequency: 'monthly',
    startDate: '2026-12-20',
    amountPaise: 120000,
    bucket: 'upi',
    source: 'gift',
  });

  const cInc = await store.confirmRecurringOccurrence(incRule.id, '2026-12-20');
  assertEqual(cInc.entry.type, 'income');
  assertEqual(cInc.entry.source, 'freelance');
  assertEqual(cInc.entry.category, undefined);

  const cAllow = await store.confirmRecurringOccurrence(allowRule.id, '2026-12-20');
  assertEqual(cAllow.entry.type, 'allowance');
  assertEqual(cAllow.entry.source, undefined);
  assertEqual(cAllow.entry.category, undefined);

  assertEqual(
    store.getBalances().upi,
    200000 + 80000 + 120000,
    'Balances match opening + ledger income + ledger allowance'
  );
  const safeAfter = computeSafeToSpend(store.getState(), today);
  assertEqual(safeAfter.unpaidFixedPaise, baselineUnpaidFixed, 'Fixed bills reservation remains completely isolated');

  // 3. Monthly 31st sequential recovery (Jan 31 -> Feb 28 -> Mar 31) via store confirm & skip
  let simToday = '2027-04-05';
  const m31Store = createStore({ storage: createMemoryStorage(), getToday: () => simToday });
  m31Store.init();
  m31Store.completeOnboarding({
    onboardingDate: '2026-01-01',
    cycleStartDay: 1,
    openingUpiPaise: 500000,
  });
  m31Store.syncPeriodsToDate(simToday);
  const m31 = m31Store.addRecurringRule({
    id: 'rec_m31',
    title: 'Month-End Plan',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-01-31',
    amountPaise: 10000,
    bucket: 'upi',
    category: 'utilities_recharge',
  });
  const rJan = await m31Store.confirmRecurringOccurrence(m31.id, '2026-01-31');
  assertEqual(rJan.rule.nextDueDate, '2026-02-28');
  const rFeb = await m31Store.skipRecurringOccurrence(m31.id, '2026-02-28');
  assertEqual(rFeb.rule.nextDueDate, '2026-03-31', 'Monthly 31st anchor day recovered after Feb 28');
  const rMar = await m31Store.confirmRecurringOccurrence(m31.id, '2026-03-31');
  assertEqual(rMar.rule.nextDueDate, '2026-04-30');

  // 4. Yearly leap-year progression (2024-02-29 -> 2025-02-28 -> ... -> 2028-02-29) via skip
  let leapToday = '2028-03-01';
  const leapStore = createStore({ storage: createMemoryStorage(), getToday: () => leapToday });
  leapStore.init();
  leapStore.completeOnboarding({
    onboardingDate: '2028-01-01',
    cycleStartDay: 1,
    openingUpiPaise: 100000,
  });
  leapStore.syncPeriodsToDate(leapToday);
  const leapRule = leapStore.addRecurringRule({
    id: 'rec_leap',
    title: 'Leap Insurance',
    kind: 'expense',
    frequency: 'yearly',
    startDate: '2024-02-29',
    amountPaise: 25000,
    bucket: 'upi',
    category: 'other',
  });
  assertEqual((await leapStore.skipRecurringOccurrence(leapRule.id, '2024-02-29')).rule.nextDueDate, '2025-02-28');
  assertEqual((await leapStore.skipRecurringOccurrence(leapRule.id, '2025-02-28')).rule.nextDueDate, '2026-02-28');
  assertEqual((await leapStore.skipRecurringOccurrence(leapRule.id, '2026-02-28')).rule.nextDueDate, '2027-02-28');
  assertEqual((await leapStore.confirmRecurringOccurrence(leapRule.id, '2027-02-28')).rule.nextDueDate, '2028-02-29');
  assertEqual((await leapStore.confirmRecurringOccurrence(leapRule.id, '2028-02-29')).rule.nextDueDate, '2029-02-28');
});

test('recurring Phase 3A: rejections, rule lifecycle survival, persistence failure rollback, and multi-tab / Web Locks coordination', async () => {
  // 1. Pre-onboarding & error rejections
  const unonboarded = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-04' });
  unonboarded.init();
  await assertRejects(() => unonboarded.confirmRecurringOccurrence('rec_1', '2026-12-04'));
  await assertRejects(() => unonboarded.skipRecurringOccurrence('rec_1', '2026-12-04'));

  const sharedStorage = createMemoryStorage();
  let today = '2026-12-04';
  const tabA = createStore({ storage: sharedStorage, getToday: () => today });
  tabA.init();
  tabA.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 100000,
    openingUpiPaise: 100000,
  });

  const activeDue = tabA.addRecurringRule({
    id: 'rec_due',
    title: 'Coffee Pass',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 12000,
    bucket: 'upi',
    category: 'chai_snacks',
  });
  const pausedDue = tabA.addRecurringRule({
    id: 'rec_paused',
    title: 'Paused Meal',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 10000,
    bucket: 'cash',
    category: 'food_mess',
    status: 'paused',
  });
  const futureDue = tabA.addRecurringRule({
    id: 'rec_future',
    title: 'Future Pass',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-20',
    amountPaise: 15000,
    bucket: 'upi',
    category: 'travel',
  });

  // Tab B initialized on the same storage BEFORE Tab A processes occurrences
  const tabB = createStore({ storage: sharedStorage, getToday: () => today });
  tabB.init();

  await assertRejects(() => tabA.confirmRecurringOccurrence('missing_rule', '2026-12-01'), 'Unknown rule');
  await assertRejects(() => tabA.confirmRecurringOccurrence(pausedDue.id, '2026-12-01'), 'Paused confirm rejected');
  await assertRejects(() => tabA.skipRecurringOccurrence(pausedDue.id, '2026-12-01'), 'Paused skip rejected');
  await assertRejects(() => tabA.confirmRecurringOccurrence(futureDue.id, '2026-12-20'), 'Future confirm rejected');
  await assertRejects(() => tabA.skipRecurringOccurrence(futureDue.id, '2026-12-20'), 'Future skip rejected');
  await assertRejects(() => tabA.confirmRecurringOccurrence(activeDue.id, '2026-12-02'), 'Mismatched scheduledDate rejected');

  // Confirm once cleanly
  const firstConfirm = await tabA.confirmRecurringOccurrence(activeDue.id, '2026-12-01');
  await assertRejects(
    () => tabA.confirmRecurringOccurrence(activeDue.id, '2026-12-01'),
    'Duplicate confirm on same tab must reject'
  );
  await assertRejects(
    () => tabA.skipRecurringOccurrence(activeDue.id, '2026-12-01'),
    'Skip after confirm for same occurrence must reject'
  );

  // Stale Tab B attempts repeated confirm/skip -> detects persisted write from Tab A, rejects duplicate, preserves Tab A!
  await assertRejects(
    () => tabB.confirmRecurringOccurrence(activeDue.id, '2026-12-01'),
    'Stale second tab must reject already-confirmed occurrence without duplicating ledger'
  );
  await assertRejects(
    () => tabB.skipRecurringOccurrence(activeDue.id, '2026-12-01'),
    'Stale second tab must reject skipping already-confirmed occurrence'
  );
  assertEqual(
    tabB.getState().ledger.filter((e) => e.id === firstConfirm.entry.id).length,
    1,
    'Multi-tab retries must leave exactly one deterministic ledger entry'
  );
  assertEqual(tabB.getBalances().upi, 100000 - 12000);

  // Pre-existing ledger ID collision check even if nextDueDate aligns (handcrafted storage state)
  const preCollideStorage = createMemoryStorage();
  const collideStore = createStore({ storage: preCollideStorage, getToday: () => today });
  collideStore.init();
  collideStore.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 50000 });
  const cRule = collideStore.addRecurringRule({
    id: 'rec_col',
    title: 'Collide Check',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 5000,
    bucket: 'upi',
    category: 'other',
  });
  const hackedState = collideStore.getState();
  hackedState.ledger.push({
    id: buildDeterministicRecurringLedgerEntryId(cRule.id, '2026-12-01'),
    type: 'expense',
    bucket: 'upi',
    category: 'other',
    amountPaise: 5000,
    effectiveDate: '2026-12-01',
    periodKey: '2026-12-01',
    note: 'Pre-existing collision',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
  });
  preCollideStorage.setItem('budget_manager_state_v1', JSON.stringify(hackedState));
  collideStore.reloadFromStorage();
  await assertRejects(
    () => collideStore.confirmRecurringOccurrence(cRule.id, '2026-12-01'),
    'Pre-existing deterministic ledger entry ID must fail collision check before insert'
  );
  assertEqual(collideStore.getState().ledger.filter((e) => e.id === buildDeterministicRecurringLedgerEntryId(cRule.id, '2026-12-01')).length, 1);

  // Skip then reject duplicate skip and cross-confirm (advance simulated day to Dec 8 when nextDueDate becomes due)
  today = '2026-12-08';
  await tabA.skipRecurringOccurrence(activeDue.id, '2026-12-08');
  await assertRejects(() => tabA.skipRecurringOccurrence(activeDue.id, '2026-12-08'), 'Duplicate skip must reject');
  await assertRejects(() => tabA.confirmRecurringOccurrence(activeDue.id, '2026-12-08'), 'Confirm after skip must reject');

  // Historical occurrences & ledger entries survive rule edit, pause, and deletion
  tabA.updateRecurringRule(activeDue.id, { title: 'Edited Coffee', amountPaise: 99900 });
  tabA.pauseRecurringRule(activeDue.id);
  tabA.deleteRecurringRule(activeDue.id);
  const afterDeleteState = tabA.getState();
  assertEqual(afterDeleteState.recurringRules.some((r) => r.id === activeDue.id), false);
  const historyForDeleted = selectRecurringOccurrencesHistory(afterDeleteState, { ruleId: activeDue.id });
  assertEqual(historyForDeleted.length, 2, 'Posted and skipped occurrences must survive rule edit/pause/delete');
  assert(
    afterDeleteState.ledger.some((e) => e.id === firstConfirm.entry.id && e.amountPaise === 12000),
    'Historical ledger entry must remain unrewritten after rule deletion'
  );
  validateStateInvariants(afterDeleteState, { today });
});

test('recurring Phase 3A concurrency hardening: global Web Lock, public API guard, unavailable lock policy, persistence rollback, and cross-tab races', async () => {
  const today = '2026-12-08';

  function createInstrumentedLockManager() {
    let queue = Promise.resolve();
    let activeCount = 0;
    let maxConcurrent = 0;
    const lockNames = [];
    return {
      lockNames,
      getActiveCount: () => activeCount,
      getMaxConcurrent: () => maxConcurrent,
      request(name, callback) {
        lockNames.push(name);
        const run = queue.then(async () => {
          activeCount += 1;
          if (activeCount > maxConcurrent) maxConcurrent = activeCount;
          try {
            return await callback({ name, mode: 'exclusive' });
          } finally {
            activeCount -= 1;
          }
        });
        queue = run.catch(() => {});
        return run;
      },
    };
  }

  // 1. Public store API must not expose unlocked bypass methods; confirm & skip must go through shared lock
  const apiStore = createStore({ storage: createMemoryStorage(), getToday: () => today, locks: createInstrumentedLockManager() });
  assertEqual(typeof apiStore.confirmRecurringOccurrence, 'function');
  assertEqual(typeof apiStore.skipRecurringOccurrence, 'function');
  assertEqual(apiStore.confirmRecurringOccurrenceWithLock, undefined, 'Must not expose unlocked/alternate *WithLock bypass API');
  assertEqual(apiStore.skipRecurringOccurrenceWithLock, undefined, 'Must not expose unlocked/alternate *WithLock bypass API');

  // 2. When Web Locks are unavailable, recurring confirmation and skipping must be disabled with clear error
  const unavailableStorage = createMemoryStorage();
  const unavailableStore = createStore({
    storage: unavailableStorage,
    getToday: () => today,
    locks: null,
  });
  unavailableStore.init();
  unavailableStore.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 100000,
  });
  const unavailRule = unavailableStore.addRecurringRule({
    id: 'rec_unavail',
    title: 'Disabled Without Locks',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 10000,
    bucket: 'upi',
    category: 'other',
  });
  const capsNoLock = unavailableStore.getRecurringCoordinationCapabilities();
  assertEqual(capsNoLock.webLocksSupported, false);
  assertEqual(capsNoLock.recurringProcessingEnabled, false);
  assertEqual(capsNoLock.localStorageAtomicCAS, false);
  assertEqual(capsNoLock.lockName, RECURRING_STATE_LOCK_NAME);

  const snapshotBeforeDisabled = JSON.stringify(unavailableStore.getState());
  let confirmErr = null;
  try {
    await unavailableStore.confirmRecurringOccurrence(unavailRule.id, '2026-12-01');
  } catch (err) {
    confirmErr = err;
  }
  assert(confirmErr && /Web Locks API is unavailable/i.test(confirmErr.message), 'Confirm must fail clearly without Web Locks');

  let skipErr = null;
  try {
    await unavailableStore.skipRecurringOccurrence(unavailRule.id, '2026-12-01');
  } catch (err) {
    skipErr = err;
  }
  assert(skipErr && /Web Locks API is unavailable/i.test(skipErr.message), 'Skip must fail clearly without Web Locks');
  assertEqual(JSON.stringify(unavailableStore.getState()), snapshotBeforeDisabled, 'Rejected calls must leave state unchanged');

  // Invalid locks configuration fails loudly instead of falling back silently
  const badLockStore = createStore({ storage: createMemoryStorage(), getToday: () => today, locks: {} });
  assertThrows(() => badLockStore.getRecurringCoordinationCapabilities(), 'Invalid locks object must fail loudly');

  // 3. Two tabs confirming the SAME rule simultaneously -> global lock serializes; only 1 succeeds
  const sameRuleStorage = createMemoryStorage();
  const sameRuleLocks = createInstrumentedLockManager();
  const sameTab1 = createStore({ storage: sameRuleStorage, getToday: () => today, locks: sameRuleLocks });
  sameTab1.init();
  sameTab1.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 100000 });
  const rSame = sameTab1.addRecurringRule({
    id: 'rec_same',
    title: 'Shared Lock Same Rule',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 10000,
    bucket: 'upi',
    category: 'travel',
  });
  const sameTab2 = createStore({ storage: sameRuleStorage, getToday: () => today, locks: sameRuleLocks });
  sameTab2.init();

  const sameSettled = await Promise.allSettled([
    sameTab1.confirmRecurringOccurrence(rSame.id, '2026-12-01'),
    sameTab2.confirmRecurringOccurrence(rSame.id, '2026-12-01'),
  ]);
  assertEqual(sameSettled.filter((r) => r.status === 'fulfilled').length, 1);
  assertEqual(sameSettled.filter((r) => r.status === 'rejected').length, 1);
  assertEqual(sameRuleLocks.lockNames.length, 2);
  assert(sameRuleLocks.lockNames.every((n) => n === RECURRING_STATE_LOCK_NAME), 'Must always use single shared global lock name');
  assertEqual(sameRuleLocks.getMaxConcurrent(), 1);
  assertEqual(sameTab1.getState().ledger.filter((e) => e.recurringRuleId === rSame.id).length, 1);

  // 4. Two tabs processing DIFFERENT rules simultaneously -> serialized behind ONE global lock, zero lost writes
  const diffRuleStorage = createMemoryStorage();
  const diffRuleLocks = createInstrumentedLockManager();
  const diffTab1 = createStore({ storage: diffRuleStorage, getToday: () => today, locks: diffRuleLocks });
  diffTab1.init();
  diffTab1.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 80000,
    openingUpiPaise: 100000,
  });
  const ruleA = diffTab1.addRecurringRule({
    id: 'rec_diff_a',
    title: 'Rule Alpha Expense',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 15000,
    bucket: 'cash',
    category: 'food_mess',
  });
  const ruleB = diffTab1.addRecurringRule({
    id: 'rec_diff_b',
    title: 'Rule Beta Income',
    kind: 'income',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 45000,
    bucket: 'upi',
    source: 'freelance',
  });
  const ruleC = diffTab1.addRecurringRule({
    id: 'rec_diff_c',
    title: 'Rule Gamma Skip',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 5000,
    bucket: 'upi',
    category: 'other',
  });
  const diffTab2 = createStore({ storage: diffRuleStorage, getToday: () => today, locks: diffRuleLocks });
  diffTab2.init();

  const [resA, resB, resC] = await Promise.all([
    diffTab1.confirmRecurringOccurrence(ruleA.id, '2026-12-01'),
    diffTab2.confirmRecurringOccurrence(ruleB.id, '2026-12-01'),
    diffTab1.skipRecurringOccurrence(ruleC.id, '2026-12-01'),
  ]);
  assertEqual(resA.occurrence.status, 'posted');
  assertEqual(resB.occurrence.status, 'posted');
  assertEqual(resC.occurrence.status, 'skipped');
  assertEqual(diffRuleLocks.getMaxConcurrent(), 1, 'Different recurring rules must never write concurrently');
  assert(
    diffRuleLocks.lockNames.every((n) => n === RECURRING_STATE_LOCK_NAME),
    'All tabs and rules must share one global lock name'
  );

  // Verify reloaded state from storage contains EVERY occurrence & ledger entry with zero overwrites
  const diffVerifier = createStore({ storage: diffRuleStorage, getToday: () => today, locks: diffRuleLocks });
  diffVerifier.init();
  assertEqual(diffVerifier.getState().recurringOccurrences.length, 3);
  assert(diffVerifier.getState().ledger.some((e) => e.id === resA.entry.id));
  assert(diffVerifier.getState().ledger.some((e) => e.id === resB.entry.id));
  assertEqual(diffVerifier.getBalances().cash, 80000 - 15000);
  assertEqual(diffVerifier.getBalances().upi, 100000 + 45000);

  // 5. Confirm and skip racing across tabs (both confirm-first & skip-first races)
  const raceStorage = createMemoryStorage();
  const raceLocks = createInstrumentedLockManager();
  const raceTab1 = createStore({ storage: raceStorage, getToday: () => today, locks: raceLocks });
  raceTab1.init();
  raceTab1.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 90000 });
  const rConfirmFirst = raceTab1.addRecurringRule({
    id: 'rec_race_cf',
    title: 'Race Confirm vs Skip',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 12000,
    bucket: 'upi',
    category: 'subscriptions',
  });
  const rSkipFirst = raceTab1.addRecurringRule({
    id: 'rec_race_sf',
    title: 'Race Skip vs Confirm',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 20000,
    bucket: 'upi',
    category: 'subscriptions',
  });
  const raceTab2 = createStore({ storage: raceStorage, getToday: () => today, locks: raceLocks });
  raceTab2.init();

  const [cf1, cf2] = await Promise.allSettled([
    raceTab1.confirmRecurringOccurrence(rConfirmFirst.id, '2026-12-01'),
    raceTab2.skipRecurringOccurrence(rConfirmFirst.id, '2026-12-01'),
  ]);
  assertEqual(cf1.status, 'fulfilled');
  assertEqual(cf2.status, 'rejected');

  const [sf1, sf2] = await Promise.allSettled([
    raceTab2.skipRecurringOccurrence(rSkipFirst.id, '2026-12-01'),
    raceTab1.confirmRecurringOccurrence(rSkipFirst.id, '2026-12-01'),
  ]);
  assertEqual(sf1.status, 'fulfilled');
  assertEqual(sf2.status, 'rejected');

  const raceFinal = raceTab1.getState();
  raceTab1.reloadFromStorage();
  assertEqual(raceTab1.getState().recurringOccurrences.length, 2);
  assertEqual(raceTab1.getState().ledger.filter((e) => e.recurringRuleId === rConfirmFirst.id).length, 1);
  assertEqual(raceTab1.getState().ledger.filter((e) => e.recurringRuleId === rSkipFirst.id).length, 0);
  assertEqual(raceTab1.getBalances().upi, 90000 - 12000);
  assert(raceFinal);

  // 6. Regular state mutation occurring while a recurring operation holds its lock
  const regRaceStorage = createMemoryStorage();
  let holdLockPromise = null;
  let onLockAcquired = null;
  let midReadInjectFn = null;

  const interceptedStorage = {
    get length() { return regRaceStorage.length; },
    clear() { regRaceStorage.clear(); },
    key(i) { return regRaceStorage.key(i); },
    getItem(k) {
      if (midReadInjectFn && k === 'budget_manager_state_v1') {
        midReadInjectFn();
      }
      return regRaceStorage.getItem(k);
    },
    removeItem(k) { regRaceStorage.removeItem(k); },
    setItem(k, v) { regRaceStorage.setItem(k, v); },
  };

  let barrierLocksActive = 0;
  const barrierLocks = {
    async request(name, callback) {
      assertEqual(name, RECURRING_STATE_LOCK_NAME);
      barrierLocksActive += 1;
      try {
        if (onLockAcquired) {
          const notifyAcquired = onLockAcquired;
          onLockAcquired = null;
          notifyAcquired();
        }
        if (holdLockPromise) {
          const waitFor = holdLockPromise;
          holdLockPromise = null;
          await waitFor;
        }
        return await callback({ name, mode: 'exclusive' });
      } finally {
        barrierLocksActive -= 1;
      }
    },
  };

  const regTab1 = createStore({ storage: interceptedStorage, getToday: () => today, locks: barrierLocks });
  regTab1.init();
  regTab1.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 100000,
    openingUpiPaise: 100000,
  });
  const rReg1 = regTab1.addRecurringRule({
    id: 'rec_reg_1',
    title: 'Recurring With Concurrent Regular 1',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 10000,
    bucket: 'cash',
    category: 'travel',
  });
  const rReg2 = regTab1.addRecurringRule({
    id: 'rec_reg_2',
    title: 'Recurring With Concurrent Regular 2',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 20000,
    bucket: 'upi',
    category: 'subscriptions',
  });
  const regTab2 = createStore({ storage: interceptedStorage, getToday: () => today, locks: barrierLocks });
  regTab2.init();

  // 6a: Same-store re-entrant synchronous mutation while critical section executes must reject,
  // AND another tab committing a regular mutation while the recurring lock is actively held is preserved!
  let reentrantThrew = false;
  const unsubCheck = regTab1.subscribe((_state, meta) => {
    if (meta?.reason === 'reload' && barrierLocksActive === 1) {
      try {
        regTab1.addEntry({ type: 'expense', bucket: 'cash', category: 'other', amountPaise: 100 });
      } catch {
        reentrantThrew = true;
      }
    }
  });

  let releaseHold;
  holdLockPromise = new Promise((resolve) => {
    releaseHold = resolve;
  });
  let notifyAcquiredResolve;
  const lockIsHeld = new Promise((resolve) => {
    notifyAcquiredResolve = resolve;
  });
  onLockAcquired = notifyAcquiredResolve;

  const pendingConfirm1 = regTab1.confirmRecurringOccurrence(rReg1.id, '2026-12-01');
  await lockIsHeld;
  assertEqual(barrierLocksActive, 1, 'Lock must be actively held');

  const regularTxA = regTab2.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'food_mess',
    amountPaise: 5000,
    effectiveDate: today,
    note: 'Concurrent regular while lock held',
  }).entry;
  releaseHold();

  const regConfirm1 = await pendingConfirm1;
  unsubCheck();
  assertEqual(reentrantThrew, true, 'Re-entrant synchronous mutation on lock-holding store must be rejected');
  assert(regTab1.getState().ledger.some((e) => e.id === regularTxA.id), 'Regular tx must survive locked recurring confirm');
  assert(regTab1.getState().ledger.some((e) => e.id === regConfirm1.entry.id), 'Recurring tx must be recorded');

  // 6b: Mid-commit storage interleave (regular mutation committed right before pre-write storage verification)
  // triggers CONCURRENT_STORAGE_WRITE detection and retries inside the global lock so neither write is lost!
  let regularTxB = null;
  let midReadCalls = 0;
  let inInjectedTx = false;
  midReadInjectFn = () => {
    if (inInjectedTx) return;
    midReadCalls += 1;
    // Call 1: runWithGlobalRecurringLock sync, Call 2: commitMutation sync, Call 3: pre-write conflict check
    if (midReadCalls === 3) {
      inInjectedTx = true;
      try {
        regularTxB = regTab2.logTransaction({
          type: 'expense',
          bucket: 'upi',
          category: 'groceries',
          amountPaise: 7000,
          effectiveDate: today,
          note: 'Mid-commit interleaved regular tx',
        }).entry;
      } finally {
        midReadInjectFn = null;
        inInjectedTx = false;
      }
    }
  };
  const regConfirm2 = await regTab1.confirmRecurringOccurrence(rReg2.id, '2026-12-01');
  assert(regularTxB !== null, 'Mid-commit regular tx executed right before pre-write check');

  // 6c: Stale Tab 2 executes regular mutation AFTER Tab 1 released lock -> Tab 2 syncs recurring commits cleanly!
  const regularTxC = regTab2.logTransaction({
    type: 'income',
    bucket: 'upi',
    source: 'cashback',
    amountPaise: 3000,
    effectiveDate: today,
    note: 'Post-lock regular income on stale tab',
  }).entry;

  const finalVerify = createStore({ storage: interceptedStorage, getToday: () => today, locks: barrierLocks });
  finalVerify.init();
  const finalState = finalVerify.getState();
  assert(finalState.ledger.some((e) => e.id === regularTxA.id), 'Tx A preserved');
  assert(finalState.ledger.some((e) => e.id === regularTxB.id), 'Mid-commit Tx B preserved');
  assert(finalState.ledger.some((e) => e.id === regularTxC.id), 'Post-lock Tx C preserved');
  assert(finalState.ledger.some((e) => e.id === regConfirm1.entry.id), 'Recurring 1 preserved');
  assert(finalState.ledger.some((e) => e.id === regConfirm2.entry.id), 'Recurring 2 preserved');
  assertEqual(finalState.recurringOccurrences.length, 2, 'Both recurring occurrences preserved');
  assertEqual(finalVerify.getBalances().cash, 100000 - 5000 - 10000);
  assertEqual(finalVerify.getBalances().upi, 100000 - 7000 - 20000 + 3000);

  // 7. Persistence failure while holding the lock rolls back cleanly AND releases lock for subsequent calls
  const backing = createMemoryStorage();
  const failLocks = createInstrumentedLockManager();
  let failWrites = false;
  const flakyStorage = {
    get length() { return backing.length; },
    clear() { backing.clear(); },
    key(i) { return backing.key(i); },
    getItem(k) { return backing.getItem(k); },
    removeItem(k) { backing.removeItem(k); },
    setItem(k, v) {
      if (failWrites && k === 'budget_manager_state_v1') {
        throw new Error('Simulated QuotaExceededError');
      }
      backing.setItem(k, v);
    },
  };
  const flakyStore = createStore({ storage: flakyStorage, getToday: () => today, locks: failLocks });
  flakyStore.init();
  flakyStore.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingCashPaise: 40000 });
  const fRule = flakyStore.addRecurringRule({
    id: 'rec_flaky',
    title: 'Flaky Check',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 5000,
    bucket: 'cash',
    category: 'other',
  });
  const snapshotBeforeFail = JSON.stringify(flakyStore.getState());
  failWrites = true;
  await assertRejects(() => flakyStore.confirmRecurringOccurrence(fRule.id, '2026-12-01'));
  assertEqual(failLocks.getActiveCount(), 0, 'Lock must be released on confirm persistence failure');
  await assertRejects(() => flakyStore.skipRecurringOccurrence(fRule.id, '2026-12-01'));
  assertEqual(failLocks.getActiveCount(), 0, 'Lock must be released on skip persistence failure');
  assertEqual(JSON.stringify(flakyStore.getState()), snapshotBeforeFail, 'Failed write must leave memory state unchanged');

  failWrites = false;
  flakyStore.reloadFromStorage();
  assertEqual(JSON.stringify(flakyStore.getState()), snapshotBeforeFail, 'Failed write must leave persisted state unchanged');
  // Subsequent confirm succeeds cleanly using the released lock
  const recoveredConfirm = await flakyStore.confirmRecurringOccurrence(fRule.id, '2026-12-01');
  assertEqual(recoveredConfirm.occurrence.status, 'posted');
  assertEqual(flakyStore.getBalances().cash, 35000);

  // 8. Exercise real browser navigator.locks across different rules AND same rule concurrently when supported
  if (typeof navigator !== 'undefined' && navigator?.locks && typeof navigator.locks.request === 'function') {
    const nativeShared = createMemoryStorage();
    const nativeTab1 = createStore({ storage: nativeShared, getToday: () => today });
    nativeTab1.init();
    assertEqual(nativeTab1.getRecurringCoordinationCapabilities().webLocksSupported, true);
    assertEqual(nativeTab1.getRecurringCoordinationCapabilities().recurringProcessingEnabled, true);
    nativeTab1.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 50000 });
    const nativeRule1 = nativeTab1.addRecurringRule({
      id: 'rec_native_1',
      title: 'Native Lock Rule 1',
      kind: 'expense',
      frequency: 'weekly',
      startDate: '2026-12-01',
      amountPaise: 7500,
      bucket: 'upi',
      category: 'other',
    });
    const nativeRule2 = nativeTab1.addRecurringRule({
      id: 'rec_native_2',
      title: 'Native Lock Rule 2',
      kind: 'income',
      frequency: 'weekly',
      startDate: '2026-12-01',
      amountPaise: 25000,
      bucket: 'upi',
      source: 'gift',
    });
    const nativeTab2 = createStore({ storage: nativeShared, getToday: () => today });
    nativeTab2.init();

    const sameNativeResults = await Promise.allSettled([
      nativeTab1.confirmRecurringOccurrence(nativeRule1.id, '2026-12-01'),
      nativeTab2.confirmRecurringOccurrence(nativeRule1.id, '2026-12-01'),
    ]);
    assertEqual(sameNativeResults.filter((r) => r.status === 'fulfilled').length, 1);
    assertEqual(sameNativeResults.filter((r) => r.status === 'rejected').length, 1);

    const diffNativeResults = await Promise.all([
      nativeTab1.confirmRecurringOccurrence(nativeRule2.id, '2026-12-01'),
      nativeTab2.skipRecurringOccurrence(nativeRule1.id, '2026-12-08'),
    ]);
    assertEqual(diffNativeResults[0].occurrence.status, 'posted');
    assertEqual(diffNativeResults[1].occurrence.status, 'skipped');
    nativeTab1.reloadFromStorage();
    assertEqual(nativeTab1.getState().recurringOccurrences.length, 3);
    assertEqual(nativeTab1.getBalances().upi, 50000 - 7500 + 25000);
  }
});

// --- 27. Recurring Transactions Phase 3B: Dashboard & Settings UI ---
function mountUiTestHarness(store) {
  const host = document.createElement('div');
  host.innerHTML = `
    <header class="app-header"><div class="app-header__inner"><nav id="top-nav"></nav></div></header>
    <main id="app-main" class="app-main"></main>
    <nav id="bottom-nav" class="bottom-nav"></nav>
    <div id="modal-root"></div>
    <div id="toast-region" class="toast-region"></div>
  `;
  const savedBody = Array.from(document.body.childNodes);
  const savedTheme = document.documentElement.dataset.theme;
  const savedThemePref = document.documentElement.dataset.themePreference;
  document.body.textContent = '';
  document.body.appendChild(host);
  const app = mountApp({ store });
  return {
    host,
    app,
    cleanup() {
      app.destroy?.();
      if (savedTheme === undefined) {
        delete document.documentElement.dataset.theme;
      } else {
        document.documentElement.dataset.theme = savedTheme;
      }
      if (savedThemePref === undefined) {
        delete document.documentElement.dataset.themePreference;
      } else {
        document.documentElement.dataset.themePreference = savedThemePref;
      }
      document.body.textContent = '';
      for (const node of savedBody) document.body.appendChild(node);
    },
  };
}

async function flushUiMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

test('recurring Phase 3B UI: Settings rule creation, editing with schedule/anchor preservation, expense/income forms, pause/resume, and delete confirmation', () => {
  if (typeof document === 'undefined') return;

  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-05' });
  const { app, cleanup } = mountUiTestHarness(store);

  try {
    store.completeOnboarding({
      onboardingDate: '2026-12-01',
      cycleStartDay: 1,
      openingCashPaise: 50000,
      openingUpiPaise: 150000,
    });
    app.navigate('settings');

    const recCard = () => document.querySelector('.recurring-settings-card');
    assert(recCard(), 'Recurring Transactions card must render in Settings');
    assert(recCard().textContent.includes('No recurring rules configured yet.'));

    // Open Create form
    const addBtn = Array.from(recCard().querySelectorAll('button')).find((b) => b.textContent.includes('+ Add Rule'));
    addBtn.click();

    // Validation error on blank submit leaves state unchanged
    const createForm = recCard().querySelector('.recurring-form');
    assert(createForm, 'Recurring rule creation form should open');
    createForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    const errEl = createForm.querySelector('.form-error');
    assertEqual(errEl.hidden, false, 'Empty submission must display validation error');
    assertEqual(store.getState().recurringRules.length, 0);

    // Accessibility check: every label[for] maps cleanly to a control
    for (const label of createForm.querySelectorAll('label[for]')) {
      assert(document.getElementById(label.getAttribute('for')), `Missing control for label ${label.getAttribute('for')}`);
    }

    // Create Expense rule anchored on Jan 31
    document.getElementById('rec-create-title').value = 'Hostel Wi-Fi';
    document.getElementById('rec-create-kind').value = 'expense';
    document.getElementById('rec-create-kind').dispatchEvent(new Event('change', { bubbles: true }));
    assertEqual(document.getElementById('rec-create-category').disabled, false);
    assertEqual(document.getElementById('rec-create-source').disabled, true);

    document.getElementById('rec-create-amount').value = '499';
    document.getElementById('rec-create-frequency').value = 'monthly';
    document.getElementById('rec-create-start').value = '2026-01-31';
    document.getElementById('rec-create-start').dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('rec-create-bucket').value = 'upi';
    document.getElementById('rec-create-category').value = 'utilities_recharge';
    createForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    assertEqual(store.getState().recurringRules.length, 1);
    const wifiRule = store.getState().recurringRules[0];
    assertEqual(wifiRule.title, 'Hostel Wi-Fi');
    assertEqual(wifiRule.kind, 'expense');
    assertEqual(wifiRule.anchorDay, 31);
    assertEqual(wifiRule.category, 'utilities_recharge');
    assertEqual(wifiRule.source, null);

    // Open form again & create Income rule -> category hides/disables and source shows/enables
    Array.from(recCard().querySelectorAll('button')).find((b) => b.textContent.includes('+ Add Rule')).click();
    const kindSel = document.getElementById('rec-create-kind');
    kindSel.value = 'income';
    kindSel.dispatchEvent(new Event('change', { bubbles: true }));
    assertEqual(document.getElementById('rec-create-category').disabled, true);
    assertEqual(document.getElementById('rec-create-source').disabled, false);

    document.getElementById('rec-create-title').value = 'Tutoring Stipend';
    document.getElementById('rec-create-amount').value = '2,500';
    document.getElementById('rec-create-frequency').value = 'weekly';
    document.getElementById('rec-create-start').value = '2026-12-08';
    document.getElementById('rec-create-bucket').value = 'cash';
    document.getElementById('rec-create-source').value = 'freelance';
    recCard().querySelector('.recurring-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    assertEqual(store.getState().recurringRules.length, 2);
    const stipendRule = store.getState().recurringRules[1];
    assertEqual(stipendRule.kind, 'income');
    assertEqual(stipendRule.source, 'freelance');
    assertEqual(stipendRule.category, null);
    assertEqual(stipendRule.amountPaise, 250000);

    // Edit Hostel Wi-Fi non-schedule fields -> must preserve anchorDay 31 and nextDueDate without resetting
    const wifiEditBtn = recCard().querySelector(`button[aria-label="Edit Hostel Wi-Fi"]`);
    wifiEditBtn.click();
    const editForm = recCard().querySelector('.recurring-form');
    document.getElementById(`rec-edit-${wifiRule.id}-title`).value = 'Fast Hostel Wi-Fi';
    document.getElementById(`rec-edit-${wifiRule.id}-amount`).value = '550';
    editForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    const editedWifi = store.getState().recurringRules.find((r) => r.id === wifiRule.id);
    assertEqual(editedWifi.title, 'Fast Hostel Wi-Fi');
    assertEqual(editedWifi.amountPaise, 55000);
    assertEqual(editedWifi.anchorDay, 31);
    assertEqual(editedWifi.nextDueDate, '2026-01-31');

    // Editing nextDueDate validates anchorDay cleanly (valid Feb 28 succeeds, invalid Feb 15 shows error)
    recCard().querySelector(`button[aria-label="Edit Fast Hostel Wi-Fi"]`).click();
    document.getElementById(`rec-edit-${wifiRule.id}-next-due`).value = '2026-02-15';
    recCard().querySelector('.recurring-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assertEqual(recCard().querySelector('.recurring-form .form-error').hidden, false, 'Invalid anchor-day nextDueDate edit must error');

    document.getElementById(`rec-edit-${wifiRule.id}-next-due`).value = '2026-02-28';
    recCard().querySelector('.recurring-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assertEqual(store.getState().recurringRules.find((r) => r.id === wifiRule.id).nextDueDate, '2026-02-28');

    // Pause and Resume actions
    recCard().querySelector(`button[aria-label="Pause Fast Hostel Wi-Fi"]`).click();
    assertEqual(store.getState().recurringRules.find((r) => r.id === wifiRule.id).status, 'paused');
    assert(recCard().textContent.includes('Paused'));

    recCard().querySelector(`button[aria-label="Resume Fast Hostel Wi-Fi"]`).click();
    assertEqual(store.getState().recurringRules.find((r) => r.id === wifiRule.id).status, 'active');

    // Delete with explicit confirmation (Cancel keeps rule, Confirm Delete removes rule)
    recCard().querySelector(`button[aria-label="Delete Tutoring Stipend"]`).click();
    const confirmBox = recCard().querySelector('.recurring-delete-confirm');
    assert(confirmBox, 'Delete confirmation box must appear instead of immediate deletion');
    assertEqual(store.getState().recurringRules.length, 2);

    Array.from(confirmBox.querySelectorAll('button')).find((b) => b.textContent === 'Cancel').click();
    assertEqual(recCard().querySelector('.recurring-delete-confirm'), null);
    assertEqual(store.getState().recurringRules.length, 2);

    recCard().querySelector(`button[aria-label="Delete Tutoring Stipend"]`).click();
    Array.from(recCard().querySelectorAll('.recurring-delete-confirm button'))
      .find((b) => b.textContent === 'Confirm Delete')
      .click();
    assertEqual(store.getState().recurringRules.length, 1);
  } finally {
    cleanup();
  }
});

test('recurring Phase 3B UI: Dashboard empty/due/overdue/upcoming rendering, Confirm & Skip actions, duplicate-click guard, and async error recovery', async () => {
  if (typeof document === 'undefined') return;

  const backing = createMemoryStorage();
  let failPrimaryWrite = false;
  const controlledStorage = {
    get length() { return backing.length; },
    clear() { backing.clear(); },
    key(i) { return backing.key(i); },
    getItem(k) { return backing.getItem(k); },
    removeItem(k) { backing.removeItem(k); },
    setItem(k, v) {
      if (failPrimaryWrite && k === 'budget_manager_state_v1') {
        throw new Error('Simulated storage write failure');
      }
      backing.setItem(k, v);
    },
  };

  let lockCalls = 0;
  let pendingBarrier = null;
  const deferredLocks = {
    async request(_name, cb) {
      lockCalls += 1;
      if (pendingBarrier) {
        const waitFor = pendingBarrier;
        pendingBarrier = null;
        await waitFor;
      }
      return await cb({ mode: 'exclusive' });
    },
  };

  const today = '2026-12-08';
  const store = createStore({
    storage: controlledStorage,
    getToday: () => today,
    locks: deferredLocks,
  });
  const { cleanup } = mountUiTestHarness(store);

  try {
    store.completeOnboarding({
      onboardingDate: '2026-12-01',
      cycleStartDay: 1,
      openingCashPaise: 60000,
      openingUpiPaise: 100000,
    });

    // Empty state before any recurring rules exist
    const recCardEmpty = document.querySelector('.recurring-card');
    assert(recCardEmpty, 'Dashboard Recurring Transactions card must render');
    assert(recCardEmpty.textContent.includes('No recurring transactions are due or upcoming'));

    // Add 1 overdue weekly expense (Dec 1 -> overdue 7d), 1 due-today income, 1 future monthly, 1 paused overdue
    const overdueRule = store.addRecurringRule({
      id: 'rec_tiffin',
      title: 'Weekly Tiffin',
      kind: 'expense',
      frequency: 'weekly',
      startDate: '2026-12-01',
      amountPaise: 15000,
      bucket: 'cash',
      category: 'food_mess',
    });
    const dueIncomeRule = store.addRecurringRule({
      id: 'rec_freelance',
      title: 'Project Payout',
      kind: 'income',
      frequency: 'monthly',
      startDate: '2026-12-08',
      amountPaise: 50000,
      bucket: 'upi',
      source: 'freelance',
    });
    store.addRecurringRule({
      id: 'rec_future_sub',
      title: 'Cloud Backup',
      kind: 'expense',
      frequency: 'monthly',
      startDate: '2026-12-20',
      amountPaise: 9900,
      bucket: 'upi',
      category: 'subscriptions',
    });
    store.addRecurringRule({
      id: 'rec_paused_due',
      title: 'Paused Laundry',
      kind: 'expense',
      frequency: 'weekly',
      startDate: '2026-12-01',
      amountPaise: 8000,
      bucket: 'cash',
      category: 'other',
      status: 'paused',
    });

    const card = () => document.querySelector('.recurring-card');
    assert(card().textContent.includes('1 Overdue'), 'Overdue count pill must render');
    assert(card().textContent.includes('Weekly Tiffin'), 'Due overdue rule visible');
    assert(card().textContent.includes('Overdue · 7d'), 'Overdue item clearly identified');
    assert(card().textContent.includes('Project Payout') && card().textContent.includes('Due today'));
    assert(card().textContent.includes('Cloud Backup') && card().textContent.includes('In 12d'), 'Upcoming item rendered via selector');
    assert(!card().textContent.includes('Paused Laundry'), 'Paused rule must stay hidden from pending & upcoming');

    // Upcoming rows must NOT render Confirm or Skip buttons
    const upcomingRow = card().querySelector(`.recurring-row--upcoming[data-rule-id="rec_future_sub"]`);
    assertEqual(upcomingRow.querySelectorAll('button').length, 0, 'Future occurrences cannot be processed');

    // Hold lock open to test duplicate-click prevention while Confirm is in-flight
    let releaseConfirmLock;
    pendingBarrier = new Promise((resolve) => {
      releaseConfirmLock = resolve;
    });
    const overdueRow = card().querySelector(`.recurring-row[data-rule-id="${overdueRule.id}"][data-scheduled-date="2026-12-01"]`);
    const confirmBtn = Array.from(overdueRow.querySelectorAll('button')).find((b) => b.textContent === 'Confirm');
    const skipBtn = Array.from(overdueRow.querySelectorAll('button')).find((b) => b.textContent === 'Skip');

    const lockCallsBeforeClick = lockCalls;
    confirmBtn.click();
    assertEqual(lockCalls, lockCallsBeforeClick + 1);

    // Controls disabled synchronously on the row while async Confirm runs; second click cannot double-fire
    const disabledRow = card().querySelector(`.recurring-row[data-rule-id="${overdueRule.id}"][data-scheduled-date="2026-12-01"]`);
    const disabledBtns = disabledRow.querySelectorAll('button');
    assertEqual(disabledBtns[0].disabled, true, 'Confirm button must disable while processing');
    assertEqual(disabledBtns[1].disabled, true, 'Skip button must disable while processing');
    assert(disabledBtns[0].textContent.includes('Confirming'));
    disabledBtns[0].click();
    assertEqual(lockCalls, lockCallsBeforeClick + 1, 'Duplicate click must not invoke store again');

    releaseConfirmLock();
    await flushUiMicrotasks();

    // Ledger entry created on today (2026-12-08) via store, Cash balance reduced, Tiffin advanced to Dec 8
    assertEqual(store.getBalances().cash, 60000 - 15000);
    const tiffinEntry = store.getState().ledger.find((e) => e.recurringRuleId === overdueRule.id);
    assertEqual(tiffinEntry.effectiveDate, '2026-12-08');
    assert(
      card().querySelector(`.recurring-row[data-rule-id="${overdueRule.id}"][data-scheduled-date="2026-12-08"]`),
      'After Dec 1 confirmed, next overdue/due Dec 8 occurrence becomes available'
    );

    // Skip Dec 8 Weekly Tiffin -> advances to Dec 15 (Upcoming) without modifying ledger or balances
    const ledgerCountBeforeSkip = store.getState().ledger.length;
    const tiffinDec8Row = card().querySelector(`.recurring-row[data-rule-id="${overdueRule.id}"][data-scheduled-date="2026-12-08"]`);
    Array.from(tiffinDec8Row.querySelectorAll('button')).find((b) => b.textContent === 'Skip').click();
    await flushUiMicrotasks();

    assertEqual(store.getState().ledger.length, ledgerCountBeforeSkip, 'Skip must not create a ledger entry');
    assertEqual(store.getBalances().cash, 45000);
    assert(
      card().querySelector(`.recurring-row--upcoming[data-rule-id="${overdueRule.id}"][data-scheduled-date="2026-12-15"]`),
      'Skipped weekly rule moves cleanly to upcoming Dec 15'
    );

    // Async error & recovery on Project Payout Confirm
    failPrimaryWrite = true;
    const payoutRow = card().querySelector(`.recurring-row[data-rule-id="${dueIncomeRule.id}"][data-scheduled-date="2026-12-08"]`);
    Array.from(payoutRow.querySelectorAll('button')).find((b) => b.textContent === 'Confirm').click();
    await flushUiMicrotasks();

    const alertEl = card().querySelector('.form-error[role="alert"]');
    assert(alertEl && alertEl.textContent.includes('Simulated storage write failure'), 'Async store error must display cleanly');
    const recoveredPayoutRow = card().querySelector(`.recurring-row[data-rule-id="${dueIncomeRule.id}"][data-scheduled-date="2026-12-08"]`);
    assertEqual(recoveredPayoutRow.querySelectorAll('button')[0].disabled, false, 'Controls must re-enable after async failure');

    // Retry cleanly after storage recovers
    failPrimaryWrite = false;
    Array.from(recoveredPayoutRow.querySelectorAll('button')).find((b) => b.textContent === 'Confirm').click();
    await flushUiMicrotasks();

    assertEqual(card().querySelector('.form-error[role="alert"]'), null, 'Error banner clears on recovery');
    assertEqual(store.getBalances().upi, 100000 + 50000);
    assertEqual(store.getState().recurringOccurrences.length, 3);
  } finally {
    cleanup();
  }
});

test('recurring Phase 3B UI: Web Locks unavailable state, deleted/paused occurrence history without invented fields, mobile layout & keyboard accessibility', async () => {
  if (typeof document === 'undefined') return;

  // 1. Web Locks unavailable disables Confirm & Skip with clear explanation and no bypass
  const noLockStore = createStore({
    storage: createMemoryStorage(),
    getToday: () => '2026-12-08',
    locks: null,
  });
  let harness = mountUiTestHarness(noLockStore);
  try {
    noLockStore.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingCashPaise: 50000 });
    noLockStore.addRecurringRule({
      id: 'rec_nolock_due',
      title: 'Blocked Tiffin',
      kind: 'expense',
      frequency: 'weekly',
      startDate: '2026-12-08',
      amountPaise: 12000,
      bucket: 'cash',
      category: 'food_mess',
    });

    const lockBanner = document.querySelector('.recurring-lock-notice');
    assert(lockBanner && lockBanner.textContent.includes('Web Locks'), 'Missing Web Locks notice must explain safe policy');
    const actionBtns = document.querySelectorAll('.recurring-row__actions button');
    assertEqual(actionBtns.length, 2);
    assertEqual(actionBtns[0].disabled, true, 'Confirm disabled without Web Locks');
    assertEqual(actionBtns[1].disabled, true, 'Skip disabled without Web Locks');
    actionBtns[0].click();
    actionBtns[1].click();
    await flushUiMicrotasks();
    assertEqual(noLockStore.getState().recurringOccurrences.length, 0);
    assertEqual(noLockStore.getBalances().cash, 50000);
  } finally {
    harness.cleanup();
  }

  // 2. Settings occurrence history across active, paused, and deleted rules + mobile 375px & keyboard accessibility
  const mockLocks = {
    async request(_name, cb) {
      return await cb({ mode: 'exclusive' });
    },
  };
  const store = createStore({
    storage: createMemoryStorage(),
    getToday: () => '2026-12-08',
    locks: mockLocks,
  });

  // Load real CSS for layout measurement at 375px mobile width
  const extraLinks = [];
  for (const href of ['../css/layout.css', '../css/components.css']) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    await new Promise((resolve) => {
      link.addEventListener('load', resolve, { once: true });
      link.addEventListener('error', resolve, { once: true });
      document.head.appendChild(link);
    });
    extraLinks.push(link);
  }

  harness = mountUiTestHarness(store);
  try {
    harness.host.style.width = '375px';
    harness.host.style.maxWidth = '375px';
    harness.host.style.overflowX = 'auto';

    store.completeOnboarding({
      onboardingDate: '2026-12-01',
      cycleStartDay: 1,
      openingCashPaise: 80000,
      openingUpiPaise: 120000,
    });
    const activePass = store.addRecurringRule({
      id: 'rec_hist_active',
      title: 'Monthly Metro Pass',
      kind: 'expense',
      frequency: 'monthly',
      startDate: '2026-12-01',
      amountPaise: 30000,
      bucket: 'upi',
      category: 'travel',
    });
    const pausedRule = store.addRecurringRule({
      id: 'rec_hist_paused',
      title: 'Paused Chai Plan',
      kind: 'expense',
      frequency: 'weekly',
      startDate: '2026-12-01',
      amountPaise: 5000,
      bucket: 'cash',
      category: 'chai_snacks',
    });
    const deletedPostedRule = store.addRecurringRule({
      id: 'rec_hist_deleted_posted',
      title: 'Secret Deleted Posted Rule',
      kind: 'expense',
      frequency: 'weekly',
      startDate: '2026-12-01',
      amountPaise: 12000,
      bucket: 'cash',
      category: 'other',
    });
    const deletedSkippedRule = store.addRecurringRule({
      id: 'rec_hist_deleted_skipped',
      title: 'Secret Deleted Skipped Rule',
      kind: 'income',
      frequency: 'weekly',
      startDate: '2026-12-01',
      amountPaise: 40000,
      bucket: 'upi',
      source: 'gift',
    });

    await store.confirmRecurringOccurrence(activePass.id, '2026-12-01');
    await store.skipRecurringOccurrence(pausedRule.id, '2026-12-01');
    store.pauseRecurringRule(pausedRule.id);

    await store.confirmRecurringOccurrence(deletedPostedRule.id, '2026-12-01');
    store.deleteRecurringRule(deletedPostedRule.id);

    await store.skipRecurringOccurrence(deletedSkippedRule.id, '2026-12-01');
    store.deleteRecurringRule(deletedSkippedRule.id);

    // Dashboard 375px check with due & upcoming items
    assert(
      harness.host.scrollWidth <= 375,
      `Dashboard mobile scrollWidth (${harness.host.scrollWidth}) must fit cleanly inside 375px`
    );

    // Navigate to Settings & check history + mobile 375px + Escape key accessibility
    harness.app.navigate('settings');
    const historyBlock = document.querySelector('.recurring-history-block');
    assert(historyBlock, 'Occurrence History block must render in Settings');
    const histRows = historyBlock.querySelectorAll('.recurring-history-row');
    assertEqual(histRows.length, 4, 'All 4 historical occurrences must remain visible');

    const activeHist = historyBlock.querySelector(`[data-rule-id="${activePass.id}"]`);
    assert(activeHist.textContent.includes('Monthly Metro Pass') && activeHist.textContent.includes('Posted'));
    assert(activeHist.textContent.includes('₹300'));

    const pausedHist = historyBlock.querySelector(`[data-rule-id="${pausedRule.id}"]`);
    assert(pausedHist.textContent.includes('Paused Chai Plan') && pausedHist.textContent.includes('Skipped'));
    assert(pausedHist.textContent.includes('Rule paused'));
    assert(pausedHist.textContent.includes('Amount unavailable') && !pausedHist.textContent.includes('₹50'), 'Skipped occurrence must not display mutable rule amount');

    // Deleted posted rule: must not invent deleted rule title, uses real ledger amount & type
    const delPostedHist = historyBlock.querySelector(`[data-rule-id="${deletedPostedRule.id}"]`);
    assert(delPostedHist.textContent.includes('Deleted recurring rule'));
    assert(!delPostedHist.textContent.includes('Secret Deleted Posted Rule'), 'Must not invent deleted rule title');
    assert(delPostedHist.textContent.includes('₹120') && delPostedHist.textContent.includes('Expense'));

    // Deleted skipped rule: neither rule nor ledger entry exists -> no invented title/amount/type
    const delSkippedHist = historyBlock.querySelector(`[data-rule-id="${deletedSkippedRule.id}"]`);
    assert(delSkippedHist.textContent.includes('Deleted recurring rule'));
    assert(!delSkippedHist.textContent.includes('Secret Deleted Skipped Rule'));
    assert(!delSkippedHist.textContent.includes('₹400'), 'Must not invent missing amount for deleted skipped rule');
    assert(delSkippedHist.textContent.includes('Amount unavailable'));

    // Zero inline event-handler attributes in DOM
    assertEqual(
      harness.host.querySelectorAll('[onclick],[onchange],[onsubmit],[onkeydown]').length,
      0,
      'Must never use inline event-handler attributes'
    );

    // Keyboard Escape closes open Create form and open Delete confirmation cleanly
    Array.from(document.querySelectorAll('.recurring-settings-card button'))
      .find((b) => b.textContent.includes('+ Add Rule'))
      .click();
    assert(document.querySelector('.recurring-form'), 'Add form opens cleanly');
    assert(
      harness.host.scrollWidth <= 375,
      `Settings recurring form mobile scrollWidth (${harness.host.scrollWidth}) must fit cleanly inside 375px`
    );
    document
      .querySelector('.recurring-form')
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assertEqual(document.querySelector('.recurring-form'), null, 'Escape key must close open recurring rule form');

    document.querySelector(`button[aria-label="Delete Monthly Metro Pass"]`).click();
    assert(document.querySelector('.recurring-delete-confirm'));
    document
      .querySelector('.recurring-delete-confirm')
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assertEqual(document.querySelector('.recurring-delete-confirm'), null, 'Escape key must cancel delete confirmation');
  } finally {
    harness.cleanup();
    for (const link of extraLinks) link.remove();
  }
});

test('recurring Phase 3B UI regression: skipped occurrence with edited rule amount and posted occurrence with unavailable ledger entry avoid mutable rule fallback', async () => {
  const mockLocks = {
    async request(_name, cb) {
      return await cb({ mode: 'exclusive' });
    },
  };
  const store = createStore({
    storage: createMemoryStorage(),
    getToday: () => '2026-12-08',
    locks: mockLocks,
  });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 100000,
  });

  // 1. Skip an occurrence, then edit both the rule's amount and kind
  const skipEditedRule = store.addRecurringRule({
    id: 'rec_hist_skip_edit',
    title: 'Weekly Bus Pass',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 10000,
    bucket: 'cash',
    category: 'travel',
  });
  await store.skipRecurringOccurrence(skipEditedRule.id, '2026-12-01');
  store.updateRecurringRule(skipEditedRule.id, {
    amountPaise: 27500,
    kind: 'income',
    source: 'cashback',
  });

  // 2. Confirm an occurrence (posting actual ledger entry), then edit the rule's amount & kind, then later delete the ledger entry
  const postedEditedRule = store.addRecurringRule({
    id: 'rec_hist_posted_missing_entry',
    title: 'Monthly Hostel Wi-Fi',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-01',
    amountPaise: 49900,
    bucket: 'upi',
    category: 'utilities_recharge',
  });
  const postedResult = await store.confirmRecurringOccurrence(postedEditedRule.id, '2026-12-01');
  store.updateRecurringRule(postedEditedRule.id, {
    amountPaise: 99900,
    kind: 'income',
    source: 'gift',
  });

  // While linked ledger entry exists: uses linked ledger entry's actual historical amount (₹499) and type (expense), NOT edited rule (₹999 / income)
  const vmWhileLinked = selectRecurringHistoryViewModel(store.getState());
  const skipItemBefore = vmWhileLinked.find((i) => i.occurrence.ruleId === skipEditedRule.id);
  const postedLinkedItem = vmWhileLinked.find((i) => i.occurrence.ruleId === postedEditedRule.id);

  assertEqual(skipItemBefore.title, 'Weekly Bus Pass');
  assertEqual(skipItemBefore.amountPaise, null, 'Skipped occurrence must not fall back to current rule amount');
  assertEqual(skipItemBefore.kind, null, 'Skipped occurrence must not invent historical type from edited rule');
  assertEqual(skipItemBefore.entryExists, false);

  assertEqual(postedLinkedItem.title, 'Monthly Hostel Wi-Fi');
  assertEqual(postedLinkedItem.amountPaise, 49900, 'Posted occurrence must use linked ledger entry actual amount');
  assertEqual(postedLinkedItem.kind, 'expense', 'Posted occurrence must use linked ledger entry actual type');
  assertEqual(postedLinkedItem.entryExists, true);

  // Now remove the linked ledger entry -> occurrence transitions to 'deleted', and amountPaise & kind must become null instead of falling back to ₹999/income!
  store.deleteEntry(postedResult.entry.id);
  const vmAfterEntryRemoved = selectRecurringHistoryViewModel(store.getState());
  const postedUnavailableItem = vmAfterEntryRemoved.find((i) => i.occurrence.ruleId === postedEditedRule.id);

  assertEqual(postedUnavailableItem.title, 'Monthly Hostel Wi-Fi');
  assertEqual(postedUnavailableItem.occurrence.status, 'deleted');
  assertEqual(postedUnavailableItem.entryExists, false);
  assertEqual(postedUnavailableItem.amountPaise, null, 'Deleted occurrence must not fall back to rule amount');
  assertEqual(postedUnavailableItem.kind, null, 'Deleted occurrence must not invent rule type');

  // Verify Settings UI renders "Deleted" and "Amount unavailable" without showing edited/invented ₹275, ₹100, or ₹999 amounts
  if (typeof document !== 'undefined') {
    const { app, cleanup } = mountUiTestHarness(store);
    try {
      app.navigate('settings');
      const historyBlock = document.querySelector('.recurring-history-block');
      const skipRow = historyBlock.querySelector(`[data-rule-id="${skipEditedRule.id}"]`);
      const postedUnavailableRow = historyBlock.querySelector(`[data-rule-id="${postedEditedRule.id}"]`);

      assert(skipRow.textContent.includes('Weekly Bus Pass') && skipRow.textContent.includes('Skipped'));
      assert(skipRow.textContent.includes('Amount unavailable'));
      assert(!skipRow.textContent.includes('₹275') && !skipRow.textContent.includes('₹100'));

      assert(postedUnavailableRow.textContent.includes('Monthly Hostel Wi-Fi') && postedUnavailableRow.textContent.includes('Deleted'));
      assert(postedUnavailableRow.textContent.includes('Amount unavailable'));
      assert(!postedUnavailableRow.textContent.includes('₹999') && !postedUnavailableRow.textContent.includes('₹499'));
    } finally {
      cleanup();
    }
  }
});

test('recurring Phase 3C Stage 1 (H1 & M3): prevent processed occurrence date reuse, deleted historical ID reuse, and protect generated IDs', async () => {
  const today = '2026-12-08';
  const mockLocks = {
    async request(_name, cb) {
      return await cb({ mode: 'exclusive' });
    },
  };
  const idSequence = [];
  const store = createStore({
    storage: createMemoryStorage(),
    getToday: () => today,
    locks: mockLocks,
    generateRecurringId: () => idSequence.shift() ?? 'rec_deleted_gig',
  });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 60000,
    openingUpiPaise: 150000,
  });

  const wifiRule = store.addRecurringRule({
    id: 'rec_wifi_h1',
    title: 'Hostel Wi-Fi',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-01',
    amountPaise: 49900,
    bucket: 'upi',
    category: 'utilities_recharge',
  });
  const gigRule = store.addRecurringRule({
    id: 'rec_deleted_gig',
    title: 'Weekly Tutoring',
    kind: 'income',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 25000,
    bucket: 'cash',
    source: 'freelance',
  });

  // Posted occurrence on Dec 1 for rec_wifi_h1 -> nextDueDate advances to 2027-01-01
  await store.confirmRecurringOccurrence(wifiRule.id, '2026-12-01');
  // Skipped Dec 1 + Posted Dec 8 for rec_deleted_gig -> nextDueDate advances to 2026-12-15
  await store.skipRecurringOccurrence(gigRule.id, '2026-12-01');
  await store.confirmRecurringOccurrence(gigRule.id, '2026-12-08');

  // 1. Editing nextDueDate to an already posted or skipped date for the same rule must reject cleanly
  let errPostedReuse = null;
  try {
    store.updateRecurringRule(wifiRule.id, { nextDueDate: '2026-12-01' });
  } catch (err) {
    errPostedReuse = err;
  }
  assert(
    errPostedReuse && errPostedReuse.message.includes('2026-12-01') && errPostedReuse.message.includes('posted'),
    'Setting nextDueDate to an already posted date must throw clear error'
  );
  assertEqual(
    store.getState().recurringRules.find((r) => r.id === wifiRule.id).nextDueDate,
    '2027-01-01',
    'Rejected update must leave nextDueDate unchanged'
  );

  let errSkippedReuse = null;
  try {
    store.updateRecurringRule(gigRule.id, { nextDueDate: '2026-12-01' });
  } catch (err) {
    errSkippedReuse = err;
  }
  assert(
    errSkippedReuse && errSkippedReuse.message.includes('2026-12-01') && errSkippedReuse.message.includes('skipped'),
    'Setting nextDueDate to an already skipped date must throw clear error'
  );
  assertThrows(
    () => store.updateRecurringRule(gigRule.id, { nextDueDate: '2026-12-08' }),
    'Setting weekly rule nextDueDate back to another processed date must reject'
  );
  assertEqual(store.getState().recurringOccurrences.length, 3, 'Rejected schedule edits must preserve occurrences');

  // Moving to an unprocessed future valid date still succeeds
  const movedForward = store.updateRecurringRule(gigRule.id, { nextDueDate: '2026-12-22' });
  assertEqual(movedForward.nextDueDate, '2026-12-22');

  // A different rule can still hold 2026-12-01 because processed history is scoped per ruleId
  const separateRule = store.addRecurringRule({
    id: 'rec_separate_rule',
    title: 'Mess Pass',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-01',
    amountPaise: 30000,
    bucket: 'cash',
    category: 'food_mess',
  });
  assertEqual(separateRule.nextDueDate, '2026-12-01');

  // 2. Normal non-schedule edits continue to work seamlessly and preserve schedule & occurrences
  const updatedNormal = store.updateRecurringRule(wifiRule.id, {
    title: 'Fiber Hostel Wi-Fi',
    amountPaise: 59900,
    bucket: 'cash',
    category: 'other',
    status: 'paused',
  });
  assertEqual(updatedNormal.title, 'Fiber Hostel Wi-Fi');
  assertEqual(updatedNormal.amountPaise, 59900);
  assertEqual(updatedNormal.bucket, 'cash');
  assertEqual(updatedNormal.category, 'other');
  assertEqual(updatedNormal.status, 'paused');
  assertEqual(updatedNormal.startDate, '2026-12-01');
  assertEqual(updatedNormal.nextDueDate, '2027-01-01');
  assertEqual(updatedNormal.anchorDay, 1);
  const resumedNormal = store.updateRecurringRule(wifiRule.id, { status: 'active' });
  assertEqual(resumedNormal.status, 'active');

  // 3. Adding a new rule with a deleted historical rule ID must reject without losing history
  store.deleteRecurringRule(gigRule.id);
  assertEqual(
    store.getState().recurringOccurrences.filter((o) => o.ruleId === gigRule.id).length,
    2,
    'Deleted rule occurrences must survive deletion'
  );
  let errIdReuse = null;
  try {
    store.addRecurringRule({
      id: gigRule.id,
      title: 'Recreated Historical ID',
      kind: 'income',
      frequency: 'weekly',
      startDate: '2026-12-15',
      amountPaise: 30000,
      bucket: 'upi',
      source: 'freelance',
    });
  } catch (err) {
    errIdReuse = err;
  }
  assert(
    errIdReuse && errIdReuse.message.includes(gigRule.id) && /historical occurrences/i.test(errIdReuse.message),
    'Explicit reuse of deleted historical rule ID must throw actionable error'
  );
  assertEqual(
    store.getState().recurringRules.some((r) => r.id === gigRule.id),
    false,
    'Rejected ID reuse must not add rule'
  );

  // 4. Generated IDs avoid both active rule IDs and deleted-rule IDs in recurringOccurrences
  idSequence.push(gigRule.id, wifiRule.id, gigRule.id, 'rec_fresh_avoided_id');
  const freshAutoRule = store.addRecurringRule({
    title: 'Auto Generated Safe ID',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-10',
    amountPaise: 15000,
    bucket: 'upi',
    category: 'subscriptions',
  });
  assertEqual(freshAutoRule.id, 'rec_fresh_avoided_id', 'Generated ID must skip historical deleted-rule IDs');

  // When generator keeps returning only deleted-rule historical ID, retries exhaust cleanly
  idSequence.length = 0;
  assertThrows(
    () =>
      store.addRecurringRule({
        title: 'Should Exhaust On Historical ID',
        kind: 'expense',
        frequency: 'monthly',
        startDate: '2026-12-11',
        amountPaise: 10000,
        bucket: 'cash',
        category: 'other',
      }),
    'Exhausting retries against historical occurrence ruleId must throw'
  );
  validateStateInvariants(store.getState(), { today });
});

test('recurring Phase 3C Stage 1 (H3): confirmRecurringOccurrence after expired period rolls atomically, preserves invariants, and rolls back on write failure', async () => {
  // Part 1: Single-period expiry with sweep_to_savings -> rolls period before posting recurring expense on actual confirmation date
  const backing1 = createMemoryStorage();
  let primaryWrites1 = 0;
  const countedStorage1 = {
    get length() { return backing1.length; },
    clear() { backing1.clear(); },
    key(i) { return backing1.key(i); },
    getItem(k) { return backing1.getItem(k); },
    removeItem(k) { backing1.removeItem(k); },
    setItem(k, v) {
      if (k === 'budget_manager_state_v1') primaryWrites1 += 1;
      backing1.setItem(k, v);
    },
  };
  const lockNames1 = [];
  const locks1 = {
    async request(name, cb) {
      lockNames1.push(name);
      return await cb({ mode: 'exclusive' });
    },
  };
  let today1 = '2026-12-15';
  const store1 = createStore({ storage: countedStorage1, getToday: () => today1, locks: locks1 });
  store1.init();
  store1.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 150000,
    rolloverMode: 'sweep_to_savings',
    protectedReservePaise: 20000,
  });

  const subRule = store1.addRecurringRule({
    id: 'rec_expired_sub',
    title: 'Cloud Storage',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-20',
    amountPaise: 30000,
    bucket: 'upi',
    category: 'subscriptions',
  });

  // Tab stays open past Dec 31 without manual syncPeriodsToDate()
  today1 = '2027-01-06';
  assertEqual(getActivePeriod(store1.getState()).periodKey, '2026-12-01');

  const writesBeforeConfirm = primaryWrites1;
  const confirmRes = await store1.confirmRecurringOccurrence(subRule.id, '2026-12-20');

  assertEqual(primaryWrites1, writesBeforeConfirm + 1, 'Rollover and recurring ledger entry must commit in a single atomic write');
  assertEqual(lockNames1[0], RECURRING_STATE_LOCK_NAME, 'Must hold shared global Web Lock');

  const afterConfirmState = store1.getState();
  const decPeriod = afterConfirmState.periods['2026-12-01'];
  const janPeriod = getActivePeriod(afterConfirmState);
  assertEqual(decPeriod.status, 'closed');
  assertEqual(decPeriod.rolloverApplied, true);
  // Pre-expense spendable (200000) - protectedReserve (20000) = 180000 swept cleanly at Dec close
  assertEqual(decPeriod.rolloverSweptPaise, 180000);
  assertEqual(decPeriod.summary.variableExpensePaise, 0, 'Jan confirmation must not pollute Dec summary');
  assertEqual(janPeriod.periodKey, '2027-01-01');
  assertEqual(janPeriod.status, 'active');

  // Ledger entry preserves actual confirmation date (today = 2027-01-06) inside Jan active period
  assertEqual(confirmRes.entry.effectiveDate, '2027-01-06');
  assertEqual(confirmRes.entry.periodKey, '2027-01-01');
  assertEqual(confirmRes.entry.recurringRuleId, subRule.id);
  assertEqual(confirmRes.entry.recurringScheduledDate, '2026-12-20');
  assertEqual(confirmRes.occurrence.status, 'posted');
  assertEqual(confirmRes.occurrence.ledgerEntryId, confirmRes.entry.id);
  assertEqual(confirmRes.rule.nextDueDate, '2027-01-20');

  // Verify persisted state reloaded in fresh store matches balances, Safe-to-Spend, and invariants
  const verifier1 = createStore({ storage: backing1, getToday: () => today1 });
  verifier1.init();
  const reloadedBalances = computeBucketBalances(verifier1.getState().ledger);
  // UPI opened 150000 -> swept 150000 to savings -> spent 30000 in Jan => -30000 UPI; Cash swept 30000 -> 20000 left; Savings 180000
  assertEqual(reloadedBalances.savings, 180000);
  assertEqual(reloadedBalances.cash, 20000);
  assertEqual(reloadedBalances.upi, -30000);
  assertEqual(computeSafeToSpend(verifier1.getState(), today1).hasActivePeriod, true);
  validateStateInvariants(verifier1.getState(), { today: today1 });

  // Part 2: Multi-period expiration (Dec -> Mar), Skip isolation, and storage write failure rollback
  const backing2 = createMemoryStorage();
  let failWrite2 = false;
  const flakyStorage2 = {
    get length() { return backing2.length; },
    clear() { backing2.clear(); },
    key(i) { return backing2.key(i); },
    getItem(k) { return backing2.getItem(k); },
    removeItem(k) { backing2.removeItem(k); },
    setItem(k, v) {
      if (failWrite2 && k === 'budget_manager_state_v1') {
        throw new Error('Simulated storage write failure during rollover confirm');
      }
      backing2.setItem(k, v);
    },
  };
  let today2 = '2026-12-10';
  const store2 = createStore({ storage: flakyStorage2, getToday: () => today2, locks: locks1 });
  store2.init();
  store2.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 100000,
    rolloverMode: 'carry_forward',
  });

  const overdueIncome = store2.addRecurringRule({
    id: 'rec_expired_inc',
    title: 'Monthly Stipend',
    kind: 'income',
    frequency: 'monthly',
    startDate: '2026-12-10',
    amountPaise: 40000,
    bucket: 'cash',
    source: 'freelance',
  });
  const skipOnlyRule = store2.addRecurringRule({
    id: 'rec_expired_skip',
    title: 'Optional Pass',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-12',
    amountPaise: 10000,
    bucket: 'upi',
    category: 'other',
  });

  // Jump across 3 boundaries to March 2027 without calling syncPeriodsToDate()
  today2 = '2027-03-05';

  // Skip behavior stays unchanged: records skip without altering balances or forcing rollover
  await store2.skipRecurringOccurrence(skipOnlyRule.id, '2026-12-12');
  assertEqual(Object.keys(store2.getState().periods).length, 1, 'Skip must not mutate period rollover');
  assertEqual(store2.getBalances().cash, 50000);

  // Inject primary persistence failure before Confirm -> BOTH period rollover AND recurring entry/occurrence roll back cleanly
  const snapshotBeforeFail = store2.getState();
  const rawBeforeFail = backing2.getItem('budget_manager_state_v1');
  failWrite2 = true;
  await assertRejects(
    () => store2.confirmRecurringOccurrence(overdueIncome.id, '2026-12-10'),
    'Persistence write error must reject expired-period confirmation'
  );
  failWrite2 = false;

  assertEqual(backing2.getItem('budget_manager_state_v1'), rawBeforeFail, 'Storage must remain unchanged on write failure');
  assertEqual(Object.keys(store2.getState().periods).length, 1, 'Periods in memory must roll back on failure');
  assertEqual(getActivePeriod(store2.getState()).periodKey, '2026-12-01');
  assertEqual(store2.getState().ledger.length, snapshotBeforeFail.ledger.length);
  assertEqual(store2.getState().recurringOccurrences.length, 1);
  assertEqual(store2.getState().recurringRules.find((r) => r.id === overdueIncome.id).nextDueDate, '2026-12-10');

  // Retry after storage recovers -> multi-period rollover + confirmation commit atomically together
  const retryRes = await store2.confirmRecurringOccurrence(overdueIncome.id, '2026-12-10');
  const recoveredState = store2.getState();
  assertEqual(recoveredState.periods['2026-12-01'].status, 'closed');
  assertEqual(recoveredState.periods['2027-01-01'].status, 'closed');
  assertEqual(recoveredState.periods['2027-02-01'].status, 'closed');
  assertEqual(getActivePeriod(recoveredState).periodKey, '2027-03-01');
  assertEqual(retryRes.entry.effectiveDate, '2027-03-05');
  assertEqual(retryRes.entry.periodKey, '2027-03-01');
  assertEqual(retryRes.occurrence.ledgerEntryId, retryRes.entry.id);
  assertEqual(store2.getBalances().cash, 50000 + 40000);
  assertEqual(store2.getBalances().upi, 100000);
  assert(computeSafeToSpend(recoveredState, today2).safeToSpendTodayPaise > 0);
  validateStateInvariants(recoveredState, { today: today2 });
});

test('recurring Phase 3C Stage 2: stale restore & reset detect concurrent recurring commits, preserve recovery, serialize with global Web Lock, and roll back on write failure', async () => {
  const today = '2026-12-08';

  function createBarrierLockManager() {
    let queue = Promise.resolve();
    let activeCount = 0;
    let maxConcurrent = 0;
    const lockNames = [];
    let holdPromise = null;
    let onNextAcquire = null;
    return {
      lockNames,
      getActiveCount: () => activeCount,
      getMaxConcurrent: () => maxConcurrent,
      setHold(promise, onAcquire = null) {
        holdPromise = promise;
        onNextAcquire = onAcquire;
      },
      request(name, callback) {
        lockNames.push(name);
        const myHold = holdPromise;
        const myAcquire = onNextAcquire;
        holdPromise = null;
        onNextAcquire = null;
        const run = queue.then(async () => {
          activeCount += 1;
          if (activeCount > maxConcurrent) maxConcurrent = activeCount;
          try {
            if (myAcquire) myAcquire();
            if (myHold) await myHold;
            return await callback({ name, mode: 'exclusive' });
          } finally {
            activeCount -= 1;
          }
        });
        queue = run.catch(() => {});
        return run;
      },
    };
  }

  // Alternate valid backup S0 for restore race tests
  const backupSrc = createStore({ storage: createMemoryStorage(), getToday: () => today });
  backupSrc.init();
  backupSrc.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 90000,
    openingUpiPaise: 10000,
  });
  const altBackupS0 = backupSrc.exportBackup();

  // 1. Stale tab restore & stale tab reset after Tab A confirms a recurring transaction
  const shared = createMemoryStorage();
  const locks = createBarrierLockManager();
  const tabA = createStore({ storage: shared, getToday: () => today, locks });
  tabA.init();
  tabA.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 120000,
  });
  const tiffinRule = tabA.addRecurringRule({
    id: 'rec_stage2_race',
    title: 'Hostel Tiffin',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 15000,
    bucket: 'upi',
    category: 'food_mess',
  });
  tabA.saveRecoveryBaseline = await tabA.exportBackup();
  // Seed a distinct recovery snapshot via a prior clean reset/restore on tabA so RECOVERY preservation is observable
  await tabA.restoreCompleteBackup(tabA.saveRecoveryBaseline);
  const authoritativeRecoveryBeforeConfirm = shared.getItem('budget_manager_recovery_v1');

  const tabB = createStore({ storage: shared, getToday: () => today, locks });
  tabB.init();

  // Tab A confirms recurring occurrence -> advances nextDueDate & deducts UPI
  const confirmedA = await tabA.confirmRecurringOccurrence(tiffinRule.id, '2026-12-01');
  const authoritativePrimaryAfterA = shared.getItem('budget_manager_state_v1');

  // Stale Tab B attempts restoreCompleteBackup(altBackupS0) -> must sync Tab A commit and reject with CONCURRENT_STORAGE_WRITE
  let restoreConflictErr = null;
  try {
    await tabB.restoreCompleteBackup(altBackupS0);
  } catch (err) {
    restoreConflictErr = err;
  }
  assert(restoreConflictErr && restoreConflictErr.code === 'CONCURRENT_STORAGE_WRITE', 'Stale restore must fail with CONCURRENT_STORAGE_WRITE');
  assertEqual(shared.getItem('budget_manager_state_v1'), authoritativePrimaryAfterA, 'Primary storage must retain Tab A recurring commit');
  assertEqual(shared.getItem('budget_manager_recovery_v1'), authoritativeRecoveryBeforeConfirm, 'Conflict must never overwrite recovery snapshot with stale state');
  assertEqual(tabB.getBalances().upi, 120000 - 15000, 'Aborted stale restore must sync Tab B to newer external commit');
  assertEqual(tabB.getState().recurringOccurrences[0].ledgerEntryId, confirmedA.entry.id);

  // Explicit retry on synced Tab B succeeds cleanly
  await tabB.restoreCompleteBackup(altBackupS0);
  assertEqual(tabB.getBalances().cash, 90000);
  assertEqual(tabB.getBalances().upi, 10000);

  // Stale Tab A attempts resetAllData() without having synced Tab B's restore -> must sync & abort cleanly
  const authoritativePrimaryAfterRestore = shared.getItem('budget_manager_state_v1');
  const recoveryAfterRestore = shared.getItem('budget_manager_recovery_v1');
  let resetConflictErr = null;
  try {
    await tabA.resetAllData();
  } catch (err) {
    resetConflictErr = err;
  }
  assert(resetConflictErr && resetConflictErr.code === 'CONCURRENT_STORAGE_WRITE', 'Stale reset must fail with CONCURRENT_STORAGE_WRITE');
  assertEqual(shared.getItem('budget_manager_state_v1'), authoritativePrimaryAfterRestore, 'Conflict reset must preserve storage');
  assertEqual(shared.getItem('budget_manager_recovery_v1'), recoveryAfterRestore, 'Conflict reset must preserve recovery snapshot');
  assertEqual(tabA.getBalances().cash, 90000, 'Aborted stale reset must sync Tab A cleanly');

  // 2. Active global Web Lock barrier race: restore & reset serialize behind held recurring confirm & vice versa
  const raceStorage = createMemoryStorage();
  const raceLocks = createBarrierLockManager();
  const raceTab1 = createStore({ storage: raceStorage, getToday: () => today, locks: raceLocks });
  raceTab1.init();
  raceTab1.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 40000,
    openingUpiPaise: 80000,
  });
  const rLock = raceTab1.addRecurringRule({
    id: 'rec_lock_bar',
    title: 'Active Lock Race',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 10000,
    bucket: 'cash',
    category: 'travel',
  });
  const raceTab2 = createStore({ storage: raceStorage, getToday: () => today, locks: raceLocks });
  raceTab2.init();

  // Ensure raceTab1 hits external sync inside runWithGlobalRecurringLock so subscribe observes recurringLockDepth === 1
  raceTab2.updateRecurringRule(rLock.id, { title: 'Active Lock Race Synced' });
  const raceTab3 = createStore({ storage: raceStorage, getToday: () => today, locks: raceLocks });
  raceTab3.init();

  let reentrantRestorePromise = null;
  let reentrantResetPromise = null;
  const unsubReentrant = raceTab1.subscribe((_state, meta) => {
    if (meta?.reason === 'reload') {
      reentrantRestorePromise = raceTab1.restoreCompleteBackup(altBackupS0);
      reentrantResetPromise = raceTab1.resetAllData();
    }
  });

  let releaseHold1;
  const hold1 = new Promise((r) => { releaseHold1 = r; });
  let acquiredResolve1;
  const lockAcquired1 = new Promise((r) => { acquiredResolve1 = r; });
  raceLocks.setHold(hold1, acquiredResolve1);

  const pendingConfirm = raceTab1.confirmRecurringOccurrence(rLock.id, '2026-12-01');
  await lockAcquired1;
  assertEqual(raceLocks.getActiveCount(), 1, 'Global recurring lock must be actively held');

  // Concurrent Tab 2 restore & Tab 3 reset queue cleanly behind active lock, then detect Tab 1 commit and abort
  const pendingRestore2 = raceTab2.restoreCompleteBackup(altBackupS0);
  const pendingReset3 = raceTab3.resetAllData();
  releaseHold1();

  const [confirmOut, restoreOut, resetOut] = await Promise.allSettled([
    pendingConfirm,
    pendingRestore2,
    pendingReset3,
  ]);
  unsubReentrant();
  assert(reentrantRestorePromise !== null && reentrantResetPromise !== null, 'Reentrant promises must be captured while lock held');
  await assertRejects(() => reentrantRestorePromise, 'Re-entrant restore on lock-holding store must reject');
  await assertRejects(() => reentrantResetPromise, 'Re-entrant reset on lock-holding store must reject');
  assertEqual(confirmOut.status, 'fulfilled');
  assertEqual(restoreOut.status, 'rejected');
  assertEqual(restoreOut.reason.code, 'CONCURRENT_STORAGE_WRITE');
  assertEqual(resetOut.status, 'rejected');
  assertEqual(resetOut.reason.code, 'CONCURRENT_STORAGE_WRITE');
  assertEqual(raceLocks.getMaxConcurrent(), 1, 'Confirm, restore, and reset must share mutual exclusion on RECURRING_STATE_LOCK_NAME');
  assert(raceLocks.lockNames.every((n) => n === RECURRING_STATE_LOCK_NAME));
  assertEqual(raceTab2.getBalances().cash, 30000);
  assertEqual(raceTab3.getBalances().cash, 30000);
  assertEqual(raceTab2.getState().recurringOccurrences.length, 1);

  // Explicit synced reset succeeds cleanly when queued behind lock ahead of another confirm
  let releaseResetHold;
  const resetHold = new Promise((r) => { releaseResetHold = r; });
  let resetAcquiredResolve;
  const resetAcquired = new Promise((r) => { resetAcquiredResolve = r; });
  raceLocks.setHold(resetHold, resetAcquiredResolve);

  const pendingResetSynced = raceTab2.resetAllData();
  await resetAcquired;
  const pendingConfirmAfterReset = raceTab1.confirmRecurringOccurrence(rLock.id, '2026-12-08');
  releaseResetHold();
  await pendingResetSynced;
  await assertRejects(() => pendingConfirmAfterReset, 'Post-reset confirm must sync fresh pre-onboarding state and reject cleanly');
  assertEqual(raceTab2.getState().onboardingCompleted, false);

  // 3. Persistence write failure during locked restore & reset leaves primary, recovery, memory, and lock untouched
  const failBacking = createMemoryStorage();
  const failLocks = createBarrierLockManager();
  let failPrimaryWrite = false;
  const flakyStorage = {
    get length() { return failBacking.length; },
    clear() { failBacking.clear(); },
    key(i) { return failBacking.key(i); },
    getItem(k) { return failBacking.getItem(k); },
    removeItem(k) { failBacking.removeItem(k); },
    setItem(k, v) {
      if (failPrimaryWrite && k === 'budget_manager_state_v1') {
        throw new Error('Simulated QuotaExceededError');
      }
      failBacking.setItem(k, v);
    },
  };
  const failStore = createStore({ storage: flakyStorage, getToday: () => today, locks: failLocks });
  failStore.init();
  failStore.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingCashPaise: 55000 });
  const baselinePrimary = failBacking.getItem('budget_manager_state_v1');
  await failStore.restoreCompleteBackup(failStore.exportBackup());
  const baselineRecovery = failBacking.getItem('budget_manager_recovery_v1');
  const baselineAfterRestore = failBacking.getItem('budget_manager_state_v1');

  failPrimaryWrite = true;
  await assertRejects(() => failStore.restoreCompleteBackup(altBackupS0));
  assertEqual(failLocks.getActiveCount(), 0, 'Lock must release after failed restore');
  await assertRejects(() => failStore.resetAllData());
  assertEqual(failLocks.getActiveCount(), 0, 'Lock must release after failed reset');
  failPrimaryWrite = false;

  assertEqual(failBacking.getItem('budget_manager_state_v1'), baselineAfterRestore, 'Primary storage must remain unchanged');
  assertEqual(failBacking.getItem('budget_manager_recovery_v1'), baselineRecovery, 'Recovery snapshot must remain untouched');
  assertEqual(failStore.getBalances().cash, 55000, 'In-memory state must remain unchanged');
  assert(baselinePrimary);
});

test('recurring Phase 3C Stage 2: locks:null preserves restore/reset usability, stale detection, quarantine replacement, and CRUD concurrency', async () => {
  const today = '2026-12-08';

  const seedStore = createStore({ storage: createMemoryStorage(), getToday: () => today, locks: null });
  seedStore.init();
  seedStore.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingCashPaise: 70000 });
  const backupJson = seedStore.exportBackup();

  // 1. With locks: null, restore and reset work cleanly while recurring confirm/skip remain disabled
  const shared = createMemoryStorage();
  const writerTab = createStore({
    storage: shared,
    getToday: () => today,
    locks: {
      async request(_name, cb) {
        return await cb({ mode: 'exclusive' });
      },
    },
  });
  writerTab.init();
  writerTab.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingCashPaise: 40000, openingUpiPaise: 60000 });
  const rule = writerTab.addRecurringRule({
    id: 'rec_nolock_race',
    title: 'Weekly Fee',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 10000,
    bucket: 'upi',
    category: 'other',
  });

  const noLockTab = createStore({ storage: shared, getToday: () => today, locks: null });
  noLockTab.init();
  await assertRejects(() => noLockTab.confirmRecurringOccurrence(rule.id, '2026-12-01'), 'Confirm stays disabled without Web Locks');
  await assertRejects(() => noLockTab.skipRecurringOccurrence(rule.id, '2026-12-01'), 'Skip stays disabled without Web Locks');

  // External tab commits recurring confirm -> stale locks:null tab must catch CONCURRENT_STORAGE_WRITE on restore & reset
  await writerTab.confirmRecurringOccurrence(rule.id, '2026-12-01');
  const latestRaw = shared.getItem('budget_manager_state_v1');

  let noLockRestoreErr = null;
  try {
    await noLockTab.restoreCompleteBackup(backupJson);
  } catch (err) {
    noLockRestoreErr = err;
  }
  assert(noLockRestoreErr && noLockRestoreErr.code === 'CONCURRENT_STORAGE_WRITE');
  assertEqual(shared.getItem('budget_manager_state_v1'), latestRaw);
  assertEqual(noLockTab.getBalances().upi, 50000, 'locks:null tab synced external recurring confirm cleanly');

  // Once synced, restore and reset succeed cleanly even with locks:null
  await noLockTab.restoreCompleteBackup(backupJson);
  assertEqual(noLockTab.getBalances().cash, 70000);
  await noLockTab.resetAllData();
  assertEqual(noLockTab.getState().onboardingCompleted, false);

  // 2. Startup quarantine replacement still works for corrupt primary, AND catches external repair if another tab fixed it first
  const corruptStorage = createMemoryStorage();
  corruptStorage.setItem('budget_manager_state_v1', '{not valid json');
  const qStore = createStore({ storage: corruptStorage, getToday: () => today, locks: null });
  const qInit = qStore.init();
  assertEqual(qInit.status, 'quarantined');
  await qStore.restoreCompleteBackup(backupJson);
  assertEqual(qStore.getBalances().cash, 70000, 'Local quarantine replacement succeeds cleanly');
  assertEqual(qStore.getStartupNotice(), null);

  const repairedStorage = createMemoryStorage();
  repairedStorage.setItem('budget_manager_state_v1', '{still corrupt');
  const qStale = createStore({ storage: repairedStorage, getToday: () => today, locks: null });
  assertEqual(qStale.init().status, 'quarantined');
  const externalRepairer = createStore({ storage: repairedStorage, getToday: () => today, locks: null });
  externalRepairer.init();
  await externalRepairer.restoreCompleteBackup(backupJson);
  let qConflictErr = null;
  try {
    await qStale.resetAllData();
  } catch (err) {
    qConflictErr = err;
  }
  assert(qConflictErr && qConflictErr.code === 'CONCURRENT_STORAGE_WRITE', 'Repaired storage stops stale quarantined reset');
  assertEqual(qStale.getBalances().cash, 70000);

  // 3. Synchronous recurring CRUD preserves contract and safely coordinates on mid-commit storage interleave
  const crudStorage = createMemoryStorage();
  let injectBeforeWrite = null;
  const hookedStorage = {
    get length() { return crudStorage.length; },
    clear() { crudStorage.clear(); },
    key(i) { return crudStorage.key(i); },
    getItem(k) {
      if (injectBeforeWrite && k === 'budget_manager_state_v1') {
        const fn = injectBeforeWrite;
        injectBeforeWrite = null;
        fn();
      }
      return crudStorage.getItem(k);
    },
    removeItem(k) { crudStorage.removeItem(k); },
    setItem(k, v) { crudStorage.setItem(k, v); },
  };
  let midLockCalls = 0;
  const crudLocks = {
    async request(_name, cb) {
      midLockCalls += 1;
      return await cb({ mode: 'exclusive' });
    },
  };
  const crudTabA = createStore({ storage: hookedStorage, getToday: () => today, locks: crudLocks });
  crudTabA.init();
  crudTabA.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingCashPaise: 50000 });
  const crudRule = crudTabA.addRecurringRule({
    id: 'rec_crud_race',
    title: 'CRUD Race Rule',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 8000,
    bucket: 'cash',
    category: 'other',
  });
  const crudTabB = createStore({ storage: hookedStorage, getToday: () => today, locks: crudLocks });
  crudTabB.init();

  // Synchronous pauseRecurringRule interleaves right before lock commit -> confirmRecurringOccurrence retries & rejects paused rule cleanly
  let callSeen = 0;
  hookedStorage.getItem = function (k) {
    if (injectBeforeWrite && k === 'budget_manager_state_v1') {
      callSeen += 1;
      if (callSeen === 3) {
        const fn = injectBeforeWrite;
        injectBeforeWrite = null;
        fn();
      }
    }
    return crudStorage.getItem(k);
  };
  injectBeforeWrite = () => {
    const paused = crudTabB.pauseRecurringRule(crudRule.id);
    assertEqual(paused.status, 'paused', 'pauseRecurringRule remains synchronous and preserves state');
  };
  await assertRejects(
    () => crudTabA.confirmRecurringOccurrence(crudRule.id, '2026-12-01'),
    'Retry inside global Web Lock must observe synchronous pause and abort confirm'
  );
  assert(midLockCalls >= 1);
  assertEqual(crudTabA.getState().recurringRules[0].status, 'paused');
  assertEqual(crudTabA.getBalances().cash, 50000);
});

test('recurring Phase 3C Stage 2 UI: Settings Backup Restore & Reset Data surface cross-tab conflicts and persistence failures without data loss', async () => {
  if (typeof document === 'undefined') return;

  const backing = createMemoryStorage();
  let failPrimaryWrite = false;
  const controlledStorage = {
    get length() { return backing.length; },
    clear() { backing.clear(); },
    key(i) { return backing.key(i); },
    getItem(k) { return backing.getItem(k); },
    removeItem(k) { backing.removeItem(k); },
    setItem(k, v) {
      if (failPrimaryWrite && k === 'budget_manager_state_v1') {
        throw new Error('Simulated reset persistence error');
      }
      backing.setItem(k, v);
    },
  };
  const sharedLocks = {
    async request(_name, cb) {
      return await cb({ mode: 'exclusive' });
    },
  };
  const today = '2026-12-08';

  const tabA = createStore({ storage: controlledStorage, getToday: () => today, locks: sharedLocks });
  tabA.init();
  tabA.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 120000,
  });
  const rule = tabA.addRecurringRule({
    id: 'rec_ui_stage2',
    title: 'Hostel Electricity',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-01',
    amountPaise: 20000,
    bucket: 'upi',
    category: 'utilities_recharge',
  });
  const validBackupJson = tabA.exportBackup();

  const tabB = createStore({ storage: controlledStorage, getToday: () => today, locks: sharedLocks });
  const { app, cleanup } = mountUiTestHarness(tabB);

  try {
    app.navigate('settings');

    // 1. Settings Reset failure on storage throw displays inline error cleanly instead of throwing uncaught
    failPrimaryWrite = true;
    const resetTrigger = Array.from(document.querySelectorAll('.reset-data-card button')).find((b) =>
      b.textContent.includes('Reset All Data')
    );
    resetTrigger.click();
    const confirmResetBtn1 = Array.from(document.querySelectorAll('.reset-data-card button')).find((b) =>
      b.textContent.includes('Yes, Reset Everything')
    );
    confirmResetBtn1.click();
    await flushUiMicrotasks();

    const resetErr1 = document.querySelector('.reset-data-card .form-error[role="alert"]');
    assert(resetErr1 && !resetErr1.hidden && resetErr1.textContent.includes('Simulated reset persistence error'), 'Reset UI must display inline persistence error');
    assertEqual(tabB.getState().onboardingCompleted, true);
    failPrimaryWrite = false;

    // 2. Stale Reset UI click after Tab A confirms recurring tx -> syncs Tab B & shows Reset aborted error
    await tabA.confirmRecurringOccurrence(rule.id, '2026-12-01');
    const authPrimaryAfterConfirm = backing.getItem('budget_manager_state_v1');

    Array.from(document.querySelectorAll('.reset-data-card button')).find((b) =>
      b.textContent.includes('Reset All Data')
    ).click();
    Array.from(document.querySelectorAll('.reset-data-card button')).find((b) =>
      b.textContent.includes('Yes, Reset Everything')
    ).click();
    await flushUiMicrotasks();

    const resetErr2 = document.querySelector('.reset-data-card .form-error[role="alert"]');
    assert(resetErr2 && !resetErr2.hidden && /Reset aborted/i.test(resetErr2.textContent), 'Reset UI must show cross-tab conflict alert after reload');
    assertEqual(backing.getItem('budget_manager_state_v1'), authPrimaryAfterConfirm, 'Conflicted UI reset must not overwrite Tab A recurring commit');
    assertEqual(tabB.getBalances().upi, 100000);

    // 3. Stale Restore UI click after another Tab A transaction -> syncs Tab B & surfaces Restore aborted error cleanly
    const rule2 = tabA.addRecurringRule({
      id: 'rec_ui_stage2_second',
      title: 'Library Pass',
      kind: 'expense',
      frequency: 'weekly',
      startDate: '2026-12-08',
      amountPaise: 5000,
      bucket: 'cash',
      category: 'academics',
    });

    const restoreInput = document.getElementById('restore-file-input');
    const mockFile = { name: 'old-backup.json', text: async () => validBackupJson };
    Object.defineProperty(restoreInput, 'files', { configurable: true, get: () => [mockFile] });
    restoreInput.dispatchEvent(new Event('change'));
    await flushUiMicrotasks();

    // Now Tab A confirms rule2 AFTER Tab B generated its backup preview
    await tabA.confirmRecurringOccurrence(rule2.id, '2026-12-08');
    const authPrimaryAfterSecondConfirm = backing.getItem('budget_manager_state_v1');

    const confirmReplaceBtn = Array.from(document.querySelectorAll('.confirm-box button')).find((b) =>
      b.textContent.includes('Confirm Replace Data')
    );
    assert(confirmReplaceBtn, 'Backup preview confirmation button must render');
    confirmReplaceBtn.click();
    await flushUiMicrotasks();

    const restoreErr = Array.from(document.querySelectorAll('.settings-card .form-error[role="alert"]')).find((el) =>
      /Restore aborted/i.test(el.textContent)
    );
    assert(restoreErr && !restoreErr.hidden, 'Restore UI must display cross-tab conflict alert after reload');
    assertEqual(backing.getItem('budget_manager_state_v1'), authPrimaryAfterSecondConfirm, 'Conflicted UI restore must preserve Tab A recurring commit');
    assertEqual(tabB.getBalances().cash, 45000);

    // 4. Clean normal UI Reset succeeds once synced
    Array.from(document.querySelectorAll('.reset-data-card button')).find((b) =>
      b.textContent.includes('Reset All Data')
    ).click();
    Array.from(document.querySelectorAll('.reset-data-card button')).find((b) =>
      b.textContent.includes('Yes, Reset Everything')
    ).click();
    await flushUiMicrotasks();

    assertEqual(tabB.getState().onboardingCompleted, false, 'Clean synced Reset UI must complete onboarding reset');
  } finally {
    cleanup();
  }
});

test('serviceWorker script: v21 install asset caching, selective activate cleanup, offline fetch strategy, and SKIP_WAITING handler', async () => {
  if (typeof fetch !== 'function') return;

  const swResp = await fetch('../sw.js');
  assertEqual(swResp.ok, true, 'sw.js must be readable from app root');
  const swSource = await swResp.text();

  // Execute actual sw.js code in an isolated ServiceWorkerGlobalScope harness backed by mock CacheStorage
  const backingCaches = new Map([
    ['budget-manager-shell-v8', new Map([['./old-v8', 'v8-data']])],
    ['budget-manager-shell-v9', new Map([['./index.html', 'v9-index'], ['./js/state/store.js', 'v9-store']])],
    ['budget-manager-shell-v10', new Map([['./index.html', 'v10-index'], ['./js/app.js', 'v10-app']])],
    ['budget-manager-shell-v11', new Map([['./index.html', 'v11-index'], ['./css/components.css', 'v11-css']])],
    ['budget-manager-shell-v12', new Map([['./index.html', 'v12-index'], ['./css/tokens.css', 'v12-tokens']])],
    ['budget-manager-shell-v13', new Map([['./index.html', 'v13-index'], ['./js/domain/analytics.js', 'v13-analytics']])],
    ['budget-manager-shell-v14', new Map([['./index.html', 'v14-index'], ['./js/ui/smartInsights.js', 'v14-insights']])],
    ['budget-manager-shell-v15', new Map([['./index.html', 'v15-index'], ['./js/ui/views/dashboardView.js', 'v15-dash']])],
    ['budget-manager-shell-v16', new Map([['./index.html', 'v16-index'], ['./js/app.js', 'v16-app']])],
    ['budget-manager-shell-v17', new Map([['./index.html', 'v17-index'], ['./js/state/store.js', 'v17-store']])],
    ['budget-manager-shell-v18', new Map([['./index.html', 'v18-index'], ['./js/state/store.js', 'v18-store']])],
    ['budget-manager-shell-v19', new Map([['./index.html', 'v19-index'], ['./js/state/store.js', 'v19-store']])],
    ['budget-manager-shell-v20', new Map([['./index.html', 'v20-index'], ['./js/state/store.js', 'v20-store']])],
    ['unrelated-user-cache', new Map([['./keep-me', 'unrelated']])],
    ['thirdparty-assets', new Map([['./other', 'keep']])],
  ]);
  const addedAllUrls = [];
  const fakeCaches = {
    async open(name) {
      if (!backingCaches.has(name)) backingCaches.set(name, new Map());
      const storeMap = backingCaches.get(name);
      return {
        async addAll(urls) {
          for (const url of urls) {
            addedAllUrls.push(url);
            storeMap.set(url, `cached:${url}`);
          }
        },
        async match(req) {
          const url = typeof req === 'string' ? req : req.url;
          const relKey = url.startsWith('http://127.0.0.1')
            ? '.' + new URL(url).pathname
            : url;
          const hit = storeMap.get(url) ?? storeMap.get(relKey);
          return hit ? { fromCache: name, body: hit } : undefined;
        },
      };
    },
    async keys() {
      return Array.from(backingCaches.keys());
    },
    async delete(name) {
      return backingCaches.delete(name);
    },
    async match(req) {
      const url = typeof req === 'string' ? req : req.url;
      const relKey = url.startsWith('http://127.0.0.1')
        ? '.' + new URL(url).pathname
        : url;
      for (const [name, storeMap] of backingCaches.entries()) {
        if (!name.startsWith('budget-manager-shell-')) continue;
        const hit = storeMap.get(url) ?? storeMap.get(relKey);
        if (hit) return { fromCache: name, body: hit };
      }
      return undefined;
    },
  };

  let skipWaitingCalls = 0;
  let claimCalls = 0;
  let networkFetchCalls = 0;
  const listeners = new Map();
  const fakeSelf = {
    location: { origin: 'http://127.0.0.1' },
    caches: fakeCaches,
    clients: {
      async claim() {
        claimCalls += 1;
      },
    },
    skipWaiting() {
      skipWaitingCalls += 1;
      return Promise.resolve();
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
  fakeSelf.self = fakeSelf;
  const fakeFetch = async (req) => {
    networkFetchCalls += 1;
    return { fromNetwork: true, url: typeof req === 'string' ? req : req.url };
  };

  const evaluateSw = new Function('self', 'caches', 'fetch', swSource);
  evaluateSw(fakeSelf, fakeCaches, fakeFetch);

  // 1. Install caches complete shell under budget-manager-shell-v21 (NOT v20)
  let installPromise = null;
  for (const fn of listeners.get('install') || []) {
    fn({ waitUntil(p) { installPromise = p; } });
  }
  await installPromise;
  assert(backingCaches.has('budget-manager-shell-v21'), 'Install must open budget-manager-shell-v21 cache');
  assert(addedAllUrls.includes('./sw.js') === false, 'Service worker should not self-precache');
  for (const requiredAsset of [
    './',
    './index.html',
    './js/app.js',
    './js/state/store.js',
    './js/domain/recurring.js',
    './js/domain/insights.js',
    './js/ui/smartInsights.js',
    './js/ui/theme.js',
    './js/ui/animate.js',
    './js/ui/charts.js',
    './js/ui/views/analyticsView.js',
    './js/ui/views/settingsView.js',
    './js/ui/views/dashboardView.js',
    './css/components.css',
  ]) {
    assert(addedAllUrls.includes(requiredAsset), `v21 cache must include ${requiredAsset}`);
  }
  assertEqual(skipWaitingCalls, 0, 'Install must not call skipWaiting eagerly before user confirmation');

  // 2. Activate removes ONLY obsolete budget-manager-shell-* caches, leaving v19 and unrelated caches untouched
  let activatePromise = null;
  for (const fn of listeners.get('activate') || []) {
    fn({ waitUntil(p) { activatePromise = p; } });
  }
  await activatePromise;
  assertEqual(backingCaches.has('budget-manager-shell-v8'), false, 'Obsolete v8 cache must be deleted');
  assertEqual(backingCaches.has('budget-manager-shell-v9'), false, 'Obsolete v9 cache must be deleted');
  assertEqual(backingCaches.has('budget-manager-shell-v10'), false, 'Obsolete v10 cache must be deleted');
  assertEqual(backingCaches.has('budget-manager-shell-v11'), false, 'Obsolete v11 cache must be deleted');
  assertEqual(backingCaches.has('budget-manager-shell-v12'), false, 'Obsolete v12 cache must be deleted');
  assertEqual(backingCaches.has('budget-manager-shell-v13'), false, 'Obsolete v13 cache must be deleted');
  assertEqual(backingCaches.has('budget-manager-shell-v14'), false, 'Obsolete v14 cache must be deleted');
  assertEqual(backingCaches.has('budget-manager-shell-v15'), false, 'Obsolete v15 cache must be deleted');
  assertEqual(backingCaches.has('budget-manager-shell-v16'), false, 'Obsolete v16 cache must be deleted');
  assertEqual(backingCaches.has('budget-manager-shell-v17'), false, 'Obsolete v17 cache must be deleted');
  assertEqual(backingCaches.has('budget-manager-shell-v18'), false, 'Obsolete v18 cache must be deleted');
  assertEqual(backingCaches.has('budget-manager-shell-v19'), false, 'Obsolete v19 cache must be deleted');
  assertEqual(backingCaches.has('budget-manager-shell-v20'), false, 'Obsolete v20 cache must be deleted');
  assertEqual(backingCaches.has('budget-manager-shell-v21'), true, 'Active v21 cache must remain');
  assertEqual(backingCaches.has('unrelated-user-cache'), true, 'Unrelated cache must never be deleted');
  assertEqual(backingCaches.has('thirdparty-assets'), true, 'Unrelated thirdparty cache must never be deleted');
  assertEqual(claimCalls, 1, 'Activate must claim clients cleanly');

  // 3. Offline cache-first fetch behavior preserved
  let cacheHitResp = null;
  for (const fn of listeners.get('fetch') || []) {
    fn({
      request: { method: 'GET', url: 'http://127.0.0.1/js/state/store.js' },
      respondWith(p) { cacheHitResp = p; },
    });
  }
  const resolvedHit = await cacheHitResp;
  assertEqual(resolvedHit.fromCache, 'budget-manager-shell-v21');
  assertEqual(networkFetchCalls, 0, 'Cached offline asset must serve from cache without hitting network');

  let cacheMissResp = null;
  for (const fn of listeners.get('fetch') || []) {
    fn({
      request: { method: 'GET', url: 'http://127.0.0.1/not-cached.json' },
      respondWith(p) { cacheMissResp = p; },
    });
  }
  const resolvedMiss = await cacheMissResp;
  assertEqual(resolvedMiss.fromNetwork, true);
  assertEqual(networkFetchCalls, 1);

  let nonGetHandled = false;
  let crossOriginHandled = false;
  for (const fn of listeners.get('fetch') || []) {
    fn({ request: { method: 'POST', url: 'http://127.0.0.1/index.html' }, respondWith() { nonGetHandled = true; } });
    fn({ request: { method: 'GET', url: 'https://example.com/other.js' }, respondWith() { crossOriginHandled = true; } });
  }
  assertEqual(nonGetHandled, false);
  assertEqual(crossOriginHandled, false);

  // 4. SKIP_WAITING message triggers skipWaiting only for SKIP_WAITING messages
  for (const fn of listeners.get('message') || []) {
    fn({ data: { type: 'OTHER_MESSAGE' } });
  }
  assertEqual(skipWaitingCalls, 0);
  for (const fn of listeners.get('message') || []) {
    fn({ data: { type: 'SKIP_WAITING' } });
  }
  assertEqual(skipWaitingCalls, 1, 'SKIP_WAITING message must trigger self.skipWaiting()');
});

function createMockSwHarness({ controller = null, waiting = null, installing = null } = {}) {
  function createEventEmitter() {
    const map = new Map();
    return {
      addEventListener(type, fn) {
        if (!map.has(type)) map.set(type, new Set());
        map.get(type).add(fn);
      },
      dispatch(type, event = {}) {
        for (const fn of Array.from(map.get(type) || [])) {
          fn(event);
        }
      },
    };
  }

  function createMockWorker(initialState = 'installing') {
    const emitter = createEventEmitter();
    const postedMessages = [];
    let throwOnPost = false;
    return {
      state: initialState,
      postedMessages,
      setThrowOnPost(flag) { throwOnPost = flag; },
      addEventListener: emitter.addEventListener,
      setState(nextState) {
        this.state = nextState;
        emitter.dispatch('statechange');
      },
      postMessage(msg) {
        if (throwOnPost) throw new Error('Simulated postMessage error');
        postedMessages.push(msg);
      },
    };
  }

  const swEmitter = createEventEmitter();
  const regEmitter = createEventEmitter();
  const registration = {
    waiting,
    installing,
    active: controller,
    addEventListener: regEmitter.addEventListener,
    triggerUpdateFound(nextInstalling) {
      this.installing = nextInstalling;
      regEmitter.dispatch('updatefound');
    },
  };
  const container = {
    controller,
    addEventListener: swEmitter.addEventListener,
    async register() {
      return registration;
    },
    triggerControllerChange(nextController) {
      this.controller = nextController;
      registration.waiting = null;
      registration.active = nextController;
      swEmitter.dispatch('controllerchange');
    },
  };
  return { container, registration, createMockWorker };
}

test('serviceWorker update flow: detects waiting worker, sends SKIP_WAITING only on reload action, waits for controllerchange without reload loops, and handles edge transitions', async () => {
  if (typeof document === 'undefined') return;

  const { createMockWorker } = createMockSwHarness();

  // 1. Pre-existing waiting worker detected immediately -> banner renders without wiping active UI -> SKIP_WAITING -> controllerchange reloads once
  const oldCtrl = createMockWorker('activated');
  const alreadyWaiting = createMockWorker('installed');
  const env1 = createMockSwHarness({ controller: oldCtrl, waiting: alreadyWaiting });
  let reloadCount1 = 0;

  const store1 = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-08' });
  const host1 = document.createElement('div');
  host1.innerHTML = `
    <header class="app-header"><div class="app-header__inner"><nav id="top-nav"></nav></div></header>
    <main id="app-main" class="app-main"></main>
    <nav id="bottom-nav" class="bottom-nav"></nav>
    <div id="modal-root"></div>
    <div id="toast-region" class="toast-region"></div>
  `;
  const savedBody1 = Array.from(document.body.childNodes);
  document.body.textContent = '';
  document.body.appendChild(host1);
  try {
    store1.init();
    store1.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingCashPaise: 50000 });
    const app1 = mountApp({
      store: store1,
      serviceWorker: env1.container,
      reloadPage: () => { reloadCount1 += 1; },
    });
    await flushUiMicrotasks();

    // Update banner visible immediately for pre-existing waiting worker
    const banner = document.querySelector('.sw-update-banner');
    assert(banner && banner.textContent.includes('App update ready'), 'Already waiting SW must show Reload banner');
    assertEqual(reloadCount1, 0, 'Must never auto-reload before user acts');

    // Verify background state does not interrupt unrelated DOM inputs when later updated
    const reloadBtn = Array.from(banner.querySelectorAll('button')).find((b) => b.textContent.includes('Reload to Update'));
    reloadBtn.click();

    assertEqual(alreadyWaiting.postedMessages.length, 1, 'Reload click must send SKIP_WAITING once');
    assertEqual(alreadyWaiting.postedMessages[0].type, 'SKIP_WAITING');
    assertEqual(reloadCount1, 0, 'Must wait for controllerchange before reloading');
    const updatingBtn = Array.from(document.querySelector('.sw-update-banner').querySelectorAll('button')).find((b) => b.textContent.includes('Updating'));
    assert(updatingBtn && updatingBtn.disabled === true, 'Reload button disables cleanly while activating');
    updatingBtn.click();
    assertEqual(alreadyWaiting.postedMessages.length, 1, 'Duplicate click must not send duplicate SKIP_WAITING');

    // Controller changes -> activates single reload only (even if controllerchange fires again)
    alreadyWaiting.setState('activating');
    alreadyWaiting.setState('activated');
    env1.container.triggerControllerChange(alreadyWaiting);
    env1.container.triggerControllerChange(alreadyWaiting);
    assertEqual(reloadCount1, 1, 'Must reload exactly once after controllerchange');
    assertEqual(app1.swUpdater.getState().status, 'idle');
  } finally {
    document.body.textContent = '';
    for (const node of savedBody1) document.body.appendChild(node);
  }

  // 2. Background updatefound preserves in-progress form DOM, Later dismisses cleanly, and external controllerchange does NOT interrupt user
  const ctrl2 = createMockWorker('activated');
  const env2 = createMockSwHarness({ controller: ctrl2 });
  let reloadCount2 = 0;
  const store2 = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-08' });
  const host2 = document.createElement('div');
  host2.innerHTML = `
    <header class="app-header"><div class="app-header__inner"><nav id="top-nav"></nav></div></header>
    <main id="app-main" class="app-main"></main>
    <nav id="bottom-nav" class="bottom-nav"></nav>
    <div id="modal-root"></div>
    <div id="toast-region" class="toast-region"></div>
  `;
  const savedBody2 = Array.from(document.body.childNodes);
  document.body.textContent = '';
  document.body.appendChild(host2);
  try {
    store2.init();
    store2.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingCashPaise: 50000 });
    const app2 = mountApp({
      store: store2,
      serviceWorker: env2.container,
      reloadPage: () => { reloadCount2 += 1; },
    });
    await flushUiMicrotasks();
    app2.navigate('settings');
    const allowanceInput = document.getElementById('set-allowance');
    allowanceInput.value = '12345';

    const workerV10 = createMockWorker('installing');
    env2.registration.triggerUpdateFound(workerV10);
    env2.registration.waiting = workerV10;
    workerV10.setState('installed');

    // Active form DOM element and typed value remain untouched (not wiped!)
    assertEqual(document.getElementById('set-allowance'), allowanceInput, 'Background update banner must not destroy active form DOM');
    assertEqual(allowanceInput.value, '12345');
    assert(document.querySelector('.sw-update-banner'));

    // Dismiss via Later -> hides without sending SKIP_WAITING
    Array.from(document.querySelector('.sw-update-banner').querySelectorAll('button')).find((b) => b.textContent === 'Later').click();
    assertEqual(document.querySelector('.sw-update-banner'), null);
    assertEqual(workerV10.postedMessages.length, 0);

    // Subsequent newer worker v11 surfaces cleanly again; external controllerchange clears UI without auto-reload
    const workerV11 = createMockWorker('installing');
    env2.registration.triggerUpdateFound(workerV11);
    env2.registration.waiting = workerV11;
    workerV11.setState('installed');
    assert(document.querySelector('.sw-update-banner'), 'Newer update after Later dismiss must reappear');

    env2.container.triggerControllerChange(workerV11);
    assertEqual(reloadCount2, 0, 'External controllerchange must NOT auto-reload an active tab');
    assertEqual(document.querySelector('.sw-update-banner'), null, 'Stale update banner clears when another tab applied update');
  } finally {
    document.body.textContent = '';
    for (const node of savedBody2) document.body.appendChild(node);
  }

  // 3. Edge cases: no waiting worker, redundant transition before/during apply, and postMessage error handling
  const ctrl3 = createMockWorker('activated');
  const env3 = createMockSwHarness({ controller: ctrl3 });
  let reloadCount3 = 0;
  const toasts3 = [];
  const updater3 = registerServiceWorker({
    serviceWorker: env3.container,
    reloadPage: () => { reloadCount3 += 1; },
    onStatusToast: (msg) => toasts3.push(msg),
  });
  await flushUiMicrotasks();

  // No waiting worker -> applyUpdate returns false safely
  assertEqual(updater3.applyUpdate(), false);
  assertEqual(reloadCount3, 0);

  // Worker becomes redundant BEFORE user acts -> clears to idle and applyUpdate returns false
  const flakyWorkerA = createMockWorker('installing');
  env3.registration.triggerUpdateFound(flakyWorkerA);
  env3.registration.waiting = flakyWorkerA;
  flakyWorkerA.setState('installed');
  assertEqual(updater3.getState().status, 'available');
  env3.registration.waiting = null;
  flakyWorkerA.setState('redundant');
  assertEqual(updater3.getState().status, 'idle');
  assertEqual(updater3.applyUpdate(), false);

  // postMessage failure recovers safely without getting stuck in 'applying'
  const flakyWorkerB = createMockWorker('installing');
  flakyWorkerB.setThrowOnPost(true);
  env3.registration.triggerUpdateFound(flakyWorkerB);
  env3.registration.waiting = flakyWorkerB;
  flakyWorkerB.setState('installed');
  assertEqual(updater3.applyUpdate(), false);
  assertEqual(updater3.getState().status, 'available');
  assertEqual(reloadCount3, 0);

  // Worker turns redundant AFTER SKIP_WAITING was sent -> cancels pending reload cleanly without getting stuck
  flakyWorkerB.setThrowOnPost(false);
  assertEqual(updater3.applyUpdate(), true);
  assertEqual(updater3.getState().status, 'applying');
  env3.registration.waiting = null;
  flakyWorkerB.setState('redundant');
  assertEqual(updater3.getState().status, 'idle');
  assertEqual(reloadCount3, 0);
  env3.container.triggerControllerChange(createMockWorker('activated'));
  assertEqual(reloadCount3, 0, 'Cancelled pending reload must not fire later on unrelated controllerchange');
});

test('serviceWorker no-controller edge cases: sends SKIP_WAITING, reloads once only after activation without controllerchange, recovers on redundant or postMessage error', async () => {
  // 0. Clean first-ever uncontrolled install (no waiting worker) must stay idle with zero auto-reload
  const envInitial = createMockSwHarness({ controller: null, waiting: null });
  const firstInstall = envInitial.createMockWorker('installing');
  let initialReloads = 0;
  const initialUpdater = registerServiceWorker({
    serviceWorker: envInitial.container,
    reloadPage: () => { initialReloads += 1; },
    onStatusToast: () => {},
  });
  await flushUiMicrotasks();
  envInitial.registration.triggerUpdateFound(firstInstall);
  firstInstall.setState('installed');
  firstInstall.setState('activating');
  firstInstall.setState('activated');
  envInitial.container.triggerControllerChange(firstInstall);
  assertEqual(initialUpdater.getState().status, 'idle');
  assertEqual(initialReloads, 0, 'First-ever uncontrolled install must never auto-reload');

  // 1. Waiting worker with NO current controller: must NOT auto-reload, sends SKIP_WAITING on applyUpdate,
  //    waits through activating, and reloads once upon activated even with NO controllerchange event
  const env1 = createMockSwHarness({ controller: null });
  const waitingNoCtrl = env1.createMockWorker('installed');
  env1.registration.waiting = waitingNoCtrl;
  let reloadCount1 = 0;
  const updater1 = registerServiceWorker({
    serviceWorker: env1.container,
    reloadPage: () => { reloadCount1 += 1; },
    onStatusToast: () => {},
  });
  await flushUiMicrotasks();

  assertEqual(updater1.getState().status, 'available', 'Waiting SW with no controller should surface available state');
  assertEqual(reloadCount1, 0, 'Presence of waiting worker on uncontrolled page must not auto-reload');
  assertEqual(waitingNoCtrl.postedMessages.length, 0);

  // User acts -> sends SKIP_WAITING, does NOT reload before activation is confirmed
  assertEqual(updater1.applyUpdate(), true);
  assertEqual(updater1.getState().status, 'applying');
  assertEqual(waitingNoCtrl.postedMessages.length, 1);
  assertEqual(waitingNoCtrl.postedMessages[0].type, 'SKIP_WAITING');
  assertEqual(reloadCount1, 0, 'Must NOT reload immediately when postMessage sends SKIP_WAITING');
  assertEqual(updater1.applyUpdate(), false, 'Duplicate applyUpdate while activating must no-op');
  assertEqual(waitingNoCtrl.postedMessages.length, 1);

  waitingNoCtrl.setState('activating');
  assertEqual(reloadCount1, 0, 'Must NOT reload while worker is still activating');

  // Activation completes WITHOUT any controllerchange event -> reloads once cleanly
  env1.registration.waiting = null;
  waitingNoCtrl.setState('activated');
  assertEqual(reloadCount1, 1, 'Must reload once after uncontrolled waiting worker activates without controllerchange');
  assertEqual(updater1.getState().status, 'idle');

  // Subsequent controllerchange or activated signals must never cause a duplicate reload
  env1.container.triggerControllerChange(waitingNoCtrl);
  waitingNoCtrl.setState('activated');
  assertEqual(updater1.applyUpdate(), false);
  assertEqual(reloadCount1, 1, 'Must never reload more than once');

  // 2. Uncontrolled: controllerchange observed before worker statechange('activated') waits for activation, then reloads once
  const env2 = createMockSwHarness({ controller: null });
  const waitingBoth = env2.createMockWorker('installed');
  env2.registration.waiting = waitingBoth;
  let reloadCount2 = 0;
  const updater2 = registerServiceWorker({
    serviceWorker: env2.container,
    reloadPage: () => { reloadCount2 += 1; },
    onStatusToast: () => {},
  });
  await flushUiMicrotasks();
  assertEqual(updater2.applyUpdate(), true);
  waitingBoth.setState('activating');
  env2.container.triggerControllerChange(waitingBoth);
  assertEqual(reloadCount2, 0, 'Must wait for applying worker to reach activated before reloading');
  waitingBoth.setState('activated');
  assertEqual(reloadCount2, 1, 'Reloads once after both controllerchange and activated are confirmed');
  env2.container.triggerControllerChange(waitingBoth);
  assertEqual(reloadCount2, 1, 'Duplicate controllerchange must never reload again');

  // 3. Uncontrolled worker becoming redundant before activation recovers cleanly without reloading or sticking
  const env3 = createMockSwHarness({ controller: null });
  const redWorker = env3.createMockWorker('installed');
  env3.registration.waiting = redWorker;
  let reloadCount3 = 0;
  const toasts3 = [];
  const updater3 = registerServiceWorker({
    serviceWorker: env3.container,
    reloadPage: () => { reloadCount3 += 1; },
    onStatusToast: (msg) => toasts3.push(msg),
  });
  await flushUiMicrotasks();
  assertEqual(updater3.applyUpdate(), true);
  assertEqual(redWorker.postedMessages[0].type, 'SKIP_WAITING');
  redWorker.setState('activating');
  env3.registration.waiting = null;
  redWorker.setState('redundant');
  assertEqual(updater3.getState().status, 'idle', 'Redundant worker during uncontrolled apply must reset state');
  assertEqual(reloadCount3, 0, 'Redundant worker must never trigger reload');
  assert(toasts3.some((m) => /could not be applied/i.test(m)));

  // 4. Uncontrolled postMessage failure resets UI cleanly and permits successful retry
  const env4 = createMockSwHarness({ controller: null });
  const postErrWorker = env4.createMockWorker('installed');
  postErrWorker.setThrowOnPost(true);
  env4.registration.waiting = postErrWorker;
  let reloadCount4 = 0;
  const toasts4 = [];
  const updater4 = registerServiceWorker({
    serviceWorker: env4.container,
    reloadPage: () => { reloadCount4 += 1; },
    onStatusToast: (msg) => toasts4.push(msg),
  });
  await flushUiMicrotasks();
  assertEqual(updater4.applyUpdate(), false);
  assertEqual(updater4.getState().status, 'available', 'postMessage failure keeps update available without getting stuck in applying');
  assertEqual(reloadCount4, 0);
  assert(toasts4.some((m) => /Unable to signal update/i.test(m)));

  postErrWorker.setThrowOnPost(false);
  assertEqual(updater4.applyUpdate(), true);
  assertEqual(postErrWorker.postedMessages.length, 1);
  postErrWorker.setState('activated');
  assertEqual(reloadCount4, 1);
});

test('serviceWorker controllerchange guard: waits for applyingWorker activation and ignores unrelated controllerchange events', async () => {
  // 1. Controlled page: controllerchange for applyingWorker observed while activating waits for state === 'activated'
  const envCtrl = createMockSwHarness();
  const initialCtrl = envCtrl.createMockWorker('activated');
  const requestedSw = envCtrl.createMockWorker('installed');
  envCtrl.container.controller = initialCtrl;
  envCtrl.registration.active = initialCtrl;
  envCtrl.registration.waiting = requestedSw;

  let reloadCtrl = 0;
  const updaterCtrl = registerServiceWorker({
    serviceWorker: envCtrl.container,
    reloadPage: () => { reloadCtrl += 1; },
    onStatusToast: () => {},
  });
  await flushUiMicrotasks();

  assertEqual(updaterCtrl.applyUpdate(), true);
  assertEqual(updaterCtrl.getState().status, 'applying');
  requestedSw.setState('activating');
  envCtrl.container.triggerControllerChange(requestedSw);
  assertEqual(reloadCtrl, 0, 'Must not reload while applyingWorker is still activating');
  requestedSw.setState('activated');
  assertEqual(reloadCtrl, 1, 'Must reload once after controller === applyingWorker and applyingWorker reaches activated');

  // 2. Unrelated controllerchange must NOT trigger reload while requested worker remains unactivated
  const envUnrel = createMockSwHarness();
  const baseCtrl = envUnrel.createMockWorker('activated');
  const targetSw = envUnrel.createMockWorker('installed');
  const unrelatedSw = envUnrel.createMockWorker('activated');
  envUnrel.container.controller = baseCtrl;
  envUnrel.registration.active = baseCtrl;
  envUnrel.registration.waiting = targetSw;

  let reloadUnrel = 0;
  const updaterUnrel = registerServiceWorker({
    serviceWorker: envUnrel.container,
    reloadPage: () => { reloadUnrel += 1; },
    onStatusToast: () => {},
  });
  await flushUiMicrotasks();

  assertEqual(updaterUnrel.applyUpdate(), true);
  targetSw.setState('activating');
  // Another unrelated worker triggers controllerchange while targetSw has not activated
  envUnrel.container.triggerControllerChange(unrelatedSw);
  assertEqual(reloadUnrel, 0, 'Unrelated controllerchange must not reload page while requested worker is unactivated');
  assertEqual(updaterUnrel.getState().status, 'applying');

  // Even if targetSw emits activated while unrelatedSw remains the controller, controlled update must not falsely reload for unrelatedSw
  targetSw.setState('activated');
  assertEqual(reloadUnrel, 0, 'Must not reload while active controller belongs to an unrelated worker');

  // Reload occurs cleanly only if targetSw itself becomes controller as an activated worker
  envUnrel.container.triggerControllerChange(targetSw);
  assertEqual(reloadUnrel, 1);

  // 3. Uncontrolled page: unrelated controllerchange while applyingWorker stays unactivated must NOT trigger reload
  const envNoCtrlUnrel = createMockSwHarness({ controller: null });
  const targetNoCtrl = envNoCtrlUnrel.createMockWorker('installed');
  const otherNoCtrl = envNoCtrlUnrel.createMockWorker('activated');
  envNoCtrlUnrel.registration.waiting = targetNoCtrl;

  let reloadNoCtrlUnrel = 0;
  const updaterNoCtrlUnrel = registerServiceWorker({
    serviceWorker: envNoCtrlUnrel.container,
    reloadPage: () => { reloadNoCtrlUnrel += 1; },
    onStatusToast: () => {},
  });
  await flushUiMicrotasks();

  assertEqual(updaterNoCtrlUnrel.applyUpdate(), true);
  targetNoCtrl.setState('activating');
  envNoCtrlUnrel.container.triggerControllerChange(otherNoCtrl);
  assertEqual(reloadNoCtrlUnrel, 0, 'Uncontrolled pending update must not reload on unrelated controllerchange');
  targetNoCtrl.setState('redundant');
  assertEqual(updaterNoCtrlUnrel.getState().status, 'idle');
  assertEqual(reloadNoCtrlUnrel, 0);
});

test('streaks optimization equivalence: single-pass safeToSpend and incremental historical resolver match reference oracle across complex histories', async () => {
  // Independent naive reference oracle matching pre-optimization behavior day-by-day
  function referenceHistoricalCap(state, dateStr) {
    parseCivilDate(dateStr);
    const period = Object.values(state.periods || {}).find(
      (p) => p.startDate <= dateStr && dateStr <= p.endDate
    );
    if (!period || !state.onboardingCompleted) return period ? 0 : null;

    const filteredLedger = (state.ledger || []).filter(
      (e) =>
        e.effectiveDate <= dateStr &&
        !(e.type === 'transfer' && e.transferKind === 'rollover_sweep')
    );
    const balances = computeBucketBalances(filteredLedger);
    const rawInstances = state.fixedExpenseInstances?.[period.periodKey] ?? [];
    let unpaidFixedBig = 0n;
    for (const rawInst of rawInstances) {
      const maskedInst = {
        ...rawInst,
        isCarriedOver: false,
        manualSettlement:
          rawInst.manualSettlement && rawInst.manualSettlement.effectiveDate > dateStr
            ? null
            : rawInst.manualSettlement,
      };
      unpaidFixedBig += BigInt(deriveFixedInstanceState(maskedInst, filteredLedger).remainingUnpaidPaise);
    }

    let savedBig = 0n;
    let withdrawnBig = 0n;
    let expTodayBig = 0n;
    let sameDayRefBig = 0n;
    const byId = new Map(filteredLedger.map((e) => [e.id, e]));
    for (const e of filteredLedger) {
      const amt = BigInt(e.amountPaise);
      if (e.periodKey === period.periodKey && e.type === 'transfer') {
        if (e.transferKind === 'save') savedBig += amt;
        else if (e.transferKind === 'withdraw_savings') withdrawnBig += amt;
      }
      if (e.effectiveDate === dateStr) {
        if (e.type === 'expense') expTodayBig += amt;
        else if (
          e.type === 'refund' &&
          e.relatedEntryId !== null &&
          e.relatedEffectiveDate === dateStr &&
          byId.get(e.relatedEntryId)?.type === 'expense'
        ) {
          sameDayRefBig += amt;
        }
      }
    }
    const netSavedBig = savedBig > withdrawnBig ? savedBig - withdrawnBig : 0n;
    const unfulfilledBig =
      BigInt(state.settings.monthlySavingsTargetPaise) > netSavedBig
        ? BigInt(state.settings.monthlySavingsTargetPaise) - netSavedBig
        : 0n;
    const spentTodayBig = expTodayBig > sameDayRefBig ? expTodayBig - sameDayRefBig : 0n;
    const poolTodayBaseBig =
      BigInt(balances.spendableBalance) -
      unpaidFixedBig -
      unfulfilledBig -
      BigInt(state.settings.protectedReservePaise) +
      spentTodayBig;
    if (poolTodayBaseBig <= 0n) return 0;
    const rawDiff = diffDays(dateStr, period.endDate);
    const daysRemaining = rawDiff >= 0 ? rawDiff + 1 : 1;
    return calculateSafeDailySpend(Number(poolTodayBaseBig), daysRemaining);
  }

  let today = '2026-09-05';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.completeOnboarding({
    onboardingDate: '2026-09-05',
    cycleStartDay: 1,
    openingCashPaise: 150000,
    openingUpiPaise: 300000,
    openingSavingsPaise: 50000,
    monthlySavingsTargetPaise: 50000,
    protectedReservePaise: 40000,
    rolloverMode: 'cap_carryover',
  });
  store.updateSettings({ rolloverMode: 'cap_carryover', carryoverCapPaise: 120000 });

  // Fixed rules for recurring monthly commitments (partial, full, skipped, settleOnPayment, reopen refund)
  const rentRule = store.addFixedRule({
    title: 'Rent',
    defaultAmountPaise: 100000,
    category: 'utilities_recharge',
    preferredBucket: 'upi',
    dueDay: 10,
  });
  const netRule = store.addFixedRule({
    title: 'Internet',
    defaultAmountPaise: 20000,
    category: 'utilities_recharge',
    preferredBucket: 'upi',
    dueDay: 15,
  });
  const gymRule = store.addFixedRule({
    title: 'Gym',
    defaultAmountPaise: 15000,
    category: 'utilities_recharge',
    preferredBucket: 'cash',
    dueDay: 20,
  });
  const waterRule = store.addFixedRule({
    title: 'Water',
    defaultAmountPaise: 12000,
    category: 'utilities_recharge',
    preferredBucket: 'upi',
    dueDay: 24,
  });

  // Period 1 (Sept 2026): advance within cycle to Sept 30, then log backdated/out-of-order transactions
  today = '2026-09-30';
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'shopping',
    amountPaise: 30000,
    effectiveDate: '2026-09-12',
    note: 'Clothes',
  });
  const { entry: sepExp } = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'shopping',
    amountPaise: 25000,
    effectiveDate: '2026-09-08',
    note: 'Refunded later',
  });
  store.logTransaction({
    type: 'refund',
    bucket: 'upi',
    category: 'shopping',
    relatedEntryId: sepExp.id,
    relatedEffectiveDate: '2026-09-08',
    confirmCrossBucket: false,
    amountPaise: 25000,
    effectiveDate: '2026-09-10',
    note: 'Cross-day refund',
  });
  const { entry: sameDayExp } = store.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'chai_snacks',
    amountPaise: 12000,
    effectiveDate: '2026-09-10',
    note: 'Same day return',
  });
  store.logTransaction({
    type: 'refund',
    bucket: 'cash',
    category: 'chai_snacks',
    relatedEntryId: sameDayExp.id,
    relatedEffectiveDate: '2026-09-10',
    confirmCrossBucket: false,
    amountPaise: 12000,
    effectiveDate: '2026-09-10',
    note: 'Same day full refund',
  });
  store.logTransaction({
    type: 'transfer',
    transferKind: 'save',
    fromBucket: 'upi',
    toBucket: 'savings',
    amountPaise: 30000,
    effectiveDate: '2026-09-14',
    note: 'Mid-Sep save',
  });
  store.logTransaction({
    type: 'transfer',
    transferKind: 'withdraw_savings',
    fromBucket: 'savings',
    toBucket: 'upi',
    amountPaise: 10000,
    effectiveDate: '2026-09-20',
    note: 'Partial withdraw',
  });

  const sepNetInst = `fxi_2026-09-01_${netRule.id}`;
  const sepNetPay = store.payFixedBill({
    instanceId: sepNetInst,
    amountPaise: 20000,
    bucket: 'upi',
    effectiveDate: '2026-09-15',
  });
  // Refund on fixed payment reopening it on Sept 18
  store.logTransaction({
    type: 'refund',
    bucket: 'upi',
    category: 'utilities_recharge',
    relatedEntryId: sepNetPay.id,
    relatedEffectiveDate: '2026-09-15',
    confirmCrossBucket: false,
    reopenFixedBill: true,
    amountPaise: 10000,
    effectiveDate: '2026-09-18',
    note: 'Reopen net bill',
  });
  // Settle water bill for less than expected amount via settleOnPayment
  store.payFixedBill({
    instanceId: `fxi_2026-09-01_${waterRule.id}`,
    amountPaise: 8000,
    bucket: 'upi',
    effectiveDate: '2026-09-24',
    settleOnPayment: true,
  });
  store.skipFixedBill(`fxi_2026-09-01_${gymRule.id}`);
  // Rent intentionally left partial (carried over on rollover)
  store.payFixedBill({
    instanceId: `fxi_2026-09-01_${rentRule.id}`,
    amountPaise: 40000,
    bucket: 'upi',
    effectiveDate: '2026-09-10',
  });

  // Advance across Sept -> Oct -> Nov -> Dec (multiple rollovers + income + unlinked refund)
  today = '2026-10-18';
  store.syncPeriodsToDate(today);
  store.logTransaction({
    type: 'allowance',
    bucket: 'upi',
    amountPaise: 250000,
    effectiveDate: '2026-10-02',
    note: 'Oct allowance',
  });
  store.payFixedBill({
    instanceId: `fxi_carry_fxi_2026-09-01_${rentRule.id}`,
    amountPaise: 60000,
    bucket: 'upi',
    effectiveDate: '2026-10-05',
  });
  store.logTransaction({
    type: 'refund',
    bucket: 'cash',
    category: 'other',
    relatedEntryId: null,
    relatedEffectiveDate: null,
    confirmCrossBucket: false,
    amountPaise: 5000,
    effectiveDate: '2026-10-11',
    note: 'Unlinked cash refund above spend',
  });

  today = '2026-12-08';
  store.syncPeriodsToDate(today);
  store.logTransaction({
    type: 'allowance',
    bucket: 'upi',
    amountPaise: 250000,
    effectiveDate: '2026-12-01',
    note: 'Dec allowance',
  });
  store.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'food_mess',
    amountPaise: 99000,
    effectiveDate: '2026-12-08',
    note: 'Today unfinished big expense must not break yesterday streak',
  });

  // Reference oracle for active computeSafeToSpend() covering all 12 result fields
  function referenceComputeSafeToSpend(state, targetToday) {
    parseCivilDate(targetToday);
    const activePeriod = getActivePeriod(state);
    if (!activePeriod || !state.onboardingCompleted) {
      return {
        hasActivePeriod: false,
        daysRemaining: 0,
        spendableBalancePaise: 0,
        unpaidFixedPaise: 0,
        unfulfilledSavingsPaise: 0,
        protectedReservePaise: 0,
        spentTodayPaise: 0,
        dailyCapTodayPaise: 0,
        safeToSpendTodayPaise: 0,
        overspentTodayPaise: 0,
        deficitPaise: 0,
        paceStatus: 'green',
      };
    }

    const rawDiff = diffDays(targetToday, activePeriod.endDate);
    const daysRemaining = rawDiff >= 0 ? rawDiff + 1 : 1;
    const balances = computeBucketBalances(state.ledger);
    const spendableBig = BigInt(balances.spendableBalance);
    const unpaidFixedPaise = computeUnpaidFixedTotal(state, activePeriod.periodKey);
    const unpaidFixedBig = BigInt(unpaidFixedPaise);

    let savedInPeriodBig = 0n;
    let withdrawnFromSavingsBig = 0n;
    let expensesTodayBig = 0n;
    let sameDayRefundsTodayBig = 0n;
    const entriesById = new Map(state.ledger.map((e) => [e.id, e]));

    for (const entry of state.ledger) {
      const amt = BigInt(entry.amountPaise);
      if (entry.periodKey === activePeriod.periodKey && entry.type === 'transfer') {
        if (entry.transferKind === 'save') savedInPeriodBig += amt;
        else if (entry.transferKind === 'withdraw_savings') withdrawnFromSavingsBig += amt;
      }
      if (entry.effectiveDate === targetToday) {
        if (entry.type === 'expense') {
          expensesTodayBig += amt;
        } else if (
          entry.type === 'refund' &&
          entry.relatedEntryId !== null &&
          entry.relatedEffectiveDate === targetToday
        ) {
          const linked = entriesById.get(entry.relatedEntryId);
          if (linked && linked.type === 'expense') {
            sameDayRefundsTodayBig += amt;
          }
        }
      }
    }

    const netSavedBig =
      savedInPeriodBig > withdrawnFromSavingsBig
        ? savedInPeriodBig - withdrawnFromSavingsBig
        : 0n;
    const savingsTargetBig = BigInt(state.settings.monthlySavingsTargetPaise);
    const unfulfilledSavingsBig =
      savingsTargetBig > netSavedBig ? savingsTargetBig - netSavedBig : 0n;
    const protectedReserveBig = BigInt(state.settings.protectedReservePaise);
    const poolNowBig =
      spendableBig - unpaidFixedBig - unfulfilledSavingsBig - protectedReserveBig;
    const spentTodayBig =
      expensesTodayBig > sameDayRefundsTodayBig
        ? expensesTodayBig - sameDayRefundsTodayBig
        : 0n;
    const poolTodayBaseBig = poolNowBig + spentTodayBig;

    let dailyCapTodayPaise = 0;
    let safeToSpendBig = 0n;
    let overspentTodayBig = 0n;
    let deficitBig = 0n;
    if (poolTodayBaseBig <= 0n) {
      dailyCapTodayPaise = 0;
      safeToSpendBig = 0n;
      deficitBig = poolTodayBaseBig < 0n ? -poolTodayBaseBig : 0n;
      overspentTodayBig = spentTodayBig;
    } else {
      dailyCapTodayPaise = calculateSafeDailySpend(Number(poolTodayBaseBig), daysRemaining);
      const dailyCapBig = BigInt(dailyCapTodayPaise);
      deficitBig = 0n;
      if (spentTodayBig <= dailyCapBig) {
        safeToSpendBig = dailyCapBig - spentTodayBig;
        overspentTodayBig = 0n;
      } else {
        safeToSpendBig = 0n;
        overspentTodayBig = spentTodayBig - dailyCapBig;
      }
    }

    let paceStatus = 'green';
    if (deficitBig > 0n || overspentTodayBig > 0n) {
      paceStatus = 'red';
    } else if (dailyCapTodayPaise === 0) {
      paceStatus = 'yellow';
    } else if (spentTodayBig * 100n >= BigInt(dailyCapTodayPaise) * 75n) {
      paceStatus = 'yellow';
    }

    return {
      hasActivePeriod: true,
      daysRemaining,
      spendableBalancePaise: balances.spendableBalance,
      unpaidFixedPaise,
      unfulfilledSavingsPaise: Number(unfulfilledSavingsBig),
      protectedReservePaise: Number(protectedReserveBig),
      spentTodayPaise: Number(spentTodayBig),
      dailyCapTodayPaise,
      safeToSpendTodayPaise: Number(safeToSpendBig),
      overspentTodayPaise: Number(overspentTodayBig),
      deficitPaise: Number(deficitBig),
      paceStatus,
    };
  }

  function assertSafeToSpendParity(targetState, targetToday, label) {
    const actual = computeSafeToSpend(targetState, targetToday);
    const expected = referenceComputeSafeToSpend(targetState, targetToday);
    for (const key of [
      'hasActivePeriod',
      'daysRemaining',
      'spendableBalancePaise',
      'unpaidFixedPaise',
      'unfulfilledSavingsPaise',
      'protectedReservePaise',
      'spentTodayPaise',
      'dailyCapTodayPaise',
      'safeToSpendTodayPaise',
      'overspentTodayPaise',
      'deficitPaise',
      'paceStatus',
    ]) {
      assertEqual(actual[key], expected[key], `${label}: computeSafeToSpend.${key}`);
    }
    return actual;
  }

  function computeReferenceStreaks(targetState, todayStr) {
    const startDate = resolveTrackingStartDate(targetState);
    if (!startDate) {
      return {
        withinBudgetStreak: 0,
        noSpendStreak: 0,
        trackingStartDate: null,
        lastCompletedDate: null,
      };
    }
    const yesterday = addDays(todayStr, -1);
    if (yesterday < startDate) {
      return {
        withinBudgetStreak: 0,
        noSpendStreak: 0,
        trackingStartDate: startDate,
        lastCompletedDate: null,
      };
    }
    const spendMap = computeDailyEligibleSpendMap(targetState.ledger);
    const snapshots = targetState.dailyCapSnapshots || {};
    let refNoSpend = 0;
    let refNoBroken = false;
    let refWithin = 0;
    let refWithinBroken = false;
    for (let d = yesterday; d >= startDate; d = addDays(d, -1)) {
      const period = Object.values(targetState.periods || {}).find(
        (p) => p.startDate <= d && d <= p.endDate
      );
      if (!period) break;
      const s = spendMap.get(d) ?? 0n;
      if (!refNoBroken) {
        if (s === 0n) refNoSpend += 1;
        else refNoBroken = true;
      }
      if (!refWithinBroken) {
        const capNum =
          typeof snapshots[d] === 'number' && Number.isSafeInteger(snapshots[d])
            ? snapshots[d]
            : referenceHistoricalCap(targetState, d);
        if (capNum === null) refWithinBroken = true;
        else if (s <= BigInt(capNum)) refWithin += 1;
        else refWithinBroken = true;
      }
      if (refNoBroken && refWithinBroken) break;
    }
    return {
      withinBudgetStreak: refWithin,
      noSpendStreak: refNoSpend,
      trackingStartDate: startDate,
      lastCompletedDate: yesterday,
    };
  }

  // Verify single-pass computeSafeToSpend matches standalone reference across all 12 fields & pace regimes
  const liveState = store.getState();
  const liveSts = assertSafeToSpendParity(liveState, today, 'live overspent red state');
  assert(liveSts.hasActivePeriod && liveSts.dailyCapTodayPaise >= 0);

  // Active green-pace state (with same-day partial refund + unpaid fixed + unfulfilled savings)
  const greenState = structuredClone(liveState);
  greenState.ledger = greenState.ledger.filter((e) => e.effectiveDate !== today);
  greenState.fixedExpenseInstances['2026-12-01'].push({
    instanceId: 'fxi_dec_extra_unpaid',
    ruleId: netRule.id,
    periodKey: '2026-12-01',
    titleSnapshot: 'Extra unpaid bill',
    expectedAmountPaise: 30000,
    category: 'utilities_recharge',
    preferredBucket: 'upi',
    dueDay: 15,
    isSkipped: false,
    manualSettlement: null,
    isCarriedOver: false,
    originPeriodKey: null,
  });
  greenState.ledger.push(
    {
      id: 'dec_green_topup',
      createdAt: '2026-12-02T10:00:00.000Z',
      effectiveDate: '2026-12-02',
      periodKey: '2026-12-01',
      type: 'income',
      source: 'freelance',
      bucket: 'upi',
      amountPaise: 800000,
      note: 'Topup for green/yellow pace check',
    },
    {
      id: 'dec_save_partial',
      createdAt: '2026-12-03T10:00:00.000Z',
      effectiveDate: '2026-12-03',
      periodKey: '2026-12-01',
      type: 'transfer',
      transferKind: 'save',
      fromBucket: 'upi',
      toBucket: 'savings',
      amountPaise: 15000,
      note: 'Partial Dec save',
    },
    {
      id: 'dec_today_exp',
      createdAt: '2026-12-08T10:00:00.000Z',
      effectiveDate: today,
      periodKey: '2026-12-01',
      type: 'expense',
      bucket: 'upi',
      category: 'food_mess',
      amountPaise: 5000,
      note: 'Today lunch',
    },
    {
      id: 'dec_today_same_ref',
      createdAt: '2026-12-08T11:00:00.000Z',
      effectiveDate: today,
      periodKey: '2026-12-01',
      type: 'refund',
      bucket: 'upi',
      category: 'food_mess',
      relatedEntryId: 'dec_today_exp',
      relatedEffectiveDate: today,
      amountPaise: 2000,
      note: 'Partial same-day refund',
    }
  );
  const greenRes = assertSafeToSpendParity(greenState, today, 'active green pace');
  assertEqual(greenRes.paceStatus, 'green');
  assert(greenRes.unpaidFixedPaise > 0 && greenRes.unfulfilledSavingsPaise > 0 && greenRes.spentTodayPaise === 3000);

  // Active yellow-pace state (>= 75% of daily cap spent today)
  const yellowState = structuredClone(greenState);
  const yellowExtra = Math.floor((greenRes.dailyCapTodayPaise * 80) / 100) - greenRes.spentTodayPaise;
  yellowState.ledger.push({
    id: 'dec_today_yellow_exp',
    createdAt: '2026-12-08T12:00:00.000Z',
    effectiveDate: today,
    periodKey: '2026-12-01',
    type: 'expense',
    bucket: 'upi',
    category: 'shopping',
    amountPaise: yellowExtra,
    note: 'Push into yellow band',
  });
  const yellowRes = assertSafeToSpendParity(yellowState, today, 'active yellow pace');
  assertEqual(yellowRes.paceStatus, 'yellow');

  // Deficit red-pace state (protected reserve exceeds spendable balance)
  const deficitState = structuredClone(greenState);
  deficitState.settings.protectedReservePaise = 99999999;
  const deficitRes = assertSafeToSpendParity(deficitState, today, 'deficit red pace');
  assertEqual(deficitRes.dailyCapTodayPaise, 0);
  assertEqual(deficitRes.paceStatus, 'red');
  assert(deficitRes.deficitPaise > 0);

  // Pre-onboarding / inactive zeroed parity
  const preOnboardingState = structuredClone(greenState);
  preOnboardingState.onboardingCompleted = false;
  const preOnbRes = assertSafeToSpendParity(preOnboardingState, today, 'pre-onboarding state');
  assertEqual(preOnbRes.hasActivePeriod, false);

  // Strip snapshots to force full incremental resolution over 94 days (2026-09-05 .. 2026-12-07)
  const unsealedState = store.getState();
  unsealedState.dailyCapSnapshots = {};
  // Inject a synthetic pre-payment fixed refund + manualSettlement edge case cleanly on a clone to verify fallback and timeline breakpoints
  const fallbackClone = structuredClone(unsealedState);
  const sepNetObj = fallbackClone.fixedExpenseInstances['2026-09-01'].find(
    (inst) => inst.instanceId === sepNetInst
  );
  sepNetObj.manualSettlement = {
    id: 'ms_sep_net',
    effectiveDate: '2026-09-22',
    createdAt: '2026-09-22T10:00:00.000Z',
  };
  fallbackClone.ledger.unshift({
    id: 'synthetic_prepay_refund',
    createdAt: '2026-09-06T09:00:00.000Z',
    effectiveDate: '2026-09-07',
    periodKey: '2026-09-01',
    type: 'refund',
    bucket: 'upi',
    amountPaise: 5000,
    category: 'utilities_recharge',
    note: 'Synthetic earlier-dated refund linked to later Sept 10 rent pay',
    relatedEntryId: fallbackClone.ledger.find((e) => e.instanceId === `fxi_2026-09-01_${rentRule.id}`).id,
    relatedEffectiveDate: '2026-09-10',
    reopenFixedBill: false,
  });

  for (const variant of [unsealedState, fallbackClone]) {
    const resolver = createHistoricalDailyCapResolver(variant);
    for (let d = '2026-12-07'; d >= '2026-09-05'; d = addDays(d, -1)) {
      const expected = referenceHistoricalCap(variant, d);
      const viaSingle = computeHistoricalDailyCapForDate(variant, d);
      const viaResolver = resolver.getCapForDate(d);
      assertEqual(viaSingle, expected, `Single historical cap mismatch on ${d}`);
      assertEqual(viaResolver, expected, `Incremental resolver cap mismatch on ${d}`);
    }
    // Out-of-order fallback followed by re-querying an earlier date on the same resolver
    assertEqual(resolver.getCapForDate('2026-11-15'), referenceHistoricalCap(variant, '2026-11-15'));
    assertEqual(resolver.getCapForDate('2026-12-07'), referenceHistoricalCap(variant, '2026-12-07'));
    assertEqual(resolver.getCapForDate('2026-09-12'), referenceHistoricalCap(variant, '2026-09-12'));
    assertEqual(resolver.getCapForDate('2026-09-05'), referenceHistoricalCap(variant, '2026-09-05'));

    // Mid-run fallback test: interrupt a partially-walked resolver with a later fallback query, then continue walking earlier unvisited dates
    const midResolver = createHistoricalDailyCapResolver(variant);
    for (const dMidPre of ['2026-12-07', '2026-10-18', '2026-09-25', '2026-09-20']) {
      assertEqual(midResolver.getCapForDate(dMidPre), referenceHistoricalCap(variant, dMidPre), `midResolver pre-fallback mismatch on ${dMidPre}`);
    }
    assertEqual(midResolver.getCapForDate('2026-11-15'), referenceHistoricalCap(variant, '2026-11-15'), 'midResolver later fallback query');
    assertEqual(midResolver.getCapForDate('2026-12-05'), referenceHistoricalCap(variant, '2026-12-05'), 'midResolver second later fallback query');
    for (const dMidPost of ['2026-09-18', '2026-09-14', '2026-09-10', '2026-09-05']) {
      assertEqual(midResolver.getCapForDate(dMidPost), referenceHistoricalCap(variant, dMidPost), `midResolver post-fallback earlier date mismatch on ${dMidPost}`);
    }
    assertEqual(midResolver.getCapForDate('2026-09-20'), referenceHistoricalCap(variant, '2026-09-20'), 'midResolver later-than-frontier re-query after resuming backward');

    // Reference computeStreaks check via oracle caps
    const expectedUnsealedStreaks = computeReferenceStreaks(variant, '2026-12-08');
    const gotStreaks = computeStreaks(variant, '2026-12-08');
    assertEqual(gotStreaks.noSpendStreak, expectedUnsealedStreaks.noSpendStreak, 'Optimized noSpendStreak must match reference oracle');
    assertEqual(gotStreaks.withinBudgetStreak, expectedUnsealedStreaks.withinBudgetStreak, 'Optimized withinBudgetStreak must match reference oracle');
    assertEqual(gotStreaks.trackingStartDate, expectedUnsealedStreaks.trackingStartDate);
    assertEqual(gotStreaks.lastCompletedDate, expectedUnsealedStreaks.lastCompletedDate);

    // Mixed partial snapshots with holes + sealed snapshot authoritative overrides checked strictly against oracle
    const partialSnapState = structuredClone(variant);
    partialSnapState.dailyCapSnapshots = {
      '2026-12-06': 100,
      '2026-11-20': 9999999,
      '2026-10-01': 50000,
    };
    const expectedPartialStreaks = computeReferenceStreaks(partialSnapState, '2026-12-08');
    const partialGot = computeStreaks(partialSnapState, '2026-12-08');
    assertEqual(partialGot.withinBudgetStreak, expectedPartialStreaks.withinBudgetStreak, 'Partial snapshot withinBudgetStreak must match reference oracle');
    assertEqual(partialGot.noSpendStreak, expectedPartialStreaks.noSpendStreak, 'Partial snapshot noSpendStreak must match reference oracle');
    assertEqual(partialGot.trackingStartDate, expectedPartialStreaks.trackingStartDate);
    assertEqual(partialGot.lastCompletedDate, expectedPartialStreaks.lastCompletedDate);

    // Authoritative sealed-override subcases on an expense day ('2026-12-05' spend = 5000):
    // tighter sealed cap must break streak early; generous sealed cap must bridge into subsequent unsealed days
    const partialOverrideBase = structuredClone(variant);
    partialOverrideBase.ledger.push({
      id: 'dec05_partial_test_exp',
      createdAt: '2026-12-05T14:00:00.000Z',
      effectiveDate: '2026-12-05',
      periodKey: '2026-12-01',
      type: 'expense',
      bucket: 'upi',
      category: 'chai_snacks',
      amountPaise: 5000,
      note: 'Partial snapshot boundary spend',
    });

    const tightOverrideState = structuredClone(partialOverrideBase);
    tightOverrideState.dailyCapSnapshots = {
      '2026-12-06': 50000,
      '2026-12-05': 2000, // Tighter than 5000 spend despite higher unsealed historical cap
      '2026-12-04': 500000,
    };
    const expectedTight = computeReferenceStreaks(tightOverrideState, '2026-12-08');
    const gotTight = computeStreaks(tightOverrideState, '2026-12-08');
    assertEqual(expectedTight.withinBudgetStreak, 2, 'Tight sealed snapshot on Dec 5 limits streak to Dec 7 + Dec 6');
    assertEqual(gotTight.withinBudgetStreak, expectedTight.withinBudgetStreak, 'computeStreaks must respect tighter sealed cap over unsealed cap');
    assertEqual(gotTight.noSpendStreak, expectedTight.noSpendStreak, 'noSpendStreak matches oracle under tight sealed override');

    const generousOverrideState = structuredClone(partialOverrideBase);
    generousOverrideState.dailyCapSnapshots = {
      '2026-12-05': 9999999, // Only Dec 5 sealed generously; Dec 7, Dec 6, Dec 4.. remain unsealed
      '2026-10-05': 75000,   // Sealed override on carried-rent bill payment date
    };
    const expectedGenerous = computeReferenceStreaks(generousOverrideState, '2026-12-08');
    const gotGenerous = computeStreaks(generousOverrideState, '2026-12-08');
    assert(expectedGenerous.withinBudgetStreak > 2, 'Generous sealed cap on Dec 5 bridges into unsealed history');
    assertEqual(gotGenerous.withinBudgetStreak, expectedGenerous.withinBudgetStreak, 'computeStreaks must bridge mixed sealed/unsealed caps identically to oracle');
    assertEqual(gotGenerous.noSpendStreak, expectedGenerous.noSpendStreak, 'noSpendStreak matches oracle under generous sealed override');
  }

  // Re-seal through store.restoreCompleteBackup() (exercises sealMissingPastDailyCaps with fast resolver)
  const backupWithoutSnapshots = JSON.parse(store.exportBackup());
  backupWithoutSnapshots.dailyCapSnapshots = {};
  const storeRestored = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-08' });
  await storeRestored.restoreCompleteBackup(JSON.stringify(backupWithoutSnapshots));
  const sealedCaps = storeRestored.getState().dailyCapSnapshots;
  for (let d = '2026-12-07'; d >= '2026-09-05'; d = addDays(d, -1)) {
    assertEqual(sealedCaps[d], referenceHistoricalCap(unsealedState, d), `Sealed snapshot mismatch on ${d}`);
  }
});

test('streaks performance & edge cases: multi-year unsealed history, missing period gaps, onboarding boundaries, and unsorted legacy start date', () => {
  // Build 3-year state (~1,095 days: 2024-01-01 .. 2026-12-30, including 2024 leap year, 36 periods, ~3,600 entries, 6 fixed bills/period)
  const periods = {};
  const fixedExpenseInstances = {};
  const ledger = [];
  let cursorStart = '2024-01-01';
  for (let p = 0; p < 36; p += 1) {
    const startDate = cursorStart;
    const parsedStart = parseCivilDate(startDate);
    const nextMonth = parsedStart.month === 12 ? { year: parsedStart.year + 1, month: 1 } : { year: parsedStart.year, month: parsedStart.month + 1 };
    const nextStart = formatCivilDate(nextMonth.year, nextMonth.month, 1);
    const endDate = addDays(nextStart, -1);
    const isLast = p === 35;

    periods[startDate] = {
      periodKey: startDate,
      startDate,
      endDate,
      cycleStartDaySnapshot: 1,
      status: isLast ? 'active' : 'closed',
      rolloverApplied: !isLast,
      rolloverSweptPaise: 0,
      closedAt: isLast ? null : `${nextStart}T00:00:00.000Z`,
      summary: null,
    };

    // Allowance on day 1 of each month
    ledger.push({
      id: `allow_${p}`,
      createdAt: `${startDate}T08:00:00.000Z`,
      effectiveDate: startDate,
      periodKey: startDate,
      type: 'allowance',
      bucket: 'upi',
      amountPaise: 1500000, // ₹15,000/mo -> ₹500/day
      note: `Allowance ${p}`,
    });

    // 6 fixed bills per period (some paid, 1 skipped)
    const periodInstances = [];
    for (let f = 0; f < 6; f += 1) {
      const instanceId = `fxi_${startDate}_r${f}`;
      periodInstances.push({
        instanceId,
        ruleId: `r${f}`,
        periodKey: startDate,
        titleSnapshot: `Bill ${f}`,
        expectedAmountPaise: 20000,
        category: 'utilities_recharge',
        preferredBucket: 'upi',
        dueDay: 5 + f,
        isSkipped: f === 5,
        manualSettlement: null,
        isCarriedOver: false,
        originPeriodKey: null,
      });
      if (f < 5) {
        const payDate = formatCivilDate(parsedStart.year, parsedStart.month, 5 + f);
        ledger.push({
          id: `fpay_${p}_${f}`,
          createdAt: `${payDate}T09:00:00.000Z`,
          effectiveDate: payDate,
          periodKey: startDate,
          type: 'fixed_expense',
          bucket: 'upi',
          category: 'utilities_recharge',
          amountPaise: 20000,
          instanceId,
          note: `Fixed ${f}`,
        });
      }
    }
    fixedExpenseInstances[startDate] = periodInstances;

    // Daily small expense every 2nd day inside budget (except last 10 completed days have zero spend)
    for (let d = startDate; d <= endDate; d = addDays(d, 1)) {
      if (d >= '2026-12-20') continue;
      if (diffDays(startDate, d) % 2 === 0) {
        ledger.push({
          id: `exp_${d}`,
          createdAt: `${d}T12:00:00.000Z`,
          effectiveDate: d,
          periodKey: startDate,
          type: 'expense',
          bucket: 'upi',
          category: 'food_mess',
          amountPaise: 15000, // ₹150 <= ~₹380+/day cap
          note: 'Daily meal',
        });
      }
    }

    cursorStart = nextStart;
  }

  // Unsorted ledger check + opening balance on 2024-01-01
  ledger.push({
    id: 'open_bal',
    createdAt: '2024-01-01T00:01:00.000Z',
    effectiveDate: '2024-01-01',
    periodKey: '2024-01-01',
    type: 'adjustment',
    bucket: 'upi',
    direction: 'credit',
    amountPaise: 500000,
    reason: 'opening_balance',
    note: 'Opening',
  });

  const longState = {
    schemaVersion: SCHEMA_VERSION,
    onboardingCompleted: true,
    onboardingDate: '2024-01-01',
    settings: {
      cycleStartDay: 1,
      monthlySavingsTargetPaise: 100000,
      protectedReservePaise: 50000,
      rolloverMode: 'carry_forward',
      carryoverCapPaise: 0,
      pendingCycleStartDay: null,
      defaultSpendBucket: 'upi',
    },
    allowancePlan: { expectedMonthlyPaise: 1500000 },
    periods,
    fixedExpenseRules: [],
    fixedExpenseInstances,
    recurringRules: [],
    recurringOccurrences: [],
    ledger: [...ledger].reverse(), // Intentionally reversed to test unsorted ledger resilience
    dailyCapSnapshots: {},
    splitEntries: [],
    savingsGoals: [],
    quickSpendShortcuts: [],
  };

  const evalToday = '2026-12-30';
  const t0 = performance.now();
  const unsealedStreaks = computeStreaks(longState, evalToday);
  const elapsedMs = performance.now() - t0;

  assertEqual(unsealedStreaks.trackingStartDate, '2024-01-01');
  assertEqual(unsealedStreaks.lastCompletedDate, '2026-12-29');
  assertEqual(unsealedStreaks.noSpendStreak, 10, '2026-12-20..2026-12-29 have 0 spend');
  assertEqual(unsealedStreaks.withinBudgetStreak, 1094, 'All 1,094 completed days from 2024-01-01..2026-12-29 stayed within budget across leap-year 2024');
  assert(elapsedMs < 3000, `Expected linear-time 3-year unsealed computeStreaks (< 3000ms), got ${elapsedMs.toFixed(1)}ms`);

  // Correctness across boundary dates (start, fixed due date, month-end, leap day, year-end, last spend, end)
  const longResolver = createHistoricalDailyCapResolver(longState);
  for (const sampleDate of [
    '2026-12-29',
    '2026-12-19',
    '2025-12-31',
    '2025-07-15',
    '2024-03-01',
    '2024-02-29',
    '2024-01-31',
    '2024-01-05',
    '2024-01-01',
  ]) {
    const singleCap = computeHistoricalDailyCapForDate(longState, sampleDate);
    assert(singleCap >= 15000, `Expected cap >= daily spend on ${sampleDate}`);
    assertEqual(longResolver.getCapForDate(sampleDate), singleCap, `3-year resolver must equal standalone single-date calc on ${sampleDate}`);
  }

  // Sealed 3-year snapshot parity must match unsealed 3-year computeStreaks exactly
  const sealedLongState = structuredClone(longState);
  const sealPopulateResolver = createHistoricalDailyCapResolver(longState);
  for (let d = '2026-12-29'; d >= '2024-01-01'; d = addDays(d, -1)) {
    sealedLongState.dailyCapSnapshots[d] = sealPopulateResolver.getCapForDate(d);
  }
  const sealedLongStreaks = computeStreaks(sealedLongState, evalToday);
  assertEqual(sealedLongStreaks.withinBudgetStreak, unsealedStreaks.withinBudgetStreak, '3-year sealed vs unsealed withinBudgetStreak must match');
  assertEqual(sealedLongStreaks.noSpendStreak, unsealedStreaks.noSpendStreak, '3-year sealed vs unsealed noSpendStreak must match');
  assertEqual(sealedLongStreaks.trackingStartDate, unsealedStreaks.trackingStartDate);
  assertEqual(sealedLongStreaks.lastCompletedDate, unsealedStreaks.lastCompletedDate);

  // Mid-history overshoot over 3-year unsealed span must break streak cleanly at the exact overshoot day
  const june15Cap = computeHistoricalDailyCapForDate(longState, '2025-06-15');
  const longBrokenState = structuredClone(longState);
  longBrokenState.ledger.push({
    id: 'overshoot_2025_06_15',
    createdAt: '2025-06-15T18:00:00.000Z',
    effectiveDate: '2025-06-15',
    periodKey: '2025-06-01',
    type: 'expense',
    bucket: 'upi',
    category: 'shopping',
    amountPaise: june15Cap + 5000,
    note: 'Multi-year mid-span overshoot',
  });
  const longBrokenStreaks = computeStreaks(longBrokenState, evalToday);
  assertEqual(
    longBrokenStreaks.withinBudgetStreak,
    diffDays('2025-06-16', '2026-12-29') + 1,
    'Multi-year unsealed streak must stop accurately on mid-span overshoot day'
  );
  assertEqual(longBrokenStreaks.noSpendStreak, 10);

  // Missing period gap must stop both streaks right at the gap
  const gapState = structuredClone(longState);
  delete gapState.periods['2025-06-01'];
  const gapStreaks = computeStreaks(gapState, evalToday);
  const expectedDaysBeforeGap = diffDays('2025-07-01', '2026-12-29') + 1;
  assertEqual(gapStreaks.withinBudgetStreak, expectedDaysBeforeGap, 'Missing period gap must halt withinBudgetStreak cleanly');
  assertEqual(gapStreaks.noSpendStreak, 10, 'noSpendStreak stops at Dec 19 spend before gap');

  // Legacy missing onboardingDate falls back deterministically even when ledger is unsorted
  const legacyNoOnboarding = structuredClone(longState);
  legacyNoOnboarding.onboardingDate = null;
  assertEqual(resolveTrackingStartDate(legacyNoOnboarding), '2024-01-01');

  // Onboarding day itself (today === trackingStartDate) yields zero completed streak days
  const dayOneStreaks = computeStreaks(longState, '2024-01-01');
  assertEqual(dayOneStreaks.withinBudgetStreak, 0);
  assertEqual(dayOneStreaks.noSpendStreak, 0);
  assertEqual(dayOneStreaks.lastCompletedDate, null);

  // Overlapping period fallback safety in createPeriodLookup
  const overlappingLookup = createPeriodLookup({
    periods: {
      p1: { periodKey: '2026-01-01', startDate: '2026-01-01', endDate: '2026-01-31' },
      p2: { periodKey: '2026-01-15', startDate: '2026-01-15', endDate: '2026-02-15' },
    },
  });
  assertEqual(overlappingLookup('2026-01-20').periodKey, '2026-01-01');
  assertEqual(overlappingLookup('2026-02-10').periodKey, '2026-01-15');
  assertEqual(overlappingLookup('2026-03-01'), null);
});

test('history Phase 1 a11y: keyboard focus restoration after Delete, Cancel, Confirm Delete, Show More, and Clear All Filters', async () => {
  if (typeof document === 'undefined') return;

  const store = createStore({
    storage: createMemoryStorage(),
    getToday: () => '2026-04-10',
    locks: null,
  });
  store.completeOnboarding({
    onboardingDate: '2026-04-01',
    cycleStartDay: 1,
    openingCashPaise: 500000,
    openingUpiPaise: 1000000,
    expectedMonthlyAllowancePaise: 1500000,
    initialPeriodAllowancePaise: 1500000,
  });

  const seededIds = [];
  for (let i = 1; i <= 115; i += 1) {
    const entry = store.logTransaction({
      effectiveDate: i <= 60 ? '2026-04-05' : '2026-04-03',
      type: 'expense',
      bucket: i % 2 === 0 ? 'cash' : 'upi',
      category: 'food_mess',
      amountPaise: 10000 + i * 100,
      note: i === 1 ? 'SingleUniqueSearchTarget' : `Focus Test Item ${i}`,
    });
    seededIds.push(entry.id);
  }

  const { app, cleanup } = mountUiTestHarness(store);
  try {
    app.navigate('history');

    // 1. Delete click moves focus to Cancel button inside the same row (never body)
    const firstDeleteBtn = document.querySelector('.tx-row--history button[data-history-action="delete"]');
    assert(Boolean(firstDeleteBtn), 'Expected initial Delete button');
    const firstRowId = firstDeleteBtn.closest('.tx-row--history')?.dataset.entryId;
    assert(Boolean(firstRowId), 'Expected data-entry-id on transaction row');
    firstDeleteBtn.focus();
    firstDeleteBtn.click();

    assert(document.activeElement !== document.body, 'Focus must not fall back to body after clicking Delete');
    assertEqual(document.activeElement?.dataset?.historyAction, 'cancel', 'Delete must move focus to Cancel button');
    assertEqual(
      document.activeElement?.closest('.tx-row--history')?.dataset.entryId,
      firstRowId,
      'Focused Cancel button must belong to the target row'
    );

    // 2. Cancel click restores focus back to that row's Delete button
    document.activeElement.click();
    assert(document.activeElement !== document.body, 'Focus must not fall back to body after clicking Cancel');
    assertEqual(document.activeElement?.dataset?.historyAction, 'delete', 'Cancel must restore focus to Delete button');
    assertEqual(
      document.activeElement?.closest('.tx-row--history')?.dataset.entryId,
      firstRowId,
      'Restored Delete button must belong to the canceled row'
    );

    // 3. Confirm Delete inside full mountApp() subscriber rerender focuses replacement row action
    document.activeElement.click();
    const confirmDeleteBtn = document.querySelector(
      `.tx-row--history[data-entry-id="${CSS.escape(firstRowId)}"] button[data-history-action="confirm-delete"]`
    );
    assert(Boolean(confirmDeleteBtn), 'Expected Confirm Delete button after clicking Delete');
    confirmDeleteBtn.focus();
    confirmDeleteBtn.click();
    assert(document.activeElement !== document.body, 'Focus must not fall back to body after Confirm Delete');
    const survivingRow = document.activeElement?.closest('.tx-row--history');
    assert(Boolean(survivingRow), 'Focus after deleting top row must move to a surviving row action button');
    assert(survivingRow.dataset.entryId !== firstRowId, 'Focused row must not be the deleted entry');

    // 4. Show More focuses first newly revealed row action button (when more pages remain and on final page)
    const totalRemaining = store.getState().ledger.length;
    const showMoreFirst = document.querySelector('.history-show-more-btn');
    assert(Boolean(showMoreFirst), `Expected Show More button at ${totalRemaining} items`);
    const initialRenderedCount = document.querySelectorAll('.tx-row--history').length;
    showMoreFirst.focus();
    showMoreFirst.click();
    assert(document.activeElement !== document.body, 'Focus must not fall back to body after first Show More');
    const allRowsAfterPage1 = Array.from(document.querySelectorAll('.tx-row--history'));
    assertEqual(allRowsAfterPage1.length, 100, 'Expected 100 rows after first Show More');
    assertEqual(
      document.activeElement?.closest('.tx-row--history'),
      allRowsAfterPage1[initialRenderedCount],
      'First Show More must move focus to row #51 action button'
    );

    const showMoreFinal = document.querySelector('.history-show-more-btn');
    assert(Boolean(showMoreFinal), `Expected second Show More button with ${totalRemaining - 100} remaining`);
    showMoreFinal.focus();
    showMoreFinal.click();
    assert(document.activeElement !== document.body, 'Focus must not fall back to body when last Show More disappears');
    const allRowsAfterPage2 = Array.from(document.querySelectorAll('.tx-row--history'));
    assertEqual(allRowsAfterPage2.length, totalRemaining, `Expected all ${totalRemaining} remaining rows rendered`);
    assertEqual(
      document.activeElement?.closest('.tx-row--history'),
      allRowsAfterPage2[100],
      'Final Show More must move focus to row #101 action button'
    );

    // 5. Toolbar Clear All Filters (becomes hidden) moves focus to search input
    const expensesPill = Array.from(document.querySelectorAll('.history-layout .filter-pill')).find(
      (b) => b.dataset.val === 'expense'
    );
    expensesPill.click();
    const toolbarClearBtn = document.querySelector('.history-clear-btn');
    assert(Boolean(toolbarClearBtn) && !toolbarClearBtn.hidden, 'Toolbar Clear All Filters should be visible');
    toolbarClearBtn.focus();
    toolbarClearBtn.click();
    assert(toolbarClearBtn.hidden, 'Toolbar Clear All Filters should hide after clearing');
    assert(document.activeElement !== document.body, 'Focus must not fall back to body when toolbar Clear All hides');
    assertEqual(document.activeElement?.type, 'search', 'Toolbar Clear All Filters must focus Search input');

    // 6. Empty-state Clear All Filters moves focus to search input
    const searchInput = document.querySelector('.history-layout input[type="search"]');
    searchInput.value = '___DEFINITELY_NO_MATCH___';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    const emptyClearBtn = document.querySelector('.empty-state button');
    assert(Boolean(emptyClearBtn) && emptyClearBtn.textContent.includes('Clear All Filters'), 'Expected empty-state Clear All button');
    emptyClearBtn.focus();
    emptyClearBtn.click();
    assert(document.activeElement !== document.body, 'Focus must not fall back to body after empty-state Clear All');
    assertEqual(
      document.activeElement,
      document.querySelector('.history-layout input[type="search"]'),
      'Empty-state Clear All Filters must focus Search input'
    );

    // 7. Confirm Delete on the only matching filtered row transitions focus cleanly to empty state button (not body)
    const activeSearch = document.querySelector('.history-layout input[type="search"]');
    activeSearch.value = 'SingleUniqueSearchTarget';
    activeSearch.dispatchEvent(new Event('input', { bubbles: true }));
    assertEqual(document.querySelectorAll('.tx-row--history').length, 1, 'Expected exactly 1 matching row');
    document.querySelector('.tx-row--history button[data-history-action="delete"]').click();
    document.querySelector('.tx-row--history button[data-history-action="confirm-delete"]').click();
    assertEqual(document.querySelectorAll('.tx-row--history').length, 0, 'Expected 0 matching rows after delete');
    assert(document.activeElement !== document.body, 'Focus must not fall back to body after deleting last filtered row');
    assertEqual(
      document.activeElement,
      document.querySelector('.empty-state button'),
      'Deleting last filtered row should move focus to empty-state action button'
    );
  } finally {
    cleanup();
  }
});

test('history Phase 1 a11y: aria-pressed type pills and aria-invalid/aria-describedby validation attributes', () => {
  if (typeof document === 'undefined') return;

  const store = createStore({
    storage: createMemoryStorage(),
    getToday: () => '2026-04-10',
    locks: null,
  });
  store.completeOnboarding({
    onboardingDate: '2026-04-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 50000,
  });
  store.logTransaction({
    effectiveDate: '2026-04-05',
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 12000,
    note: 'Tiffin',
  });

  const { app, cleanup } = mountUiTestHarness(store);
  try {
    app.navigate('history');
    const getPills = () => Array.from(document.querySelectorAll('.history-layout .filter-pill'));

    // Initial aria-pressed state
    for (const pill of getPills()) {
      assertEqual(
        pill.getAttribute('aria-pressed'),
        pill.dataset.val === 'all' ? 'true' : 'false',
        `Initial aria-pressed mismatch for ${pill.dataset.val}`
      );
    }

    // Switching pills updates aria-pressed
    const expensePill = getPills().find((p) => p.dataset.val === 'expense');
    expensePill.click();
    for (const pill of getPills()) {
      assertEqual(
        pill.getAttribute('aria-pressed'),
        pill.dataset.val === 'expense' ? 'true' : 'false',
        `Updated aria-pressed mismatch for ${pill.dataset.val}`
      );
    }

    // Validation ARIA starts clean
    document.querySelector('.history-toggle-btn').click();
    const fromInput = document.getElementById('history-filter-from');
    const toInput = document.getElementById('history-filter-to');
    const minInput = document.getElementById('history-filter-min-amount');
    const maxInput = document.getElementById('history-filter-max-amount');
    const validationNote = document.querySelector('.history-filter-note');

    assertEqual(validationNote.id, 'history-filter-validation', 'Validation note should expose stable id');
    for (const inp of [fromInput, toInput, minInput, maxInput]) {
      assertEqual(inp.getAttribute('aria-invalid'), null, 'Valid input must not set aria-invalid');
      assertEqual(inp.getAttribute('aria-describedby'), null, 'Valid input must not set aria-describedby');
    }

    // Invalid amount format sets aria-invalid + aria-describedby only on offending field
    minInput.value = 'abc';
    minInput.dispatchEvent(new Event('input', { bubbles: true }));
    assertEqual(validationNote.hidden, false);
    assertEqual(minInput.getAttribute('aria-invalid'), 'true');
    assertEqual(minInput.getAttribute('aria-describedby'), 'history-filter-validation');
    assertEqual(maxInput.getAttribute('aria-invalid'), null);
    assertEqual(maxInput.getAttribute('aria-describedby'), null);

    // Inverted amount range marks both amount fields
    minInput.value = '500';
    minInput.dispatchEvent(new Event('input', { bubbles: true }));
    maxInput.value = '100';
    maxInput.dispatchEvent(new Event('input', { bubbles: true }));
    assertEqual(minInput.getAttribute('aria-invalid'), 'true');
    assertEqual(maxInput.getAttribute('aria-invalid'), 'true');
    assertEqual(minInput.getAttribute('aria-describedby'), 'history-filter-validation');
    assertEqual(maxInput.getAttribute('aria-describedby'), 'history-filter-validation');

    // Simultaneous inverted dates + inverted amounts report BOTH errors and attach aria-describedby to all four invalid inputs
    fromInput.value = '2026-04-20';
    fromInput.dispatchEvent(new Event('input', { bubbles: true }));
    toInput.value = '2026-04-05';
    toInput.dispatchEvent(new Event('input', { bubbles: true }));
    assert(validationNote.textContent.includes('From date cannot be later than To date'));
    assert(validationNote.textContent.includes('Minimum amount cannot exceed maximum amount'));
    assertEqual(fromInput.getAttribute('aria-invalid'), 'true');
    assertEqual(toInput.getAttribute('aria-invalid'), 'true');
    assertEqual(fromInput.getAttribute('aria-describedby'), 'history-filter-validation');
    assertEqual(toInput.getAttribute('aria-describedby'), 'history-filter-validation');
    assertEqual(minInput.getAttribute('aria-invalid'), 'true');
    assertEqual(maxInput.getAttribute('aria-invalid'), 'true');
    assertEqual(minInput.getAttribute('aria-describedby'), 'history-filter-validation');
    assertEqual(maxInput.getAttribute('aria-describedby'), 'history-filter-validation');

    // Clear All Filters clears invalid ARIA and resets aria-pressed back to All
    document.querySelector('.history-clear-btn').click();
    assertEqual(validationNote.hidden, true);
    for (const inp of [fromInput, toInput, minInput, maxInput]) {
      assertEqual(inp.getAttribute('aria-invalid'), null, `Clear All must remove aria-invalid on ${inp.id}`);
      assertEqual(inp.getAttribute('aria-describedby'), null, `Clear All must remove aria-describedby on ${inp.id}`);
    }
    for (const pill of getPills()) {
      assertEqual(
        pill.getAttribute('aria-pressed'),
        pill.dataset.val === 'all' ? 'true' : 'false',
        `Clear All must reset aria-pressed on ${pill.dataset.val}`
      );
    }
  } finally {
    cleanup();
  }
});

test('history Phase 1 responsive: 320px/360px/375px layout has no overflow during Delete confirm, wraps results bar/actions, meets 44px mobile tap targets, and preserves desktop', async () => {
  if (typeof document === 'undefined') return;

  const store = createStore({
    storage: createMemoryStorage(),
    getToday: () => '2026-04-10',
    locks: null,
  });
  store.completeOnboarding({
    onboardingDate: '2026-04-01',
    cycleStartDay: 1,
    openingCashPaise: 500000,
    openingUpiPaise: 1000000,
  });
  store.logTransaction({
    effectiveDate: '2026-04-05',
    type: 'expense',
    bucket: 'upi',
    category: 'groceries',
    amountPaise: 1543250,
    note: 'SuperLongUnbrokenTokenAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA and lengthy mobile grocery description',
  });
  for (let i = 1; i <= 52; i += 1) {
    store.logTransaction({
      effectiveDate: '2026-04-04',
      type: 'expense',
      bucket: 'cash',
      category: 'food_mess',
      amountPaise: 2500 + i * 100,
      note: `Routine Lunch Entry #${i}`,
    });
  }

  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.left = '-9999px';
  iframe.style.top = '0';
  iframe.style.width = '320px';
  iframe.style.height = '740px';
  iframe.style.border = '0';
  iframe.style.visibility = 'hidden';
  document.body.appendChild(iframe);

  try {
    const iframeDoc = iframe.contentDocument;
    iframeDoc.open();
    iframeDoc.write(`<!DOCTYPE html><html lang="en"><head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
      <link rel="stylesheet" href="../css/tokens.css">
      <link rel="stylesheet" href="../css/base.css">
      <link rel="stylesheet" href="../css/layout.css">
      <link rel="stylesheet" href="../css/components.css">
    </head><body>
      <div id="app" class="app-shell">
        <header class="app-header">
          <div class="app-header__inner">
            <div class="app-header__brand">
              <span class="brand-dot" aria-hidden="true"></span>
              <span class="app-header__title">Budget Manager</span>
            </div>
            <nav id="top-nav" class="top-nav" aria-label="Primary navigation"></nav>
          </div>
        </header>
        <main id="app-main" class="app-main"></main>
        <nav id="bottom-nav" class="bottom-nav" aria-label="Mobile navigation"></nav>
      </div>
    </body></html>`);
    iframeDoc.close();

    // Wait for stylesheets to load and verify each stylesheet actually loaded
    const styleLinks = Array.from(iframeDoc.querySelectorAll('link[rel="stylesheet"]'));
    await Promise.all(
      styleLinks.map(
        (link) =>
          link.sheet
            ? Promise.resolve()
            : new Promise((resolve) => {
                link.addEventListener('load', resolve, { once: true });
                link.addEventListener('error', resolve, { once: true });
              })
      )
    );
    for (const link of styleLinks) {
      assert(Boolean(link.sheet), `Expected stylesheet to load: ${link.getAttribute('href')}`);
    }

    const topNav = iframeDoc.getElementById('top-nav');
    const bottomNav = iframeDoc.getElementById('bottom-nav');
    for (const [route, label] of [
      ['dashboard', 'Home'],
      ['history', 'History'],
      ['bills', 'Fixed Bills'],
      ['settings', 'Settings'],
    ]) {
      const topBtn = iframeDoc.createElement('button');
      topBtn.type = 'button';
      topBtn.className = `nav-pill ${route === 'history' ? 'nav-pill--active' : ''}`;
      topBtn.textContent = label;
      topNav.appendChild(topBtn);

      const bottomBtn = iframeDoc.createElement('button');
      bottomBtn.type = 'button';
      bottomBtn.className = `bottom-nav__item ${route === 'history' ? 'bottom-nav__item--active' : ''}`;
      const lblSpan = iframeDoc.createElement('span');
      lblSpan.textContent = label;
      bottomBtn.appendChild(lblSpan);
      bottomNav.appendChild(bottomBtn);
    }

    const view = renderHistoryView(store, { onOpenEntryModal: () => {} });
    const main = iframeDoc.getElementById('app-main');
    main.appendChild(iframeDoc.adoptNode(view));

    // Activate filter, open Advanced Filters with an incomplete decimal warning so rows remain rendered, then trigger Confirm Delete
    const expensePill = Array.from(main.querySelectorAll('.filter-pill')).find((b) => b.dataset.val === 'expense');
    expensePill.click();
    main.querySelector('.history-toggle-btn').click();
    const minAmountInput = main.querySelector('#history-filter-min-amount');
    minAmountInput.value = '1.';
    minAmountInput.dispatchEvent(new Event('input', { bubbles: true }));
    main.querySelector('.tx-row--history button[data-history-action="delete"]').click();

    const validationNote = main.querySelector('.history-filter-note');
    assert(Boolean(validationNote) && !validationNote.hidden, 'Expected visible validation note before layout check');

    const iframeWin = iframe.contentWindow;
    const waitFrame = () => new Promise((r) => iframeWin.requestAnimationFrame(() => r()));

    for (const width of [320, 360, 375]) {
      iframe.style.width = `${width}px`;
      await waitFrame();
      await waitFrame();

      const layoutWidth = iframeDoc.documentElement.clientWidth;
      assert(
        iframeDoc.documentElement.scrollWidth <= layoutWidth,
        `Viewport ${width}px must not overflow horizontally (scrollWidth=${iframeDoc.documentElement.scrollWidth}, layoutWidth=${layoutWidth})`
      );

      const headerRect = iframeDoc.querySelector('.app-header').getBoundingClientRect();
      assert(headerRect.right <= layoutWidth + 1, `App header overflowed at ${width}px`);
      const bottomNavRect = bottomNav.getBoundingClientRect();
      assert(bottomNavRect.right <= layoutWidth + 1, `Bottom nav overflowed at ${width}px`);

      const noteRect = validationNote.getBoundingClientRect();
      assert(noteRect.right <= layoutWidth + 1, `Validation note overflowed at ${width}px`);

      const resultsBar = main.querySelector('.history-results-bar');
      assert(Boolean(resultsBar), 'Expected history results bar');
      const barRect = resultsBar.getBoundingClientRect();
      assert(barRect.right <= layoutWidth + 1, `Results bar overflowed right edge at ${width}px`);
      assert(resultsBar.scrollWidth <= resultsBar.clientWidth + 1, `Results bar internal scrollWidth overflow at ${width}px`);

      const confirmRow = main.querySelector('.tx-row--confirming');
      assert(Boolean(confirmRow), 'Expected confirming transaction row');
      const mainRect = confirmRow.querySelector('.tx-row__main').getBoundingClientRect();
      const rightRect = confirmRow.querySelector('.tx-row__right').getBoundingClientRect();
      const actionsEl = confirmRow.querySelector('.tx-actions');
      const actionsRect = actionsEl.getBoundingClientRect();

      assert(mainRect.width >= 150, `Expected readable confirming main width at ${width}px, got ${mainRect.width}`);
      assert(actionsRect.right <= layoutWidth + 1, `Confirm Delete actions overflowed at ${width}px`);
      assert(actionsEl.scrollWidth <= actionsEl.clientWidth + 1, `Confirm Delete .tx-actions internal overflow at ${width}px`);
      assert(mainRect.bottom <= rightRect.top + 2, `Confirming actions should stack below main details at ${width}px`);

      // All visible controls in History (buttons, inputs, selects) should fit within layoutWidth and meet 44px mobile touch targets
      const controls = Array.from(main.querySelectorAll('.history-layout button')).filter(
        (b) => !b.hidden && b.offsetParent !== null
      );
      for (const ctrl of controls) {
        const rect = ctrl.getBoundingClientRect();
        assert(
          rect.height >= 44 && rect.width >= 44,
          `Mobile button "${ctrl.textContent.trim() || ctrl.getAttribute('aria-label')}" at ${width}px below 44px: ${rect.width}x${rect.height}`
        );
        assert(
          rect.right <= layoutWidth + 1,
          `Mobile button "${ctrl.textContent.trim() || ctrl.getAttribute('aria-label')}" overflowed at ${width}px`
        );
      }
      const fieldControls = Array.from(main.querySelectorAll('.history-layout input, .history-layout select')).filter(
        (el) => !el.hidden && el.offsetParent !== null
      );
      for (const field of fieldControls) {
        const rect = field.getBoundingClientRect();
        assert(rect.height >= 44, `Mobile field "${field.id || field.type}" below 44px height: ${rect.height}`);
        assert(rect.right <= layoutWidth + 1, `Mobile field "${field.id || field.type}" overflowed at ${width}px`);
      }
    }

    // Desktop >= 768px preserves compact horizontal row layout, desktop nav chrome, & compact desktop button height
    iframe.style.width = '1280px';
    await waitFrame();
    await waitFrame();
    const desktopLayoutWidth = iframeDoc.documentElement.clientWidth;
    assert(
      iframeDoc.documentElement.scrollWidth <= desktopLayoutWidth,
      `Desktop 1280px must not overflow (scrollWidth=${iframeDoc.documentElement.scrollWidth}, layoutWidth=${desktopLayoutWidth})`
    );
    assertEqual(iframeWin.getComputedStyle(topNav).display, 'flex', 'Desktop top nav should display flex');
    assertEqual(iframeWin.getComputedStyle(bottomNav).display, 'none', 'Desktop bottom nav should remain hidden');
    const desktopRow = main.querySelector('.tx-row--confirming');
    const dMainRect = desktopRow.querySelector('.tx-row__main').getBoundingClientRect();
    const dRightRect = desktopRow.querySelector('.tx-row__right').getBoundingClientRect();
    assert(dMainRect.right <= dRightRect.left + 2, 'Desktop confirming row should stay side-by-side');
    const desktopNormalRow = main.querySelector('.tx-row--history:not(.tx-row--confirming)');
    const desktopIconRect = desktopNormalRow.querySelector('.icon-btn').getBoundingClientRect();
    assert(desktopIconRect.height < 44, `Desktop .icon-btn should preserve compact sizing (<44px), got ${desktopIconRect.height}`);
  } finally {
    iframe.remove();
  }
});

test('history Phase 2 Stage A validation: structured multi-field issues, exact invalid fields, fail-closed bounds, incomplete decimal typing, and ARIA cleanup', () => {
  if (typeof document === 'undefined') return;

  const store = createStore({
    storage: createMemoryStorage(),
    getToday: () => '2026-04-20',
    locks: null,
  });
  store.completeOnboarding({
    onboardingDate: '2026-04-01',
    cycleStartDay: 1,
    openingCashPaise: 500000,
    openingUpiPaise: 500000,
  });
  store.logTransaction({
    effectiveDate: '2026-04-05',
    type: 'expense',
    bucket: 'cash',
    category: 'chai_snacks',
    amountPaise: 5000, // ₹50
    note: 'Small snack',
  });
  store.logTransaction({
    effectiveDate: '2026-04-12',
    type: 'expense',
    bucket: 'upi',
    category: 'groceries',
    amountPaise: 20000, // ₹200
    note: 'Mid grocery',
  });
  store.logTransaction({
    effectiveDate: '2026-04-18',
    type: 'expense',
    bucket: 'upi',
    category: 'shopping',
    amountPaise: 80000, // ₹800
    note: 'Headphones',
  });

  const state = store.getState();

  // 1. Invalid From Date independently blocks broadening & identifies From Date
  const badFrom = selectHistoryResults(state, {
    typeFilter: 'expense',
    fromDate: '2026-02-30',
    toDate: '2026-04-20',
  });
  assertEqual(badFrom.totalMatchingCount, 0, 'Invalid From Date must not silently apply To Date alone');
  assertEqual(badFrom.hasBlockingValidationError, true);
  assertEqual(badFrom.invalidFields.join(','), 'fromDate');
  assertEqual(badFrom.validationIssues.length, 1);
  assertEqual(badFrom.validationIssues[0].code, 'invalid_from_date');
  assert(badFrom.validationIssues[0].message.includes('From Date'));

  // 2. Invalid To Date independently blocks broadening & identifies To Date
  const badTo = selectHistoryResults(state, {
    typeFilter: 'expense',
    fromDate: '2026-04-01',
    toDate: '2026-99-99',
  });
  assertEqual(badTo.totalMatchingCount, 0, 'Invalid To Date must not silently apply From Date alone');
  assertEqual(badTo.hasBlockingValidationError, true);
  assertEqual(badTo.invalidFields.join(','), 'toDate');
  assertEqual(badTo.validationIssues.length, 1);
  assertEqual(badTo.validationIssues[0].code, 'invalid_to_date');
  assert(badTo.validationIssues[0].message.includes('To Date'));

  // 3. Invalid Min Amount (letters, negative, unsupported symbol) with valid Max Amount must NEVER broaden
  for (const badMin of ['abc', '-50', '₹100']) {
    const res = selectHistoryResults(state, {
      typeFilter: 'expense',
      minAmountText: badMin,
      maxAmountText: '500',
    });
    assertEqual(res.totalMatchingCount, 0, `Invalid min "${badMin}" with valid max must return 0 matches`);
    assertEqual(res.hasBlockingValidationError, true);
    assertEqual(res.invalidFields.join(','), 'minAmount');
    assertEqual(res.validationIssues[0].code, 'invalid_min_amount');
    assert(res.validationIssues[0].message.includes('Min Amount'));
  }

  // 4. Invalid Max Amount with valid Min Amount must NEVER broaden
  for (const badMax of ['bad', '-10', '12.345', '100,000']) {
    const res = selectHistoryResults(state, {
      typeFilter: 'expense',
      minAmountText: '50',
      maxAmountText: badMax,
    });
    assertEqual(res.totalMatchingCount, 0, `Invalid max "${badMax}" with valid min must return 0 matches`);
    assertEqual(res.hasBlockingValidationError, true);
    assertEqual(res.invalidFields.join(','), 'maxAmount');
    assertEqual(res.validationIssues[0].code, 'invalid_max_amount');
    assert(res.validationIssues[0].message.includes('Max Amount'));
  }

  // 5. Inverted date range and inverted amount range independently
  const invDate = selectHistoryResults(state, {
    typeFilter: 'expense',
    fromDate: '2026-04-19',
    toDate: '2026-04-02',
  });
  assertEqual(invDate.hasBlockingValidationError, true);
  assertEqual(invDate.totalMatchingCount, 0);
  assertEqual(invDate.invalidFields.join(','), 'fromDate,toDate');
  assertEqual(invDate.validationIssues[0].code, 'inverted_date_range');
  assertEqual(invDate.validationIssues[0].severity, 'error');

  const invAmt = selectHistoryResults(state, {
    typeFilter: 'expense',
    minAmountText: '500',
    maxAmountText: '100',
  });
  assertEqual(invAmt.hasBlockingValidationError, true);
  assertEqual(invAmt.totalMatchingCount, 0);
  assertEqual(invAmt.invalidFields.join(','), 'minAmount,maxAmount');
  assertEqual(invAmt.validationIssues[0].code, 'inverted_amount_range');
  assertEqual(invAmt.validationIssues[0].severity, 'error');
  assert(invAmt.validationIssues[0].message.includes('Min Amount'));
  assert(invAmt.validationIssues[0].message.includes('Max Amount'));

  // 6. Simultaneous date + amount errors report ALL issues without masking
  const combo = selectHistoryResults(state, {
    typeFilter: 'expense',
    fromDate: '2026-02-30',
    toDate: '2026-04-18',
    minAmountText: '50',
    maxAmountText: '-20',
  });
  assertEqual(combo.hasBlockingValidationError, true);
  assertEqual(combo.totalMatchingCount, 0);
  assertEqual(combo.validationIssues.length, 2);
  assertEqual(combo.invalidFields.join(','), 'fromDate,maxAmount');
  assert(combo.validationMessage.includes('From Date'));
  assert(combo.validationMessage.includes('Max Amount'));

  // 7. Trailing comma ("1,", "1,20,") is blocking invalid for both Min Amount and Max Amount
  for (const commaText of ['1,', '1,20,']) {
    const commaMin = selectHistoryResults(state, {
      typeFilter: 'expense',
      minAmountText: commaText,
      maxAmountText: '500',
    });
    assertEqual(commaMin.hasBlockingValidationError, true, `Trailing comma min "${commaText}" must block results`);
    assertEqual(commaMin.totalMatchingCount, 0, `Trailing comma min "${commaText}" must return 0 matches`);
    assertEqual(commaMin.invalidFields.join(','), 'minAmount');
    assertEqual(commaMin.validationIssues[0].code, 'invalid_min_amount');
    assertEqual(commaMin.validationIssues[0].severity, 'error');
    assert(commaMin.validationIssues[0].message.includes('Min Amount'));

    const commaMax = selectHistoryResults(state, {
      typeFilter: 'expense',
      minAmountText: '50',
      maxAmountText: commaText,
    });
    assertEqual(commaMax.hasBlockingValidationError, true, `Trailing comma max "${commaText}" must block results`);
    assertEqual(commaMax.totalMatchingCount, 0, `Trailing comma max "${commaText}" must return 0 matches`);
    assertEqual(commaMax.invalidFields.join(','), 'maxAmount');
    assertEqual(commaMax.validationIssues[0].code, 'invalid_max_amount');
    assertEqual(commaMax.validationIssues[0].severity, 'error');
    assert(commaMax.validationIssues[0].message.includes('Max Amount'));
  }

  // 8. Incomplete decimal typing ("120.") is non-blocking and uses integer INR bound without broadening results
  const incMin = selectHistoryResults(state, {
    typeFilter: 'expense',
    minAmountText: '120.',
  });
  assertEqual(incMin.hasBlockingValidationError, false);
  assertEqual(incMin.validationIssues.length, 1);
  assertEqual(incMin.validationIssues[0].code, 'incomplete_min_amount');
  assertEqual(incMin.validationIssues[0].severity, 'warning');
  assertEqual(incMin.totalMatchingCount, 2, 'min="120." must include ₹200 & ₹800 and NEVER broaden to ₹50');

  const incMax = selectHistoryResults(state, {
    typeFilter: 'expense',
    maxAmountText: '120.',
  });
  assertEqual(incMax.hasBlockingValidationError, false);
  assertEqual(incMax.validationIssues[0].code, 'incomplete_max_amount');
  assertEqual(incMax.totalMatchingCount, 1, 'max="120." must include ₹50 and NEVER broaden to ₹200 or ₹800');

  // 9. UI wiring: synchronous updates, trailing comma blocking, simultaneous date + amount errors, ARIA attributes, and cleanup
  const { app, cleanup } = mountUiTestHarness(store);
  try {
    app.navigate('history');
    document.querySelector('.history-toggle-btn').click();

    const fromInput = document.getElementById('history-filter-from');
    const toInput = document.getElementById('history-filter-to');
    const minInput = document.getElementById('history-filter-min-amount');
    const maxInput = document.getElementById('history-filter-max-amount');
    const noteEl = document.querySelector('.history-filter-note');

    // Invalid min with valid max removes broadened results & marks only minInput invalid
    minInput.value = 'abc';
    minInput.dispatchEvent(new Event('input', { bubbles: true }));
    maxInput.value = '500';
    maxInput.dispatchEvent(new Event('input', { bubbles: true }));
    assertEqual(document.querySelectorAll('.tx-row--history').length, 0, 'Malformed min must show 0 rows');
    assertEqual(noteEl.hidden, false);
    assert(noteEl.textContent.includes('Min Amount'));
    assertEqual(minInput.getAttribute('aria-invalid'), 'true');
    assertEqual(minInput.getAttribute('aria-describedby'), 'history-filter-validation');
    assertEqual(maxInput.getAttribute('aria-invalid'), null);
    assertEqual(maxInput.getAttribute('aria-describedby'), null);

    // Trailing comma in Min Amount ("1,") blocks results and marks only minInput invalid
    minInput.value = '1,';
    minInput.dispatchEvent(new Event('input', { bubbles: true }));
    assertEqual(document.querySelectorAll('.tx-row--history').length, 0, 'Trailing comma in Min Amount must block results');
    assertEqual(noteEl.hidden, false);
    assert(noteEl.textContent.includes('Min Amount'));
    assertEqual(minInput.getAttribute('aria-invalid'), 'true');
    assertEqual(minInput.getAttribute('aria-describedby'), 'history-filter-validation');
    assertEqual(maxInput.getAttribute('aria-invalid'), null);

    // Trailing comma in Max Amount ("1,") with valid Min Amount blocks results and marks only maxInput invalid
    minInput.value = '50';
    minInput.dispatchEvent(new Event('input', { bubbles: true }));
    maxInput.value = '1,';
    maxInput.dispatchEvent(new Event('input', { bubbles: true }));
    assertEqual(document.querySelectorAll('.tx-row--history').length, 0, 'Trailing comma in Max Amount must block results');
    assertEqual(noteEl.hidden, false);
    assert(noteEl.textContent.includes('Max Amount'));
    assertEqual(maxInput.getAttribute('aria-invalid'), 'true');
    assertEqual(maxInput.getAttribute('aria-describedby'), 'history-filter-validation');
    assertEqual(minInput.getAttribute('aria-invalid'), null);
    assertEqual(minInput.getAttribute('aria-describedby'), null);

    // Restore max="500" -> incomplete decimal "120." narrows strictly to ₹200 without broadening to ₹50 or > ₹500
    maxInput.value = '500';
    maxInput.dispatchEvent(new Event('input', { bubbles: true }));
    minInput.value = '120.';
    minInput.dispatchEvent(new Event('input', { bubbles: true }));
    assertEqual(document.querySelectorAll('.tx-row--history').length, 1, 'Incomplete min="120." with max="500" must keep only ₹200 row');
    assertEqual(minInput.getAttribute('aria-invalid'), 'true');
    assertEqual(minInput.getAttribute('aria-describedby'), 'history-filter-validation');
    assertEqual(maxInput.getAttribute('aria-invalid'), null);

    // Add inverted dates alongside invalid max -> BOTH date and amount messages displayed and ALL invalid fields linked via aria-describedby
    minInput.value = '50';
    minInput.dispatchEvent(new Event('input', { bubbles: true }));
    maxInput.value = '₹100';
    maxInput.dispatchEvent(new Event('input', { bubbles: true }));
    fromInput.value = '2026-04-19';
    fromInput.dispatchEvent(new Event('input', { bubbles: true }));
    toInput.value = '2026-04-02';
    toInput.dispatchEvent(new Event('input', { bubbles: true }));

    assertEqual(noteEl.hidden, false);
    assert(noteEl.textContent.includes('From date cannot be later than To date'));
    assert(noteEl.textContent.includes('Max Amount'));
    for (const badEl of [fromInput, toInput, maxInput]) {
      assertEqual(badEl.getAttribute('aria-invalid'), 'true');
      assertEqual(badEl.getAttribute('aria-describedby'), 'history-filter-validation');
    }
    assertEqual(minInput.getAttribute('aria-invalid'), null);
    assertEqual(minInput.getAttribute('aria-describedby'), null);

    // Clear invalid inputs manually restores all entries & clears ARIA attributes
    fromInput.value = '';
    fromInput.dispatchEvent(new Event('input', { bubbles: true }));
    toInput.value = '';
    toInput.dispatchEvent(new Event('input', { bubbles: true }));
    minInput.value = '';
    minInput.dispatchEvent(new Event('input', { bubbles: true }));
    maxInput.value = '';
    maxInput.dispatchEvent(new Event('input', { bubbles: true }));

    assertEqual(noteEl.hidden, true);
    assertEqual(document.querySelectorAll('.tx-row--history').length, 5, 'Clearing invalid inputs must restore all 5 ledger entries');
    for (const inp of [fromInput, toInput, minInput, maxInput]) {
      assertEqual(inp.getAttribute('aria-invalid'), null);
      assertEqual(inp.getAttribute('aria-describedby'), null);
    }

    // Standalone invalid date via filterState + Clear All Filters clears invalid date & ARIA + restores focus to Search
    const standalone = document.createElement('div');
    document.body.appendChild(standalone);
    const badDateView = renderHistoryView(store, {
      onOpenEntryModal: () => {},
      filterState: { fromDate: '2026-02-30', toDate: '2026-04-20', advancedOpen: true },
    });
    standalone.appendChild(badDateView);
    const sFrom = standalone.querySelector('#history-filter-from');
    const sTo = standalone.querySelector('#history-filter-to');
    const sNote = standalone.querySelector('#history-filter-validation');
    assertEqual(sNote.hidden, false);
    assert(sNote.textContent.includes('From Date'));
    assertEqual(sFrom.getAttribute('aria-invalid'), 'true');
    assertEqual(sFrom.getAttribute('aria-describedby'), 'history-filter-validation');
    assertEqual(sTo.getAttribute('aria-invalid'), null);
    assertEqual(standalone.querySelectorAll('.tx-row--history').length, 0);

    standalone.querySelector('.history-clear-btn').click();
    assertEqual(sNote.hidden, true);
    assertEqual(sFrom.getAttribute('aria-invalid'), null);
    assertEqual(sFrom.getAttribute('aria-describedby'), null);
    assertEqual(standalone.querySelectorAll('.tx-row--history').length, 5);
    assertEqual(document.activeElement, standalone.querySelector('input[type="search"]'));
    standalone.remove();
  } finally {
    cleanup();
  }
});

test('history Phase 2 Stage B1 search correctness: enum false positives, newline boundaries, multi-word tokenization, whitespace normalization, and synchronous UI', () => {
  if (typeof document === 'undefined') return;

  const store = createStore({
    storage: createMemoryStorage(),
    getToday: () => '2026-04-20',
    locks: null,
  });
  store.completeOnboarding({
    onboardingDate: '2026-04-01',
    cycleStartDay: 1,
    openingCashPaise: 500000,
    openingUpiPaise: 500000,
    openingSavingsPaise: 200000,
  });

  // 1. Entries using enums containing 'enter', 'util', 'internal', '_'
  store.logTransaction({
    effectiveDate: '2026-04-05',
    type: 'expense',
    bucket: 'cash',
    category: 'entertainment', // UI: Hangouts
    amountPaise: 60000,
    note: 'Movie night',
    split: { friendName: 'Kiran Verma', owedPaise: 30000 },
  });
  store.logTransaction({
    effectiveDate: '2026-04-06',
    type: 'expense',
    bucket: 'upi',
    category: 'utilities_recharge', // UI: Mobile & Wi-Fi
    amountPaise: 29900,
    note: 'Broadband  plan', // Repeated internal spaces
  });
  store.logTransaction({
    effectiveDate: '2026-04-07',
    type: 'transfer',
    transferKind: 'internal', // UI: Wallet Transfer
    fromBucket: 'upi',
    toBucket: 'cash',
    amountPaise: 50000,
    note: 'ATM withdrawal',
  });
  store.logTransaction({
    effectiveDate: '2026-04-08',
    type: 'transfer',
    transferKind: 'withdraw_savings', // UI: Withdrawn from Savings
    fromBucket: 'savings',
    toBucket: 'upi',
    amountPaise: 100000,
    note: 'Emergency reserve',
  });
  store.logTransaction({
    effectiveDate: '2026-04-09',
    type: 'expense',
    bucket: 'upi',
    category: 'academics', // UI: Printouts & Books
    amountPaise: 15000,
    note: 'Lab manual',
  });
  store.logTransaction({
    effectiveDate: '2026-04-10',
    type: 'income',
    bucket: 'cash',
    source: 'freelance', // UI: Freelance / Gig
    amountPaise: 120000,
    note: 'Weekend poster',
  });
  store.logTransaction({
    effectiveDate: '2026-04-11',
    type: 'expense',
    bucket: 'upi',
    category: 'entertainment', // UI: Hangouts (cross-field / single-word checks with 'Movie night' vs note)
    amountPaise: 45000,
    note: 'Late night concert',
  });
  store.logTransaction({
    effectiveDate: '2026-04-12',
    type: 'income',
    bucket: 'cash',
    source: 'gift',
    amountPaise: 20000,
    note: 'Tax',
  });

  const state = store.getState();

  // Raw enum keys must not cause false positives
  assertEqual(selectHistoryResults(state, { query: 'enter' }).totalMatchingCount, 0, '"enter" must not match entertainment category');
  assertEqual(selectHistoryResults(state, { query: 'util' }).totalMatchingCount, 0, '"util" must not match utilities_recharge category');
  assertEqual(selectHistoryResults(state, { query: 'internal' }).totalMatchingCount, 0, '"internal" must not match internal transferKind');
  assertEqual(selectHistoryResults(state, { query: '_' }).totalMatchingCount, 0, '"_" must not match internal snake_case enums');

  // If user genuinely entered an underscore in note, "_" matches that entry only
  const underscoreTx = store.logTransaction({
    effectiveDate: '2026-04-13',
    type: 'expense',
    bucket: 'cash',
    category: 'food_mess',
    amountPaise: 12000,
    note: 'ref_order_99',
  });
  assertEqual(selectHistoryResults(store.getState(), { query: '_' }).totalMatchingCount, 1, 'User note containing "_" must still match');
  store.deleteEntry(underscoreTx.entry.id);

  // Human-readable labels still match
  assertEqual(selectHistoryResults(state, { query: 'Hangouts' }).totalMatchingCount, 2);
  assertEqual(selectHistoryResults(state, { query: 'Mobile & Wi-Fi' }).totalMatchingCount, 1);
  assertEqual(selectHistoryResults(state, { query: 'Wallet Transfer' }).totalMatchingCount, 1);
  assertEqual(selectHistoryResults(state, { query: 'Withdrawn from Savings' }).totalMatchingCount, 1);
  assertEqual(selectHistoryResults(state, { query: 'Opening Balance' }).totalMatchingCount, 3);

  // Field separation via newline without trailing/repeated blank space runs
  const searchCtx = prepareHistorySearchContext(state);
  const sampleHay = searchCtx.hayByEntryId.get(state.ledger.find((e) => e.note === 'Movie night').id);
  assert(sampleHay.includes('\n'), 'Searchable fields must be joined with newline');
  assert(!sampleHay.includes('entertainment'), 'Haystack must not contain raw enum key');
  assert(!sampleHay.includes('\n\n'), 'Empty fields must be omitted before joining');

  // Cross-field substring false positives must not match across fields
  assertEqual(
    selectHistoryResults(state, { query: 'pense cas' }).totalMatchingCount,
    0,
    '"pense cas" must not straddle across Expense and Cash'
  );
  assertEqual(
    selectHistoryResults(state, { query: 'x gif' }).totalMatchingCount,
    0,
    '"x gif" must not straddle across note "Tax" and source "Gift"'
  );
  assertEqual(
    selectHistoryResults(state, { query: 'se cas' }).totalMatchingCount,
    0,
    '"se cas" must not match across "Expense" and "Cash"'
  );

  // Multi-word searches, reversed order, mixed case, whitespace normalization, and special characters
  assertEqual(selectHistoryResults(state, { query: 'cash kiran' }).totalMatchingCount, 1);
  assertEqual(selectHistoryResults(state, { query: 'kiran cash' }).totalMatchingCount, 1, 'Reversed token order "kiran cash" must match');
  assertEqual(selectHistoryResults(state, { query: 'CaSh   KiRaN' }).totalMatchingCount, 1, 'Mixed case + repeated whitespace must match');
  assertEqual(selectHistoryResults(state, { query: '  kiran   verma  ' }).totalMatchingCount, 1, 'Leading/trailing + repeated spaces must match');

  assertEqual(selectHistoryResults(state, { query: 'upi night' }).totalMatchingCount, 1, '"upi night" must match UPI Late night concert');
  assertEqual(selectHistoryResults(state, { query: 'night upi' }).totalMatchingCount, 1, 'Reversed "night upi" must match');
  assertEqual(selectHistoryResults(state, { query: '   upi    concert  ' }).totalMatchingCount, 1);
  assertEqual(selectHistoryResults(state, { query: 'broadband plan' }).totalMatchingCount, 1, 'Collapsed repeated whitespace in note must match');

  // Existing special-character searches preserved
  assertEqual(selectHistoryResults(state, { query: 'printouts & books' }).totalMatchingCount, 1);
  assertEqual(selectHistoryResults(state, { query: 'PrInToUtS   &   bOoKs' }).totalMatchingCount, 1);
  assertEqual(selectHistoryResults(state, { query: 'freelance / gig' }).totalMatchingCount, 1);
  assertEqual(selectHistoryResults(state, { query: 'FrEeLaNcE / GiG' }).totalMatchingCount, 1);

  // Synchronous UI live search & Stage A validation preservation
  const { app, cleanup } = mountUiTestHarness(store);
  try {
    app.navigate('history');
    const searchInput = document.querySelector('.history-layout input[type="search"]');
    assert(Boolean(searchInput), 'Expected History search input');

    searchInput.focus();
    searchInput.value = 'pense cas';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    assertEqual(document.querySelectorAll('.tx-row--history').length, 0, 'Synchronous UI search must reject cross-field "pense cas"');
    assertEqual(document.activeElement, searchInput, 'Search input must retain focus');

    searchInput.value = 'enter';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    assertEqual(document.querySelectorAll('.tx-row--history').length, 0, 'Synchronous UI search must reject raw enum "enter"');

    searchInput.value = '  night   upi ';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    assertEqual(document.querySelectorAll('.tx-row--history').length, 1, 'Synchronous UI search must match normalized reversed multi-word query');
    assert(document.querySelector('.tx-row--history').textContent.includes('Late night concert'));
  } finally {
    cleanup();
  }
});

test('history Phase 2 Stage B2: recurring and split display indicators, search keywords, combined rows, note deduplication, immutable history, and Stage A/B1 preservation', async () => {
  if (typeof document === 'undefined') return;

  let currentToday = '2026-04-20';
  const locks = {
    request: async (_name, optsOrCb, maybeCb) => {
      const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
      return await cb({ name: RECURRING_STATE_LOCK_NAME, mode: 'exclusive' });
    },
  };
  const store = createStore({
    storage: createMemoryStorage(),
    getToday: () => currentToday,
    locks,
  });
  store.completeOnboarding({
    onboardingDate: '2026-04-01',
    cycleStartDay: 1,
    openingCashPaise: 800000,
    openingUpiPaise: 1200000,
    openingSavingsPaise: 300000,
  });

  // 1. Recurring expense rule (title & amount will later change to prove immutability)
  const expRule = store.addRecurringRule({
    id: 'rec_b2_exp',
    title: 'Broadband Fiber',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-04-05',
    amountPaise: 79900,
    bucket: 'upi',
    category: 'utilities_recharge',
  });
  // 2. Recurring income & allowance rules
  const incRule = store.addRecurringRule({
    id: 'rec_b2_inc',
    title: 'Lab TA Stipend',
    kind: 'income',
    frequency: 'monthly',
    startDate: '2026-04-06',
    amountPaise: 250000,
    bucket: 'upi',
    source: 'freelance',
  });
  const allowRule = store.addRecurringRule({
    id: 'rec_b2_allow',
    title: 'Family Monthly Stipend',
    kind: 'allowance',
    frequency: 'monthly',
    startDate: '2026-04-07',
    amountPaise: 400000,
    bucket: 'upi',
    source: 'other',
  });
  // 3. Recurring expense to delete after confirming, + combined recurring & split expense
  const deletedRule = store.addRecurringRule({
    id: 'rec_b2_deleted',
    title: 'Gym Club Dues',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-04-08',
    amountPaise: 150000,
    bucket: 'cash',
    category: 'entertainment',
  });
  const coworkingRule = store.addRecurringRule({
    id: 'rec_b2_combo',
    title: 'Monthly Coworking',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-04-09',
    amountPaise: 100000,
    bucket: 'upi',
    category: 'academics',
  });
  // 4. Skipped-only rule (must never surface as a posted recurring history entry)
  const skippedRule = store.addRecurringRule({
    id: 'rec_b2_skipped',
    title: 'Skipped Magazine',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-04-10',
    amountPaise: 30000,
    bucket: 'cash',
    category: 'other',
  });

  const recExp = await store.confirmRecurringOccurrence(expRule.id, '2026-04-05');
  const recInc = await store.confirmRecurringOccurrence(incRule.id, '2026-04-06');
  const recAllow = await store.confirmRecurringOccurrence(allowRule.id, '2026-04-07');
  const recDeleted = await store.confirmRecurringOccurrence(deletedRule.id, '2026-04-08');
  const recCombo = await store.confirmRecurringOccurrence(coworkingRule.id, '2026-04-09');
  await store.skipRecurringOccurrence(skippedRule.id, '2026-04-10');

  // Edit expRule, incRule, and delete deletedRule after posting: History must remain immutable and still show Recurring
  store.updateRecurringRule(expRule.id, { title: 'Changed Plan Title', amountPaise: 99900 });
  store.updateRecurringRule(incRule.id, { title: 'Changed Stipend Name', amountPaise: 300000 });
  store.deleteRecurringRule(deletedRule.id);

  // Attach SplitRecord onto the confirmed recurring expense (preserves recurringRuleId)
  store.editEntry(recCombo.entry.id, {
    note: 'Monthly Coworking',
    split: { friendName: 'Asha Mehta', owedPaise: 50000 },
  });

  // 5. Ordinary split expense + two split repayments (default note & custom note)
  const splitExp = store.logTransaction({
    effectiveDate: '2026-04-11',
    type: 'expense',
    bucket: 'cash',
    category: 'entertainment',
    amountPaise: 60000,
    note: 'Movie night',
    split: { friendName: 'Kiran Verma', owedPaise: 30000 },
  });
  const repayDefault = store.settleSplit({
    splitId: splitExp.split.id,
    amountPaise: 15000,
    bucket: 'upi',
    effectiveDate: '2026-04-12',
  });
  const repayCustom = store.settleSplit({
    splitId: splitExp.split.id,
    amountPaise: 15000,
    bucket: 'cash',
    effectiveDate: '2026-04-13',
    note: 'Cash repaid after class',
  });

  // 6. Ordinary non-recurring, non-split entries + unlinked non-split refund
  const ordinaryExp = store.logTransaction({
    effectiveDate: '2026-04-14',
    type: 'expense',
    bucket: 'cash',
    category: 'food_mess',
    amountPaise: 12000,
    note: 'Canteen poha',
  });
  const ordinaryInc = store.logTransaction({
    effectiveDate: '2026-04-15',
    type: 'income',
    bucket: 'cash',
    source: 'gift',
    amountPaise: 20000,
    note: 'Birthday gift',
  });
  const ordinaryRefund = store.logTransaction({
    effectiveDate: '2026-04-16',
    type: 'refund',
    relatedEntryId: null,
    relatedEffectiveDate: null,
    confirmCrossBucket: false,
    category: 'other',
    bucket: 'upi',
    amountPaise: 8000,
    note: 'Store credit refund',
  });

  const state = store.getState();
  const findItem = (res, entryId) =>
    res.groups.flatMap((g) => g.items).find((item) => item.entry.id === entryId);

  const allRes = selectHistoryResults(state, { visibleLimit: 50 });

  // Recurring expense, income, allowance, deleted-rule entry
  for (const recurringId of [recExp.entry.id, recInc.entry.id, recAllow.entry.id, recDeleted.entry.id]) {
    const item = findItem(allRes, recurringId);
    assert(Boolean(item), `Expected recurring entry ${recurringId}`);
    assertEqual(JSON.stringify(item.metaParts), JSON.stringify(['Recurring']));
    assertEqual(item.metaLabel, 'Recurring');
  }
  assertEqual(findItem(allRes, recExp.entry.id).entry.note, 'Broadband Fiber', 'Recurring expense note must not follow mutable rule edits');
  assertEqual(findItem(allRes, recExp.entry.id).entry.amountPaise, 79900, 'Recurring expense amount must not follow mutable rule edits');
  assertEqual(findItem(allRes, recInc.entry.id).entry.note, 'Lab TA Stipend');
  assertEqual(findItem(allRes, recInc.entry.id).entry.amountPaise, 250000);

  // Split expense & split repayments metadata
  const splitItem = findItem(allRes, splitExp.entry.id);
  assertEqual(JSON.stringify(splitItem.metaParts), JSON.stringify(['Split: Kiran Verma']));
  assertEqual(splitItem.metaLabel, 'Split: Kiran Verma');

  const repayDefaultItem = findItem(allRes, repayDefault.id);
  assertEqual(repayDefaultItem.info.typeLabel, 'Settle Up');
  assertEqual(JSON.stringify(repayDefaultItem.metaParts), JSON.stringify(['Split: Kiran Verma']));
  assertEqual(repayDefaultItem.metaLabel, 'Split: Kiran Verma');

  const repayCustomItem = findItem(allRes, repayCustom.id);
  assertEqual(repayCustomItem.info.typeLabel, 'Settle Up');
  assertEqual(JSON.stringify(repayCustomItem.metaParts), JSON.stringify(['Split: Kiran Verma']));
  assertEqual(repayCustomItem.metaLabel, 'Split: Kiran Verma');

  // Combined recurring + split preserves BOTH indicators without overwriting
  const comboItem = findItem(allRes, recCombo.entry.id);
  assertEqual(comboItem.entry.recurringRuleId, coworkingRule.id, 'Edit adding split must preserve recurringRuleId');
  assertEqual(JSON.stringify(comboItem.metaParts), JSON.stringify(['Recurring', 'Split: Asha Mehta']));
  assertEqual(comboItem.metaLabel, 'Recurring · Split: Asha Mehta');

  // Ordinary non-recurring, non-split entries & unlinked refund have no indicators
  for (const plainId of [ordinaryExp.entry.id, ordinaryInc.entry.id, ordinaryRefund.entry.id]) {
    const item = findItem(allRes, plainId);
    assert(Boolean(item));
    assertEqual(JSON.stringify(item.metaParts), JSON.stringify([]));
    assertEqual(item.metaLabel, null);
  }

  // Fallback recurring detection via posted recurringOccurrences ledgerEntryId even if entry.recurringRuleId is absent
  const syntheticState = structuredClone(state);
  const targetSynth = syntheticState.ledger.find((e) => e.id === recExp.entry.id);
  delete targetSynth.recurringRuleId;
  const synthRes = selectHistoryResults(syntheticState, { query: 'Recurring' });
  assert(Boolean(findItem(synthRes, recExp.entry.id)), 'Posted occurrence ledgerEntryId alone must detect Recurring');
  assert(!findItem(synthRes, recExp.entry.id).metaParts.includes('undefined'));

  // Search by "Recurring"
  const recExpectedIds = new Set([
    recExp.entry.id,
    recInc.entry.id,
    recAllow.entry.id,
    recDeleted.entry.id,
    recCombo.entry.id,
  ]);
  for (const q of ['Recurring', '  recurring  ', 'ReCuRrInG']) {
    const res = selectHistoryResults(state, { query: q });
    assertEqual(res.totalMatchingCount, 5, `Query "${q}" must match all 5 posted recurring transactions`);
    const ids = new Set(res.groups.flatMap((g) => g.items.map((i) => i.entry.id)));
    assertEqual(JSON.stringify([...ids].sort()), JSON.stringify([...recExpectedIds].sort()));
    assert(!ids.has(ordinaryExp.entry.id));
    assert(!ids.has(splitExp.entry.id));
  }

  // Search by "Split"
  const splitExpectedIds = new Set([
    splitExp.entry.id,
    repayDefault.id,
    repayCustom.id,
    recCombo.entry.id,
  ]);
  for (const q of ['Split', '  split  ', 'SpLiT']) {
    const res = selectHistoryResults(state, { query: q });
    assertEqual(res.totalMatchingCount, 4, `Query "${q}" must match split expense, both repayments, and combined entry`);
    const ids = new Set(res.groups.flatMap((g) => g.items.map((i) => i.entry.id)));
    assertEqual(JSON.stringify([...ids].sort()), JSON.stringify([...splitExpectedIds].sort()));
    assert(!ids.has(ordinaryRefund.entry.id), 'Unlinked non-split refund must not match Split');
    assert(!ids.has(recExp.entry.id));
  }

  // Combined indicator searches + reversed word order + existing searches preserved
  for (const q of ['recurring split', 'split recurring', 'asha recurring', '  split   coworking ']) {
    const res = selectHistoryResults(state, { query: q });
    assertEqual(res.totalMatchingCount, 1, `Query "${q}" must uniquely match combined recurring+split entry`);
    assertEqual(findItem(res, recCombo.entry.id).entry.id, recCombo.entry.id);
  }
  assertEqual(selectHistoryResults(state, { query: 'Hangouts' }).totalMatchingCount, 4);
  assertEqual(selectHistoryResults(state, { query: 'kiran verma' }).totalMatchingCount, 3);

  // Stage B1 protections preserved (raw enums, rule IDs, cross-field boundaries)
  for (const falseQ of ['enter', 'util', 'internal', '_', 'rec_b2_exp', 'pense rec', 'ring spl', 'se rec', 'sh spl']) {
    assertEqual(
      selectHistoryResults(state, { query: falseQ }).totalMatchingCount,
      0,
      `Query "${falseQ}" must remain rejected`
    );
  }
  assertEqual(selectHistoryResults(state, { query: 'upi spl' }).totalMatchingCount, 2, 'Word-start multi-token "upi spl" must match UPI split entries');
  const searchCtx = prepareHistorySearchContext(state);
  const comboHay = searchCtx.hayByEntryId.get(recCombo.entry.id);
  assert(comboHay.includes('\n'), 'Combined haystack must separate fields by newline');
  assert(!comboHay.includes('\n\n'), 'Combined haystack must not contain blank newline runs');
  assert(!comboHay.includes('rec_b2_combo'), 'Haystack must not leak internal recurringRuleId');

  // Verify defensive duplicate friend-name dedup in enrichEntry if non-standard splitRecords ever repeat a friend
  const dupFriendState = structuredClone(state);
  dupFriendState.splitRecords.push({
    ...dupFriendState.splitRecords.find((s) => s.sourceEntryId === splitExp.entry.id),
    id: 'split_dup_friend_check',
    owedPaise: 10000,
  });
  const dupFriendRes = selectHistoryResults(dupFriendState, { visibleLimit: 50 });
  assertEqual(findItem(dupFriendRes, splitExp.entry.id).metaLabel, 'Split: Kiran Verma');

  // UI rendering checks: dedup per part, Non-recurring preservation, duplicate friend avoidance, Stage A + B1 DOM UI
  const dedupState = structuredClone(state);
  const recNonRecEntry = dedupState.ledger.find((e) => e.id === recExp.entry.id);
  recNonRecEntry.note = 'Non-recurring';
  const dupStore = createStore({
    storage: createMemoryStorage(),
    getToday: () => currentToday,
    locks,
  });
  dupStore.init();
  await dupStore.restoreCompleteBackup(JSON.stringify(dedupState));

  const { app, cleanup } = mountUiTestHarness(dupStore);
  try {
    app.navigate('history');
    const rowById = (id) => document.querySelector(`.tx-row--history[data-entry-id="${id}"]`);

    // 1. Recurring with "Non-recurring" note STILL displays "Recurring"
    const nonRecSub = rowById(recExp.entry.id).querySelector('.tx-row__sub').textContent;
    assert(nonRecSub.includes('Recurring · Non-recurring'), `Expected "Recurring · Non-recurring" in "${nonRecSub}"`);

    // 2. Recurring income & allowance display "Recurring"
    assert(rowById(recInc.entry.id).querySelector('.tx-row__sub').textContent.includes('Recurring · Lab TA Stipend'));
    assert(rowById(recAllow.entry.id).querySelector('.tx-row__sub').textContent.includes('Recurring · Family Monthly Stipend'));

    // 3. Combined entry displays BOTH "Recurring" and "Split: Asha Mehta" independently
    const comboBothSub = rowById(recCombo.entry.id).querySelector('.tx-row__sub').textContent;
    assert(
      comboBothSub.includes('Recurring · Split: Asha Mehta · Monthly Coworking'),
      `Expected combined indicators in "${comboBothSub}"`
    );

    // 4. Split expense avoids duplicate friend name, and split repayments display Split + friend cleanly without duplicates
    const splitSub = rowById(splitExp.entry.id).querySelector('.tx-row__sub').textContent;
    assertEqual(splitSub.match(/Kiran Verma/g)?.length, 1, `Split expense must display friend once: "${splitSub}"`);
    assertEqual(splitSub.match(/Split:/g)?.length, 1, `Split prefix must appear once: "${splitSub}"`);

    const repayDefSub = rowById(repayDefault.id).querySelector('.tx-row__sub').textContent;
    assert(repayDefSub.includes('Settle Up'), `Default repayment must preserve Settle Up in "${repayDefSub}"`);
    assert(repayDefSub.includes('Split · Settled up · Kiran Verma'), `Default repayment must show Split once alongside friend note in "${repayDefSub}"`);
    assertEqual(repayDefSub.match(/Kiran Verma/g)?.length, 1, `Default repayment must display friend once: "${repayDefSub}"`);
    assertEqual(repayDefSub.match(/Split/g)?.length, 1, `Default repayment must display Split once: "${repayDefSub}"`);

    const repayCustomSub = rowById(repayCustom.id).querySelector('.tx-row__sub').textContent;
    assert(repayCustomSub.includes('Settle Up'), `Custom repayment must preserve Settle Up in "${repayCustomSub}"`);
    assert(repayCustomSub.includes('Split: Kiran Verma · Cash repaid after class'), `Custom repayment must show Split: friend cleanly: "${repayCustomSub}"`);
    assertEqual(repayCustomSub.match(/Kiran Verma/g)?.length, 1, `Custom repayment must display friend once: "${repayCustomSub}"`);
    assertEqual(repayCustomSub.match(/Split/g)?.length, 1, `Custom repayment must display Split once: "${repayCustomSub}"`);

    // 5. Ordinary entry & unlinked refund do not show Recurring or Split
    const plainSub = rowById(ordinaryExp.entry.id).querySelector('.tx-row__sub').textContent;
    assert(!plainSub.includes('Recurring') && !plainSub.includes('Split'));
    const refundSub = rowById(ordinaryRefund.entry.id).querySelector('.tx-row__sub').textContent;
    assert(!refundSub.includes('Recurring') && !refundSub.includes('Split'));

    // 6. Synchronous UI search preserves focus and finds combined / recurring / split entries
    const searchInput = document.querySelector('.history-layout input[type="search"]');
    searchInput.focus();
    searchInput.value = '  split   recurring ';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    assertEqual(document.querySelectorAll('.tx-row--history').length, 1);
    assertEqual(document.querySelector('.tx-row--history').dataset.entryId, recCombo.entry.id);
    assertEqual(document.activeElement, searchInput, 'Synchronous Stage B2 UI search must keep focus');

    // 7. Stage A validation & Clear All preservation with Stage B2 active
    searchInput.value = '';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.history-toggle-btn').click();
    const fromInput = document.querySelector('#history-filter-from');
    const toInput = document.querySelector('#history-filter-to');
    const minInput = document.querySelector('#history-filter-min-amount');
    fromInput.value = '2026-04-19';
    fromInput.dispatchEvent(new Event('input', { bubbles: true }));
    toInput.value = '2026-04-02';
    toInput.dispatchEvent(new Event('input', { bubbles: true }));
    minInput.value = 'abc';
    minInput.dispatchEvent(new Event('input', { bubbles: true }));
    const noteEl = document.querySelector('#history-filter-validation');
    assertEqual(noteEl.hidden, false);
    assert(
      noteEl.textContent.includes('From date cannot be later than To date') &&
        noteEl.textContent.includes('Min Amount'),
      `Expected simultaneous date + amount validation message, got "${noteEl.textContent}"`
    );
    assertEqual(fromInput.getAttribute('aria-invalid'), 'true');
    assertEqual(toInput.getAttribute('aria-invalid'), 'true');
    assertEqual(minInput.getAttribute('aria-invalid'), 'true');
    assertEqual(fromInput.getAttribute('aria-describedby'), 'history-filter-validation');
    assertEqual(toInput.getAttribute('aria-describedby'), 'history-filter-validation');
    assertEqual(minInput.getAttribute('aria-describedby'), 'history-filter-validation');
    assertEqual(document.querySelectorAll('.tx-row--history').length, 0);

    document.querySelector('.history-clear-btn').click();
    assertEqual(noteEl.hidden, true);
    assertEqual(fromInput.getAttribute('aria-invalid'), null);
    assertEqual(toInput.getAttribute('aria-invalid'), null);
    assertEqual(minInput.getAttribute('aria-invalid'), null);
    assertEqual(document.activeElement, searchInput);
    assertEqual(document.querySelectorAll('.tx-row--history').length, 14);

    // 8. Combined & repayment note deduplication edge cases
    dupStore.editEntry(recCombo.entry.id, { note: 'Recurring Coworking' });
    app.navigate('history');
    const comboRecNoteSub = rowById(recCombo.entry.id).querySelector('.tx-row__sub').textContent;
    assert(comboRecNoteSub.includes('Split: Asha Mehta'), `Expected "Split: Asha Mehta" in "${comboRecNoteSub}"`);
    assert(comboRecNoteSub.includes('Recurring Coworking'), `Expected "Recurring Coworking" in "${comboRecNoteSub}"`);
    assert(!comboRecNoteSub.includes('Recurring · Recurring'), `Must not duplicate "Recurring" in "${comboRecNoteSub}"`);

    dupStore.editEntry(recCombo.entry.id, { note: 'Split: Asha Mehta' });
    app.navigate('history');
    const comboSplitNoteSub = rowById(recCombo.entry.id).querySelector('.tx-row__sub').textContent;
    assert(comboSplitNoteSub.includes('Recurring'), `Expected Recurring when note matches split label: "${comboSplitNoteSub}"`);
    assertEqual(comboSplitNoteSub.match(/Split: Asha Mehta/g)?.length, 1, `Must not duplicate Split label in "${comboSplitNoteSub}"`);

    dupStore.editEntry(repayCustom.id, { note: 'Settled cash with Kiran Verma' });
    app.navigate('history');
    const repayFriendNoteSub = rowById(repayCustom.id).querySelector('.tx-row__sub').textContent;
    assert(repayFriendNoteSub.includes('Split · Settled cash with Kiran Verma'), `Expected Split without repeating friend in "${repayFriendNoteSub}"`);
    assertEqual(repayFriendNoteSub.match(/Kiran Verma/g)?.length, 1, `Must not duplicate friend name in "${repayFriendNoteSub}"`);

    dupStore.editEntry(repayCustom.id, { note: 'Split repayment from Kiran Verma' });
    app.navigate('history');
    const repayBothNoteSub = rowById(repayCustom.id).querySelector('.tx-row__sub').textContent;
    assertEqual(repayBothNoteSub.match(/Split/g)?.length, 1, `Must not duplicate Split when note contains both Split and friend: "${repayBothNoteSub}"`);
    assertEqual(repayBothNoteSub.match(/Kiran Verma/g)?.length, 1, `Must not duplicate friend when note contains both Split and friend: "${repayBothNoteSub}"`);

    // 9. Split repayment whose note contains "Split" without the friend name preserves friend & note once with zero duplicate "Split"
    dupStore.editEntry(repayCustom.id, { note: 'Split payment received' });
    dupStore.editEntry(recCombo.entry.id, { note: 'Split coworking share' });
    app.navigate('history');
    const repaySplitOnlyNoteSub = rowById(repayCustom.id).querySelector('.tx-row__sub').textContent;
    assert(repaySplitOnlyNoteSub.includes('Settle Up'), `Repayment must preserve Settle Up in "${repaySplitOnlyNoteSub}"`);
    assert(repaySplitOnlyNoteSub.includes('Kiran Verma · Split payment received'), `Expected friend once before preserved note in "${repaySplitOnlyNoteSub}"`);
    assertEqual(repaySplitOnlyNoteSub.match(/Split/gi)?.length, 1, `Must not duplicate Split in "${repaySplitOnlyNoteSub}"`);
    assertEqual(repaySplitOnlyNoteSub.match(/Kiran Verma/g)?.length, 1, `Must preserve friend once in "${repaySplitOnlyNoteSub}"`);

    const comboSplitWordNoteSub = rowById(recCombo.entry.id).querySelector('.tx-row__sub').textContent;
    assert(comboSplitWordNoteSub.includes('Recurring · Asha Mehta · Split coworking share'), `Expected Recurring and friend once with preserved note in "${comboSplitWordNoteSub}"`);
    assertEqual(comboSplitWordNoteSub.match(/Recurring/gi)?.length, 1, `Must keep Recurring once in "${comboSplitWordNoteSub}"`);
    assertEqual(comboSplitWordNoteSub.match(/Split/gi)?.length, 1, `Must not duplicate Split in "${comboSplitWordNoteSub}"`);
    assertEqual(comboSplitWordNoteSub.match(/Asha Mehta/g)?.length, 1, `Must keep friend once in "${comboSplitWordNoteSub}"`);
  } finally {
    cleanup();
  }
});

test('history Phase 2 Stage B2 responsive: recurring, split, and combined indicator rows fit 320px/360px/375px and 1280px without overflow', async () => {
  if (typeof document === 'undefined') return;

  const locks = {
    request: async (_name, optsOrCb, maybeCb) => {
      const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
      return await cb({ name: RECURRING_STATE_LOCK_NAME, mode: 'exclusive' });
    },
  };
  const store = createStore({
    storage: createMemoryStorage(),
    getToday: () => '2026-04-20',
    locks,
  });
  store.completeOnboarding({
    onboardingDate: '2026-04-01',
    cycleStartDay: 1,
    openingCashPaise: 500000,
    openingUpiPaise: 900000,
  });
  const comboRule = store.addRecurringRule({
    id: 'rec_b2_resp_combo',
    title: 'Shared Broadband SuperLongTokenSubscriptionAAAAAAAAAAAAAA',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-04-10',
    amountPaise: 120000,
    bucket: 'upi',
    category: 'utilities_recharge',
  });
  const confirmed = await store.confirmRecurringOccurrence(comboRule.id, '2026-04-10');
  store.editEntry(confirmed.entry.id, {
    note: 'Shared Broadband SuperLongTokenSubscriptionAAAAAAAAAAAAAA',
    split: { friendName: 'Kiran Verma & Asha Mehta', owedPaise: 60000 },
  });

  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.left = '-9999px';
  iframe.style.top = '0';
  iframe.style.width = '320px';
  iframe.style.height = '740px';
  iframe.style.border = '0';
  iframe.style.visibility = 'hidden';
  document.body.appendChild(iframe);

  try {
    const iframeDoc = iframe.contentDocument;
    iframeDoc.open();
    iframeDoc.write(`<!DOCTYPE html><html lang="en"><head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
      <link rel="stylesheet" href="../css/tokens.css">
      <link rel="stylesheet" href="../css/base.css">
      <link rel="stylesheet" href="../css/layout.css">
      <link rel="stylesheet" href="../css/components.css">
    </head><body>
      <div id="app" class="app-shell">
        <header class="app-header"><div class="app-header__inner"><div class="app-header__brand"><span class="app-header__title">Budget Manager</span></div><nav id="top-nav" class="top-nav"></nav></div></header>
        <main id="app-main" class="app-main"></main>
        <nav id="bottom-nav" class="bottom-nav"></nav>
      </div>
    </body></html>`);
    iframeDoc.close();

    const styleLinks = Array.from(iframeDoc.querySelectorAll('link[rel="stylesheet"]'));
    await Promise.all(
      styleLinks.map((link) =>
        link.sheet
          ? Promise.resolve()
          : new Promise((resolve) => {
              link.addEventListener('load', resolve, { once: true });
              link.addEventListener('error', resolve, { once: true });
            })
      )
    );
    for (const link of styleLinks) {
      assert(Boolean(link.sheet), `Expected stylesheet to load: ${link.getAttribute('href')}`);
    }

    const view = renderHistoryView(store, { onOpenEntryModal: () => {} });
    const main = iframeDoc.getElementById('app-main');
    main.appendChild(iframeDoc.adoptNode(view));
    const comboRow = main.querySelector(`.tx-row--history[data-entry-id="${confirmed.entry.id}"]`);
    assert(comboRow.querySelector('.tx-row__sub').textContent.includes('Recurring · Split: Kiran Verma & Asha Mehta'));
    comboRow.querySelector('button[data-history-action="delete"]').click();

    const iframeWin = iframe.contentWindow;
    const waitFrame = () => new Promise((r) => iframeWin.requestAnimationFrame(() => r()));

    for (const width of [320, 360, 375]) {
      iframe.style.width = `${width}px`;
      await waitFrame();
      await waitFrame();

      const layoutWidth = iframeDoc.documentElement.clientWidth;
      assert(
        iframeDoc.documentElement.scrollWidth <= layoutWidth,
        `Stage B2 viewport ${width}px overflowed (${iframeDoc.documentElement.scrollWidth} > ${layoutWidth})`
      );
      const confirmRow = main.querySelector('.tx-row--confirming');
      const subRect = confirmRow.querySelector('.tx-row__sub').getBoundingClientRect();
      const rightRect = confirmRow.querySelector('.tx-row__right').getBoundingClientRect();
      assert(subRect.right <= layoutWidth + 1, `Combined .tx-row__sub overflowed at ${width}px`);
      assert(subRect.bottom <= rightRect.top + 2, `Combined confirming actions must stack cleanly below subtitle at ${width}px`);
    }

    iframe.style.width = '1280px';
    await waitFrame();
    await waitFrame();
    const desktopWidth = iframeDoc.documentElement.clientWidth;
    assert(iframeDoc.documentElement.scrollWidth <= desktopWidth, 'Stage B2 desktop 1280px must not overflow');
    const desktopRow = main.querySelector('.tx-row--confirming');
    assert(
      desktopRow.querySelector('.tx-row__main').getBoundingClientRect().right <=
        desktopRow.querySelector('.tx-row__right').getBoundingClientRect().left + 2,
      'Desktop combined row should preserve side-by-side alignment'
    );
  } finally {
    iframe.remove();
  }
});

test('theme Phase 2: preference normalization, storage persistence, system media changes, reduced motion, and financial AppState isolation', async () => {
  assertEqual(THEME_PREFERENCES.join(','), 'light,dark,system');
  assertEqual(normalizeThemePreference('light'), 'light');
  assertEqual(normalizeThemePreference('dark'), 'dark');
  assertEqual(normalizeThemePreference('system'), 'system');
  assertEqual(normalizeThemePreference('unexpected'), 'system');
  assertEqual(normalizeThemePreference(null), 'system');

  assertEqual(resolveEffectiveTheme('light', true), 'light');
  assertEqual(resolveEffectiveTheme('dark', false), 'dark');
  assertEqual(resolveEffectiveTheme('system', true), 'dark');
  assertEqual(resolveEffectiveTheme('system', false), 'light');

  const rawMap = new Map();
  const webStorage = {
    getItem: (key) => (rawMap.has(key) ? rawMap.get(key) : null),
    setItem: (key, val) => {
      rawMap.set(key, String(val));
    },
    removeItem: (key) => {
      rawMap.delete(key);
    },
  };
  rawMap.set(STORAGE_KEYS.THEME, 'dark');
  assertEqual(readStoredThemePreference(webStorage), 'dark');
  rawMap.set(STORAGE_KEYS.THEME, 'corrupt-value');
  assertEqual(readStoredThemePreference(webStorage), 'system');
  rawMap.set(STORAGE_KEYS.THEME, 'light');

  let mediaDark = false;
  let reducedMotion = false;
  const mediaListeners = new Set();
  const windowListeners = new Map();
  const mockMedia = (query) => {
    if (query === '(prefers-color-scheme: dark)') {
      return {
        get matches() {
          return mediaDark;
        },
        addEventListener: (_type, fn) => mediaListeners.add(fn),
        removeEventListener: (_type, fn) => mediaListeners.delete(fn),
      };
    }
    if (query === '(prefers-reduced-motion: reduce)') {
      return {
        get matches() {
          return reducedMotion;
        },
      };
    }
    return { matches: false };
  };

  const mockMeta = {
    content: '',
    setAttribute(name, value) {
      if (name === 'content') this.content = value;
    },
  };
  const classSet = new Set();
  const mockRoot = {
    dataset: {},
    classList: {
      add: (c) => classSet.add(c),
      remove: (c) => classSet.delete(c),
      contains: (c) => classSet.has(c),
    },
  };
  const mockDoc = {
    querySelector: (selector) => (selector === 'meta[name="theme-color"]' ? mockMeta : null),
  };
  let nextTimerId = 1;
  const pendingTimers = new Map();
  const mockWindow = {
    addEventListener: (type, fn) => {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      windowListeners.get(type)?.delete(fn);
    },
    setTimeout: (fn) => {
      const id = nextTimerId++;
      pendingTimers.set(id, fn);
      return id;
    },
    clearTimeout: (id) => {
      pendingTimers.delete(id);
    },
  };

  const events = [];
  const ctrl = createThemeController({
    storage: webStorage,
    rootElement: mockRoot,
    documentObj: mockDoc,
    windowObj: mockWindow,
    matchMedia: mockMedia,
  });
  const unsub = ctrl.subscribe((snap) => events.push(snap));

  try {
    assertEqual(ctrl.getPreference(), 'light');
    assertEqual(ctrl.getResolvedTheme(), 'light');
    assertEqual(mockRoot.dataset.theme, 'light');
    assertEqual(mockRoot.dataset.themePreference, 'light');
    assertEqual(mockMeta.content, THEME_META_COLORS.light);
    assertEqual(classSet.has('theme-transition'), false, 'Initial mount should not animate transition');

    // Toggle light -> dark triggers temporary transition class when reduced motion is off
    ctrl.toggleLightDark();
    assertEqual(ctrl.getPreference(), 'dark');
    assertEqual(ctrl.getResolvedTheme(), 'dark');
    assertEqual(rawMap.get(STORAGE_KEYS.THEME), 'dark');
    assertEqual(mockRoot.dataset.theme, 'dark');
    assertEqual(mockMeta.content, THEME_META_COLORS.dark);
    assertEqual(classSet.has('theme-transition'), true);
    for (const fn of Array.from(pendingTimers.values())) fn();
    assertEqual(classSet.has('theme-transition'), false);

    // Reduced motion suppresses transition class
    reducedMotion = true;
    ctrl.setPreference('light');
    assertEqual(classSet.has('theme-transition'), false, 'prefers-reduced-motion must skip theme-transition class');

    // System preference reacts dynamically to prefers-color-scheme changes
    reducedMotion = false;
    ctrl.setPreference('system');
    assertEqual(ctrl.getPreference(), 'system');
    assertEqual(ctrl.getResolvedTheme(), 'light');
    mediaDark = true;
    for (const fn of mediaListeners) fn();
    assertEqual(ctrl.getResolvedTheme(), 'dark');
    assertEqual(mockRoot.dataset.theme, 'dark');
    assertEqual(mockMeta.content, THEME_META_COLORS.dark);

    // Cross-tab storage event synchronizes theme state
    const storageListeners = windowListeners.get('storage') || new Set();
    for (const fn of storageListeners) {
      fn({ key: STORAGE_KEYS.THEME, newValue: 'light', storageArea: webStorage });
    }
    assertEqual(ctrl.getPreference(), 'light');
    assertEqual(ctrl.getResolvedTheme(), 'light');
    assertEqual(mockRoot.dataset.theme, 'light');

    // Unrelated storage area (e.g. sessionStorage) and unrelated keys must be ignored
    const foreignStorage = { getItem: () => 'dark' };
    for (const fn of storageListeners) {
      fn({ key: STORAGE_KEYS.THEME, newValue: 'dark', storageArea: foreignStorage });
      fn({ key: 'other_key', newValue: 'dark', storageArea: webStorage });
      fn({ key: null, newValue: null, storageArea: foreignStorage });
    }
    assertEqual(ctrl.getPreference(), 'light', 'Foreign storageArea and unrelated keys must not change theme');

    // localStorage.clear() in another tab dispatches StorageEvent with key === null
    ctrl.setPreference('dark');
    assertEqual(ctrl.getPreference(), 'dark');
    rawMap.clear();
    for (const fn of storageListeners) {
      fn({ key: null, newValue: null, storageArea: webStorage });
    }
    assertEqual(ctrl.getPreference(), 'system', 'Cross-tab localStorage.clear() (key === null) must reset to system');
    assertEqual(ctrl.getResolvedTheme(), 'dark', 'System media dark still resolves dark after clear');
    assertEqual(mockRoot.dataset.themePreference, 'system');
    assert(events.length >= 4, 'Theme subscribers should receive change snapshots');

    // Financial AppState, backups, and resetAllData remain completely decoupled from theme storage
    ctrl.setPreference('dark');
    const store = createStore({ storage: webStorage, getToday: () => '2026-12-08' });
    store.init();
    store.completeOnboarding({
      onboardingDate: '2026-12-01',
      cycleStartDay: 1,
      openingCashPaise: 10000,
      openingUpiPaise: 50000,
      openingSavingsPaise: 0,
      dailyBudgetTargetPaise: 0,
    });
    const backupJson = store.exportBackup();
    const parsedBackup = JSON.parse(backupJson);
    assertEqual(Object.prototype.hasOwnProperty.call(parsedBackup, 'theme'), false, 'Backup must not embed theme key');
    assertEqual(backupJson.includes('budget_manager_theme_v1'), false, 'Backup JSON must not embed STORAGE_KEYS.THEME');
    assertEqual(store.getState().schemaVersion, SCHEMA_VERSION);

    await store.resetAllData();
    assertEqual(store.getState().onboardingCompleted, false, 'Financial resetAllData resets AppState');
    assertEqual(rawMap.get(STORAGE_KEYS.THEME), 'dark', 'Financial resetAllData must preserve device theme preference');
  } finally {
    unsub();
    ctrl.destroy();
    assertEqual(mediaListeners.size, 0, 'destroy() must unsubscribe media query listener');
    assertEqual(windowListeners.get('storage')?.size || 0, 0, 'destroy() must unsubscribe storage listener');
  }
});

test('theme Phase 2: zero-FOUC inline pre-paint boot script in index.html sets data-theme before stylesheets', async () => {
  if (typeof fetch !== 'function' || typeof DOMParser === 'undefined') return;

  const res = await fetch('../index.html');
  assertEqual(res.ok, true, 'Fetching index.html for FOUC boot test must succeed');
  const html = await res.text();
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const headChildren = Array.from(parsed.head.children);

  const inlineScriptIndex = headChildren.findIndex(
    (node) => node.tagName === 'SCRIPT' && node.textContent.includes('budget_manager_theme_v1')
  );
  const firstStylesheetIndex = headChildren.findIndex(
    (node) => node.tagName === 'LINK' && node.getAttribute('rel') === 'stylesheet'
  );
  assert(inlineScriptIndex !== -1, 'index.html head must include pre-paint theme boot script');
  assert(firstStylesheetIndex !== -1, 'index.html head must include stylesheet links');
  assert(
    inlineScriptIndex < firstStylesheetIndex,
    'Theme boot script must execute before stylesheet links to prevent FOUC'
  );

  const bootScript = headChildren[inlineScriptIndex].textContent;
  const runBootScript = (storedTheme, systemDark) => {
    const fakeMeta = {
      content: '#f8fafc',
      setAttribute(name, val) {
        if (name === 'content') this.content = val;
      },
    };
    const fakeDoc = {
      documentElement: { dataset: {} },
      querySelector: (selector) => (selector === 'meta[name="theme-color"]' ? fakeMeta : null),
    };
    const fakeStorage = {
      getItem: (key) => (key === STORAGE_KEYS.THEME ? storedTheme : null),
    };
    const fakeMatchMedia = () => ({ matches: systemDark });
    const fakeWindow = { localStorage: fakeStorage, matchMedia: fakeMatchMedia };
    const exec = new Function('document', 'window', 'localStorage', 'matchMedia', bootScript);
    exec(fakeDoc, fakeWindow, fakeStorage, fakeMatchMedia);
    return { dataset: fakeDoc.documentElement.dataset, metaContent: fakeMeta.content };
  };

  const darkSaved = runBootScript('dark', false);
  assertEqual(darkSaved.dataset.theme, 'dark');
  assertEqual(darkSaved.dataset.themePreference, 'dark');
  assertEqual(darkSaved.metaContent, THEME_META_COLORS.dark);

  const lightSaved = runBootScript('light', true);
  assertEqual(lightSaved.dataset.theme, 'light');
  assertEqual(lightSaved.dataset.themePreference, 'light');
  assertEqual(lightSaved.metaContent, THEME_META_COLORS.light);

  const systemDarkResolved = runBootScript('system', true);
  assertEqual(systemDarkResolved.dataset.theme, 'dark');
  assertEqual(systemDarkResolved.dataset.themePreference, 'system');

  const invalidFallback = runBootScript('broken', true);
  assertEqual(invalidFallback.dataset.theme, 'dark');
  assertEqual(invalidFallback.dataset.themePreference, 'system');
});

test('theme Phase 2: header quick toggle, settings Appearance card, and unsaved form preservation', () => {
  if (typeof document === 'undefined') return;

  const savedBody = Array.from(document.body.childNodes);
  const savedTheme = document.documentElement.dataset.theme;
  const savedPref = document.documentElement.dataset.themePreference;
  const existingMeta = document.querySelector('meta[name="theme-color"]');
  const savedMetaContent = existingMeta?.getAttribute('content') ?? null;

  const host = document.createElement('div');
  host.innerHTML = `
    <header class="app-header"><div class="app-header__inner"><nav id="top-nav"></nav></div></header>
    <main id="app-main"></main>
    <nav id="bottom-nav"></nav>
    <div id="modal-root"></div>
    <div id="toast-region"></div>
  `;
  const testMeta = existingMeta || document.createElement('meta');
  if (!existingMeta) {
    testMeta.setAttribute('name', 'theme-color');
    testMeta.setAttribute('content', THEME_META_COLORS.light);
    document.head.appendChild(testMeta);
  }
  document.body.textContent = '';
  document.body.appendChild(host);

  const themeMap = new Map([[STORAGE_KEYS.THEME, 'light']]);
  const isolatedThemeStorage = {
    getItem: (k) => (themeMap.has(k) ? themeMap.get(k) : null),
    setItem: (k, v) => themeMap.set(k, String(v)),
  };
  let systemDark = true;
  const themeController = createThemeController({
    storage: isolatedThemeStorage,
    rootElement: document.documentElement,
    documentObj: document,
    windowObj: window,
    matchMedia: (q) => ({ matches: q === '(prefers-color-scheme: dark)' ? systemDark : false }),
  });

  try {
    const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-08' });
    store.init();
    store.completeOnboarding({
      onboardingDate: '2026-12-01',
      cycleStartDay: 1,
      openingCashPaise: 15000,
      openingUpiPaise: 60000,
      openingSavingsPaise: 0,
      dailyBudgetTargetPaise: 0,
    });
    const balanceBefore = store.getBalances();

    const app = mountApp({ store, themeController });
    const toggleBtn = document.getElementById('theme-toggle-btn');
    assert(toggleBtn !== null, 'Header must mount #theme-toggle-btn');
    assertEqual(document.documentElement.dataset.theme, 'light');
    assertEqual(toggleBtn.getAttribute('aria-pressed'), 'false');
    assertEqual(toggleBtn.getAttribute('aria-label'), 'Dark mode');
    assertEqual(toggleBtn.classList.contains('theme-toggle-btn--active'), false);
    assert(toggleBtn.textContent.includes('Dark'));

    // Navigate to Settings via top navigation and verify Appearance card controls
    app.navigate('settings');
    const appearanceCard = document.getElementById('settings-appearance-card');
    assert(appearanceCard !== null, 'Settings must render #settings-appearance-card');
    const themeBtns = Array.from(appearanceCard.querySelectorAll('[data-theme-choice]'));
    assertEqual(themeBtns.length, 3, 'Appearance card must provide Light, Dark, and System choices');

    // Modify an unsaved Settings control before toggling theme to verify #app-main is not destroyed
    const cycleSelect = document.getElementById('set-cycle-day');
    assert(cycleSelect !== null, 'Settings preferences form should be present');
    cycleSelect.value = '10';

    // Focus #theme-toggle-btn and activate -> preserves same button node & focus, updates semantics, keeps #app-main
    toggleBtn.focus();
    assertEqual(document.activeElement, toggleBtn, 'Toggle button must accept focus before activation');
    toggleBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    toggleBtn.click();
    assertEqual(document.getElementById('theme-toggle-btn'), toggleBtn, 'Toggle button must be updated in place');
    assertEqual(document.activeElement, toggleBtn, 'Keyboard focus must remain on #theme-toggle-btn after activation');
    assertEqual(document.documentElement.dataset.theme, 'dark');
    assertEqual(themeMap.get(STORAGE_KEYS.THEME), 'dark');
    assertEqual(toggleBtn.getAttribute('aria-pressed'), 'true');
    assertEqual(toggleBtn.getAttribute('aria-label'), 'Dark mode');
    assertEqual(toggleBtn.classList.contains('theme-toggle-btn--active'), true);
    assertEqual(testMeta.getAttribute('content'), THEME_META_COLORS.dark);
    assertEqual(document.getElementById('set-cycle-day'), cycleSelect, 'Theme switch must not re-render #app-main');
    assertEqual(cycleSelect.value, '10', 'Theme switch must preserve unsaved form input');

    // Spacebar activation back to Light also keeps focus on #theme-toggle-btn
    toggleBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    toggleBtn.click();
    assertEqual(document.activeElement, toggleBtn, 'Keyboard focus must stay on #theme-toggle-btn across Dark -> Light');
    assertEqual(document.documentElement.dataset.theme, 'light');
    assertEqual(toggleBtn.getAttribute('aria-pressed'), 'false');
    assertEqual(toggleBtn.getAttribute('aria-label'), 'Dark mode');

    // Switch back to Dark for Appearance sync verification
    toggleBtn.click();
    assertEqual(document.documentElement.dataset.theme, 'dark');

    const darkChoiceBtn = appearanceCard.querySelector('[data-theme-choice="dark"]');
    const lightChoiceBtn = appearanceCard.querySelector('[data-theme-choice="light"]');
    const systemChoiceBtn = appearanceCard.querySelector('[data-theme-choice="system"]');
    assertEqual(darkChoiceBtn.getAttribute('aria-pressed'), 'true');
    assertEqual(lightChoiceBtn.getAttribute('aria-pressed'), 'false');

    // Select Light in Appearance card
    lightChoiceBtn.click();
    assertEqual(document.documentElement.dataset.theme, 'light');
    assertEqual(lightChoiceBtn.getAttribute('aria-pressed'), 'true');
    assertEqual(toggleBtn.getAttribute('aria-pressed'), 'false');
    assertEqual(toggleBtn.getAttribute('aria-label'), 'Dark mode');

    // Select System (systemDark === true -> resolves dark)
    systemChoiceBtn.click();
    assertEqual(document.documentElement.dataset.themePreference, 'system');
    assertEqual(document.documentElement.dataset.theme, 'dark');
    assertEqual(systemChoiceBtn.getAttribute('aria-pressed'), 'true');
    assertEqual(toggleBtn.getAttribute('aria-pressed'), 'true');
    assert(appearanceCard.textContent.includes('Following device preference (currently Dark theme).'));

    const balanceAfter = store.getBalances();
    assertEqual(JSON.stringify(balanceAfter), JSON.stringify(balanceBefore), 'Theme toggling must not alter balances');
    app.destroy();
  } finally {
    themeController.destroy();
    if (!existingMeta && testMeta.parentNode) {
      testMeta.remove();
    } else if (existingMeta && savedMetaContent !== null) {
      existingMeta.setAttribute('content', savedMetaContent);
    }
    if (savedTheme === undefined) {
      delete document.documentElement.dataset.theme;
    } else {
      document.documentElement.dataset.theme = savedTheme;
    }
    if (savedPref === undefined) {
      delete document.documentElement.dataset.themePreference;
    } else {
      document.documentElement.dataset.themePreference = savedPref;
    }
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }
});

test('theme Phase 2: Light and Dark computed tokens and responsive shell layout without overflow', async () => {
  if (typeof document === 'undefined') return;

  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.left = '-9999px';
  iframe.style.top = '0';
  iframe.style.width = '320px';
  iframe.style.height = '740px';
  iframe.style.border = '0';
  iframe.style.visibility = 'hidden';
  document.body.appendChild(iframe);

  try {
    const iframeDoc = iframe.contentDocument;
    const iframeWin = iframe.contentWindow;
    iframeDoc.open();
    iframeDoc.write(`<!DOCTYPE html><html lang="en" data-theme="light"><head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
      <link rel="stylesheet" href="../css/tokens.css">
      <link rel="stylesheet" href="../css/base.css">
      <link rel="stylesheet" href="../css/layout.css">
      <link rel="stylesheet" href="../css/components.css">
    </head><body>
      <div id="app" class="app-shell">
        <header class="app-header">
          <div class="app-header__inner">
            <div class="app-header__brand">
              <span class="brand-dot" aria-hidden="true"></span>
              <span class="app-header__title">Budget Manager</span>
            </div>
            <div id="header-actions" class="app-header__actions">
              <nav id="top-nav" class="top-nav" aria-label="Primary navigation">
                <button type="button" class="nav-pill">Dashboard</button>
                <button type="button" class="nav-pill">Bills &amp; Splits</button>
                <button type="button" class="nav-pill">History</button>
                <button type="button" class="nav-pill nav-pill--active">Settings</button>
              </nav>
              <div id="theme-toggle-mount">
                <button id="theme-toggle-btn" type="button" class="theme-toggle-btn" aria-label="Dark mode" aria-pressed="false">
                  <span class="theme-toggle-btn__label">Dark</span>
                </button>
              </div>
            </div>
          </div>
        </header>
        <main id="app-main" class="app-main">
          <section id="settings-appearance-card" class="glass-card settings-card">
            <h2 class="card-title">Appearance</h2>
            <p class="field-hint">Switch between Light, Dark, or your device System theme.</p>
            <div class="segmented appearance-segmented" role="group" aria-label="Theme preference">
              <button type="button" class="segmented__btn segmented__btn--active" aria-pressed="true">Light</button>
              <button type="button" class="segmented__btn" aria-pressed="false">Dark</button>
              <button type="button" class="segmented__btn" aria-pressed="false">System</button>
            </div>
          </section>
        </main>
        <nav id="bottom-nav" class="bottom-nav" aria-label="Mobile navigation"></nav>
      </div>
    </body></html>`);
    iframeDoc.close();

    const styleLinks = Array.from(iframeDoc.querySelectorAll('link[rel="stylesheet"]'));
    await Promise.all(
      styleLinks.map((link) =>
        link.sheet
          ? Promise.resolve()
          : new Promise((resolve) => {
              link.addEventListener('load', resolve, { once: true });
              link.addEventListener('error', resolve, { once: true });
            })
      )
    );
    for (const link of styleLinks) {
      assert(Boolean(link.sheet), `Expected theme stylesheet to load: ${link.getAttribute('href')}`);
    }

    const waitFrame = () =>
      new Promise((resolve) => iframeWin.requestAnimationFrame(() => iframeWin.requestAnimationFrame(resolve)));

    // Verify Light theme computed tokens + mobile viewports (320px, 360px, 375px) & touch targets
    await waitFrame();
    const lightRootStyle = iframeWin.getComputedStyle(iframeDoc.documentElement);
    const lightCardStyle = iframeWin.getComputedStyle(iframeDoc.getElementById('settings-appearance-card'));
    assertEqual(lightRootStyle.getPropertyValue('--color-bg').trim(), '#f4f6fb');
    assertEqual(lightRootStyle.getPropertyValue('--color-surface').trim(), '#ffffff');
    assertEqual(lightRootStyle.getPropertyValue('--color-primary').trim(), '#2563eb');
    assertEqual(lightRootStyle.getPropertyValue('--color-secondary-accent').trim(), '#0d9488');
    assertEqual(lightCardStyle.backgroundColor, 'rgb(255, 255, 255)');
    assertEqual(
      iframeWin.getComputedStyle(iframeDoc.body).color,
      'rgb(15, 23, 42)',
      'Light mode primary text should use deep navy slate #0f172a'
    );

    for (const mobileW of [320, 360, 375]) {
      iframe.style.width = `${mobileW}px`;
      await waitFrame();
      const vpWidth = iframeDoc.documentElement.clientWidth;
      assert(iframeDoc.documentElement.scrollWidth <= vpWidth, `Theme header/appearance must not overflow ${mobileW}px`);
      const mobileToggleRect = iframeDoc.getElementById('theme-toggle-btn').getBoundingClientRect();
      assert(
        mobileToggleRect.height >= 44,
        `Mobile ${mobileW}px theme toggle height must be >= 44px (got ${mobileToggleRect.height})`
      );
      const segButtons = Array.from(iframeDoc.querySelectorAll('.appearance-segmented .segmented__btn'));
      assertEqual(segButtons.length, 3);
      for (const segBtn of segButtons) {
        const segRect = segBtn.getBoundingClientRect();
        assert(
          segRect.height >= 44,
          `Mobile ${mobileW}px Appearance segmented button height must be >= 44px (got ${segRect.height})`
        );
        assert(
          segRect.right <= vpWidth,
          `Mobile ${mobileW}px Appearance segmented button must fit inside viewport`
        );
      }
    }

    // Verify 768px tablet header (with all 4 nav pills + theme toggle) does not overflow or wrap
    iframe.style.width = '768px';
    await waitFrame();
    assert(
      iframeDoc.documentElement.scrollWidth <= iframeDoc.documentElement.clientWidth,
      '768px header and appearance layout must not overflow'
    );
    const tabletToggleRect = iframeDoc.getElementById('theme-toggle-btn').getBoundingClientRect();
    const tabletBrandRect = iframeDoc.querySelector('.app-header__brand').getBoundingClientRect();
    assert(
      tabletBrandRect.right <= tabletToggleRect.left,
      '768px brand title must stay separate from header actions'
    );

    // Switch to Dark theme and verify computed dark tokens, hover contrast >= 4.5:1, reduced-motion CSS, & 1280px desktop layout
    iframeDoc.documentElement.dataset.theme = 'dark';
    iframe.style.width = '1280px';
    await waitFrame();
    const darkRootStyle = iframeWin.getComputedStyle(iframeDoc.documentElement);
    const darkCardStyle = iframeWin.getComputedStyle(iframeDoc.getElementById('settings-appearance-card'));
    assertEqual(darkRootStyle.getPropertyValue('--color-bg').trim(), '#0b1120');
    assertEqual(darkRootStyle.getPropertyValue('--color-surface').trim(), '#131c31');
    assertEqual(darkRootStyle.getPropertyValue('--color-primary-text').trim(), '#60a5fa');
    assertEqual(darkRootStyle.getPropertyValue('--color-secondary-accent').trim(), '#2dd4bf');
    const darkHoverHex = darkRootStyle.getPropertyValue('--color-primary-hover').trim();
    const darkContrastHex = darkRootStyle.getPropertyValue('--color-primary-contrast').trim();
    const hexToRgb = (hex) => {
      const h = hex.replace('#', '');
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
    };
    const relLum = ([r, g, b]) => {
      const lin = (c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };
    const l1 = relLum(hexToRgb(darkContrastHex));
    const l2 = relLum(hexToRgb(darkHoverHex));
    const darkHoverContrast = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    assert(
      darkHoverContrast >= 4.5,
      `Dark primary hover contrast with contrast text must be >= 4.5:1 (got ${darkHoverContrast.toFixed(2)}:1 for ${darkHoverHex})`
    );
    assertEqual(darkCardStyle.backgroundColor, 'rgb(19, 28, 49)');
    assertEqual(
      iframeWin.getComputedStyle(iframeDoc.body).color,
      'rgb(241, 245, 249)',
      'Dark mode primary text should use crisp slate white #f1f5f9'
    );
    assert(
      iframeDoc.documentElement.scrollWidth <= iframeDoc.documentElement.clientWidth,
      'Dark theme desktop 1280px shell must not overflow'
    );

    // Verify base.css reduced-motion rule overrides html.theme-transition cleanly in CSS cascade
    const baseSheet = styleLinks.find((l) => l.getAttribute('href').includes('base.css'))?.sheet;
    assert(Boolean(baseSheet), 'base.css stylesheet must be inspectable');
    const baseRules = Array.from(baseSheet.cssRules);
    const transitionRuleIdx = baseRules.findIndex((r) => r.selectorText?.includes('html.theme-transition'));
    const reducedMotionRuleIdx = baseRules.findIndex((r) =>
      r.conditionText?.includes('prefers-reduced-motion: reduce')
    );
    assert(transitionRuleIdx !== -1 && reducedMotionRuleIdx > transitionRuleIdx, 'Reduced-motion media rule must follow html.theme-transition');
    const rmInnerRules = Array.from(baseRules[reducedMotionRuleIdx].cssRules);
    const hasTransitionThemeOverride = rmInnerRules.some(
      (r) => r.style?.getPropertyValue('--transition-theme').trim() === '0.01ms'
    );
    const hasThemeTransitionReset = rmInnerRules.some(
      (r) =>
        r.selectorText?.includes('html.theme-transition') &&
        r.style?.getPropertyPriority('transition-duration') === 'important' &&
        r.style?.getPropertyValue('transition-duration').trim() === '0.01ms'
    );
    assert(hasTransitionThemeOverride, 'Reduced motion must minimize --transition-theme token');
    assert(hasThemeTransitionReset, 'Reduced motion must override html.theme-transition with !important duration');
  } finally {
    iframe.remove();
  }
});

test('theme Phase 2.1: Settings subscription cleanup prevents leaks and mountApp.destroy() unsubscribes all global listeners', () => {
  if (typeof document === 'undefined') return;

  const savedBody = Array.from(document.body.childNodes);
  const savedTheme = document.documentElement.dataset.theme;
  const savedPref = document.documentElement.dataset.themePreference;

  const host = document.createElement('div');
  host.innerHTML = `
    <header class="app-header"><div class="app-header__inner"><nav id="top-nav"></nav></div></header>
    <main id="app-main"></main>
    <nav id="bottom-nav"></nav>
    <div id="modal-root"></div>
    <div id="toast-region"></div>
  `;
  document.body.textContent = '';
  document.body.appendChild(host);

  const memMap = new Map([[STORAGE_KEYS.THEME, 'light']]);
  const storage = {
    getItem: (k) => (memMap.has(k) ? memMap.get(k) : null),
    setItem: (k, v) => memMap.set(k, String(v)),
  };
  let activeSubCount = 0;
  let notifyCount = 0;
  const baseCtrl = createThemeController({
    storage,
    rootElement: document.documentElement,
    documentObj: document,
    windowObj: window,
    matchMedia: () => ({ matches: false }),
  });
  const trackedCtrl = {
    getPreference: () => baseCtrl.getPreference(),
    getResolvedTheme: () => baseCtrl.getResolvedTheme(),
    setPreference: (p, opts) => baseCtrl.setPreference(p, opts),
    toggleLightDark: () => baseCtrl.toggleLightDark(),
    destroy: () => baseCtrl.destroy(),
    subscribe(fn) {
      activeSubCount += 1;
      const wrapped = (snap) => {
        notifyCount += 1;
        fn(snap);
      };
      const unsub = baseCtrl.subscribe(wrapped);
      let cleaned = false;
      return () => {
        if (cleaned) return;
        cleaned = true;
        activeSubCount -= 1;
        unsub();
      };
    },
  };

  try {
    const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-08' });
    store.init();
    store.completeOnboarding({
      onboardingDate: '2026-12-01',
      cycleStartDay: 1,
      openingCashPaise: 10000,
      openingUpiPaise: 40000,
      openingSavingsPaise: 0,
      dailyBudgetTargetPaise: 0,
    });

    const app = mountApp({ store, themeController: trackedCtrl });
    assertEqual(activeSubCount, 1, 'Dashboard should hold only mountApp header subscription');

    // Repeatedly render and re-navigate Settings -> must never accumulate Settings listeners
    app.navigate('settings');
    assertEqual(activeSubCount, 2, 'Navigating to Settings should add exactly 1 Settings subscription');

    for (let i = 0; i < 12; i += 1) {
      app.render();
    }
    assertEqual(activeSubCount, 2, 'Repeated Settings re-renders must clean up previous Settings subscriptions');

    for (let i = 0; i < 5; i += 1) {
      app.navigate('history');
      assertEqual(activeSubCount, 1, 'Leaving Settings must unsubscribe Settings listener');
      app.navigate('settings');
      assertEqual(activeSubCount, 2, 'Returning to Settings must hold only 1 Settings listener');
    }

    notifyCount = 0;
    trackedCtrl.setPreference('dark');
    assertEqual(notifyCount, 2, 'Only header + active Settings subscriber should run on theme change');

    app.destroy();
    assertEqual(activeSubCount, 0, 'mountApp.destroy() must unsubscribe all theme listeners');
  } finally {
    baseCtrl.destroy();
    if (savedTheme === undefined) delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = savedTheme;
    if (savedPref === undefined) delete document.documentElement.dataset.themePreference;
    else document.documentElement.dataset.themePreference = savedPref;
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }

  // Verify owned themeController cleanup when mountApp() creates its own controller
  const host2 = document.createElement('div');
  host2.innerHTML = `
    <header class="app-header"><div class="app-header__inner"><nav id="top-nav"></nav></div></header>
    <main id="app-main"></main>
    <nav id="bottom-nav"></nav>
    <div id="modal-root"></div>
    <div id="toast-region"></div>
  `;
  const origAdd = window.addEventListener.bind(window);
  const origRemove = window.removeEventListener.bind(window);
  const addedWinEvents = [];
  const removedWinEvents = [];
  window.addEventListener = (type, fn, opts) => {
    addedWinEvents.push(type);
    return origAdd(type, fn, opts);
  };
  window.removeEventListener = (type, fn, opts) => {
    removedWinEvents.push(type);
    return origRemove(type, fn, opts);
  };
  try {
    document.body.textContent = '';
    document.body.appendChild(host2);
    const store2 = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-08' });
    const ownedApp = mountApp({ store: store2 });
    assert(addedWinEvents.includes('storage'), 'Owned themeController attaches storage listener');
    assert(addedWinEvents.includes('beforeinstallprompt'), 'mountApp attaches beforeinstallprompt listener');
    ownedApp.destroy();
    assert(removedWinEvents.includes('storage'), 'mountApp.destroy() removes owned themeController storage listener');
    assert(removedWinEvents.includes('beforeinstallprompt'), 'mountApp.destroy() removes beforeinstallprompt listener');
  } finally {
    window.addEventListener = origAdd;
    window.removeEventListener = origRemove;
    if (savedTheme === undefined) delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = savedTheme;
    if (savedPref === undefined) delete document.documentElement.dataset.themePreference;
    else document.documentElement.dataset.themePreference = savedPref;
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }
});

test('dashboard Phase 3: natural fintech styling, inflow/expense visual bar, zero blur/gradients, Light & Dark contrast, and zero overflow across 320-1440px', async () => {
  if (typeof document === 'undefined') return;

  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-14' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 180000,
    openingUpiPaise: 640000,
    openingSavingsPaise: 450000,
    expectedMonthlyAllowancePaise: 1200000,
    savingsTargetPaise: 150000,
  });
  const periodKey = getActivePeriod(store.getState()).periodKey;
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 18500,
    effectiveDate: '2026-12-14',
    periodKey,
    note: 'Campus Cafe',
  });
  store.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'travel',
    amountPaise: 6000,
    effectiveDate: '2026-12-14',
    periodKey,
    note: 'Metro card',
  });
  store.logTransaction({
    type: 'income',
    bucket: 'upi',
    source: 'freelance',
    amountPaise: 250000,
    effectiveDate: '2026-12-14',
    periodKey,
    note: 'Design gig',
  });
  store.addSavingsGoal({ name: 'Headphones', targetPaise: 400000, targetDate: null });
  store.addRecurringRule({
    title: 'Hostel Wi-Fi',
    kind: 'expense',
    bucket: 'upi',
    category: 'utilities_recharge',
    amountPaise: 59900,
    frequency: 'monthly',
    startDate: '2026-12-14',
  });

  const balancesBeforeRender = store.getBalances();
  const s2sBeforeRender = selectDashboardViewModel(store.getState(), '2026-12-14').safeToSpend;

  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.left = '-9999px';
  iframe.style.top = '0';
  iframe.style.width = '1280px';
  iframe.style.height = '900px';
  iframe.style.border = '0';
  iframe.style.visibility = 'hidden';
  document.body.appendChild(iframe);

  try {
    const iframeDoc = iframe.contentDocument;
    const iframeWin = iframe.contentWindow;
    iframeDoc.open();
    iframeDoc.write(`<!DOCTYPE html><html lang="en" data-theme="light"><head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
      <link rel="stylesheet" href="../css/tokens.css">
      <link rel="stylesheet" href="../css/base.css">
      <link rel="stylesheet" href="../css/layout.css">
      <link rel="stylesheet" href="../css/components.css">
    </head><body>
      <div id="app" class="app-shell">
        <header class="app-header">
          <div class="app-header__inner">
            <div class="app-header__brand">
              <span class="brand-dot" aria-hidden="true"></span>
              <span class="app-header__title">Budget Manager</span>
            </div>
            <div id="header-actions" class="app-header__actions">
              <nav id="top-nav" class="top-nav" aria-label="Primary navigation">
                <button type="button" class="nav-pill nav-pill--active">Dashboard</button>
                <button type="button" class="nav-pill">Bills &amp; Splits</button>
                <button type="button" class="nav-pill">History</button>
                <button type="button" class="nav-pill">Settings</button>
              </nav>
              <div id="theme-toggle-mount">
                <button id="theme-toggle-btn" type="button" class="theme-toggle-btn" aria-label="Dark mode" aria-pressed="false">
                  <span class="theme-toggle-btn__label">Dark</span>
                </button>
              </div>
            </div>
          </div>
        </header>
        <main id="app-main" class="app-main"></main>
        <nav id="bottom-nav" class="bottom-nav" aria-label="Mobile navigation">
          <button type="button" class="bottom-nav__item bottom-nav__item--active">Dashboard</button>
          <button type="button" class="bottom-nav__item">Bills &amp; Splits</button>
          <button type="button" class="bottom-nav__item">History</button>
          <button type="button" class="bottom-nav__item">Settings</button>
        </nav>
      </div>
    </body></html>`);
    iframeDoc.close();

    const styleLinks = Array.from(iframeDoc.querySelectorAll('link[rel="stylesheet"]'));
    await Promise.all(
      styleLinks.map((link) =>
        link.sheet
          ? Promise.resolve()
          : new Promise((resolve) => {
              link.addEventListener('load', resolve, { once: true });
              link.addEventListener('error', resolve, { once: true });
            })
      )
    );
    for (const link of styleLinks) {
      assert(Boolean(link.sheet), `Expected dashboard stylesheet to load: ${link.getAttribute('href')}`);
    }

    const dashView = renderDashboardView(store, {
      onOpenEntryModal: () => {},
      onNavigate: () => {},
      onSelectSummaryPeriod: () => {},
      onSelectQuickBucket: () => {},
    });
    const main = iframeDoc.getElementById('app-main');
    main.appendChild(iframeDoc.adoptNode(dashView));

    // Confirm domain calculations were never altered by dashboard view rendering
    assertEqual(JSON.stringify(store.getBalances()), JSON.stringify(balancesBeforeRender));
    assertEqual(
      JSON.stringify(selectDashboardViewModel(store.getState(), '2026-12-14').safeToSpend),
      JSON.stringify(s2sBeforeRender)
    );

    // Confirm required Phase 3 dashboard elements & selectors remain intact, and out-of-scope flow chart is absent
    assert(main.querySelector('.hero-card') !== null, 'Dashboard must render .hero-card');
    assert(main.querySelectorAll('.wallet-card').length === 3, 'Dashboard must render 3 .wallet-card items');
    assertEqual(main.querySelector('.overview-flow'), null, 'Out-of-scope .overview-flow visualization must be absent');
    assert(main.querySelector('.split-bar .split-bar__cash') !== null, 'Monthly Summary must render cash split bar');
    assert(main.querySelector('.split-bar .split-bar__upi') !== null, 'Monthly Summary must render upi split bar');
    assert(main.querySelector('.split-legend__dot--cash') !== null, 'Monthly Summary must render split legend indicators');
    assert(main.querySelectorAll('.category-bar').length >= 2, 'Category Breakdown must render active categories');
    assert(main.querySelectorAll('.recent-card .tx-row').length >= 3, 'Recent Transactions must render ledger rows');

    const waitFrame = () =>
      new Promise((resolve) => iframeWin.requestAnimationFrame(() => iframeWin.requestAnimationFrame(resolve)));

    // Inspect Light & Dark natural styling (no glass blur, no gradient backgrounds, single-line Monthly Summary title)
    for (const themeName of ['light', 'dark']) {
      iframeDoc.documentElement.dataset.theme = themeName;
      iframe.style.width = '1280px';
      await waitFrame();

      const bodyStyle = iframeWin.getComputedStyle(iframeDoc.body);
      const heroStyle = iframeWin.getComputedStyle(main.querySelector('.hero-card'));
      const catFillStyle = iframeWin.getComputedStyle(main.querySelector('.category-bar__fill'));
      assertEqual(bodyStyle.backgroundImage, 'none', `${themeName} body must not use radial/gradient background`);
      assertEqual(heroStyle.backgroundImage, 'none', `${themeName} hero-card must not use gradient background`);
      assertEqual(heroStyle.backdropFilter || 'none', 'none', `${themeName} cards must not use glassmorphism blur`);
      assertEqual(catFillStyle.backgroundImage, 'none', `${themeName} category fill must use solid understated accent`);
      assert(parseFloat(heroStyle.borderRadius) <= 14, 'Cards must avoid overly rounded radii');

      const posStyle = iframeWin.getComputedStyle(main.querySelector('.tx-amt--positive'));
      const negStyle = iframeWin.getComputedStyle(main.querySelector('.tx-amt--negative'));
      assert(posStyle.color !== negStyle.color, `${themeName} positive and negative ledger values must remain visually distinct`);

      const summaryHeading = Array.from(main.querySelectorAll('.summary-card .card-title')).find(
        (h) => h.textContent === 'Monthly Summary'
      );
      assert(Boolean(summaryHeading), 'Monthly Summary title must exist');
      assert(
        summaryHeading.getBoundingClientRect().height <= 32,
        `${themeName} Monthly Summary heading must stay single-line (height ${summaryHeading.getBoundingClientRect().height})`
      );

      for (const vpWidth of [320, 360, 375, 768, 1024, 1280, 1440]) {
        iframe.style.width = `${vpWidth}px`;
        await waitFrame();
        const layoutWidth = iframeDoc.documentElement.clientWidth;
        assert(
          iframeDoc.documentElement.scrollWidth <= layoutWidth,
          `Dashboard ${themeName} at ${vpWidth}px must not overflow horizontally (${iframeDoc.documentElement.scrollWidth} > ${layoutWidth})`
        );
      }
    }
  } finally {
    iframe.remove();
  }
});

test('dashboard Phase 3.1: recurring card stays at predictable right-column position across pending, overdue, upcoming, disabled-locks, and empty states', () => {
  if (typeof document === 'undefined') return;

  const assertRecurringFirstInRightCol = (storeInstance, label) => {
    const view = renderDashboardView(storeInstance, {
      onOpenEntryModal: () => {},
      onNavigate: () => {},
    });
    const cols = view.querySelectorAll(':scope > .dashboard-col');
    assertEqual(cols.length, 2, `${label}: dashboard must keep 2 columns`);
    const firstRightCard = cols[1].firstElementChild;
    assert(
      Boolean(firstRightCard && firstRightCard.classList.contains('recurring-card')),
      `${label}: recurring card must remain predictably first in second column`
    );
    return view;
  };

  // 1. Empty state (no recurring rules at all)
  const storeEmpty = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-14' });
  storeEmpty.init();
  storeEmpty.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 100000,
    openingSavingsPaise: 0,
  });
  const emptyView = assertRecurringFirstInRightCol(storeEmpty, 'empty');
  assert(
    emptyView.querySelector('.recurring-card').textContent.includes('No recurring transactions are due or upcoming')
  );
  assertEqual(emptyView.querySelector('.overview-flow'), null);

  // 2. Upcoming only (nextDueDate 5 days ahead -> no pending items)
  let currentToday = '2026-12-10';
  const storeStates = createStore({
    storage: createMemoryStorage(),
    getToday: () => currentToday,
    locks: { request: (_name, fn) => fn() },
  });
  storeStates.init();
  storeStates.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 100000,
    openingSavingsPaise: 0,
  });
  storeStates.addRecurringRule({
    title: 'Hostel Wi-Fi',
    kind: 'expense',
    bucket: 'upi',
    category: 'utilities_recharge',
    amountPaise: 59900,
    frequency: 'monthly',
    startDate: '2026-12-15',
  });
  const upcomingView = assertRecurringFirstInRightCol(storeStates, 'upcoming');
  assert(upcomingView.querySelector('.recurring-card').textContent.includes('Upcoming (Next 30 Days'));
  assert(upcomingView.querySelector('.recurring-card').textContent.includes('Hostel Wi-Fi'));

  // 3. Pending due today -> stays at exact same position with Confirm & Skip buttons
  currentToday = '2026-12-15';
  const pendingView = assertRecurringFirstInRightCol(storeStates, 'pending');
  assert(pendingView.querySelector('.recurring-card').textContent.includes('Due today'));
  assert(pendingView.querySelector('.recurring-card').textContent.includes('Confirm'));
  assert(pendingView.querySelector('.recurring-card').textContent.includes('Skip'));

  // 4. Overdue (2 days past scheduled date) -> stays at exact same position with Overdue badge
  currentToday = '2026-12-17';
  const overdueView = assertRecurringFirstInRightCol(storeStates, 'overdue');
  assert(overdueView.querySelector('.recurring-card').textContent.includes('Overdue'));
  assert(overdueView.querySelector('.recurring-row--overdue') !== null);

  // 5. Web Locks unavailable state -> stays at exact same position with disabled notice & buttons
  const noLockStore = createStore({
    storage: storeStates.getState ? createMemoryStorage() : createMemoryStorage(),
    getToday: () => '2026-12-17',
    locks: null,
  });
  noLockStore.init();
  noLockStore.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 100000,
    openingSavingsPaise: 0,
  });
  noLockStore.addRecurringRule({
    title: 'Bus Pass',
    kind: 'expense',
    bucket: 'cash',
    category: 'travel',
    amountPaise: 30000,
    frequency: 'monthly',
    startDate: '2026-12-14',
  });
  const lockedOutView = assertRecurringFirstInRightCol(noLockStore, 'locks-unavailable');
  assert(lockedOutView.querySelector('.recurring-lock-notice') !== null);
});

test('stage1 edit store: income/allowance cleanup, linked refund date/wallet sync, category lock, multiple refunds, repayment bounds, rollback, and reload persistence', () => {
  const mem = createMemoryStorage();
  let failPrimaryWrites = false;
  const flakyStorage = {
    get length() {
      return mem.length;
    },
    clear() {
      mem.clear();
    },
    getItem(k) {
      return mem.getItem(k);
    },
    key(i) {
      return mem.key(i);
    },
    removeItem(k) {
      mem.removeItem(k);
    },
    setItem(k, v) {
      if (k === STORAGE_KEYS.PRIMARY && failPrimaryWrites) {
        throw new Error('QuotaExceededError: simulated disk full');
      }
      mem.setItem(k, v);
    },
  };

  const today = '2026-12-20';
  const store = createStore({ storage: flakyStorage, getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 100000,
    openingUpiPaise: 200000,
    openingSavingsPaise: 50000,
  });

  // 1. Income -> Allowance removes stale source; Allowance -> Income requires valid source
  const incTx = store.logTransaction({
    type: 'income',
    bucket: 'upi',
    source: 'freelance',
    amountPaise: 75000,
    effectiveDate: '2026-12-05',
    note: 'Design sprint',
  });
  const editedAsAllowance = store.editEntry(incTx.entry.id, {
    type: 'allowance',
    bucket: 'cash',
    amountPaise: 80000,
    effectiveDate: '2026-12-06',
    note: 'Updated stipend',
  });
  assertEqual(editedAsAllowance.type, 'allowance');
  assertEqual(Object.prototype.hasOwnProperty.call(editedAsAllowance, 'source'), false, 'Stale source must be deleted on income->allowance transition');
  assertEqual(editedAsAllowance.bucket, 'cash');
  assertEqual(editedAsAllowance.amountPaise, 80000);
  assertEqual(editedAsAllowance.note, 'Updated stipend');
  assertEqual(
    selectHistoryResults(store.getState(), { query: 'Freelance' }).totalMatchingCount,
    0,
    'History search must not match removed source after transition'
  );

  // Switching back allowance -> income without valid source rejects without mutating state
  const stateBeforeInvalidSwitch = JSON.stringify(store.getState());
  assertThrows(
    () =>
      store.editEntry(incTx.entry.id, {
        type: 'income',
        bucket: 'upi',
        amountPaise: 80000,
        effectiveDate: '2026-12-06',
      }),
    'Allowance->income transition without valid source must fail'
  );
  assertEqual(JSON.stringify(store.getState()), stateBeforeInvalidSwitch, 'Rejected allowance->income transition must leave state intact');

  const backToIncome = store.editEntry(incTx.entry.id, {
    type: 'income',
    source: 'gift',
    bucket: 'upi',
    amountPaise: 85000,
    effectiveDate: '2026-12-06',
    note: 'Family gift',
  });
  assertEqual(backToIncome.type, 'income');
  assertEqual(backToIncome.source, 'gift');

  // 2. Expense with multiple linked refunds (partial split repayment in UPI + cash discount refund) + unrelated refund
  const groupExp = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 100000, // ₹1,000
    effectiveDate: '2026-12-10',
    note: 'Hostel dinner',
    split: { friendName: 'Rohan', owedPaise: 60000 },
  });
  const repayUpi = store.settleSplit({
    splitId: groupExp.split.id,
    amountPaise: 25000,
    bucket: 'upi',
    effectiveDate: '2026-12-12',
    note: 'First share',
  });
  const cashRefund = store.logTransaction({
    type: 'refund',
    bucket: 'cash',
    category: 'food_mess',
    relatedEntryId: groupExp.entry.id,
    relatedEffectiveDate: groupExp.entry.effectiveDate,
    confirmCrossBucket: true,
    amountPaise: 15000,
    effectiveDate: '2026-12-15',
    note: 'Cashback voucher',
  });
  const unrelatedExp = store.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'travel',
    amountPaise: 30000,
    effectiveDate: '2026-12-09',
    note: 'Cab',
  });
  const unrelatedRefund = store.logTransaction({
    type: 'refund',
    bucket: 'cash',
    category: 'travel',
    relatedEntryId: unrelatedExp.entry.id,
    relatedEffectiveDate: unrelatedExp.entry.effectiveDate,
    confirmCrossBucket: false,
    amountPaise: 5000,
    effectiveDate: '2026-12-11',
    note: 'Promo discount',
  });

  // Reject category change when linked refunds exist (no cascade, no partial mutation)
  const snapshotBeforeCatErr = JSON.stringify(store.getState());
  assertThrows(
    () => store.editEntry(groupExp.entry.id, { category: 'entertainment' }),
    'Category change on expense with linked refunds must reject'
  );
  assertEqual(JSON.stringify(store.getState()), snapshotBeforeCatErr);

  // Reject chronological violation (moving date between linked refunds or after earliest refund)
  assertThrows(
    () => store.editEntry(groupExp.entry.id, { effectiveDate: '2026-12-13' }),
    'Moving expense date later than earliest linked refund (2026-12-12) must reject'
  );
  assertEqual(JSON.stringify(store.getState()), snapshotBeforeCatErr);

  // Moving date earlier (2026-12-08 <= 2026-12-12 & 2026-12-15) syncs BOTH linked refunds and split, leaving unrelated refund untouched
  store.editEntry(groupExp.entry.id, { effectiveDate: '2026-12-08' });
  const afterDateMove = store.getState();
  assertEqual(afterDateMove.ledger.find((e) => e.id === repayUpi.id).relatedEffectiveDate, '2026-12-08');
  assertEqual(afterDateMove.ledger.find((e) => e.id === cashRefund.entry.id).relatedEffectiveDate, '2026-12-08');
  assertEqual(afterDateMove.splitRecords.find((s) => s.id === groupExp.split.id).effectiveDate, '2026-12-08');
  assertEqual(afterDateMove.ledger.find((e) => e.id === unrelatedRefund.entry.id).relatedEffectiveDate, '2026-12-09');

  // Wallet change (upi -> cash) updates confirmCrossBucket on BOTH linked refunds accurately (repayUpi -> true, cashRefund -> false)
  store.editEntry(groupExp.entry.id, { bucket: 'cash' });
  const afterBucketSwap = store.getState();
  assertEqual(afterBucketSwap.ledger.find((e) => e.id === repayUpi.id).confirmCrossBucket, true, 'UPI repayment vs Cash expense becomes cross-bucket');
  assertEqual(afterBucketSwap.ledger.find((e) => e.id === cashRefund.entry.id).confirmCrossBucket, false, 'Cash refund vs Cash expense is now same-bucket');

  // Amount reduction guards: cannot drop below split.owedPaise or linked refunds sum; valid reduction preserves split outstanding
  const snapshotBeforeAmtErr = JSON.stringify(store.getState());
  assertThrows(
    () => store.editEntry(groupExp.entry.id, { amountPaise: 50000 }), // < ₹600 owed
    'Reducing expense below split.owedPaise must fail'
  );
  assertThrows(
    () => store.editEntry(groupExp.entry.id, { split: { friendName: 'Rohan', owedPaise: 20000 } }), // < ₹250 repaid
    'Reducing owedPaise below already repaid amount must fail'
  );
  assertEqual(JSON.stringify(store.getState()), snapshotBeforeAmtErr);

  // Reduce expense to ₹750 with owed ₹550 (valid >= ₹250 repaid & >= ₹400 sum of linked refunds)
  store.editEntry(groupExp.entry.id, {
    amountPaise: 75000,
    split: { friendName: 'Rohan M', owedPaise: 55000 },
  });
  const splitAfterEdit = deriveSplitRecordState(
    store.getState().splitRecords.find((s) => s.id === groupExp.split.id),
    store.getState().ledger
  );
  assertEqual(splitAfterEdit.repaidPaise, 25000);
  assertEqual(splitAfterEdit.outstandingPaise, 30000);

  // Reject unconfirmed cross-bucket refund edit directly via store API (preserves validation)
  const snapshotBeforeCrossErr = JSON.stringify(store.getState());
  assertThrows(
    () => store.editEntry(cashRefund.entry.id, { bucket: 'upi', confirmCrossBucket: false }),
    'Linked cross-bucket refund edit without confirmCrossBucket must reject'
  );
  assertEqual(JSON.stringify(store.getState()), snapshotBeforeCrossErr);

  // 3. Adjustment & fixed_expense checks + storage failure rollback
  const corrTx = store.logTransaction({
    type: 'adjustment',
    reason: 'correction',
    direction: 'credit',
    bucket: 'cash',
    amountPaise: 12000,
    effectiveDate: '2026-12-16',
    note: 'Found cash note',
  });
  assertThrows(() => store.editEntry(corrTx.entry.id, { direction: 'debit' }), 'Adjustment direction must stay locked');

  const billRule = store.addFixedRule({
    title: 'Hostel Net',
    defaultAmountPaise: 60000,
    category: 'utilities_recharge',
    preferredBucket: 'upi',
    dueDay: 10,
  });
  const billInst = store.getState().fixedExpenseInstances['2026-12-01'].find((i) => i.ruleId === billRule.id);
  const payBillTx = store.payFixedBill({
    instanceId: billInst.instanceId,
    amountPaise: 30000,
    bucket: 'upi',
    effectiveDate: '2026-12-10',
    settleOnPayment: false,
  });
  assertThrows(() => store.editEntry(payBillTx.id, { category: 'shopping' }), 'Fixed bill payment category must stay locked');
  store.editEntry(payBillTx.id, { amountPaise: 45000 });
  assertEqual(
    deriveFixedInstanceState(
      store.getState().fixedExpenseInstances['2026-12-01'].find((i) => i.ruleId === billRule.id),
      store.getState().ledger
    ).remainingUnpaidPaise,
    15000,
    'Edited fixed_expense payment amount must recalculate remaining unpaid balance'
  );

  // Storage failure rolls back cleanly without corrupting memory or storage
  const stateBeforeDiskErr = JSON.stringify(store.getState());
  const rawBeforeDiskErr = mem.getItem(STORAGE_KEYS.PRIMARY);
  failPrimaryWrites = true;
  assertThrows(() => store.editEntry(groupExp.entry.id, { note: 'Should Rollback' }), 'Disk full must throw');
  failPrimaryWrites = false;
  assertEqual(JSON.stringify(store.getState()), stateBeforeDiskErr, 'In-memory state must roll back on storage failure');
  assertEqual(mem.getItem(STORAGE_KEYS.PRIMARY), rawBeforeDiskErr, 'Persisted state must remain untouched on storage failure');

  // Fresh store initialization retains all persisted edits
  const reloadedStore = createStore({ storage: mem, getToday: () => today });
  const initRes = reloadedStore.init();
  assertEqual(initRes.status, 'loaded');
  validateStateInvariants(reloadedStore.getState(), { today });
  const reloadedGroup = reloadedStore.getState().ledger.find((e) => e.id === groupExp.entry.id);
  assertEqual(reloadedGroup.amountPaise, 75000);
  assertEqual(reloadedGroup.bucket, 'cash');
  assertEqual(reloadedGroup.effectiveDate, '2026-12-08');
  assertEqual(reloadedStore.getState().ledger.find((e) => e.id === incTx.entry.id).source, 'gift');
});

test('stage1 edit modal: refund destination wallet & cross-bucket, adjustment without category, fixed-expense locked fields, income/allowance switch, and repaid-split guards', () => {
  if (typeof document === 'undefined') return;

  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-20' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 200000,
    openingUpiPaise: 300000,
  });

  const exp = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'academics',
    amountPaise: 50000,
    effectiveDate: '2026-12-10',
    note: 'Textbooks',
    split: { friendName: 'Meera', owedPaise: 25000 },
  });
  const repay = store.settleSplit({
    splitId: exp.split.id,
    amountPaise: 10000,
    bucket: 'upi',
    effectiveDate: '2026-12-12',
    note: 'Partial Meera',
  });
  const adj = store.logTransaction({
    type: 'adjustment',
    reason: 'correction',
    direction: 'debit',
    bucket: 'cash',
    amountPaise: 5000,
    effectiveDate: '2026-12-14',
    note: 'Cash discrepancy',
  });
  const inc = store.logTransaction({
    type: 'income',
    source: 'cashback',
    bucket: 'upi',
    amountPaise: 15000,
    effectiveDate: '2026-12-15',
    note: 'GPay reward',
  });
  const rule = store.addFixedRule({
    title: 'Mess Dues',
    defaultAmountPaise: 100000,
    category: 'food_mess',
    preferredBucket: 'upi',
    dueDay: 5,
  });
  const billInst = store.getState().fixedExpenseInstances['2026-12-01'].find((i) => i.ruleId === rule.id);
  const billPay = store.payFixedBill({
    instanceId: billInst.instanceId,
    amountPaise: 40000,
    bucket: 'upi',
    effectiveDate: '2026-12-11',
    settleOnPayment: false,
  });

  const { cleanup } = mountUiTestHarness(store);
  try {
    // 1. Refund edit modal shows Destination Wallet, locks category, switches wallet & sets confirmCrossBucket
    openEntryModal(store, { editingEntry: repay });
    assertEqual(document.getElementById('entry-modal-title').textContent, 'Edit Repayment');
    assert(document.body.textContent.includes('Destination Wallet'), 'Refund edit modal must label Destination Wallet');
    assertEqual(document.getElementById('entry-refund-category').disabled, true, 'Refund category must be locked');
    assertEqual(document.getElementById('entry-date').min, '2026-12-10', 'Linked refund date min must equal original expense date');
    const walletSel = document.getElementById('entry-refund-bucket');
    walletSel.value = 'cash';
    walletSel.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('entry-amount').value = '150';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    const updatedRepay = store.getState().ledger.find((e) => e.id === repay.id);
    assertEqual(updatedRepay.bucket, 'cash');
    assertEqual(updatedRepay.confirmCrossBucket, true, 'Switching linked refund wallet to Cash must set confirmCrossBucket = true');
    assertEqual(updatedRepay.amountPaise, 15000);

    // 1b. Unlinked refund edit modal preserves relatedEntryId: null, locks category, keeps confirmCrossBucket === false
    const unlinkedRefundTx = store.logTransaction({
      type: 'refund',
      bucket: 'upi',
      category: 'shopping',
      relatedEntryId: null,
      relatedEffectiveDate: null,
      confirmCrossBucket: false,
      amountPaise: 8000,
      effectiveDate: '2026-12-16',
      note: 'Store credit',
    });
    openEntryModal(store, { editingEntry: store.getState().ledger.find((e) => e.id === unlinkedRefundTx.entry.id) });
    assertEqual(document.getElementById('entry-modal-title').textContent, 'Edit Refund');
    assertEqual(document.getElementById('entry-refund-category').disabled, true);
    const unlinkedWalletSel = document.getElementById('entry-refund-bucket');
    unlinkedWalletSel.value = 'cash';
    unlinkedWalletSel.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    const updatedUnlinked = store.getState().ledger.find((e) => e.id === unlinkedRefundTx.entry.id);
    assertEqual(updatedUnlinked.bucket, 'cash');
    assertEqual(updatedUnlinked.relatedEntryId, null);
    assertEqual(updatedUnlinked.confirmCrossBucket, false);

    // 2. Adjustment edit modal has no expense category field and does not inject category property
    openEntryModal(store, { editingEntry: store.getState().ledger.find((e) => e.id === adj.entry.id) });
    assertEqual(document.getElementById('entry-modal-title').textContent, 'Edit Balance Adjustment');
    assertEqual(document.getElementById('entry-adjustment-subtype').value, 'Correction (Debit -)');
    document.getElementById('entry-amount').value = '75';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    const updatedAdj = store.getState().ledger.find((e) => e.id === adj.entry.id);
    assertEqual(updatedAdj.amountPaise, 7500);
    assertEqual(Object.prototype.hasOwnProperty.call(updatedAdj, 'category'), false, 'Adjustment edit must never add a category field');

    // 3. Fixed-expense edit modal displays bill title, locks category, and updates unpaid bill balance
    openEntryModal(store, { editingEntry: store.getState().ledger.find((e) => e.id === billPay.id) });
    assertEqual(document.getElementById('entry-modal-title').textContent, 'Edit Fixed Bill Payment');
    assertEqual(document.getElementById('entry-fixed-title').value, 'Mess Dues');
    assertEqual(document.getElementById('entry-fixed-category').disabled, true, 'Fixed bill payment category must stay locked');
    document.getElementById('entry-amount').value = '700';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assertEqual(
      deriveFixedInstanceState(
        store.getState().fixedExpenseInstances['2026-12-01'].find((i) => i.ruleId === rule.id),
        store.getState().ledger
      ).remainingUnpaidPaise,
      30000
    );

    // 4. Income -> Allowance switch removes stale source in modal
    openEntryModal(store, { editingEntry: store.getState().ledger.find((e) => e.id === inc.entry.id) });
    const kindSel = document.getElementById('entry-income-kind');
    kindSel.value = 'allowance';
    kindSel.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    const updatedInc = store.getState().ledger.find((e) => e.id === inc.entry.id);
    assertEqual(updatedInc.type, 'allowance');
    assertEqual(Object.prototype.hasOwnProperty.call(updatedInc, 'source'), false);

    // 5. Repaid split expense locks splitToggle and category and prevents lowering owed below repaid
    openEntryModal(store, { editingEntry: store.getState().ledger.find((e) => e.id === exp.entry.id) });
    assertEqual(document.getElementById('entry-split-toggle').disabled, true, 'Split toggle must lock after repayments');
    assertEqual(document.getElementById('entry-expense-category').disabled, true, 'Expense category must lock when linked refunds exist');
    document.getElementById('entry-split-owed').value = '50';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assert(document.querySelector('#modal-root .form-error').hidden === false, 'Lowering owed below repaid must show visible form error');
    document.querySelector('#modal-root button[aria-label="Close modal"]').click();
  } finally {
    cleanup();
  }
});

test('stage1 modal a11y: Tab/Shift+Tab focus trap, Cancel/Escape/backdrop/Save focus restoration, History replacement-row focus, main fallback, and listener cleanup', () => {
  if (typeof document === 'undefined') return;

  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-20' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 100000,
    openingUpiPaise: 200000,
  });
  const exp1 = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 25000,
    effectiveDate: '2026-12-10',
    note: 'Canteen thali',
  });

  const { app, cleanup } = mountUiTestHarness(store);
  try {
    app.navigate('history');

    // 1. Focus trap (Tab & Shift+Tab) + Cancel focus restoration
    const editBtn1 = document.querySelector(`.tx-row--history[data-entry-id="${CSS.escape(exp1.entry.id)}"] button[data-history-action="edit"]`);
    editBtn1.focus();
    editBtn1.click();

    const modalCard = document.querySelector('#modal-root .modal-card');
    const closeBtn = modalCard.querySelector('button[aria-label="Close modal"]');
    const submitBtn = modalCard.querySelector('button[type="submit"]');
    assert(Boolean(closeBtn) && Boolean(submitBtn));

    // Shift+Tab from first element wraps to last (submitBtn)
    closeBtn.focus();
    const shiftTabEvent = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(shiftTabEvent);
    assertEqual(shiftTabEvent.defaultPrevented, true, 'Shift+Tab on first focusable must wrap');
    assertEqual(document.activeElement, submitBtn);

    // Tab from last element wraps to first (closeBtn)
    const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    document.dispatchEvent(tabEvent);
    assertEqual(tabEvent.defaultPrevented, true, 'Tab on last focusable must wrap');
    assertEqual(document.activeElement, closeBtn);

    // Cancel restores focus to editBtn1
    modalCard.querySelector('button.btn--ghost').click();
    assertEqual(document.querySelector('#modal-root').textContent, '');
    assertEqual(document.activeElement, editBtn1, 'Cancel must restore focus to triggering button');

    // 2. Escape closes & restores focus; re-opening avoids duplicate keydown handlers
    editBtn1.focus();
    editBtn1.click();
    openEntryModal(store, { editingEntry: store.getState().ledger.find((e) => e.id === exp1.entry.id) });
    const escEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.dispatchEvent(escEvent);
    assertEqual(escEvent.defaultPrevented, true);
    assertEqual(document.querySelector('#modal-root').textContent, '');
    assertEqual(document.activeElement, editBtn1, 'Escape must restore focus cleanly');

    // 3. Backdrop click closes & restores focus
    editBtn1.focus();
    editBtn1.click();
    const backdrop = document.querySelector('#modal-root .modal-backdrop');
    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    assertEqual(document.activeElement, editBtn1, 'Backdrop click must restore focus');

    // 4. Save triggers History full re-render (detaching editBtn1) and restores focus onto replacement row's Edit button
    editBtn1.focus();
    editBtn1.click();
    document.getElementById('entry-note').value = 'Canteen thali edited';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assertEqual(editBtn1.isConnected, false, 'Old row button should detach on full mountApp re-render');
    const replacementEditBtn = document.querySelector(
      `.tx-row--history[data-entry-id="${CSS.escape(exp1.entry.id)}"] button[data-history-action="edit"]`
    );
    assertEqual(document.activeElement, replacementEditBtn, 'Save must focus replacement row Edit button');

    // 5. When filter hides edited row after Save, focus falls back safely inside #app-main (never body)
    const searchInput = document.querySelector('.history-layout input[type="search"]');
    searchInput.value = 'thali';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    const filteredEditBtn = document.querySelector(
      `.tx-row--history[data-entry-id="${CSS.escape(exp1.entry.id)}"] button[data-history-action="edit"]`
    );
    filteredEditBtn.focus();
    filteredEditBtn.click();
    document.getElementById('entry-note').value = 'Completely renamed';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assert(document.activeElement !== document.body, 'Fallback focus after row disappears must not drop to body');
    assert(document.getElementById('app-main').contains(document.activeElement), 'Fallback focus must remain inside #app-main');
  } finally {
    cleanup();
  }
});

test('stage1 edit history UI: edited values update cleanly, search drops removed source, and existing row actions & focus remain intact', () => {
  if (typeof document === 'undefined') return;

  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-20' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 150000,
  });
  const incTx = store.logTransaction({
    type: 'income',
    source: 'freelance',
    bucket: 'upi',
    amountPaise: 60000,
    effectiveDate: '2026-12-10',
    note: 'Side project',
  });

  const { app, cleanup } = mountUiTestHarness(store);
  try {
    app.navigate('history');
    const search = document.querySelector('.history-layout input[type="search"]');
    search.value = 'Freelance';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    assertEqual(document.querySelectorAll('.tx-row--history').length, 1);

    // Edit income -> allowance, change amount & wallet -> Freelance search returns 0, updated entry visible under All
    const rowEditBtn = document.querySelector('.tx-row--history button[data-history-action="edit"]');
    rowEditBtn.focus();
    rowEditBtn.click();
    document.getElementById('entry-income-kind').value = 'allowance';
    document.getElementById('entry-income-kind').dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('entry-income-bucket').value = 'cash';
    document.getElementById('entry-amount').value = '950';
    document.getElementById('entry-note').value = 'December allowance';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    assertEqual(document.querySelectorAll('.tx-row--history').length, 0, 'Old Freelance query must stop matching after transition to Allowance');
    document.querySelector('.empty-state button').click(); // Clear All Filters
    const updatedRow = document.querySelector(`.tx-row--history[data-entry-id="${CSS.escape(incTx.entry.id)}"]`);
    assert(Boolean(updatedRow), 'Edited row must render under All');
    assert(updatedRow.textContent.includes('Monthly Allowance'));
    assert(updatedRow.textContent.includes('Cash'));
    assert(updatedRow.textContent.includes('₹950.00'));
    assert(updatedRow.textContent.includes('December allowance'));

    // Existing row Delete -> Cancel focus restoration remains intact
    const delBtn = updatedRow.querySelector('button[data-history-action="delete"]');
    delBtn.focus();
    delBtn.click();
    assertEqual(document.activeElement?.dataset?.historyAction, 'cancel');
    document.activeElement.click();
    assertEqual(document.activeElement?.dataset?.historyAction, 'delete');
  } finally {
    cleanup();
  }
});

// --- Stage 2: Duplicate Transaction ---

test('stage2 duplicate domain: eligibility covers all eligible/ineligible types, closed periods, and draft sanitization', () => {
  const activeState = {
    periods: {
      '2026-11-01': { periodKey: '2026-11-01', startDate: '2026-11-01', endDate: '2026-11-30', status: 'closed' },
      '2026-12-01': { periodKey: '2026-12-01', startDate: '2026-12-01', endDate: '2026-12-31', status: 'active' },
    },
    ledger: [],
    splitRecords: [
      {
        id: 'split_old_1',
        sourceEntryId: 'exp_rec_split',
        friendName: 'Kiran Verma',
        owedPaise: 25000,
        effectiveDate: '2026-11-12',
        createdAt: '2026-11-12T10:00:00.000Z',
      },
    ],
  };

  const eligibleSamples = [
    {
      id: 'exp_rec_split',
      type: 'expense',
      bucket: 'upi',
      category: 'food_mess',
      amountPaise: 50000,
      effectiveDate: '2026-11-12',
      periodKey: '2026-11-01',
      note: 'Team lunch',
      recurringRuleId: 'rec_lunch',
      recurringScheduledDate: '2026-11-12',
      createdAt: '2026-11-12T10:00:00.000Z',
      updatedAt: '2026-11-12T10:00:00.000Z',
    },
    {
      id: 'inc_1',
      type: 'income',
      bucket: 'upi',
      source: 'freelance',
      amountPaise: 75000,
      effectiveDate: '2026-11-05',
      periodKey: '2026-11-01',
      note: 'Design gig',
    },
    {
      id: 'all_1',
      type: 'allowance',
      bucket: 'cash',
      amountPaise: 100000,
      effectiveDate: '2026-12-02',
      periodKey: '2026-12-01',
      note: 'Pocket money',
    },
    {
      id: 'tr_int',
      type: 'transfer',
      transferKind: 'internal',
      fromBucket: 'upi',
      toBucket: 'cash',
      amountPaise: 20000,
      effectiveDate: '2026-11-15',
      periodKey: '2026-11-01',
      note: 'ATM withdrawal',
    },
    {
      id: 'tr_save',
      type: 'transfer',
      transferKind: 'save',
      fromBucket: 'cash',
      toBucket: 'savings',
      amountPaise: 30000,
      effectiveDate: '2026-12-03',
      periodKey: '2026-12-01',
      note: 'Reserve',
    },
    {
      id: 'tr_wdr',
      type: 'transfer',
      transferKind: 'withdraw_savings',
      fromBucket: 'savings',
      toBucket: 'upi',
      amountPaise: 10000,
      effectiveDate: '2026-12-04',
      periodKey: '2026-12-01',
      note: 'Emergency float',
    },
  ];

  for (const sample of eligibleSamples) {
    assertEqual(isEntryDuplicable(sample, activeState).duplicable, true, `Should allow ${sample.id}`);
    assertEqual(getEntryPermissions(sample, activeState).duplicable, true, `Permissions should allow ${sample.id}`);
  }

  const closedExpPerm = getEntryPermissions(eligibleSamples[0], activeState);
  assertEqual(closedExpPerm.editable, false);
  assertEqual(closedExpPerm.deletable, false);
  assertEqual(closedExpPerm.duplicable, true);

  const ineligibleSamples = [
    { id: 'fix_1', type: 'fixed_expense', bucket: 'upi', category: 'utilities_recharge', instanceId: 'inst_1', settleOnPayment: false, amountPaise: 10000, effectiveDate: '2026-12-05', periodKey: '2026-12-01', note: 'WiFi' },
    { id: 'ref_1', type: 'refund', bucket: 'upi', category: 'food_mess', relatedEntryId: 'exp_1', relatedEffectiveDate: '2026-12-02', splitId: null, confirmCrossBucket: false, amountPaise: 5000, effectiveDate: '2026-12-06', periodKey: '2026-12-01', note: 'Refund' },
    { id: 'ref_split', type: 'refund', bucket: 'upi', category: 'food_mess', relatedEntryId: 'exp_rec_split', relatedEffectiveDate: '2026-11-12', splitId: 'split_old_1', confirmCrossBucket: false, amountPaise: 10000, effectiveDate: '2026-12-06', periodKey: '2026-12-01', note: 'Repaid' },
    { id: 'adj_open', type: 'adjustment', reason: 'opening_balance', direction: 'credit', bucket: 'cash', amountPaise: 50000, effectiveDate: '2026-11-01', periodKey: '2026-11-01', note: 'Opening' },
    { id: 'adj_rec', type: 'adjustment', reason: 'correction', direction: 'debit', bucket: 'cash', amountPaise: 5000, effectiveDate: '2026-12-05', periodKey: '2026-12-01', note: 'Correction' },
    { id: 'tr_sweep', type: 'transfer', transferKind: 'rollover_sweep', fromBucket: 'upi', toBucket: 'savings', amountPaise: 15000, effectiveDate: '2026-11-30', periodKey: '2026-11-01', note: 'Rollover' },
  ];

  for (const sample of ineligibleSamples) {
    assertEqual(isEntryDuplicable(sample, activeState).duplicable, false, `Should reject ${sample.id}`);
    assertEqual(getEntryPermissions(sample, activeState).duplicable, false, `Permissions should reject ${sample.id}`);
    assertThrows(() => buildDuplicateEntryDraft(sample, { state: activeState, today: '2026-12-20' }), `buildDuplicateEntryDraft should throw for ${sample.id}`);
  }

  // No active period => not duplicable
  const closedOnlyState = {
    periods: { '2026-11-01': activeState.periods['2026-11-01'] },
    ledger: [],
    splitRecords: [],
  };
  assertEqual(isEntryDuplicable(eligibleSamples[0], closedOnlyState).duplicable, false);

  // Stale active period => buildDuplicateEntryDraft throws RangeError explicitly
  assertThrows(() =>
    buildDuplicateEntryDraft(eligibleSamples[0], { state: activeState, today: '2027-01-05' })
  );

  // Recurring + closed-period + split draft sanitization
  const draft = buildDuplicateEntryDraft(eligibleSamples[0], {
    state: activeState,
    today: '2026-12-20',
  });
  assertEqual(draft.type, 'expense');
  assertEqual(draft.effectiveDate, '2026-12-20');
  assertEqual(draft.periodKey, '2026-12-01');
  assertEqual(draft.amountPaise, 50000);
  assertEqual(draft.bucket, 'upi');
  assertEqual(draft.category, 'food_mess');
  assertEqual(draft.note, 'Team lunch');
  assertEqual('id' in draft, false);
  assertEqual('createdAt' in draft, false);
  assertEqual('updatedAt' in draft, false);
  assertEqual('recurringRuleId' in draft, false);
  assertEqual('recurringScheduledDate' in draft, false);
  assertEqual(draft.split?.friendName, 'Kiran Verma');
  assertEqual(draft.split?.owedPaise, 25000);
  assertEqual('id' in draft.split, false);
  assertEqual('sourceEntryId' in draft.split, false);

  // Direct sanitizeCreateEntryFields strips unsupported keys while retaining legitimate refund/fixed_expense keys
  const cleanExp = sanitizeCreateEntryFields({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    source: 'salary',
    amountPaise: 1000,
    effectiveDate: '2026-12-20',
    periodKey: '2026-12-01',
    note: 'Coffee',
    recurringRuleId: 'rec_hack',
    recurringScheduledDate: '2026-12-20',
    splitId: 'split_hack',
    relatedEntryId: 'exp_hack',
    instanceId: 'inst_hack',
    id: 'txn_hack',
  });
  assertEqual('recurringRuleId' in cleanExp, false);
  assertEqual('recurringScheduledDate' in cleanExp, false);
  assertEqual('source' in cleanExp, false);
  assertEqual('splitId' in cleanExp, false);
  assertEqual('relatedEntryId' in cleanExp, false);
  assertEqual('instanceId' in cleanExp, false);
  assertEqual('id' in cleanExp, false);

  const cleanFixed = sanitizeCreateEntryFields({
    type: 'fixed_expense',
    bucket: 'upi',
    category: 'utilities_recharge',
    instanceId: 'inst_1',
    settleOnPayment: true,
    amountPaise: 2000,
    effectiveDate: '2026-12-20',
    periodKey: '2026-12-01',
    recurringRuleId: 'rec_hack',
  });
  assertEqual(cleanFixed.instanceId, 'inst_1');
  assertEqual(cleanFixed.settleOnPayment, true);
  assertEqual('recurringRuleId' in cleanFixed, false);
});

test('stage2 duplicate store: duplicates closed & active items with fresh IDs, strips recurring metadata, isolates splits, and preserves fixed/refund creation', async () => {
  let today = '2026-11-10';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 200000,
    openingUpiPaise: 500000,
  });

  // Closed-period transactions: split expense with partial repayment, income, allowance, transfers, fixed bill + refund
  const splitTx = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 60000,
    effectiveDate: '2026-11-05',
    note: 'Closed period split',
    split: { friendName: 'Aarav', owedPaise: 30000 },
  });
  store.settleSplit({
    splitId: splitTx.split.id,
    amountPaise: 10000,
    bucket: 'cash',
    effectiveDate: '2026-11-06',
    note: 'PartialNov',
  });

  const novIncome = store.logTransaction({
    type: 'income',
    source: 'freelance',
    bucket: 'upi',
    amountPaise: 40000,
    effectiveDate: '2026-11-07',
    note: 'Nov freelance',
  });
  const novAllowance = store.logTransaction({
    type: 'allowance',
    bucket: 'cash',
    amountPaise: 50000,
    effectiveDate: '2026-11-08',
    note: 'Nov allowance',
  });
  const novInternal = store.logTransaction({
    type: 'transfer',
    transferKind: 'internal',
    fromBucket: 'upi',
    toBucket: 'cash',
    amountPaise: 15000,
    effectiveDate: '2026-11-08',
    note: 'Internal move',
  });
  const novSave = store.logTransaction({
    type: 'transfer',
    transferKind: 'save',
    fromBucket: 'upi',
    toBucket: 'savings',
    amountPaise: 50000,
    effectiveDate: '2026-11-09',
    note: 'Nov save',
  });
  const novWithdraw = store.logTransaction({
    type: 'transfer',
    transferKind: 'withdraw_savings',
    fromBucket: 'savings',
    toBucket: 'cash',
    amountPaise: 10000,
    effectiveDate: '2026-11-10',
    note: 'Nov withdraw',
  });

  // Recurring rule confirmed in Nov
  const recRule = store.addRecurringRule({
    title: 'Gym membership',
    kind: 'expense',
    amountPaise: 120000,
    bucket: 'upi',
    category: 'health',
    frequency: 'monthly',
    startDate: '2026-11-10',
  });
  const recConfirm = await store.confirmRecurringOccurrence(recRule.id, '2026-11-10');
  const recEntry = recConfirm.entry;
  assertEqual(recEntry.recurringRuleId, recRule.id);

  // Move to Dec 2026 -> Nov 2026 is now closed
  today = '2026-12-15';
  store.syncPeriodsToDate(today);
  const activeDecPeriod = getActivePeriod(store.getState());
  assertEqual(activeDecPeriod.periodKey, '2026-12-01');

  // Verify fixed bill + refund logTransaction flows still work in active period
  const bill = store.addFixedRule({
    title: 'Internet',
    defaultAmountPaise: 70000,
    category: 'utilities_recharge',
    preferredBucket: 'upi',
    dueDay: 5,
  });
  const decInst = store.getState().fixedExpenseInstances['2026-12-01'].find((i) => i.ruleId === bill.id);
  const paidBill = store.logTransaction({
    type: 'fixed_expense',
    bucket: 'upi',
    category: 'utilities_recharge',
    instanceId: decInst.instanceId,
    settleOnPayment: true,
    amountPaise: 70000,
    effectiveDate: '2026-12-12',
    note: 'Fiber',
  });
  assertEqual(paidBill.entry.type, 'fixed_expense');
  const billRefund = store.logTransaction({
    type: 'refund',
    bucket: 'upi',
    category: 'utilities_recharge',
    relatedEntryId: paidBill.entry.id,
    relatedEffectiveDate: '2026-12-12',
    splitId: null,
    confirmCrossBucket: false,
    reopenFixedBill: false,
    amountPaise: 5000,
    effectiveDate: '2026-12-14',
    note: 'Promo cashback',
  });
  assertEqual(billRefund.entry.type, 'refund');

  // Direct logTransaction() strips recurring metadata if callers smuggle it
  const smuggled = store.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'food_mess',
    amountPaise: 5000,
    effectiveDate: '2026-12-15',
    note: 'Smuggle test',
    recurringRuleId: recRule.id,
    recurringScheduledDate: '2026-12-15',
  });
  assertEqual(smuggled.entry.recurringRuleId, undefined);
  assertEqual(smuggled.entry.recurringScheduledDate, undefined);

  // Duplicate every eligible closed-period entry into Dec active period
  for (const src of [splitTx.entry, novIncome.entry, novAllowance.entry, novInternal.entry, novSave.entry, novWithdraw.entry, recEntry]) {
    const stateSnap = store.getState();
    const draft = buildDuplicateEntryDraft(src, { state: stateSnap, today });
    const created = store.logTransaction(draft);
    assert(created.entry.id !== src.id, `Duplicate of ${src.id} must receive a fresh id`);
    assertEqual(created.entry.effectiveDate, today);
    assertEqual(created.entry.periodKey, '2026-12-01');
    assertEqual(created.entry.type, src.type);
    assertEqual(created.entry.amountPaise, src.amountPaise);
    assertEqual(created.entry.recurringRuleId, undefined, 'Recurring rule id must not be copied');
    assertEqual(created.entry.recurringScheduledDate, undefined, 'Recurring scheduled date must not be copied');

    if (src.id === splitTx.entry.id) {
      assert(Boolean(created.split), 'Duplicated split expense must create a fresh split record');
      assert(created.split.id !== splitTx.split.id, 'Duplicated split must have a fresh split id');
      assertEqual(created.split.sourceEntryId, created.entry.id);
      assertEqual(created.split.friendName, 'Aarav');
      assertEqual(created.split.owedPaise, 30000);
      assertEqual(created.split.effectiveDate, today);
      const dupDerived = deriveSplitRecordState(created.split, store.getState().ledger);
      assertEqual(dupDerived.repaidPaise, 0, 'Duplicated split must start with 0 repaid');
      assertEqual(dupDerived.outstandingPaise, 30000);
      assertEqual(dupDerived.status, 'open');

      // Settling original split further does NOT mutate duplicated split
      store.settleSplit({
        splitId: splitTx.split.id,
        amountPaise: 20000,
        bucket: 'upi',
        effectiveDate: '2026-12-15',
        note: 'Remaining on original',
      });
      const dupAfterOrigSettle = deriveSplitRecordState(created.split, store.getState().ledger);
      assertEqual(dupAfterOrigSettle.repaidPaise, 0, 'Original settlement must not affect duplicate split');
    }
  }

  validateStateInvariants(store.getState(), { today });
});

test('stage2 duplicate modal: prefills fields cleanly, defaults to today, fixes type, syncs stale active period, isolates splits, and restores focus on Cancel/Escape', () => {
  if (typeof document === 'undefined') return;

  let today = '2026-11-15';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 100000,
    openingUpiPaise: 200000,
  });

  const expSplit = store.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'travel',
    amountPaise: 45000,
    effectiveDate: '2026-11-05',
    note: 'Cab share',
    split: { friendName: 'Meera', owedPaise: 20000 },
  });
  store.settleSplit({
    splitId: expSplit.split.id,
    amountPaise: 5000,
    bucket: 'upi',
    effectiveDate: '2026-11-06',
    note: 'Part 1',
  });
  const allowanceTx = store.logTransaction({
    type: 'allowance',
    bucket: 'upi',
    amountPaise: 100000,
    effectiveDate: '2026-11-02',
    note: 'Monthly allowance',
  });
  store.logTransaction({
    type: 'transfer',
    transferKind: 'save',
    fromBucket: 'upi',
    toBucket: 'savings',
    amountPaise: 25000,
    effectiveDate: '2026-11-02',
    note: 'Build savings',
  });
  const transferTx = store.logTransaction({
    type: 'transfer',
    transferKind: 'withdraw_savings',
    fromBucket: 'savings',
    toBucket: 'upi',
    amountPaise: 15000,
    effectiveDate: '2026-11-03',
    note: 'Use savings',
  });
  const incomeTx = store.logTransaction({
    type: 'income',
    source: 'freelance',
    bucket: 'upi',
    amountPaise: 75000,
    effectiveDate: '2026-11-04',
    note: 'Logo gig',
  });
  const { cleanup } = mountUiTestHarness(store);
  try {
    const triggerBtn = document.createElement('button');
    triggerBtn.type = 'button';
    triggerBtn.textContent = 'Trigger Dup';
    document.body.appendChild(triggerBtn);
    triggerBtn.focus();

    // 1. Open split expense duplicate: verify title, button label, today date, locked tabs, editable split starting open
    openEntryModal(store, { duplicatingEntry: expSplit.entry });
    assertEqual(document.getElementById('entry-modal-title')?.textContent, 'Duplicate Transaction');
    assertEqual(document.querySelector('#modal-root button[type="submit"]')?.textContent, 'Save Duplicate');
    assertEqual(document.getElementById('entry-date')?.value, '2026-11-15');
    assertEqual(document.getElementById('entry-amount')?.value, '450');
    assertEqual(document.getElementById('entry-expense-bucket')?.value, 'cash');
    assertEqual(document.getElementById('entry-expense-category')?.value, 'travel');
    assertEqual(document.getElementById('entry-note')?.value, 'Cab share');

    const tabs = Array.from(document.querySelectorAll('#modal-root [role="tab"]'));
    const expTab = tabs.find((t) => t.textContent === 'Expense');
    const incTab = tabs.find((t) => t.textContent === 'Income');
    const trTab = tabs.find((t) => t.textContent === 'Transfer');
    assertEqual(expTab.getAttribute('aria-selected'), 'true');
    assertEqual(incTab.disabled, true, 'Cannot switch from Expense during duplication');
    assertEqual(trTab.disabled, true, 'Cannot switch from Expense during duplication');

    const splitToggle = document.getElementById('entry-split-toggle');
    assertEqual(splitToggle.checked, true);
    assertEqual(splitToggle.disabled, false, 'Split checkbox should remain editable when duplicating');
    assertEqual(document.getElementById('entry-expense-category')?.disabled, false, 'Original linked refunds must not lock category during duplicate');
    assertEqual(document.getElementById('entry-split-friend')?.value, 'Meera');
    assertEqual(document.getElementById('entry-split-owed')?.value, '200');
    assert(document.querySelector('.split-subcard .field-hint')?.textContent.includes('₹0 repaid'));

    // Verify Stage 1 focus trap (Shift+Tab / Tab wraps) & Escape restores focus to triggerBtn
    const closeBtn = document.querySelector('#modal-root button[aria-label="Close modal"]');
    const saveDupBtn = document.querySelector('#modal-root button[type="submit"]');
    closeBtn.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
    assertEqual(document.activeElement, saveDupBtn, 'Shift+Tab on first focusable should wrap to submit button');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    assertEqual(document.activeElement, closeBtn, 'Tab on last focusable should wrap to close button');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assertEqual(document.getElementById('modal-root')?.children.length, 0);
    assertEqual(document.activeElement, triggerBtn, 'Escape must restore focus to duplicate trigger');

    // 2. Allowance and Income duplicates lock income-kind select and prefill source/bucket
    openEntryModal(store, { duplicatingEntry: allowanceTx.entry });
    assertEqual(document.getElementById('entry-income-kind')?.value, 'allowance');
    assertEqual(document.getElementById('entry-income-kind')?.disabled, true);
    assertEqual(document.getElementById('entry-income-bucket')?.value, 'upi');
    document.querySelector('#modal-root button.btn--ghost').click(); // Cancel
    assertEqual(document.activeElement, triggerBtn, 'Cancel must restore focus to duplicate trigger');

    openEntryModal(store, { duplicatingEntry: incomeTx.entry });
    assertEqual(document.getElementById('entry-income-kind')?.value, 'income');
    assertEqual(document.getElementById('entry-income-kind')?.disabled, true);
    assertEqual(document.getElementById('entry-income-source')?.value, 'freelance');
    assertEqual(document.getElementById('entry-note')?.value, 'Logo gig');
    document.querySelector('#modal-root button.btn--ghost').click();

    // 3. Transfer duplicate prefills transfer buckets
    const saveTx = store.getState().ledger.find((e) => e.id === transferTx.entry.id);
    assert(Boolean(saveTx));
    openEntryModal(store, { duplicatingEntry: saveTx });
    assertEqual(document.getElementById('entry-transfer-from')?.value, 'savings');
    assertEqual(document.getElementById('entry-transfer-to')?.value, 'upi');
    assertEqual(document.getElementById('entry-date')?.value, '2026-11-15');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    // 4. Stale active-period test: advance system date past Nov 30 without pre-calling syncPeriodsToDate
    today = '2026-12-22';
    openEntryModal(store, { duplicatingEntry: expSplit.entry });
    assertEqual(getActivePeriod(store.getState()).periodKey, '2026-12-01', 'openEntryModal should sync stale active period before building duplicate');
    assertEqual(document.getElementById('entry-date')?.value, '2026-12-22');
    assertEqual(document.getElementById('entry-date')?.min, '2026-12-01');
    assertEqual(document.getElementById('entry-date')?.max, '2026-12-22');
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    const stateAfterSave = store.getState();
    const dupEntries = stateAfterSave.ledger.filter((e) => e.note === 'Cab share');
    assertEqual(dupEntries.length, 2);
    const createdDup = dupEntries.find((e) => e.id !== expSplit.entry.id);
    assertEqual(createdDup.periodKey, '2026-12-01');
    assertEqual(createdDup.effectiveDate, '2026-12-22');
    const createdDupSplit = stateAfterSave.splitRecords.find((s) => s.sourceEntryId === createdDup.id);
    assert(Boolean(createdDupSplit));
    assertEqual(deriveSplitRecordState(createdDupSplit, stateAfterSave.ledger).repaidPaise, 0);

    triggerBtn.remove();
  } finally {
    cleanup();
  }
});

test('stage2 duplicate history UI & responsive: History renders Duplicate on eligible active & closed rows only, restores focus, and fits 320px/360px/375px/1280px', async () => {
  if (typeof document === 'undefined') return;

  let today = '2026-11-15';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 150000,
    openingUpiPaise: 300000,
  });

  const bill = store.addFixedRule({
    title: 'Rent',
    defaultAmountPaise: 100000,
    category: 'rent_hostel',
    preferredBucket: 'upi',
    dueDay: 5,
  });
  const novInst = store.getState().fixedExpenseInstances['2026-11-01'].find((i) => i.ruleId === bill.id);
  const novBillPaid = store.logTransaction({
    type: 'fixed_expense',
    bucket: 'upi',
    category: 'rent_hostel',
    instanceId: novInst.instanceId,
    settleOnPayment: true,
    amountPaise: 100000,
    effectiveDate: '2026-11-05',
    note: 'Rent Nov',
  });
  const novRefund = store.logTransaction({
    type: 'refund',
    bucket: 'upi',
    category: 'food_mess',
    relatedEntryId: null,
    relatedEffectiveDate: null,
    splitId: null,
    confirmCrossBucket: false,
    amountPaise: 5000,
    effectiveDate: '2026-11-10',
    note: 'Nov refund',
  });
  const recRule = store.addRecurringRule({
    title: 'Sub Nov',
    kind: 'expense',
    amountPaise: 25000,
    bucket: 'upi',
    category: 'entertainment',
    frequency: 'monthly',
    startDate: '2026-11-12',
  });
  const novRec = (await store.confirmRecurringOccurrence(recRule.id, '2026-11-12')).entry;

  store.updateSettings({ rolloverMode: 'sweep_to_savings' });
  today = '2026-12-18';
  store.syncPeriodsToDate(today);
  const decAllowance = store.logTransaction({
    type: 'allowance',
    bucket: 'upi',
    amountPaise: 150000,
    effectiveDate: '2026-12-15',
    note: 'Dec allowance',
  }).entry;
  const decIncome = store.logTransaction({
    type: 'income',
    source: 'gift',
    bucket: 'cash',
    amountPaise: 80000,
    effectiveDate: '2026-12-15',
    note: 'Family gift',
  }).entry;
  const decExp = store.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'food_mess',
    amountPaise: 30000,
    effectiveDate: '2026-12-16',
    note: 'Lunch Dec',
  });
  const decTransfer = store.logTransaction({
    type: 'transfer',
    transferKind: 'internal',
    fromBucket: 'upi',
    toBucket: 'cash',
    amountPaise: 20000,
    effectiveDate: '2026-12-16',
    note: 'Wallet rebalance',
  }).entry;
  const decAdj = store.logTransaction({
    type: 'adjustment',
    reason: 'correction',
    direction: 'credit',
    bucket: 'cash',
    amountPaise: 2000,
    effectiveDate: '2026-12-17',
    note: 'Cash count',
  }).entry;

  const { app, cleanup } = mountUiTestHarness(store);
  try {
    app.navigate('history');

    // Dashboard should NOT have History duplicate actions
    app.navigate('dashboard');
    assertEqual(document.querySelectorAll('button[data-history-action="duplicate"]').length, 0);
    app.navigate('history');

    const getRow = (id) => document.querySelector(`.tx-row--history[data-entry-id="${CSS.escape(id)}"]`);
    assert(Boolean(getRow(decExp.entry.id)?.querySelector('button[data-history-action="duplicate"]')), 'Active expense has Duplicate');
    assert(Boolean(getRow(decAllowance.id)?.querySelector('button[data-history-action="duplicate"]')), 'Active allowance has Duplicate');
    assert(Boolean(getRow(decIncome.id)?.querySelector('button[data-history-action="duplicate"]')), 'Active income has Duplicate');
    assert(Boolean(getRow(decTransfer.id)?.querySelector('button[data-history-action="duplicate"]')), 'Active transfer has Duplicate');
    assert(Boolean(getRow(novRec.id)?.querySelector('button[data-history-action="duplicate"]')), 'Closed-period recurring expense has Duplicate');
    assert(Boolean(getRow(novRec.id)?.querySelector('.lock-tag')), 'Closed-period eligible row preserves lock icon');

    assertEqual(getRow(novBillPaid.entry.id)?.querySelector('button[data-history-action="duplicate"]'), null, 'fixed_expense must not show Duplicate');
    assertEqual(getRow(novRefund.entry.id)?.querySelector('button[data-history-action="duplicate"]'), null, 'refund must not show Duplicate');
    assertEqual(getRow(decAdj.id)?.querySelector('button[data-history-action="duplicate"]'), null, 'adjustment must not show Duplicate');
    const sweepEntry = store.getState().ledger.find((e) => e.transferKind === 'rollover_sweep');
    assert(Boolean(sweepEntry), 'Expected rollover_sweep entry after sweep_to_savings period close');
    assertEqual(getRow(sweepEntry.id)?.querySelector('button[data-history-action="duplicate"]'), null, 'rollover_sweep must not show Duplicate');

    // Trigger Duplicate on closed recurring row -> Escape restores focus to same row's Duplicate button
    const novDupBtn = getRow(novRec.id).querySelector('button[data-history-action="duplicate"]');
    novDupBtn.focus();
    novDupBtn.click();
    assertEqual(document.getElementById('entry-modal-title')?.textContent, 'Duplicate Transaction');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assertEqual(
      document.activeElement,
      getRow(novRec.id).querySelector('button[data-history-action="duplicate"]'),
      'Escape should restore focus to closed-row Duplicate button'
    );

    // Submit Duplicate -> creates new today row in active period without recurringRuleId and focuses new row Duplicate button
    getRow(novRec.id).querySelector('button[data-history-action="duplicate"]').click();
    const beforeCount = store.getState().ledger.length;
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    const afterLedger = store.getState().ledger;
    assertEqual(afterLedger.length, beforeCount + 1);
    const createdDup = afterLedger[afterLedger.length - 1];
    assertEqual(createdDup.effectiveDate, '2026-12-18');
    assertEqual(createdDup.periodKey, '2026-12-01');
    assertEqual(createdDup.recurringRuleId, undefined);
    const focusedRow = document.activeElement?.closest?.('.tx-row--history');
    assertEqual(focusedRow?.dataset?.entryId, createdDup.id, 'Focus should land on newly duplicated row in History');
  } finally {
    cleanup();
  }

  // Responsive verification at 320px, 360px, 375px, and 1280px with Duplicate + Edit + Delete + Lock rows
  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.left = '-9999px';
  iframe.style.top = '0';
  iframe.style.width = '320px';
  iframe.style.height = '800px';
  iframe.style.visibility = 'hidden';
  document.body.appendChild(iframe);
  try {
    const iframeDoc = iframe.contentDocument;
    iframeDoc.open();
    iframeDoc.write(`<!DOCTYPE html><html lang="en"><head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
      <link rel="stylesheet" href="../css/tokens.css">
      <link rel="stylesheet" href="../css/base.css">
      <link rel="stylesheet" href="../css/layout.css">
      <link rel="stylesheet" href="../css/components.css">
    </head><body>
      <div id="app" class="app-shell">
        <header class="app-header"><div class="app-header__inner"><div class="app-header__brand"><span class="app-header__title">Budget Manager</span></div><nav id="top-nav" class="top-nav"></nav></div></header>
        <main id="app-main" class="app-main"></main>
        <nav id="bottom-nav" class="bottom-nav"></nav>
      </div>
    </body></html>`);
    iframeDoc.close();
    const styleLinks = Array.from(iframeDoc.querySelectorAll('link[rel="stylesheet"]'));
    await Promise.all(
      styleLinks.map((link) =>
        link.sheet
          ? Promise.resolve()
          : new Promise((resolve) => {
              link.addEventListener('load', resolve, { once: true });
              link.addEventListener('error', resolve, { once: true });
            })
      )
    );
    const view = renderHistoryView(store, { onOpenEntryModal: () => {} });
    const main = iframeDoc.getElementById('app-main');
    main.appendChild(iframeDoc.adoptNode(view));

    const iframeWin = iframe.contentWindow;
    const waitFrame = () => new Promise((r) => iframeWin.requestAnimationFrame(() => r()));

    for (const width of [320, 360, 375]) {
      iframe.style.width = `${width}px`;
      await waitFrame();
      await waitFrame();
      const layoutWidth = iframeDoc.documentElement.clientWidth;
      assert(
        iframeDoc.documentElement.scrollWidth <= layoutWidth,
        `Stage 2 History mobile ${width}px must not overflow horizontally`
      );
      const dupButtons = Array.from(main.querySelectorAll('button[data-history-action="duplicate"]')).filter(
        (b) => !b.hidden && b.offsetParent !== null
      );
      assert(dupButtons.length >= 2, 'Expected both active and closed Duplicate buttons visible');
      for (const btn of dupButtons) {
        const rect = btn.getBoundingClientRect();
        assert(rect.width >= 44 && rect.height >= 44, `Duplicate mobile target below 44px at ${width}px: ${rect.width}x${rect.height}`);
        assert(rect.right <= layoutWidth + 1, `Duplicate button overflowed right edge at ${width}px`);
      }
    }

    iframe.style.width = '1280px';
    await waitFrame();
    await waitFrame();
    const desktopDupBtn = main.querySelector('button[data-history-action="duplicate"]');
    const dRect = desktopDupBtn.getBoundingClientRect();
    assert(dRect.height < 44, `Desktop Duplicate .icon-btn should remain compact (<44px), got ${dRect.height}`);
  } finally {
    iframe.remove();
  }
});

test('stage2 duplicate sync boundaries: limits period sync to expired duplicate opens, re-resolves refreshed/deleted source, and preserves Add/Edit/Duplicate focus restoration', () => {
  if (typeof document === 'undefined') return;

  // 1. Add, Edit, and unexpired Duplicate do NOT call syncPeriodsToDate; focus stays intact
  let todayA = '2026-11-15';
  const storage1 = createMemoryStorage();
  const baseStore = createStore({ storage: storage1, getToday: () => todayA });
  baseStore.init();
  baseStore.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 150000,
    openingUpiPaise: 300000,
  });
  const novExp = baseStore.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 25000,
    effectiveDate: '2026-11-15',
    note: 'Mess lunch',
  });

  let syncCalls = 0;
  const wrappedStore = {
    ...baseStore,
    syncPeriodsToDate(...args) {
      syncCalls += 1;
      return baseStore.syncPeriodsToDate(...args);
    },
  };

  {
    const { app, cleanup } = mountUiTestHarness(wrappedStore);
    try {
      syncCalls = 0; // Reset after mountApp() initial startup sync

      // Unexpired Duplicate (today = 2026-11-20 <= 2026-11-30) does NOT sync periods
      todayA = '2026-11-20';
      app.navigate('history');
      const dupBtnUnexpired = document.querySelector(
        `.tx-row--history[data-entry-id="${CSS.escape(novExp.entry.id)}"] button[data-history-action="duplicate"]`
      );
      dupBtnUnexpired.focus();
      dupBtnUnexpired.click();
      assertEqual(syncCalls, 0, 'Unexpired Duplicate modal open must not sync periods');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      assertEqual(document.activeElement, dupBtnUnexpired, 'Unexpired Duplicate Escape must restore focus');

      // Advance clock past Nov 30 without pre-syncing
      todayA = '2026-12-05';

      // Expired Add modal open does NOT sync periods & preserves Dashboard trigger focus on Cancel
      app.navigate('dashboard');
      const quickAddBtn = Array.from(document.querySelectorAll('#app-main button')).find((b) =>
        b.textContent.includes('Expense')
      );
      quickAddBtn.focus();
      quickAddBtn.click();
      assertEqual(syncCalls, 0, 'Add modal open must not sync expired periods');
      assertEqual(getActivePeriod(baseStore.getState()).periodKey, '2026-11-01', 'Add open must leave Nov period active');
      document.querySelector('#modal-root button.btn--ghost').click();
      assertEqual(quickAddBtn.isConnected, true, 'Add cancel should not have detached triggering button via sync re-render');
      assertEqual(document.activeElement, quickAddBtn, 'Add Cancel must restore focus to triggering button');

      // Expired Edit modal open does NOT sync periods, keeps entry editable, and restores focus to Edit button
      app.navigate('history');
      const editBtn = document.querySelector(
        `.tx-row--history[data-entry-id="${CSS.escape(novExp.entry.id)}"] button[data-history-action="edit"]`
      );
      editBtn.focus();
      editBtn.click();
      assertEqual(syncCalls, 0, 'Edit modal open must not sync expired periods');
      assertEqual(getActivePeriod(baseStore.getState()).periodKey, '2026-11-01', 'Edit open must keep entry period active');
      assertEqual(document.getElementById('entry-date')?.value, '2026-11-15');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      assertEqual(editBtn.isConnected, true, 'Edit Escape should keep row button connected without sync re-render');
      assertEqual(document.activeElement, editBtn, 'Edit Escape must restore focus to Edit button');

      // Deleted source on unexpired period aborts cleanly before opening modal
      const tempExp = baseStore.logTransaction({
        type: 'expense',
        bucket: 'cash',
        category: 'travel',
        amountPaise: 10000,
        effectiveDate: '2026-11-16',
        note: 'Temp bus',
      });
      baseStore.deleteEntry(tempExp.entry.id);
      const standaloneTrigger = document.createElement('button');
      standaloneTrigger.type = 'button';
      standaloneTrigger.textContent = 'Check deleted';
      document.body.appendChild(standaloneTrigger);
      standaloneTrigger.focus();
      document.getElementById('toast-region').textContent = '';
      openEntryModal(wrappedStore, { duplicatingEntry: tempExp.entry });
      assertEqual(syncCalls, 0, 'Already-deleted source must not sync expired periods');
      assertEqual(document.getElementById('modal-root').children.length, 0, 'Deleted source must not open modal');
      assert(
        document.querySelector('#toast-region .toast--warning')?.textContent.includes('no longer exists'),
        'Deleted source must show warning toast'
      );
      assertEqual(document.activeElement, standaloneTrigger);
      standaloneTrigger.remove();
    } finally {
      cleanup();
    }
  }

  // 2. Expired Duplicate syncs period AND re-resolves updated entry from external tab
  const sharedStorage2 = createMemoryStorage();
  let tabAToday = '2026-11-15';
  const tabA = createStore({ storage: sharedStorage2, getToday: () => tabAToday });
  tabA.init();
  tabA.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 200000,
    openingUpiPaise: 400000,
  });
  const origExp = tabA.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'shopping',
    amountPaise: 45000,
    effectiveDate: '2026-11-10',
    note: 'Before external update',
    split: { friendName: 'Rohan', owedPaise: 15000 },
  });
  const staleEntryRef = tabA.getState().ledger.find((e) => e.id === origExp.entry.id);

  // Tab B updates the same entry & its split in shared storage
  const tabB = createStore({ storage: sharedStorage2, getToday: () => '2026-11-16' });
  tabB.init();
  tabB.editEntry(origExp.entry.id, {
    amountPaise: 70000,
    note: 'Updated in Tab B',
    split: { friendName: 'Rohan', owedPaise: 35000 },
  });

  let syncCountA = 0;
  const wrappedTabA = {
    ...tabA,
    syncPeriodsToDate(...args) {
      syncCountA += 1;
      return tabA.syncPeriodsToDate(...args);
    },
  };

  {
    const { app, cleanup } = mountUiTestHarness(wrappedTabA);
    try {
      syncCountA = 0;
      tabAToday = '2026-12-06'; // Now expired vs 2026-11-30; Tab A still holds stale Nov History state
      app.navigate('history');
      const dupBtn = document.querySelector(
        `.tx-row--history[data-entry-id="${CSS.escape(origExp.entry.id)}"] button[data-history-action="duplicate"]`
      );
      dupBtn.focus();
      openEntryModal(wrappedTabA, { duplicatingEntry: staleEntryRef });

      assertEqual(syncCountA, 1, 'Expired Duplicate must call syncPeriodsToDate once');
      assertEqual(getActivePeriod(tabA.getState()).periodKey, '2026-12-01', 'Active period must roll to Dec');
      assertEqual(document.getElementById('entry-amount')?.value, '700', 'Must prefill refreshed amount after sync');
      assertEqual(document.getElementById('entry-note')?.value, 'Updated in Tab B', 'Must prefill refreshed note after sync');
      assertEqual(document.getElementById('entry-split-owed')?.value, '350', 'Must prefill refreshed split after sync');
      assertEqual(document.getElementById('entry-date')?.value, '2026-12-06');

      // Escape restores focus cleanly to closed-row Duplicate button after sync re-render
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const updatedRowDupBtn = document.querySelector(
        `.tx-row--history[data-entry-id="${CSS.escape(origExp.entry.id)}"] button[data-history-action="duplicate"]`
      );
      assertEqual(document.activeElement, updatedRowDupBtn, 'Escape must focus post-sync History row Duplicate button');
    } finally {
      cleanup();
    }
  }

  // 3. Cross-tab deletion discovered during expired Duplicate sync aborts cleanly without opening stale modal
  const sharedStorage3 = createMemoryStorage();
  let tab3Today = '2026-11-15';
  const tab3A = createStore({ storage: sharedStorage3, getToday: () => tab3Today });
  tab3A.init();
  tab3A.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 100000,
    openingUpiPaise: 200000,
  });
  const doomedExp = tab3A.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'chai_snacks',
    amountPaise: 5000,
    effectiveDate: '2026-11-12',
    note: 'Deleted remotely',
  });

  const { app, cleanup } = mountUiTestHarness(tab3A);
  try {
    app.navigate('history');
    const staleBtn = document.querySelector(
      `.tx-row--history[data-entry-id="${CSS.escape(doomedExp.entry.id)}"] button[data-history-action="duplicate"]`
    );
    assert(Boolean(staleBtn), 'Expected stale Duplicate button in History before remote delete');

    // Remote Tab B deletes entry in sharedStorage3 without notifying Tab A
    const tab3B = createStore({ storage: sharedStorage3, getToday: () => '2026-11-16' });
    tab3B.init();
    tab3B.deleteEntry(doomedExp.entry.id);

    // Tab A crosses period boundary and user clicks the still-rendered stale Duplicate button
    tab3Today = '2026-12-08';
    document.getElementById('toast-region').textContent = '';
    staleBtn.focus();
    staleBtn.click();

    assertEqual(getActivePeriod(tab3A.getState()).periodKey, '2026-12-01');
    assertEqual(document.getElementById('modal-root').children.length, 0, 'Externally deleted entry must abort modal open');
    assert(
      document.querySelector('#toast-region .toast--warning')?.textContent.includes('no longer exists'),
      'Externally deleted entry must show warning toast'
    );
    assert(document.activeElement !== document.body, 'Aborting after sync re-render must not drop focus to document.body');
  } finally {
    cleanup();
  }
});

test('stage2 add & expired-period submit: protects Cancel, rolls back failures atomically, handles sweep & negative confirm, preserves backdated Add, and supports all Add entry types & splits', () => {
  if (typeof document === 'undefined') return;

  // Part 1: Normal Add flows (Expense plain/split, Income <-> Allowance switch, Transfer, negative confirm & cancel)
  let today1 = '2026-11-15';
  const store1 = createStore({ storage: createMemoryStorage(), getToday: () => today1 });
  store1.init();
  store1.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 10000,   // ₹100
    openingUpiPaise: 100000,   // ₹1,000
    openingSavingsPaise: 20000, // ₹200
  });

  {
    const { cleanup } = mountUiTestHarness(store1);
    try {
      const triggerBtn = document.createElement('button');
      triggerBtn.type = 'button';
      triggerBtn.textContent = 'Open Add';
      document.body.appendChild(triggerBtn);
      triggerBtn.focus();

      // 1a. Plain Expense in Add mode
      openEntryModal(store1, { mode: 'expense' });
      assertEqual(document.getElementById('entry-modal-title')?.textContent, 'New Transaction');
      document.getElementById('entry-amount').value = '120';
      document.getElementById('entry-expense-bucket').value = 'upi';
      document.getElementById('entry-expense-category').value = 'food_mess';
      document.getElementById('entry-note').value = 'Plain lunch';
      document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      const plainEntry = store1.getState().ledger.find((e) => e.note === 'Plain lunch');
      assert(Boolean(plainEntry), 'Plain Add expense should persist');
      assertEqual(store1.getState().splitRecords.length, 0);

      // 1b. Split Expense in Add mode
      openEntryModal(store1, { mode: 'expense' });
      document.getElementById('entry-amount').value = '300';
      document.getElementById('entry-expense-bucket').value = 'upi';
      document.getElementById('entry-expense-category').value = 'travel';
      document.getElementById('entry-note').value = 'Shared auto';
      const splitChk = document.getElementById('entry-split-toggle');
      splitChk.checked = true;
      splitChk.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('entry-split-friend').value = 'Kabir';
      document.getElementById('entry-split-owed').value = '150';
      document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      const splitEntry = store1.getState().ledger.find((e) => e.note === 'Shared auto');
      assert(Boolean(splitEntry));
      const createdSplit = store1.getState().splitRecords.find((s) => s.sourceEntryId === splitEntry.id);
      assertEqual(createdSplit?.friendName, 'Kabir');
      assertEqual(createdSplit?.owedPaise, 15000);

      // 1c. Switch tab to Income and toggle Income -> Allowance -> Income
      openEntryModal(store1, { mode: 'expense' });
      const incTab = Array.from(document.querySelectorAll('#modal-root [role="tab"]')).find((t) => t.textContent === 'Income');
      incTab.click();
      const kindSel = document.getElementById('entry-income-kind');
      const sourceSel = document.getElementById('entry-income-source');
      const sourceField = sourceSel.closest('.field');
      kindSel.value = 'allowance';
      kindSel.dispatchEvent(new Event('change', { bubbles: true }));
      assertEqual(sourceField.hidden, true, 'Switching Add Income -> Allowance must hide source field');
      document.getElementById('entry-amount').value = '500';
      document.getElementById('entry-income-bucket').value = 'upi';
      document.getElementById('entry-note').value = 'Mid-month allowance';
      document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      const addAllow = store1.getState().ledger.find((e) => e.note === 'Mid-month allowance');
      assertEqual(addAllow?.type, 'allowance');
      assertEqual('source' in addAllow, false);

      openEntryModal(store1, { mode: 'income' });
      assertEqual(kindSel.disabled, false, 'Add mode must allow switching Income/Allowance');
      document.getElementById('entry-income-kind').value = 'income';
      document.getElementById('entry-income-kind').dispatchEvent(new Event('change', { bubbles: true }));
      assertEqual(document.getElementById('entry-income-source').closest('.field').hidden, false);
      document.getElementById('entry-income-source').value = 'gift';
      document.getElementById('entry-income-bucket').value = 'cash';
      document.getElementById('entry-amount').value = '200';
      document.getElementById('entry-note').value = 'Gift cash';
      document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      const addInc = store1.getState().ledger.find((e) => e.note === 'Gift cash');
      assertEqual(addInc?.type, 'income');
      assertEqual(addInc?.source, 'gift');

      // 1d. Add Transfer mode (internal upi -> cash)
      openEntryModal(store1, { mode: 'transfer' });
      document.getElementById('entry-transfer-from').value = 'upi';
      document.getElementById('entry-transfer-to').value = 'cash';
      document.getElementById('entry-amount').value = '50';
      document.getElementById('entry-note').value = 'ATM';
      document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      const addTr = store1.getState().ledger.find((e) => e.note === 'ATM');
      assertEqual(addTr?.transferKind, 'internal');

      // 1e. Negative-balance warning: Edit Amount / Cancel leaves ledger unchanged, Yes Save persists
      // Current cash = 10000 + 20000 + 5000 = 35000 paise (₹350)
      const countBeforeNeg = store1.getState().ledger.length;
      openEntryModal(store1, { mode: 'expense' });
      document.getElementById('entry-amount').value = '500';
      document.getElementById('entry-expense-bucket').value = 'cash';
      document.getElementById('entry-expense-category').value = 'shopping';
      document.getElementById('entry-note').value = 'Over cash';
      document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      const confirmBox = document.querySelector('#modal-root .confirm-box');
      assertEqual(confirmBox.hidden, false, 'Expected negative Cash warning box');
      assert(confirmBox.textContent.includes('-₹150.00'));
      assertEqual(store1.getState().ledger.length, countBeforeNeg, 'Warning prompt must not persist yet');

      // Edit Amount hides confirm box without saving; Cancel keeps state untouched
      Array.from(confirmBox.querySelectorAll('button')).find((b) => b.textContent === 'Edit Amount').click();
      assertEqual(confirmBox.hidden, true);
      document.querySelector('#modal-root button.btn--ghost').click();
      assertEqual(store1.getState().ledger.length, countBeforeNeg);

      // Re-open, trigger warning, click Yes, Save Entry -> persists
      openEntryModal(store1, { mode: 'expense' });
      document.getElementById('entry-amount').value = '500';
      document.getElementById('entry-expense-bucket').value = 'cash';
      document.getElementById('entry-expense-category').value = 'shopping';
      document.getElementById('entry-note').value = 'Confirmed negative';
      document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      const yesBtn = Array.from(document.querySelectorAll('#modal-root .confirm-box button')).find((b) =>
        b.textContent.includes('Yes, Save Entry')
      );
      yesBtn.click();
      assertEqual(store1.getState().ledger.length, countBeforeNeg + 1);
      assertEqual(store1.getBalances().cash, -15000);

      triggerBtn.remove();
    } finally {
      cleanup();
    }
  }

  // Part 2: Expired Add submission behavior (Cancel, invalid fail, insufficient Savings rollback, backdated Nov save, atomic Dec save + recovery)
  let today2 = '2026-11-15';
  const store2 = createStore({ storage: createMemoryStorage(), getToday: () => today2 });
  store2.init();
  store2.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,    // ₹500
    openingUpiPaise: 80000,     // ₹800
    openingSavingsPaise: 10000, // ₹100
    rolloverMode: 'carry_forward',
  });

  {
    const { cleanup } = mountUiTestHarness(store2);
    try {
      today2 = '2026-12-05'; // Expired Nov 30

      // 2a. Open expired Add & Cancel -> no rollover
      openEntryModal(store2, { mode: 'expense' });
      document.querySelector('#modal-root button.btn--ghost').click();
      assertEqual(getActivePeriod(store2.getState()).periodKey, '2026-11-01');
      assertEqual(store2.getRecoverySnapshot(), null);

      // 2b. Invalid amount & invalid future date -> errorBox shown, no rollover
      openEntryModal(store2, { mode: 'expense' });
      document.getElementById('entry-amount').value = 'not-a-number';
      document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      assertEqual(document.querySelector('#modal-root .form-error').hidden, false);
      assertEqual(getActivePeriod(store2.getState()).periodKey, '2026-11-01');

      document.getElementById('entry-amount').value = '100';
      document.getElementById('entry-date').value = '2026-12-06'; // Future (> today2)
      document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      assertEqual(document.querySelector('#modal-root .form-error').hidden, false);
      assertEqual(getActivePeriod(store2.getState()).periodKey, '2026-11-01');
      document.querySelector('#modal-root button.btn--ghost').click();

      // 2c. Failed withdraw_savings (> ₹100 Savings) -> invariant error aborts atomically WITHOUT rolling period forward!
      openEntryModal(store2, { mode: 'transfer' });
      document.getElementById('entry-transfer-from').value = 'savings';
      document.getElementById('entry-transfer-to').value = 'upi';
      document.getElementById('entry-amount').value = '500'; // Exceeds ₹100 Savings
      document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      assertEqual(document.querySelector('#modal-root .form-error').hidden, false);
      assertEqual(getActivePeriod(store2.getState()).periodKey, '2026-11-01', 'Failed Savings withdrawal must NOT roll Nov into Dec');
      assertEqual(store2.getState().periods['2026-11-01'].status, 'active');
      assertEqual(store2.getRecoverySnapshot(), null);
      document.querySelector('#modal-root button.btn--ghost').click();

      // 2d. Backdated Add within existing active Nov period ('2026-11-28') saves into Nov without rollover!
      openEntryModal(store2, { mode: 'expense' });
      document.getElementById('entry-date').value = '2026-11-28';
      document.getElementById('entry-amount').value = '80';
      document.getElementById('entry-expense-bucket').value = 'cash';
      document.getElementById('entry-expense-category').value = 'chai_snacks';
      document.getElementById('entry-note').value = 'Backdated Nov chai';
      document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      const backdated = store2.getState().ledger.find((e) => e.note === 'Backdated Nov chai');
      assertEqual(backdated?.effectiveDate, '2026-11-28');
      assertEqual(backdated?.periodKey, '2026-11-01');
      assertEqual(getActivePeriod(store2.getState()).periodKey, '2026-11-01', 'Backdated Nov save must leave Nov active');

      // 2e. Valid today ('2026-12-05') Add rolls over Nov -> Dec atomically in ONE commitMutation with recovery snapshot
      let mutations = 0;
      const unsub = store2.subscribe((_s, meta) => {
        if (meta?.reason === 'mutation') mutations += 1;
      });
      openEntryModal(store2, { mode: 'expense' });
      document.getElementById('entry-amount').value = '150';
      document.getElementById('entry-expense-bucket').value = 'upi';
      document.getElementById('entry-expense-category').value = 'groceries';
      document.getElementById('entry-note').value = 'Dec groceries';
      document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      unsub();

      assertEqual(mutations, 1, 'Expired Add rollover + creation must commit atomically in ONE mutation');
      assertEqual(getActivePeriod(store2.getState()).periodKey, '2026-12-01');
      assertEqual(store2.getState().periods['2026-11-01'].status, 'closed');
      const decEntry = store2.getState().ledger.find((e) => e.note === 'Dec groceries');
      assertEqual(decEntry?.effectiveDate, '2026-12-05');
      assertEqual(decEntry?.periodKey, '2026-12-01');
      assert(Boolean(store2.getRecoverySnapshot()), 'Rollover during expired Add must save pre-rollover recovery snapshot');
      assertEqual(getActivePeriod(store2.getRecoverySnapshot().state).periodKey, '2026-11-01');
    } finally {
      cleanup();
    }
  }

  // Part 3: Expired Add with sweep_to_savings preserves projected negative-spending warning before final Yes Save confirmation
  let today3 = '2026-11-15';
  const store3 = createStore({ storage: createMemoryStorage(), getToday: () => today3 });
  store3.init();
  store3.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 50000, // ₹500
    openingUpiPaise: 80000,  // ₹800
    rolloverMode: 'sweep_to_savings',
  });
  {
    const { cleanup } = mountUiTestHarness(store3);
    try {
      today3 = '2026-12-05';
      openEntryModal(store3, { mode: 'expense' });
      document.getElementById('entry-amount').value = '200';
      document.getElementById('entry-expense-bucket').value = 'upi';
      document.getElementById('entry-expense-category').value = 'food_mess';
      document.getElementById('entry-note').value = 'Post-sweep negative test';
      document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

      const warnBox = document.querySelector('#modal-root .confirm-box');
      assertEqual(warnBox.hidden, false, 'Post-rollover sweep balance drop must trigger projected negative-spend warning');
      assertEqual(getActivePeriod(store3.getState()).periodKey, '2026-11-01', 'Confirm prompt must NOT roll over period before final confirmation');

      let sweepMutations = 0;
      const unsub = store3.subscribe((_s, meta) => {
        if (meta?.reason === 'mutation') sweepMutations += 1;
      });
      const yesBtn = Array.from(warnBox.querySelectorAll('button')).find((b) => b.textContent.includes('Yes, Save Entry'));
      yesBtn.click();
      unsub();

      assertEqual(sweepMutations, 1, 'Sweep rollover + confirmed negative expense must commit atomically');
      assertEqual(getActivePeriod(store3.getState()).periodKey, '2026-12-01');
      assert(store3.getState().ledger.some((e) => e.transferKind === 'rollover_sweep'), 'Expected rollover_sweep on Dec advance');
      assertEqual(store3.getBalances().upi, -20000);
    } finally {
      cleanup();
    }
  }
});

test('stage2 transfer duplicate UI matrix: prefills and submits all six internal, save, and withdraw_savings bucket combinations cleanly', () => {
  if (typeof document === 'undefined') return;

  let today = '2026-11-20';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 500000,    // ₹5,000
    openingUpiPaise: 500000,     // ₹5,000
    openingSavingsPaise: 500000, // ₹5,000
  });

  const combos = [
    { kind: 'internal', from: 'upi', to: 'cash', paise: 10000, amtText: '100', origDate: '2026-11-02', note: 'Dup int u->c' },
    { kind: 'internal', from: 'cash', to: 'upi', paise: 15000, amtText: '150', origDate: '2026-11-03', note: 'Dup int c->u' },
    { kind: 'save', from: 'upi', to: 'savings', paise: 20000, amtText: '200', origDate: '2026-11-04', note: 'Dup save u->s' },
    { kind: 'save', from: 'cash', to: 'savings', paise: 25000, amtText: '250', origDate: '2026-11-05', note: 'Dup save c->s' },
    { kind: 'withdraw_savings', from: 'savings', to: 'upi', paise: 30000, amtText: '300', origDate: '2026-11-06', note: 'Dup wdr s->u' },
    { kind: 'withdraw_savings', from: 'savings', to: 'cash', paise: 35000, amtText: '350', origDate: '2026-11-07', note: 'Dup wdr s->c' },
  ];

  const seeded = combos.map((c) =>
    store.logTransaction({
      type: 'transfer',
      transferKind: c.kind,
      fromBucket: c.from,
      toBucket: c.to,
      amountPaise: c.paise,
      effectiveDate: c.origDate,
      note: c.note,
    }).entry
  );

  const { cleanup } = mountUiTestHarness(store);
  try {
    for (let i = 0; i < combos.length; i += 1) {
      const c = combos[i];
      const orig = seeded[i];
      const balBefore = store.getBalances();
      const countBefore = store.getState().ledger.length;

      openEntryModal(store, { duplicatingEntry: orig });
      assertEqual(document.getElementById('entry-modal-title')?.textContent, 'Duplicate Transaction');
      assertEqual(document.getElementById('entry-transfer-from')?.value, c.from, `${c.kind} ${c.from}->${c.to} fromBucket prefill`);
      assertEqual(document.getElementById('entry-transfer-to')?.value, c.to, `${c.kind} ${c.from}->${c.to} toBucket prefill`);
      assertEqual(document.getElementById('entry-amount')?.value, c.amtText, `${c.kind} amount prefill`);
      assertEqual(document.getElementById('entry-date')?.value, today, `${c.kind} date defaults to today`);
      assertEqual(document.getElementById('entry-note')?.value, c.note, `${c.kind} note prefill`);

      const tabs = Array.from(document.querySelectorAll('#modal-root [role="tab"]'));
      assertEqual(tabs.find((t) => t.textContent === 'Expense')?.disabled, true);
      assertEqual(tabs.find((t) => t.textContent === 'Income')?.disabled, true);
      assertEqual(tabs.find((t) => t.textContent === 'Transfer')?.getAttribute('aria-selected'), 'true');

      document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

      const ledgerAfter = store.getState().ledger;
      assertEqual(ledgerAfter.length, countBefore + 1);
      const dup = ledgerAfter[ledgerAfter.length - 1];
      assert(dup.id !== orig.id, `Duplicate ${c.from}->${c.to} must get fresh id`);
      assertEqual(dup.type, 'transfer');
      assertEqual(dup.transferKind, c.kind);
      assertEqual(dup.fromBucket, c.from);
      assertEqual(dup.toBucket, c.to);
      assertEqual(dup.amountPaise, c.paise);
      assertEqual(dup.effectiveDate, today);
      assertEqual(dup.periodKey, '2026-11-01');

      const balAfter = store.getBalances();
      assertEqual(balAfter[c.from], balBefore[c.from] - c.paise, `${c.from} deducted accurately`);
      assertEqual(balAfter[c.to], balBefore[c.to] + c.paise, `${c.to} credited accurately`);
    }
    validateStateInvariants(store.getState(), { today });
  } finally {
    cleanup();
  }
});

// --- Stage 3: Storage, Migration & Recovery Reliability ---

test('stage3 migration persistence: backup or primary save failure preserves original stored data, blocks mutations until resolved, and allows recovery', async () => {
  const today = '2026-12-05';
  const v1Payload = {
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
        id: 'open_v1_stage3',
        type: 'adjustment',
        bucket: 'upi',
        direction: 'credit',
        reason: 'opening_balance',
        amountPaise: 250000,
        effectiveDate: '2026-11-27',
        periodKey: '2026-11-01',
        note: 'Opening UPI',
        createdAt: '2026-11-27T10:00:00.000Z',
        updatedAt: '2026-11-27T10:00:00.000Z',
      },
    ],
  };
  const origRawV1 = JSON.stringify(v1Payload);

  function createQuotaControlledStorage(flags) {
    const mem = createMemoryStorage();
    return {
      get length() { return mem.length; },
      clear() { mem.clear(); },
      getItem(k) { return mem.getItem(k); },
      key(i) { return mem.key(i); },
      removeItem(k) { mem.removeItem(k); },
      setItem(k, v) {
        if (flags.failBackup && k.startsWith(STORAGE_KEYS.MIGRATION_BACKUP_PREFIX)) {
          throw new Error('QuotaExceededError: migration backup failed');
        }
        if (flags.failPrimary && k === STORAGE_KEYS.PRIMARY) {
          throw new Error('QuotaExceededError: primary state write failed');
        }
        if (flags.failQuarantine && k === STORAGE_KEYS.QUARANTINE) {
          throw new Error('QuotaExceededError: quarantine write failed');
        }
        mem.setItem(k, v);
      },
    };
  }

  // 1a. Migration backup failure preserves original v1 PRIMARY untouched, does NOT quarantine, allows UI boot & backup export, and blocks mutations
  const flags1 = { failBackup: true, failPrimary: false, failQuarantine: true };
  const sBackupFail = createQuotaControlledStorage(flags1);
  sBackupFail.setItem(STORAGE_KEYS.PRIMARY, origRawV1);
  const store1 = createStore({ storage: sBackupFail, getToday: () => today });
  const init1 = store1.init();

  assertEqual(init1.status, 'loaded_persistence_warning');
  assertEqual(init1.notice?.type, 'migration_persistence_failed');
  assertEqual(store1.getQuarantinedPayload(), null, 'Valid v1 data must never be quarantined when migration backup fails');
  assertEqual(sBackupFail.getItem(STORAGE_KEYS.QUARANTINE), null);
  assertEqual(sBackupFail.getItem(STORAGE_KEYS.PRIMARY), origRawV1, 'Original v1 PRIMARY data must remain untouched');
  assertEqual(store1.getState().schemaVersion, SCHEMA_VERSION);
  assertEqual(store1.getBalances().upi, 250000);

  // Mounting UI with expired period while backup fail is active stays functional cleanly & renders warning notice
  if (typeof document !== 'undefined') {
    const { cleanup } = mountUiTestHarness(store1);
    try {
      assert(document.querySelector('.notice-banner')?.textContent.includes('Original stored data is preserved'));
      assertEqual(sBackupFail.getItem(STORAGE_KEYS.PRIMARY), origRawV1);
    } finally {
      cleanup();
    }
  }

  // Even if storage space later becomes writable BEFORE reload/resolution, normal mutations stay locked so original v1 data is never overwritten!
  flags1.failBackup = false;
  assertThrows(() => store1.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 5000, effectiveDate: today }));
  assertThrows(() => store1.editEntry('open_v1_stage3', { note: 'Tampered' }));
  assertThrows(() => store1.updateSettings({ defaultSpendBucket: 'cash' }));
  assertThrows(() => store1.addFixedRule({ title: 'Rent', defaultAmountPaise: 10000, category: 'rent_hostel', preferredBucket: 'upi', dueDay: 5 }));
  assertThrows(() => store1.addRecurringRule({ title: 'Wifi', kind: 'expense', frequency: 'monthly', startDate: '2026-12-01', amountPaise: 10000, bucket: 'upi', category: 'subscriptions' }));
  assertEqual(store1.syncPeriodsToDate(today).changed, false, 'Background period sync must no-op cleanly without overwriting');
  assertEqual(sBackupFail.getItem(STORAGE_KEYS.PRIMARY), origRawV1, 'Blocked mutations must leave original v1 data intact');

  // Read-only JSON export rescues valid migrated data without mutating PRIMARY
  const rescuedJson = store1.exportBackup();
  assertEqual(JSON.parse(rescuedJson).schemaVersion, SCHEMA_VERSION);
  assertEqual(sBackupFail.getItem(STORAGE_KEYS.PRIMARY), origRawV1);

  // Resolving via reloadFromStorage() once writable completes migration & unlocks normal mutations
  const reloadRes = store1.reloadFromStorage();
  assertEqual(reloadRes.status, 'loaded');
  assertEqual(store1.getStartupNotice(), null);
  assertEqual(JSON.parse(sBackupFail.getItem(STORAGE_KEYS.PRIMARY)).schemaVersion, SCHEMA_VERSION);
  store1.syncPeriodsToDate(today);
  const newTx = store1.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 5000, effectiveDate: today, note: 'Unlocked save' });
  assertEqual(newTx.entry.amountPaise, 5000);

  // 1b. Migration backup succeeds, then migrated savePrimaryState throws -> original v1 PRIMARY STILL preserved, mutations locked until restore/reset/reload
  const flags2 = { failBackup: false, failPrimary: false, failQuarantine: false };
  const sPrimFail = createQuotaControlledStorage(flags2);
  sPrimFail.setItem(STORAGE_KEYS.PRIMARY, origRawV1);
  flags2.failPrimary = true;
  const store2 = createStore({ storage: sPrimFail, getToday: () => today });
  const init2 = store2.init();

  assertEqual(init2.status, 'loaded_persistence_warning');
  assertEqual(init2.notice?.type, 'migration_persistence_failed');
  assertEqual(sPrimFail.getItem(STORAGE_KEYS.PRIMARY), origRawV1, 'Primary save failure after backup must preserve original v1 payload');
  assertEqual(store2.getQuarantinedPayload(), null);

  flags2.failPrimary = false;
  assertThrows(() => store2.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 1000, effectiveDate: today }));
  assertEqual(sPrimFail.getItem(STORAGE_KEYS.PRIMARY), origRawV1);

  // Explicit restoreCompleteBackup resolves persistence lock cleanly
  await store2.restoreCompleteBackup(rescuedJson);
  assertEqual(store2.getStartupNotice(), null);
  assertEqual(JSON.parse(sPrimFail.getItem(STORAGE_KEYS.PRIMARY)).schemaVersion, SCHEMA_VERSION);
  store2.syncPeriodsToDate(today);
  store2.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 2500, effectiveDate: today, note: 'Post-restore works' });

  // 1c. Same-version v5 sealedOnInit primary save failure -> does NOT quarantine valid v5 state
  const v5Seed = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-01' });
  v5Seed.init();
  v5Seed.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 50000 });
  const v5MissingTodayCap = v5Seed.getState();
  v5MissingTodayCap.dailyCapSnapshots = {};
  const v5Raw = JSON.stringify(v5MissingTodayCap);

  const flags3 = { failBackup: false, failPrimary: false, failQuarantine: false };
  const sCapFail = createQuotaControlledStorage(flags3);
  sCapFail.setItem(STORAGE_KEYS.PRIMARY, v5Raw);
  flags3.failPrimary = true;
  const store3 = createStore({ storage: sCapFail, getToday: () => today });
  const init3 = store3.init();
  assertEqual(init3.status, 'loaded_persistence_warning');
  assertEqual(init3.notice?.type, 'persistence_warning');
  assertEqual(store3.getQuarantinedPayload(), null);
  assertEqual(sCapFail.getItem(STORAGE_KEYS.PRIMARY), v5Raw);

  // 1d. Failed sealedOnInit write with EXPIRED active period must NOT crash startup (syncPeriodsToDate / mountApp)
  const v5ExpiredSeed = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-25' });
  v5ExpiredSeed.init();
  v5ExpiredSeed.completeOnboarding({ onboardingDate: '2026-11-01', cycleStartDay: 1, openingUpiPaise: 90000 });
  const v5ExpiredState = v5ExpiredSeed.getState();
  v5ExpiredState.dailyCapSnapshots = {};
  const v5ExpiredRaw = JSON.stringify(v5ExpiredState);

  const flags3b = { failBackup: false, failPrimary: false, failQuarantine: false };
  const sExpiredCapFail = createQuotaControlledStorage(flags3b);
  sExpiredCapFail.setItem(STORAGE_KEYS.PRIMARY, v5ExpiredRaw);
  flags3b.failPrimary = true;
  const store3b = createStore({ storage: sExpiredCapFail, getToday: () => today });
  const init3b = store3b.init();
  assertEqual(init3b.status, 'loaded_persistence_warning');
  assertEqual(init3b.notice?.type, 'persistence_warning');
  const startupSyncRes = store3b.syncPeriodsToDate(today);
  assertEqual(startupSyncRes.changed, false);
  assertEqual(startupSyncRes.activePeriodKey, '2026-11-01');
  assertEqual(store3b.getStartupNotice()?.type, 'persistence_warning');
  assertEqual(sExpiredCapFail.getItem(STORAGE_KEYS.PRIMARY), v5ExpiredRaw);

  if (typeof document !== 'undefined') {
    const { cleanup } = mountUiTestHarness(store3b);
    try {
      const bannerText = document.querySelector('.notice-banner')?.textContent || '';
      assert(bannerText.includes('Original stored data remains intact'), 'Expired sealedOnInit UI boot must show persistence warning banner cleanly');
      assertEqual(sExpiredCapFail.getItem(STORAGE_KEYS.PRIMARY), v5ExpiredRaw);
    } finally {
      cleanup();
    }
  }

  // Once storage becomes writable, explicit syncPeriodsToDate recovers & clears warning
  flags3b.failPrimary = false;
  const recoveredSync = store3b.syncPeriodsToDate(today);
  assertEqual(recoveredSync.changed, true);
  assertEqual(recoveredSync.activePeriodKey, '2026-12-01');
  assertEqual(store3b.getStartupNotice(), null);
});

test('stage3 quarantine resilience: init survives quarantine storage write failure, keeps actual payload downloadable, and hides stale quarantine', async () => {
  const today = '2026-12-05';
  const backing = createMemoryStorage();
  let failQuarantine = true;
  const storage = {
    get length() { return backing.length; },
    clear() { backing.clear(); },
    getItem(k) { return backing.getItem(k); },
    key(i) { return backing.key(i); },
    removeItem(k) { backing.removeItem(k); },
    setItem(k, v) {
      if (failQuarantine && k === STORAGE_KEYS.QUARANTINE) {
        throw new Error('QuotaExceededError: cannot write quarantine');
      }
      backing.setItem(k, v);
    },
  };

  // Pre-seed stale older quarantine entry + corrupt new PRIMARY
  backing.setItem(
    STORAGE_KEYS.QUARANTINE,
    JSON.stringify({ quarantinedAt: '2026-01-01T00:00:00.000Z', reason: 'stale', rawPayload: '{stale-old}' })
  );
  backing.setItem(STORAGE_KEYS.PRIMARY, '{new-corrupt-json');

  const storeCorrupt = createStore({ storage, getToday: () => today });
  const resCorrupt = storeCorrupt.init();
  assertEqual(resCorrupt.status, 'quarantined');
  assertEqual(resCorrupt.notice?.type, 'corrupt_quarantined');
  assertEqual(storeCorrupt.getQuarantinedPayload()?.rawPayload, '{new-corrupt-json', 'Must expose actual corrupt payload rather than stale quarantine');

  if (typeof document !== 'undefined') {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origClick = HTMLAnchorElement.prototype.click;
    let capturedBlob = null;
    URL.createObjectURL = (blob) => {
      capturedBlob = blob;
      return 'blob:stage3-quarantine';
    };
    URL.revokeObjectURL = () => {};
    HTMLAnchorElement.prototype.click = () => {};

    const { cleanup } = mountUiTestHarness(storeCorrupt);
    try {
      const dlBtn = Array.from(document.querySelectorAll('.notice-banner button')).find((b) =>
        b.textContent.includes('Download Quarantined Data')
      );
      assert(Boolean(dlBtn), 'App must boot cleanly and show Download Quarantined Data even when quarantine persistence fails');
      dlBtn.click();
      assert(Boolean(capturedBlob));
      assertEqual(await capturedBlob.text(), '{new-corrupt-json', 'Download must export actual current corrupt payload');
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      HTMLAnchorElement.prototype.click = origClick;
      cleanup();
    }
  }

  // Invalid schema state with failing quarantine write also degrades non-fatally and clears fallback upon restore
  const invalidPayload = JSON.stringify({ schemaVersion: 999, broken: true });
  backing.setItem(STORAGE_KEYS.PRIMARY, invalidPayload);
  const storeInvalid = createStore({ storage, getToday: () => today });
  const resInvalid = storeInvalid.init();
  assertEqual(resInvalid.status, 'quarantined');
  assertEqual(resInvalid.notice?.type, 'invalid_quarantined');
  assertEqual(storeInvalid.getQuarantinedPayload()?.rawPayload, invalidPayload);

  const validSource = createStore({ storage: createMemoryStorage(), getToday: () => today });
  validSource.init();
  validSource.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingCashPaise: 40000 });
  backing.removeItem(STORAGE_KEYS.QUARANTINE);
  await storeInvalid.restoreCompleteBackup(validSource.exportBackup());
  assertEqual(storeInvalid.getQuarantinedPayload(), null, 'Replacing corrupt data clears in-memory quarantine fallback');
  assertEqual(storeInvalid.getStartupNotice(), null);

  // Recovering via completeOnboarding() when quarantine write failed & stale QUARANTINE exists must clear banner & fallback cleanly
  const staleQuarantineJson = JSON.stringify({
    quarantinedAt: '2026-01-01T00:00:00.000Z',
    reason: 'stale',
    rawPayload: '{stale-old}',
  });
  let failPrimaryDuringOnboard = false;
  const onboardStorage = {
    get length() { return backing.length; },
    clear() { backing.clear(); },
    getItem(k) { return backing.getItem(k); },
    key(i) { return backing.key(i); },
    removeItem(k) { backing.removeItem(k); },
    setItem(k, v) {
      if (k === STORAGE_KEYS.QUARANTINE) {
        throw new Error('QuotaExceededError: cannot write quarantine');
      }
      if (failPrimaryDuringOnboard && k === STORAGE_KEYS.PRIMARY) {
        throw new Error('QuotaExceededError: cannot write primary');
      }
      backing.setItem(k, v);
    },
  };
  backing.setItem(STORAGE_KEYS.QUARANTINE, staleQuarantineJson);
  backing.setItem(STORAGE_KEYS.PRIMARY, '{new-corrupt-from-onboarding-recovery}');

  const storeOnboard = createStore({ storage: onboardStorage, getToday: () => today });
  if (typeof document !== 'undefined') {
    const { cleanup } = mountUiTestHarness(storeOnboard);
    try {
      assertEqual(storeOnboard.getStartupNotice()?.type, 'corrupt_quarantined');
      assertEqual(storeOnboard.getQuarantinedPayload()?.rawPayload, '{new-corrupt-from-onboarding-recovery}');

      // Failed onboarding primary write preserves quarantine banner & fallback
      failPrimaryDuringOnboard = true;
      assertThrows(() =>
        storeOnboard.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 30000 })
      );
      assertEqual(storeOnboard.getQuarantinedPayload()?.rawPayload, '{new-corrupt-from-onboarding-recovery}');
      assert(Boolean(document.querySelector('.notice-banner')));

      // Successful onboarding clears startupNotice & banner so stale QUARANTINE is never exposed
      failPrimaryDuringOnboard = false;
      storeOnboard.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 30000 });
      assertEqual(storeOnboard.getState().onboardingCompleted, true);
      assertEqual(storeOnboard.getStartupNotice(), null);
      assertEqual(document.querySelector('.notice-banner'), null, 'Completed onboarding must clear quarantine notice banner');
    } finally {
      cleanup();
    }
  } else {
    storeOnboard.init();
    storeOnboard.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 30000 });
    assertEqual(storeOnboard.getStartupNotice(), null);
  }
});

test('stage3 recovery snapshot safety: corrupted or invalid RECOVERY payloads fail safely to null without throwing', () => {
  const storage = createMemoryStorage();
  const adapter = createStorageAdapter(storage);
  const store = createStore({ storage, getToday: () => '2026-12-05' });
  store.init();
  store.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 50000 });

  for (const badRaw of [
    '{corrupt json',
    'null',
    '123',
    '[]',
    '"str"',
    '{}',
    JSON.stringify({ capturedAt: '2026-12-05T00:00:00.000Z', state: 'not-an-object' }),
    JSON.stringify({ capturedAt: 123, state: {} }),
    JSON.stringify({ capturedAt: '', state: {} }),
    JSON.stringify({ capturedAt: '   ', state: {} }),
    JSON.stringify({ capturedAt: 'not-a-timestamp', state: {} }),
    JSON.stringify({ capturedAt: `${'2026-12-05T00:00:00.000Z'.padEnd(65, '0')}`, state: {} }),
  ]) {
    storage.setItem(STORAGE_KEYS.RECOVERY, badRaw);
    assertEqual(adapter.loadRecoverySnapshot(), null, `loadRecoverySnapshot must return null cleanly for ${badRaw}`);
    assertEqual(store.getRecoverySnapshot(), null, `store.getRecoverySnapshot must return null cleanly for ${badRaw}`);
  }

  // Throwing backend.getItem() during recovery snapshot read must fail safely to null
  const throwingStorage = {
    get length() { return storage.length; },
    clear() { storage.clear(); },
    key(i) { return storage.key(i); },
    removeItem(k) { storage.removeItem(k); },
    setItem(k, v) { storage.setItem(k, v); },
    getItem(k) {
      if (k === STORAGE_KEYS.RECOVERY) {
        throw new Error('SecurityError: blocked recovery read');
      }
      return storage.getItem(k);
    },
  };
  const throwingAdapter = createStorageAdapter(throwingStorage);
  const throwingStore = createStore({ storage: throwingStorage, getToday: () => '2026-12-05' });
  assertEqual(throwingAdapter.loadRecoverySnapshot(), null);
  assertEqual(throwingStore.getRecoverySnapshot(), null);

  // Structurally valid JSON envelope containing invalid schemaVersion or broken invariant state must also fail safely in store.getRecoverySnapshot()
  storage.setItem(
    STORAGE_KEYS.RECOVERY,
    JSON.stringify({ capturedAt: '2026-12-05T00:00:00.000Z', state: { schemaVersion: 99, onboardingCompleted: false } })
  );
  assert(Boolean(adapter.loadRecoverySnapshot()), 'Envelope passes adapter check');
  assertEqual(store.getRecoverySnapshot(), null, 'store.getRecoverySnapshot must reject invalid recovery AppState safely');

  const brokenState = store.getState();
  brokenState.ledger.push({
    id: 'bad_wdr',
    type: 'transfer',
    transferKind: 'withdraw_savings',
    fromBucket: 'savings',
    toBucket: 'upi',
    amountPaise: 50000,
    effectiveDate: '2026-12-05',
    periodKey: '2026-12-01',
    note: 'Negative savings violation',
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
  });
  storage.setItem(
    STORAGE_KEYS.RECOVERY,
    JSON.stringify({ capturedAt: '2026-12-05T00:00:00.000Z', state: brokenState })
  );
  assertEqual(store.getRecoverySnapshot(), null, 'store.getRecoverySnapshot must reject invariant-breaking recovery state safely');

  // Valid recovery snapshot still loads cleanly (both current v5 and older schema v1) without modifying stored RECOVERY data
  const validSnapshotState = store.getState();
  storage.setItem(
    STORAGE_KEYS.RECOVERY,
    JSON.stringify({ capturedAt: '2026-12-05T10:00:00.000Z', state: validSnapshotState })
  );
  const recovered = store.getRecoverySnapshot();
  assertEqual(recovered?.capturedAt, '2026-12-05T10:00:00.000Z');
  assertEqual(recovered?.state?.schemaVersion, SCHEMA_VERSION);
  assertEqual(recovered?.state?.ledger?.length, validSnapshotState.ledger.length);

  const olderV1RecoveryState = {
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
        id: 'open_v1_recovery',
        type: 'adjustment',
        bucket: 'cash',
        direction: 'credit',
        reason: 'opening_balance',
        amountPaise: 75000,
        effectiveDate: '2026-11-27',
        periodKey: '2026-11-01',
        note: 'Opening Cash',
        createdAt: '2026-11-27T10:00:00.000Z',
        updatedAt: '2026-11-27T10:00:00.000Z',
      },
    ],
  };
  const olderV1RecoveryRaw = JSON.stringify({
    capturedAt: '2026-11-27T10:00:00.000Z',
    state: olderV1RecoveryState,
  });
  let recoveryWriteCount = 0;
  const spyRecoveryStorage = {
    get length() { return storage.length; },
    clear() { storage.clear(); },
    getItem(k) { return storage.getItem(k); },
    key(i) { return storage.key(i); },
    removeItem(k) {
      if (k === STORAGE_KEYS.RECOVERY) recoveryWriteCount += 1;
      storage.removeItem(k);
    },
    setItem(k, v) {
      if (k === STORAGE_KEYS.RECOVERY) recoveryWriteCount += 1;
      storage.setItem(k, v);
    },
  };
  storage.setItem(STORAGE_KEYS.RECOVERY, olderV1RecoveryRaw);
  recoveryWriteCount = 0;
  const spyAdapter = createStorageAdapter(spyRecoveryStorage);
  const spyStore = createStore({ storage: spyRecoveryStorage, getToday: () => '2026-12-05' });
  const rawEnvelope = spyAdapter.loadRecoverySnapshot();
  assertEqual(rawEnvelope?.state?.schemaVersion, 1);
  const migratedRecovery = spyStore.getRecoverySnapshot();
  assertEqual(migratedRecovery?.capturedAt, '2026-11-27T10:00:00.000Z');
  assertEqual(migratedRecovery?.state?.schemaVersion, SCHEMA_VERSION);
  assertEqual(migratedRecovery?.state?.onboardingCompleted, true);
  assertEqual(migratedRecovery?.state?.ledger?.length, 1);
  assertEqual(recoveryWriteCount, 0, 'Reading older recovery snapshot must not write or modify stored recovery data');
  assertEqual(storage.getItem(STORAGE_KEYS.RECOVERY), olderV1RecoveryRaw);
});

test('stage3 external storage migration: syncs external legacy state with backup preservation, blocks persistence failures, and locks unmigrated overwrites', async () => {
  const today = '2026-12-05';
  const v1WithDueRecurringCompatible = {
    schemaVersion: 4,
    appVersion: '0.2.0',
    lastModifiedAt: '2026-12-01T10:00:00.000Z',
    lastBackupAt: null,
    onboardingCompleted: true,
    onboardingDate: '2026-12-01',
    lastCompletedRolloverPeriodKey: null,
    dismissedRolloverSummaryKey: null,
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
    quickSpendShortcuts: [],
    dailyCapSnapshots: { '2026-12-01': 10000, '2026-12-02': 10000, '2026-12-03': 10000, '2026-12-04': 10000 },
    savingsGoals: [],
    fixedExpenseRules: [],
    fixedExpenseInstances: { '2026-12-01': [] },
    recurringRules: [
      {
        id: 'rec_ext_v4',
        title: 'Internet',
        kind: 'expense',
        frequency: 'monthly',
        startDate: '2026-12-05',
        nextDueDate: '2026-12-05',
        anchorDay: 5,
        amountPaise: 50000,
        bucket: 'upi',
        category: 'subscriptions',
        source: null,
        status: 'active',
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:00:00.000Z',
      },
    ],
    splitRecords: [],
    periods: {
      '2026-12-01': {
        periodKey: '2026-12-01',
        startDate: '2026-12-01',
        endDate: '2026-12-31',
        cycleStartDaySnapshot: 1,
        status: 'active',
        rolloverApplied: false,
        rolloverSweptPaise: 0,
        closedAt: null,
        summary: null,
      },
    },
    ledger: [
      {
        id: 'open_ext_v4',
        type: 'adjustment',
        bucket: 'upi',
        direction: 'credit',
        reason: 'opening_balance',
        amountPaise: 300000,
        effectiveDate: '2026-12-01',
        periodKey: '2026-12-01',
        note: 'Opening UPI',
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:00:00.000Z',
      },
    ],
  };
  const externalV4Raw = JSON.stringify(v1WithDueRecurringCompatible);
  const mockLocks = {
    request: async (name, cb) => cb({ name, mode: 'exclusive' }),
  };

  function makeStorage(flags) {
    const backing = createMemoryStorage();
    return {
      backing,
      storage: {
        get length() { return backing.length; },
        clear() { backing.clear(); },
        getItem(k) { return backing.getItem(k); },
        key(i) { return backing.key(i); },
        removeItem(k) { backing.removeItem(k); },
        setItem(k, v) {
          if (flags.failBackup && k.startsWith(STORAGE_KEYS.MIGRATION_BACKUP_PREFIX)) {
            throw new Error('QuotaExceededError: backup write failed');
          }
          if (flags.failPrimary && k === STORAGE_KEYS.PRIMARY) {
            throw new Error('QuotaExceededError: primary write failed');
          }
          backing.setItem(k, v);
        },
      },
    };
  }

  // Case A: External legacy v4 written to storage while Tab A runs v5 -> next mutation migrates, saves backup, and commits safely
  const flagsA = { failBackup: false, failPrimary: false };
  const { backing: backA, storage: storA } = makeStorage(flagsA);
  const storeA = createStore({ storage: storA, getToday: () => today, locks: mockLocks });
  storeA.init();
  storeA.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingCashPaise: 10000 });

  backA.setItem(STORAGE_KEYS.PRIMARY, externalV4Raw);
  const txRes = storeA.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 20000,
    effectiveDate: today,
    note: 'After external v4 sync',
  });
  assertEqual(txRes.entry.amountPaise, 20000);
  const backupKeysA = Array.from({ length: backA.length }, (_, i) => backA.key(i)).filter((k) =>
    k?.startsWith(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}4_`)
  );
  assertEqual(backupKeysA.length, 1, 'External v4 sync must save pre-migration backup');
  assertEqual(backA.getItem(backupKeysA[0]), externalV4Raw);
  assertEqual(JSON.parse(backA.getItem(STORAGE_KEYS.PRIMARY)).schemaVersion, SCHEMA_VERSION);

  // Case B: External legacy v4 arrives when migration backup fails -> mutation & recurring confirm block and preserve original external v4 payload
  const flagsB = { failBackup: false, failPrimary: false };
  const { backing: backB, storage: storB } = makeStorage(flagsB);
  const storeB = createStore({ storage: storB, getToday: () => today, locks: mockLocks });
  storeB.init();
  storeB.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingCashPaise: 10000 });

  flagsB.failBackup = true;
  backB.setItem(STORAGE_KEYS.PRIMARY, externalV4Raw);

  assertThrows(() =>
    storeB.logTransaction({
      type: 'expense',
      bucket: 'upi',
      category: 'food_mess',
      amountPaise: 15000,
      effectiveDate: today,
    })
  );
  assertEqual(backB.getItem(STORAGE_KEYS.PRIMARY), externalV4Raw, 'Blocked external migration must preserve external v4 PRIMARY untouched');
  assertEqual(storeB.getStartupNotice()?.type, 'migration_persistence_failed');

  // Even after backup becomes writable, further mutations (including recurring confirm under lock) stay locked until resolved
  flagsB.failBackup = false;
  await assertRejects(() => storeB.confirmRecurringOccurrence('rec_ext_v4', '2026-12-05'));
  assertThrows(() => storeB.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 5000, effectiveDate: today }));
  assertEqual(backB.getItem(STORAGE_KEYS.PRIMARY), externalV4Raw);

  // Resolving via reloadFromStorage() once writable saves backup, completes migration, and unlocks recurring confirm
  const reloadResB = storeB.reloadFromStorage();
  assertEqual(reloadResB.status, 'loaded');
  assertEqual(storeB.getStartupNotice(), null);
  const backupKeysB = Array.from({ length: backB.length }, (_, i) => backB.key(i)).filter((k) =>
    k?.startsWith(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}4_`)
  );
  assertEqual(backupKeysB.length, 1);
  assertEqual(backB.getItem(backupKeysB[0]), externalV4Raw);
  const confirmed = await storeB.confirmRecurringOccurrence('rec_ext_v4', '2026-12-05');
  assertEqual(confirmed.entry.amountPaise, 50000);

  // Case C: First entry via Web-Locked confirmRecurringOccurrence() when external v4 arrives & migrated primary save fails
  const flagsC = { failBackup: false, failPrimary: false };
  const { backing: backC, storage: storC } = makeStorage(flagsC);
  const storeC = createStore({ storage: storC, getToday: () => today, locks: mockLocks });
  storeC.init();
  storeC.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingCashPaise: 10000 });

  flagsC.failPrimary = true;
  backC.setItem(STORAGE_KEYS.PRIMARY, externalV4Raw);
  await assertRejects(() => storeC.confirmRecurringOccurrence('rec_ext_v4', '2026-12-05'));
  assertEqual(backC.getItem(STORAGE_KEYS.PRIMARY), externalV4Raw, 'Direct recurring confirm must preserve external v4 PRIMARY when primary migration save fails');
  assertEqual(storeC.getStartupNotice()?.type, 'migration_persistence_failed');
  flagsC.failPrimary = false;
  assertThrows(() => storeC.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 5000, effectiveDate: today }));
  assertEqual(backC.getItem(STORAGE_KEYS.PRIMARY), externalV4Raw);
});

test('final ui: analytics view renders KPIs, SVG charts, streaks, savings progress, period switch, and empty fallback', () => {
  if (typeof document === 'undefined') return;

  // 1. Empty / un-onboarded state
  const emptyStore = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-10' });
  emptyStore.init();
  const emptyView = renderAnalyticsView(emptyStore, { animateEntrance: true });
  assert(emptyView.textContent.includes('No analytics data yet'), 'Empty analytics should show empty state');

  // 2. Active state with income, categorized expenses, savings goal, and streaks
  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-10' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 100000,
    openingUpiPaise: 400000,
    openingSavingsPaise: 50000,
    allowanceExpectedMonthlyPaise: 600000,
    dailyBudgetTargetPaise: 25000,
    monthlySavingsTargetPaise: 100000,
  });
  store.logTransaction({
    type: 'allowance',
    bucket: 'upi',
    amountPaise: 300000,
    effectiveDate: '2026-12-02',
    note: 'December allowance',
  });
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 18000,
    effectiveDate: '2026-12-03',
    note: 'Lunch thali',
  });
  store.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'travel',
    amountPaise: 12000,
    effectiveDate: '2026-12-05',
    note: 'Metro card',
  });
  store.addSavingsGoal({ name: 'Laptop Upgrade', targetPaise: 200000 });

  let switchedPeriod = null;
  let navigatedTo = null;
  const view = renderAnalyticsView(store, {
    onSelectSummaryPeriod: (k) => {
      switchedPeriod = k;
    },
    onNavigate: (r) => {
      navigatedTo = r;
    },
    animateEntrance: true,
  });

  assert(view.classList.contains('bm-page-enter'), 'Analytics root uses entrance animation class when requested');
  assert(view.querySelectorAll('.analytics-kpis .metric-box').length === 4, 'Analytics renders 4 KPI metric cards');
  assert(view.querySelectorAll('svg').length >= 2, 'Analytics renders SVG charts');
  assert(view.querySelectorAll('.chart-donut-svg circle[stroke-dasharray]').length >= 2, 'Category donut renders active category segments');
  assert(view.querySelectorAll('.chart-donut-row').length >= 2, 'Category donut legend renders category rows');

  const selectEl = view.querySelector('#analytics-period-select');
  assert(selectEl !== null, 'Period selector must exist in analytics header');
  selectEl.dispatchEvent(new Event('change', { bubbles: true }));
  assertEqual(switchedPeriod, selectEl.value, 'Changing analytics period selector triggers callback');

  const ledgerBtn = Array.from(view.querySelectorAll('button')).find((b) => b.textContent === 'Ledger');
  assert(ledgerBtn !== null, 'Analytics header must provide Ledger quick link');
  ledgerBtn.click();
  assertEqual(navigatedTo, 'history');
});

test('final ui: bills view renders Budget & Reserve Overview card, overspend warning, and Settings action', () => {
  if (typeof document === 'undefined') return;

  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-10' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 50000,
    openingSavingsPaise: 0,
    allowanceExpectedMonthlyPaise: 100000,
  });

  let navTarget = null;
  const normalView = renderBillsView(store, {
    onNavigate: (r) => {
      navTarget = r;
    },
    animateEntrance: true,
  });
  const overview = normalView.querySelector('.budget-overview-card');
  assert(overview !== null, 'Bills view must render top Budget & Reserve Overview card');
  assert(overview.textContent.includes('Budget & Reserve Overview'));
  assert(!overview.textContent.includes('null'), 'Budget & Reserve Overview must not render literal null text');
  assertEqual(overview.querySelector('.confirm-box--danger'), null, 'Normal spend should not show overspend alert');

  const editRulesBtn = Array.from(overview.querySelectorAll('button')).find((b) =>
    b.textContent.includes('Edit Budget Rules')
  );
  assert(editRulesBtn !== null, 'Overview card must expose Edit Budget Rules action');
  editRulesBtn.click();
  assertEqual(navTarget, 'settings');

  // Spend past baseline to verify danger bar & warning callout
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'shopping',
    amountPaise: 120000,
    effectiveDate: '2026-12-06',
    note: 'Headphones',
  });
  const overView = renderBillsView(store, { animateEntrance: false });
  assert(overView.querySelector('.budget-overview-card .confirm-box--danger') !== null, 'Overspent cycle shows warning');
  assert(overView.querySelector('.budget-overview-card .budget-bar__fill--danger') !== null, 'Overspent cycle uses danger fill bar');
});

test('final ui shell: 5-route navigation with full sidebar/header/bottom-nav controls and clean destroy()', () => {
  if (typeof document === 'undefined') return;

  const savedBody = Array.from(document.body.childNodes);
  const host = document.createElement('div');
  host.innerHTML = `
    <div id="app" class="app-shell app-shell--sidebar">
      <aside id="app-sidebar" class="app-sidebar">
        <div class="sidebar-top">
          <div class="sidebar-brand"><div class="sidebar-brand__text"><span class="sidebar-brand__name">Budget Manager</span></div></div>
          <button id="sidebar-toggle-btn" type="button"></button>
        </div>
        <button id="sidebar-new-tx-btn" type="button"></button>
        <nav id="side-nav"></nav>
        <div id="sidebar-footer"></div>
      </aside>
      <div id="sidebar-backdrop"></div>
      <div class="app-workspace">
        <header class="app-header">
          <div class="app-header__inner">
            <div class="app-header__brand"><span class="app-header__title">Budget Manager</span></div>
            <div class="app-header__context">
              <span id="header-page-title"></span>
              <span id="header-period-chip" hidden></span>
            </div>
            <div id="header-actions" class="app-header__actions">
              <nav id="top-nav"></nav>
              <button id="header-quick-add-btn" type="button"></button>
              <div id="theme-toggle-mount"></div>
            </div>
          </div>
        </header>
        <main id="app-main"></main>
      </div>
      <nav id="bottom-nav" hidden></nav>
      <div id="modal-root"></div>
      <div id="modal-closing-layer"></div>
      <div id="toast-region"></div>
    </div>
  `;
  document.body.textContent = '';
  document.body.appendChild(host);

  const savedSidebarCollapse = (() => {
    try {
      return window.localStorage.getItem('budget_manager_sidebar_collapsed_v1');
    } catch {
      return null;
    }
  })();

  let app = null;
  try {
    try {
      window.localStorage.removeItem('budget_manager_sidebar_collapsed_v1');
    } catch {
      // Ignore storage error
    }
    const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-10' });
    app = mountApp({ store });

    const shell = document.getElementById('app');
    assert(shell.classList.contains('app-shell--no-onboarding'), 'Onboarding hides active sidebar shell');
    assertEqual(document.getElementById('bottom-nav').hidden, true);
    assertEqual(document.getElementById('header-page-title').textContent, 'Welcome Setup');

    document.getElementById('ob-allowance').value = '5,000';
    document.getElementById('ob-upi').value = '2,000';
    document.querySelector('#app-main form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    assertEqual(shell.classList.contains('app-shell--no-onboarding'), false);
    assertEqual(document.getElementById('side-nav').children.length, 5, 'Sidebar shows all 5 routes');
    assertEqual(document.getElementById('top-nav').children.length, 5, 'Top nav shows all 5 routes');
    assertEqual(document.getElementById('bottom-nav').children.length, 5, 'Bottom nav shows all 5 routes');
    assertEqual(document.getElementById('header-period-chip').hidden, false, 'Active period chip is visible after onboarding');
    assert(document.getElementById('sidebar-footer').textContent.includes('Active Cycle'));

    const clickSide = (label) => {
      const btn = Array.from(document.querySelectorAll('#side-nav button')).find((b) => b.textContent.includes(label));
      assert(btn !== null, `Sidebar button "${label}" must exist`);
      btn.click();
    };
    clickSide('Analytics');
    assertEqual(document.getElementById('header-page-title').textContent, 'Analytics & Insights');
    assert(document.getElementById('app-main').textContent.includes('Analytics'));

    clickSide('Bills & Splits');
    assertEqual(document.getElementById('header-page-title').textContent, 'Bills & Splits');
    assert(document.getElementById('app-main').textContent.includes('Budget & Reserve Overview'));

    clickSide('History');
    assertEqual(document.getElementById('header-page-title').textContent, 'Transactions');

    clickSide('Settings');
    assertEqual(document.getElementById('header-page-title').textContent, 'Settings');

    // Toggle sidebar collapse button -> toggles .app-shell--sidebar-collapsed on desktop media
    const toggleBtn = document.getElementById('sidebar-toggle-btn');
    const wasCollapsed = shell.classList.contains('app-shell--sidebar-collapsed');
    toggleBtn.click();
    assertEqual(shell.classList.contains('app-shell--sidebar-collapsed'), !wasCollapsed);

    // Quick add opens modal and Cancel synchronously empties #modal-root
    document.getElementById('header-quick-add-btn').click();
    assert(document.getElementById('modal-root').children.length > 0, 'Header quick-add opens transaction modal');
    const cancelModalBtn = Array.from(document.querySelectorAll('#modal-root button')).find((b) => b.textContent === 'Cancel');
    cancelModalBtn.click();
    assertEqual(document.getElementById('modal-root').children.length, 0, 'Cancel clears #modal-root synchronously');

    // Destroy idempotently
    app.destroy();
    app.destroy();
  } finally {
    app?.destroy();
    try {
      if (savedSidebarCollapse === null) {
        window.localStorage.removeItem('budget_manager_sidebar_collapsed_v1');
      } else {
        window.localStorage.setItem('budget_manager_sidebar_collapsed_v1', savedSidebarCollapse);
      }
    } catch {
      // Ignore cleanup error
    }
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }
});

test('final ui responsive iframe: Light & Dark full sidebar shell zero-overflow and SVG geometry across 320px..1920px', async () => {
  if (typeof document === 'undefined' || !document.body) return;

  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-10' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 85000,
    openingUpiPaise: 320000,
    openingSavingsPaise: 150000,
    allowanceExpectedMonthlyPaise: 800000,
    dailyBudgetTargetPaise: 30000,
    monthlySavingsTargetPaise: 100000,
  });
  store.logTransaction({
    type: 'allowance',
    bucket: 'upi',
    amountPaise: 500000,
    effectiveDate: '2026-12-02',
    note: 'December allowance',
  });
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 24500,
    effectiveDate: '2026-12-05',
    note: 'Hostel mess and coffee',
  });
  store.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'travel',
    amountPaise: 9000,
    effectiveDate: '2026-12-08',
    note: 'Bus & auto',
  });
  store.addFixedRule({
    title: 'Hostel Wi-Fi',
    defaultAmountPaise: 49900,
    category: 'utilities_recharge',
    preferredBucket: 'upi',
    dueDay: 5,
  });
  store.addSavingsGoal({ name: 'Emergency Reserve', targetPaise: 300000 });

  const iframe = document.createElement('iframe');
  iframe.style.cssText = 'position:fixed;left:-10000px;top:0;width:1366px;height:900px;border:0;visibility:hidden;';
  document.body.appendChild(iframe);

  try {
    const iframeDoc = iframe.contentDocument;
    const iframeWin = iframe.contentWindow;
    iframeDoc.open();
    iframeDoc.write(`<!DOCTYPE html><html lang="en" data-theme="light"><head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
      <link rel="stylesheet" href="../css/tokens.css">
      <link rel="stylesheet" href="../css/base.css">
      <link rel="stylesheet" href="../css/layout.css">
      <link rel="stylesheet" href="../css/components.css">
    </head><body>
      <div id="app" class="app-shell app-shell--sidebar">
        <aside id="app-sidebar" class="app-sidebar">
          <div class="sidebar-top">
            <div class="sidebar-brand">
              <span class="brand-mark" aria-hidden="true">₹</span>
              <div class="sidebar-brand__text">
                <span class="sidebar-brand__name">Budget Manager</span>
                <span class="sidebar-brand__sub">Personal Ledger</span>
              </div>
            </div>
            <button id="sidebar-toggle-btn" type="button" class="sidebar-collapse-btn" aria-expanded="true">+</button>
          </div>
          <button id="sidebar-new-tx-btn" type="button" class="btn btn--primary btn--sm sidebar-cta"><span class="sidebar-cta__label">New Entry</span></button>
          <nav id="side-nav" class="side-nav">
            <button type="button" class="side-nav__item side-nav__item--active"><span class="side-nav__label">Dashboard</span></button>
            <button type="button" class="side-nav__item"><span class="side-nav__label">Analytics</span></button>
            <button type="button" class="side-nav__item"><span class="side-nav__label">Bills &amp; Splits</span></button>
            <button type="button" class="side-nav__item"><span class="side-nav__label">History</span></button>
            <button type="button" class="side-nav__item"><span class="side-nav__label">Settings</span></button>
          </nav>
          <div id="sidebar-footer" class="sidebar-footer"><span class="sidebar-footer__label">Active Cycle</span><span class="sidebar-footer__period">01 Dec – 31 Dec</span></div>
        </aside>
        <div id="sidebar-backdrop" class="sidebar-backdrop"></div>
        <div class="app-workspace">
          <header class="app-header">
            <div class="app-header__inner">
              <div class="app-header__brand"><span class="brand-dot"></span><span class="app-header__title">Budget Manager</span></div>
              <div class="app-header__context">
                <span id="header-page-title" class="app-header__page-title">Dashboard</span>
                <span id="header-period-chip" class="period-chip">01 Dec – 31 Dec</span>
              </div>
              <div id="header-actions" class="app-header__actions">
                <nav id="top-nav" class="top-nav"></nav>
                <button id="header-quick-add-btn" type="button" class="btn btn--primary btn--sm header-quick-add-btn">New Entry</button>
                <div id="theme-toggle-mount"><button id="theme-toggle-btn" type="button" class="theme-toggle-btn">Dark</button></div>
              </div>
            </div>
          </header>
          <main id="app-main" class="app-main"></main>
        </div>
        <nav id="bottom-nav" class="bottom-nav">
          <button type="button" class="bottom-nav__item bottom-nav__item--active"><span>Home</span></button>
          <button type="button" class="bottom-nav__item"><span>Analytics</span></button>
          <button type="button" class="bottom-nav__item"><span>Bills</span></button>
          <button type="button" class="bottom-nav__item"><span>History</span></button>
          <button type="button" class="bottom-nav__item"><span>Settings</span></button>
        </nav>
      </div>
    </body></html>`);
    iframeDoc.close();

    const styleLinks = Array.from(iframeDoc.querySelectorAll('link[rel="stylesheet"]'));
    await Promise.all(
      styleLinks.map((link) =>
        link.sheet
          ? Promise.resolve()
          : new Promise((resolve) => {
              link.addEventListener('load', resolve, { once: true });
              link.addEventListener('error', resolve, { once: true });
            })
      )
    );
    for (const link of styleLinks) {
      assert(Boolean(link.sheet), `Expected shell stylesheet to load: ${link.getAttribute('href')}`);
    }

    const waitFrame = () =>
      new Promise((resolve) => iframeWin.requestAnimationFrame(() => iframeWin.requestAnimationFrame(resolve)));

    const viewsToInspect = [
      ['dashboard', () => renderDashboardView(store, { onOpenEntryModal: () => {}, onNavigate: () => {} })],
      ['analytics', () => renderAnalyticsView(store, { onNavigate: () => {} })],
      ['bills', () => renderBillsView(store, { onNavigate: () => {} })],
      ['history', () => renderHistoryView(store, { onOpenEntryModal: () => {} })],
      ['settings', () => renderSettingsView(store)],
      ['onboarding', () => renderOnboardingView(createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-10' }))],
    ];

    const appMain = iframeDoc.getElementById('app-main');
    const shell = iframeDoc.getElementById('app');
    const sidebar = iframeDoc.getElementById('app-sidebar');

    for (const [viewName, buildView] of viewsToInspect) {
      appMain.textContent = '';
      appMain.appendChild(iframeDoc.adoptNode(buildView()));
      shell.classList.toggle('app-shell--no-onboarding', viewName === 'onboarding');

      for (const themeName of ['light', 'dark']) {
        iframeDoc.documentElement.dataset.theme = themeName;
        for (const vpWidth of [320, 360, 375, 390, 430, 768, 1024, 1280, 1366, 1440, 1920]) {
          iframe.style.width = `${vpWidth}px`;
          await waitFrame();
          const layoutWidth = iframeDoc.documentElement.clientWidth;
          assert(
            iframeDoc.documentElement.scrollWidth <= layoutWidth,
            `Full shell view "${viewName}" (${themeName}) overflowed at ${vpWidth}px: ${iframeDoc.documentElement.scrollWidth} > ${layoutWidth}`
          );

          if (viewName !== 'onboarding' && vpWidth <= 430) {
            const bottomItems = Array.from(iframeDoc.querySelectorAll('#bottom-nav .bottom-nav__item'));
            assertEqual(bottomItems.length, 5);
            for (const btn of bottomItems) {
              const r = btn.getBoundingClientRect();
              assert(r.height >= 44, `${viewName} mobile ${vpWidth}px bottom-nav height ${r.height} < 44`);
              assert(r.right <= layoutWidth + 0.5, `${viewName} mobile ${vpWidth}px bottom-nav overflows right`);
            }
          }
        }
      }
    }

    // Verify adaptive tablet rail (768px) -> overlay drawer open, and desktop sidebar (1366px) -> collapse toggle
    shell.classList.remove('app-shell--no-onboarding');
    appMain.textContent = '';
    appMain.appendChild(iframeDoc.adoptNode(renderAnalyticsView(store)));
    iframeDoc.documentElement.dataset.theme = 'light';

    const waitSettled = (ms = 320) => new Promise((resolve) => setTimeout(resolve, ms));

    iframe.style.width = '768px';
    await waitFrame();
    assertEqual(iframeWin.getComputedStyle(sidebar).width, '76px', '768px tablet sidebar must default to 76px compact rail');
    shell.classList.add('app-shell--drawer-open');
    await waitSettled(250);
    assert(parseFloat(iframeWin.getComputedStyle(sidebar).width) >= 240, '768px opened tablet drawer must expand sidebar');
    shell.classList.remove('app-shell--drawer-open');

    iframe.style.width = '1366px';
    await waitSettled();
    assertEqual(iframeWin.getComputedStyle(sidebar).width, '250px', '1366px desktop sidebar must default to 250px');
    shell.classList.add('app-shell--sidebar-collapsed');
    await waitSettled();
    assertEqual(iframeWin.getComputedStyle(sidebar).width, '76px', '1366px collapsed sidebar must shrink to 76px');
    shell.classList.remove('app-shell--sidebar-collapsed');
    await waitSettled();

    // Verify analytics SVG chart geometry renders with positive visible box inside desktop layout
    const chartSvgs = Array.from(appMain.querySelectorAll('.chart-svg, .chart-donut-svg'));
    assert(chartSvgs.length >= 2, 'Analytics view must render chart SVGs in iframe');
    for (const svgEl of chartSvgs) {
      const svgRect = svgEl.getBoundingClientRect();
      assert(svgRect.width > 40 && svgRect.height > 40, `Analytics SVG chart must render non-zero dimensions (got ${svgRect.width}x${svgRect.height})`);
    }
  } finally {
    iframe.remove();
  }
});

test('final ui quality: analytics multi-period switching, streak insights, and goal progress across supported views', () => {
  if (typeof document === 'undefined') return;

  let today = '2026-11-10';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-10',
    cycleStartDay: 1,
    openingCashPaise: 100000,
    openingUpiPaise: 400000,
    openingSavingsPaise: 100000,
    expectedMonthlyAllowancePaise: 500000,
    dailyBudgetTargetPaise: 30000,
    savingsTargetPaise: 100000,
  });

  // Period 1 (November 2026): ₹5,000 allowance, ₹600 expenses, ₹500 saved, and ₹500 allocated to goal
  store.logTransaction({
    type: 'allowance',
    bucket: 'upi',
    amountPaise: 500000,
    effectiveDate: '2026-11-10',
    note: 'Nov monthly allowance',
  });
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 45000,
    effectiveDate: '2026-11-10',
    note: 'Nov canteen',
  });
  today = '2026-11-12';
  store.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'travel',
    amountPaise: 15000,
    effectiveDate: '2026-11-12',
    note: 'Nov metro pass',
  });
  today = '2026-11-14';
  store.logTransaction({
    type: 'transfer',
    transferKind: 'save',
    fromBucket: 'upi',
    toBucket: 'savings',
    amountPaise: 50000,
    effectiveDate: '2026-11-14',
    note: 'Transfer to savings',
  });
  const laptopGoal = store.addSavingsGoal({
    name: 'Laptop Upgrade',
    targetPaise: 200000,
    targetDate: '2027-03-01',
  });
  store.contributeToGoal({ goalId: laptopGoal.id, amountPaise: 50000, source: 'savings' });

  // Advance into Period 2 (December 2026) and log different activity
  today = '2026-12-05';
  store.syncPeriodsToDate(today);
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'shopping',
    amountPaise: 80000,
    effectiveDate: '2026-12-05',
    note: 'Dec desk lamp',
  });

  const sortedPeriods = getSortedPeriods(store.getState());
  assertEqual(sortedPeriods.length, 2, 'Store must contain two distinct billing periods');
  const novPeriodKey = sortedPeriods[0].periodKey;
  const decPeriodKey = sortedPeriods[1].periodKey;

  let activeSelectedPeriod = decPeriodKey;
  const renderWithPeriod = (periodKey) =>
    renderAnalyticsView(store, {
      summaryPeriodKey: periodKey,
      onSelectSummaryPeriod: (nextKey) => {
        activeSelectedPeriod = nextKey;
      },
      animateEntrance: false,
    });

  // 1. Inspect active December period in Analytics
  const decView = renderWithPeriod(activeSelectedPeriod);
  const periodSelect = decView.querySelector('#analytics-period-select');
  assert(periodSelect !== null && periodSelect.options.length === 2, 'Period selector must expose both Nov and Dec periods');
  assertEqual(periodSelect.value, decPeriodKey);
  assert(decView.querySelector('h1.page-title').textContent.includes('December 2026'));

  const readKpiValue = (viewEl, label) => {
    const box = Array.from(viewEl.querySelectorAll('.analytics-kpis .metric-box')).find(
      (b) => b.querySelector('.metric-box__label')?.textContent === label
    );
    return {
      val: box?.querySelector('.metric-box__val')?.textContent || '',
      sub: box?.querySelector('.metric-box__sub')?.textContent || '',
    };
  };

  assertEqual(readKpiValue(decView, 'Total Income').val, '₹0');
  assertEqual(readKpiValue(decView, 'Total Expenses').val, '₹800');
  assertEqual(readKpiValue(decView, 'Savings Balance').val, '₹1,500.00');
  assert(readKpiValue(decView, 'Savings Balance').sub.includes('1 goal · ₹1,000 unallocated'));

  // Verify streak values in Period Insights match domain computeStreaks()
  const expectedStreaks = computeStreaks(store.getState(), today);
  const withinWord = expectedStreaks.withinBudgetStreak === 1 ? 'day' : 'days';
  const noSpendWord = expectedStreaks.noSpendStreak === 1 ? 'day' : 'days';
  const expectedStreakText = `Budget streaks: ${expectedStreaks.withinBudgetStreak} ${withinWord} within daily budget · ${expectedStreaks.noSpendStreak} no-spend ${noSpendWord}.`;
  assert(
    decView.querySelector('.insight-list').textContent.includes(expectedStreakText),
    `Analytics insights must display computed streaks (${expectedStreakText})`
  );

  const findAnalyticsCard = (viewEl, title) =>
    Array.from(viewEl.querySelectorAll('.analytics-grid > .glass-card')).find(
      (c) => c.querySelector('.card-title')?.textContent === title
    );

  // Verify multi-period comparison bars (2 periods) and Dec daily spending bar (1 active spend day)
  assertEqual(
    findAnalyticsCard(decView, 'Income, Expenses & Savings Across Periods')?.querySelectorAll('.chart-bar-group').length,
    2,
    'Comparison chart must show 2 period groups'
  );
  assertEqual(
    findAnalyticsCard(decView, 'Daily Spending Trend')?.querySelectorAll('.chart-bar-group').length,
    1,
    'Dec daily chart must show 1 spending day'
  );

  // 2. Switch period selector to closed November period and verify updated KPIs, daily chart, & heading
  periodSelect.value = novPeriodKey;
  periodSelect.dispatchEvent(new Event('change', { bubbles: true }));
  assertEqual(activeSelectedPeriod, novPeriodKey, 'Selecting Nov period updates summaryPeriodKey');

  const novView = renderWithPeriod(activeSelectedPeriod);
  assert(novView.querySelector('h1.page-title').textContent.includes('November 2026'));
  assertEqual(readKpiValue(novView, 'Total Income').val, '₹5,000');
  assertEqual(readKpiValue(novView, 'Total Expenses').val, '₹600');
  assert(readKpiValue(novView, 'Budget Remaining').sub.includes('Saved ₹500'));
  assertEqual(novView.querySelectorAll('.chart-donut-row').length, 2, 'Nov view lists both Food & Mess and Travel categories');
  assertEqual(
    findAnalyticsCard(novView, 'Daily Spending Trend')?.querySelectorAll('.chart-bar-group').length,
    2,
    'Nov daily chart must show both Nov spending days'
  );

  // 3. Note: analyticsView reports aggregate savings goal count & unallocated reserve; Dashboard renders per-goal name, balance & progressbar
  const dashView = renderDashboardView(store, {
    onOpenEntryModal: () => {},
    onNavigate: () => {},
  });
  const dashText = dashView.textContent;
  assert(dashText.includes('Laptop Upgrade'), 'Dashboard savings goals must show goal name');
  assert(dashText.includes('₹500 of ₹2,000'), 'Dashboard savings goals must show saved vs target balance');
  assert(dashText.includes('₹1,500 left'), 'Dashboard savings goals must show remaining amount');
  const goalRow = Array.from(dashView.querySelectorAll('.goal-item')).find((r) =>
    r.textContent.includes('Laptop Upgrade')
  );
  const goalProgressBar = goalRow?.querySelector('[role="progressbar"]');
  assert(goalProgressBar !== null, 'Goal row must expose progressbar ARIA role');
  assertEqual(goalProgressBar.getAttribute('aria-valuenow'), '25');
  assertEqual(goalProgressBar.getAttribute('aria-valuemin'), '0');
  assertEqual(goalProgressBar.getAttribute('aria-valuemax'), '100');
});

test('final ui quality: app.destroy() detaches listeners and stops post-destroy keyboard, button, and store reactions', () => {
  if (typeof document === 'undefined') return;

  const savedBody = Array.from(document.body.childNodes);
  const savedMatchMedia = window.matchMedia;
  const savedOrigWinAdd = window.addEventListener.bind(window);
  const savedOrigWinRemove = window.removeEventListener.bind(window);
  const host = document.createElement('div');
  host.innerHTML = `
    <div id="app" class="app-shell app-shell--sidebar">
      <aside id="app-sidebar" class="app-sidebar">
        <div class="sidebar-top">
          <div class="sidebar-brand"><div class="sidebar-brand__text"><span class="sidebar-brand__name">Budget Manager</span></div></div>
          <button id="sidebar-toggle-btn" type="button"></button>
        </div>
        <button id="sidebar-new-tx-btn" type="button"></button>
        <nav id="side-nav"></nav>
        <div id="sidebar-footer"></div>
      </aside>
      <div id="sidebar-backdrop"></div>
      <div class="app-workspace">
        <header class="app-header">
          <div class="app-header__inner">
            <div class="app-header__brand"><span class="app-header__title">Budget Manager</span></div>
            <div class="app-header__context">
              <span id="header-page-title"></span>
              <span id="header-period-chip" hidden></span>
            </div>
            <div id="header-actions" class="app-header__actions">
              <nav id="top-nav"></nav>
              <button id="header-quick-add-btn" type="button"></button>
              <div id="theme-toggle-mount"></div>
            </div>
          </div>
        </header>
        <main id="app-main"></main>
      </div>
      <nav id="bottom-nav" hidden></nav>
      <div id="modal-root"></div>
      <div id="modal-closing-layer"></div>
      <div id="toast-region"></div>
    </div>
  `;
  document.body.textContent = '';
  document.body.appendChild(host);

  let app = null;
  const trackedWindowListeners = new Map();
  const trackedElemListeners = new Map();

  const wrapElemEvents = (elNode, label) => {
    if (!elNode) return;
    const origAdd = elNode.addEventListener.bind(elNode);
    const origRemove = elNode.removeEventListener.bind(elNode);
    const entries = new Set();
    trackedElemListeners.set(label, entries);
    elNode.addEventListener = (type, fn, opts) => {
      entries.add(`${type}`);
      return origAdd(type, fn, opts);
    };
    elNode.removeEventListener = (type, fn, opts) => {
      entries.delete(`${type}`);
      return origRemove(type, fn, opts);
    };
  };

  window.addEventListener = (type, fn, opts) => {
    if (!trackedWindowListeners.has(type)) trackedWindowListeners.set(type, new Set());
    trackedWindowListeners.get(type).add(fn);
    return savedOrigWinAdd(type, fn, opts);
  };
  window.removeEventListener = (type, fn, opts) => {
    trackedWindowListeners.get(type)?.delete(fn);
    return savedOrigWinRemove(type, fn, opts);
  };

  try {
    // Force tablet media query during mount so Escape keydown closes drawer actively before destroy
    window.matchMedia = (q) => ({
      matches: q === '(min-width: 768px) and (max-width: 1023px)',
      media: q,
      addEventListener() {},
      removeEventListener() {},
    });

    const toggleBtn = document.getElementById('sidebar-toggle-btn');
    const backdropEl = document.getElementById('sidebar-backdrop');
    const sideNewTxBtn = document.getElementById('sidebar-new-tx-btn');
    const headerQuickAddBtn = document.getElementById('header-quick-add-btn');
    wrapElemEvents(toggleBtn, 'sidebar-toggle');
    wrapElemEvents(backdropEl, 'sidebar-backdrop');
    wrapElemEvents(sideNewTxBtn, 'sidebar-new-tx');
    wrapElemEvents(headerQuickAddBtn, 'header-quick-add');

    const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-10' });
    store.init();
    store.completeOnboarding({
      onboardingDate: '2026-12-01',
      cycleStartDay: 1,
      openingCashPaise: 50000,
      openingUpiPaise: 150000,
    });

    app = mountApp({ store });
    const shell = document.getElementById('app');

    // Confirm listeners are active before destroy
    for (const type of ['keydown', 'resize', 'beforeinstallprompt', 'storage']) {
      assert(
        (trackedWindowListeners.get(type)?.size || 0) >= 1,
        `mountApp must attach window ${type} listener`
      );
    }
    toggleBtn.click();
    assertEqual(shell.classList.contains('app-shell--drawer-open'), true, 'Drawer opens before destroy');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assertEqual(shell.classList.contains('app-shell--drawer-open'), false, 'Escape closes drawer before destroy');

    // Destroy idempotently
    app.destroy();
    app.destroy();

    for (const type of ['keydown', 'resize', 'beforeinstallprompt', 'storage']) {
      assertEqual(
        trackedWindowListeners.get(type)?.size || 0,
        0,
        `app.destroy() must remove every window ${type} listener`
      );
    }
    for (const [label, remaining] of trackedElemListeners.entries()) {
      assertEqual(remaining.size, 0, `app.destroy() must remove listeners from ${label}`);
    }

    // Post-destroy interactions must have zero effect
    shell.classList.add('app-shell--drawer-open');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assertEqual(
      shell.classList.contains('app-shell--drawer-open'),
      true,
      'Escape must not alter shell after app.destroy()'
    );

    const beforeToggleClass = shell.className;
    toggleBtn.click();
    assertEqual(shell.className, beforeToggleClass, 'Sidebar toggle click must be inert after app.destroy()');

    headerQuickAddBtn.click();
    sideNewTxBtn.click();
    assertEqual(document.getElementById('modal-root').children.length, 0, 'Modal buttons must not open modal after destroy()');

    const mainSnapshot = document.getElementById('app-main').innerHTML;
    store.logTransaction({
      type: 'expense',
      bucket: 'upi',
      category: 'food_mess',
      amountPaise: 12000,
      effectiveDate: '2026-12-10',
      note: 'Post destroy tx',
    });
    assertEqual(
      document.getElementById('app-main').innerHTML,
      mainSnapshot,
      'Store updates must not re-render #app-main after app.destroy()'
    );

    const themeBefore = document.getElementById('theme-toggle-btn').getAttribute('aria-pressed');
    app.themeController.toggleLightDark();
    assertEqual(
      document.getElementById('theme-toggle-btn').getAttribute('aria-pressed'),
      themeBefore,
      'Theme controller notifications must not mutate #theme-toggle-btn after app.destroy()'
    );
  } finally {
    app?.destroy();
    window.addEventListener = savedOrigWinAdd;
    window.removeEventListener = savedOrigWinRemove;
    window.matchMedia = savedMatchMedia;
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }
});

test('final ui quality: sidebar collapse localStorage persistence, reload restoration, and tablet drawer backdrop/Escape', () => {
  if (typeof document === 'undefined') return;

  const SIDEBAR_KEY = 'budget_manager_sidebar_collapsed_v1';
  const savedBody = Array.from(document.body.childNodes);
  const savedMatchMedia = window.matchMedia;
  const savedCollapsed = (() => {
    try {
      return window.localStorage.getItem(SIDEBAR_KEY);
    } catch {
      return null;
    }
  })();

  const buildShellDom = () => {
    const host = document.createElement('div');
    host.innerHTML = `
      <div id="app" class="app-shell app-shell--sidebar">
        <aside id="app-sidebar" class="app-sidebar">
          <div class="sidebar-top">
            <div class="sidebar-brand"><div class="sidebar-brand__text"><span class="sidebar-brand__name">Budget Manager</span></div></div>
            <button id="sidebar-toggle-btn" type="button"></button>
          </div>
          <button id="sidebar-new-tx-btn" type="button"></button>
          <nav id="side-nav"></nav>
          <div id="sidebar-footer"></div>
        </aside>
        <div id="sidebar-backdrop"></div>
        <div class="app-workspace">
          <header class="app-header">
            <div class="app-header__inner">
              <div class="app-header__brand"><span class="app-header__title">Budget Manager</span></div>
              <div class="app-header__context">
                <span id="header-page-title"></span>
                <span id="header-period-chip" hidden></span>
              </div>
              <div id="header-actions" class="app-header__actions">
                <nav id="top-nav"></nav>
                <button id="header-quick-add-btn" type="button"></button>
                <div id="theme-toggle-mount"></div>
              </div>
            </div>
          </header>
          <main id="app-main"></main>
        </div>
        <nav id="bottom-nav" hidden></nav>
        <div id="modal-root"></div>
        <div id="modal-closing-layer"></div>
        <div id="toast-region"></div>
      </div>
    `;
    document.body.textContent = '';
    document.body.appendChild(host);
  };

  let tabletMatches = false;
  let app = null;
  try {
    window.matchMedia = (q) => ({
      matches: q === '(min-width: 768px) and (max-width: 1023px)' ? tabletMatches : false,
      media: q,
      addEventListener() {},
      removeEventListener() {},
    });
    try {
      window.localStorage.removeItem(SIDEBAR_KEY);
    } catch {
      // Ignore storage error
    }

    const storage = createMemoryStorage();
    const s1 = createStore({ storage, getToday: () => '2026-12-10' });
    s1.init();
    s1.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 100000 });

    // 1. Desktop collapse persists '1' to localStorage
    buildShellDom();
    app = mountApp({ store: s1 });
    assertEqual(document.getElementById('app').classList.contains('app-shell--sidebar-collapsed'), false);
    assertEqual(document.getElementById('sidebar-toggle-btn').getAttribute('aria-expanded'), 'true');

    document.getElementById('sidebar-toggle-btn').click();
    assertEqual(document.getElementById('app').classList.contains('app-shell--sidebar-collapsed'), true);
    assertEqual(document.getElementById('sidebar-toggle-btn').getAttribute('aria-expanded'), 'false');
    assertEqual(window.localStorage.getItem(SIDEBAR_KEY), '1', 'Desktop collapse must persist "1"');
    app.destroy();

    // 2. Fresh mount restores collapsed state from localStorage, then uncollapses cleanly to '0'
    buildShellDom();
    const s2 = createStore({ storage, getToday: () => '2026-12-10' });
    app = mountApp({ store: s2 });
    assertEqual(
      document.getElementById('app').classList.contains('app-shell--sidebar-collapsed'),
      true,
      'Fresh mount must restore collapsed sidebar from localStorage'
    );
    assertEqual(document.getElementById('sidebar-toggle-btn').getAttribute('aria-expanded'), 'false');

    document.getElementById('sidebar-toggle-btn').click();
    assertEqual(document.getElementById('app').classList.contains('app-shell--sidebar-collapsed'), false);
    assertEqual(window.localStorage.getItem(SIDEBAR_KEY), '0', 'Desktop expand must persist "0"');
    app.destroy();

    buildShellDom();
    const s3 = createStore({ storage, getToday: () => '2026-12-10' });
    app = mountApp({ store: s3 });
    assertEqual(
      document.getElementById('app').classList.contains('app-shell--sidebar-collapsed'),
      false,
      'Fresh mount must restore expanded state when persisted as "0"'
    );

    // 3. Tablet drawer open, backdrop close, Escape close + focus restoration, and desktop resize cleanup
    tabletMatches = true;
    const shell = document.getElementById('app');
    const toggleBtn = document.getElementById('sidebar-toggle-btn');
    const backdrop = document.getElementById('sidebar-backdrop');
    window.dispatchEvent(new Event('resize'));
    assertEqual(toggleBtn.getAttribute('aria-expanded'), 'false', 'Closed tablet drawer exposes aria-expanded=false');
    assertEqual(backdrop.getAttribute('aria-hidden'), 'true');

    toggleBtn.click();
    assertEqual(shell.classList.contains('app-shell--drawer-open'), true);
    assertEqual(toggleBtn.getAttribute('aria-expanded'), 'true');
    assertEqual(backdrop.getAttribute('aria-hidden'), 'false');

    backdrop.click();
    assertEqual(shell.classList.contains('app-shell--drawer-open'), false, 'Backdrop click closes tablet drawer');
    assertEqual(backdrop.getAttribute('aria-hidden'), 'true');
    assertEqual(toggleBtn.getAttribute('aria-expanded'), 'false');

    // Escape closes drawer and returns focus to toggleBtn
    toggleBtn.click();
    const sideAnalyticsBtn = Array.from(document.querySelectorAll('#side-nav button')).find((b) =>
      b.textContent.includes('Analytics')
    );
    sideAnalyticsBtn.focus();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assertEqual(shell.classList.contains('app-shell--drawer-open'), false, 'Escape key closes tablet drawer');
    assertEqual(document.activeElement, toggleBtn, 'Escape drawer close must return focus to sidebar toggle button');

    // Navigating via sidebar closes drawer automatically; desktop resize clears open drawer
    toggleBtn.click();
    assertEqual(shell.classList.contains('app-shell--drawer-open'), true);
    Array.from(document.querySelectorAll('#side-nav button')).find((b) => b.textContent.includes('Bills'))?.click();
    assertEqual(shell.classList.contains('app-shell--drawer-open'), false, 'Sidebar route selection closes tablet drawer');

    toggleBtn.click();
    tabletMatches = false;
    window.dispatchEvent(new Event('resize'));
    assertEqual(shell.classList.contains('app-shell--drawer-open'), false, 'Resizing to desktop closes open tablet drawer');
  } finally {
    app?.destroy();
    window.matchMedia = savedMatchMedia;
    try {
      if (savedCollapsed === null) {
        window.localStorage.removeItem(SIDEBAR_KEY);
      } else {
        window.localStorage.setItem(SIDEBAR_KEY, savedCollapsed);
      }
    } catch {
      // Ignore cleanup error
    }
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }
});

test('final ui quality: animate helpers, route stagger gating, modal ghost exit, and reduced-motion safeguards', async () => {
  if (typeof document === 'undefined') return;

  const savedMatchMedia = window.matchMedia;
  const savedTestMode = globalThis.__BUDGET_MANAGER_TEST_MODE__;
  const savedGlobalRaf = globalThis.requestAnimationFrame;
  const savedWinRaf = window.requestAnimationFrame;
  const savedWinSetTimeout = window.setTimeout;
  const savedBody = Array.from(document.body.childNodes);

  let reducedMotion = false;
  let throwOnMatchMedia = false;

  try {
    window.matchMedia = (q) => {
      if (throwOnMatchMedia) throw new Error('matchMedia unavailable');
      return {
        matches: q === '(prefers-reduced-motion: reduce)' ? reducedMotion : false,
        media: q,
        addEventListener() {},
        removeEventListener() {},
      };
    };

    // 1. prefersReducedMotion() helper & exception safety
    reducedMotion = false;
    assertEqual(prefersReducedMotion(), false);
    reducedMotion = true;
    assertEqual(prefersReducedMotion(), true);
    throwOnMatchMedia = true;
    assertEqual(prefersReducedMotion(), false, 'prefersReducedMotion must default false when matchMedia throws');
    throwOnMatchMedia = false;

    // 2. applyRouteEntrance() stagger indexing (capped at 6) and reduced-motion suppression
    const container = document.createElement('div');
    for (let i = 0; i < 9; i++) {
      const card = document.createElement('section');
      card.className = 'glass-card';
      container.appendChild(card);
    }
    reducedMotion = false;
    applyRouteEntrance(container, { animateEntrance: false });
    assertEqual(container.classList.contains('is-route-entering'), false);

    applyRouteEntrance(container, { animateEntrance: true });
    assertEqual(container.classList.contains('is-route-entering'), true);
    assertEqual(container.children[0].style.getPropertyValue('--stagger-index'), '0');
    assertEqual(container.children[5].style.getPropertyValue('--stagger-index'), '5');
    assertEqual(container.children[6].style.getPropertyValue('--stagger-index'), '6');
    assertEqual(container.children[8].style.getPropertyValue('--stagger-index'), '6', 'Stagger index caps at 6');

    const reducedContainer = document.createElement('div');
    reducedContainer.innerHTML = '<section class="glass-card"></section>';
    reducedMotion = true;
    applyRouteEntrance(reducedContainer, { animateEntrance: true });
    assertEqual(reducedContainer.classList.contains('is-route-entering'), false, 'Reduced motion suppresses .is-route-entering');
    assertEqual(reducedContainer.firstElementChild.style.getPropertyValue('--stagger-index'), '');

    // 3. animateCountUpPaise() test-mode synchronous safeguard, reduced-motion bypass, and non-test rAF progression
    const host = document.createElement('div');
    host.innerHTML = `
      <header class="app-header"><div class="app-header__inner"><nav id="top-nav"></nav></div></header>
      <main id="app-main"></main>
      <nav id="bottom-nav"></nav>
      <div id="modal-root"></div>
      <div id="modal-closing-layer"></div>
      <div id="toast-region"></div>
    `;
    document.body.textContent = '';
    document.body.appendChild(host);

    const fmt = (p) => `₹${(p / 100).toFixed(0)}`;
    const rafQueue = [];
    const mockRaf = (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    globalThis.requestAnimationFrame = mockRaf;
    window.requestAnimationFrame = mockRaf;

    // Default test-mode safeguard -> synchronous output with 0 rAF frames queued
    const nodeTestMode = document.createElement('strong');
    document.getElementById('app-main').appendChild(nodeTestMode);
    reducedMotion = false;
    animateCountUpPaise(nodeTestMode, 50000, fmt, { shouldAnimate: true });
    assertEqual(nodeTestMode.textContent, '₹500');
    assertEqual(nodeTestMode.getAttribute('aria-label'), '₹500');
    assertEqual(rafQueue.length, 0, 'Test mode must skip rAF count-up scheduling');

    // Non-test mode with reduced motion -> still 0 rAF frames queued
    globalThis.__BUDGET_MANAGER_TEST_MODE__ = false;
    reducedMotion = true;
    animateCountUpPaise(nodeTestMode, 50000, fmt, { shouldAnimate: true });
    assertEqual(nodeTestMode.textContent, '₹500');
    assertEqual(rafQueue.length, 0, 'Reduced motion must skip rAF count-up scheduling');

    // Non-test mode with motion allowed -> sets exact value synchronously AND runs eased rAF progression
    reducedMotion = false;
    animateCountUpPaise(nodeTestMode, 100000, fmt, { shouldAnimate: true, durationMs: 200 });
    assertEqual(nodeTestMode.textContent, '₹1000', 'Initial synchronous value matches final target');
    assertEqual(nodeTestMode.getAttribute('aria-label'), '₹1000');
    assertEqual(rafQueue.length, 1, 'Non-test live count-up schedules initial rAF');
    rafQueue.shift()(10);
    assertEqual(rafQueue.length, 1);
    rafQueue.shift()(10);
    assertEqual(nodeTestMode.textContent, '₹780', 'Frame t=0 starts from 78% eased baseline');
    rafQueue.shift()(250);
    assertEqual(nodeTestMode.textContent, '₹1000', 'Final frame reaches exact target');
    assertEqual(rafQueue.length, 0, 'Loop terminates cleanly after completion');

    // 4. playNonBlockingModalExit() test-mode skip, reduced-motion skip, and ghost clone + cleanup timer
    const closingLayer = document.getElementById('modal-closing-layer');
    const modalRoot = document.getElementById('modal-root');
    const fakeDialog = document.createElement('div');
    fakeDialog.className = 'modal-backdrop';
    fakeDialog.innerHTML = '<div class="modal-card"><input id="entry-amount" type="text"></div>';
    modalRoot.appendChild(fakeDialog);

    globalThis.__BUDGET_MANAGER_TEST_MODE__ = true;
    reducedMotion = false;
    playNonBlockingModalExit(fakeDialog);
    assertEqual(closingLayer.children.length, 0, 'Test mode must skip modal exit ghost');

    globalThis.__BUDGET_MANAGER_TEST_MODE__ = false;
    reducedMotion = true;
    playNonBlockingModalExit(fakeDialog);
    assertEqual(closingLayer.children.length, 0, 'Reduced motion must skip modal exit ghost');

    const capturedTimeouts = [];
    window.setTimeout = (fn, delay) => {
      capturedTimeouts.push({ fn, delay });
      return capturedTimeouts.length;
    };
    reducedMotion = false;
    playNonBlockingModalExit(fakeDialog);
    modalRoot.textContent = '';

    assertEqual(closingLayer.children.length, 1, 'Live mode modal exit places ghost in #modal-closing-layer');
    const ghost = closingLayer.firstElementChild;
    assert(ghost.classList.contains('modal-backdrop--closing'));
    assertEqual(ghost.getAttribute('aria-hidden'), 'true');
    assert(ghost.querySelector('.modal-card').classList.contains('modal-card--closing'));
    assertEqual(ghost.querySelectorAll('[id]').length, 0, 'Ghost clone must strip element IDs');
    assertEqual(capturedTimeouts.length, 1);
    assertEqual(capturedTimeouts[0].delay, 180);
    capturedTimeouts[0].fn();
    assertEqual(closingLayer.children.length, 0, 'Exit ghost is removed cleanly after 180ms timer');

    // Restore test mode before testing mountApp route animation & new entry row highlight
    globalThis.__BUDGET_MANAGER_TEST_MODE__ = savedTestMode;
    globalThis.requestAnimationFrame = savedGlobalRaf;
    window.requestAnimationFrame = savedWinRaf;
    window.setTimeout = savedWinSetTimeout;
    reducedMotion = false;

    const appStore = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-10' });
    appStore.init();
    appStore.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 200000 });
    const app = mountApp({ store: appStore });

    assertEqual(
      Boolean(document.querySelector('#app-main .dashboard-grid.is-route-entering')),
      true,
      'Initial route mount applies .is-route-entering'
    );
    app.navigate('history');
    assertEqual(
      Boolean(document.querySelector('#app-main .history-layout.is-route-entering')),
      true,
      'Route navigation applies .is-route-entering'
    );
    // Logging one new entry on same route omits route entrance & highlights the new entry row
    const logged = appStore.logTransaction({
      type: 'expense',
      bucket: 'upi',
      category: 'food_mess',
      amountPaise: 15000,
      effectiveDate: '2026-12-10',
      note: 'Highlighted lunch',
    });
    assertEqual(
      Boolean(document.querySelector('#app-main .history-layout.is-route-entering')),
      false,
      'Same-route mutation re-render must not replay .is-route-entering'
    );
    const highlightedRow = document.querySelector(`.tx-row--history[data-entry-id="${CSS.escape(logged.entry.id)}"]`);
    assert(highlightedRow?.classList.contains('tx-row--entering'), 'Newly added entry receives .tx-row--entering');
    app.destroy();

    // 5. Verify CSS @media (prefers-reduced-motion: reduce) covers animations AND transitions globally
    const iframe = document.createElement('iframe');
    iframe.style.cssText = 'position:fixed;left:-10000px;top:0;width:800px;height:600px;border:0;visibility:hidden;';
    document.body.appendChild(iframe);
    try {
      const iframeDoc = iframe.contentDocument;
      iframeDoc.open();
      iframeDoc.write(`<!DOCTYPE html><html><head>
        <link rel="stylesheet" href="../css/tokens.css">
        <link rel="stylesheet" href="../css/base.css">
        <link rel="stylesheet" href="../css/components.css">
      </head><body></body></html>`);
      iframeDoc.close();
      const baseLink = iframeDoc.querySelector('link[href*="base.css"]');
      await new Promise((resolve) => {
        if (baseLink.sheet) resolve();
        else baseLink.addEventListener('load', resolve, { once: true });
      });
      const baseRules = Array.from(baseLink.sheet.cssRules);
      const rmRule = baseRules.find((r) => r.conditionText?.includes('prefers-reduced-motion: reduce)'));
      assert(Boolean(rmRule), 'base.css must declare @media (prefers-reduced-motion: reduce)');
      const innerRules = Array.from(rmRule.cssRules);
      const universalDisable = innerRules.find(
        (r) =>
          r.selectorText?.includes('*') &&
          r.style?.getPropertyValue('animation-duration').trim() === '0.01ms' &&
          r.style?.getPropertyPriority('animation-duration') === 'important' &&
          r.style?.getPropertyValue('transition-duration').trim() === '0.01ms' &&
          r.style?.getPropertyPriority('transition-duration') === 'important' &&
          r.style?.getPropertyValue('animation-iteration-count').trim() === '1'
      );
      assert(
        Boolean(universalDisable),
        'Reduced-motion media query must force 0.01ms animations/transitions across cards, charts, modals, and sidebar'
      );
    } finally {
      iframe.remove();
    }
  } finally {
    globalThis.__BUDGET_MANAGER_TEST_MODE__ = savedTestMode;
    globalThis.requestAnimationFrame = savedGlobalRaf;
    window.requestAnimationFrame = savedWinRaf;
    window.setTimeout = savedWinSetTimeout;
    window.matchMedia = savedMatchMedia;
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }
});

test('final ui quality: bills view progressbar ARIA attributes, threshold states, and utilization metrics', () => {
  if (typeof document === 'undefined') return;

  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-10' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 150000,
    openingSavingsPaise: 0,
    expectedMonthlyAllowancePaise: 100000,
  });

  // 1. Zero utilization -> aria-valuenow="0", default fill
  const viewZero = renderBillsView(store, { animateEntrance: false });
  const barZero = viewZero.querySelector('.budget-overview-card [role="progressbar"]');
  assert(barZero !== null, 'Bills overview must render role="progressbar"');
  assertEqual(barZero.getAttribute('aria-valuemin'), '0');
  assertEqual(barZero.getAttribute('aria-valuemax'), '100');
  assertEqual(barZero.getAttribute('aria-valuenow'), '0');
  assert(viewZero.querySelector('.budget-overview-card').textContent.includes('Allowance Used (0%)'));
  const fillZero = barZero.querySelector('.budget-bar__fill');
  assertEqual(fillZero.classList.contains('budget-bar__fill--warning'), false);
  assertEqual(fillZero.classList.contains('budget-bar__fill--danger'), false);

  // 2. Warning threshold (₹900 of ₹1,000 = 90% >= 85%)
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 90000,
    effectiveDate: '2026-12-05',
    note: 'Mess fees',
  });
  const viewWarn = renderBillsView(store, { animateEntrance: false });
  const barWarn = viewWarn.querySelector('.budget-overview-card [role="progressbar"]');
  assertEqual(barWarn.getAttribute('aria-valuenow'), '90');
  assert(barWarn.querySelector('.budget-bar__fill--warning') !== null, '90% utilization must apply warning fill class');
  assertEqual(viewWarn.querySelector('.budget-overview-card .confirm-box--danger'), null);

  // 3. Over-budget + unpaid bill reserve shortfall (₹1,300 spent vs ₹1,000 baseline -> clamped aria-valuenow="100")
  store.addFixedRule({
    title: 'Hostel Wi-Fi',
    defaultAmountPaise: 20000,
    category: 'utilities_recharge',
    preferredBucket: 'upi',
    dueDay: 15,
  });
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'shopping',
    amountPaise: 40000,
    effectiveDate: '2026-12-08',
    note: 'Desk gear',
  });
  const viewOver = renderBillsView(store, { animateEntrance: false });
  const barOver = viewOver.querySelector('.budget-overview-card [role="progressbar"]');
  assertEqual(barOver.getAttribute('aria-valuenow'), '100', 'Utilization progressbar clamps aria-valuenow at 100');
  assert(barOver.querySelector('.budget-bar__fill--danger') !== null, 'Overspent state applies danger fill class');
  const overText = viewOver.querySelector('.budget-overview-card').textContent;
  assert(overText.includes('Allowance Used (100%)'));
  assert(overText.includes('1 unpaid'));
  assert(overText.includes('₹200'));
  assert(viewOver.querySelector('.budget-overview-card [role="status"].confirm-box--danger') !== null);
});

test('quick-add regression: header & sidebar + New Entry open Expense tab with visible fields and save type expense', () => {
  if (typeof document === 'undefined') return;

  const savedBody = Array.from(document.body.childNodes);
  const host = document.createElement('div');
  host.innerHTML = `
    <div id="app" class="app-shell app-shell--sidebar">
      <aside id="app-sidebar" class="app-sidebar">
        <div class="sidebar-top">
          <div class="sidebar-brand"><div class="sidebar-brand__text"><span class="sidebar-brand__name">Budget Manager</span></div></div>
          <button id="sidebar-toggle-btn" type="button"></button>
        </div>
        <button id="sidebar-new-tx-btn" type="button"></button>
        <nav id="side-nav"></nav>
        <div id="sidebar-footer"></div>
      </aside>
      <div id="sidebar-backdrop"></div>
      <div class="app-workspace">
        <header class="app-header">
          <div class="app-header__inner">
            <div class="app-header__brand"><span class="app-header__title">Budget Manager</span></div>
            <div class="app-header__context">
              <span id="header-page-title"></span>
              <span id="header-period-chip" hidden></span>
            </div>
            <div id="header-actions" class="app-header__actions">
              <nav id="top-nav"></nav>
              <button id="header-quick-add-btn" type="button"></button>
              <div id="theme-toggle-mount"></div>
            </div>
          </div>
        </header>
        <main id="app-main"></main>
      </div>
      <nav id="bottom-nav" hidden></nav>
      <div id="modal-root"></div>
      <div id="modal-closing-layer"></div>
      <div id="toast-region"></div>
    </div>
  `;
  document.body.textContent = '';
  document.body.appendChild(host);

  let app = null;
  try {
    const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-19' });
    store.init();
    store.completeOnboarding({
      onboardingDate: '2026-12-01',
      cycleStartDay: 1,
      openingCashPaise: 100000,
      openingUpiPaise: 300000,
      openingSavingsPaise: 50000,
      expectedMonthlyAllowancePaise: 500000,
    });

    app = mountApp({ store });

    const assertExpenseModalOpenState = (label) => {
      const tabs = Array.from(document.querySelectorAll('#modal-root [role="tab"]'));
      const activeTabs = tabs.filter((t) => t.classList.contains('segmented__btn--active'));
      assertEqual(activeTabs.length, 1, `${label}: exactly 1 tab must be active`);
      assertEqual(activeTabs[0].textContent, 'Expense', `${label}: Expense tab must be active`);
      assertEqual(activeTabs[0].getAttribute('aria-selected'), 'true', `${label}: Expense tab aria-selected=true`);
      for (const otherTab of tabs.filter((t) => t !== activeTabs[0])) {
        assertEqual(otherTab.getAttribute('aria-selected'), 'false', `${label}: inactive tabs must have aria-selected=false`);
      }

      const expBucket = document.getElementById('entry-expense-bucket');
      const expCategory = document.getElementById('entry-expense-category');
      const splitToggle = document.getElementById('entry-split-toggle');
      assert(expBucket !== null && expBucket.closest('[hidden]') === null, `${label}: expense bucket must be visible`);
      assert(expCategory !== null && expCategory.closest('[hidden]') === null, `${label}: expense category must be visible`);
      assert(splitToggle !== null && splitToggle.closest('[hidden]') === null, `${label}: split toggle must be visible`);
      assert(document.getElementById('entry-income-kind')?.closest('[hidden]') !== null, `${label}: income section must be hidden`);
      assert(document.getElementById('entry-transfer-from')?.closest('[hidden]') !== null, `${label}: transfer section must be hidden`);
    };

    // 1. Header + New Entry button
    const headerBtn = document.getElementById('header-quick-add-btn');
    headerBtn.focus();
    headerBtn.click();
    assertExpenseModalOpenState('Header + New Entry');

    document.getElementById('entry-expense-bucket').value = 'cash';
    document.getElementById('entry-expense-category').value = 'food_mess';
    document.getElementById('entry-amount').value = '320';
    document.getElementById('entry-note').value = 'Header Quick Add Lunch';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    const headerSaved = store.getState().ledger.find((e) => e.note === 'Header Quick Add Lunch');
    assert(headerSaved !== undefined, 'Header + New Entry expense must persist in ledger');
    assertEqual(headerSaved.type, 'expense', 'Header + New Entry must save type expense (never transfer)');
    assertEqual(headerSaved.bucket, 'cash');
    assertEqual(headerSaved.amountPaise, 32000);
    assertEqual(store.getBalances().cash, 68000);
    assertEqual(store.getBalances().savings, 50000, 'Savings balance must stay unchanged');
    assertEqual(document.activeElement, headerBtn, 'Focus restores back to Header + New Entry after save');

    // 2. Sidebar + New Entry button (also verify it clears open drawer flag and keeps Expense active)
    const shell = document.getElementById('app');
    shell.classList.add('app-shell--drawer-open');
    const sidebarBtn = document.getElementById('sidebar-new-tx-btn');
    sidebarBtn.focus();
    sidebarBtn.click();
    assertEqual(shell.classList.contains('app-shell--drawer-open'), false, 'Sidebar CTA closes open drawer');
    assertExpenseModalOpenState('Sidebar + New Entry');

    document.getElementById('entry-expense-bucket').value = 'upi';
    document.getElementById('entry-expense-category').value = 'travel';
    document.getElementById('entry-amount').value = '180';
    document.getElementById('entry-note').value = 'Sidebar Quick Add Auto';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    const sidebarSaved = store.getState().ledger.find((e) => e.note === 'Sidebar Quick Add Auto');
    assert(sidebarSaved !== undefined, 'Sidebar + New Entry expense must persist in ledger');
    assertEqual(sidebarSaved.type, 'expense', 'Sidebar + New Entry must save type expense');
    assertEqual(sidebarSaved.bucket, 'upi');
    assertEqual(sidebarSaved.category, 'travel');
    assertEqual(sidebarSaved.amountPaise, 18000);
    assertEqual(store.getBalances().upi, 282000);
    assertEqual(store.getBalances().savings, 50000);
    assertEqual(document.activeElement, sidebarBtn, 'Focus restores back to Sidebar + New Entry after save');

    // 3. Cancel from header + New Entry closes synchronously and restores focus without modifying ledger
    const ledgerCountBeforeCancel = store.getState().ledger.length;
    headerBtn.click();
    assertExpenseModalOpenState('Header Cancel Check');
    Array.from(document.querySelectorAll('#modal-root button')).find((b) => b.textContent === 'Cancel').click();
    assertEqual(document.getElementById('modal-root').children.length, 0);
    assertEqual(document.activeElement, headerBtn);
    assertEqual(store.getState().ledger.length, ledgerCountBeforeCancel);
  } finally {
    app?.destroy();
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }
});

test('modal mode API, dashboard quick actions, and edit transaction regression checks', () => {
  if (typeof document === 'undefined') return;

  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-19' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 100000,
    openingUpiPaise: 300000,
    openingSavingsPaise: 50000,
  });

  const { app, cleanup } = mountUiTestHarness(store);
  try {
    // 1. Defensive openEntryModal() mode resolution checks
    openEntryModal(store, { mode: 'create', entryType: 'expense' });
    assertEqual(document.querySelector('#modal-root .segmented__btn--active')?.textContent, 'Expense');
    assert(document.getElementById('entry-expense-bucket')?.closest('[hidden]') === null);
    document.getElementById('entry-amount').value = '100';
    document.getElementById('entry-note').value = 'Mode create expense';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assertEqual(store.getState().ledger.find((e) => e.note === 'Mode create expense')?.type, 'expense');

    openEntryModal(store, { mode: 'create', entryType: 'income' });
    assertEqual(document.querySelector('#modal-root .segmented__btn--active')?.textContent, 'Income');
    assert(document.getElementById('entry-income-kind')?.closest('[hidden]') === null);
    document.getElementById('entry-amount').value = '250';
    document.getElementById('entry-note').value = 'Mode create income';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assertEqual(store.getState().ledger.find((e) => e.note === 'Mode create income')?.type, 'income');

    openEntryModal(store, { mode: 'unknown_mode_value' });
    assertEqual(document.querySelector('#modal-root .segmented__btn--active')?.textContent, 'Expense');
    assert(document.getElementById('entry-expense-bucket')?.closest('[hidden]') === null);
    document.getElementById('entry-amount').value = '50';
    document.getElementById('entry-note').value = 'Mode fallback expense';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assertEqual(store.getState().ledger.find((e) => e.note === 'Mode fallback expense')?.type, 'expense');

    // 2. Dashboard Quick Actions (Add Income, Add Expense, Transfer)
    app.navigate('dashboard');
    Array.from(document.querySelectorAll('.quick-action')).find((b) => b.textContent.includes('Add Income')).click();
    assertEqual(document.querySelector('#modal-root .segmented__btn--active')?.textContent, 'Income');
    assert(document.getElementById('entry-income-bucket')?.closest('[hidden]') === null);
    document.getElementById('entry-amount').value = '500';
    document.getElementById('entry-note').value = 'Quick Action Income';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assertEqual(store.getState().ledger.find((e) => e.note === 'Quick Action Income')?.type, 'income');

    Array.from(document.querySelectorAll('.quick-action')).find((b) => b.textContent.includes('Add Expense')).click();
    assertEqual(document.querySelector('#modal-root .segmented__btn--active')?.textContent, 'Expense');
    assert(document.getElementById('entry-expense-bucket')?.closest('[hidden]') === null);
    document.getElementById('entry-expense-bucket').value = 'cash';
    document.getElementById('entry-amount').value = '120';
    document.getElementById('entry-note').value = 'Quick Action Expense';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    const qaExp = store.getState().ledger.find((e) => e.note === 'Quick Action Expense');
    assertEqual(qaExp?.type, 'expense');
    assertEqual(qaExp?.bucket, 'cash');

    Array.from(document.querySelectorAll('.quick-action')).find((b) => b.textContent.includes('Transfer')).click();
    assertEqual(document.querySelector('#modal-root .segmented__btn--active')?.textContent, 'Transfer');
    assert(document.getElementById('entry-transfer-from')?.closest('[hidden]') === null);
    document.getElementById('entry-transfer-from').value = 'upi';
    document.getElementById('entry-transfer-to').value = 'savings';
    document.getElementById('entry-amount').value = '400';
    document.getElementById('entry-note').value = 'Quick Action Save';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    const qaTx = store.getState().ledger.find((e) => e.note === 'Quick Action Save');
    assertEqual(qaTx?.type, 'transfer');
    assertEqual(qaTx?.transferKind, 'save');

    // 3. Edit existing expense in History preserves Expense tab, updates amount/note/balances
    app.navigate('history');
    const row = Array.from(document.querySelectorAll('.tx-row--history')).find((r) =>
      r.textContent.includes('Quick Action Expense')
    );
    assert(row !== undefined, 'Created Quick Action expense must render in History');
    row.querySelector('button[data-history-action="edit"]').click();
    assertEqual(document.querySelector('#modal-root .segmented__btn--active')?.textContent, 'Expense');
    assertEqual(document.getElementById('entry-amount').value, '120');

    const cashBeforeEdit = store.getBalances().cash;
    document.getElementById('entry-amount').value = '220';
    document.getElementById('entry-note').value = 'Quick Action Expense Edited';
    document.querySelector('#modal-root form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    const editedEntry = store.getState().ledger.find((e) => e.id === qaExp.id);
    assertEqual(editedEntry.type, 'expense');
    assertEqual(editedEntry.amountPaise, 22000);
    assertEqual(editedEntry.note, 'Quick Action Expense Edited');
    assertEqual(store.getBalances().cash, cashBeforeEdit - 10000);
  } finally {
    cleanup();
  }
});

test('multi-color UI system: semantic Light/Dark palette tokens, transfer/savings tones, multi-color charts, and card badges', async () => {
  // 1. Transfer & savings ledger description semantics
  const { describeLedgerEntry } = await import('../js/ui/formatters.js');
  const saveDesc = describeLedgerEntry({
    id: 't1',
    type: 'transfer',
    fromBucket: 'upi',
    toBucket: 'savings',
    transferKind: 'save',
    amountPaise: 50000,
  });
  assertEqual(saveDesc.tone, 'savings', 'Save transfer must use teal savings tone');
  assertEqual(saveDesc.icon, 'savings', 'Save transfer must use savings icon');

  const internalDesc = describeLedgerEntry({
    id: 't2',
    type: 'transfer',
    fromBucket: 'upi',
    toBucket: 'cash',
    transferKind: 'internal',
    amountPaise: 30000,
  });
  assertEqual(internalDesc.tone, 'transfer', 'Internal wallet transfer must use blue transfer tone');
  assertEqual(internalDesc.icon, 'transfer', 'Internal wallet transfer must use transfer icon');

  // 2. Multi-color category donut chart uses distinct palette strokes per slice
  const { createCategoryDonutChart, createDailySpendingChart } = await import('../js/ui/charts.js');
  const donutNode = createCategoryDonutChart({
    categories: [
      { category: 'food_mess', amountPaise: 120000, percent: 40 },
      { category: 'travel', amountPaise: 90000, percent: 30 },
      { category: 'subscriptions', amountPaise: 60000, percent: 20 },
      { category: 'other', amountPaise: 30000, percent: 10 },
    ],
    totalPaise: 300000,
    labels: { food_mess: 'Food', travel: 'Travel', subscriptions: 'Subs', other: 'Other' },
    fmt: (p) => `₹${Math.round(p / 100)}`,
  });
  const segStrokes = Array.from(donutNode.querySelectorAll('svg circle'))
    .slice(1)
    .map((c) => c.getAttribute('stroke'));
  assertEqual(segStrokes.length, 4, 'Donut chart must render 4 category arcs');
  assertEqual(new Set(segStrokes).size, 4, 'Donut categories must use distinct multi-color strokes');

  const dailyNode = createDailySpendingChart({
    days: [
      { date: '2026-10-01', label: '1 Oct', weekdayName: 'Thursday', amountPaise: 20000, txCount: 1 },
      { date: '2026-10-02', label: '2 Oct', weekdayName: 'Friday', amountPaise: 90000, txCount: 2 },
    ],
    dailyCapPaise: 50000,
    fmt: (p) => `₹${Math.round(p / 100)}`,
  });
  const dailyFills = Array.from(dailyNode.querySelectorAll('svg rect')).map((r) => r.getAttribute('fill'));
  assertEqual(dailyFills.length, 2);
  assert(dailyFills[0] !== dailyFills[1], 'Normal daily spend bar must contrast cleanly with over-cap expense bar');

  if (typeof document === 'undefined') return;

  // 3. Computed CSS multi-color tokens and semantic distinctiveness in Light and Dark modes
  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.left = '-9999px';
  iframe.style.width = '1280px';
  iframe.style.height = '800px';
  iframe.style.visibility = 'hidden';
  document.body.appendChild(iframe);

  try {
    const iframeDoc = iframe.contentDocument;
    const iframeWin = iframe.contentWindow;
    iframeDoc.open();
    iframeDoc.write(`<!DOCTYPE html><html lang="en" data-theme="light"><head>
      <link rel="stylesheet" href="../css/tokens.css">
      <link rel="stylesheet" href="../css/base.css">
      <link rel="stylesheet" href="../css/components.css">
    </head><body>
      <div class="glass-card hero-card">Hero</div>
      <div class="tx-icon tx-icon--positive">I</div>
      <div class="tx-icon tx-icon--negative">E</div>
      <div class="tx-icon tx-icon--savings">S</div>
      <div class="tx-icon tx-icon--transfer">T</div>
      <div class="card-badge card-badge--violet">A</div>
      <div class="card-badge card-badge--amber">B</div>
      <div class="category-bar__fill" style="--cat-color: var(--color-cat-2); width: 60%"></div>
    </body></html>`);
    iframeDoc.close();

    await Promise.all(
      Array.from(iframeDoc.querySelectorAll('link[rel="stylesheet"]')).map(
        (lnk) =>
          new Promise((resolve) => {
            if (lnk.sheet) resolve();
            else {
              lnk.addEventListener('load', resolve, { once: true });
              lnk.addEventListener('error', resolve, { once: true });
            }
          })
      )
    );

    const waitFrame = () =>
      new Promise((resolve) => iframeWin.requestAnimationFrame(() => iframeWin.requestAnimationFrame(resolve)));

    for (const theme of ['light', 'dark']) {
      iframeDoc.documentElement.dataset.theme = theme;
      await waitFrame();
      const rootStyle = iframeWin.getComputedStyle(iframeDoc.documentElement);
      const tokenColors = [
        rootStyle.getPropertyValue('--color-blue').trim(),
        rootStyle.getPropertyValue('--color-teal').trim(),
        rootStyle.getPropertyValue('--color-violet').trim(),
        rootStyle.getPropertyValue('--color-emerald').trim(),
        rootStyle.getPropertyValue('--color-amber').trim(),
        rootStyle.getPropertyValue('--color-rose').trim(),
      ];
      assertEqual(new Set(tokenColors).size, 6, `${theme} theme must expose 6 distinct primary color families`);

      const catPalette = [1, 2, 3, 4, 5, 6].map((n) =>
        rootStyle.getPropertyValue(`--color-cat-${n}`).trim()
      );
      assertEqual(new Set(catPalette).size, 6, `${theme} chart category palette must have 6 distinct colors`);

      const semanticText = [
        iframeWin.getComputedStyle(iframeDoc.querySelector('.tx-icon--positive')).color,
        iframeWin.getComputedStyle(iframeDoc.querySelector('.tx-icon--negative')).color,
        iframeWin.getComputedStyle(iframeDoc.querySelector('.tx-icon--savings')).color,
        iframeWin.getComputedStyle(iframeDoc.querySelector('.tx-icon--transfer')).color,
        iframeWin.getComputedStyle(iframeDoc.querySelector('.card-badge--violet')).color,
        iframeWin.getComputedStyle(iframeDoc.querySelector('.card-badge--amber')).color,
      ];
      assertEqual(
        new Set(semanticText).size,
        6,
        `${theme} financial domain semantics (income/expense/savings/transfer/analytics/budget) must be visually distinct`
      );
      assertEqual(
        iframeWin.getComputedStyle(iframeDoc.querySelector('.category-bar__fill')).backgroundImage,
        'none',
        `${theme} category bar fill must preserve clean solid styling`
      );
    }
  } finally {
    iframe.remove();
  }
});

// --- Smart Spending Insights Phase 2 Tests ---
test('smart insights: empty, un-onboarded, insufficient history, and zero-income states', () => {
  const preStore = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-10' });
  preStore.init();
  const emptyPre = selectSmartSpendingInsights(preStore.getState(), '2026-12-10');
  assertEqual(emptyPre.hasPeriod, false);
  assertEqual(emptyPre.hasData, false);
  assertEqual(emptyPre.cards.length, 0);
  assert(emptyPre.insufficiency.reasons.length > 0);

  // Zero-income, zero-spending onboarded state on Day 1
  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-10' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-10',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 150000,
    openingSavingsPaise: 20000,
  });
  const zeroActivity = selectSmartSpendingInsights(store.getState(), '2026-12-10');
  assertEqual(zeroActivity.hasPeriod, true);
  assertEqual(zeroActivity.hasData, false);
  assertEqual(zeroActivity.metrics.totalSpentPaise, 0);
  assertEqual(zeroActivity.metrics.allowanceBaselinePaise, 0);
  assertEqual(zeroActivity.metrics.totalIncomePaise, 0);
  assertEqual(zeroActivity.metrics.savings.savingsRatePct, null);
  assertEqual(zeroActivity.metrics.projection.available, false);
  assertEqual(zeroActivity.metrics.periodComparison.available, false);
  assertEqual(zeroActivity.insufficiency.hasPreviousPeriod, false);
  assertEqual(zeroActivity.insufficiency.hasSufficientElapsedDaysForProjection, false);

  // Zero-income spending exclusively out of opening balances (2 elapsed days -> no projection yet, no NaN)
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 15000,
    effectiveDate: '2026-12-10',
    note: 'Meal',
  });
  const zeroIncomeSpent = computeSmartSpendingInsights(store.getState(), null, { today: '2026-12-11' });
  assertEqual(zeroIncomeSpent.hasData, true);
  assertEqual(zeroIncomeSpent.metrics.totalSpentPaise, 15000);
  assertEqual(zeroIncomeSpent.metrics.activeElapsedDays, 2);
  assertEqual(zeroIncomeSpent.metrics.projection.available, false);
  assertEqual(zeroIncomeSpent.metrics.savings.savingsRatePct, null);
  assertEqual(zeroIncomeSpent.metrics.commitments.committedShareOfBaselinePct, null);
});

test('smart insights: normal spending patterns, weekend vs weekday normalization, wallet distribution, and report parity', () => {
  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-14' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 100000,
    openingUpiPaise: 400000,
    openingSavingsPaise: 0,
    allowanceExpectedMonthlyPaise: 1200000,
  });
  store.logTransaction({
    type: 'allowance',
    bucket: 'upi',
    amountPaise: 1200000,
    effectiveDate: '2026-12-01',
    note: 'Monthly Allowance',
  });
  // Weekdays: Tue Dec 01, Wed Dec 02, Mon Dec 07 (₹150 * 3 = ₹450 across 10 weekdays -> ₹45/day)
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 15000, effectiveDate: '2026-12-01', note: 'Lunch' });
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 15000, effectiveDate: '2026-12-02', note: 'Lunch' });
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'travel', amountPaise: 15000, effectiveDate: '2026-12-07', note: 'Bus' });
  // Weekends: Sat Dec 05, Sun Dec 06, Sat Dec 12, Sun Dec 13 (₹400 * 4 = ₹1,600 across 4 weekend days -> ₹400/day)
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'entertainment', amountPaise: 40000, effectiveDate: '2026-12-05', note: 'Movies' });
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 40000, effectiveDate: '2026-12-06', note: 'Dinner' });
  store.logTransaction({ type: 'expense', bucket: 'cash', category: 'food_mess', amountPaise: 40000, effectiveDate: '2026-12-12', note: 'Cash dinner' });
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 40000, effectiveDate: '2026-12-13', note: 'Cafe' });

  const insights = selectSmartSpendingInsights(store.getState(), '2026-12-14');
  const activeKey = insights.periodKey;
  const report = buildMonthlyReportData(store.getState(), activeKey, { today: '2026-12-14' });

  assertEqual(insights.metrics.totalSpentPaise, report.totalExpensesPaise, 'Insights spend must match buildMonthlyReportData exactly');
  assertEqual(insights.metrics.walletDistribution.cashSpentPaise, report.cashSpentPaise);
  assertEqual(insights.metrics.walletDistribution.upiSpentPaise, report.upiSpentPaise);
  assertEqual(insights.metrics.walletDistribution.cashPercent + insights.metrics.walletDistribution.upiPercent, 100);
  assertEqual(insights.metrics.topCategories[0].category, report.topCategory.category);
  assertEqual(insights.metrics.topCategories[0].amountPaise, report.topCategory.amountPaise);
  assertEqual(insights.metrics.activeElapsedDays, 14);
  assertEqual(insights.metrics.weekendWeekday.available, true);
  assertEqual(insights.metrics.weekendWeekday.weekdayDays, 10);
  assertEqual(insights.metrics.weekendWeekday.weekendDays, 4);
  assertEqual(insights.metrics.weekendWeekday.dominant, 'weekend');
  assert(insights.cards.some((c) => c.id === 'weekend_weekday_pattern'), 'Should generate weekend pattern card');
  assert(insights.cards.some((c) => c.id === 'wallet_distribution'), 'UPI > 70% should emit wallet distribution card');
  for (const card of insights.cards) {
    assert(typeof card.title === 'string' && card.title.length > 0);
    assert(typeof card.summary === 'string' && card.summary.length > 0);
    assert(typeof card.explanation === 'string' && card.explanation.length > 0);
    assert(Number.isInteger(card.priority));
  }
  const priorities = insights.cards.map((c) => c.priority);
  for (let i = 1; i < priorities.length; i += 1) {
    assert(priorities[i - 1] >= priorities[i], 'Insight cards must be sorted by descending priority');
  }
});

test('smart insights: linked & unlinked refunds, split spike suppression, and unusual outlier detection', () => {
  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-18' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 500000,
    openingUpiPaise: 1500000,
    openingSavingsPaise: 0,
    allowanceExpectedMonthlyPaise: 2000000,
  });

  // Establish 4 ordinary food expenses (~₹200) -> category median = ₹200
  for (let d = 2; d <= 5; d += 1) {
    store.logTransaction({
      type: 'expense',
      bucket: 'upi',
      category: 'food_mess',
      amountPaise: 20000,
      effectiveDate: `2026-12-0${d}`,
      note: 'Lunch',
    });
  }

  // Group dinner of ₹5,000 split with Rahul owing ₹4,700 -> once Rahul settles, net personal cost is ₹300 (must NOT trigger spike)
  const { split: splitRec } = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 500000,
    effectiveDate: '2026-12-08',
    note: 'Group dinner',
    split: { friendName: 'Rahul', owedPaise: 470000 },
  });
  store.settleSplit({
    splitId: splitRec.id,
    amountPaise: 470000,
    bucket: 'upi',
    effectiveDate: '2026-12-09',
    note: 'Rahul paid back',
  });

  // Genuine solo ₹4,200 outlier in food_mess
  const { entry: spikeTx } = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 420000,
    effectiveDate: '2026-12-12',
    note: 'Birthday celebration dinner',
  });

  // Add an unlinked ₹100 food refund -> reduces net food total safely without double counting
  store.logTransaction({
    type: 'refund',
    relatedEntryId: null,
    relatedEffectiveDate: null,
    confirmCrossBucket: false,
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 10000,
    effectiveDate: '2026-12-13',
    note: 'Cashback adjustment',
  });

  const insights = selectSmartSpendingInsights(store.getState(), '2026-12-18');
  const report = buildMonthlyReportData(store.getState(), insights.periodKey, { today: '2026-12-18' });
  // Total = 4*200 + (5000-4700) + 4200 - 100 = ₹5,200
  assertEqual(insights.metrics.totalSpentPaise, 520000);
  assertEqual(insights.metrics.totalSpentPaise, report.totalExpensesPaise);
  assertEqual(
    insights.metrics.discretionarySpentPaise + insights.metrics.postedRecurringExpensePaise + insights.metrics.paidFixedPaise,
    insights.metrics.totalSpentPaise,
    'Discretionary + recurring + fixed must equal totalSpentPaise even with unlinked refunds'
  );
  assertEqual(insights.metrics.unusualTransactions.length, 1, 'Only true solo ₹4,200 spike should trigger; repaid split must not');
  assertEqual(insights.metrics.unusualTransactions[0].entryId, spikeTx.id);
  assertEqual(insights.metrics.unusualTransactions[0].netAmountPaise, 420000);
  assertEqual(insights.metrics.unusualTransactions[0].scope, 'category');
  assert(insights.cards.some((c) => c.id === `unusual_tx_${spikeTx.id}`));
});

test('smart insights: custom cycle month/year boundaries, partial vs closed daily-rate normalization, and category shifts', () => {
  let today = '2026-12-10';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-15',
    cycleStartDay: 15,
    openingCashPaise: 200000,
    openingUpiPaise: 1000000,
    openingSavingsPaise: 0,
    allowanceExpectedMonthlyPaise: 1000000,
  });

  // Cycle 1: 2026-11-15 to 2026-12-14 (30 days). Log ₹3,000 total (₹100/day): ₹2,100 travel + ₹900 food_mess
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'travel', amountPaise: 210000, effectiveDate: '2026-11-20', note: 'Flight' });
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 90000, effectiveDate: '2026-12-01', note: 'Mess' });

  // Advance across year boundary into partial active Cycle 2: 2026-12-15 to 2027-01-14 (31 days)
  today = '2026-12-19'; // 5 active elapsed days (Dec 15..Dec 19)
  store.syncPeriodsToDate(today);
  // Log ₹1,000 total over 5 days -> ₹200/day (+100% daily rate vs Cycle 1's ₹100/day, even though ₹1,000 < ₹3,000 raw!)
  // Category shift: food_mess = ₹600 over 5 days (₹120/day vs ₹30/day = +300%), entertainment = ₹400 (new category!)
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 60000, effectiveDate: '2026-12-17', note: 'Mess Dec' });
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'entertainment', amountPaise: 40000, effectiveDate: '2026-12-18', note: 'Outing' });

  const partialActive = selectSmartSpendingInsights(store.getState(), today);
  assertEqual(partialActive.periodKey, '2026-12-15');
  assertEqual(partialActive.startDate, '2026-12-15');
  assertEqual(partialActive.endDate, '2027-01-14');
  assertEqual(partialActive.metrics.activeElapsedDays, 5);
  assertEqual(partialActive.metrics.totalPeriodDays, 31);
  assertEqual(partialActive.metrics.periodComparison.available, true);
  assertEqual(partialActive.metrics.periodComparison.previousPeriodKey, '2026-11-15');
  assertEqual(partialActive.metrics.periodComparison.dailyRateChangePct, 100, 'Partial 5d ₹1,000 vs closed 30d ₹3,000 must show +100% daily pace increase');
  assertEqual(partialActive.metrics.periodComparison.direction, 'up');
  assert(partialActive.cards.some((c) => c.id === 'period_pace_up'));

  const entShift = partialActive.metrics.categoryChanges.find((c) => c.category === 'entertainment');
  assertEqual(entShift?.status, 'new');
  const foodShift = partialActive.metrics.categoryChanges.find((c) => c.category === 'food_mess');
  assertEqual(foodShift?.status, 'up');
  assertEqual(foodShift?.dailyRateChangePct, 300);

  // Query closed prior period -> must stay closed with projection disabled regardless of later today
  const closedPrev = selectSmartSpendingInsights(store.getState(), today, { periodKey: '2026-11-15' });
  assertEqual(closedPrev.isActivePeriod, false);
  assertEqual(closedPrev.metrics.activeElapsedDays, 30);
  assertEqual(closedPrev.metrics.projection.available, false);
  assertEqual(closedPrev.metrics.periodComparison.available, false);
});

test('smart insights: budget projection, recurring & fixed no-double-count, transfers, and savings rate isolation', async () => {
  let today = '2026-12-05';
  const store = createStore({
    storage: createMemoryStorage(),
    getToday: () => today,
    locks: {
      request: async (_name, cb) => cb(),
    },
  });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 200000,
    openingUpiPaise: 800000,
    openingSavingsPaise: 50000,
    allowanceExpectedMonthlyPaise: 800000, // ₹8,000 baseline
    monthlySavingsTargetPaise: 150000, // ₹1,500 target
  });
  store.logTransaction({ type: 'allowance', bucket: 'upi', amountPaise: 800000, effectiveDate: '2026-12-01', note: 'Allowance' });
  store.addSavingsGoal({ name: 'Headphones', targetPaise: 100000 });

  // Transfers & manual savings (must NEVER count as expenses!)
  store.logTransaction({ type: 'transfer', transferKind: 'internal', fromBucket: 'upi', toBucket: 'cash', amountPaise: 300000, effectiveDate: '2026-12-02', note: 'ATM' });
  store.logTransaction({ type: 'transfer', transferKind: 'save', fromBucket: 'upi', toBucket: 'savings', amountPaise: 100000, effectiveDate: '2026-12-03', note: 'Save ₹1,000' });

  // Fixed bill ₹1,200 (pay ₹500 partial -> paidFixed=50000, unpaidFixed=70000)
  const billRule = store.addFixedRule({ title: 'Hostel Wi-Fi', defaultAmountPaise: 120000, category: 'utilities_recharge', preferredBucket: 'upi', dueDay: 10 });
  const billsVm = selectFixedBillsViewModel(store.getState());
  const billInst = billsVm.instances.find((i) => i.instance.ruleId === billRule.id).instance;
  store.payFixedBill({ instanceId: billInst.instanceId, amountPaise: 50000, bucket: 'upi', effectiveDate: '2026-12-03', settleOnPayment: false });

  // Active recurring weekly expense ₹250 due on Dec 05, 12, 19, 26 (4 * ₹250 = ₹1,000 in Dec)
  // Plus a paused expense rule and an active income rule (neither may be counted as recurring expense obligations)
  const recExp = store.addRecurringRule({
    title: 'Laundry Pass',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-05',
    amountPaise: 25000,
    bucket: 'cash',
    category: 'other',
  });
  store.addRecurringRule({
    title: 'Paused Gym',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-10',
    amountPaise: 99900,
    bucket: 'upi',
    category: 'health',
    status: 'paused',
  });
  store.addRecurringRule({
    title: 'Monthly Tutoring',
    kind: 'income',
    frequency: 'monthly',
    startDate: '2026-12-15',
    amountPaise: 200000,
    bucket: 'upi',
    source: 'freelance',
  });

  // Discretionary expenses over 5 active days (Dec 01..Dec 05): ₹2,000 total -> ₹400/day -> 31d total ₹12,400!
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 200000, effectiveDate: '2026-12-04', note: 'Food' });

  const beforeConfirm = selectSmartSpendingInsights(store.getState(), today);
  assertEqual(beforeConfirm.metrics.paidFixedPaise, 50000);
  assertEqual(beforeConfirm.metrics.unpaidFixedPaise, 70000);
  assertEqual(beforeConfirm.metrics.postedRecurringExpensePaise, 0);
  assertEqual(beforeConfirm.metrics.upcomingDueRecurringExpensePaise, 100000, '4 Dec weekly occurrences * ₹250 = ₹1,000');
  assertEqual(beforeConfirm.metrics.totalCommittedPaise, 220000, '₹500 paid fixed + ₹700 unpaid fixed + ₹1,000 upcoming recurring');
  assertEqual(beforeConfirm.metrics.discretionarySpentPaise, 200000, 'Transfers & fixed bills excluded from discretionary spend');
  assertEqual(beforeConfirm.metrics.totalSpentPaise, 250000, 'Discretionary ₹2,000 + paid fixed ₹500 (transfers excluded)');
  assertEqual(beforeConfirm.metrics.savings.netManualSavedPaise, 100000);
  assertEqual(beforeConfirm.metrics.savings.savingsRatePct, 13, '₹1,000 / ₹8,000 = 12.5% -> rounded 13%');
  assertEqual(beforeConfirm.metrics.projection.available, true);
  assertEqual(beforeConfirm.metrics.projection.isProjectedOverspend, true);
  assert(beforeConfirm.cards.some((c) => c.id === 'projection_overspend'));
  assert(beforeConfirm.cards.some((c) => c.id === 'commitments_impact'));
  assert(beforeConfirm.cards.some((c) => c.id === 'suggestion_meet_savings_target'));

  // Confirm Dec 05 recurring occurrence -> posted rises to ₹250, upcoming drops to ₹750, totalCommitted conserved at ₹2,200!
  await store.confirmRecurringOccurrence(recExp.id, '2026-12-05');
  const afterConfirm = selectSmartSpendingInsights(store.getState(), today);
  assertEqual(afterConfirm.metrics.postedRecurringExpensePaise, 25000);
  assertEqual(afterConfirm.metrics.upcomingDueRecurringExpensePaise, 75000);
  assertEqual(afterConfirm.metrics.totalCommittedPaise, 220000, 'Confirming recurring occurrence must not double-count');

  // Edit recurring rule amount later -> posted ledger amount must remain ₹250 while 3 upcoming become ₹350*3 = ₹1,050
  store.updateRecurringRule(recExp.id, { amountPaise: 35000 });
  const afterRuleEdit = selectSmartSpendingInsights(store.getState(), today);
  assertEqual(afterRuleEdit.metrics.postedRecurringExpensePaise, 25000);
  assertEqual(afterRuleEdit.metrics.upcomingDueRecurringExpensePaise, 105000);

  // Close period with sweep_to_savings -> verify rollover sweep does NOT inflate manual savingsRatePct in closed period
  store.updateSettings({ rolloverMode: 'sweep_to_savings' });
  today = '2027-01-02';
  store.syncPeriodsToDate(today);
  const closedDec = selectSmartSpendingInsights(store.getState(), today, { periodKey: '2026-12-01' });
  assert(closedDec.metrics.savings.rolloverSweptPaise > 0, 'Closed Dec cycle must record leftover rollover sweep');
  assertEqual(closedDec.metrics.savings.netManualSavedPaise, 100000, 'Rollover sweep must stay separate from manual saved amount');
  assertEqual(closedDec.metrics.savings.savingsRatePct, 13, 'Savings rate must reflect manual saves only, not rollover sweep');
  assertEqual(closedDec.metrics.unpaidFixedPaise, 0, 'Carried-over unpaid bill moved to Jan cycle; closed Dec unpaidFixedPaise must be 0');
});

test('smart insights: defensive validation rejects invalid states, entries, dates, and missing periods', () => {
  assertThrows(() => computeSmartSpendingInsights(null, null, { today: '2026-12-10' }), 'Null state must throw');
  assertThrows(() => computeSmartSpendingInsights({}, null, { today: '2026-13-01' }), 'Invalid today date must throw');

  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-10' });
  store.init();
  store.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1 });
  assertThrows(() => computeSmartSpendingInsights(store.getState(), '2025-01-01', { today: '2026-12-10' }), 'Unknown periodKey must throw');

  const badNeg = structuredClone(store.getState());
  badNeg.ledger.push({
    id: 'bad_1',
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: -100,
    effectiveDate: '2026-12-05',
    periodKey: '2026-12-01',
    note: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  assertThrows(() => computeSmartSpendingInsights(badNeg, null, { today: '2026-12-10' }), 'Negative amountPaise must throw');

  const badDate = structuredClone(store.getState());
  badDate.ledger.push({
    id: 'bad_2',
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 5000,
    effectiveDate: '2026-02-30',
    periodKey: '2026-12-01',
    note: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  assertThrows(() => computeSmartSpendingInsights(badDate, null, { today: '2026-12-10' }), 'Invalid civil date must throw');

  const badType = structuredClone(store.getState());
  badType.ledger.push({
    id: 'bad_3',
    type: 'crypto_swap',
    bucket: 'upi',
    amountPaise: 5000,
    effectiveDate: '2026-12-05',
    periodKey: '2026-12-01',
    note: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  assertThrows(() => computeSmartSpendingInsights(badType, null, { today: '2026-12-10' }), 'Invalid entry type must throw');
});

test('smart insights H1: lump-sum rent on Day 1, Day 3, and Day 15 never distorts daily pace; genuine food surges still trigger', () => {
  const buildPreviousCycleStore = (initialToday) => {
    let simToday = initialToday;
    const store = createStore({ storage: createMemoryStorage(), getToday: () => simToday });
    store.init();
    store.completeOnboarding({
      onboardingDate: '2026-11-01',
      cycleStartDay: 1,
      openingCashPaise: 500000,
      openingUpiPaise: 5000000,
      openingSavingsPaise: 0,
      allowanceExpectedMonthlyPaise: 2500000,
    });
    const rentRule = store.addFixedRule({
      title: 'House Rent',
      defaultAmountPaise: 1200000,
      category: 'utilities_recharge',
      preferredBucket: 'upi',
      dueDay: 1,
    });
    const novInst = selectFixedBillsViewModel(store.getState()).instances.find((i) => i.instance.ruleId === rentRule.id).instance;
    store.payFixedBill({ instanceId: novInst.instanceId, amountPaise: 1200000, bucket: 'upi', effectiveDate: '2026-11-01', settleOnPayment: true });
    // Previous cycle discretionary food = ₹3,000 over 30 days -> ₹100/day discretionary (₹15,000 total)
    store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 150000, effectiveDate: '2026-11-05', note: 'Groceries' });
    store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 150000, effectiveDate: '2026-11-20', note: 'Groceries' });
    return {
      store,
      rentRule,
      setToday: (d) => {
        simToday = d;
      },
    };
  };

  // Scenario A: Day 1 rent (₹0 discretionary) -> Day 3 rent+flat food -> genuine variable food surge
  let today = '2026-11-30';
  const s1 = createStore({ storage: createMemoryStorage(), getToday: () => today });
  s1.init();
  s1.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 500000,
    openingUpiPaise: 5000000,
    openingSavingsPaise: 0,
    allowanceExpectedMonthlyPaise: 2500000,
  });
  const rentRule = s1.addFixedRule({
    title: 'House Rent',
    defaultAmountPaise: 1200000,
    category: 'utilities_recharge',
    preferredBucket: 'upi',
    dueDay: 1,
  });
  const novRent = selectFixedBillsViewModel(s1.getState()).instances.find((i) => i.instance.ruleId === rentRule.id).instance;
  s1.payFixedBill({ instanceId: novRent.instanceId, amountPaise: 1200000, bucket: 'upi', effectiveDate: '2026-11-01', settleOnPayment: true });
  s1.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 150000, effectiveDate: '2026-11-05', note: 'Nov food 1' });
  s1.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 150000, effectiveDate: '2026-11-20', note: 'Nov food 2' });

  // Day 1 of Cycle 2: Pay identical ₹12,000 rent with ₹0 discretionary spend
  today = '2026-12-01';
  s1.syncPeriodsToDate(today);
  const decRentDay1 = selectFixedBillsViewModel(s1.getState()).instances.find((i) => i.instance.ruleId === rentRule.id).instance;
  s1.payFixedBill({ instanceId: decRentDay1.instanceId, amountPaise: 1200000, bucket: 'upi', effectiveDate: '2026-12-01', settleOnPayment: true });

  const day1Insights = selectSmartSpendingInsights(s1.getState(), today);
  assert(day1Insights.metrics.periodComparison.dailyRateChangePct < 0, 'Day-1 rent must NEVER produce +2300% pace increase');
  assertEqual(day1Insights.metrics.commitments.commitmentChangePaise, 0);
  assertEqual(day1Insights.metrics.commitments.commitmentChangePct, 0);
  assert(!day1Insights.cards.some((c) => c.id === 'period_pace_up'), 'Day-1 rent must not emit period_pace_up');
  assert(!day1Insights.cards.some((c) => c.id === 'period_pace_down'), 'Day-1 rent with ₹0 variable spend must not celebrate pace drop');
  const rentCatDay1 = day1Insights.metrics.categoryChanges.find((c) => c.category === 'utilities_recharge');
  assertEqual(rentCatDay1?.status, 'flat', 'Identical fixed rent must not appear as category surge on Day 1');
  assert(!day1Insights.cards.some((c) => c.id === 'category_shift_utilities_recharge'));

  // Advance to Day 3 with variable food matching previous ₹100/day pace (₹300 over 3 days)
  today = '2026-12-03';
  s1.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 30000, effectiveDate: '2026-12-02', note: 'Normal food' });
  const day3Flat = selectSmartSpendingInsights(s1.getState(), today);
  assertEqual(day3Flat.metrics.periodComparison.dailyRateChangePct, 0);
  assertEqual(day3Flat.metrics.periodComparison.direction, 'flat');
  assert(!day3Flat.cards.some((c) => c.id === 'period_pace_up'));

  // Scenario B: Rent paid on Day 3 + matching ₹100/day variable food
  const { store: sDay3, rentRule: ruleDay3, setToday: setDay3 } = buildPreviousCycleStore('2026-11-30');
  setDay3('2026-12-03');
  sDay3.syncPeriodsToDate('2026-12-03');
  const decInst3 = selectFixedBillsViewModel(sDay3.getState()).instances.find((i) => i.instance.ruleId === ruleDay3.id).instance;
  sDay3.payFixedBill({ instanceId: decInst3.instanceId, amountPaise: 1200000, bucket: 'upi', effectiveDate: '2026-12-03', settleOnPayment: true });
  sDay3.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 30000, effectiveDate: '2026-12-03', note: 'Day 3 food' });
  const resDay3 = computeSmartSpendingInsights(sDay3.getState(), null, { today: '2026-12-03' });
  assertEqual(resDay3.metrics.periodComparison.dailyRateChangePct, 0);
  assertEqual(resDay3.metrics.periodComparison.direction, 'flat');
  assert(!resDay3.cards.some((c) => c.id === 'period_pace_up'));

  // Scenario C: Rent paid later in cycle (Day 15) + matching ₹100/day variable food (₹1,500)
  const { store: sDay15, rentRule: ruleDay15, setToday: setDay15 } = buildPreviousCycleStore('2026-11-30');
  setDay15('2026-12-15');
  sDay15.syncPeriodsToDate('2026-12-15');
  const decInst15 = selectFixedBillsViewModel(sDay15.getState()).instances.find((i) => i.instance.ruleId === ruleDay15.id).instance;
  sDay15.payFixedBill({ instanceId: decInst15.instanceId, amountPaise: 1200000, bucket: 'upi', effectiveDate: '2026-12-15', settleOnPayment: true });
  sDay15.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 150000, effectiveDate: '2026-12-10', note: 'Half-month food' });
  const resDay15 = computeSmartSpendingInsights(sDay15.getState(), null, { today: '2026-12-15' });
  assertEqual(resDay15.metrics.periodComparison.dailyRateChangePct, 0);
  assertEqual(resDay15.metrics.periodComparison.direction, 'flat');
  assert(!resDay15.cards.some((c) => c.id === 'period_pace_up'));

  // Scenario D: Genuine increase in variable food (add ₹1,500 more -> ₹3,000 over 15d = ₹200/day vs ₹100/day = +100%)
  sDay15.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 150000, effectiveDate: '2026-12-14', note: 'Extra dining' });
  const resFoodSurge = computeSmartSpendingInsights(sDay15.getState(), null, { today: '2026-12-15' });
  assertEqual(resFoodSurge.metrics.periodComparison.dailyRateChangePct, 100);
  assertEqual(resFoodSurge.metrics.periodComparison.direction, 'up');
  assert(resFoodSurge.cards.some((c) => c.id === 'period_pace_up'), 'Genuine variable food pace jump must emit period_pace_up');
  assert(resFoodSurge.cards.some((c) => c.id === 'category_shift_food_mess'), 'Genuine variable food surge must emit category card');
});

test('smart insights H1: recurring expense payments and shared fixed/variable categories avoid false surges', async () => {
  let today = '2026-11-30';
  const store = createStore({
    storage: createMemoryStorage(),
    getToday: () => today,
    locks: { request: async (_n, cb) => cb() },
  });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 200000,
    openingUpiPaise: 3000000,
    openingSavingsPaise: 0,
    allowanceExpectedMonthlyPaise: 2000000,
  });

  // Shared category `utilities_recharge`: Fixed ₹1,200 Wi-Fi + ₹300 variable recharge (₹10/day)
  // Shared category `health`: Recurring ₹2,500 membership + ₹300 variable pharmacy (₹10/day)
  const wifiRule = store.addFixedRule({
    title: 'Fiber Wi-Fi',
    defaultAmountPaise: 120000,
    category: 'utilities_recharge',
    preferredBucket: 'upi',
    dueDay: 1,
  });
  const novWifi = selectFixedBillsViewModel(store.getState()).instances.find((i) => i.instance.ruleId === wifiRule.id).instance;
  store.payFixedBill({ instanceId: novWifi.instanceId, amountPaise: 120000, bucket: 'upi', effectiveDate: '2026-11-01', settleOnPayment: true });
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'utilities_recharge', amountPaise: 30000, effectiveDate: '2026-11-12', note: 'Nov topup' });

  const gymRule = store.addRecurringRule({
    title: 'Health Club',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-11-01',
    amountPaise: 250000,
    bucket: 'upi',
    category: 'health',
  });
  await store.confirmRecurringOccurrence(gymRule.id, '2026-11-01');
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'health', amountPaise: 30000, effectiveDate: '2026-11-18', note: 'Nov pharmacy' });

  // Cycle 2, Day 3: Pay both bills identically early in cycle + match ₹10/day variable in both shared categories
  today = '2026-12-03';
  store.syncPeriodsToDate(today);
  const decWifi = selectFixedBillsViewModel(store.getState()).instances.find((i) => i.instance.ruleId === wifiRule.id).instance;
  store.payFixedBill({ instanceId: decWifi.instanceId, amountPaise: 120000, bucket: 'upi', effectiveDate: '2026-12-01', settleOnPayment: true });
  await store.confirmRecurringOccurrence(gymRule.id, '2026-12-01');
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'utilities_recharge', amountPaise: 3000, effectiveDate: '2026-12-02', note: 'Dec topup' });
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'health', amountPaise: 3000, effectiveDate: '2026-12-02', note: 'Dec pharmacy' });

  const noSurge = selectSmartSpendingInsights(store.getState(), today);
  const utilRow = noSurge.metrics.categoryChanges.find((c) => c.category === 'utilities_recharge');
  const healthRow = noSurge.metrics.categoryChanges.find((c) => c.category === 'health');
  assertEqual(utilRow?.currentCommittedPaise, 120000);
  assertEqual(utilRow?.currentDiscretionaryPaise, 3000);
  assertEqual(utilRow?.dailyRateChangePct, 0);
  assertEqual(utilRow?.status, 'flat', 'Fixed bill sharing category must not trigger false category surge');
  assertEqual(healthRow?.currentCommittedPaise, 250000);
  assertEqual(healthRow?.currentDiscretionaryPaise, 3000);
  assertEqual(healthRow?.dailyRateChangePct, 0);
  assertEqual(healthRow?.status, 'flat', 'Posted recurring payment sharing category must not trigger false category surge');
  assertEqual(noSurge.metrics.periodComparison.dailyRateChangePct, 0);
  assert(!noSurge.cards.some((c) => c.id.startsWith('category_shift_') || c.id === 'period_pace_up'));

  // Increase variable utilities_recharge from ₹30 to ₹300 over 3 days (₹100/day vs ₹10/day = +900%)
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'utilities_recharge', amountPaise: 27000, effectiveDate: '2026-12-03', note: 'Extra variable pack' });
  const utilSurge = selectSmartSpendingInsights(store.getState(), today);
  const surgedUtil = utilSurge.metrics.categoryChanges.find((c) => c.category === 'utilities_recharge');
  assertEqual(surgedUtil?.currentDiscretionaryPaise, 30000);
  assertEqual(surgedUtil?.dailyRateChangePct, 900);
  assertEqual(surgedUtil?.status, 'up');
  assert(utilSurge.cards.some((c) => c.id === 'category_shift_utilities_recharge'));
});

test('smart insights M1: preserves initial onboarding tracking start after period closes without shifting unrelated cycles', () => {
  let today = '2026-12-31';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-20',
    cycleStartDay: 1,
    openingCashPaise: 100000,
    openingUpiPaise: 1000000,
    openingSavingsPaise: 0,
    allowanceExpectedMonthlyPaise: 1500000,
  });

  // Spend ₹3,600 over Dec 20..31 (12 tracked days -> ₹300/day; weekend Sat/Sun = Dec 20,26,27 = 3 days, weekdays = 9 days)
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 120000, effectiveDate: '2026-12-20', note: 'First week' });
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 120000, effectiveDate: '2026-12-24', note: 'Mid week' });
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 120000, effectiveDate: '2026-12-28', note: 'Year end' });

  const activeDec = selectSmartSpendingInsights(store.getState(), '2026-12-31');
  assertEqual(activeDec.metrics.activeElapsedDays, 12);
  assertEqual(activeDec.metrics.dailyAveragePaise, 30000);

  // Advance into Jan 2027 (Dec period closes!) and spend ₹1,200 over 5 days (Jan 01..05 -> ₹240/day = -20% vs ₹300/day)
  today = '2027-01-05';
  store.syncPeriodsToDate(today);
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 120000, effectiveDate: '2027-01-03', note: 'Jan groceries' });

  const closedDec = selectSmartSpendingInsights(store.getState(), today, { periodKey: '2026-12-01' });
  assertEqual(closedDec.isActivePeriod, false);
  assertEqual(closedDec.metrics.remainingDays, 0);
  assertEqual(closedDec.metrics.totalPeriodDays, 31);
  assertEqual(closedDec.metrics.activeElapsedDays, 12, 'Closed initial onboarding period must preserve 12 tracked days');
  assertEqual(closedDec.metrics.dailyAveragePaise, 30000, 'Closed daily average must remain ₹300/day');
  assertEqual(
    closedDec.metrics.weekendWeekday.weekdayDays + closedDec.metrics.weekendWeekday.weekendDays,
    12,
    'Closed onboarding period weekend/weekday denominator must reflect only tracked days'
  );

  const activeJan = selectSmartSpendingInsights(store.getState(), today);
  assertEqual(activeJan.metrics.periodComparison.previousDailyAveragePaise, 30000);
  assertEqual(activeJan.metrics.periodComparison.dailyRateChangePct, -20, 'Jan ₹240/day vs Dec ₹300/day must be -20%, not +107%');
  assertEqual(activeJan.metrics.periodComparison.direction, 'down');

  // Later closed Jan period (when Feb starts) must use full 31 days (not onboardingDate)
  today = '2027-02-04';
  store.syncPeriodsToDate(today);
  const closedJan = selectSmartSpendingInsights(store.getState(), today, { periodKey: '2027-01-01' });
  assertEqual(closedJan.metrics.activeElapsedDays, 31, 'Subsequent closed cycle must retain full 31 calendar days');

  // Backdated expense before onboardingDate inside initial period keeps intended start-date clamping after close
  const backdatedState = structuredClone(store.getState());
  backdatedState.ledger.push({
    id: 'backdated_dec_15',
    type: 'expense',
    bucket: 'upi',
    category: 'other',
    amountPaise: 50000,
    effectiveDate: '2026-12-15',
    periodKey: '2026-12-01',
    note: 'Backdated expense',
    createdAt: '2026-12-20T10:00:00.000Z',
    updatedAt: '2026-12-20T10:00:00.000Z',
  });
  const closedWithBackdated = computeSmartSpendingInsights(backdatedState, '2026-12-01', { today: '2027-02-04' });
  assertEqual(closedWithBackdated.metrics.activeElapsedDays, 17, 'Backdated Dec 15 expense inside Dec 01..31 must yield 17 tracked days');

  // Synthetic unrelated historical closed period ending before onboardingDate must NOT be clamped by onboardingDate
  const withEarlierPeriod = structuredClone(store.getState());
  withEarlierPeriod.periods['2026-11-01'] = {
    periodKey: '2026-11-01',
    startDate: '2026-11-01',
    endDate: '2026-11-30',
    cycleStartDaySnapshot: 1,
    status: 'closed',
    rolloverApplied: true,
    rolloverSweptPaise: 0,
    closedAt: '2026-12-01T00:00:00.000Z',
    summary: null,
  };
  const unrelatedClosed = computeSmartSpendingInsights(withEarlierPeriod, '2026-11-01', { today: '2027-02-04' });
  assertEqual(unrelatedClosed.metrics.activeElapsedDays, 30, 'Historical period ending before onboardingDate must retain full 30 days');
});

test('smart insights M2: separates overdue recurring backlog from scheduled dues, honors skipped/posted records, and preserves store confirmation period', async () => {
  let today = '2026-12-10';
  const store = createStore({
    storage: createMemoryStorage(),
    getToday: () => today,
    locks: { request: async (_n, cb) => cb() },
  });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-20',
    cycleStartDay: 1,
    openingCashPaise: 100000,
    openingUpiPaise: 2000000,
    openingSavingsPaise: 0,
    allowanceExpectedMonthlyPaise: 1500000,
  });
  store.syncPeriodsToDate('2026-12-10');

  // Rule 1: One overdue occurrence from closed November cycle (2026-11-28) + Dec 28 scheduled in active Dec cycle
  const monthlyOverdue = store.addRecurringRule({
    title: 'Cloud Storage',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-11-28',
    amountPaise: 50000,
    bucket: 'upi',
    category: 'utilities_recharge',
  });

  const oneOverdue = selectSmartSpendingInsights(store.getState(), today);
  assertEqual(oneOverdue.periodKey, '2026-12-01');
  assertEqual(oneOverdue.metrics.commitments.overdueRecurringBacklogCount, 1);
  assertEqual(oneOverdue.metrics.commitments.overdueRecurringBacklogPaise, 50000);
  assertEqual(oneOverdue.metrics.commitments.upcomingDueRecurringCount, 1);
  assertEqual(oneOverdue.metrics.commitments.upcomingDueRecurringExpensePaise, 50000, 'Upcoming must count Dec 28 only, not Nov 28 backlog');
  assertEqual(oneOverdue.metrics.totalCommittedPaise, 50000);
  assert(oneOverdue.cards.some((c) => c.id === 'overdue_recurring_backlog'));

  // Confirm overdue Nov 28 occurrence on Dec 10 -> store posts into active Dec period & backlog clears without rewriting closed Nov
  await store.confirmRecurringOccurrence(monthlyOverdue.id, '2026-11-28');
  const afterOverdueConfirm = selectSmartSpendingInsights(store.getState(), today);
  assertEqual(afterOverdueConfirm.metrics.postedRecurringExpensePaise, 50000);
  assertEqual(afterOverdueConfirm.metrics.upcomingDueRecurringExpensePaise, 50000);
  assertEqual(afterOverdueConfirm.metrics.commitments.overdueRecurringBacklogCount, 0);
  assertEqual(afterOverdueConfirm.metrics.commitments.overdueRecurringBacklogPaise, 0);
  assertEqual(afterOverdueConfirm.metrics.totalCommittedPaise, 100000);
  const closedNovAfterConfirm = selectSmartSpendingInsights(store.getState(), today, { periodKey: '2026-11-01' });
  assertEqual(closedNovAfterConfirm.metrics.postedRecurringExpensePaise, 0, 'Closed Nov must stay unaffected when overdue item confirms in Dec');

  // Rule 2: Several overdue monthly cycles (Aug..Nov = 4 cycles, ₹400 each), then skip Aug & Sep and confirm Oct & Nov
  const multiOverdue = store.addRecurringRule({
    title: 'Journal Sub',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-08-05',
    amountPaise: 40000,
    bucket: 'upi',
    category: 'academics',
  });
  const withMulti = selectSmartSpendingInsights(store.getState(), today);
  assertEqual(withMulti.metrics.commitments.overdueRecurringBacklogCount, 4, 'Aug, Sep, Oct, Nov are overdue backlog');
  assertEqual(withMulti.metrics.commitments.overdueRecurringBacklogPaise, 160000);
  assertEqual(withMulti.metrics.commitments.upcomingDueRecurringExpensePaise, 90000, 'Dec 28 ₹500 + Dec 05 ₹400');

  // Skip Aug 05 & Sep 05 -> backlog shrinks to 2; confirm Oct 05 & Nov 05 -> posted increases by ₹800, backlog hits 0, Dec 05 remains scheduled
  await store.skipRecurringOccurrence(multiOverdue.id, '2026-08-05');
  await store.skipRecurringOccurrence(multiOverdue.id, '2026-09-05');
  const afterSkips = selectSmartSpendingInsights(store.getState(), today);
  assertEqual(afterSkips.metrics.commitments.overdueRecurringBacklogCount, 2);
  assertEqual(afterSkips.metrics.commitments.overdueRecurringBacklogPaise, 80000);
  assertEqual(afterSkips.metrics.commitments.upcomingDueRecurringExpensePaise, 90000);

  await store.confirmRecurringOccurrence(multiOverdue.id, '2026-10-05');
  await store.confirmRecurringOccurrence(multiOverdue.id, '2026-11-05');
  const afterPostedBacklog = selectSmartSpendingInsights(store.getState(), today);
  assertEqual(afterPostedBacklog.metrics.commitments.overdueRecurringBacklogCount, 0);
  assertEqual(afterPostedBacklog.metrics.commitments.overdueRecurringBacklogPaise, 0);
  assertEqual(afterPostedBacklog.metrics.postedRecurringExpensePaise, 130000, 'Nov 28 (₹500) + Oct 05 (₹400) + Nov 05 (₹400)');
  assertEqual(afterPostedBacklog.metrics.upcomingDueRecurringExpensePaise, 90000, 'Dec 28 (₹500) + Dec 05 (₹400) unaffected by skipped/posted records');
});

test('smart insights M2: multi-year weekly backlog advances accurately without silent 512 cap and flags MAX_RECURRING_PROJECTION_STEPS truncation explicitly', () => {
  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-10' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 100000,
    openingUpiPaise: 2000000,
    openingSavingsPaise: 0,
    allowanceExpectedMonthlyPaise: 2000000,
  });

  // Weekly rule starting 2016-01-01 (~570 weeks prior to Dec 2026, > old 512 limit!):
  // 2016-01-01 is a Friday -> Dec 2026 Fridays are Dec 04, Dec 11, Dec 18, Dec 25 (4 occurrences * ₹200 = ₹800)
  store.addRecurringRule({
    title: 'Multi-Year Weekly',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2016-01-01',
    amountPaise: 20000,
    bucket: 'upi',
    category: 'other',
  });

  const multiYearRes = selectSmartSpendingInsights(store.getState(), '2026-12-10');
  assertEqual(multiYearRes.insufficiency.recurringProjectionTruncated, false);
  assertEqual(multiYearRes.metrics.commitments.recurringProjectionTruncated, false);
  assertEqual(multiYearRes.metrics.commitments.upcomingDueRecurringCount, 4, 'Must find all 4 Dec 2026 occurrences after multi-year backlog');
  assertEqual(multiYearRes.metrics.commitments.upcomingDueRecurringExpensePaise, 80000, 'Current-period scheduled must exclude 569 prior-year weeks');
  assert(multiYearRes.metrics.commitments.overdueRecurringBacklogCount > 550);
  assertEqual(
    multiYearRes.metrics.commitments.overdueRecurringBacklogPaise,
    multiYearRes.metrics.commitments.overdueRecurringBacklogCount * 20000
  );

  // Add extreme weekly rule starting 1920-01-01 (> MAX_RECURRING_PROJECTION_STEPS = 4096 intervals before Dec 2026) -> explicit truncation warning
  store.addRecurringRule({
    title: 'Century Cap Rule',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '1920-01-01',
    amountPaise: 10000,
    bucket: 'cash',
    category: 'other',
  });

  const truncatedRes = selectSmartSpendingInsights(store.getState(), '2026-12-10');
  assertEqual(truncatedRes.insufficiency.recurringProjectionTruncated, true);
  assertEqual(truncatedRes.metrics.commitments.recurringProjectionTruncated, true);
  assert(
    truncatedRes.insufficiency.reasons.some((r) => r.includes(String(MAX_RECURRING_PROJECTION_STEPS))),
    'Insufficiency reasons must explicitly report safety-limit truncation'
  );
  // First rule's Dec occurrences remain preserved; truncated rule stops safely at cap without hanging or failing
  assertEqual(truncatedRes.metrics.commitments.upcomingDueRecurringExpensePaise, 80000);
});

test('smart insights phase3a: Analytics renders Smart Insights section below KPIs, keeps Period Insights intact, updates on period switch, and handles empty/insufficient states', () => {
  if (typeof document === 'undefined') return;

  // 1. Pre-onboarding & onboarded zero-expense states
  const unonboardedStore = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-01' });
  unonboardedStore.init();
  const emptyUnonboarded = renderAnalyticsView(unonboardedStore);
  assert(emptyUnonboarded.textContent.includes('No analytics data yet'));

  // True zero-activity onboarded cycle (no savings target/goals/transactions): renders clear empty Smart Spending Insights box + insufficiency guide
  const zeroOnlyStore = createStore({ storage: createMemoryStorage(), getToday: () => '2026-11-30' });
  zeroOnlyStore.init();
  zeroOnlyStore.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 200000,
    openingUpiPaise: 1500000,
    openingSavingsPaise: 0,
    expectedMonthlyAllowancePaise: 800000,
    monthlySavingsTargetPaise: 0,
  });

  const zeroCycleView = renderAnalyticsView(zeroOnlyStore, { onNavigate: () => {} });
  const zeroSmartSection = zeroCycleView.querySelector('.smart-insights-section');
  assert(zeroSmartSection !== null, 'Analytics must render .smart-insights-section even with zero activity');
  assert(zeroSmartSection.querySelector('.smart-insights-empty-box') !== null, 'Zero-card cycle must render .smart-insights-empty-box');
  assert(zeroSmartSection.querySelectorAll('.smart-insights-reason-list li').length > 0, 'Zero-card cycle must list insufficiency reasons');

  let today = '2026-11-30';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 200000,
    openingUpiPaise: 1500000,
    openingSavingsPaise: 100000,
    expectedMonthlyAllowancePaise: 800000,
    monthlySavingsTargetPaise: 150000,
  });

  // Zero-expense cycle WITH an active monthly savings target still surfaces actionable Savings Target Opportunity card + insufficiency footer
  const savingsTargetZeroSpendView = renderAnalyticsView(store, { onNavigate: () => {} });
  assert(
    savingsTargetZeroSpendView.querySelector('.smart-insight-card[data-insight-id="suggestion_meet_savings_target"]') !== null,
    'Savings target shortfall with idle cash/UPI surplus should surface suggestion_meet_savings_target'
  );
  assert(
    savingsTargetZeroSpendView.querySelector('.smart-insights-insufficiency') !== null,
    'Active zero-spend cycle with savings suggestion card must still display insufficiency guidance'
  );

  // Also verify shared renderer handles explicit !hasPeriod input cleanly for compact/non-compact callers
  const noPeriodEl = createSmartInsightsSection(selectSmartSpendingInsights(unonboardedStore.getState(), '2026-12-01'));
  assert(noPeriodEl.querySelector('.smart-insights-empty') !== null);

  // Populate Cycle 1 (Nov): variable baseline + income
  store.logTransaction({ type: 'allowance', bucket: 'upi', amountPaise: 800000, effectiveDate: '2026-11-01', note: 'Nov allowance' });
  for (let d = 2; d <= 5; d += 1) {
    store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 20000, effectiveDate: `2026-11-0${d}`, note: 'Nov meal' });
  }

  // Advance to Cycle 2 (Dec 05 = 5 elapsed days): trigger multiple insight kinds (spending pace + category surge + outlier + savings suggestion + wallet)
  today = '2026-12-05';
  store.syncPeriodsToDate(today);
  store.logTransaction({ type: 'allowance', bucket: 'upi', amountPaise: 800000, effectiveDate: '2026-12-01', note: 'Dec allowance' });
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 300000, effectiveDate: '2026-12-02', note: 'Big catering' });
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'shopping', amountPaise: 100000, effectiveDate: '2026-12-04', note: 'Winter jacket' });
  store.addSavingsGoal({ name: 'Desk Monitor', targetPaise: 200000 });

  const sortedPeriods = getSortedPeriods(store.getState());
  const novKey = sortedPeriods[0].periodKey;
  const decKey = sortedPeriods[1].periodKey;

  const expectedDec = selectSmartSpendingInsights(store.getState(), today, { periodKey: decKey });
  const decView = renderAnalyticsView(store, { summaryPeriodKey: decKey, onNavigate: () => {} });

  const children = Array.from(decView.children);
  const kpiWrap = decView.querySelector('.analytics-kpis')?.parentElement;
  const analyticsGrid = decView.querySelector('.analytics-grid');
  assert(children.indexOf(kpiWrap) < children.indexOf(analyticsGrid), 'KPIs must precede Analytics grid');

  const decSmart = analyticsGrid.querySelector('.smart-insights-section');
  assert(decSmart !== null);
  assertEqual(analyticsGrid.firstElementChild, decSmart, 'Smart Spending Insights must appear at top of .analytics-grid right below 4 KPIs');
  assertEqual(decView.querySelectorAll('.analytics-kpis .metric-box').length, 4, '4 existing KPI cards must remain intact');

  // Verify card count and descending domain priority order
  const renderedCards = Array.from(decSmart.querySelectorAll('.smart-insight-card'));
  assertEqual(renderedCards.length, expectedDec.cards.length, 'Analytics must render every prioritized Smart Insight card');
  renderedCards.forEach((cardEl, idx) => {
    assertEqual(cardEl.dataset.insightId, expectedDec.cards[idx].id);
    assert(cardEl.textContent.includes(expectedDec.cards[idx].title));
    assert(cardEl.textContent.includes(expectedDec.cards[idx].summary));
  });

  // Verify existing Period Insights + streak text preserved
  const streaks = computeStreaks(store.getState(), today);
  assert(decView.querySelector('.insight-list')?.textContent.includes(`Budget streaks: ${streaks.withinBudgetStreak} `));

  // Switch selected period to closed Nov period -> cards update strictly to Nov's insights
  const expectedNov = selectSmartSpendingInsights(store.getState(), today, { periodKey: novKey });
  const novView = renderAnalyticsView(store, { summaryPeriodKey: novKey, onNavigate: () => {} });
  const novSmart = novView.querySelector('.smart-insights-section');
  const novCards = Array.from(novSmart.querySelectorAll('.smart-insight-card'));
  assertEqual(novCards.length, expectedNov.cards.length, 'Period switch must re-compute insights for selected closed cycle');
  assertEqual(
    novSmart.querySelector('.smart-insights-head-right')?.textContent.includes('Closed cycle analysis'),
    true,
    'Closed cycle must display Closed cycle analysis label'
  );
  assert(novSmart.querySelector('.smart-insights-insufficiency') !== null, 'First cycle should show prior-period insufficiency notice');
});

test('smart insights phase3a: expandable Why explanations preserve ARIA state, focus, and compact preview mode', () => {
  if (typeof document === 'undefined') return;

  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-06' });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 1200000,
    openingSavingsPaise: 50000,
    expectedMonthlyAllowancePaise: 500000,
    monthlySavingsTargetPaise: 100000,
  });
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'shopping', amountPaise: 600000, effectiveDate: '2026-12-04', note: 'Laptop repair' });
  store.addSavingsGoal({ name: 'Books Fund', targetPaise: 100000 });

  const view = renderAnalyticsView(store, { onNavigate: () => {} });
  document.body.appendChild(view);

  try {
    assert(
      view.querySelector('.smart-insight-card[data-insight-id="budget_exceeded"]') !== null,
      'budget_exceeded insight must trigger genuinely when expenses exceed expectedMonthlyAllowancePaise'
    );
    const whyBtns = Array.from(view.querySelectorAll('.smart-insight-why-btn'));
    assert(whyBtns.length >= 2, 'Analytics must render expandable Why buttons for insights');

    const firstBtn = whyBtns[0];
    const controlsId = firstBtn.getAttribute('aria-controls');
    const panel = view.querySelector(`#${controlsId}`);
    assert(Boolean(controlsId) && panel !== null, 'Why button must reference valid explanation panel via aria-controls');
    assertEqual(panel.getAttribute('role'), 'region', 'Expanded explanation panel must expose region role');
    assertEqual(panel.getAttribute('aria-labelledby'), firstBtn.id, 'Explanation panel must be labelled by its toggle button');
    assertEqual(firstBtn.getAttribute('aria-expanded'), 'false');
    assertEqual(panel.hidden, true);

    firstBtn.focus();
    firstBtn.click();
    assertEqual(firstBtn.getAttribute('aria-expanded'), 'true');
    assertEqual(panel.hidden, false);
    assert(panel.textContent.trim().length > 10, 'Expanded panel must show domain explanation');
    assertEqual(document.activeElement, firstBtn, 'Focus must remain on explanation button after expanding');

    firstBtn.click();
    assertEqual(firstBtn.getAttribute('aria-expanded'), 'false');
    assertEqual(panel.hidden, true);

    // Verify shared renderer enforces priority-based ordering even when passed unsorted cards
    const unorderedInsights = {
      hasPeriod: true,
      hasData: true,
      isActivePeriod: true,
      metrics: { activeElapsedDays: 6, totalPeriodDays: 31 },
      insufficiency: { reasons: [] },
      cards: [
        { id: 'low_card', kind: 'pattern', severity: 'analytics', priority: 20, title: 'Low Card', summary: 'Low', explanation: 'Low exp' },
        { id: 'high_card', kind: 'warning', severity: 'danger', priority: 95, title: 'High Card', summary: 'High', explanation: 'High exp' },
        { id: 'mid_card', kind: 'suggestion', severity: 'savings', priority: 60, title: 'Mid Card', summary: 'Mid', explanation: 'Mid exp' },
      ],
    };
    const orderedSection = createSmartInsightsSection(unorderedInsights, { idPrefix: 'priority-test' });
    const orderedIds = Array.from(orderedSection.querySelectorAll('.smart-insight-card')).map((c) => c.dataset.insightId);
    assertEqual(orderedIds.join(','), 'high_card,mid_card,low_card', 'Renderer must order cards by descending priority');

    // Verify reusable compact preview mode limits visible cards cleanly while leaving full Dashboard untouched
    const insights = selectSmartSpendingInsights(store.getState(), '2026-12-06');
    let viewAllTriggered = false;
    const compactSection = createSmartInsightsSection(insights, {
      compact: true,
      maxCards: 2,
      onViewAll: () => {
        viewAllTriggered = true;
      },
    });
    assert(compactSection.classList.contains('smart-insights-section--compact'));
    const compactRendered = Array.from(compactSection.querySelectorAll('.smart-insight-card'));
    assert(compactRendered.length <= 2);
    if (compactRendered.length === 2) {
      assertEqual(compactRendered[0].dataset.insightId, insights.cards[0].id);
      assertEqual(compactRendered[1].dataset.insightId, insights.cards[1].id);
    }
    compactSection.querySelector('.smart-insights-view-all-btn')?.click();
    assertEqual(viewAllTriggered, true);
  } finally {
    view.remove();
  }
});

test('smart insights phase3a: insight actions apply History presets cleanly, navigate to Bills/Dashboard, and never mutate balances', () => {
  if (typeof document === 'undefined') return;

  const savedBody = Array.from(document.body.childNodes);
  const host = document.createElement('div');
  host.innerHTML = `
    <div id="app" class="app-shell app-shell--sidebar">
      <aside id="app-sidebar" class="app-sidebar">
        <div class="sidebar-top">
          <div class="sidebar-brand"><div class="sidebar-brand__text"><span class="sidebar-brand__name">Budget Manager</span></div></div>
          <button id="sidebar-toggle-btn" type="button"></button>
        </div>
        <button id="sidebar-new-tx-btn" type="button"></button>
        <nav id="side-nav"></nav>
        <div id="sidebar-footer"></div>
      </aside>
      <div id="sidebar-backdrop"></div>
      <div class="app-workspace">
        <header class="app-header">
          <div class="app-header__inner">
            <div class="app-header__brand"><span class="app-header__title">Budget Manager</span></div>
            <div class="app-header__context">
              <span id="header-page-title"></span>
              <span id="header-period-chip" hidden></span>
            </div>
            <div id="header-actions" class="app-header__actions">
              <nav id="top-nav"></nav>
              <button id="header-quick-add-btn" type="button"></button>
              <div id="theme-toggle-mount"></div>
            </div>
          </div>
        </header>
        <main id="app-main"></main>
      </div>
      <nav id="bottom-nav" hidden></nav>
      <div id="modal-root"></div>
      <div id="modal-closing-layer"></div>
      <div id="toast-region"></div>
    </div>
  `;
  document.body.textContent = '';
  document.body.appendChild(host);

  let app = null;
  let today = '2026-11-30';
  try {
    const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
    store.init();
    store.completeOnboarding({
      onboardingDate: '2026-11-01',
      cycleStartDay: 1,
      openingCashPaise: 50000,
      openingUpiPaise: 1000000,
      openingSavingsPaise: 50000,
      expectedMonthlyAllowancePaise: 600000,
      monthlySavingsTargetPaise: 150000,
    });
    store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 20000, effectiveDate: '2026-11-05', note: 'Nov baseline' });
    today = '2026-12-08';
    store.syncPeriodsToDate(today);
    const foodTx = store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 180000, effectiveDate: '2026-12-03', note: 'Mess fee' });
    store.logTransaction({ type: 'expense', bucket: 'cash', category: 'travel', amountPaise: 20000, effectiveDate: '2026-12-04', note: 'Bus pass' });
    store.logTransaction({ type: 'expense', bucket: 'upi', category: 'shopping', amountPaise: 60000, effectiveDate: '2026-12-06', note: 'Clothes', split: { friendName: 'Asha', owedPaise: 30000 } });
    store.addFixedRule({ title: 'Rent', defaultAmountPaise: 200000, category: 'rent_hostel', preferredBucket: 'upi', dueDay: 10 });
    store.addSavingsGoal({ name: 'Headphones', targetPaise: 150000 });
    // Suppress extra unused variable warning while ensuring valid setup
    assert(Boolean(foodTx.entry.id));

    const stateBefore = JSON.stringify(store.getState());
    const balancesBefore = JSON.stringify(store.getBalances());
    const ledgerCountBefore = store.getState().ledger.length;

    app = mountApp({ store });

    // Pre-seed stale search in History before jumping from Analytics to verify preset cleans prior state
    app.navigate('history');
    const historySearch = document.querySelector('#app-main input[type="search"]');
    historySearch.value = 'unrelated_stale_query';
    historySearch.dispatchEvent(new Event('input', { bubbles: true }));

    // Go to Analytics, switch period via #analytics-period-select DOM control, then switch back to active cycle
    app.navigate('analytics');
    const periodSelect = document.getElementById('analytics-period-select');
    assert(periodSelect !== null && periodSelect.options.length >= 2, 'Analytics must render period switcher');
    const sortedPeriods = getSortedPeriods(store.getState());
    const novKey = sortedPeriods[0].periodKey;
    const decKey = sortedPeriods[1].periodKey;
    periodSelect.value = novKey;
    periodSelect.dispatchEvent(new Event('change', { bubbles: true }));
    assert(
      document.querySelector('.smart-insights-head-right')?.textContent.includes('Closed cycle analysis'),
      'Changing #analytics-period-select must refresh Smart Insights in live app'
    );
    const activeSelectAgain = document.getElementById('analytics-period-select');
    activeSelectAgain.value = decKey;
    activeSelectAgain.dispatchEvent(new Event('change', { bubbles: true }));

    // Click History preset action (e.g. Filter Category or Filter Wallet) and confirm actual History filter controls update
    const decInsights = selectSmartSpendingInsights(store.getState(), today, { periodKey: decKey });
    const expectedHistoryCard = decInsights.cards.find((c) => c.action?.route === 'history');
    assert(expectedHistoryCard !== undefined, 'Active insights must include at least one History action');
    const historyActionBtn = document.querySelector(
      `.smart-insight-card[data-insight-id="${expectedHistoryCard.id}"] .smart-insight-action-btn`
    );
    assert(historyActionBtn !== null, 'Analytics must render History insight action button');
    historyActionBtn.click();
    assertEqual(document.getElementById('header-page-title').textContent, 'Transactions');
    assertEqual(document.querySelector('#app-main input[type="search"]').value, '', 'History preset navigation must clear stale search query');
    const preset = expectedHistoryCard.action.historyPreset || {};
    if (preset.typeFilter) {
      const selectedTypeBtn = document.querySelector(`[data-type-filter="${preset.typeFilter}"]`);
      assertEqual(selectedTypeBtn?.getAttribute('aria-pressed'), 'true', 'History preset must apply typeFilter pill');
    }
    if (preset.categoryFilter) {
      assertEqual(document.getElementById('history-filter-category')?.value, preset.categoryFilter, 'History preset must apply categoryFilter');
    }
    if (preset.bucketFilter) {
      assertEqual(document.getElementById('history-filter-bucket')?.value, preset.bucketFilter, 'History preset must apply bucketFilter');
    }
    assert(document.querySelectorAll('.tx-row--history').length >= 1, 'Preset filter must show matching transactions cleanly');

    // Verify Bills action navigation
    app.navigate('analytics');
    const billsActionBtn = Array.from(document.querySelectorAll('.smart-insight-action-btn')).find(
      (b) => b.dataset.insightRoute === 'bills'
    );
    assert(billsActionBtn !== null, 'Analytics must render Bills insight action when fixed bills or splits exist');
    billsActionBtn.click();
    assertEqual(document.getElementById('header-page-title').textContent, 'Bills & Splits');

    // Verify Dashboard action navigation without auto-mutating savings/ledger
    app.navigate('analytics');
    const dashActionBtn = Array.from(document.querySelectorAll('.smart-insight-action-btn')).find(
      (b) => b.dataset.insightRoute === 'dashboard'
    );
    assert(dashActionBtn !== null, 'Analytics must render Dashboard savings action when surplus + goal exist');
    dashActionBtn.click();
    assertEqual(document.getElementById('header-page-title').textContent, 'Dashboard');

    // Complete store state, balances & ledger strictly untouched across all insight navigations & period switches
    assertEqual(JSON.stringify(store.getState()), stateBefore);
    assertEqual(JSON.stringify(store.getBalances()), balancesBefore);
    assertEqual(store.getState().ledger.length, ledgerCountBefore);
  } finally {
    app?.destroy();
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }
});

test('smart insights phase3a: Light & Dark themes, 44px mobile touch targets, non-blur solid styling, and zero horizontal overflow across 320-1440px', async () => {
  if (typeof document === 'undefined' || !document.body) return;

  let today = '2026-11-30';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 100000,
    openingUpiPaise: 2500000,
    openingSavingsPaise: 50000,
    expectedMonthlyAllowancePaise: 1000000,
    monthlySavingsTargetPaise: 150000,
  });
  for (let d = 2; d <= 5; d += 1) {
    store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 25000, effectiveDate: `2026-11-0${d}`, note: 'Meal' });
  }
  today = '2026-12-08';
  store.syncPeriodsToDate(today);
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 650000, effectiveDate: '2026-12-05', note: 'Long celebratory hostel banquet dinner with extended group' });
  store.addFixedRule({ title: 'Internet Subscription', defaultAmountPaise: 99900, category: 'utilities_recharge', preferredBucket: 'upi', dueDay: 12 });
  store.addSavingsGoal({ name: 'Laptop Replacement Fund', targetPaise: 500000 });

  const iframe = document.createElement('iframe');
  iframe.style.cssText = 'position:fixed;left:-10000px;top:0;width:1440px;height:900px;border:0;visibility:hidden;';
  document.body.appendChild(iframe);

  try {
    const iframeDoc = iframe.contentDocument;
    const iframeWin = iframe.contentWindow;
    iframeDoc.open();
    iframeDoc.write(`<!DOCTYPE html><html lang="en" data-theme="light"><head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
      <link rel="stylesheet" href="../css/tokens.css">
      <link rel="stylesheet" href="../css/base.css">
      <link rel="stylesheet" href="../css/layout.css">
      <link rel="stylesheet" href="../css/components.css">
    </head><body>
      <div id="app" class="app-shell app-shell--sidebar">
        <aside id="app-sidebar" class="app-sidebar">
          <div class="sidebar-top"><div class="sidebar-brand"><div class="sidebar-brand__text"><span class="sidebar-brand__name">Budget Manager</span></div></div></div>
          <nav id="side-nav" class="side-nav"><button type="button" class="side-nav__item side-nav__item--active"><span class="side-nav__label">Analytics</span></button></nav>
        </aside>
        <div id="sidebar-backdrop" class="sidebar-backdrop"></div>
        <div class="app-workspace">
          <header class="app-header"><div class="app-header__inner"><div class="app-header__context"><span id="header-page-title" class="app-header__page-title">Analytics &amp; Insights</span></div></div></header>
          <main id="app-main" class="app-main"></main>
        </div>
        <nav id="bottom-nav" class="bottom-nav"><button type="button" class="bottom-nav__item bottom-nav__item--active"><span>Analytics</span></button></nav>
      </div>
    </body></html>`);
    iframeDoc.close();

    const styleLinks = Array.from(iframeDoc.querySelectorAll('link[rel="stylesheet"]'));
    await Promise.all(
      styleLinks.map((link) =>
        link.sheet
          ? Promise.resolve()
          : new Promise((resolve) => {
              link.addEventListener('load', resolve, { once: true });
              link.addEventListener('error', resolve, { once: true });
            })
      )
    );
    for (const link of styleLinks) {
      assert(Boolean(link.sheet), `Stylesheet failed to load: ${link.getAttribute('href')}`);
    }

    const appMain = iframeDoc.getElementById('app-main');
    const view = renderAnalyticsView(store, { onNavigate: () => {} });
    appMain.appendChild(iframeDoc.adoptNode(view));

    // Expand the first insight explanation panel before responsive measurements to verify expanded state doesn't overflow
    const firstWhyBtn = appMain.querySelector('.smart-insight-why-btn');
    assert(firstWhyBtn !== null);
    firstWhyBtn.click();
    assertEqual(firstWhyBtn.getAttribute('aria-expanded'), 'true');

    const waitFrame = () =>
      new Promise((resolve) => iframeWin.requestAnimationFrame(() => iframeWin.requestAnimationFrame(resolve)));

    const surfaceBgs = {};
    for (const themeName of ['light', 'dark']) {
      iframeDoc.documentElement.dataset.theme = themeName;
      iframe.style.width = '1280px';
      await waitFrame();

      const sectionEl = appMain.querySelector('.smart-insights-section');
      const sectionStyle = iframeWin.getComputedStyle(sectionEl);
      assertEqual(sectionStyle.backgroundImage, 'none', `${themeName} insight section must not use gradient backgrounds`);
      assertEqual(sectionStyle.backdropFilter || 'none', 'none', `${themeName} insight section must not use blur`);

      const cardEl = appMain.querySelector('.smart-insight-card');
      const cardStyle = iframeWin.getComputedStyle(cardEl);
      assertEqual(cardStyle.backgroundImage, 'none', `${themeName} insight card must not use gradient backgrounds`);
      assertEqual(cardStyle.backdropFilter || 'none', 'none', `${themeName} insight card must not use blur`);
      surfaceBgs[themeName] = cardStyle.backgroundColor;

      for (const vpWidth of [320, 360, 375, 768, 1024, 1440]) {
        iframe.style.width = `${vpWidth}px`;
        await waitFrame();
        const layoutWidth = iframeDoc.documentElement.clientWidth;
        assert(
          iframeDoc.documentElement.scrollWidth <= layoutWidth,
          `Analytics Smart Insights (${themeName}) overflowed at ${vpWidth}px: ${iframeDoc.documentElement.scrollWidth} > ${layoutWidth}`
        );
        if (vpWidth <= 375) {
          const touchTargets = Array.from(appMain.querySelectorAll('.smart-insight-why-btn, .smart-insight-action-btn'));
          for (const btn of touchTargets) {
            const rect = btn.getBoundingClientRect();
            assert(rect.height >= 44, `${themeName} at ${vpWidth}px mobile touch target height ${rect.height} < 44`);
            assert(rect.right <= layoutWidth + 0.5, `${themeName} at ${vpWidth}px button clipped/overflowed right edge`);
          }
        }
      }
    }
    assert(surfaceBgs.light !== surfaceBgs.dark, 'Light and dark Smart Insight surfaces must visibly respond to theme tokens');
  } finally {
    iframe.remove();
  }
});

test('smart insights phase3b: Dashboard renders compact top-2 insights for active period only, keeps right-col DOM order invariant, and handles empty early cycle', () => {
  if (typeof document === 'undefined') return;

  // 1. Early-cycle / zero-card state renders concise empty box + See all insights and keeps recurringCard first
  const earlyStore = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-01' });
  earlyStore.init();
  earlyStore.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 200000,
    openingSavingsPaise: 0,
    expectedMonthlyAllowancePaise: 500000,
    monthlySavingsTargetPaise: 0,
  });

  let navTarget = null;
  const earlyDash = renderDashboardView(earlyStore, {
    onOpenEntryModal: () => {},
    onNavigate: (r) => {
      navTarget = r;
    },
  });
  const earlyCols = earlyDash.querySelectorAll(':scope > .dashboard-col');
  assertEqual(earlyCols.length, 2, 'Dashboard must preserve two-column layout in early cycle');
  assert(
    earlyCols[1].children[0]?.classList.contains('recurring-card'),
    'Recurring card must remain first child of right column in early cycle'
  );
  const earlyInsightsEl = earlyCols[1].children[1];
  assert(
    Boolean(earlyInsightsEl && earlyInsightsEl.classList.contains('smart-insights-section--compact')),
    'Compact Smart Spending Insights must be second child of right column'
  );
  assert(
    earlyInsightsEl.querySelector('.smart-insights-empty-box') !== null,
    'Zero-insight early cycle on Dashboard must show concise empty state box'
  );
  assert(
    earlyInsightsEl.querySelectorAll('.smart-insights-reason-list li').length <= 2,
    'Compact Dashboard empty state should cap reason bullets to at most 2 concise items'
  );
  earlyInsightsEl.querySelector('.smart-insights-view-all-btn')?.click();
  assertEqual(navTarget, 'analytics', 'See all insights must trigger Analytics navigation even on empty state');

  // 2. Active cycle with 3+ prioritized insights + closed historical period selected in Monthly Summary
  let today = '2026-11-30';
  const store = createStore({
    storage: createMemoryStorage(),
    getToday: () => today,
    locks: { request: (_name, fn) => fn() },
  });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 100000,
    openingUpiPaise: 2500000,
    openingSavingsPaise: 100000,
    expectedMonthlyAllowancePaise: 600000,
    monthlySavingsTargetPaise: 150000,
  });
  for (let d = 2; d <= 5; d += 1) {
    store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 20000, effectiveDate: `2026-11-0${d}`, note: 'Nov meal' });
  }
  today = '2026-12-08';
  store.syncPeriodsToDate(today);
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 650000, effectiveDate: '2026-12-05', note: 'Big hostel feast' });
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'shopping', amountPaise: 120000, effectiveDate: '2026-12-06', note: 'Jacket' });
  store.addFixedRule({ title: 'Rent', defaultAmountPaise: 200000, category: 'rent_hostel', preferredBucket: 'upi', dueDay: 12 });
  store.addRecurringRule({
    title: 'Daily Milk',
    kind: 'expense',
    bucket: 'cash',
    category: 'food_mess',
    amountPaise: 5000,
    frequency: 'weekly',
    startDate: '2026-12-08',
  });
  store.addSavingsGoal({ name: 'Laptop', targetPaise: 300000 });

  const sortedPeriods = getSortedPeriods(store.getState());
  const novKey = sortedPeriods[0].periodKey;
  const decKey = sortedPeriods[1].periodKey;

  const expectedActive = selectSmartSpendingInsights(store.getState(), today, { periodKey: decKey });
  assert(expectedActive.cards.length >= 3, `Expected at least 3 active insights to verify 2-card Dashboard limit (got ${expectedActive.cards.length})`);

  // Deliberately pass summaryPeriodKey = novKey (historical Monthly Summary dropdown) -> preview MUST remain pinned to active decKey
  const dashView = renderDashboardView(store, {
    summaryPeriodKey: novKey,
    onOpenEntryModal: () => {},
    onNavigate: () => {},
  });
  const cols = dashView.querySelectorAll(':scope > .dashboard-col');
  assertEqual(cols.length, 2, 'Populated Dashboard must keep 2 columns');
  const rightChildren = Array.from(cols[1].children);
  assertEqual(rightChildren.length, 6, 'Right column must hold all 6 cards in exact order');
  assert(rightChildren[0].classList.contains('recurring-card'), 'Right col [0] must be recurringCard');
  assert(rightChildren[1].classList.contains('smart-insights-section--compact'), 'Right col [1] must be dashInsightsSection');
  assert(rightChildren[2].textContent.includes('This Period'), 'Right col [2] must be overviewCard');
  assert(rightChildren[3].textContent.includes('Monthly Summary'), 'Right col [3] must be monthlySummaryCard');
  assert(rightChildren[4].textContent.includes('Category Breakdown'), 'Right col [4] must be catCard');
  assert(rightChildren[5].classList.contains('recent-card'), 'Right col [5] must be recentCard');

  const dashInsightsEl = rightChildren[1];
  assert(
    dashInsightsEl.querySelector('.smart-insights-head-right')?.textContent.includes('Day 8 of 31'),
    'Dashboard insights preview must use active period even when Monthly Summary inspects closed period'
  );
  assertEqual(
    dashInsightsEl.querySelector('.smart-insights-insufficiency'),
    null,
    'Compact Dashboard preview should omit verbose bottom insufficiency footer when insights exist'
  );

  const renderedCards = Array.from(dashInsightsEl.querySelectorAll('.smart-insight-card'));
  assertEqual(renderedCards.length, 2, 'Dashboard preview must cap cards at maximum 2');
  assertEqual(renderedCards[0].dataset.insightId, 'budget_exceeded', 'budget_exceeded must lead Dashboard preview when baseline exceeded');
  assertEqual(renderedCards[0].dataset.insightId, expectedActive.cards[0].id);
  assertEqual(renderedCards[1].dataset.insightId, expectedActive.cards[1].id);
  assert(
    renderedCards[0].querySelector('.smart-insight-why-btn')?.getAttribute('aria-controls')?.startsWith('dash-insights-why-'),
    'Dashboard insight panels must use dash-insights ID prefix'
  );
  assert(
    dashInsightsEl.textContent.includes(`${expectedActive.cards.length} insights`),
    'Dashboard preview header badge should display total available insights count'
  );
});

test('smart insights phase3b: Dashboard See All, History/Bills/Transfer/Goal actions, unknown routes, and Analytics parity never mutate state', () => {
  if (typeof document === 'undefined') return;

  const savedBody = Array.from(document.body.childNodes);
  const host = document.createElement('div');
  host.innerHTML = `
    <div id="app" class="app-shell app-shell--sidebar">
      <aside id="app-sidebar" class="app-sidebar">
        <div class="sidebar-top">
          <div class="sidebar-brand"><div class="sidebar-brand__text"><span class="sidebar-brand__name">Budget Manager</span></div></div>
          <button id="sidebar-toggle-btn" type="button"></button>
        </div>
        <button id="sidebar-new-tx-btn" type="button"></button>
        <nav id="side-nav"></nav>
        <div id="sidebar-footer"></div>
      </aside>
      <div id="sidebar-backdrop"></div>
      <div class="app-workspace">
        <header class="app-header">
          <div class="app-header__inner">
            <div class="app-header__brand"><span class="app-header__title">Budget Manager</span></div>
            <div class="app-header__context">
              <span id="header-page-title"></span>
              <span id="header-period-chip" hidden></span>
            </div>
            <div id="header-actions" class="app-header__actions">
              <nav id="top-nav"></nav>
              <button id="header-quick-add-btn" type="button"></button>
              <div id="theme-toggle-mount"></div>
            </div>
          </div>
        </header>
        <main id="app-main"></main>
      </div>
      <nav id="bottom-nav" hidden></nav>
      <div id="modal-root"></div>
      <div id="modal-closing-layer"></div>
      <div id="toast-region"></div>
    </div>
  `;
  document.body.textContent = '';
  document.body.appendChild(host);

  let app = null;
  try {
    // Part A: Mounted app with Transfer to Savings + History preset + Bills + See All
    const storeA = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-08' });
    storeA.init();
    storeA.completeOnboarding({
      onboardingDate: '2026-12-01',
      cycleStartDay: 1,
      openingCashPaise: 50000,
      openingUpiPaise: 2000000,
      openingSavingsPaise: 50000,
      expectedMonthlyAllowancePaise: 400000,
      monthlySavingsTargetPaise: 150000,
    });
    // Triggers budget_exceeded (priority 96, route history) and suggestion_meet_savings_target (priority 74, route dashboard)
    storeA.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 450000, effectiveDate: '2026-12-03', note: 'Semester mess' });

    const stateBeforeA = JSON.stringify(storeA.getState());
    const balancesBeforeA = JSON.stringify(storeA.getBalances());

    app = mountApp({ store: storeA });
    const dashInsights = document.querySelector('.smart-insights-section--compact');
    assert(dashInsights !== null, 'Mounted Dashboard must render compact Smart Insights section');
    assert(
      dashInsights.querySelector('.smart-insight-card[data-insight-id="budget_exceeded"]') !== null,
      'budget_exceeded insight must genuinely trigger with corrected expectedMonthlyAllowancePaise fixture'
    );

    // Expand Why explanation on Dashboard & verify focus + ARIA
    const dashWhyBtn = dashInsights.querySelector('.smart-insight-why-btn');
    dashWhyBtn.focus();
    dashWhyBtn.click();
    assertEqual(dashWhyBtn.getAttribute('aria-expanded'), 'true');
    assertEqual(document.activeElement, dashWhyBtn);

    // 1. "Transfer to Savings" opens existing Transfer modal WITHOUT automatically creating a transfer
    const transferInsightBtn = dashInsights.querySelector('.smart-insight-card[data-insight-id="suggestion_meet_savings_target"] .smart-insight-action-btn');
    assert(transferInsightBtn !== null, 'Transfer to Savings preview action must be rendered');
    transferInsightBtn.click();
    const modal = document.querySelector('#modal-root .modal-card');
    assert(modal !== null, 'Clicking Transfer to Savings must open Entry Modal');
    const transferTab = Array.from(modal.querySelectorAll('[role="tab"]')).find((t) => t.textContent.trim() === 'Transfer');
    assertEqual(transferTab?.getAttribute('aria-selected'), 'true', 'Opened modal must select Transfer tab');
    assertEqual(document.getElementById('entry-transfer-to')?.value, 'savings', 'Opened Transfer modal should default destination to Savings');
    assertEqual(JSON.stringify(storeA.getState()), stateBeforeA, 'Opening Transfer modal from insight must never mutate state');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assertEqual(document.querySelector('#modal-root .modal-card'), null, 'Escape must close Transfer modal');
    assertEqual(document.activeElement, transferInsightBtn, 'Closing Transfer modal must restore focus to insight action button');

    // 2. History preset action navigates cleanly with filters applied
    const historyBtn = document.querySelector('.smart-insights-section--compact .smart-insight-action-btn[data-insight-route="history"]');
    assert(historyBtn !== null, 'History preset action must exist in top 2 preview cards');
    historyBtn.click();
    assertEqual(document.getElementById('header-page-title').textContent, 'Transactions');
    assertEqual(document.querySelector('[data-type-filter="expense"]')?.getAttribute('aria-pressed'), 'true');
    assert(document.querySelectorAll('.tx-row--history').length >= 1);

    // Return to Dashboard and click "See all insights" -> navigates to Analytics with full Phase 3A cards
    app.navigate('dashboard');
    document.querySelector('.smart-insights-section--compact .smart-insights-view-all-btn')?.click();
    assertEqual(document.getElementById('header-page-title').textContent, 'Analytics & Insights');
    const fullAnalyticsInsights = document.querySelector('.analytics-grid .smart-insights-section');
    assert(fullAnalyticsInsights !== null && !fullAnalyticsInsights.classList.contains('smart-insights-section--compact'));

    assertEqual(JSON.stringify(storeA.getState()), stateBeforeA, 'Store state must remain unchanged across Dashboard insight actions');
    assertEqual(JSON.stringify(storeA.getBalances()), balancesBeforeA);
    app.destroy();
    app = null;

    // Part B: Mounted app with Allocate to Goal & Bills preview actions
    const storeB = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-08' });
    storeB.init();
    storeB.completeOnboarding({
      onboardingDate: '2026-12-01',
      cycleStartDay: 1,
      openingCashPaise: 50000,
      openingUpiPaise: 500000,
      openingSavingsPaise: 250000,
      expectedMonthlyAllowancePaise: 0,
      monthlySavingsTargetPaise: 0,
    });
    // Completed goal first, incomplete goal second -> Allocate action must target incomplete goal!
    const doneGoal = storeB.addSavingsGoal({ name: 'Books', targetPaise: 50000 });
    storeB.contributeToGoal({ goalId: doneGoal.id, amountPaise: 50000, source: 'savings', effectiveDate: '2026-12-02' });
    storeB.addSavingsGoal({ name: 'Emergency Tablet', targetPaise: 200000 });
    storeB.addFixedRule({ title: 'Hostel Electricity', defaultAmountPaise: 120000, category: 'utilities_recharge', preferredBucket: 'upi', dueDay: 15 });

    const stateBeforeB = JSON.stringify(storeB.getState());
    app = mountApp({ store: storeB });

    const goalActionBtn = document.querySelector('.smart-insights-section--compact .smart-insight-card[data-insight-id="suggestion_allocate_goal"] .smart-insight-action-btn');
    assert(goalActionBtn !== null, 'Allocate to Goal preview action must be rendered');
    goalActionBtn.click();
    assertEqual(document.getElementById('header-page-title').textContent, 'Dashboard');
    assertEqual(
      document.activeElement?.dataset?.goalAction,
      'add',
      'Allocate to Goal must focus existing goal allocation button'
    );
    assertEqual(
      document.activeElement?.dataset?.goalIncomplete,
      'true',
      'Allocate to Goal must focus an incomplete goal allocation control'
    );
    assertEqual(JSON.stringify(storeB.getState()), stateBeforeB, 'Focusing goal allocation control must not mutate savings or goals');

    // Bills insight action navigates to Bills view
    const billsActionBtn = document.querySelector('.smart-insights-section--compact .smart-insight-action-btn[data-insight-route="bills"]');
    assert(billsActionBtn !== null, 'Commitments preview action must target Bills');
    billsActionBtn.click();
    assertEqual(document.getElementById('header-page-title').textContent, 'Bills & Splits');
    assertEqual(JSON.stringify(storeB.getState()), stateBeforeB);

    // Part C: Unknown or malformed action routes fail safely without errors or mutations
    const safeDash = renderDashboardView(storeB, {
      onOpenEntryModal: () => {
        throw new Error('Unknown route should not open modal');
      },
      onNavigate: () => {
        throw new Error('Unknown route should not navigate');
      },
    });
    const customSection = createSmartInsightsSection(
      {
        hasPeriod: true,
        hasData: true,
        isActivePeriod: true,
        metrics: { activeElapsedDays: 8, totalPeriodDays: 31 },
        insufficiency: { reasons: [] },
        cards: [
          {
            id: 'unknown_action_test',
            kind: 'pattern',
            severity: 'analytics',
            priority: 99,
            title: 'Unknown Route Card',
            summary: 'Check safety',
            explanation: 'Safe no-op check',
            action: { label: 'Safe Action', route: 'unknown_tab' },
          },
        ],
      },
      {
        compact: true,
        onAction: (action) => {
          if (action?.route !== 'history' && action?.route !== 'bills' && action?.route !== 'dashboard') return;
          throw new Error('Should not dispatch unknown route');
        },
      }
    );
    customSection.querySelector('.smart-insight-action-btn')?.click();
    assert(safeDash.querySelector('.recurring-card') !== null);
    assertEqual(JSON.stringify(storeB.getState()), stateBeforeB);
  } finally {
    app?.destroy();
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }
});

test('smart insights phase3b: Dashboard preview Light & Dark themes, 44px mobile touch targets, reduced motion, no blur/gradients, zero overflow across 320-1440px', async () => {
  if (typeof document === 'undefined' || !document.body) return;

  let today = '2026-11-30';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 100000,
    openingUpiPaise: 2500000,
    openingSavingsPaise: 50000,
    expectedMonthlyAllowancePaise: 800000,
    monthlySavingsTargetPaise: 150000,
  });
  for (let d = 2; d <= 5; d += 1) {
    store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 20000, effectiveDate: `2026-11-0${d}`, note: 'Meal' });
  }
  today = '2026-12-08';
  store.syncPeriodsToDate(today);
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 550000, effectiveDate: '2026-12-05', note: 'Long celebratory group meal title for narrow screen wrap test' });
  store.addFixedRule({ title: 'Rent', defaultAmountPaise: 200000, category: 'rent_hostel', preferredBucket: 'upi', dueDay: 12 });

  // Verify reduced-motion helper skips route entrance class cleanly
  const reducedWrap = document.createElement('div');
  const reducedCard = document.createElement('div');
  reducedCard.className = 'glass-card';
  reducedWrap.appendChild(reducedCard);
  const savedMatchMedia = window.matchMedia;
  window.matchMedia = (q) => ({ matches: q === '(prefers-reduced-motion: reduce)', media: q });
  try {
    applyRouteEntrance(reducedWrap, { animateEntrance: true });
    assertEqual(reducedWrap.classList.contains('is-route-entering'), false, 'Reduced motion must disable entrance animation class');
  } finally {
    window.matchMedia = savedMatchMedia;
  }

  const iframe = document.createElement('iframe');
  iframe.style.cssText = 'position:fixed;left:-10000px;top:0;width:1440px;height:900px;border:0;visibility:hidden;';
  document.body.appendChild(iframe);

  try {
    const iframeDoc = iframe.contentDocument;
    const iframeWin = iframe.contentWindow;
    iframeDoc.open();
    iframeDoc.write(`<!DOCTYPE html><html lang="en" data-theme="light"><head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
      <link rel="stylesheet" href="../css/tokens.css">
      <link rel="stylesheet" href="../css/base.css">
      <link rel="stylesheet" href="../css/layout.css">
      <link rel="stylesheet" href="../css/components.css">
    </head><body>
      <div id="app" class="app-shell app-shell--sidebar">
        <aside id="app-sidebar" class="app-sidebar">
          <div class="sidebar-top"><div class="sidebar-brand"><div class="sidebar-brand__text"><span class="sidebar-brand__name">Budget Manager</span></div></div></div>
          <nav id="side-nav" class="side-nav"><button type="button" class="side-nav__item side-nav__item--active"><span class="side-nav__label">Dashboard</span></button></nav>
        </aside>
        <div id="sidebar-backdrop" class="sidebar-backdrop"></div>
        <div class="app-workspace">
          <header class="app-header"><div class="app-header__inner"><div class="app-header__context"><span id="header-page-title" class="app-header__page-title">Dashboard</span></div></div></header>
          <main id="app-main" class="app-main"></main>
        </div>
        <nav id="bottom-nav" class="bottom-nav"><button type="button" class="bottom-nav__item bottom-nav__item--active"><span>Home</span></button></nav>
      </div>
    </body></html>`);
    iframeDoc.close();

    const styleLinks = Array.from(iframeDoc.querySelectorAll('link[rel="stylesheet"]'));
    await Promise.all(
      styleLinks.map((link) =>
        link.sheet
          ? Promise.resolve()
          : new Promise((resolve) => {
              link.addEventListener('load', resolve, { once: true });
              link.addEventListener('error', resolve, { once: true });
            })
      )
    );
    for (const link of styleLinks) {
      assert(Boolean(link.sheet), `Stylesheet failed to load: ${link.getAttribute('href')}`);
    }

    // Confirm components.css contains an explicit prefers-reduced-motion rule covering Smart Insights
    const componentsLink = styleLinks.find((l) => (l.getAttribute('href') || '').includes('components.css'));
    const hasReducedMotionRule = Array.from(componentsLink?.sheet?.cssRules || []).some(
      (rule) =>
        rule.media &&
        rule.media.mediaText.includes('prefers-reduced-motion') &&
        rule.cssText.includes('smart-insight-card')
    );
    assert(hasReducedMotionRule, 'components.css must explicitly disable Smart Insight transitions under prefers-reduced-motion');

    const appMain = iframeDoc.getElementById('app-main');
    const view = renderDashboardView(store, { onOpenEntryModal: () => {}, onNavigate: () => {} });
    appMain.appendChild(iframeDoc.adoptNode(view));

    // Expand first compact insight Why panel before measuring responsive layout
    const firstWhy = appMain.querySelector('.smart-insights-section--compact .smart-insight-why-btn');
    assert(firstWhy !== null);
    firstWhy.click();
    assertEqual(firstWhy.getAttribute('aria-expanded'), 'true');

    const waitFrame = () =>
      new Promise((resolve) => iframeWin.requestAnimationFrame(() => iframeWin.requestAnimationFrame(resolve)));

    const surfaceBgs = {};
    for (const themeName of ['light', 'dark']) {
      iframeDoc.documentElement.dataset.theme = themeName;
      iframe.style.width = '1280px';
      await waitFrame();

      const sectionEl = appMain.querySelector('.smart-insights-section--compact');
      const cardEl = sectionEl.querySelector('.smart-insight-card--compact');
      const secStyle = iframeWin.getComputedStyle(sectionEl);
      const cardStyle = iframeWin.getComputedStyle(cardEl);
      assertEqual(secStyle.backgroundImage, 'none', `${themeName} Dashboard insights section must not use gradient`);
      assertEqual(secStyle.backdropFilter || 'none', 'none', `${themeName} Dashboard insights section must not use blur`);
      assertEqual(cardStyle.backgroundImage, 'none', `${themeName} Dashboard insight card must not use gradient`);
      assertEqual(cardStyle.backdropFilter || 'none', 'none', `${themeName} Dashboard insight card must not use blur`);
      surfaceBgs[themeName] = cardStyle.backgroundColor;

      for (const vpWidth of [320, 360, 375, 768, 1024, 1440]) {
        iframe.style.width = `${vpWidth}px`;
        await waitFrame();
        const layoutWidth = iframeDoc.documentElement.clientWidth;
        assert(
          iframeDoc.documentElement.scrollWidth <= layoutWidth,
          `Dashboard Smart Insights (${themeName}) overflowed at ${vpWidth}px: ${iframeDoc.documentElement.scrollWidth} > ${layoutWidth}`
        );
        if (vpWidth <= 375) {
          const targets = Array.from(
            sectionEl.querySelectorAll('.smart-insights-view-all-btn, .smart-insight-why-btn, .smart-insight-action-btn')
          );
          assert(targets.length >= 3, 'Expected See All, Why, and Action mobile touch targets');
          for (const btn of targets) {
            const rect = btn.getBoundingClientRect();
            assert(rect.height >= 44, `${themeName} Dashboard ${vpWidth}px target height ${rect.height} < 44`);
            assert(rect.right <= layoutWidth + 0.5, `${themeName} Dashboard ${vpWidth}px target overflows right edge`);
          }
        }
      }
    }
    assert(surfaceBgs.light !== surfaceBgs.dark, 'Light and dark Dashboard insight surfaces must use theme tokens');
  } finally {
    iframe.remove();
  }
});

test('smart insights phase3c: card ARIA title labelling, button describedby links, and unique IDs across Analytics and Dashboard views', () => {
  if (typeof document === 'undefined') return;

  let today = '2026-11-30';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 2500000,
    openingSavingsPaise: 100000,
    expectedMonthlyAllowancePaise: 400000,
    monthlySavingsTargetPaise: 150000,
  });
  for (let d = 2; d <= 5; d += 1) {
    store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 20000, effectiveDate: `2026-11-0${d}`, note: 'Nov meal' });
  }
  today = '2026-12-08';
  store.syncPeriodsToDate(today);
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 650000, effectiveDate: '2026-12-05', note: 'Feast' });
  store.logTransaction({ type: 'expense', bucket: 'cash', category: 'shopping', amountPaise: 80000, effectiveDate: '2026-12-06', note: 'Coat' });
  store.addFixedRule({ title: 'Rent', defaultAmountPaise: 200000, category: 'rent_hostel', preferredBucket: 'upi', dueDay: 12 });
  store.addSavingsGoal({ name: 'Books', targetPaise: 200000 });

  const stateBefore = JSON.stringify(store.getState());
  const dashView = renderDashboardView(store, { onOpenEntryModal: () => {}, onNavigate: () => {} });
  const analyticsView = renderAnalyticsView(store, { onNavigate: () => {} });

  const dashCards = Array.from(dashView.querySelectorAll('.smart-insight-card'));
  const analyticsCards = Array.from(analyticsView.querySelectorAll('.smart-insight-card'));
  assert(dashCards.length === 2, 'Dashboard preview must have 2 cards');
  assert(analyticsCards.length >= 3, 'Analytics must render full card set');

  const seenTitleIds = new Set();
  const seenPanelIds = new Set();
  const seenBtnIds = new Set();

  for (const [label, cards, expectedPrefix] of [
    ['dashboard', dashCards, 'dash-insights'],
    ['analytics', analyticsCards, 'analytics-insights'],
  ]) {
    cards.forEach((cardEl, idx) => {
      const heading = cardEl.querySelector('.smart-insight-card__title');
      const whyBtn = cardEl.querySelector('.smart-insight-why-btn');
      const actionBtn = cardEl.querySelector('.smart-insight-action-btn');
      const panel = cardEl.querySelector('.smart-insight-why-panel');

      assert(Boolean(heading?.id), `${label} card [${idx}] heading must have an id`);
      assert(heading.id.startsWith(`${expectedPrefix}-title-${idx}-`), `${label} card [${idx}] titleId prefix mismatch: ${heading.id}`);
      assertEqual(cardEl.getAttribute('aria-labelledby'), heading.id, `${label} card article must use aria-labelledby matching h3.id`);
      assertEqual(whyBtn?.getAttribute('aria-describedby'), heading.id, `${label} Why button must reference h3.id via aria-describedby`);
      if (actionBtn) {
        assertEqual(actionBtn.getAttribute('aria-describedby'), heading.id, `${label} action button must reference h3.id via aria-describedby`);
      }

      assert(!seenTitleIds.has(heading.id), `Duplicate titleId across views/cards: ${heading.id}`);
      seenTitleIds.add(heading.id);
      assert(Boolean(panel?.id) && !seenPanelIds.has(panel.id), `Duplicate or missing panelId: ${panel?.id}`);
      seenPanelIds.add(panel.id);
      assert(Boolean(whyBtn?.id) && !seenBtnIds.has(whyBtn.id), `Duplicate or missing whyBtnId: ${whyBtn?.id}`);
      seenBtnIds.add(whyBtn.id);
    });
  }

  assertEqual(JSON.stringify(store.getState()), stateBefore, 'Rendering insight ARIA metadata must not mutate state');
});

test('smart insights phase3c: route navigation resets scroll cleanly with non-smooth fallback while preserving same-route scroll position', () => {
  if (typeof document === 'undefined') return;

  const savedBody = Array.from(document.body.childNodes);
  const savedScrollTo = window.scrollTo;
  const host = document.createElement('div');
  host.innerHTML = `
    <div id="app" class="app-shell app-shell--sidebar">
      <aside id="app-sidebar" class="app-sidebar">
        <div class="sidebar-top">
          <div class="sidebar-brand"><div class="sidebar-brand__text"><span class="sidebar-brand__name">Budget Manager</span></div></div>
          <button id="sidebar-toggle-btn" type="button"></button>
        </div>
        <button id="sidebar-new-tx-btn" type="button"></button>
        <nav id="side-nav"></nav>
        <div id="sidebar-footer"></div>
      </aside>
      <div id="sidebar-backdrop"></div>
      <div class="app-workspace">
        <header class="app-header">
          <div class="app-header__inner">
            <div class="app-header__brand"><span class="app-header__title">Budget Manager</span></div>
            <div class="app-header__context">
              <span id="header-page-title"></span>
              <span id="header-period-chip" hidden></span>
            </div>
            <div id="header-actions" class="app-header__actions">
              <nav id="top-nav"></nav>
              <button id="header-quick-add-btn" type="button"></button>
              <div id="theme-toggle-mount"></div>
            </div>
          </div>
        </header>
        <main id="app-main"></main>
      </div>
      <nav id="bottom-nav" hidden></nav>
      <div id="modal-root"></div>
      <div id="modal-closing-layer"></div>
      <div id="toast-region"></div>
    </div>
  `;
  document.body.textContent = '';
  document.body.appendChild(host);

  let app = null;
  try {
    let today = '2026-11-30';
    const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
    store.init();
    store.completeOnboarding({
      onboardingDate: '2026-11-01',
      cycleStartDay: 1,
      openingCashPaise: 50000,
      openingUpiPaise: 2000000,
      openingSavingsPaise: 100000,
      expectedMonthlyAllowancePaise: 400000,
      monthlySavingsTargetPaise: 150000,
    });
    store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 20000, effectiveDate: '2026-11-05', note: 'Nov baseline' });
    today = '2026-12-08';
    store.syncPeriodsToDate(today);
    store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 500000, effectiveDate: '2026-12-03', note: 'Hostel mess' });

    const scrollCalls = [];
    window.scrollTo = (arg0, arg1) => {
      scrollCalls.push({ arg0, arg1 });
    };

    const stateBefore = JSON.stringify(store.getState());
    app = mountApp({ store });
    const countAfterMount = scrollCalls.length;

    // 1. Same-route calls / in-page UI updates must NOT reset scroll
    app.navigate('dashboard');
    document.querySelector('.smart-insights-section--compact .smart-insight-why-btn')?.click();
    assertEqual(scrollCalls.length, countAfterMount, 'Same-route navigation or disclosure expand must not reset scroll');

    // 2. Dashboard -> Analytics via "See all insights" triggers non-smooth scroll reset to top
    document.querySelector('.smart-insights-section--compact .smart-insights-view-all-btn')?.click();
    assertEqual(document.getElementById('header-page-title').textContent, 'Analytics & Insights');
    assertEqual(scrollCalls.length, countAfterMount + 1, 'Dashboard -> Analytics must reset scroll once');
    assertEqual(scrollCalls[scrollCalls.length - 1].arg0.top, 0);
    assertEqual(scrollCalls[scrollCalls.length - 1].arg0.left, 0);
    assertEqual(scrollCalls[scrollCalls.length - 1].arg0.behavior, 'auto');

    // Same-route period change in Analytics must NOT reset scroll
    const beforePeriodSwitch = scrollCalls.length;
    const periodSel = document.getElementById('analytics-period-select');
    periodSel.value = getSortedPeriods(store.getState())[0].periodKey;
    periodSel.dispatchEvent(new Event('change', { bubbles: true }));
    assertEqual(scrollCalls.length, beforePeriodSwitch, 'Switching period on Analytics stays on same route and must not reset scroll');

    // 3. Dashboard -> History via insight action resets scroll cleanly and applies preset
    app.navigate('dashboard');
    const beforeHistAction = scrollCalls.length;
    const histActionBtn = document.querySelector('.smart-insights-section--compact .smart-insight-action-btn[data-insight-route="history"]');
    assert(histActionBtn !== null, 'Dashboard preview must render a History insight action button');
    histActionBtn.click();
    assertEqual(document.getElementById('header-page-title').textContent, 'Transactions');
    assertEqual(scrollCalls.length, beforeHistAction + 1, 'Dashboard -> History action must reset scroll');
    assertEqual(scrollCalls[scrollCalls.length - 1].arg0.behavior, 'auto');

    app.destroy();
    app = null;

    // 4. Dashboard -> Bills via insight action resets scroll cleanly + fallback scrollTo(0, 0) works if options object throws
    const storeBills = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-08' });
    storeBills.init();
    storeBills.completeOnboarding({
      onboardingDate: '2026-12-01',
      cycleStartDay: 1,
      openingCashPaise: 50000,
      openingUpiPaise: 500000,
      openingSavingsPaise: 250000,
      expectedMonthlyAllowancePaise: 0,
      monthlySavingsTargetPaise: 0,
    });
    storeBills.addFixedRule({ title: 'Rent', defaultAmountPaise: 150000, category: 'rent_hostel', preferredBucket: 'upi', dueDay: 15 });

    const fallbackCalls = [];
    window.scrollTo = (x, y) => {
      if (typeof x === 'object' && x !== null) {
        throw new TypeError('Options object not supported');
      }
      fallbackCalls.push([x, y]);
    };

    app = mountApp({ store: storeBills });
    const countBeforeBills = fallbackCalls.length;
    const billsActionBtn = document.querySelector('.smart-insights-section--compact .smart-insight-action-btn[data-insight-route="bills"]');
    assert(billsActionBtn !== null, 'Dashboard preview must render a Bills insight action button');
    billsActionBtn.click();
    assertEqual(document.getElementById('header-page-title').textContent, 'Bills & Splits');
    assertEqual(fallbackCalls.length, countBeforeBills + 1, 'Dashboard -> Bills must invoke fallback scrollTo(0, 0) safely');
    assertEqual(fallbackCalls[fallbackCalls.length - 1][0], 0);
    assertEqual(fallbackCalls[fallbackCalls.length - 1][1], 0);

    assertEqual(JSON.stringify(store.getState()), stateBefore, 'Navigation & scroll resets must never mutate store state');
  } finally {
    window.scrollTo = savedScrollTo;
    app?.destroy();
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }
});

test('smart insights phase3c: unbroken long text wraps cleanly without horizontal overflow or overlapping controls at 320px and 768px', async () => {
  if (typeof document === 'undefined' || !document.body) return;

  const unbroken = 'SupercalifragilisticexpialidociousUnbrokenSpendingCategoryIdentifierValue1234567890';
  const iframe = document.createElement('iframe');
  iframe.style.cssText = 'position:fixed;left:-10000px;top:0;width:768px;height:900px;border:0;visibility:hidden;';
  document.body.appendChild(iframe);

  const rectsOverlap = (a, b) =>
    !(a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5);

  try {
    const iframeDoc = iframe.contentDocument;
    const iframeWin = iframe.contentWindow;
    iframeDoc.open();
    iframeDoc.write(`<!DOCTYPE html><html lang="en" data-theme="light"><head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
      <link rel="stylesheet" href="../css/tokens.css">
      <link rel="stylesheet" href="../css/base.css">
      <link rel="stylesheet" href="../css/layout.css">
      <link rel="stylesheet" href="../css/components.css">
    </head><body>
      <div id="app" class="app-shell app-shell--sidebar">
        <aside id="app-sidebar" class="app-sidebar">
          <div class="sidebar-top"><div class="sidebar-brand"><div class="sidebar-brand__text"><span class="sidebar-brand__name">Budget Manager</span></div></div></div>
          <nav id="side-nav" class="side-nav"><button type="button" class="side-nav__item side-nav__item--active"><span class="side-nav__label">Dashboard</span></button></nav>
        </aside>
        <div id="sidebar-backdrop" class="sidebar-backdrop"></div>
        <div class="app-workspace">
          <header class="app-header"><div class="app-header__inner"><div class="app-header__context"><span id="header-page-title" class="app-header__page-title">Dashboard</span></div></div></header>
          <main id="app-main" class="app-main"></main>
        </div>
        <nav id="bottom-nav" class="bottom-nav"><button type="button" class="bottom-nav__item bottom-nav__item--active"><span>Home</span></button></nav>
      </div>
    </body></html>`);
    iframeDoc.close();

    const styleLinks = Array.from(iframeDoc.querySelectorAll('link[rel="stylesheet"]'));
    await Promise.all(
      styleLinks.map((link) =>
        link.sheet
          ? Promise.resolve()
          : new Promise((resolve) => {
              link.addEventListener('load', resolve, { once: true });
              link.addEventListener('error', resolve, { once: true });
            })
      )
    );
    for (const link of styleLinks) {
      assert(Boolean(link.sheet), `Stylesheet failed to load: ${link.getAttribute('href')}`);
    }

    const appMain = iframeDoc.getElementById('app-main');
    const longCompact = createSmartInsightsSection(
      {
        hasPeriod: true,
        hasData: true,
        isActivePeriod: true,
        metrics: { activeElapsedDays: 5, totalPeriodDays: 30 },
        insufficiency: { reasons: [] },
        cards: [
          {
            id: 'long_unbroken_card',
            kind: 'warning',
            severity: 'danger',
            priority: 95,
            title: `Spike in ${unbroken}`,
            summary: `Spent ₹9,999 toward ${unbroken} exceeding expected threshold cleanly.`,
            explanation: `Detailed attribution token ${unbroken}${unbroken} proves wrap safety inside disclosure panel.`,
            action: { label: 'Review Spending Category Details', route: 'history' },
          },
        ],
      },
      {
        compact: true,
        maxCards: 2,
        idPrefix: 'dash-long',
        onAction: () => {},
        onViewAll: () => {},
      }
    );
    const emptyLong = createSmartInsightsSection(
      {
        hasPeriod: true,
        hasData: false,
        isActivePeriod: true,
        metrics: { activeElapsedDays: 1, totalPeriodDays: 30 },
        insufficiency: { reasons: [`MissingHistoryReasonToken_${unbroken}`] },
        cards: [],
      },
      {
        compact: false,
        idPrefix: 'analytics-long-empty',
      }
    );

    const dashShellGrid = iframeDoc.createElement('div');
    dashShellGrid.className = 'dashboard-grid';
    const leftPlaceholder = iframeDoc.createElement('div');
    leftPlaceholder.className = 'dashboard-col';
    const rightColWrap = iframeDoc.createElement('div');
    rightColWrap.className = 'dashboard-col';
    rightColWrap.appendChild(iframeDoc.adoptNode(longCompact));
    dashShellGrid.append(leftPlaceholder, rightColWrap);
    appMain.appendChild(dashShellGrid);
    appMain.appendChild(iframeDoc.adoptNode(emptyLong));

    appMain.querySelector('.smart-insight-why-btn')?.click();

    const waitFrame = () =>
      new Promise((resolve) => iframeWin.requestAnimationFrame(() => iframeWin.requestAnimationFrame(resolve)));

    for (const themeName of ['light', 'dark']) {
      iframeDoc.documentElement.dataset.theme = themeName;
      for (const vpWidth of [320, 768]) {
        iframe.style.width = `${vpWidth}px`;
        await waitFrame();
        const layoutWidth = iframeDoc.documentElement.clientWidth;
        assert(
          iframeDoc.documentElement.scrollWidth <= layoutWidth,
          `Long unbroken insight text (${themeName}) overflowed at ${vpWidth}px: ${iframeDoc.documentElement.scrollWidth} > ${layoutWidth}`
        );

        const whyBtn = appMain.querySelector('.smart-insight-why-btn');
        const actionBtn = appMain.querySelector('.smart-insight-action-btn');
        const whyRect = whyBtn.getBoundingClientRect();
        const actionRect = actionBtn.getBoundingClientRect();
        assert(whyRect.right <= layoutWidth + 0.5 && actionRect.right <= layoutWidth + 0.5, `Buttons overflowed at ${vpWidth}px`);
        assert(!rectsOverlap(whyRect, actionRect), `Why and Action buttons overlapped at ${vpWidth}px (${themeName})`);

        const headTitleWrap = appMain.querySelector('.smart-insights-section--compact .card-title-wrap')?.getBoundingClientRect();
        const headRight = appMain.querySelector('.smart-insights-section--compact .smart-insights-head-right')?.getBoundingClientRect();
        if (headTitleWrap && headRight) {
          assert(!rectsOverlap(headTitleWrap, headRight), `Card header title and See All controls overlapped at ${vpWidth}px (${themeName})`);
        }
      }
    }
  } finally {
    iframe.remove();
  }
});

test('smart insights phase3d: History drill-downs scope to analyzed cycle, preserve single-day ranges, and wallet_distribution filters expenses only', () => {
  if (typeof document === 'undefined') return;

  const savedBody = Array.from(document.body.childNodes);
  const host = document.createElement('div');
  host.innerHTML = `
    <div id="app" class="app-shell app-shell--sidebar">
      <aside id="app-sidebar" class="app-sidebar">
        <div class="sidebar-top">
          <div class="sidebar-brand"><div class="sidebar-brand__text"><span class="sidebar-brand__name">Budget Manager</span></div></div>
          <button id="sidebar-toggle-btn" type="button"></button>
        </div>
        <button id="sidebar-new-tx-btn" type="button"></button>
        <nav id="side-nav"></nav>
        <div id="sidebar-footer"></div>
      </aside>
      <div id="sidebar-backdrop"></div>
      <div class="app-workspace">
        <header class="app-header">
          <div class="app-header__inner">
            <div class="app-header__brand"><span class="app-header__title">Budget Manager</span></div>
            <div class="app-header__context">
              <span id="header-page-title"></span>
              <span id="header-period-chip" hidden></span>
            </div>
            <div id="header-actions" class="app-header__actions">
              <nav id="top-nav"></nav>
              <button id="header-quick-add-btn" type="button"></button>
              <div id="theme-toggle-mount"></div>
            </div>
          </div>
        </header>
        <main id="app-main"></main>
      </div>
      <nav id="bottom-nav" hidden></nav>
      <div id="modal-root"></div>
      <div id="modal-closing-layer"></div>
      <div id="toast-region"></div>
    </div>
  `;
  document.body.textContent = '';
  document.body.appendChild(host);

  let app = null;
  try {
    // 1. Unit check: resolveInsightHistoryPreset preserves explicit single-day unusual_day range and adds typeFilter:'expense' to wallet_distribution
    const singleDayPreset = resolveInsightHistoryPreset(
      { route: 'history', historyPreset: { typeFilter: 'expense', fromDate: '2026-12-05', toDate: '2026-12-05' } },
      { id: 'unusual_day_2026-12-05' },
      { hasPeriod: true, startDate: '2026-12-01', endDate: '2026-12-31' }
    );
    assertEqual(singleDayPreset.fromDate, '2026-12-05', 'Explicit single-day fromDate must be preserved');
    assertEqual(singleDayPreset.toDate, '2026-12-05', 'Explicit single-day toDate must be preserved');

    const walletPreset = resolveInsightHistoryPreset(
      { route: 'history', historyPreset: { bucketFilter: 'upi' } },
      { id: 'wallet_distribution' },
      { hasPeriod: true, startDate: '2026-11-01', endDate: '2026-11-30' }
    );
    assertEqual(walletPreset.bucketFilter, 'upi');
    assertEqual(walletPreset.typeFilter, 'expense');
    assertEqual(walletPreset.fromDate, '2026-11-01');
    assertEqual(walletPreset.toDate, '2026-11-30');

    // 2. Live integration: Closed Nov cycle vs Active Dec cycle with UPI income/transfer + Cash/UPI expenses
    let today = '2026-11-30';
    const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
    store.init();
    store.completeOnboarding({
      onboardingDate: '2026-11-01',
      cycleStartDay: 1,
      openingCashPaise: 50000,
      openingUpiPaise: 2500000,
      openingSavingsPaise: 50000,
      expectedMonthlyAllowancePaise: 200000,
      monthlySavingsTargetPaise: 0,
    });
    store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 300000, effectiveDate: '2026-11-10', note: 'Nov Mess Overrun' });
    today = '2026-12-08';
    store.syncPeriodsToDate(today);
    store.logTransaction({ type: 'income', bucket: 'upi', source: 'freelance', amountPaise: 400000, effectiveDate: '2026-12-02', note: 'Dec UPI Freelance' });
    store.logTransaction({ type: 'transfer', transferKind: 'internal', fromBucket: 'upi', toBucket: 'cash', amountPaise: 100000, effectiveDate: '2026-12-03', note: 'Dec UPI ATM' });
    store.logTransaction({ type: 'expense', bucket: 'upi', category: 'travel', amountPaise: 320000, effectiveDate: '2026-12-04', note: 'Dec UPI Flight' });
    store.logTransaction({ type: 'expense', bucket: 'cash', category: 'food_mess', amountPaise: 20000, effectiveDate: '2026-12-05', note: 'Dec Cash Snack' });

    const periods = getSortedPeriods(store.getState());
    const novKey = periods[0].periodKey;
    const decKey = periods[1].periodKey;
    const stateBefore = JSON.stringify(store.getState());

    app = mountApp({ store });

    // A) Switch Analytics to closed Nov period -> Review Spending must scope History ONLY to Nov
    app.navigate('analytics');
    const periodSel = document.getElementById('analytics-period-select');
    periodSel.value = novKey;
    periodSel.dispatchEvent(new Event('change', { bubbles: true }));
    const novBudgetBtn = document.querySelector('.smart-insight-card[data-insight-id="budget_exceeded"] .smart-insight-action-btn');
    assert(novBudgetBtn !== null, 'Closed Nov cycle must show budget_exceeded action');
    novBudgetBtn.click();
    assertEqual(document.getElementById('header-page-title').textContent, 'Transactions');
    assertEqual(document.getElementById('history-filter-period')?.value, novKey, 'Closed-cycle drill-down must select matching Nov period');
    assertEqual(document.getElementById('history-filter-from')?.value, '2026-11-01');
    assertEqual(document.getElementById('history-filter-to')?.value, '2026-11-30');
    const novRowsText = Array.from(document.querySelectorAll('.tx-row--history')).map((r) => r.textContent).join('\n');
    assert(novRowsText.includes('Nov Mess Overrun'), 'Nov History drill-down must include Nov entry');
    assert(!novRowsText.includes('Dec UPI Flight'), 'Nov History drill-down must exclude active Dec entries');

    // B) Closed-cycle wallet_distribution must set bucketFilter=upi AND typeFilter=expense AND scope dates
    app.navigate('analytics');
    const periodSelAgain = document.getElementById('analytics-period-select');
    periodSelAgain.value = decKey;
    periodSelAgain.dispatchEvent(new Event('change', { bubbles: true }));
    const decWalletBtn = document.querySelector('.smart-insight-card[data-insight-id="wallet_distribution"] .smart-insight-action-btn');
    assert(decWalletBtn !== null, 'Dec period must emit UPI-primary wallet_distribution insight');
    decWalletBtn.click();
    assertEqual(document.getElementById('history-filter-period')?.value, decKey);
    assertEqual(document.getElementById('history-filter-bucket')?.value, 'upi');
    assertEqual(document.querySelector('[data-type-filter="expense"]')?.getAttribute('aria-pressed'), 'true', 'wallet_distribution must filter Expenses only');
    const walletRowsText = Array.from(document.querySelectorAll('.tx-row--history')).map((r) => r.textContent).join('\n');
    assert(walletRowsText.includes('Dec UPI Flight'), 'Filtered UPI expenses must include Dec UPI Flight');
    assert(!walletRowsText.includes('Dec UPI Freelance'), 'wallet_distribution must exclude UPI income');
    assert(!walletRowsText.includes('Dec UPI ATM'), 'wallet_distribution must exclude UPI transfers');
    assert(!walletRowsText.includes('Dec Cash Snack'), 'wallet_distribution must exclude Cash expenses');
    assert(!walletRowsText.includes('Nov Mess Overrun'), 'Active-cycle drill-down must exclude closed Nov entries');

    // C) Dashboard active-cycle History drill-down must scope to active Dec period cleanly
    app.navigate('dashboard');
    const dashBudgetBtn = document.querySelector('.smart-insights-section--compact .smart-insight-card[data-insight-id="budget_exceeded"] .smart-insight-action-btn');
    assert(dashBudgetBtn !== null, 'Dashboard preview must render budget_exceeded action');
    dashBudgetBtn.click();
    assertEqual(document.getElementById('history-filter-period')?.value, decKey, 'Dashboard drill-down must scope History to active cycle');
    assertEqual(document.getElementById('history-filter-from')?.value, '2026-12-01');
    assertEqual(document.getElementById('history-filter-to')?.value, '2026-12-31');
    const decHistText = Array.from(document.querySelectorAll('.tx-row--history')).map((r) => r.textContent).join('\n');
    assert(decHistText.includes('Dec UPI Flight') && !decHistText.includes('Nov Mess Overrun'));

    // D) Analytics unusual_day single-day filter remains single-day without broadening to full month
    let todayOutlier = '2026-12-07';
    const dayStore = createStore({ storage: createMemoryStorage(), getToday: () => todayOutlier });
    dayStore.init();
    dayStore.completeOnboarding({
      onboardingDate: '2026-12-01',
      cycleStartDay: 1,
      openingCashPaise: 50000,
      openingUpiPaise: 2000000,
      openingSavingsPaise: 0,
      expectedMonthlyAllowancePaise: 2500000,
      monthlySavingsTargetPaise: 0,
    });
    for (let d = 1; d <= 5; d += 1) {
      dayStore.logTransaction({ type: 'expense', bucket: 'upi', category: d % 2 ? 'food_mess' : 'travel', amountPaise: 15000, effectiveDate: `2026-12-0${d}`, note: `Quiet day ${d}` });
    }
    for (const [cat, note] of [
      ['food_mess', 'Morning brunch'],
      ['travel', 'Cab fare'],
      ['shopping', 'Accessories'],
      ['entertainment', 'Cinema'],
    ]) {
      dayStore.logTransaction({ type: 'expense', bucket: 'upi', category: cat, amountPaise: 30000, effectiveDate: '2026-12-06', note });
    }
    let capturedDayPreset = null;
    const dayView = renderAnalyticsView(dayStore, {
      onNavigate: (_r, opts) => {
        capturedDayPreset = opts?.historyPreset ?? null;
      },
    });
    const dayOutlierBtn = dayView.querySelector('.smart-insight-card[data-insight-id="unusual_day_2026-12-06"] .smart-insight-action-btn');
    assert(dayOutlierBtn !== null, 'unusual_day_2026-12-06 card must render');
    dayOutlierBtn.click();
    assertEqual(capturedDayPreset?.fromDate, '2026-12-06', 'unusual_day preset must preserve single-day fromDate');
    assertEqual(capturedDayPreset?.toDate, '2026-12-06', 'unusual_day preset must preserve single-day toDate');

    assertEqual(JSON.stringify(store.getState()), stateBefore, 'History scoping actions must never mutate state');
  } finally {
    app?.destroy();
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }
});

test('smart insights phase3d: Analytics savings intents, in-page vs navbar focus management, selector optimization, and midnight visibility refresh', () => {
  if (typeof document === 'undefined') return;

  const savedBody = Array.from(document.body.childNodes);
  const host = document.createElement('div');
  host.innerHTML = `
    <div id="app" class="app-shell app-shell--sidebar">
      <aside id="app-sidebar" class="app-sidebar">
        <div class="sidebar-top">
          <div class="sidebar-brand"><div class="sidebar-brand__text"><span class="sidebar-brand__name">Budget Manager</span></div></div>
          <button id="sidebar-toggle-btn" type="button"></button>
        </div>
        <button id="sidebar-new-tx-btn" type="button"></button>
        <nav id="side-nav"></nav>
        <div id="sidebar-footer"></div>
      </aside>
      <div id="sidebar-backdrop"></div>
      <div class="app-workspace">
        <header class="app-header">
          <div class="app-header__inner">
            <div class="app-header__brand"><span class="app-header__title">Budget Manager</span></div>
            <div class="app-header__context">
              <span id="header-page-title"></span>
              <span id="header-period-chip" hidden></span>
            </div>
            <div id="header-actions" class="app-header__actions">
              <nav id="top-nav"></nav>
              <button id="header-quick-add-btn" type="button"></button>
              <div id="theme-toggle-mount"></div>
            </div>
          </div>
        </header>
        <main id="app-main"></main>
      </div>
      <nav id="bottom-nav" hidden></nav>
      <div id="modal-root"></div>
      <div id="modal-closing-layer"></div>
      <div id="toast-region"></div>
    </div>
  `;
  document.body.textContent = '';
  document.body.appendChild(host);

  let app = null;
  let currentToday = '2026-12-08';
  const origVisibilityDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState') || Object.getOwnPropertyDescriptor(document, 'visibilityState');

  try {
    // 1. Selector optimization measurement: selectDashboardViewModel drops from 3x -> 1x on render and 0x extra on local sub-card toggles
    const perfStore = createStore({ storage: createMemoryStorage(), getToday: () => currentToday });
    perfStore.init();
    perfStore.completeOnboarding({
      onboardingDate: '2026-12-01',
      cycleStartDay: 1,
      openingCashPaise: 50000,
      openingUpiPaise: 1500000,
      openingSavingsPaise: 100000,
      expectedMonthlyAllowancePaise: 500000,
      monthlySavingsTargetPaise: 150000,
    });
    perfStore.addSavingsGoal({ name: 'Desk Lamp', targetPaise: 100000 });
    perfStore.addRecurringRule({ title: 'Sub', kind: 'expense', frequency: 'monthly', startDate: '2026-12-20', amountPaise: 5000, bucket: 'upi', category: 'other' });

    let vmCalls = 0;
    const countingSelectVm = (s, td, opts) => {
      vmCalls += 1;
      return selectDashboardViewModel(s, td, opts);
    };
    const perfDash = renderDashboardView(perfStore, {
      onOpenEntryModal: () => {},
      onNavigate: () => {},
      selectViewModel: countingSelectVm,
    });
    assertEqual(vmCalls, 1, 'Initial Dashboard render must invoke selectDashboardViewModel only once');
    perfDash.querySelector('button[data-goal-action="create"]')?.click();
    perfDash.querySelector('button[data-goal-action="add"]')?.click();
    assertEqual(vmCalls, 1, 'Interactive Goals UI toggles must use focused selector and zero extra full Dashboard VM calls');

    // 2. Analytics Transfer to Savings -> opens Transfer modal cleanly + Escape restores focus cleanly; In-page nav focus -> destination h1
    const stateBeforeTransfer = JSON.stringify(perfStore.getState());
    app = mountApp({ store: perfStore });

    // Trigger in-page keyboard focus move: Dashboard "See all insights" -> focuses Analytics h1
    const viewAllBtn = document.querySelector('.smart-insights-section--compact .smart-insights-view-all-btn');
    assert(viewAllBtn !== null);
    viewAllBtn.focus();
    viewAllBtn.click();
    assertEqual(document.getElementById('header-page-title').textContent, 'Analytics & Insights');
    const analyticsH1 = document.querySelector('#app-main h1');
    assert(analyticsH1 !== null && document.activeElement === analyticsH1, 'In-page route navigation must move focus to destination primary heading');

    // Navbar navigation preserves focus on clicked nav button (no focus theft into #app-main)
    const sideDashNav = Array.from(document.querySelectorAll('#side-nav button')).find(
      (b) => b.textContent.trim() === 'Dashboard'
    );
    assert(sideDashNav !== null, 'Expected Dashboard sidebar nav button');
    sideDashNav.focus();
    sideDashNav.click();
    assertEqual(document.getElementById('header-page-title').textContent, 'Dashboard');
    assertEqual(document.activeElement, sideDashNav, 'Navbar navigation must keep focus on the nav button');

    // Navigate back via Analytics and click Transfer to Savings -> opens Transfer modal on Dashboard without mutations
    app.navigate('analytics');
    const analyticsTransferBtn = document.querySelector('.smart-insight-card[data-insight-id="suggestion_meet_savings_target"] .smart-insight-action-btn');
    assert(analyticsTransferBtn !== null, 'Analytics must render suggestion_meet_savings_target action');
    analyticsTransferBtn.focus();
    analyticsTransferBtn.click();
    assertEqual(document.getElementById('header-page-title').textContent, 'Dashboard');
    const modal = document.querySelector('#modal-root .modal-card');
    assert(modal !== null, 'Analytics Transfer to Savings must open Entry Modal on Dashboard');
    const transferTab = Array.from(modal.querySelectorAll('[role="tab"]')).find((t) => t.textContent.trim() === 'Transfer');
    assertEqual(transferTab?.getAttribute('aria-selected'), 'true');
    assertEqual(JSON.stringify(perfStore.getState()), stateBeforeTransfer, 'Transfer intent must not mutate financial state');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assertEqual(document.querySelector('#modal-root .modal-card'), null);
    assertEqual(
      document.activeElement,
      document.querySelector('.quick-action[data-quick-action="transfer"]'),
      'Escape from Analytics-opened Transfer modal must restore focus to connected Dashboard Transfer control'
    );

    // 3. Midnight refresh on visibilitychange when getToday() advances (and stops after destroy())
    assert(document.querySelector('.dashboard-welcome__sub')?.textContent !== undefined);
    assert(document.querySelector('.smart-insights-head-right')?.textContent.includes('Day 8 of 31'));

    let visState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visState,
    });

    // Same day -> must NOT break or needlessly reset Transfer focus
    document.dispatchEvent(new Event('visibilitychange'));
    assert(document.querySelector('.smart-insights-head-right')?.textContent.includes('Day 8 of 31'));

    // Hidden state past midnight -> ignored until visible
    currentToday = '2026-12-09';
    visState = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    assert(document.querySelector('.smart-insights-head-right')?.textContent.includes('Day 8 of 31'));

    // Visible state past midnight -> refreshes Dashboard elapsed days without mutating store
    visState = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    assert(
      document.querySelector('.smart-insights-head-right')?.textContent.includes('Day 9 of 31'),
      'Midnight visibilitychange must refresh Dashboard active-day Smart Insights'
    );
    assertEqual(JSON.stringify(perfStore.getState()), stateBeforeTransfer, 'Midnight refresh must not mutate financial state');

    app.destroy();
    app = null;

    // Post-destroy visibilitychange must not re-render or throw
    currentToday = '2026-12-10';
    document.dispatchEvent(new Event('visibilitychange'));
    assert(
      document.querySelector('.smart-insights-head-right')?.textContent.includes('Day 9 of 31'),
      'Destroyed app must remove visibilitychange listener'
    );

    // 4. Analytics Allocate to Goal -> focuses incomplete goal + Add button cleanly without mutating goals
    const goalStore = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-08' });
    goalStore.init();
    goalStore.completeOnboarding({
      onboardingDate: '2026-12-01',
      cycleStartDay: 1,
      openingCashPaise: 50000,
      openingUpiPaise: 500000,
      openingSavingsPaise: 250000,
      expectedMonthlyAllowancePaise: 0,
      monthlySavingsTargetPaise: 0,
    });
    const completedGoal = goalStore.addSavingsGoal({ name: 'Headphones', targetPaise: 50000 });
    goalStore.contributeToGoal({ goalId: completedGoal.id, amountPaise: 50000, source: 'savings', effectiveDate: '2026-12-02' });
    goalStore.addSavingsGoal({ name: 'Emergency Tablet', targetPaise: 200000 });

    const goalStateBefore = JSON.stringify(goalStore.getState());
    app = mountApp({ store: goalStore });
    app.navigate('analytics');
    const analyticsGoalBtn = document.querySelector('.smart-insight-card[data-insight-id="suggestion_allocate_goal"] .smart-insight-action-btn');
    assert(analyticsGoalBtn !== null, 'Analytics must render suggestion_allocate_goal action');
    analyticsGoalBtn.focus();
    analyticsGoalBtn.click();
    assertEqual(document.getElementById('header-page-title').textContent, 'Dashboard');
    assertEqual(document.activeElement?.dataset?.goalAction, 'add', 'Analytics Allocate to Goal must focus existing goal Add control');
    assertEqual(document.activeElement?.dataset?.goalIncomplete, 'true', 'Analytics Allocate to Goal must focus incomplete goal control');
    assertEqual(JSON.stringify(goalStore.getState()), goalStateBefore, 'Allocate to Goal intent must never auto-allocate savings');

    // Verify Settings (no h1) focuses h2/card-title fallback cleanly on in-page click
    app.navigate('dashboard');
    const recManageBtn = document.querySelector('.recurring-card .link-btn');
    assert(recManageBtn !== null);
    recManageBtn.focus();
    recManageBtn.click();
    assertEqual(document.getElementById('header-page-title').textContent, 'Settings');
    assert(
      document.activeElement !== document.body && document.getElementById('app-main')?.contains(document.activeElement),
      'In-page navigation to Settings must focus fallback heading/container inside #app-main'
    );
  } finally {
    if (origVisibilityDesc) {
      Object.defineProperty(document, 'visibilityState', origVisibilityDesc);
    } else {
      delete document.visibilityState;
    }
    app?.destroy();
    document.body.textContent = '';
    for (const node of savedBody) document.body.appendChild(node);
  }
});

// --- Phase 4B-1: Reliable JSON Backup Export Regression Tests ---
test('phase4b1 backup export store: generates valid compatible JSON despite QuotaExceededError, CONCURRENT_STORAGE_WRITE, or storage lock, while surfacing genuine JSON errors', async () => {
  const today = '2026-12-26';

  // 1. Successful export updates lastBackupAt cleanly & round-trips with full compatibility
  const backingOk = createMemoryStorage();
  const okStore = createStore({ storage: backingOk, getToday: () => today });
  okStore.init();
  okStore.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 200000,
    openingSavingsPaise: 100000,
  });
  okStore.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 25000,
    effectiveDate: '2026-12-10',
    note: 'Lunch thali',
  });
  okStore.addSavingsGoal({ name: 'Laptop Fund', targetPaise: 500000 });
  okStore.addRecurringRule({
    title: 'Internet Plan',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-01',
    amountPaise: 79900,
    bucket: 'upi',
    category: 'utilities_recharge',
  });

  let okMetaErr = null;
  const okJson = okStore.exportBackup({
    onMetadataError: (err) => {
      okMetaErr = err;
    },
  });
  assertEqual(okMetaErr, null, 'Healthy export must not report metadata error');
  assert(okStore.getState().lastBackupAt !== null, 'Healthy export must persist lastBackupAt');
  const parsedOk = parseAndValidateBackup(okJson, { today });
  assertEqual(parsedOk.schemaVersion, SCHEMA_VERSION);
  assertEqual(parsedOk.lastBackupAt, okStore.getState().lastBackupAt);
  const previewOk = previewBackupJSON(okJson, { today });
  assertEqual(previewOk.balances.upi, 175000);
  assertEqual(previewOk.goalCount, 1);
  assertEqual(previewOk.recurringRuleCount, 1);

  // 2. QuotaExceededError during lastBackupAt update still returns valid restorable JSON without corrupting storage
  const quotaBacking = createMemoryStorage();
  let failSetQuota = false;
  const quotaStorage = {
    get length() { return quotaBacking.length; },
    clear() { quotaBacking.clear(); },
    key(i) { return quotaBacking.key(i); },
    getItem(k) { return quotaBacking.getItem(k); },
    removeItem(k) { quotaBacking.removeItem(k); },
    setItem(k, v) {
      if (failSetQuota && k === STORAGE_KEYS.PRIMARY) {
        throw new DOMException('Simulated QuotaExceededError', 'QuotaExceededError');
      }
      quotaBacking.setItem(k, v);
    },
  };
  const qStore = createStore({ storage: quotaStorage, getToday: () => today });
  qStore.init();
  qStore.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 40000,
    openingUpiPaise: 150000,
  });
  qStore.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'travel',
    amountPaise: 15000,
    effectiveDate: '2026-12-05',
    note: 'Metro card',
  });
  const primaryBeforeQuota = quotaBacking.getItem(STORAGE_KEYS.PRIMARY);
  assertEqual(qStore.getState().lastBackupAt, null);

  failSetQuota = true;
  let quotaErr = null;
  const quotaFallbackJson = qStore.exportBackup({
    onMetadataError: (err) => {
      quotaErr = err;
    },
  });
  failSetQuota = false;

  assert(quotaErr !== null && quotaErr.name === 'QuotaExceededError', 'Quota failure must be surfaced via onMetadataError');
  assertEqual(qStore.getState().lastBackupAt, null, 'Failed metadata save must leave lastBackupAt unchanged');
  assertEqual(quotaBacking.getItem(STORAGE_KEYS.PRIMARY), primaryBeforeQuota, 'PRIMARY storage must remain unchanged on quota failure');
  const validatedQuotaBackup = parseAndValidateBackup(quotaFallbackJson, { today });
  assertEqual(validatedQuotaBackup.schemaVersion, SCHEMA_VERSION);

  const restoredFromQuota = createStore({ storage: createMemoryStorage(), getToday: () => today });
  restoredFromQuota.init();
  await restoredFromQuota.restoreCompleteBackup(quotaFallbackJson);
  assertEqual(restoredFromQuota.getBalances().cash, 25000);
  assertEqual(restoredFromQuota.getBalances().upi, 150000);
  assertEqual(restoredFromQuota.getState().ledger.length, 3);

  // 3. CONCURRENT_STORAGE_WRITE during lastBackupAt update still returns valid JSON and preserves concurrent external data
  const raceBacking = createMemoryStorage();
  const writerTab = createStore({ storage: raceBacking, getToday: () => today });
  writerTab.init();
  writerTab.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 30000,
    openingUpiPaise: 90000,
  });

  writerTab.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'academics',
    amountPaise: 10000,
    effectiveDate: '2026-12-12',
    note: 'Concurrent Tab B note',
  });
  const newerExternalRaw = raceBacking.getItem(STORAGE_KEYS.PRIMARY);

  // Separate backing where initial sync read sees initial state and pre-write check sees newerExternalRaw
  const splitRaceBacking = createMemoryStorage();
  const splitSeed = createStore({ storage: splitRaceBacking, getToday: () => today });
  splitSeed.init();
  splitSeed.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 30000,
    openingUpiPaise: 90000,
  });
  let interceptPrimaryGets = false;
  let splitGetCalls = 0;
  const splitRaceStorage = {
    get length() { return splitRaceBacking.length; },
    clear() { splitRaceBacking.clear(); },
    key(i) { return splitRaceBacking.key(i); },
    getItem(k) {
      if (k === STORAGE_KEYS.PRIMARY && interceptPrimaryGets) {
        splitGetCalls += 1;
        if (splitGetCalls >= 2) {
          splitRaceBacking.setItem(STORAGE_KEYS.PRIMARY, newerExternalRaw);
        }
      }
      return splitRaceBacking.getItem(k);
    },
    setItem(k, v) { splitRaceBacking.setItem(k, v); },
    removeItem(k) { splitRaceBacking.removeItem(k); },
  };
  const conflictTab = createStore({ storage: splitRaceStorage, getToday: () => today });
  conflictTab.init();

  interceptPrimaryGets = true;
  let conflictErr = null;
  const conflictBackupJson = conflictTab.exportBackup({
    onMetadataError: (err) => {
      conflictErr = err;
    },
  });
  interceptPrimaryGets = false;

  assert(conflictErr && conflictErr.code === 'CONCURRENT_STORAGE_WRITE', 'Concurrent write must trigger CONCURRENT_STORAGE_WRITE on metadata update');
  assertEqual(splitRaceBacking.getItem(STORAGE_KEYS.PRIMARY), newerExternalRaw, 'External newer storage must never be overwritten');
  assertEqual(conflictTab.getState().lastBackupAt, null, 'Conflicted tab lastBackupAt must stay unchanged');
  const parsedConflict = parseAndValidateBackup(conflictBackupJson, { today });
  assertEqual(parsedConflict.schemaVersion, SCHEMA_VERSION);
  assertEqual(computeBucketBalances(parsedConflict.ledger).upi, 90000, 'Fallback JSON must represent consistent calling-tab snapshot');

  // 4. Quarantined storage preserves raw PRIMARY and notifies onMetadataError without overwriting
  const qRawBacking = createMemoryStorage();
  qRawBacking.setItem(STORAGE_KEYS.PRIMARY, '{corrupt json');
  const qRawStore = createStore({ storage: qRawBacking, getToday: () => today });
  qRawStore.init();
  let quarantinedMetaErr = null;
  const qExported = qRawStore.exportBackup({
    onMetadataError: (err) => {
      quarantinedMetaErr = err;
    },
  });
  assert(quarantinedMetaErr !== null && /quarantined/i.test(quarantinedMetaErr.message), 'Quarantined store export must notify onMetadataError');
  assertEqual(qRawBacking.getItem(STORAGE_KEYS.PRIMARY), '{corrupt json', 'Quarantined export must never overwrite corrupt PRIMARY');
  assertEqual(JSON.parse(qExported).schemaVersion, SCHEMA_VERSION);

  // 5. Genuine JSON serialization error is never swallowed as a metadata error
  const origStringify = JSON.stringify;
  let jsonMetaErr = null;
  JSON.stringify = (value, ...rest) => {
    if (value && typeof value === 'object' && value.schemaVersion === SCHEMA_VERSION) {
      throw new Error('Simulated serialization failure');
    }
    return origStringify.call(JSON, value, ...rest);
  };
  try {
    assertThrows(
      () =>
        okStore.exportBackup({
          onMetadataError: (err) => {
            jsonMetaErr = err;
          },
        }),
      'Genuine JSON serialization error must propagate'
    );
    assertEqual(jsonMetaErr, null, 'Serialization error must fail before metadata reporting');
  } finally {
    JSON.stringify = origStringify;
  }
});

test('phase4b1 backup export UI: Settings Export JSON downloads valid JSON cleanly on success, QuotaExceededError, and CONCURRENT_STORAGE_WRITE, and catches genuine export/download failures', async () => {
  if (typeof document === 'undefined') return;

  const today = '2026-12-26';
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  const origAnchorClick = HTMLAnchorElement.prototype.click;

  const capturedDownloads = [];
  let failObjectUrl = false;
  let unhandledErrors = 0;
  const onWindowError = () => { unhandledErrors += 1; };
  const onUnhandledRejection = () => { unhandledErrors += 1; };
  window.addEventListener('error', onWindowError);
  window.addEventListener('unhandledrejection', onUnhandledRejection);

  URL.createObjectURL = (blob) => {
    if (failObjectUrl) {
      throw new Error('Simulated Blob URL failure');
    }
    const record = { blob, url: `blob:p4b1-${capturedDownloads.length}`, filename: '' };
    capturedDownloads.push(record);
    return record.url;
  };
  URL.revokeObjectURL = () => {};
  HTMLAnchorElement.prototype.click = function () {
    const latest = capturedDownloads[capturedDownloads.length - 1];
    if (latest) latest.filename = this.download;
  };

  const backing = createMemoryStorage();
  let failQuotaWrite = false;
  let simulateConcurrentConflict = false;
  let externalTabRaw = null;
  let readCycleCount = 0;

  const controlledStorage = {
    get length() { return backing.length; },
    clear() { backing.clear(); },
    key(i) { return backing.key(i); },
    getItem(k) {
      if (k === STORAGE_KEYS.PRIMARY && simulateConcurrentConflict) {
        readCycleCount += 1;
        if (readCycleCount === 2 && externalTabRaw) {
          backing.setItem(STORAGE_KEYS.PRIMARY, externalTabRaw);
        }
      }
      return backing.getItem(k);
    },
    setItem(k, v) {
      if (failQuotaWrite && k === STORAGE_KEYS.PRIMARY) {
        throw new DOMException('QuotaExceededError: storage full', 'QuotaExceededError');
      }
      backing.setItem(k, v);
    },
    removeItem(k) { backing.removeItem(k); },
  };

  const store = createStore({ storage: controlledStorage, getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 60000,
    openingUpiPaise: 180000,
  });
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'groceries',
    amountPaise: 30000,
    effectiveDate: '2026-12-15',
    note: 'Supermarket run',
  });

  // Prepare an external newer snapshot written in another tab for the conflict scenario
  const otherTabBacking = createMemoryStorage();
  otherTabBacking.setItem(STORAGE_KEYS.PRIMARY, backing.getItem(STORAGE_KEYS.PRIMARY));
  const otherTabStore = createStore({ storage: otherTabBacking, getToday: () => today });
  otherTabStore.init();
  otherTabStore.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'travel',
    amountPaise: 5000,
    effectiveDate: '2026-12-20',
    note: 'Other tab bus ticket',
  });
  externalTabRaw = otherTabBacking.getItem(STORAGE_KEYS.PRIMARY);

  const { app, cleanup } = mountUiTestHarness(store);
  try {
    app.navigate('settings');
    const getExportBtn = () =>
      Array.from(document.querySelectorAll('.settings-card button')).find((b) =>
        b.textContent.includes('Export JSON')
      );

    // 1. QuotaExceededError on timestamp update still downloads valid JSON and shows warning feedback
    failQuotaWrite = true;
    getExportBtn().click();
    assertEqual(capturedDownloads.length, 1, 'Quota error must still trigger backup download');
    assertEqual(capturedDownloads[0].filename, `budget-manager-backup-${today}.json`);
    const quotaText = await capturedDownloads[0].blob.text();
    const quotaParsed = parseAndValidateBackup(quotaText, { today });
    assertEqual(computeBucketBalances(quotaParsed.ledger).upi, 150000);
    assertEqual(store.getState().lastBackupAt, null, 'lastBackupAt must remain null after failed quota write');

    const quotaWarnBanner = document.querySelector('.settings-card .confirm-box[role="status"]');
    assert(quotaWarnBanner && !quotaWarnBanner.hidden && /downloaded/i.test(quotaWarnBanner.textContent), 'Inline warning must appear when timestamp write fails under quota');
    assert(document.querySelector('.toast--warning'), 'Warning toast must appear when timestamp update fails');
    const quotaErrBanner = Array.from(document.querySelectorAll('.settings-card .form-error[role="alert"]')).find((el) => !el.hidden);
    assertEqual(quotaErrBanner, undefined, 'No error alert should appear on non-fatal metadata warning');
    failQuotaWrite = false;

    // 2. CONCURRENT_STORAGE_WRITE after external sync re-renders Settings still downloads JSON and shows conflict warning
    // Step A: simulate Tab B already wrote newer data before Export JSON click, then Tab C races mid-commit
    backing.setItem(STORAGE_KEYS.PRIMARY, externalTabRaw);
    const syncedPlusMoreBacking = createMemoryStorage();
    syncedPlusMoreBacking.setItem(STORAGE_KEYS.PRIMARY, externalTabRaw);
    const thirdWriter = createStore({ storage: syncedPlusMoreBacking, getToday: () => today });
    thirdWriter.init();
    thirdWriter.logTransaction({
      type: 'income',
      bucket: 'upi',
      source: 'freelance',
      amountPaise: 50000,
      effectiveDate: '2026-12-21',
      note: 'Third write',
    });
    const finalExternalRaw = syncedPlusMoreBacking.getItem(STORAGE_KEYS.PRIMARY);

    externalTabRaw = finalExternalRaw;
    readCycleCount = 0;
    simulateConcurrentConflict = true;
    getExportBtn().click();
    simulateConcurrentConflict = false;

    assertEqual(capturedDownloads.length, 2, 'Concurrent write conflict must still trigger valid backup download');
    const conflictText = await capturedDownloads[1].blob.text();
    const conflictRestored = createStore({ storage: createMemoryStorage(), getToday: () => today });
    conflictRestored.init();
    await conflictRestored.restoreCompleteBackup(conflictText);
    assertEqual(conflictRestored.getBalances().upi, 150000);
    assertEqual(backing.getItem(STORAGE_KEYS.PRIMARY), finalExternalRaw, 'Conflicted export must preserve external tab storage');

    const conflictWarnBanner = document.querySelector('.settings-card .confirm-box[role="status"]');
    assert(
      conflictWarnBanner && !conflictWarnBanner.hidden && /another tab modified/i.test(conflictWarnBanner.textContent),
      'Conflict warning must render in live re-rendered Settings view'
    );

    // 3. Normal healthy export clears warning, updates lastBackupAt, downloads valid JSON, and shows success toast
    document.getElementById('toast-region').textContent = '';
    getExportBtn().click();
    assertEqual(capturedDownloads.length, 3, 'Healthy click must download backup JSON');
    const healthyText = await capturedDownloads[2].blob.text();
    const healthyParsed = parseAndValidateBackup(healthyText, { today });
    assert(healthyParsed.lastBackupAt !== null && store.getState().lastBackupAt === healthyParsed.lastBackupAt);
    assert(document.body.textContent.includes('Last JSON backup:'), 'Settings UI must display Last JSON backup timestamp');
    assertEqual(document.querySelector('.settings-card .confirm-box[role="status"]')?.hidden, true, 'Warning banner must clear on healthy export');
    assert(document.querySelector('.toast--success'), 'Healthy export must show success toast');

    // 4. Genuine download failure (downloadBlob throws) is caught and surfaced gracefully
    document.getElementById('toast-region').textContent = '';
    failObjectUrl = true;
    getExportBtn().click();
    failObjectUrl = false;
    const downloadErrEl = Array.from(document.querySelectorAll('.settings-card .form-error[role="alert"]')).find(
      (el) => !el.hidden && /Backup export failed/i.test(el.textContent)
    );
    assert(downloadErrEl, 'Download failure must display inline form-error alert');
    assert(document.querySelector('.toast--danger'), 'Download failure must show danger toast');

    // 5. Genuine JSON generation failure (store.exportBackup throws) is caught gracefully in UI
    document.getElementById('toast-region').textContent = '';
    const origExportBackup = store.exportBackup;
    store.exportBackup = () => {
      throw new Error('Simulated JSON serialization failure');
    };
    try {
      getExportBtn().click();
      const jsonErrEl = Array.from(document.querySelectorAll('.settings-card .form-error[role="alert"]')).find(
        (el) => !el.hidden && /Simulated JSON serialization failure/i.test(el.textContent)
      );
      assert(jsonErrEl, 'JSON serialization error must display inline form-error alert');
      assert(document.querySelector('.toast--danger'), 'JSON serialization error must show danger toast');
    } finally {
      store.exportBackup = origExportBackup;
    }

    assertEqual(unhandledErrors, 0, 'No unhandled UI errors or rejections may occur across export scenarios');
  } finally {
    window.removeEventListener('error', onWindowError);
    window.removeEventListener('unhandledrejection', onUnhandledRejection);
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    HTMLAnchorElement.prototype.click = origAnchorClick;
    cleanup();
  }
});

// --- Phase 4B-2: Savings Goal and Ledger Consistency (H3) Regression Tests ---
test('phase4b2 goal consistency: delete and reduce goal-linked save transfers across unallocated buffer and zero-buffer states', () => {
  const today = '2026-12-27';

  // 1. With unallocated Savings buffer: reducing/deleting linked save transfer must update goal.savedPaise without consuming unrelated Savings
  const bufStore = createStore({ storage: createMemoryStorage(), getToday: () => today });
  bufStore.init();
  bufStore.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 40000,
    openingUpiPaise: 120000,
    openingSavingsPaise: 50000,
    protectedReservePaise: 10000,
  });

  const laptopGoal = bufStore.addSavingsGoal({ name: 'Laptop', targetPaise: 150000 });
  const contribRes = bufStore.contributeToGoal({
    goalId: laptopGoal.id,
    amountPaise: 50000,
    source: 'upi',
    effectiveDate: '2026-12-10',
  });
  assertEqual(contribRes.transferEntry.goalId, laptopGoal.id, 'Goal contribution transfer must record goalId');
  assertEqual(bufStore.getState().savingsGoals[0].savedPaise, 50000);
  assertEqual(bufStore.getBalances().savings, 100000);
  assertEqual(selectSavingsGoalsViewModel(bufStore.getState()).unallocatedSavingsPaise, 50000);

  // Reduce contribution ₹500 -> ₹200 via History editEntry
  const editedSave = bufStore.editEntry(contribRes.transferEntry.id, { amountPaise: 20000 });
  assertEqual(editedSave.goalId, laptopGoal.id);
  assertEqual(bufStore.getBalances().savings, 70000);
  assertEqual(bufStore.getBalances().upi, 100000);
  assertEqual(bufStore.getState().savingsGoals[0].savedPaise, 20000, 'Reducing linked save must reduce goal.savedPaise by exact delta');
  assertEqual(selectSavingsGoalsViewModel(bufStore.getState()).unallocatedSavingsPaise, 50000, 'Unallocated Savings buffer must stay untouched');

  // Leftover surplus move attaches goalId to each transfer entry and deleting one adjusts goal.savedPaise atomically
  const moveRes = bufStore.moveLeftoverToGoal({
    goalId: laptopGoal.id,
    upiAmountPaise: 25000,
    cashAmountPaise: 15000,
    effectiveDate: '2026-12-15',
  });
  assertEqual(moveRes.entries.length, 2);
  assert(moveRes.entries.every((e) => e.goalId === laptopGoal.id), 'Each leftover surplus transfer must link goalId');
  assertEqual(bufStore.getState().savingsGoals[0].savedPaise, 60000);

  const upiLeftoverEntry = moveRes.entries.find((e) => e.fromBucket === 'upi');
  bufStore.deleteEntry(upiLeftoverEntry.id);
  assertEqual(bufStore.getState().savingsGoals[0].savedPaise, 35000, 'Deleting leftover save transfer must deduct from goal.savedPaise');
  assertEqual(bufStore.getBalances().savings, 85000);
  assertEqual(selectSavingsGoalsViewModel(bufStore.getState()).unallocatedSavingsPaise, 50000);

  // Delete remaining contribution ₹200
  bufStore.deleteEntry(contribRes.transferEntry.id);
  assertEqual(bufStore.getState().savingsGoals[0].savedPaise, 15000);
  assertEqual(bufStore.getBalances().savings, 65000);
  assertEqual(selectSavingsGoalsViewModel(bufStore.getState()).unallocatedSavingsPaise, 50000);

  // 2. With zero unallocated Savings: reducing or deleting linked save transfer must succeed instead of hitting aggregate lockout
  const zeroBufStore = createStore({ storage: createMemoryStorage(), getToday: () => today });
  zeroBufStore.init();
  zeroBufStore.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 0,
    openingUpiPaise: 100000,
    openingSavingsPaise: 0,
  });
  const emergencyGoal = zeroBufStore.addSavingsGoal({ name: 'Emergency', targetPaise: 80000 });
  const cZero = zeroBufStore.contributeToGoal({
    goalId: emergencyGoal.id,
    amountPaise: 40000,
    source: 'upi',
    effectiveDate: '2026-12-12',
  });
  assertEqual(cZero.transferEntry.goalId, emergencyGoal.id);

  zeroBufStore.editEntry(cZero.transferEntry.id, { amountPaise: 15000 });
  assertEqual(zeroBufStore.getBalances().savings, 15000);
  assertEqual(zeroBufStore.getState().savingsGoals[0].savedPaise, 15000);

  zeroBufStore.deleteEntry(cZero.transferEntry.id);
  assertEqual(zeroBufStore.getBalances().savings, 0);
  assertEqual(zeroBufStore.getState().savingsGoals[0].savedPaise, 0);
});

test('phase4b2 goal consistency: delete, reduce, and over-increase goal-linked withdraw_savings transfers', () => {
  const today = '2026-12-27';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 20000,
    openingUpiPaise: 100000,
    openingSavingsPaise: 50000,
  });

  const tripGoal = store.addSavingsGoal({ name: 'College Trip', targetPaise: 100000 });
  store.contributeToGoal({
    goalId: tripGoal.id,
    amountPaise: 60000,
    source: 'upi',
    effectiveDate: '2026-12-05',
  });
  // Total Savings: ₹1,100 (₹600 in Trip + ₹500 unallocated)
  const wdrRes = store.withdrawFromGoal({
    goalId: tripGoal.id,
    amountPaise: 20000,
    destination: 'cash',
    effectiveDate: '2026-12-10',
  });
  assertEqual(wdrRes.transferEntry.goalId, tripGoal.id, 'Goal withdrawal transfer must record goalId');
  assertEqual(store.getState().savingsGoals[0].savedPaise, 40000);
  assertEqual(store.getBalances().savings, 90000);
  assertEqual(selectSavingsGoalsViewModel(store.getState()).unallocatedSavingsPaise, 50000);

  // Reduce withdrawal ₹200 -> ₹50: restores ₹150 to both Savings wallet and Trip goal
  store.editEntry(wdrRes.transferEntry.id, { amountPaise: 5000 });
  assertEqual(store.getBalances().savings, 105000);
  assertEqual(store.getBalances().cash, 25000);
  assertEqual(store.getState().savingsGoals[0].savedPaise, 55000);
  assertEqual(selectSavingsGoalsViewModel(store.getState()).unallocatedSavingsPaise, 50000);

  // Increase withdrawal within goal funds ₹50 -> ₹250: deducts extra ₹200 from Trip goal & Savings
  store.editEntry(wdrRes.transferEntry.id, { amountPaise: 25000 });
  assertEqual(store.getBalances().savings, 85000);
  assertEqual(store.getState().savingsGoals[0].savedPaise, 35000);
  assertEqual(selectSavingsGoalsViewModel(store.getState()).unallocatedSavingsPaise, 50000);

  // Increasing linked withdrawal beyond Trip's funded amount (₹250 -> ₹700, even though total Savings is ₹850) must reject cleanly!
  assertThrows(
    () => store.editEntry(wdrRes.transferEntry.id, { amountPaise: 70000 }),
    'Increasing goal withdrawal beyond available goal savedPaise must fail cleanly'
  );

  // Deleting linked withdrawal restores exact ₹250 back to Trip goal
  store.deleteEntry(wdrRes.transferEntry.id);
  assertEqual(store.getBalances().savings, 110000);
  assertEqual(store.getBalances().cash, 20000);
  assertEqual(store.getState().savingsGoals[0].savedPaise, 60000);
  assertEqual(selectSavingsGoalsViewModel(store.getState()).unallocatedSavingsPaise, 50000);
});

test('phase4b2 goal consistency: reclassify linked transfers (internal / direction swap) and isolate duplicates & manual inputs', () => {
  const today = '2026-12-27';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 30000,
    openingUpiPaise: 150000,
    openingSavingsPaise: 40000,
  });

  const phoneGoal = store.addSavingsGoal({ name: 'Phone Upgrade', targetPaise: 100000 });
  const c1 = store.contributeToGoal({
    goalId: phoneGoal.id,
    amountPaise: 50000,
    source: 'upi',
    effectiveDate: '2026-12-04',
  });
  const c2 = store.contributeToGoal({
    goalId: phoneGoal.id,
    amountPaise: 30000,
    source: 'upi',
    effectiveDate: '2026-12-06',
  });
  const w1 = store.withdrawFromGoal({
    goalId: phoneGoal.id,
    amountPaise: 10000,
    destination: 'cash',
    effectiveDate: '2026-12-08',
  });
  // Phone savedPaise = 500 + 300 - 100 = ₹700 (70000); total Savings = 400 + 700 = ₹1,100 (110000); unallocated = ₹400
  assertEqual(store.getState().savingsGoals[0].savedPaise, 70000);

  // 1. Reclassify linked 'save' (c1: upi->savings) to 'internal' (upi->cash): clears goalId & decrements goal by ₹500
  const reclassifiedInternal = store.editEntry(c1.transferEntry.id, {
    fromBucket: 'upi',
    toBucket: 'cash',
    amountPaise: 50000,
  });
  assertEqual(reclassifiedInternal.transferKind, 'internal');
  assertEqual(
    reclassifiedInternal.goalId === undefined || reclassifiedInternal.goalId === null,
    true,
    'Reclassifying linked save as internal must strip goalId'
  );
  assertEqual(store.getState().savingsGoals[0].savedPaise, 20000);
  assertEqual(store.getBalances().savings, 60000);
  assertEqual(selectSavingsGoalsViewModel(store.getState()).unallocatedSavingsPaise, 40000);

  // 2. Reclassify linked 'withdraw_savings' (w1: savings->cash) to 'internal' (upi->cash): clears goalId & restores ₹100 to goal
  const wdrAsInternal = store.editEntry(w1.transferEntry.id, {
    fromBucket: 'upi',
    toBucket: 'cash',
    amountPaise: 10000,
  });
  assertEqual(wdrAsInternal.transferKind, 'internal');
  assertEqual(
    wdrAsInternal.goalId === undefined || wdrAsInternal.goalId === null,
    true,
    'Reclassifying linked withdraw_savings as internal must strip goalId'
  );
  assertEqual(store.getState().savingsGoals[0].savedPaise, 30000);
  assertEqual(store.getBalances().savings, 70000);

  // 3. Flip save -> withdraw_savings (c2: ₹300 upi->savings -> ₹150 savings->cash): delta = -₹450 -> rejected (< ₹0) when goal has only ₹300; valid for ₹100 (delta -₹400? still <0), valid if goal has extra funds
  store.contributeToGoal({
    goalId: phoneGoal.id,
    amountPaise: 25000,
    source: 'savings',
    effectiveDate: '2026-12-09',
  });
  // Phone savedPaise = 55000 (₹550); unallocated = 15000 (₹150)
  const flipped = store.editEntry(c2.transferEntry.id, {
    fromBucket: 'savings',
    toBucket: 'upi',
    amountPaise: 10000,
  });
  // Changed from +30000 save to -10000 withdraw_savings => net -40000 on Phone goal & Savings
  assertEqual(flipped.transferKind, 'withdraw_savings');
  assertEqual(flipped.goalId, phoneGoal.id);
  assertEqual(store.getState().savingsGoals[0].savedPaise, 15000);
  assertEqual(store.getBalances().savings, 30000);

  // 4. Duplicating a linked transfer never copies goalId and never mutates goal.savedPaise
  const linkedSaveForDup = store.contributeToGoal({
    goalId: phoneGoal.id,
    amountPaise: 20000,
    source: 'upi',
    effectiveDate: '2026-12-12',
  }).transferEntry;
  const dupDraft = buildDuplicateEntryDraft(linkedSaveForDup, { state: store.getState(), today });
  assertEqual(Object.prototype.hasOwnProperty.call(dupDraft, 'goalId'), false, 'Duplicate draft must omit goalId');

  const savedBeforeDup = store.getState().savingsGoals[0].savedPaise;
  const dupCreated = store.logTransaction({
    ...dupDraft,
    goalId: phoneGoal.id, // even a caller attempting to inject goalId must have it stripped
  });
  assertEqual(
    Object.prototype.hasOwnProperty.call(dupCreated.entry, 'goalId'),
    false,
    'Standard logTransaction must strip goalId so manual/duplicate transfers remain unlinked'
  );
  assertEqual(store.getState().savingsGoals[0].savedPaise, savedBeforeDup, 'Duplicating a linked transfer must not change goal.savedPaise');

  const dupWdrDraft = buildDuplicateEntryDraft(flipped, { state: store.getState(), today });
  assertEqual(Object.prototype.hasOwnProperty.call(dupWdrDraft, 'goalId'), false, 'Duplicate withdraw_savings draft must omit goalId');
});

test('phase4b2 goal consistency: partial goal withdrawal guards and atomic rollback on every rejected mutation', () => {
  const backing = createMemoryStorage();
  let failPrimarySave = false;
  const guardedStorage = {
    get length() { return backing.length; },
    clear() { backing.clear(); },
    key(i) { return backing.key(i); },
    getItem(k) { return backing.getItem(k); },
    removeItem(k) { backing.removeItem(k); },
    setItem(k, v) {
      if (failPrimarySave && k === STORAGE_KEYS.PRIMARY) {
        throw new DOMException('Simulated QuotaExceededError', 'QuotaExceededError');
      }
      backing.setItem(k, v);
    },
  };

  const today = '2026-12-27';
  const store = createStore({ storage: guardedStorage, getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 200000,
    openingSavingsPaise: 10000,
  });

  const phoneGoal = store.addSavingsGoal({ name: 'Headphones', targetPaise: 80000 });
  const c1 = store.contributeToGoal({
    goalId: phoneGoal.id,
    amountPaise: 60000,
    source: 'upi',
    effectiveDate: '2026-12-05',
  }).transferEntry;
  // Partially withdraw ₹250 from Headphones to Cash, leaving ₹350 (35000) in Headphones
  const wPartial = store.withdrawFromGoal({
    goalId: phoneGoal.id,
    amountPaise: 25000,
    destination: 'cash',
    effectiveDate: '2026-12-10',
  }).transferEntry;

  const assertAtomicUnchanged = (label, fn) => {
    const snapLedger = JSON.stringify(store.getState().ledger);
    const snapGoals = JSON.stringify(store.getState().savingsGoals);
    const snapBalances = JSON.stringify(store.getBalances());
    const snapProgress = JSON.stringify(computeGoalProgress(store.getState().savingsGoals[0]));
    const snapRaw = backing.getItem(STORAGE_KEYS.PRIMARY);

    assertThrows(fn, `${label} must reject`);

    assertEqual(JSON.stringify(store.getState().ledger), snapLedger, `${label}: ledger must remain unchanged`);
    assertEqual(JSON.stringify(store.getState().savingsGoals), snapGoals, `${label}: savingsGoals must remain unchanged`);
    assertEqual(JSON.stringify(store.getBalances()), snapBalances, `${label}: balances must remain unchanged`);
    assertEqual(JSON.stringify(computeGoalProgress(store.getState().savingsGoals[0])), snapProgress, `${label}: goal progress must remain unchanged`);
    assertEqual(backing.getItem(STORAGE_KEYS.PRIMARY), snapRaw, `${label}: persisted PRIMARY storage must remain unchanged`);
  };

  // 1. Deleting original ₹600 contribution after ₹250 partial withdrawal would drive Headphones to -₹250 -> must reject atomically
  assertAtomicUnchanged('Delete contribution after partial withdrawal', () => store.deleteEntry(c1.id));

  // 2. Shrinking c1 from ₹600 -> ₹200 (delta -₹400 > ₹350 remaining) must reject atomically
  assertAtomicUnchanged('Over-shrink contribution after partial withdrawal', () =>
    store.editEntry(c1.id, { amountPaise: 20000 })
  );

  // 3. Reclassifying c1 to internal (-₹600) after partial withdrawal must reject atomically
  assertAtomicUnchanged('Reclassify contribution to internal after partial withdrawal', () =>
    store.editEntry(c1.id, { fromBucket: 'upi', toBucket: 'cash' })
  );

  // 4. Increasing partial withdrawal ₹250 -> ₹700 (extra -₹450 > ₹350 remaining) must reject atomically
  assertAtomicUnchanged('Over-increase linked withdrawal beyond goal funds', () =>
    store.editEntry(wPartial.id, { amountPaise: 70000 })
  );

  // 5. Storage quota failure during an otherwise valid linked shrink must roll back atomically
  failPrimarySave = true;
  assertAtomicUnchanged('Quota failure on valid linked shrink', () =>
    store.editEntry(c1.id, { amountPaise: 30000 })
  );
  failPrimarySave = false;

  // 6. Also guard against internal savings reallocation (withdrawToUnallocated -> contributeToGoal2)
  store.withdrawFromGoal({ goalId: phoneGoal.id, amountPaise: 10000, destination: 'savings', effectiveDate: '2026-12-11' });
  const tabletGoal = store.addSavingsGoal({ name: 'Tablet', targetPaise: 50000 });
  store.contributeToGoal({ goalId: tabletGoal.id, amountPaise: 10000, source: 'savings', effectiveDate: '2026-12-11' });
  // Headphones now has ₹250 (25000); Tablet has ₹100 (10000).
  assertAtomicUnchanged('Shrink c1 by ₹300 after ₹100 reallocation to another goal', () =>
    store.editEntry(c1.id, { amountPaise: 30000 })
  );

  // 7. Shrinking c1 from ₹600 -> ₹400 (delta -₹200 <= ₹250 remaining -> leaves ₹50) MUST succeed cleanly
  store.editEntry(c1.id, { amountPaise: 40000 });
  assertEqual(store.getState().savingsGoals[0].savedPaise, 5000);
  assertEqual(store.getState().savingsGoals[1].savedPaise, 10000);
  assertEqual(store.getBalances().savings, 25000);
});

test('phase4b2 goal consistency: legacy unlinked transfers, goal deletion ledger validity, and v3-v5 backup compatibility', async () => {
  // 1. Legacy unlinked manual transfers edit/delete cleanly while protecting allocated goal funds
  const today = '2026-12-27';
  const backing = createMemoryStorage();
  const store = createStore({ storage: backing, getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 20000,
    openingUpiPaise: 100000,
    openingSavingsPaise: 50000,
  });
  const goal = store.addSavingsGoal({ name: 'Books', targetPaise: 60000 });
  store.contributeToGoal({ goalId: goal.id, amountPaise: 30000, source: 'savings', effectiveDate: '2026-12-05' });

  const manualSave = store.logTransaction({
    type: 'transfer',
    transferKind: 'save',
    fromBucket: 'upi',
    toBucket: 'savings',
    amountPaise: 40000,
    effectiveDate: '2026-12-08',
    note: 'Manual general savings',
  }).entry;
  // Unallocated = ₹200 + ₹400 = ₹600; Goal Books = ₹300
  store.editEntry(manualSave.id, { amountPaise: 25000 });
  assertEqual(store.getState().savingsGoals[0].savedPaise, 30000, 'Editing unlinked manual save must not alter goal.savedPaise');
  assertEqual(store.getBalances().savings, 75000);

  const manualWdr = store.logTransaction({
    type: 'transfer',
    transferKind: 'withdraw_savings',
    fromBucket: 'savings',
    toBucket: 'cash',
    amountPaise: 20000,
    effectiveDate: '2026-12-09',
    note: 'Manual general withdrawal',
  }).entry;
  // Unallocated now ₹250 (75000 - 20000 - 30000 = 25000). Pushing manual withdrawal beyond ₹450 would eat into Books ₹300 -> must reject!
  assertThrows(
    () => store.editEntry(manualWdr.id, { amountPaise: 50000 }),
    'Over-increasing unlinked withdraw_savings into allocated goal funds must reject'
  );
  store.deleteEntry(manualWdr.id);
  store.deleteEntry(manualSave.id);
  assertEqual(store.getState().savingsGoals[0].savedPaise, 30000);
  assertEqual(store.getBalances().savings, 50000);

  // 2. Deleting a savings goal preserves both closed-period & active-period historical ledger validity
  const tripGoal = store.addSavingsGoal({ name: 'Winter Retreat', targetPaise: 90000 });
  const closedCycleContrib = store.contributeToGoal({
    goalId: tripGoal.id,
    amountPaise: 40000,
    source: 'upi',
    effectiveDate: '2026-12-12',
  }).transferEntry;

  // Advance clock across cycle end -> closes December period with closedCycleContrib inside closed period
  const nextCycleDate = '2027-01-05';
  const cycleStore = createStore({ storage: backing, getToday: () => nextCycleDate });
  cycleStore.init();
  cycleStore.syncPeriodsToDate(nextCycleDate);

  const activeCycleContrib = cycleStore.contributeToGoal({
    goalId: tripGoal.id,
    amountPaise: 15000,
    source: 'upi',
    effectiveDate: nextCycleDate,
  }).transferEntry;

  cycleStore.deleteSavingsGoal(tripGoal.id);
  assertEqual(cycleStore.getState().savingsGoals.length, 1, 'Only remaining goal stays');
  assertEqual(cycleStore.getBalances().savings, 105000, 'Goal deletion must preserve total Savings wallet balance');

  // Closed-period entry preserves historical ledger untouched, state invariants pass, and fresh reload succeeds
  const reloadedClosedEntry = cycleStore.getState().ledger.find((e) => e.id === closedCycleContrib.id);
  assertEqual(reloadedClosedEntry.goalId, tripGoal.id);
  validateStateInvariants(cycleStore.getState(), { today: nextCycleDate });

  const postDeleteReload = createStore({ storage: backing, getToday: () => nextCycleDate });
  assertEqual(postDeleteReload.init().status, 'loaded', 'Reload after deleting goal with goalId ledger history must succeed');

  // Active-period transfer formerly targeting deleted goal remains editable/deletable cleanly
  postDeleteReload.editEntry(activeCycleContrib.id, { amountPaise: 10000 });
  postDeleteReload.deleteEntry(activeCycleContrib.id);
  assertEqual(postDeleteReload.getBalances().savings, 90000);

  // 3. Backup compatibility: schemaVersion remains 5, backups with goalId round-trip cleanly, legacy v3/v5 unlinked backups still work, invalid goalId rejected
  assertEqual(SCHEMA_VERSION, 5, 'Schema version must remain unchanged at 5');
  const exportedJson = postDeleteReload.exportBackup();
  const preview = previewBackupJSON(exportedJson, { today: nextCycleDate });
  assertEqual(preview.balances.savings, 90000);
  const restoreStore = createStore({ storage: createMemoryStorage(), getToday: () => nextCycleDate });
  restoreStore.init();
  await restoreStore.restoreCompleteBackup(exportedJson);
  assertEqual(restoreStore.getBalances().savings, 90000);

  // Legacy v3 backup with goals + unlinked save/withdraw_savings transfers migrates & restores cleanly
  const legacyV3 = JSON.parse(exportedJson);
  legacyV3.schemaVersion = 3;
  legacyV3.ledger = legacyV3.ledger.map((e) => {
    const clone = { ...e };
    delete clone.goalId;
    return clone;
  });
  delete legacyV3.recurringRules;
  delete legacyV3.recurringOccurrences;
  const legacyPreview = previewBackupJSON(JSON.stringify(legacyV3), { today: nextCycleDate });
  assertEqual(legacyPreview.migratedFromOlder, true);
  assertEqual(legacyPreview.balances.savings, 90000);

  // Reject malformed goalId on backup validation
  const badEmptyGoalId = JSON.parse(exportedJson);
  const linkedHistorical = badEmptyGoalId.ledger.find((e) => e.id === closedCycleContrib.id);
  assert(linkedHistorical, 'Closed-period linked transfer must exist in backup');
  linkedHistorical.goalId = '   ';
  assertThrows(() => parseAndValidateBackup(JSON.stringify(badEmptyGoalId), { today: nextCycleDate }));

  const badGoalIdOnInternal = JSON.parse(exportedJson);
  badGoalIdOnInternal.ledger.push({
    id: 'bad_int_goalid',
    type: 'transfer',
    transferKind: 'internal',
    fromBucket: 'upi',
    toBucket: 'cash',
    amountPaise: 5000,
    effectiveDate: nextCycleDate,
    periodKey: getActivePeriod(badGoalIdOnInternal).periodKey,
    note: 'Invalid internal transfer with goalId',
    goalId: goal.id,
    createdAt: '2027-01-05T10:00:00.000Z',
    updatedAt: '2027-01-05T10:00:00.000Z',
  });
  assertThrows(() => parseAndValidateBackup(JSON.stringify(badGoalIdOnInternal), { today: nextCycleDate }));

  const badGoalIdOnExpense = JSON.parse(exportedJson);
  badGoalIdOnExpense.ledger.push({
    id: 'bad_exp_goalid',
    type: 'expense',
    bucket: 'upi',
    category: 'travel',
    amountPaise: 5000,
    effectiveDate: nextCycleDate,
    periodKey: getActivePeriod(badGoalIdOnExpense).periodKey,
    note: 'Invalid expense with goalId',
    goalId: goal.id,
    createdAt: '2027-01-05T10:00:00.000Z',
    updatedAt: '2027-01-05T10:00:00.000Z',
  });
  assertThrows(() => parseAndValidateBackup(JSON.stringify(badGoalIdOnExpense), { today: nextCycleDate }));
});

// --- Phase 4B-3: Recurring Transaction Integrity (Variant A) Regression Tests ---
test('phase4b3 recurring integrity: deleting posted expense or income updates occurrence to deleted while preserving schedule and H1 protections', async () => {
  let today = '2026-12-01';
  const mockLocks = {
    async request(_name, cb) {
      return await cb({ mode: 'exclusive' });
    },
  };
  const idQueue = [];
  const store = createStore({
    storage: createMemoryStorage(),
    getToday: () => today,
    locks: mockLocks,
    generateRecurringId: () => idQueue.shift() ?? 'rec_p4b3_inc_reuse_guard',
  });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 200000,
  });

  // 1. Monthly expense confirm -> delete ledger entry -> status: 'deleted', ledgerEntryId: null, nextDueDate preserved
  const expRule = store.addRecurringRule({
    id: 'rec_p4b3_wifi',
    title: 'Hostel Wi-Fi',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-01',
    amountPaise: 49900,
    bucket: 'upi',
    category: 'utilities_recharge',
  });
  const expConfirmed = await store.confirmRecurringOccurrence(expRule.id, '2026-12-01');
  assertEqual(store.getBalances().upi, 200000 - 49900);
  assertEqual(store.getState().recurringRules.find((r) => r.id === expRule.id).nextDueDate, '2027-01-01');

  // Edit rule afterwards so we also prove History UI doesn't fall back to mutated rule values
  store.updateRecurringRule(expRule.id, { amountPaise: 89900, kind: 'income', source: 'gift' });

  store.deleteEntry(expConfirmed.entry.id);
  assertEqual(store.getBalances().upi, 200000, 'Deleting posted recurring expense must restore wallet balance');
  assertEqual(store.getState().ledger.some((e) => e.id === expConfirmed.entry.id), false);

  const expOccAfterDelete = store.getState().recurringOccurrences.find(
    (o) => o.id === expConfirmed.occurrence.id
  );
  assert(expOccAfterDelete, 'Deleted recurring expense must keep its occurrence record');
  assertEqual(expOccAfterDelete.status, 'deleted', 'Deleted recurring expense occurrence status must transition to deleted');
  assertEqual(expOccAfterDelete.ledgerEntryId, null, 'Deleted occurrence must clear ledgerEntryId so no dangling reference remains');
  assertEqual(expOccAfterDelete.ruleId, expRule.id);
  assertEqual(expOccAfterDelete.scheduledDate, '2026-12-01');
  validateRecurringOccurrenceShape(expOccAfterDelete);
  validateStateInvariants(store.getState(), { today });

  const expRuleAfterDelete = store.getState().recurringRules.find((r) => r.id === expRule.id);
  assertEqual(expRuleAfterDelete.nextDueDate, '2027-01-01', 'nextDueDate must remain unchanged after ledger deletion');

  // Previously processed date cannot be reused even after occurrence becomes 'deleted'
  assertThrows(
    () => store.updateRecurringRule(expRule.id, { nextDueDate: '2026-12-01' }),
    'Moving nextDueDate back onto deleted occurrence date must reject'
  );
  assertEqual(store.getState().recurringRules.find((r) => r.id === expRule.id).nextDueDate, '2027-01-01');

  const histVmExp = selectRecurringHistoryViewModel(store.getState()).find(
    (item) => item.occurrence.id === expConfirmed.occurrence.id
  );
  assertEqual(histVmExp.occurrence.status, 'deleted');
  assertEqual(histVmExp.entryExists, false);
  assertEqual(histVmExp.amountPaise, null);
  assertEqual(histVmExp.kind, null);

  if (typeof document !== 'undefined') {
    const { app, cleanup } = mountUiTestHarness(store);
    try {
      app.navigate('settings');
      const row = document.querySelector(`.recurring-history-block [data-rule-id="${expRule.id}"]`);
      assert(row && row.textContent.includes('Deleted') && row.textContent.includes('Amount unavailable'));
    } finally {
      cleanup();
    }
  }

  // 2. Weekly income confirm -> delete ledger entry -> status: 'deleted', ledgerEntryId: null, schedule advances normally
  const incRule = store.addRecurringRule({
    id: 'rec_p4b3_inc_reuse_guard',
    title: 'Weekly Tutoring',
    kind: 'income',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 30000,
    bucket: 'cash',
    source: 'freelance',
  });
  const incConfirmed = await store.confirmRecurringOccurrence(incRule.id, '2026-12-01');
  assertEqual(store.getBalances().cash, 80000);

  store.deleteEntry(incConfirmed.entry.id);
  assertEqual(store.getBalances().cash, 50000, 'Deleting posted recurring income must reverse wallet balance');

  const incOccAfterDelete = store.getState().recurringOccurrences.find(
    (o) => o.id === incConfirmed.occurrence.id
  );
  assert(incOccAfterDelete);
  assertEqual(incOccAfterDelete.status, 'deleted');
  assertEqual(incOccAfterDelete.ledgerEntryId, null);
  assertEqual(incOccAfterDelete.ruleId, incRule.id);
  assertEqual(incOccAfterDelete.scheduledDate, '2026-12-01');
  assertEqual(store.getState().recurringRules.find((r) => r.id === incRule.id).nextDueDate, '2026-12-08');

  // Pending selector does not re-emit deleted Dec 1 occurrence; advancing to Dec 8 emits Dec 8 cleanly
  today = '2026-12-05';
  assertEqual(
    derivePendingRecurringOccurrences(store.getState(), today).some((p) => p.ruleId === incRule.id),
    false
  );
  today = '2026-12-08';
  const dec8Confirm = await store.confirmRecurringOccurrence(incRule.id, '2026-12-08');
  assertEqual(dec8Confirm.occurrence.status, 'posted');
  assertEqual(store.getState().recurringRules.find((r) => r.id === incRule.id).nextDueDate, '2026-12-15');

  // Deleting recurring rule keeps 'deleted' occurrence and prevents ID reuse
  store.deleteRecurringRule(incRule.id);
  assertEqual(
    store.getState().recurringOccurrences.filter((o) => o.ruleId === incRule.id && o.status === 'deleted').length,
    1
  );
  assertThrows(
    () =>
      store.addRecurringRule({
        id: incRule.id,
        title: 'Reused Deleted Rule Id',
        kind: 'income',
        frequency: 'monthly',
        startDate: '2026-12-10',
        amountPaise: 10000,
        bucket: 'upi',
        source: 'gift',
      }),
    'Reusing ID of deleted rule with historical deleted occurrences must reject'
  );
  idQueue.push(incRule.id, 'rec_p4b3_fresh_safe_id');
  const freshRule = store.addRecurringRule({
    title: 'Fresh Unique Rule',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-10',
    amountPaise: 10000,
    bucket: 'upi',
    category: 'other',
  });
  assertEqual(freshRule.id, 'rec_p4b3_fresh_safe_id');
});

test('phase4b3 recurring integrity: state invariants and backup validation reject dangling posted occurrences and mismatched or invalid recurring metadata', async () => {
  const today = '2026-12-10';
  const mockLocks = {
    async request(_name, cb) {
      return await cb({ mode: 'exclusive' });
    },
  };
  const store = createStore({
    storage: createMemoryStorage(),
    getToday: () => today,
    locks: mockLocks,
  });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 150000,
  });

  const expRule = store.addRecurringRule({
    id: 'rec_p4b3_inv_exp',
    title: 'Gym Membership',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-01',
    amountPaise: 70000,
    bucket: 'upi',
    category: 'health',
  });
  const posted = await store.confirmRecurringOccurrence(expRule.id, '2026-12-01');
  const validJson = store.exportBackup();

  // 8. Active 'posted' occurrence referencing missing ledgerEntryId rejected by both validateStateInvariants and parseAndValidateBackup
  const missingEntryState = JSON.parse(validJson);
  missingEntryState.ledger = missingEntryState.ledger.filter((e) => e.id !== posted.entry.id);
  assertThrows(
    () => validateStateInvariants(missingEntryState, { today }),
    'validateStateInvariants must reject posted occurrence with missing ledgerEntryId'
  );
  assertThrows(
    () => parseAndValidateBackup(JSON.stringify(missingEntryState), { today }),
    'parseAndValidateBackup must reject backup with posted occurrence missing ledger entry'
  );

  // 9. Active 'posted' occurrence with mismatched metadata rejected
  const mismatchRuleState = JSON.parse(validJson);
  mismatchRuleState.ledger.find((e) => e.id === posted.entry.id).recurringRuleId = 'rec_other_wrong';
  assertThrows(
    () => validateStateInvariants(mismatchRuleState, { today }),
    'validateStateInvariants must reject posted occurrence when ledger recurringRuleId disagrees'
  );
  assertThrows(
    () => parseAndValidateBackup(JSON.stringify(mismatchRuleState), { today }),
    'parseAndValidateBackup must reject backup with mismatched recurringRuleId'
  );

  const mismatchDateState = JSON.parse(validJson);
  mismatchDateState.ledger.find((e) => e.id === posted.entry.id).recurringScheduledDate = '2026-12-02';
  assertThrows(
    () => validateStateInvariants(mismatchDateState, { today }),
    'validateStateInvariants must reject posted occurrence when ledger recurringScheduledDate disagrees'
  );
  assertThrows(
    () => parseAndValidateBackup(JSON.stringify(mismatchDateState), { today }),
    'parseAndValidateBackup must reject backup with mismatched recurringScheduledDate'
  );

  const wrongTypeState = JSON.parse(validJson);
  const postedTarget = wrongTypeState.ledger.find((e) => e.id === posted.entry.id);
  postedTarget.type = 'transfer';
  postedTarget.transferKind = 'internal';
  postedTarget.fromBucket = 'upi';
  postedTarget.toBucket = 'cash';
  delete postedTarget.bucket;
  delete postedTarget.category;
  delete postedTarget.recurringRuleId;
  delete postedTarget.recurringScheduledDate;
  assertThrows(
    () => validateStateInvariants(wrongTypeState, { today }),
    'validateStateInvariants must reject posted occurrence linked to non-recurring transfer entry'
  );

  // 13. Invalid recurring metadata on ledger entries rejected during backup validation
  const badTransferMeta = JSON.parse(validJson);
  badTransferMeta.ledger.push({
    id: 'bad_rec_transfer',
    type: 'transfer',
    transferKind: 'internal',
    fromBucket: 'upi',
    toBucket: 'cash',
    amountPaise: 5000,
    effectiveDate: '2026-12-05',
    periodKey: '2026-12-01',
    note: 'Bad transfer meta',
    recurringRuleId: expRule.id,
    recurringScheduledDate: '2026-12-05',
    createdAt: '2026-12-05T10:00:00.000Z',
    updatedAt: '2026-12-05T10:00:00.000Z',
  });
  assertThrows(() => parseAndValidateBackup(JSON.stringify(badTransferMeta), { today }));

  const badEmptyRuleId = JSON.parse(validJson);
  badEmptyRuleId.ledger.find((e) => e.id === posted.entry.id).recurringRuleId = '   ';
  assertThrows(() => parseAndValidateBackup(JSON.stringify(badEmptyRuleId), { today }));

  const badScheduledDate = JSON.parse(validJson);
  badScheduledDate.ledger.find((e) => e.id === posted.entry.id).recurringScheduledDate = '2026-02-30';
  assertThrows(() => parseAndValidateBackup(JSON.stringify(badScheduledDate), { today }));

  const halfMetaState = JSON.parse(validJson);
  delete halfMetaState.ledger.find((e) => e.id === posted.entry.id).recurringScheduledDate;
  assertThrows(() => parseAndValidateBackup(JSON.stringify(halfMetaState), { today }));
});

test('phase4b3 recurring integrity: deleted occurrences round-trip backups, preserve v3-v5 compatibility, guard editEntry metadata, preserve edits/switches, and roll back quota failures atomically', async () => {
  const today = '2026-12-15';
  const mockLocks = {
    async request(_name, cb) {
      return await cb({ mode: 'exclusive' });
    },
  };
  const backing = createMemoryStorage();
  let failPrimarySave = false;
  const guardedStorage = {
    get length() { return backing.length; },
    clear() { backing.clear(); },
    key(i) { return backing.key(i); },
    getItem(k) { return backing.getItem(k); },
    removeItem(k) { backing.removeItem(k); },
    setItem(k, v) {
      if (failPrimarySave && k === STORAGE_KEYS.PRIMARY) {
        throw new DOMException('Simulated QuotaExceededError', 'QuotaExceededError');
      }
      backing.setItem(k, v);
    },
  };

  const store = createStore({
    storage: guardedStorage,
    getToday: () => today,
    locks: mockLocks,
  });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 40000,
    openingUpiPaise: 150000,
  });

  // Setup: one deleted recurring expense, one active edited recurring expense, one skipped occurrence, and one recurring income -> allowance -> income
  const delRule = store.addRecurringRule({
    id: 'rec_p4b3_del_rt',
    title: 'Magazine',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-01',
    amountPaise: 12000,
    bucket: 'cash',
    category: 'subscriptions',
  });
  const keepExpRule = store.addRecurringRule({
    id: 'rec_p4b3_keep_exp',
    title: 'Mess Plan',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 30000,
    bucket: 'upi',
    category: 'food_mess',
  });
  const incRule = store.addRecurringRule({
    id: 'rec_p4b3_inc_switch',
    title: 'Monthly Stipend',
    kind: 'income',
    frequency: 'monthly',
    startDate: '2026-12-01',
    amountPaise: 50000,
    bucket: 'upi',
    source: 'freelance',
  });

  const delConfirmed = await store.confirmRecurringOccurrence(delRule.id, '2026-12-01');
  const keepConfirmed = await store.confirmRecurringOccurrence(keepExpRule.id, '2026-12-01');
  await store.skipRecurringOccurrence(keepExpRule.id, '2026-12-08');
  const incConfirmed = await store.confirmRecurringOccurrence(incRule.id, '2026-12-01');

  // 16. Quota failure during deleteEntry of posted recurring transaction must leave state & storage completely unchanged
  const snapLedger = JSON.stringify(store.getState().ledger);
  const snapOccs = JSON.stringify(store.getState().recurringOccurrences);
  const snapRules = JSON.stringify(store.getState().recurringRules);
  const snapBalances = JSON.stringify(store.getBalances());
  const snapPrimary = backing.getItem(STORAGE_KEYS.PRIMARY);

  failPrimarySave = true;
  assertThrows(
    () => store.deleteEntry(delConfirmed.entry.id),
    'Quota error during recurring deleteEntry must throw'
  );
  failPrimarySave = false;

  assertEqual(JSON.stringify(store.getState().ledger), snapLedger, 'Quota failure must leave ledger unchanged');
  assertEqual(JSON.stringify(store.getState().recurringOccurrences), snapOccs, 'Quota failure must leave recurringOccurrences unchanged');
  assertEqual(JSON.stringify(store.getState().recurringRules), snapRules, 'Quota failure must leave recurringRules unchanged');
  assertEqual(JSON.stringify(store.getBalances()), snapBalances, 'Quota failure must leave balances unchanged');
  assertEqual(backing.getItem(STORAGE_KEYS.PRIMARY), snapPrimary, 'Quota failure must leave persisted storage unchanged');

  // Cleanly delete delConfirmed now
  store.deleteEntry(delConfirmed.entry.id);

  // 14. Editing recurring transaction amount, date, category, and note preserves linkage cleanly
  const editedKeep = store.editEntry(keepConfirmed.entry.id, {
    amountPaise: 42500,
    effectiveDate: '2026-12-09',
    category: 'groceries',
    note: 'Updated Mess Plan',
  });
  assertEqual(editedKeep.recurringRuleId, keepExpRule.id);
  assertEqual(editedKeep.recurringScheduledDate, '2026-12-01');
  assertEqual(editedKeep.amountPaise, 42500);
  const histAfterAmtEdit = selectRecurringHistoryViewModel(store.getState(), { ruleId: keepExpRule.id }).find(
    (i) => i.occurrence.status === 'posted'
  );
  assertEqual(histAfterAmtEdit.entryExists, true);
  assertEqual(histAfterAmtEdit.amountPaise, 42500);

  // 15. Switching between income and allowance preserves valid recurring linkage
  const asAllowance = store.editEntry(incConfirmed.entry.id, {
    type: 'allowance',
    bucket: 'cash',
    amountPaise: 55000,
    note: 'Switched to allowance',
  });
  assertEqual(asAllowance.type, 'allowance');
  assertEqual(Object.prototype.hasOwnProperty.call(asAllowance, 'source'), false);
  assertEqual(asAllowance.recurringRuleId, incRule.id);
  assertEqual(asAllowance.recurringScheduledDate, '2026-12-01');
  validateStateInvariants(store.getState(), { today });
  const histAsAllow = selectRecurringHistoryViewModel(store.getState(), { ruleId: incRule.id })[0];
  assertEqual(histAsAllow.kind, 'allowance');
  assertEqual(histAsAllow.amountPaise, 55000);

  const backToIncome = store.editEntry(incConfirmed.entry.id, {
    type: 'income',
    source: 'cashback',
    bucket: 'upi',
    amountPaise: 52000,
  });
  assertEqual(backToIncome.type, 'income');
  assertEqual(backToIncome.recurringRuleId, incRule.id);
  assertEqual(backToIncome.recurringScheduledDate, '2026-12-01');

  // 12. Ordinary non-recurring entries cannot acquire recurring metadata via editEntry()
  const plainExp = store.logTransaction({
    type: 'expense',
    bucket: 'cash',
    category: 'travel',
    amountPaise: 6000,
    effectiveDate: '2026-12-10',
    note: 'Metro ride',
  }).entry;
  const plainTransfer = store.logTransaction({
    type: 'transfer',
    transferKind: 'internal',
    fromBucket: 'upi',
    toBucket: 'cash',
    amountPaise: 10000,
    effectiveDate: '2026-12-11',
    note: 'ATM withdrawal',
  }).entry;

  const editedPlainExp = store.editEntry(plainExp.id, {
    note: 'Metro ride edited',
    recurringRuleId: incRule.id,
    recurringScheduledDate: '2026-12-01',
  });
  assertEqual(
    Object.prototype.hasOwnProperty.call(editedPlainExp, 'recurringRuleId'),
    false,
    'editEntry must strip injected recurringRuleId on ordinary expense'
  );
  assertEqual(
    Object.prototype.hasOwnProperty.call(editedPlainExp, 'recurringScheduledDate'),
    false,
    'editEntry must strip injected recurringScheduledDate on ordinary expense'
  );

  const editedPlainTransfer = store.editEntry(plainTransfer.id, {
    amountPaise: 9000,
    recurringRuleId: keepExpRule.id,
    recurringScheduledDate: '2026-12-01',
  });
  assertEqual(Object.prototype.hasOwnProperty.call(editedPlainTransfer, 'recurringRuleId'), false);
  assertEqual(Object.prototype.hasOwnProperty.call(editedPlainTransfer, 'recurringScheduledDate'), false);

  const historyNonRec = selectHistoryResults(store.getState(), { query: 'Recurring' });
  assertEqual(historyNonRec.groups.flatMap((g) => g.items).some((i) => i.entry.id === plainExp.id), false);

  // 10. Legitimate 'deleted' occurrence survives export -> preview -> restoreCompleteBackup cleanly
  assertEqual(SCHEMA_VERSION, 5);
  const exportedJson = store.exportBackup();
  const preview = previewBackupJSON(exportedJson, { today });
  assertEqual(preview.recurringOccurrenceCount, 4);

  const restoreStore = createStore({ storage: createMemoryStorage(), getToday: () => today, locks: mockLocks });
  restoreStore.init();
  await restoreStore.restoreCompleteBackup(exportedJson);
  const restoredDelOcc = restoreStore.getState().recurringOccurrences.find(
    (o) => o.id === delConfirmed.occurrence.id
  );
  assertEqual(restoredDelOcc.status, 'deleted');
  assertEqual(restoredDelOcc.ledgerEntryId, null);
  assertEqual(restoredDelOcc.ruleId, delRule.id);
  assertEqual(restoredDelOcc.scheduledDate, '2026-12-01');
  validateStateInvariants(restoreStore.getState(), { today });

  // 11. Existing v3, v4, and v5 backups remain compatible
  const v5Obj = JSON.parse(exportedJson);
  assertEqual(parseAndValidateBackup(JSON.stringify(v5Obj), { today }).schemaVersion, 5);

  const v4Obj = JSON.parse(exportedJson);
  v4Obj.schemaVersion = 4;
  delete v4Obj.recurringOccurrences;
  v4Obj.ledger = v4Obj.ledger.map((e) => {
    const clone = { ...e };
    delete clone.recurringRuleId;
    delete clone.recurringScheduledDate;
    return clone;
  });
  const migratedV4 = parseAndValidateBackup(JSON.stringify(v4Obj), { today });
  assertEqual(migratedV4.schemaVersion, 5);
  assertEqual(migratedV4.recurringOccurrences.length, 0);

  const v3Obj = JSON.parse(JSON.stringify(v4Obj));
  v3Obj.schemaVersion = 3;
  delete v3Obj.recurringRules;
  const migratedV3 = parseAndValidateBackup(JSON.stringify(v3Obj), { today });
  assertEqual(migratedV3.schemaVersion, 5);
  assertEqual(migratedV3.recurringRules.length, 0);
});

// --- Phase 4B-3 Compatibility Regression Tests (Pre-4B-3 Schema v5 Recovery) ---

function createCompatMockLocks() {
  return {
    async request(name, cb) {
      return await cb({ name, mode: 'exclusive' });
    },
  };
}

function createCompatStorage(flags = {}) {
  const backing = createMemoryStorage();
  const setItemCalls = [];
  const storage = {
    get length() {
      return backing.length;
    },
    clear() {
      backing.clear();
    },
    key(index) {
      return backing.key(index);
    },
    getItem(key) {
      return backing.getItem(key);
    },
    removeItem(key) {
      backing.removeItem(key);
    },
    setItem(key, value) {
      setItemCalls.push({ key, value });
      if (flags.failBackup && key.startsWith(STORAGE_KEYS.MIGRATION_BACKUP_PREFIX)) {
        throw new DOMException('QuotaExceededError: migration backup failed', 'QuotaExceededError');
      }
      if (flags.failPrimary && key === STORAGE_KEYS.PRIMARY) {
        throw new DOMException('QuotaExceededError: primary state write failed', 'QuotaExceededError');
      }
      if (flags.failQuarantine && key === STORAGE_KEYS.QUARANTINE) {
        throw new DOMException('QuotaExceededError: quarantine write failed', 'QuotaExceededError');
      }
      backing.setItem(key, value);
    },
  };
  return { backing, storage, setItemCalls };
}

function listStorageKeys(backing, prefix = '') {
  const keys = [];
  for (let i = 0; i < backing.length; i += 1) {
    const k = backing.key(i);
    if (k && k.startsWith(prefix)) keys.push(k);
  }
  return keys;
}

test('phase4b3 compat (1): initializes legitimate pre-4B-3 v5 localStorage with an orphaned posted occurrence (including deleted parent rule)', async () => {
  const today = '2026-12-10';
  const locks = createCompatMockLocks();

  // Subcase A: Parent rule remains active after its posted ledger entry was deleted before Phase 4B-3
  const seedActive = createStore({ storage: createMemoryStorage(), getToday: () => today, locks });
  seedActive.init();
  seedActive.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 40000,
    openingUpiPaise: 150000,
  });
  const activeRule = seedActive.addRecurringRule({
    id: 'rec_p4b3_c1_active',
    title: 'Cloud Storage',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-01',
    amountPaise: 45000,
    bucket: 'upi',
    category: 'subscriptions',
  });
  const activeConfirmed = await seedActive.confirmRecurringOccurrence(activeRule.id, '2026-12-01');
  const legacyActiveObj = seedActive.getState();
  legacyActiveObj.ledger = legacyActiveObj.ledger.filter((e) => e.id !== activeConfirmed.entry.id);
  const legacyActiveRaw = JSON.stringify(legacyActiveObj);

  const { backing: backA, storage: storA } = createCompatStorage();
  backA.setItem(STORAGE_KEYS.PRIMARY, legacyActiveRaw);
  const storeA = createStore({ storage: storA, getToday: () => today, locks });
  const initA = storeA.init();

  assertEqual(initA.status, 'loaded', 'Legitimate pre-4B-3 orphan must load cleanly without quarantining');
  assertEqual(initA.notice, null);
  assertEqual(storeA.getStartupNotice(), null);
  assertEqual(storeA.getQuarantinedPayload(), null);
  assertEqual(backA.getItem(STORAGE_KEYS.QUARANTINE), null);
  assertEqual(storeA.getState().schemaVersion, SCHEMA_VERSION);

  const migratedOccA = storeA.getState().recurringOccurrences.find(
    (o) => o.id === activeConfirmed.occurrence.id
  );
  assert(migratedOccA, 'Migrated occurrence record must be preserved');
  assertEqual(migratedOccA.status, 'deleted');
  assertEqual(migratedOccA.ledgerEntryId, null);
  assertEqual(migratedOccA.ruleId, activeRule.id);
  assertEqual(migratedOccA.scheduledDate, '2026-12-01');
  assertEqual(migratedOccA.processedAt, activeConfirmed.occurrence.processedAt);

  const loadedRuleA = storeA.getState().recurringRules.find((r) => r.id === activeRule.id);
  assertEqual(loadedRuleA.nextDueDate, '2027-01-01');
  assertThrows(
    () => storeA.updateRecurringRule(activeRule.id, { nextDueDate: '2026-12-01' }),
    'Normalized deleted occurrence must keep protecting scheduledDate from reuse'
  );
  assertEqual(
    selectPendingRecurringOccurrences(storeA.getState(), today).some((p) => p.ruleId === activeRule.id),
    false
  );
  assertEqual(storeA.getBalances().upi, 150000);
  validateStateInvariants(storeA.getState(), { today });

  const backupKeysA = listStorageKeys(backA, `${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}5`);
  assertEqual(backupKeysA.length, 1, 'Compatibility normalization must preserve pre-normalization v5 backup');
  assertEqual(backA.getItem(backupKeysA[0]), legacyActiveRaw);
  const persistedA = JSON.parse(backA.getItem(STORAGE_KEYS.PRIMARY));
  assertEqual(persistedA.schemaVersion, 5);
  assertEqual(persistedA.recurringOccurrences[0].status, 'deleted');
  assertEqual(persistedA.recurringOccurrences[0].ledgerEntryId, null);

  // Subcase B: Parent rule was also deleted after its posted ledger entry was deleted before Phase 4B-3
  const seedDel = createStore({ storage: createMemoryStorage(), getToday: () => today, locks });
  seedDel.init();
  seedDel.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 100000,
  });
  const delRule = seedDel.addRecurringRule({
    id: 'rec_p4b3_c1_deleted_rule',
    title: 'Old Freelance Gig',
    kind: 'income',
    frequency: 'monthly',
    startDate: '2026-12-01',
    amountPaise: 35000,
    bucket: 'upi',
    source: 'freelance',
  });
  const delConfirmed = await seedDel.confirmRecurringOccurrence(delRule.id, '2026-12-01');
  const legacyDelObj = seedDel.getState();
  legacyDelObj.ledger = legacyDelObj.ledger.filter((e) => e.id !== delConfirmed.entry.id);
  legacyDelObj.recurringRules = legacyDelObj.recurringRules.filter((r) => r.id !== delRule.id);
  const legacyDelRaw = JSON.stringify(legacyDelObj);

  const { backing: backB, storage: storB } = createCompatStorage();
  backB.setItem(STORAGE_KEYS.PRIMARY, legacyDelRaw);
  const storeB = createStore({ storage: storB, getToday: () => today, locks });
  const initB = storeB.init();

  assertEqual(initB.status, 'loaded', 'Orphaned occurrence with deleted parent rule must migrate cleanly');
  assertEqual(initB.notice, null);
  assertEqual(storeB.getQuarantinedPayload(), null);
  const migratedOccB = storeB.getState().recurringOccurrences.find(
    (o) => o.id === delConfirmed.occurrence.id
  );
  assertEqual(migratedOccB.status, 'deleted');
  assertEqual(migratedOccB.ledgerEntryId, null);
  assertEqual(migratedOccB.ruleId, delRule.id);
  assertEqual(migratedOccB.scheduledDate, '2026-12-01');
  assertThrows(
    () =>
      storeB.addRecurringRule({
        id: delRule.id,
        title: 'Duplicate Deleted Rule Id',
        kind: 'income',
        frequency: 'monthly',
        startDate: '2026-12-10',
        amountPaise: 10000,
        bucket: 'upi',
        source: 'gift',
      }),
    'Migrated occurrence with deleted parent rule must still block rule ID reuse'
  );
});

test('phase4b3 compat (2): converts multiple orphaned posted occurrences cleanly while preserving valid posted and skipped occurrences', async () => {
  const today = '2026-12-20';
  const locks = createCompatMockLocks();
  const seed = createStore({ storage: createMemoryStorage(), getToday: () => today, locks });
  seed.init();
  seed.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 60000,
    openingUpiPaise: 250000,
  });

  const expRule = seed.addRecurringRule({
    id: 'rec_p4b3_c2_exp',
    title: 'Weekly Tiffin',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 25000,
    bucket: 'upi',
    category: 'food_mess',
  });
  const incRule = seed.addRecurringRule({
    id: 'rec_p4b3_c2_inc',
    title: 'Weekly Tutoring',
    kind: 'income',
    frequency: 'weekly',
    startDate: '2026-12-02',
    amountPaise: 30000,
    bucket: 'cash',
    source: 'freelance',
  });
  const allowRule = seed.addRecurringRule({
    id: 'rec_p4b3_c2_allow',
    title: 'Monthly Allowance',
    kind: 'allowance',
    frequency: 'monthly',
    startDate: '2026-12-03',
    amountPaise: 100000,
    bucket: 'upi',
    source: 'other',
  });

  const orphanExp = await seed.confirmRecurringOccurrence(expRule.id, '2026-12-01');
  const keepExp = await seed.confirmRecurringOccurrence(expRule.id, '2026-12-08');
  const skippedExp = await seed.skipRecurringOccurrence(expRule.id, '2026-12-15');
  const orphanInc1 = await seed.confirmRecurringOccurrence(incRule.id, '2026-12-02');
  const orphanInc2 = await seed.confirmRecurringOccurrence(incRule.id, '2026-12-09');
  const orphanAllow = await seed.confirmRecurringOccurrence(allowRule.id, '2026-12-03');

  const removedIds = new Set([
    orphanExp.entry.id,
    orphanInc1.entry.id,
    orphanInc2.entry.id,
    orphanAllow.entry.id,
  ]);
  const legacyObj = seed.getState();
  legacyObj.ledger = legacyObj.ledger.filter((e) => !removedIds.has(e.id));
  legacyObj.recurringRules = legacyObj.recurringRules.filter((r) => r.id !== allowRule.id);
  const legacyRaw = JSON.stringify(legacyObj);

  const { backing, storage } = createCompatStorage();
  backing.setItem(STORAGE_KEYS.PRIMARY, legacyRaw);
  const store = createStore({ storage, getToday: () => today, locks });
  const initRes = store.init();

  assertEqual(initRes.status, 'loaded');
  assertEqual(initRes.notice, null);
  assertEqual(store.getQuarantinedPayload(), null);

  const state = store.getState();
  for (const orphanOcc of [
    orphanExp.occurrence,
    orphanInc1.occurrence,
    orphanInc2.occurrence,
    orphanAllow.occurrence,
  ]) {
    const migrated = state.recurringOccurrences.find((o) => o.id === orphanOcc.id);
    assert(migrated, `Occurrence ${orphanOcc.id} must remain present`);
    assertEqual(migrated.status, 'deleted');
    assertEqual(migrated.ledgerEntryId, null);
    assertEqual(migrated.ruleId, orphanOcc.ruleId);
    assertEqual(migrated.scheduledDate, orphanOcc.scheduledDate);
  }

  const keptOcc = state.recurringOccurrences.find((o) => o.id === keepExp.occurrence.id);
  assertEqual(keptOcc.status, 'posted');
  assertEqual(keptOcc.ledgerEntryId, keepExp.entry.id);
  assert(state.ledger.some((e) => e.id === keepExp.entry.id));

  const skippedOcc = state.recurringOccurrences.find((o) => o.id === skippedExp.occurrence.id);
  assertEqual(skippedOcc.status, 'skipped');
  assertEqual(skippedOcc.ledgerEntryId, null);

  assertEqual(store.getBalances().cash, 60000);
  assertEqual(store.getBalances().upi, 225000);
  assertEqual(selectRecurringOccurrencesHistory(state, { ruleId: expRule.id }).length, 3);
  validateStateInvariants(state, { today });

  const backupKeys = listStorageKeys(backing, `${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}5`);
  assertEqual(backupKeys.length, 1);
  assertEqual(backing.getItem(backupKeys[0]), legacyRaw);
});

test('phase4b3 compat (3): loads normal schema-v5 localStorage without orphans with zero mutations or redundant backups', async () => {
  const today = '2026-12-15';
  const locks = createCompatMockLocks();
  const seed = createStore({ storage: createMemoryStorage(), getToday: () => today, locks });
  seed.init();
  seed.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 150000,
  });

  const rule = seed.addRecurringRule({
    id: 'rec_p4b3_c3_clean',
    title: 'Weekly Pass',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 15000,
    bucket: 'upi',
    category: 'travel',
  });
  const delOcc = await seed.confirmRecurringOccurrence(rule.id, '2026-12-01');
  seed.deleteEntry(delOcc.entry.id);
  const postedOcc = await seed.confirmRecurringOccurrence(rule.id, '2026-12-08');
  const skipOcc = await seed.skipRecurringOccurrence(rule.id, '2026-12-15');

  const cleanRaw = seed.exportBackup();
  const { backing, storage, setItemCalls } = createCompatStorage();
  backing.setItem(STORAGE_KEYS.PRIMARY, cleanRaw);
  setItemCalls.length = 0;

  const store = createStore({ storage, getToday: () => today, locks });
  const initRes = store.init();

  assertEqual(initRes.status, 'loaded');
  assertEqual(initRes.notice, null);
  assertEqual(setItemCalls.length, 0, 'Clean v5 state must load with zero storage writes');
  assertEqual(backing.getItem(STORAGE_KEYS.PRIMARY), cleanRaw);
  assertEqual(listStorageKeys(backing, STORAGE_KEYS.MIGRATION_BACKUP_PREFIX).length, 0);

  const occs = store.getState().recurringOccurrences;
  assertEqual(occs.find((o) => o.id === delOcc.occurrence.id).status, 'deleted');
  assertEqual(occs.find((o) => o.id === postedOcc.occurrence.id).status, 'posted');
  assertEqual(occs.find((o) => o.id === skipOcc.occurrence.id).status, 'skipped');
});

test('phase4b3 compat (4): quarantines v5 localStorage with mismatched recurring metadata or ambiguous and partially corrupt records', async () => {
  const today = '2026-12-10';
  const locks = createCompatMockLocks();
  const seed = createStore({ storage: createMemoryStorage(), getToday: () => today, locks });
  seed.init();
  seed.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 150000,
  });
  const expRule = seed.addRecurringRule({
    id: 'rec_p4b3_c4_main',
    title: 'Broadband',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-01',
    amountPaise: 60000,
    bucket: 'upi',
    category: 'utilities_recharge',
  });
  const confirmed = await seed.confirmRecurringOccurrence(expRule.id, '2026-12-01');
  const baseStateJson = seed.exportBackup();

  function assertQuarantinedUntouched(mutatedObj, label) {
    const raw = JSON.stringify(mutatedObj);
    const { backing, storage } = createCompatStorage();
    backing.setItem(STORAGE_KEYS.PRIMARY, raw);
    const store = createStore({ storage, getToday: () => today, locks });
    const res = store.init();
    assertEqual(res.status, 'quarantined', `${label}: must quarantine`);
    assertEqual(res.notice?.type, 'invalid_quarantined', `${label}: invalid_quarantined notice expected`);
    assertEqual(backing.getItem(STORAGE_KEYS.PRIMARY), raw, `${label}: PRIMARY must remain untouched`);
    assertEqual(store.getQuarantinedPayload()?.rawPayload, raw, `${label}: exact raw payload must be quarantined`);
    assertEqual(
      listStorageKeys(backing, STORAGE_KEYS.MIGRATION_BACKUP_PREFIX).length,
      0,
      `${label}: corrupt state must not write migration backups`
    );
  }

  // 4a. Linked entry exists with mismatched recurringRuleId
  const wrongRuleObj = JSON.parse(baseStateJson);
  wrongRuleObj.ledger.find((e) => e.id === confirmed.entry.id).recurringRuleId = 'rec_wrong_id';
  assertQuarantinedUntouched(wrongRuleObj, 'Mismatched recurringRuleId');

  // 4b. Linked entry exists with mismatched recurringScheduledDate
  const wrongDateObj = JSON.parse(baseStateJson);
  wrongDateObj.ledger.find((e) => e.id === confirmed.entry.id).recurringScheduledDate = '2026-12-02';
  assertQuarantinedUntouched(wrongDateObj, 'Mismatched recurringScheduledDate');

  // 4c. Linked entry mutated to non-recurring transfer
  const wrongTypeObj = JSON.parse(baseStateJson);
  const transferTarget = wrongTypeObj.ledger.find((e) => e.id === confirmed.entry.id);
  transferTarget.type = 'transfer';
  transferTarget.transferKind = 'internal';
  transferTarget.fromBucket = 'upi';
  transferTarget.toBucket = 'cash';
  delete transferTarget.bucket;
  delete transferTarget.category;
  delete transferTarget.recurringRuleId;
  delete transferTarget.recurringScheduledDate;
  assertQuarantinedUntouched(wrongTypeObj, 'Non-recurring ledger entry type');

  // 4d. Non-deterministic corrupt ledgerEntryId missing from ledger
  const nonDeterministicMissing = JSON.parse(baseStateJson);
  nonDeterministicMissing.ledger = nonDeterministicMissing.ledger.filter((e) => e.id !== confirmed.entry.id);
  nonDeterministicMissing.recurringOccurrences[0].ledgerEntryId = 'corrupt_arbitrary_txn_id';
  assertQuarantinedUntouched(nonDeterministicMissing, 'Non-deterministic missing ledgerEntryId');

  // 4e. Missing deterministic ledgerEntryId while another entry claims the same (ruleId, scheduledDate)
  const conflictingEntryObj = JSON.parse(baseStateJson);
  conflictingEntryObj.ledger.find((e) => e.id === confirmed.entry.id).id = 'txn_renamed_conflict';
  assertQuarantinedUntouched(conflictingEntryObj, 'Conflicting ledger entry claiming same (ruleId, scheduledDate)');

  // 4f. Legitimate orphan paired with dangling splitRecord and invalid unrelated ledger period
  const splitDanglingObj = JSON.parse(baseStateJson);
  splitDanglingObj.ledger = splitDanglingObj.ledger.filter((e) => e.id !== confirmed.entry.id);
  splitDanglingObj.splitRecords.push({
    id: 'split_orphan_ref',
    sourceEntryId: confirmed.entry.id,
    friendName: 'Rohan',
    owedPaise: 20000,
    effectiveDate: '2026-12-01',
    createdAt: '2026-12-01T10:00:00.000Z',
  });
  assertQuarantinedUntouched(splitDanglingObj, 'Orphan with dangling splitRecord');

  const partialCorruptObj = JSON.parse(baseStateJson);
  partialCorruptObj.ledger = partialCorruptObj.ledger.filter((e) => e.id !== confirmed.entry.id);
  partialCorruptObj.ledger.push({
    id: 'bad_period_entry',
    type: 'expense',
    bucket: 'upi',
    category: 'other',
    amountPaise: 1000,
    effectiveDate: '2026-12-05',
    periodKey: '2099-01-01',
    note: 'Corrupt period ref',
    createdAt: '2026-12-05T10:00:00.000Z',
    updatedAt: '2026-12-05T10:00:00.000Z',
  });
  assertQuarantinedUntouched(partialCorruptObj, 'Legitimate orphan combined with corrupt period entry');
});

test('phase4b3 compat (5): rejects truncated or damaged backups missing referenced posted ledger entries', async () => {
  const today = '2026-12-10';
  const locks = createCompatMockLocks();
  const seed = createStore({ storage: createMemoryStorage(), getToday: () => today, locks });
  seed.init();
  seed.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 30000,
    openingUpiPaise: 140000,
  });
  const rule = seed.addRecurringRule({
    id: 'rec_p4b3_c5_trunc',
    title: 'Hostel WiFi',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-01',
    amountPaise: 40000,
    bucket: 'upi',
    category: 'subscriptions',
  });
  const posted = await seed.confirmRecurringOccurrence(rule.id, '2026-12-01');

  const truncatedObj = seed.getState();
  truncatedObj.ledger = truncatedObj.ledger.filter((e) => e.id !== posted.entry.id);
  const truncatedJson = JSON.stringify(truncatedObj);

  assertThrows(
    () => parseAndValidateBackup(truncatedJson, { today }),
    'parseAndValidateBackup must reject truncated backup even when ledgerEntryId matches deterministic rec_txn format'
  );
  assertThrows(
    () => previewBackupJSON(truncatedJson, { today }),
    'previewBackupJSON must reject truncated backup missing posted ledger entry'
  );

  const { backing: destBack, storage: destStor } = createCompatStorage();
  const destStore = createStore({ storage: destStor, getToday: () => today, locks });
  destStore.init();
  destStore.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 10000,
    openingUpiPaise: 20000,
  });
  const beforePrimary = destBack.getItem(STORAGE_KEYS.PRIMARY);
  const beforeBalances = JSON.stringify(destStore.getBalances());

  await assertRejects(() => destStore.restoreCompleteBackup(truncatedJson));
  assertEqual(destBack.getItem(STORAGE_KEYS.PRIMARY), beforePrimary);
  assertEqual(JSON.stringify(destStore.getBalances()), beforeBalances);
});

test('phase4b3 compat (6): accepts and restores valid backups containing deleted recurring occurrences', async () => {
  const today = '2026-12-10';
  const locks = createCompatMockLocks();
  const seed = createStore({ storage: createMemoryStorage(), getToday: () => today, locks });
  seed.init();
  seed.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 150000,
  });

  const activeRule = seed.addRecurringRule({
    id: 'rec_p4b3_c6_active',
    title: 'Active Rule Deleted Entry',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 20000,
    bucket: 'upi',
    category: 'travel',
  });
  const deletedRule = seed.addRecurringRule({
    id: 'rec_p4b3_c6_removed',
    title: 'Removed Rule Deleted Entry',
    kind: 'income',
    frequency: 'monthly',
    startDate: '2026-12-01',
    amountPaise: 50000,
    bucket: 'cash',
    source: 'gift',
  });

  const actDel = await seed.confirmRecurringOccurrence(activeRule.id, '2026-12-01');
  seed.deleteEntry(actDel.entry.id);
  const actKeep = await seed.confirmRecurringOccurrence(activeRule.id, '2026-12-08');
  const remDel = await seed.confirmRecurringOccurrence(deletedRule.id, '2026-12-01');
  seed.deleteEntry(remDel.entry.id);
  seed.deleteRecurringRule(deletedRule.id);

  const validDeletedBackupJson = seed.exportBackup();
  const validated = parseAndValidateBackup(validDeletedBackupJson, { today });
  assertEqual(validated.recurringOccurrences.length, 3);
  const preview = previewBackupJSON(validDeletedBackupJson, { today });
  assertEqual(preview.recurringOccurrenceCount, 3);

  const restoreStore = createStore({ storage: createMemoryStorage(), getToday: () => today, locks });
  restoreStore.init();
  await restoreStore.restoreCompleteBackup(validDeletedBackupJson);

  const restoredState = restoreStore.getState();
  const restoredActDel = restoredState.recurringOccurrences.find((o) => o.id === actDel.occurrence.id);
  const restoredActKeep = restoredState.recurringOccurrences.find((o) => o.id === actKeep.occurrence.id);
  const restoredRemDel = restoredState.recurringOccurrences.find((o) => o.id === remDel.occurrence.id);
  assertEqual(restoredActDel.status, 'deleted');
  assertEqual(restoredActDel.ledgerEntryId, null);
  assertEqual(restoredActKeep.status, 'posted');
  assertEqual(restoredRemDel.status, 'deleted');
  assertEqual(restoredRemDel.ledgerEntryId, null);
  assertThrows(() => restoreStore.updateRecurringRule(activeRule.id, { nextDueDate: '2026-12-01' }));
  assertThrows(() =>
    restoreStore.addRecurringRule({
      id: deletedRule.id,
      title: 'Reuse Deleted Id',
      kind: 'income',
      frequency: 'monthly',
      startDate: '2026-12-10',
      amountPaise: 10000,
      bucket: 'upi',
      source: 'gift',
    })
  );
});

test('phase4b3 compat (7): preserves original v5 data, blocks mutations, and allows recovery on storage write failures during startup and external sync', async () => {
  const today = '2026-12-10';
  const locks = createCompatMockLocks();

  // Build valid pre-4B-3 v5 payload with one orphaned occurrence and one pending due rule for sync tests
  const seed = createStore({ storage: createMemoryStorage(), getToday: () => today, locks });
  seed.init();
  seed.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 200000,
  });
  const orphanRule = seed.addRecurringRule({
    id: 'rec_p4b3_c7_orphan',
    title: 'News App',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-01',
    amountPaise: 15000,
    bucket: 'upi',
    category: 'subscriptions',
  });
  const dueRule = seed.addRecurringRule({
    id: 'rec_p4b3_c7_due',
    title: 'Gym Fee',
    kind: 'expense',
    frequency: 'monthly',
    startDate: '2026-12-10',
    amountPaise: 50000,
    bucket: 'upi',
    category: 'health',
  });
  const orphanPosted = await seed.confirmRecurringOccurrence(orphanRule.id, '2026-12-01');
  const legacyObj = seed.getState();
  legacyObj.ledger = legacyObj.ledger.filter((e) => e.id !== orphanPosted.entry.id);
  const origLegacyRaw = JSON.stringify(legacyObj);

  // 7a. Startup backup-write failure preserves PRIMARY, skips quarantine, locks mutations, and recovers on reloadFromStorage
  const flagsA = { failBackup: true, failPrimary: false, failQuarantine: true };
  const { backing: backA, storage: storA } = createCompatStorage(flagsA);
  backA.setItem(STORAGE_KEYS.PRIMARY, origLegacyRaw);
  const storeA = createStore({ storage: storA, getToday: () => today, locks });
  const initA = storeA.init();

  assertEqual(initA.status, 'loaded_persistence_warning');
  assertEqual(initA.notice?.type, 'migration_persistence_failed');
  assertEqual(storeA.getQuarantinedPayload(), null);
  assertEqual(backA.getItem(STORAGE_KEYS.QUARANTINE), null);
  assertEqual(backA.getItem(STORAGE_KEYS.PRIMARY), origLegacyRaw);
  assertEqual(storeA.getState().recurringOccurrences[0].status, 'deleted');
  assertEqual(storeA.getState().recurringOccurrences[0].ledgerEntryId, null);

  flagsA.failBackup = false;
  assertThrows(() =>
    storeA.logTransaction({
      type: 'expense',
      bucket: 'upi',
      category: 'food_mess',
      amountPaise: 5000,
      effectiveDate: today,
    })
  );
  await assertRejects(() => storeA.confirmRecurringOccurrence(dueRule.id, '2026-12-10'));
  assertEqual(storeA.syncPeriodsToDate(today).changed, false);
  assertEqual(backA.getItem(STORAGE_KEYS.PRIMARY), origLegacyRaw);

  const rescuedJson = storeA.exportBackup();
  assertEqual(parseAndValidateBackup(rescuedJson, { today }).recurringOccurrences[0].status, 'deleted');

  const reloadA = storeA.reloadFromStorage();
  assertEqual(reloadA.status, 'loaded');
  assertEqual(storeA.getStartupNotice(), null);
  assertEqual(listStorageKeys(backA, `${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}5`).length, 1);
  assertEqual(JSON.parse(backA.getItem(STORAGE_KEYS.PRIMARY)).recurringOccurrences[0].status, 'deleted');
  const unlockedConfirmA = await storeA.confirmRecurringOccurrence(dueRule.id, '2026-12-10');
  assertEqual(unlockedConfirmA.occurrence.status, 'posted');

  // 7b. Startup primary-write failure after backup succeeds still preserves PRIMARY and unlocks via restoreCompleteBackup
  const flagsB = { failBackup: false, failPrimary: false, failQuarantine: false };
  const { backing: backB, storage: storB } = createCompatStorage(flagsB);
  backB.setItem(STORAGE_KEYS.PRIMARY, origLegacyRaw);
  flagsB.failPrimary = true;
  const storeB = createStore({ storage: storB, getToday: () => today, locks });
  const initB = storeB.init();

  assertEqual(initB.status, 'loaded_persistence_warning');
  assertEqual(initB.notice?.type, 'migration_persistence_failed');
  assertEqual(storeB.getQuarantinedPayload(), null);
  assertEqual(backB.getItem(STORAGE_KEYS.PRIMARY), origLegacyRaw);
  assertEqual(listStorageKeys(backB, `${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}5`).length, 1);

  flagsB.failPrimary = false;
  assertThrows(() =>
    storeB.logTransaction({
      type: 'expense',
      bucket: 'upi',
      category: 'food_mess',
      amountPaise: 5000,
      effectiveDate: today,
    })
  );
  assertEqual(backB.getItem(STORAGE_KEYS.PRIMARY), origLegacyRaw);

  await storeB.restoreCompleteBackup(rescuedJson);
  assertEqual(storeB.getStartupNotice(), null);
  assertEqual(JSON.parse(backB.getItem(STORAGE_KEYS.PRIMARY)).recurringOccurrences[0].status, 'deleted');
  const postRestoreTx = storeB.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 5000,
    effectiveDate: today,
  });
  assertEqual(postRestoreTx.entry.amountPaise, 5000);

  // 7c. External storage sync: healthy sync normalizes external v5 write; backup/primary failures preserve external PRIMARY and block mutations
  const { backing: backC, storage: storC } = createCompatStorage();
  const storeC = createStore({ storage: storC, getToday: () => today, locks });
  storeC.init();
  storeC.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingCashPaise: 10000 });
  backC.setItem(STORAGE_KEYS.PRIMARY, origLegacyRaw);
  const extTx = storeC.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 10000,
    effectiveDate: today,
    note: 'Synced external v5 compat',
  });
  assertEqual(extTx.entry.amountPaise, 10000);
  const backupKeysC = listStorageKeys(backC, `${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}5`);
  assertEqual(backupKeysC.length, 1);
  assertEqual(backC.getItem(backupKeysC[0]), origLegacyRaw);
  assertEqual(
    storeC.getState().recurringOccurrences.find((o) => o.id === orphanPosted.occurrence.id).status,
    'deleted'
  );

  const flagsD = { failBackup: false, failPrimary: false, failQuarantine: false };
  const { backing: backD, storage: storD } = createCompatStorage(flagsD);
  const storeD = createStore({ storage: storD, getToday: () => today, locks });
  storeD.init();
  storeD.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingCashPaise: 10000 });
  flagsD.failBackup = true;
  backD.setItem(STORAGE_KEYS.PRIMARY, origLegacyRaw);
  assertThrows(() =>
    storeD.logTransaction({
      type: 'expense',
      bucket: 'upi',
      category: 'food_mess',
      amountPaise: 5000,
      effectiveDate: today,
    })
  );
  assertEqual(backD.getItem(STORAGE_KEYS.PRIMARY), origLegacyRaw);
  assertEqual(storeD.getStartupNotice()?.type, 'migration_persistence_failed');
  flagsD.failBackup = false;
  await assertRejects(() => storeD.confirmRecurringOccurrence(dueRule.id, '2026-12-10'));
  assertEqual(storeD.reloadFromStorage().status, 'loaded');
  assertEqual(storeD.getStartupNotice(), null);

  const flagsE = { failBackup: false, failPrimary: false, failQuarantine: false };
  const { backing: backE, storage: storE } = createCompatStorage(flagsE);
  const storeE = createStore({ storage: storE, getToday: () => today, locks });
  storeE.init();
  storeE.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingCashPaise: 10000 });
  flagsE.failPrimary = true;
  backE.setItem(STORAGE_KEYS.PRIMARY, origLegacyRaw);
  await assertRejects(() => storeE.confirmRecurringOccurrence(dueRule.id, '2026-12-10'));
  assertEqual(backE.getItem(STORAGE_KEYS.PRIMARY), origLegacyRaw);
  assertEqual(storeE.getStartupNotice()?.type, 'migration_persistence_failed');
  flagsE.failPrimary = false;
  assertThrows(() =>
    storeE.logTransaction({
      type: 'expense',
      bucket: 'upi',
      category: 'food_mess',
      amountPaise: 5000,
      effectiveDate: today,
    })
  );
  assertEqual(storeE.reloadFromStorage().status, 'loaded');
  assertEqual(storeE.getStartupNotice(), null);

  // External synchronization must reject invalid/corrupt v5 writes without admitting them into store state
  const invalidExtObj = JSON.parse(origLegacyRaw);
  invalidExtObj.recurringOccurrences[0].ledgerEntryId = 'corrupt_external_missing_id';
  const invalidExtRaw = JSON.stringify(invalidExtObj);
  const stableStateBeforeInvalidExt = JSON.stringify(storeE.getState());
  backE.setItem(STORAGE_KEYS.PRIMARY, invalidExtRaw);
  assertThrows(() =>
    storeE.logTransaction({
      type: 'expense',
      bucket: 'upi',
      category: 'food_mess',
      amountPaise: 5000,
      effectiveDate: today,
    })
  );
  await assertRejects(() => storeE.confirmRecurringOccurrence(dueRule.id, '2026-12-10'));
  assertEqual(JSON.stringify(storeE.getState()), stableStateBeforeInvalidExt);
  assertEqual(backE.getItem(STORAGE_KEYS.PRIMARY), invalidExtRaw);
});

test('phase4b3 compat (8): restarts cleanly on subsequent init() calls after successful v5 compatibility migration', async () => {
  let today = '2026-12-15';
  const locks = createCompatMockLocks();
  const seed = createStore({ storage: createMemoryStorage(), getToday: () => today, locks });
  seed.init();
  seed.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 200000,
  });
  const rule = seed.addRecurringRule({
    id: 'rec_p4b3_c8_restart',
    title: 'Weekly Laundry',
    kind: 'expense',
    frequency: 'weekly',
    startDate: '2026-12-01',
    amountPaise: 10000,
    bucket: 'cash',
    category: 'other',
  });
  const orphanFirst = await seed.confirmRecurringOccurrence(rule.id, '2026-12-01');
  const keepSecond = await seed.confirmRecurringOccurrence(rule.id, '2026-12-08');
  const legacyObj = seed.getState();
  legacyObj.ledger = legacyObj.ledger.filter((e) => e.id !== orphanFirst.entry.id);
  const legacyRaw = JSON.stringify(legacyObj);

  const { backing, storage, setItemCalls } = createCompatStorage();
  backing.setItem(STORAGE_KEYS.PRIMARY, legacyRaw);
  setItemCalls.length = 0;

  // Boot 1: migrates orphaned posted occurrence cleanly
  const store1 = createStore({ storage, getToday: () => today, locks });
  const init1 = store1.init();
  assertEqual(init1.status, 'loaded');
  assertEqual(init1.notice, null);
  assertEqual(listStorageKeys(backing, `${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}5`).length, 1);

  const migratedPrimaryAfterBoot1 = backing.getItem(STORAGE_KEYS.PRIMARY);
  setItemCalls.length = 0;

  // Boot 2 (same-day fresh store restart): idempotent load with zero extra writes or backup keys
  const store2 = createStore({ storage, getToday: () => today, locks });
  const init2 = store2.init();
  assertEqual(init2.status, 'loaded');
  assertEqual(init2.notice, null);
  assertEqual(setItemCalls.length, 0, 'Same-day restart after migration must not write storage again');
  assertEqual(backing.getItem(STORAGE_KEYS.PRIMARY), migratedPrimaryAfterBoot1);
  assertEqual(listStorageKeys(backing, `${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}5`).length, 1);

  const occsAfterRestart = store2.getState().recurringOccurrences;
  assertEqual(occsAfterRestart.find((o) => o.id === orphanFirst.occurrence.id).status, 'deleted');
  assertEqual(occsAfterRestart.find((o) => o.id === orphanFirst.occurrence.id).ledgerEntryId, null);
  assertEqual(occsAfterRestart.find((o) => o.id === keepSecond.occurrence.id).status, 'posted');
  validateStateInvariants(store2.getState(), { today });

  // Normal recurring confirmation and ledger mutations work after restart
  const pending = selectPendingRecurringOccurrences(store2.getState(), today);
  assertEqual(pending.length, 1);
  assertEqual(pending[0].scheduledDate, '2026-12-15');
  const confirmedThird = await store2.confirmRecurringOccurrence(rule.id, '2026-12-15');
  assertEqual(confirmedThird.occurrence.status, 'posted');

  const logRes = store2.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 5000,
    effectiveDate: today,
    note: 'Post-migration restart expense',
  });
  assertEqual(logRes.entry.amountPaise, 5000);

  // Boot 3 (next-day fresh store restart): seals new daily cap normally with zero duplicate migration backups
  today = '2026-12-16';
  const store3 = createStore({ storage, getToday: () => today, locks });
  const init3 = store3.init();
  assertEqual(init3.status, 'loaded');
  assertEqual(init3.notice, null);
  assertEqual(listStorageKeys(backing, `${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}5`).length, 1);
  assert(parseAndValidateBackup(store3.exportBackup(), { today }));
});

// --- Phase 4C Batch 1: Storage & Migration Hardening Regression Tests ---

test('phase4c batch1 M1-1: localStorage SecurityError and unavailable storage fail explicitly without crashing or silent in-memory persistence', async () => {
  const today = '2026-12-28';
  const createSecErr = (op) => new DOMException(`Blocked ${op}: SecurityError`, 'SecurityError');

  // 1. Throwing localStorage getter on globalThis/window must not crash theme or store initialization
  if (typeof globalThis !== 'undefined') {
    const ownDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw createSecErr('localStorage getter');
      },
    });
    try {
      assertEqual(readStoredThemePreference(), 'system');
      const themeCtrl = createThemeController({
        documentObj: null,
        rootElement: null,
        matchMedia: null,
      });
      assertEqual(themeCtrl.getPreference(), 'system');
      assertEqual(themeCtrl.toggleLightDark().preference, 'dark');
      themeCtrl.destroy();

      const noStorageStore = createStore({ getToday: () => today });
      const initNoStor = noStorageStore.init();
      assert(
        initNoStor && initNoStor.status !== 'fresh' && initNoStor.status !== 'loaded',
        'Unavailable storage init must report failure state rather than fresh/loaded'
      );
      assert(
        Boolean(initNoStor.notice?.message) && Boolean(noStorageStore.getStartupNotice()?.message),
        'Unavailable storage init must expose explicit error notice'
      );
      assertEqual(noStorageStore.getQuarantinedPayload(), null);

      const snapshotBeforeMut = JSON.stringify(noStorageStore.getState());
      assertThrows(
        () =>
          noStorageStore.completeOnboarding({
            onboardingDate: '2026-12-01',
            cycleStartDay: 1,
            openingUpiPaise: 50000,
          }),
        'Mutations without available persistence must throw explicitly (no silent in-memory mode)'
      );
      assertEqual(JSON.stringify(noStorageStore.getState()), snapshotBeforeMut);

      if (typeof document !== 'undefined') {
        const { cleanup } = mountUiTestHarness(noStorageStore);
        try {
          const banner = document.querySelector('.notice-banner');
          assert(Boolean(banner && banner.textContent.trim().length > 0), 'UI must render storage failure notice cleanly');
        } finally {
          cleanup();
        }
      }
    } finally {
      if (ownDesc) {
        Object.defineProperty(globalThis, 'localStorage', ownDesc);
      } else {
        delete globalThis.localStorage;
      }
    }
  }

  // 2. getItem(), setItem(), and removeItem() SecurityError handling across store and storageAdapter
  const backing = createMemoryStorage();
  const flags = {
    failGetPrimary: false,
    failGetQuarantine: false,
    failRemovePrimary: false,
    failSetQuarantine: false,
  };
  const guardedStorage = {
    get length() {
      return backing.length;
    },
    clear() {
      backing.clear();
    },
    key(i) {
      return backing.key(i);
    },
    getItem(k) {
      if (flags.failGetPrimary && k === STORAGE_KEYS.PRIMARY) throw createSecErr('getItem PRIMARY');
      if (flags.failGetQuarantine && k === STORAGE_KEYS.QUARANTINE) throw createSecErr('getItem QUARANTINE');
      return backing.getItem(k);
    },
    setItem(k, v) {
      if (flags.failSetQuarantine && k === STORAGE_KEYS.QUARANTINE) throw createSecErr('setItem QUARANTINE');
      backing.setItem(k, v);
    },
    removeItem(k) {
      if (flags.failRemovePrimary && k === STORAGE_KEYS.PRIMARY) throw createSecErr('removeItem PRIMARY');
      backing.removeItem(k);
    },
  };

  // 2a. getItem(PRIMARY) throws SecurityError during init()
  backing.setItem(STORAGE_KEYS.PRIMARY, JSON.stringify(createInitialAppState()));
  flags.failGetPrimary = true;
  const blockedReadStore = createStore({ storage: guardedStorage, getToday: () => today });
  const initBlocked = blockedReadStore.init();
  assert(
    initBlocked && initBlocked.status !== 'fresh' && initBlocked.status !== 'loaded',
    'SecurityError on loadPrimaryRaw must fail explicitly instead of treating storage as fresh'
  );
  assert(Boolean(initBlocked.notice?.message) && Boolean(blockedReadStore.getStartupNotice()?.message));
  assertThrows(
    () =>
      blockedReadStore.completeOnboarding({
        onboardingDate: '2026-12-01',
        cycleStartDay: 1,
        openingUpiPaise: 25000,
      }),
    'Cannot onboard or mutate when primary storage read failed with SecurityError'
  );
  flags.failGetPrimary = false;

  // 2b. getQuarantinedPayload() survives getItem(QUARANTINE) SecurityError safely
  backing.setItem(STORAGE_KEYS.PRIMARY, '{corrupt json payload');
  flags.failGetQuarantine = true;
  const quarantinedStore = createStore({ storage: guardedStorage, getToday: () => today });
  const qRes = quarantinedStore.init();
  assertEqual(qRes.status, 'quarantined');
  assertEqual(quarantinedStore.getQuarantinedPayload(), null);
  flags.failGetQuarantine = false;

  // Also test when BOTH setItem(QUARANTINE) and getItem(QUARANTINE) throw: in-memory fallback stays safe
  flags.failSetQuarantine = true;
  flags.failGetQuarantine = true;
  const fallbackQStore = createStore({ storage: guardedStorage, getToday: () => today });
  fallbackQStore.init();
  assertEqual(fallbackQStore.getQuarantinedPayload()?.rawPayload, '{corrupt json payload');
  flags.failSetQuarantine = false;
  flags.failGetQuarantine = false;

  // 2c. Mid-session getItem(PRIMARY) SecurityError aborts mutations/restore/reset without corrupting state or storage
  backing.clear();
  const activeStore = createStore({ storage: guardedStorage, getToday: () => today });
  activeStore.init();
  activeStore.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 100000,
  });
  activeStore.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'groceries',
    amountPaise: 20000,
    effectiveDate: '2026-12-10',
    note: 'Baseline expense',
  });
  const backupJson = activeStore.exportBackup();
  const rawBeforeFail = backing.getItem(STORAGE_KEYS.PRIMARY);
  const stateBeforeFail = JSON.stringify(activeStore.getState());

  flags.failGetPrimary = true;
  assertThrows(
    () =>
      activeStore.logTransaction({
        type: 'expense',
        bucket: 'cash',
        category: 'travel',
        amountPaise: 5000,
        effectiveDate: today,
      }),
    'SecurityError on commitMutation storage check must reject explicitly'
  );
  await assertRejects(() => activeStore.restoreCompleteBackup(backupJson));
  await assertRejects(() => activeStore.resetAllData());
  flags.failGetPrimary = false;

  assertEqual(JSON.stringify(activeStore.getState()), stateBeforeFail);
  assertEqual(backing.getItem(STORAGE_KEYS.PRIMARY), rawBeforeFail);

  // 2d. removeItem() SecurityError propagates cleanly without misreporting success
  const adapter = createStorageAdapter(guardedStorage);
  flags.failRemovePrimary = true;
  assertThrows(() => adapter.clearPrimaryState(), 'SecurityError on removeItem must propagate explicitly');
  flags.failRemovePrimary = false;
  assertEqual(backing.getItem(STORAGE_KEYS.PRIMARY), rawBeforeFail);
});

test('phase4c batch1 M1-2: malformed quarantine metadata recovers safely without breaking UI download or recovery snapshot checks', async () => {
  const today = '2026-12-28';
  const backing = createMemoryStorage();
  const adapter = createStorageAdapter(backing);
  const corruptPrimary = '{corrupted primary ledger payload';

  const validSource = createStore({ storage: createMemoryStorage(), getToday: () => today });
  validSource.init();
  validSource.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingUpiPaise: 75000,
  });
  validSource.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 15000,
    effectiveDate: '2026-12-05',
    note: 'Dinner',
  });
  const validRecoveryEnvelope = JSON.stringify({
    capturedAt: '2026-12-05T10:00:00.000Z',
    state: validSource.getState(),
  });

  const malformedQuarantinePayloads = [
    'null',
    '{}',
    '[]',
    '123',
    JSON.stringify({ rawPayload: { nested: true } }),
    '{not valid quarantine json',
  ];

  for (const rawQ of malformedQuarantinePayloads) {
    backing.clear();
    backing.setItem(STORAGE_KEYS.PRIMARY, corruptPrimary);
    const store = createStore({ storage: backing, getToday: () => today });
    const initRes = store.init();
    assertEqual(initRes.status, 'quarantined');

    if (typeof document !== 'undefined') {
      const origCreateObjectURL = URL.createObjectURL;
      const origRevokeObjectURL = URL.revokeObjectURL;
      const origClick = HTMLAnchorElement.prototype.click;
      let downloadedBlob = null;
      URL.createObjectURL = (blob) => {
        downloadedBlob = blob;
        return 'blob:m1-2-test';
      };
      URL.revokeObjectURL = () => {};
      HTMLAnchorElement.prototype.click = () => {};

      const { app, cleanup } = mountUiTestHarness(store);
      try {
        // Simulate malformed QUARANTINE entry while quarantined session is rendered
        backing.setItem(STORAGE_KEYS.QUARANTINE, rawQ);
        const loaded = adapter.loadQuarantinedPayload();
        const fromStore = store.getQuarantinedPayload();
        assert(loaded && typeof loaded === 'object', `loadQuarantinedPayload must return object for ${rawQ}`);
        assertEqual(typeof loaded.rawPayload, 'string', `loadQuarantinedPayload.rawPayload must be string for ${rawQ}`);
        assert(loaded.rawPayload.length > 0, `Recoverable quarantined payload must remain non-empty for ${rawQ}`);
        assertEqual(fromStore?.rawPayload, loaded.rawPayload);

        app.render();
        const dlBtn = Array.from(document.querySelectorAll('.notice-banner button')).find((b) =>
          b.textContent.includes('Download Quarantined Data')
        );
        assert(Boolean(dlBtn), `Download button must render for malformed quarantine ${rawQ}`);
        dlBtn.click();
        assert(Boolean(downloadedBlob));
        const text = await downloadedBlob.text();
        assert(text !== 'undefined' && text !== '[object Object]', `Downloaded blob must not stringify undefined/object for ${rawQ}`);
        assertEqual(text, loaded.rawPayload);
      } finally {
        URL.createObjectURL = origCreateObjectURL;
        URL.revokeObjectURL = origRevokeObjectURL;
        HTMLAnchorElement.prototype.click = origClick;
        cleanup();
      }
    } else {
      backing.setItem(STORAGE_KEYS.QUARANTINE, rawQ);
      const loaded = adapter.loadQuarantinedPayload();
      const fromStore = store.getQuarantinedPayload();
      assert(loaded && typeof loaded === 'object', `loadQuarantinedPayload must return object for ${rawQ}`);
      assertEqual(typeof loaded.rawPayload, 'string', `loadQuarantinedPayload.rawPayload must be string for ${rawQ}`);
      assert(loaded.rawPayload.length > 0, `Recoverable quarantined payload must remain non-empty for ${rawQ}`);
      assertEqual(fromStore?.rawPayload, loaded.rawPayload);
    }
  }

  // Valid quarantine metadata and existing recovery snapshot validation remain intact
  backing.clear();
  backing.setItem(STORAGE_KEYS.PRIMARY, corruptPrimary);
  const validQStore = createStore({ storage: backing, getToday: () => today });
  validQStore.init();
  assertEqual(validQStore.getQuarantinedPayload()?.rawPayload, corruptPrimary);

  backing.setItem(STORAGE_KEYS.RECOVERY, validRecoveryEnvelope);
  assert(Boolean(adapter.loadRecoverySnapshot()));
  assertEqual(validQStore.getRecoverySnapshot()?.state?.ledger?.length, 2);

  backing.setItem(STORAGE_KEYS.RECOVERY, 'null');
  assertEqual(adapter.loadRecoverySnapshot(), null);
  assertEqual(validQStore.getRecoverySnapshot(), null);
});

test('phase4c batch1 M3-1: previewBackupJSON rejects empty/malformed inputs deterministically and parses JSON only once', () => {
  const today = '2026-12-28';

  function assertEmptyError(fn, label) {
    let thrown = null;
    try {
      fn();
    } catch (err) {
      thrown = err;
    }
    assert(thrown !== null, `${label}: expected error`);
    assert(
      /empty/i.test(thrown.message),
      `${label}: expected "Backup file is empty" error, got "${thrown.message}"`
    );
  }

  assertEmptyError(() => previewBackupJSON('', { today }), 'Empty string');
  assertEmptyError(() => previewBackupJSON('   \n\t  ', { today }), 'Whitespace-only string');
  assertThrows(() => previewBackupJSON('{malformed json', { today }), 'Malformed JSON must throw');

  // Seed valid v5 and legacy v1 backups plus a large 180-entry backup
  const seed = createStore({ storage: createMemoryStorage(), getToday: () => today });
  seed.init();
  seed.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 500000,
  });
  for (let i = 0; i < 180; i += 1) {
    const day = String((i % 28) + 1).padStart(2, '0');
    seed.logTransaction({
      type: 'expense',
      bucket: i % 2 === 0 ? 'upi' : 'cash',
      category: 'food_mess',
      amountPaise: 1000,
      effectiveDate: `2026-12-${day}`,
      note: `Bulk item #${i}`,
    });
  }
  const largeV5Json = seed.exportBackup();

  const v1State = {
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
        id: 'open_v1_preview',
        type: 'adjustment',
        bucket: 'upi',
        direction: 'credit',
        reason: 'opening_balance',
        amountPaise: 100000,
        effectiveDate: '2026-11-27',
        periodKey: '2026-11-01',
        note: 'Opening',
        createdAt: '2026-11-27T10:00:00.000Z',
        updatedAt: '2026-11-27T10:00:00.000Z',
      },
    ],
  };
  const v1Json = JSON.stringify(v1State);

  const origParse = JSON.parse;
  let parseCount = 0;
  JSON.parse = (text, ...rest) => {
    parseCount += 1;
    return origParse.call(JSON, text, ...rest);
  };
  try {
    parseCount = 0;
    const largePreview = previewBackupJSON(largeV5Json, { today });
    assertEqual(parseCount, 1, 'previewBackupJSON must parse valid v5 backup JSON only once');
    assertEqual(largePreview.sourceSchemaVersion, 5);
    assertEqual(largePreview.migratedFromOlder, false);
    assertEqual(largePreview.entryCount, 182);
    assertEqual(largePreview.balances.upi, 500000 - 90 * 1000);
    assertEqual(largePreview.balances.cash, 50000 - 90 * 1000);

    parseCount = 0;
    const v1Preview = previewBackupJSON(v1Json, { today });
    assertEqual(parseCount, 1, 'previewBackupJSON must parse legacy backup JSON only once');
    assertEqual(v1Preview.sourceSchemaVersion, 1);
    assertEqual(v1Preview.migratedFromV1, true);
    assertEqual(v1Preview.migratedFromOlder, true);
    assertEqual(v1Preview.validatedState.schemaVersion, SCHEMA_VERSION);
    assertEqual(v1Preview.balances.upi, 100000);
  } finally {
    JSON.parse = origParse;
  }
});

test('phase4c batch1 M3-2: legacy v1 and v2 migrations reject corrupt records deterministically without uncontrolled TypeErrors', () => {
  const today = '2026-12-28';

  function buildBaseV1() {
    return {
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
          id: 'open_base_v1',
          type: 'adjustment',
          bucket: 'upi',
          direction: 'credit',
          reason: 'opening_balance',
          amountPaise: 100000,
          effectiveDate: '2026-11-27',
          periodKey: '2026-11-01',
          note: 'Opening',
          createdAt: '2026-11-27T10:00:00.000Z',
          updatedAt: '2026-11-27T10:00:00.000Z',
        },
      ],
    };
  }

  function buildBaseV2() {
    const base = buildBaseV1();
    base.schemaVersion = 2;
    base.splitRecords = [];
    base.lastCompletedRolloverPeriodKey = null;
    base.dismissedRolloverSummaryKey = null;
    base.periods['2026-11-01'].summary = null;
    return base;
  }

  function assertDeterministicValidationError(fn, label) {
    let thrown = null;
    try {
      fn();
    } catch (err) {
      thrown = err;
    }
    assert(thrown !== null, `${label}: expected validation error`);
    const msg = thrown instanceof Error ? thrown.message : String(thrown);
    assert(
      !/Cannot (?:read|set|create) propert|is not iterable|null is not an object|undefined is not an object/i.test(msg),
      `${label}: uncontrolled runtime property crash occurred: "${msg}"`
    );
  }

  function assertRejectedAcrossMigrationAndStorage(corruptObj, label) {
    assertDeterministicValidationError(() => migrateState(corruptObj), `${label} (migrateState)`);
    assertDeterministicValidationError(
      () => parseAndValidateBackup(JSON.stringify(corruptObj), { today }),
      `${label} (parseAndValidateBackup)`
    );

    const raw = JSON.stringify(corruptObj);
    const backing = createMemoryStorage();
    backing.setItem(STORAGE_KEYS.PRIMARY, raw);
    const store = createStore({ storage: backing, getToday: () => today });
    const res = store.init();
    assertEqual(res.status, 'quarantined', `${label}: init must quarantine corrupt legacy data`);
    assertEqual(backing.getItem(STORAGE_KEYS.PRIMARY), raw, `${label}: PRIMARY must stay untouched`);
    assertEqual(store.getState().onboardingCompleted, false, `${label}: no partial state may load`);
    assertEqual(
      listStorageKeys(backing, STORAGE_KEYS.MIGRATION_BACKUP_PREFIX).length,
      0,
      `${label}: failed validation must not persist migration backups`
    );
  }

  // 1. v1 periods containing primitive values
  const v1PrimPeriod = buildBaseV1();
  v1PrimPeriod.periods['2026-11-01'] = 123;
  assertRejectedAcrossMigrationAndStorage(v1PrimPeriod, 'v1 primitive period');

  // 2. v1 fixedExpenseInstances containing null and primitive entries
  const v1NullFixed = buildBaseV1();
  v1NullFixed.fixedExpenseInstances['2026-11-01'] = [null];
  assertRejectedAcrossMigrationAndStorage(v1NullFixed, 'v1 null fixedExpenseInstance');

  const v1PrimFixed = buildBaseV1();
  v1PrimFixed.fixedExpenseInstances['2026-11-01'] = ['bad-instance'];
  assertRejectedAcrossMigrationAndStorage(v1PrimFixed, 'v1 primitive fixedExpenseInstance');

  // 3. v2 ledger containing null and primitive entries (must reject rather than skipping)
  const v2NullLedger = buildBaseV2();
  v2NullLedger.ledger.push(null);
  assertRejectedAcrossMigrationAndStorage(v2NullLedger, 'v2 null ledger entry');

  const v2PrimLedger = buildBaseV2();
  v2PrimLedger.ledger = ['bad-entry'];
  assertRejectedAcrossMigrationAndStorage(v2PrimLedger, 'v2 primitive ledger entry');

  // 4. v2 invalid effectiveDate during onboardingDate resolution
  const v2BadDate = buildBaseV2();
  v2BadDate.ledger[0].effectiveDate = '2026-02-30';
  assertRejectedAcrossMigrationAndStorage(v2BadDate, 'v2 invalid effectiveDate');

  // 5. Missing or malformed collection structures
  const v1BadLedgerCollection = buildBaseV1();
  v1BadLedgerCollection.ledger = 'not-an-array';
  assertRejectedAcrossMigrationAndStorage(v1BadLedgerCollection, 'v1 non-array ledger');

  const v1BadPeriodsCollection = buildBaseV1();
  v1BadPeriodsCollection.periods = [];
  assertRejectedAcrossMigrationAndStorage(v1BadPeriodsCollection, 'v1 array periods');

  const v1BadFixedMap = buildBaseV1();
  v1BadFixedMap.fixedExpenseInstances = [];
  assertRejectedAcrossMigrationAndStorage(v1BadFixedMap, 'v1 array fixedExpenseInstances');

  // 6. Valid v1, v2, v3, v4, and v5 fixtures continue upgrading cleanly
  const validV1 = buildBaseV1();
  validV1.fixedExpenseRules.push({
    id: 'fr_valid_v1',
    title: 'Hostel Fee',
    defaultAmountPaise: 50000,
    category: 'rent_hostel',
    preferredBucket: 'upi',
    dueDay: 5,
    isActive: true,
    createdAt: '2026-11-01T10:00:00.000Z',
  });
  validV1.fixedExpenseInstances['2026-11-01'].push({
    instanceId: 'fi_valid_v1',
    ruleId: 'fr_valid_v1',
    periodKey: '2026-11-01',
    titleSnapshot: 'Hostel Fee',
    expectedAmountPaise: 50000,
    dueDaySnapshot: 5,
    categorySnapshot: 'rent_hostel',
    preferredBucketSnapshot: 'upi',
    createdAt: '2026-11-01T10:00:00.000Z',
  });
  const migratedV1 = parseAndValidateBackup(JSON.stringify(validV1), { today });
  assertEqual(migratedV1.schemaVersion, SCHEMA_VERSION);
  assertEqual(migratedV1.onboardingDate, '2026-11-27');
  assertEqual(migratedV1.fixedExpenseInstances['2026-11-01'][0].isSkipped, false);

  const validV2 = buildBaseV2();
  const migratedV2 = parseAndValidateBackup(JSON.stringify(validV2), { today });
  assertEqual(migratedV2.schemaVersion, SCHEMA_VERSION);
  assertEqual(migratedV2.onboardingDate, '2026-11-27');

  const validV3 = migrateState(buildBaseV2()).state;
  validV3.schemaVersion = 3;
  delete validV3.recurringRules;
  delete validV3.recurringOccurrences;
  assertEqual(parseAndValidateBackup(JSON.stringify(validV3), { today }).schemaVersion, SCHEMA_VERSION);

  const validV4 = migrateState(buildBaseV2()).state;
  validV4.schemaVersion = 4;
  delete validV4.recurringOccurrences;
  assertEqual(parseAndValidateBackup(JSON.stringify(validV4), { today }).schemaVersion, SCHEMA_VERSION);
});

test('phase4c batch1 M1-5: Settings Export CSV handles exportCSV() and downloadBlob() errors cleanly and succeeds normally', async () => {
  if (typeof document === 'undefined') return;

  const today = '2026-12-28';
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  const origAnchorClick = HTMLAnchorElement.prototype.click;

  const capturedDownloads = [];
  let failObjectUrl = false;
  let unhandledErrors = 0;
  const onWindowError = () => { unhandledErrors += 1; };
  const onUnhandledRejection = () => { unhandledErrors += 1; };
  window.addEventListener('error', onWindowError);
  window.addEventListener('unhandledrejection', onUnhandledRejection);

  URL.createObjectURL = (blob) => {
    if (failObjectUrl) {
      throw new Error('Simulated CSV Blob URL error');
    }
    const record = { blob, url: `blob:m1-5-${capturedDownloads.length}`, filename: '' };
    capturedDownloads.push(record);
    return record.url;
  };
  URL.revokeObjectURL = () => {};
  HTMLAnchorElement.prototype.click = function () {
    const latest = capturedDownloads[capturedDownloads.length - 1];
    if (latest) latest.filename = this.download;
  };

  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 30000,
    openingUpiPaise: 90000,
  });
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'groceries',
    amountPaise: 12500,
    effectiveDate: '2026-12-10',
    note: 'Fresh vegetables',
  });
  const stateBefore = JSON.stringify(store.getState());

  const { app, cleanup } = mountUiTestHarness(store);
  try {
    app.navigate('settings');
    const getExportCsvBtn = () =>
      Array.from(document.querySelectorAll('.settings-card button')).find((b) =>
        b.textContent.includes('Export CSV')
      );

    // 1. store.exportCSV() throws -> caught gracefully, clear error alert + toast shown, state unchanged
    const origExportCSV = store.exportCSV;
    store.exportCSV = () => {
      throw new Error('Simulated CSV generation failure');
    };
    try {
      document.getElementById('toast-region').textContent = '';
      getExportCsvBtn().click();
      const errAlert = Array.from(document.querySelectorAll('.settings-card .form-error[role="alert"]')).find(
        (node) => !node.hidden && /Simulated CSV generation failure|CSV export failed/i.test(node.textContent)
      );
      assert(Boolean(errAlert), 'CSV generation error must surface a visible form-error alert');
      assert(Boolean(document.querySelector('.toast--danger')), 'CSV generation error must display danger toast');
      assertEqual(capturedDownloads.length, 0);
      assertEqual(JSON.stringify(store.getState()), stateBefore);
    } finally {
      store.exportCSV = origExportCSV;
    }

    // 2. downloadBlob() throws -> caught gracefully, error alert + toast shown, state unchanged
    document.getElementById('toast-region').textContent = '';
    failObjectUrl = true;
    getExportCsvBtn().click();
    failObjectUrl = false;
    const dlErrAlert = Array.from(document.querySelectorAll('.settings-card .form-error[role="alert"]')).find(
      (node) => !node.hidden && /Simulated CSV Blob URL error|CSV export failed/i.test(node.textContent)
    );
    assert(Boolean(dlErrAlert), 'CSV Blob download failure must surface a visible form-error alert');
    assert(Boolean(document.querySelector('.toast--danger')), 'CSV Blob download failure must display danger toast');
    assertEqual(capturedDownloads.length, 0);
    assertEqual(JSON.stringify(store.getState()), stateBefore);

    // 3. Normal healthy CSV export succeeds, clears CSV alert, downloads RFC-4180 rows, and preserves state
    document.getElementById('toast-region').textContent = '';
    getExportCsvBtn().click();
    assertEqual(capturedDownloads.length, 1);
    assertEqual(capturedDownloads[0].filename, `budget-manager-ledger-${today}.csv`);
    const csvText = await capturedDownloads[0].blob.text();
    const parsedCsv = parseRFC4180CSV(csvText);
    assertEqual(parsedCsv.length, 4);
    assert(document.querySelector('.toast--success'), 'Healthy CSV export must display success toast');
    const remainingVisibleErr = Array.from(document.querySelectorAll('.settings-card .form-error[role="alert"]')).find(
      (node) => !node.hidden && /Simulated CSV/i.test(node.textContent)
    );
    assertEqual(remainingVisibleErr, undefined, 'Previous CSV export error must clear after successful export');
    assertEqual(JSON.stringify(store.getState()), stateBefore);
    assertEqual(unhandledErrors, 0, 'Export CSV failures must never emit unhandled window errors');
  } finally {
    window.removeEventListener('error', onWindowError);
    window.removeEventListener('unhandledrejection', onUnhandledRejection);
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    HTMLAnchorElement.prototype.click = origAnchorClick;
    cleanup();
  }
});

// --- Phase 4C Batch 2: Retention, Cross-Tab Sync & CSV Import UX Tests ---

test('phase4c batch2 M1-3: bounded migration backup retention deduplicates retries, sorts numerically, and preserves active recovery', () => {
  const today = '2026-12-30';
  const origDateNow = Date.now;
  let nowMs = 1700000000000;
  Date.now = () => nowMs;

  try {
    function buildV4Raw(tag = 'base') {
      const seed = createStore({ storage: createMemoryStorage(), getToday: () => today });
      seed.init();
      seed.completeOnboarding({
        onboardingDate: '2026-12-01',
        cycleStartDay: 1,
        openingUpiPaise: 120000,
      });
      seed.logTransaction({
        type: 'expense',
        bucket: 'upi',
        category: 'food_mess',
        amountPaise: 15000,
        effectiveDate: '2026-12-10',
        note: `V4 ${tag}`,
      });
      const st = seed.getState();
      st.schemaVersion = 4;
      delete st.recurringOccurrences;
      return JSON.stringify(st);
    }

    // 1 & 2. Identical payload retry deduplication + repeated failures never accumulate duplicate backups
    const flags1 = { failPrimary: true, failBackup: false };
    const { backing: back1, storage: stor1 } = createCompatStorage(flags1);
    const v4Raw1 = buildV4Raw('retry');
    back1.setItem(STORAGE_KEYS.PRIMARY, v4Raw1);

    const store1 = createStore({ storage: stor1, getToday: () => today });
    const init1 = store1.init();
    assertEqual(init1.status, 'loaded_persistence_warning');
    assertEqual(listStorageKeys(back1, STORAGE_KEYS.MIGRATION_BACKUP_PREFIX).length, 1);

    nowMs += 1000;
    assertEqual(store1.reloadFromStorage().status, 'loaded_persistence_warning');
    nowMs += 1000;
    assertEqual(store1.reloadFromStorage().status, 'loaded_persistence_warning');
    assertEqual(
      listStorageKeys(back1, STORAGE_KEYS.MIGRATION_BACKUP_PREFIX).length,
      1,
      'Repeated migration retries for identical payload must deduplicate without accumulating copies'
    );
    assertEqual(back1.getItem(STORAGE_KEYS.PRIMARY), v4Raw1);

    flags1.failPrimary = false;
    nowMs += 1000;
    const okReload = store1.reloadFromStorage();
    assertEqual(okReload.status, 'loaded');
    const keysAfterOk = listStorageKeys(back1, STORAGE_KEYS.MIGRATION_BACKUP_PREFIX);
    assertEqual(keysAfterOk.length, 1);
    assertEqual(back1.getItem(keysAfterOk[0]), v4Raw1);

    // 3, 4 & 5. Retention max 3 backups + numeric timestamp sorting across version prefixes + active backup preserved
    const { backing: back2, storage: stor2 } = createCompatStorage();
    back2.setItem(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}1_1000000000100`, '{"old":"v1_oldest"}');
    back2.setItem(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}4_1000000000150`, '{"old":"v4_older"}');
    back2.setItem(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}2_1000000000200`, '{"old":"v2_mid"}');
    back2.setItem(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}3_1000000000300`, '{"old":"v3_keep"}');
    // Newer timestamp with smaller version prefix ("v1_" < "v4_" lexicographically, but 400 > 150 numerically)
    back2.setItem(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}1_1000000000400`, '{"old":"v1_newer"}');

    nowMs = 1700000010000;
    const v4Raw2 = buildV4Raw('prune');
    back2.setItem(STORAGE_KEYS.PRIMARY, v4Raw2);
    const store2 = createStore({ storage: stor2, getToday: () => today });
    assertEqual(store2.init().status, 'loaded');

    const retainedKeys = listStorageKeys(back2, STORAGE_KEYS.MIGRATION_BACKUP_PREFIX);
    assertEqual(retainedKeys.length, 3, 'Retention must cap migration backups at 3 after primary save');
    assert(
      retainedKeys.some((k) => back2.getItem(k) === v4Raw2),
      'Active migration backup must always be preserved'
    );
    assert(
      back2.getItem(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}1_1000000000400`) !== null,
      'Newer numeric timestamp (v1_...400) must be kept over older v4_...150'
    );
    assert(
      back2.getItem(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}3_1000000000300`) !== null,
      'Second newest prior backup (v3_...300) must be retained'
    );
    assertEqual(back2.getItem(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}4_1000000000150`), null);
    assertEqual(back2.getItem(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}2_1000000000200`), null);
    assertEqual(back2.getItem(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}1_1000000000100`), null);

    // 6 & 7. No pruning before primary persistence succeeds; existing known-good backups survive failed migration
    const flags3 = { failPrimary: true, failBackup: false };
    const { backing: back3, storage: stor3 } = createCompatStorage(flags3);
    back3.setItem(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}1_1000000000100`, '{"known":"good1"}');
    back3.setItem(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}2_1000000000200`, '{"known":"good2"}');
    back3.setItem(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}3_1000000000300`, '{"known":"good3"}');
    back3.setItem(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}4_1000000000400`, '{"known":"good4"}');
    nowMs = 1700000020000;
    const v4Raw3 = buildV4Raw('fail_no_prune');
    back3.setItem(STORAGE_KEYS.PRIMARY, v4Raw3);

    const store3 = createStore({ storage: stor3, getToday: () => today });
    assertEqual(store3.init().status, 'loaded_persistence_warning');
    assertEqual(back3.getItem(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}1_1000000000100`), '{"known":"good1"}');
    assertEqual(back3.getItem(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}2_1000000000200`), '{"known":"good2"}');
    assertEqual(back3.getItem(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}3_1000000000300`), '{"known":"good3"}');
    assertEqual(back3.getItem(`${STORAGE_KEYS.MIGRATION_BACKUP_PREFIX}4_1000000000400`), '{"known":"good4"}');

    // 8. Same-millisecond distinct payloads must not overwrite each other
    const sameMsBacking = createMemoryStorage();
    const adapter = createStorageAdapter(sameMsBacking);
    nowMs = 1700000030000;
    adapter.saveMigrationBackup(4, '{"payload":"A"}');
    adapter.saveMigrationBackup(4, '{"payload":"B"}');
    const sameMsKeys = listStorageKeys(sameMsBacking, STORAGE_KEYS.MIGRATION_BACKUP_PREFIX);
    const sameMsValues = sameMsKeys.map((k) => sameMsBacking.getItem(k));
    assert(sameMsValues.includes('{"payload":"A"}'), 'First same-ms distinct payload must be preserved');
    assert(sameMsValues.includes('{"payload":"B"}'), 'Second same-ms distinct payload must be preserved');
  } finally {
    Date.now = origDateNow;
  }
});

test('phase4c batch2 M1-4: cross-tab storage sync reports accurate outcomes, handles clear(), and isolates memory harnesses', () => {
  if (typeof document === 'undefined' || typeof window === 'undefined' || !window.localStorage) return;

  const today = '2026-12-30';
  const savedLocalSnapshot = new Map();
  for (let i = 0; i < window.localStorage.length; i += 1) {
    const k = window.localStorage.key(i);
    if (k !== null) savedLocalSnapshot.set(k, window.localStorage.getItem(k));
  }

  function dispatchStorageSync({ key, newValue = null, storageArea = window.localStorage }) {
    const ev = new Event('storage');
    Object.defineProperties(ev, {
      key: { value: key, enumerable: true },
      newValue: { value: newValue, enumerable: true },
      storageArea: { value: storageArea, enumerable: true },
    });
    window.dispatchEvent(ev);
  }

  try {
    window.localStorage.clear();

    const store = createStore({ getToday: () => today });
    store.init();
    store.completeOnboarding({
      onboardingDate: '2026-12-01',
      cycleStartDay: 1,
      openingCashPaise: 50000,
      openingUpiPaise: 100000,
    });

    const { app, cleanup } = mountUiTestHarness(store);
    try {
      const toastRegion = document.getElementById('toast-region');

      // 6 & 7. Foreign storageArea and unrelated storage keys must be ignored
      const stateBeforeIgnore = JSON.stringify(store.getState());
      toastRegion.textContent = '';
      dispatchStorageSync({ key: STORAGE_KEYS.PRIMARY, storageArea: window.sessionStorage });
      dispatchStorageSync({ key: null, storageArea: window.sessionStorage });
      dispatchStorageSync({ key: 'unrelated_app_key', storageArea: window.localStorage });
      assertEqual(JSON.stringify(store.getState()), stateBeforeIgnore);
      assertEqual(toastRegion.children.length, 0, 'Foreign storageArea and unrelated keys must emit no toasts');

      // 1. Valid external PRIMARY update reloads store state and emits info notification
      const extSeed = createStore({ storage: createMemoryStorage(), getToday: () => today });
      extSeed.init();
      extSeed.completeOnboarding({
        onboardingDate: '2026-12-01',
        cycleStartDay: 1,
        openingCashPaise: 50000,
        openingUpiPaise: 100000,
      });
      extSeed.logTransaction({
        type: 'expense',
        bucket: 'upi',
        category: 'groceries',
        amountPaise: 22000,
        effectiveDate: '2026-12-15',
        note: 'External tab grocery',
      });
      const extValidRaw = extSeed.exportBackup();
      window.localStorage.setItem(STORAGE_KEYS.PRIMARY, extValidRaw);
      toastRegion.textContent = '';
      dispatchStorageSync({ key: STORAGE_KEYS.PRIMARY, newValue: extValidRaw });
      assertEqual(store.getBalances().upi, 78000, 'Valid external PRIMARY update must sync balances');
      assert(Boolean(document.querySelector('.toast--info')), 'Valid cross-tab sync must show info toast');
      assertEqual(document.querySelector('.toast--danger'), null);

      // 2. Corrupt external PRIMARY data enters quarantine and displays danger toast (NOT info)
      window.localStorage.setItem(STORAGE_KEYS.PRIMARY, '{corrupt external json');
      toastRegion.textContent = '';
      dispatchStorageSync({ key: STORAGE_KEYS.PRIMARY, newValue: '{corrupt external json' });
      assertEqual(store.getStartupNotice()?.type, 'corrupt_quarantined');
      assert(Boolean(document.querySelector('.toast--danger')), 'Corrupt external sync must show danger toast');
      assertEqual(document.querySelector('.toast--info'), null, 'Corrupt sync must never show misleading info toast');

      // 3. External legacy state hitting persistence warning displays warning toast (NOT info)
      const v4State = JSON.parse(extValidRaw);
      v4State.schemaVersion = 4;
      delete v4State.recurringOccurrences;
      const v4Raw = JSON.stringify(v4State);
      window.localStorage.setItem(STORAGE_KEYS.PRIMARY, v4Raw);
      const origSetItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) {
        if (this === window.localStorage && k === STORAGE_KEYS.PRIMARY) {
          throw new DOMException('Simulated QuotaExceededError', 'QuotaExceededError');
        }
        return origSetItem.call(this, k, v);
      };
      try {
        toastRegion.textContent = '';
        dispatchStorageSync({ key: STORAGE_KEYS.PRIMARY, newValue: v4Raw });
        assertEqual(store.getStartupNotice()?.type, 'migration_persistence_failed');
        assert(Boolean(document.querySelector('.toast--warning')), 'Persistence warning sync must show warning toast');
        assertEqual(document.querySelector('.toast--info'), null);
      } finally {
        Storage.prototype.setItem = origSetItem;
      }

      // 4. Storage unavailable (SecurityError on getItem) displays danger toast cleanly
      const origGetItem = Storage.prototype.getItem;
      Storage.prototype.getItem = function (k) {
        if (this === window.localStorage && k === STORAGE_KEYS.PRIMARY) {
          throw new DOMException('Blocked storage read', 'SecurityError');
        }
        return origGetItem.call(this, k);
      };
      try {
        toastRegion.textContent = '';
        dispatchStorageSync({ key: STORAGE_KEYS.PRIMARY });
        assertEqual(store.getStartupNotice()?.type, 'storage_unavailable');
        assert(Boolean(document.querySelector('.toast--danger')), 'Storage unavailable sync must show danger toast');
        assertEqual(document.querySelector('.toast--info'), null);
      } finally {
        Storage.prototype.getItem = origGetItem;
      }

      // Restore valid loaded state, then verify 5 & 8: event.key === null (localStorage.clear())
      window.localStorage.setItem(STORAGE_KEYS.PRIMARY, extValidRaw);
      dispatchStorageSync({ key: STORAGE_KEYS.PRIMARY, newValue: extValidRaw });
      assertEqual(store.getState().onboardingCompleted, true);

      window.localStorage.clear();
      toastRegion.textContent = '';
      dispatchStorageSync({ key: null, newValue: null, storageArea: window.localStorage });
      assertEqual(store.getState().onboardingCompleted, false, 'key === null clear must reset in-memory state to fresh');
      assertEqual(window.localStorage.getItem(STORAGE_KEYS.PRIMARY), null, 'Clear sync must never overwrite cleared storage');
      assert(Boolean(document.querySelector('.toast--warning')), 'Clear sync must show warning toast');
      assertEqual(document.querySelector('.toast--info'), null);
    } finally {
      cleanup();
    }

    // 9. Lifecycle cleanup: after app.destroy(), storage events no longer reload or toast
    const postDestroyStore = createStore({ getToday: () => today });
    const h2 = mountUiTestHarness(postDestroyStore);
    h2.cleanup();
    const regionAfterDestroy = document.getElementById('toast-region');
    if (regionAfterDestroy) regionAfterDestroy.textContent = '';
    const freshSeed = createStore({ storage: createMemoryStorage(), getToday: () => today });
    freshSeed.init();
    freshSeed.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 40000 });
    window.localStorage.setItem(STORAGE_KEYS.PRIMARY, freshSeed.exportBackup());
    dispatchStorageSync({ key: STORAGE_KEYS.PRIMARY });
    assertEqual(postDestroyStore.getState().onboardingCompleted, false, 'Destroyed app must remove storage listener');

    // 10. Existing in-memory storage harnesses remain isolated from window.localStorage events
    const memStore = createStore({ storage: createMemoryStorage(), getToday: () => today });
    memStore.init();
    memStore.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingCashPaise: 10000 });
    const hMem = mountUiTestHarness(memStore);
    try {
      const toastRegion = document.getElementById('toast-region');
      toastRegion.textContent = '';
      dispatchStorageSync({ key: STORAGE_KEYS.PRIMARY, storageArea: window.localStorage });
      dispatchStorageSync({ key: null, storageArea: window.localStorage });
      assertEqual(memStore.getState().onboardingCompleted, true, 'Memory-backed store must ignore window.localStorage events');
      assertEqual(memStore.getBalances().cash, 10000);
      assertEqual(toastRegion.children.length, 0);
    } finally {
      hMem.cleanup();
    }
  } finally {
    window.localStorage.clear();
    for (const [k, v] of savedLocalSnapshot.entries()) {
      window.localStorage.setItem(k, v);
    }
  }
});

test('phase4c batch2 L1-2: Settings CSV Import clears stale state, prevents re-entrancy, persists errors, and preserves atomicity', async () => {
  if (typeof document === 'undefined') return;

  const today = '2026-12-30';
  const backing = createMemoryStorage();
  let simulateConcurrentConflict = false;
  let readCalls = 0;
  let externalTabRaw = null;

  const storage = {
    get length() { return backing.length; },
    clear() { backing.clear(); },
    key(i) { return backing.key(i); },
    getItem(k) {
      if (k === STORAGE_KEYS.PRIMARY && simulateConcurrentConflict) {
        readCalls += 1;
        if (readCalls >= 2 && externalTabRaw) {
          backing.setItem(STORAGE_KEYS.PRIMARY, externalTabRaw);
        }
      }
      return backing.getItem(k);
    },
    setItem(k, v) { backing.setItem(k, v); },
    removeItem(k) { backing.removeItem(k); },
  };

  const store = createStore({ storage, getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 200000,
  });

  const header = 'id,effectiveDate,periodKey,type,categoryOrDetail,bucket,fromBucket,toBucket,amountINR,amountPaise,note';
  const makeCsv = (rows) => [header, ...rows].join('\r\n');
  const rowValid1 = 'csv_u1,2026-12-10,2026-12-01,expense,food_mess,upi,,,150.00,15000,Lunch CSV';
  const rowValid2 = 'csv_u2,2026-12-11,2026-12-01,expense,travel,cash,,,50.00,5000,Auto CSV';
  const rowValid3 = 'csv_u3,2026-12-12,2026-12-01,income,freelance,upi,,,300.00,30000,Gig CSV';
  const rowClosed = 'csv_closed,2026-11-15,2026-11-01,expense,food_mess,upi,,,100.00,10000,Closed row';

  function selectCsvFile(inputEl, fileObj) {
    Object.defineProperty(inputEl, 'files', {
      configurable: true,
      get: () => (fileObj ? [fileObj] : []),
    });
    if (fileObj) {
      Object.defineProperty(inputEl, 'value', {
        configurable: true,
        writable: true,
        value: `C:\\fakepath\\${fileObj.name}`,
      });
    }
    inputEl.dispatchEvent(new Event('change'));
  }

  const { app, cleanup } = mountUiTestHarness(store);
  try {
    app.navigate('settings');
    const getCsvInput = () => document.getElementById('import-csv-input');
    const getConfirmBtn = () =>
      Array.from(document.querySelectorAll('.settings-card .confirm-box button')).find((b) =>
        b.textContent.includes('Confirm Import')
      );
    const getCancelBtn = () =>
      Array.from(document.querySelectorAll('.settings-card .confirm-box button')).find(
        (b) => b.textContent.trim() === 'Cancel'
      );
    const getCsvConfirmBox = () =>
      Array.from(document.querySelectorAll('.settings-card .confirm-box')).find((box) =>
        box.textContent.includes('CSV Transaction Import Preview')
      );
    const getVisibleCsvErr = () =>
      Array.from(document.querySelectorAll('.settings-card .form-error[role="alert"]')).find(
        (el) => !el.hidden && el.textContent.trim().length > 0
      );

    // 1 & 2. Failed confirmation clears stale pending CSV content, resets input.value, and preserves error across re-renders
    const csv1Text = makeCsv([rowValid1]);
    selectCsvFile(getCsvInput(), { name: 'dup.csv', text: async () => csv1Text });
    await flushUiMicrotasks();
    assert(Boolean(getCsvConfirmBox()) && !getCsvConfirmBox().hidden);

    // Insert conflicting entry ID into backing storage (simulating cross-tab write) before clicking Confirm Import
    const preConflictStore = createStore({ storage: createMemoryStorage(), getToday: () => today });
    preConflictStore.init();
    await preConflictStore.restoreCompleteBackup(backing.getItem(STORAGE_KEYS.PRIMARY));
    preConflictStore.importTransactionsFromCSV(csv1Text);
    backing.setItem(STORAGE_KEYS.PRIMARY, preConflictStore.exportBackup());

    const confirmBtn1 = getConfirmBtn();
    confirmBtn1.click();
    assert(Boolean(getVisibleCsvErr()), 'Failed CSV confirm must show error alert');
    assertEqual(getCsvInput().value, '', 'Failed CSV confirm must reset file input value');
    assert(
      !getCsvConfirmBox() || getCsvConfirmBox().hidden,
      'Failed CSV confirm must hide confirm box'
    );

    // Re-clicking stale confirm button reference must NOT re-attempt import
    const errTextAfterFail = getVisibleCsvErr().textContent;
    document.getElementById('toast-region').textContent = '';
    confirmBtn1.click();
    assertEqual(document.querySelector('.toast--danger'), null, 'Stale confirm click must no-op cleanly');

    // 8. CSV error must survive Settings re-render
    app.render();
    assert(Boolean(getVisibleCsvErr()), 'CSV error must persist across Settings re-render');
    assertEqual(getVisibleCsvErr().textContent, errTextAfterFail);

    // 3. Cancel clears pending content and resets file input
    const csv2Text = makeCsv([rowValid2]);
    selectCsvFile(getCsvInput(), { name: 'cancel.csv', text: async () => csv2Text });
    await flushUiMicrotasks();
    assertEqual(getVisibleCsvErr(), undefined, 'Selecting new CSV must clear prior CSV error');
    const cancelBtn = getCancelBtn();
    const staleConfirmAfterCancel = getConfirmBtn();
    cancelBtn.click();
    assertEqual(getCsvConfirmBox().hidden, true);
    assertEqual(getCsvInput().value, '');
    staleConfirmAfterCancel.click();
    assertEqual(store.getBalances().cash, 50000, 'Cancelled pending CSV must never import');

    // 4. Empty file selection clears previous selection state cleanly
    selectCsvFile(getCsvInput(), { name: 'preempty.csv', text: async () => csv2Text });
    await flushUiMicrotasks();
    assertEqual(getCsvConfirmBox().hidden, false);
    const staleConfirmAfterEmpty = getConfirmBtn();
    selectCsvFile(getCsvInput(), null);
    assertEqual(getCsvConfirmBox().hidden, true);
    staleConfirmAfterEmpty.click();
    assertEqual(store.getBalances().cash, 50000, 'Empty selection must clear pending CSV content');

    // 6 & 7. Slow file.text() cannot override newer selection or reopen after Cancel
    let resolveSlow1;
    const slowFile1 = {
      name: 'slow1.csv',
      text: () => new Promise((r) => { resolveSlow1 = r; }),
    };
    selectCsvFile(getCsvInput(), slowFile1);
    selectCsvFile(getCsvInput(), { name: 'fast2.csv', text: async () => makeCsv([rowValid2]) });
    await flushUiMicrotasks();
    assert(getCsvConfirmBox().textContent.includes('fast2.csv'));
    resolveSlow1(makeCsv([rowValid3]));
    await flushUiMicrotasks();
    assert(
      getCsvConfirmBox().textContent.includes('fast2.csv') && !getCsvConfirmBox().textContent.includes('slow1.csv'),
      'Slow file.text() must never overwrite newer file selection'
    );

    // Cancel while slow file.text() is pending must prevent stale confirm box from reopening
    let resolveSlow2;
    const slowFile2 = {
      name: 'slow_cancel.csv',
      text: () => new Promise((r) => { resolveSlow2 = r; }),
    };
    getCancelBtn().click();
    selectCsvFile(getCsvInput(), slowFile2);
    selectCsvFile(getCsvInput(), null);
    resolveSlow2(makeCsv([rowValid3]));
    await flushUiMicrotasks();
    assertEqual(getCsvConfirmBox().hidden, true, 'Pending file.text() resolved after clear/cancel must stay hidden');

    // 5. Rapid repeated confirmation cannot trigger duplicate imports
    const upiBeforeRapid = store.getBalances().upi;
    const ledgerCountBeforeRapid = store.getState().ledger.length;
    selectCsvFile(getCsvInput(), { name: 'rapid.csv', text: async () => makeCsv([rowValid3]) });
    await flushUiMicrotasks();
    const rapidBtn = getConfirmBtn();
    rapidBtn.click();
    rapidBtn.click();
    assertEqual(store.getBalances().upi, upiBeforeRapid + 30000);
    assertEqual(store.getState().ledger.length, ledgerCountBeforeRapid + 1);

    // 9. CONCURRENT_STORAGE_WRITE shows actionable feedback and clears stale input
    const otherBacking = createMemoryStorage();
    otherBacking.setItem(STORAGE_KEYS.PRIMARY, backing.getItem(STORAGE_KEYS.PRIMARY));
    const otherStore = createStore({ storage: otherBacking, getToday: () => today });
    otherStore.init();
    otherStore.logTransaction({
      type: 'expense',
      bucket: 'cash',
      category: 'travel',
      amountPaise: 2000,
      effectiveDate: today,
      note: 'Concurrent tab entry',
    });
    externalTabRaw = otherBacking.getItem(STORAGE_KEYS.PRIMARY);

    const rowFresh = 'csv_u4,2026-12-13,2026-12-01,expense,travel,cash,,,40.00,4000,Fresh CSV';
    selectCsvFile(getCsvInput(), { name: 'conflict.csv', text: async () => makeCsv([rowFresh]) });
    await flushUiMicrotasks();

    readCalls = 0;
    simulateConcurrentConflict = true;
    document.getElementById('toast-region').textContent = '';
    getConfirmBtn().click();
    simulateConcurrentConflict = false;

    const conflictErr = getVisibleCsvErr();
    assert(
      conflictErr && /another tab|concurrent/i.test(conflictErr.textContent),
      'CONCURRENT_STORAGE_WRITE must display actionable cross-tab conflict feedback'
    );
    assertEqual(getCsvInput().value, '');
    assertEqual(backing.getItem(STORAGE_KEYS.PRIMARY), externalTabRaw, 'Concurrent external storage must remain preserved');

    // 10 & 11. Whole-file atomicity and closed-period protection remain intact
    const mixedAtomicCsv = makeCsv([
      'csv_ok_atomic,2026-12-14,2026-12-01,expense,travel,cash,,,25.00,2500,Valid row',
      rowClosed,
    ]);
    assertThrows(
      () => parseAndValidateCSVImport(mixedAtomicCsv, store.getState(), { today }),
      'Mixed active + closed-period CSV must reject whole file atomically'
    );
    assertThrows(
      () => store.importTransactionsFromCSV(mixedAtomicCsv),
      'Closed-period CSV import must continue throwing'
    );
  } finally {
    cleanup();
  }
});

test('phase4c batch3 L1-1: importable CSV export excludes system and closed rows while preserving full export and strict import', () => {
  const s1 = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-15' });
  s1.init();
  s1.completeOnboarding({
    onboardingDate: '2026-11-10',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 200000,
  });

  // Closed period transaction (Nov)
  s1.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 12000,
    effectiveDate: '2026-11-15',
    note: 'Closed Nov lunch',
  });
  s1.syncPeriodsToDate('2026-12-15');

  // Fixed bill in active period (Dec)
  s1.addFixedRule({
    title: 'Internet',
    category: 'utilities_recharge',
    defaultAmountPaise: 50000,
    dueDay: 5,
    preferredBucket: 'upi',
  });
  const decBillInstId = s1.getState().fixedExpenseInstances['2026-12-01'][0].instanceId;
  s1.payFixedBill({
    instanceId: decBillInstId,
    amountPaise: 50000,
    bucket: 'upi',
    effectiveDate: '2026-12-05',
    settleOnPayment: true,
  });

  // Active standalone transactions + linked refund
  s1.logTransaction({
    type: 'allowance',
    bucket: 'cash',
    amountPaise: 100000,
    effectiveDate: '2026-12-02',
    note: 'Dec allowance',
  });
  s1.logTransaction({
    type: 'income',
    bucket: 'upi',
    source: 'freelance',
    amountPaise: 80000,
    effectiveDate: '2026-12-03',
    note: 'Dec freelance',
  });
  const exp = s1.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'shopping',
    amountPaise: 30000,
    effectiveDate: '2026-12-04',
    note: 'Dec shoes',
  });
  s1.logTransaction({
    type: 'refund',
    bucket: 'upi',
    category: 'shopping',
    relatedEntryId: exp.entry.id,
    relatedEffectiveDate: exp.entry.effectiveDate,
    confirmCrossBucket: false,
    amountPaise: 5000,
    effectiveDate: '2026-12-06',
    note: 'Partial refund',
  });
  s1.logTransaction({
    type: 'transfer',
    transferKind: 'save',
    fromBucket: 'upi',
    toBucket: 'savings',
    amountPaise: 25000,
    effectiveDate: '2026-12-07',
    note: 'Dec save',
  });

  // Full export retains all rows (including opening_balance, closed, fixed_expense, refund) and still rejects direct import
  const fullCsv = s1.exportCSV();
  const fullRows = parseRFC4180CSV(fullCsv);
  assert(fullRows.length > 6, 'Full CSV export must retain system and closed-period entries');
  assertThrows(
    () => s1.importTransactionsFromCSV(fullCsv),
    'Direct import of full CSV with system/closed rows must remain rejected'
  );

  // Importable CSV export API exists and exports only active standalone rows
  assertEqual(typeof backupApi.exportImportableLedgerCSV, 'function', 'exportImportableLedgerCSV must be exported');
  assertEqual(typeof s1.exportImportableCSV, 'function', 'store.exportImportableCSV must exist');

  const importableCsv = s1.exportImportableCSV();
  const importableRows = parseRFC4180CSV(importableCsv);
  assertEqual(importableRows.length, 5, 'Header + 4 active standalone rows (allowance, income, expense, transfer)');
  const exportedTypes = importableRows.slice(1).map((r) => r[3]);
  assertEqual(exportedTypes.includes('adjustment'), false);
  assertEqual(exportedTypes.includes('fixed_expense'), false);
  assertEqual(exportedTypes.includes('refund'), false);
  assertEqual(exportedTypes.includes('rollover_sweep'), false);
  assert(importableRows.slice(1).every((r) => r[2] === '2026-12-01'), 'All importable rows must belong to active period');

  // Round-trip import into a clean active store succeeds with exact balances
  const s2 = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-15' });
  s2.init();
  s2.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1 });
  const res = s2.importTransactionsFromCSV(importableCsv);
  assertEqual(res.importedCount, 4);
  assertEqual(s2.getBalances().cash, 100000);
  assertEqual(s2.getBalances().upi, 25000); // 80000 - 30000 - 25000
  assertEqual(s2.getBalances().savings, 25000);

  // Empty importable export case (only opening balance, no standalone rows)
  const sEmpty = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-15' });
  sEmpty.init();
  sEmpty.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingCashPaise: 10000 });
  const emptyImportable = sEmpty.exportImportableCSV();
  assertEqual(parseRFC4180CSV(emptyImportable).length, 1, 'Empty importable export must emit header row only');
  assertThrows(() => s2.importTransactionsFromCSV(emptyImportable), 'Header-only CSV must reject import');
});

test('phase4c batch3 L1-1 UI: Settings Export Importable CSV button downloads valid active-only CSV', () => {
  if (typeof document === 'undefined') return;
  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-15' });
  store.init();
  store.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 50000 });
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 5000,
    effectiveDate: '2026-12-10',
    note: 'Coffee',
  });

  const { app, cleanup } = mountUiTestHarness(store);
  try {
    app.navigate('settings');
    const btn = Array.from(document.querySelectorAll('.settings-card button')).find((b) =>
      b.textContent.includes('Export Importable CSV')
    );
    assert(Boolean(btn), 'Settings must render Export Importable CSV button');
    btn.click();
    assert(Boolean(document.querySelector('.toast--success')), 'Export Importable CSV must show success toast');
  } finally {
    cleanup();
  }
});

test('phase4c batch3 L1-3: CSV import trims date, period, type, detail, and wallet columns without weakening validation', () => {
  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-15' });
  store.init();
  store.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 100000 });

  const header = 'id,effectiveDate,periodKey,type,categoryOrDetail,bucket,fromBucket,toBucket,amountINR,amountPaise,note';
  const paddedValidCsv = [
    header,
    ' trim_exp_1 , 2026-12-10 , 2026-12-01 , expense , food_mess , upi ,   ,   , 150.00 , 15000 , Padded expense ',
    ' trim_tr_1 , 2026-12-11 , 2026-12-01 , transfer , save ,   , upi , savings , 200.00 , 20000 , Padded save ',
  ].join('\r\n');

  const res = store.importTransactionsFromCSV(paddedValidCsv);
  assertEqual(res.importedCount, 2);
  const exp = store.getState().ledger.find((e) => e.id === 'trim_exp_1');
  const tr = store.getState().ledger.find((e) => e.id === 'trim_tr_1');
  assertEqual(exp.effectiveDate, '2026-12-10');
  assertEqual(exp.periodKey, '2026-12-01');
  assertEqual(exp.type, 'expense');
  assertEqual(exp.category, 'food_mess');
  assertEqual(exp.bucket, 'upi');
  assertEqual(tr.transferKind, 'save');
  assertEqual(tr.fromBucket, 'upi');
  assertEqual(tr.toBucket, 'savings');

  // Whitespace-only values must reject cleanly
  const wsOnlyDate = `${header}\r\nws_1,   ,2026-12-01,expense,food_mess,upi,,,50.00,5000,Bad date`;
  assertThrows(() => store.importTransactionsFromCSV(wsOnlyDate), 'Whitespace-only effectiveDate must reject');

  const wsOnlyBucket = `${header}\r\nws_2,2026-12-10,2026-12-01,expense,food_mess,   ,,,50.00,5000,Bad bucket`;
  assertThrows(() => store.importTransactionsFromCSV(wsOnlyBucket), 'Whitespace-only bucket must reject');

  // Padded malformed values must still reject
  const paddedInvalidDate = `${header}\r\nbad_1, 2026-02-30 ,2026-12-01,expense,food_mess,upi,,,50.00,5000,Invalid civil date`;
  assertThrows(() => store.importTransactionsFromCSV(paddedInvalidDate), 'Padded invalid civil date must reject');

  const paddedInvalidType = `${header}\r\nbad_2,2026-12-10,2026-12-01, bogus ,food_mess,upi,,,50.00,5000,Invalid type`;
  assertThrows(() => store.importTransactionsFromCSV(paddedInvalidType), 'Padded invalid type must reject');
});

test('phase4c batch3 M4-1: validateStateInvariants and backup parsing enforce onboardingDate on onboarded state while preserving legacy migrations', () => {
  const today = '2026-12-15';
  const seed = createStore({ storage: createMemoryStorage(), getToday: () => today });
  seed.init();
  seed.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 50000 });
  const validState = seed.getState();

  // 1. Missing (undefined) onboardingDate on onboarded state must reject
  const missingDateState = structuredClone(validState);
  delete missingDateState.onboardingDate;
  assertThrows(
    () => validateStateInvariants(missingDateState, { today }),
    'Onboarded state with undefined onboardingDate must reject'
  );
  assertThrows(
    () => parseAndValidateBackup(JSON.stringify(missingDateState), { today }),
    'Backup with undefined onboardingDate on onboarded state must reject'
  );

  // 2. Null onboardingDate on onboarded state must reject
  const nullDateState = structuredClone(validState);
  nullDateState.onboardingDate = null;
  assertThrows(
    () => validateStateInvariants(nullDateState, { today }),
    'Onboarded state with null onboardingDate must reject'
  );
  assertThrows(
    () => parseAndValidateBackup(JSON.stringify(nullDateState), { today }),
    'Backup with null onboardingDate on onboarded state must reject'
  );

  // 3. Incomplete onboarding state with null onboardingDate remains valid
  const preOnboarding = createInitialAppState();
  validateStateInvariants(preOnboarding, { today });

  // 4. Legacy v1/v2 backup without onboardingDate migrates and backfills cleanly
  const legacyV2 = structuredClone(validState);
  legacyV2.schemaVersion = 2;
  delete legacyV2.onboardingDate;
  delete legacyV2.quickSpendShortcuts;
  delete legacyV2.savingsGoals;
  delete legacyV2.recurringRules;
  delete legacyV2.recurringOccurrences;
  const parsedLegacy = parseAndValidateBackup(JSON.stringify(legacyV2), { today });
  assertEqual(parsedLegacy.onboardingDate, '2026-12-01');
});

test('phase4c batch3 M4-2: validateStateInvariants enforces reverse recurring occurrence linkage and uniqueness', async () => {
  const today = '2026-12-15';
  const seed = createStore({ storage: createMemoryStorage(), getToday: () => today });
  seed.init();
  seed.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 100000 });
  const rule = seed.addRecurringRule({
    title: 'Gym',
    kind: 'expense',
    category: 'other',
    amountPaise: 10000,
    bucket: 'upi',
    frequency: 'monthly',
    startDate: '2026-12-05',
  });
  await seed.confirmRecurringOccurrence(rule.id, '2026-12-05');
  const baseState = seed.getState();
  validateStateInvariants(baseState, { today });

  // 1. Recurring ledger entry with missing occurrence must reject
  const missingOccState = structuredClone(baseState);
  missingOccState.recurringOccurrences = [];
  assertThrows(
    () => validateStateInvariants(missingOccState, { today }),
    'Recurring ledger entry with missing occurrence must reject'
  );
  assertThrows(
    () => parseAndValidateBackup(JSON.stringify(missingOccState), { today }),
    'Backup with recurring ledger entry missing occurrence must reject'
  );

  // 2. Recurring ledger entry associated with deleted occurrence must reject
  const deletedOccState = structuredClone(baseState);
  deletedOccState.recurringOccurrences[0].status = 'deleted';
  deletedOccState.recurringOccurrences[0].ledgerEntryId = null;
  assertThrows(
    () => validateStateInvariants(deletedOccState, { today }),
    'Recurring ledger entry paired with deleted occurrence must reject'
  );

  // 3. Recurring ledger entry associated with skipped occurrence must reject
  const skippedOccState = structuredClone(baseState);
  skippedOccState.recurringOccurrences[0].status = 'skipped';
  skippedOccState.recurringOccurrences[0].ledgerEntryId = null;
  assertThrows(
    () => validateStateInvariants(skippedOccState, { today }),
    'Recurring ledger entry paired with skipped occurrence must reject'
  );

  // 4. Duplicate recurring ledger entries for the same (ruleId, scheduledDate) must reject
  const dupEntryState = structuredClone(baseState);
  const postedEntry = dupEntryState.ledger.find((e) => e.recurringRuleId === rule.id);
  const dupEntry = structuredClone(postedEntry);
  dupEntry.id = `${postedEntry.id}_dup`;
  dupEntryState.ledger.push(dupEntry);
  assertThrows(
    () => validateStateInvariants(dupEntryState, { today }),
    'Duplicate recurring ledger entries for same rule and date must reject'
  );
});

test('phase4c batch4 M2-1: Service Worker v21 handles ignoreSearch query matching, offline navigation fallback, and rejects non-navigation HTML fallback', async () => {
  if (typeof fetch !== 'function') return;

  const swResp = await fetch('../sw.js');
  assertEqual(swResp.ok, true, 'sw.js must be readable from app root');
  const swSource = await swResp.text();

  const backingCaches = new Map([
    ['budget-manager-shell-v20', new Map([['./index.html', 'v20-index']])],
    ['unrelated-user-cache', new Map([['./keep-me', 'unrelated']])],
  ]);
  let cachePutCalls = 0;
  let networkFetchCalls = 0;
  let networkOffline = false;
  const listeners = new Map();

  function resolveCacheEntry(storeMap, req, options = {}) {
    const rawUrl = typeof req === 'string' ? req : req.url;
    const parsed = rawUrl.startsWith('http://') || rawUrl.startsWith('https://')
      ? new URL(rawUrl)
      : new URL(rawUrl, 'http://127.0.0.1/');
    const pathOnly = '.' + parsed.pathname;
    const pathWithSearch = pathOnly + parsed.search;

    if (options?.ignoreSearch) {
      if (storeMap.has(pathOnly)) return storeMap.get(pathOnly);
      if (pathOnly === './' && storeMap.has('./')) return storeMap.get('./');
      if (storeMap.has(rawUrl)) return storeMap.get(rawUrl);
      return undefined;
    }
    return storeMap.get(rawUrl) ?? storeMap.get(pathWithSearch) ?? (parsed.search === '' ? storeMap.get(pathOnly) : undefined);
  }

  const fakeCaches = {
    async open(name) {
      if (!backingCaches.has(name)) backingCaches.set(name, new Map());
      const storeMap = backingCaches.get(name);
      return {
        async addAll(urls) {
          for (const url of urls) storeMap.set(url, `cached:${url}`);
        },
        async put(req, val) {
          cachePutCalls += 1;
          storeMap.set(typeof req === 'string' ? req : req.url, val);
        },
        async match(req, options) {
          const hit = resolveCacheEntry(storeMap, req, options);
          return hit ? { fromCache: name, body: hit } : undefined;
        },
      };
    },
    async keys() {
      return Array.from(backingCaches.keys());
    },
    async delete(name) {
      return backingCaches.delete(name);
    },
    async match(req, options) {
      for (const [name, storeMap] of backingCaches.entries()) {
        if (!name.startsWith('budget-manager-shell-')) continue;
        const hit = resolveCacheEntry(storeMap, req, options);
        if (hit) return { fromCache: name, body: hit };
      }
      return undefined;
    },
  };

  const fakeSelf = {
    location: { origin: 'http://127.0.0.1' },
    caches: fakeCaches,
    clients: { async claim() {} },
    skipWaiting() { return Promise.resolve(); },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
  fakeSelf.self = fakeSelf;

  const fakeFetch = async (req) => {
    networkFetchCalls += 1;
    if (networkOffline) {
      throw new TypeError('Failed to fetch (offline)');
    }
    return { fromNetwork: true, url: typeof req === 'string' ? req : req.url };
  };

  new Function('self', 'caches', 'fetch', swSource)(fakeSelf, fakeCaches, fakeFetch);

  // 1 & 2. v21 install and v20 cleanup
  let installP = null;
  for (const fn of listeners.get('install') || []) fn({ waitUntil(p) { installP = p; } });
  await installP;
  assert(backingCaches.has('budget-manager-shell-v21'), 'Install must open budget-manager-shell-v21 cache');

  let activateP = null;
  for (const fn of listeners.get('activate') || []) fn({ waitUntil(p) { activateP = p; } });
  await activateP;
  assertEqual(backingCaches.has('budget-manager-shell-v20'), false, 'Activate must delete obsolete v20 cache');
  assertEqual(backingCaches.has('budget-manager-shell-v21'), true);
  assertEqual(backingCaches.has('unrelated-user-cache'), true);

  // 3. Query-string cache matching with ignoreSearch: true offline
  networkOffline = true;
  networkFetchCalls = 0;
  for (const queryUrl of [
    'http://127.0.0.1/?source=pwa',
    'http://127.0.0.1/index.html?utm_source=launcher',
    'http://127.0.0.1/js/app.js?v=1',
  ]) {
    let respP = null;
    for (const fn of listeners.get('fetch') || []) {
      fn({
        request: { method: 'GET', mode: 'navigate', url: queryUrl },
        respondWith(p) { respP = p; },
      });
    }
    const resp = await respP;
    assert(resp && resp.fromCache === 'budget-manager-shell-v21', `Query URL ${queryUrl} must hit v21 cache offline`);
  }
  assertEqual(networkFetchCalls, 0, 'Query-string cache hits must not hit network');

  // 4. Offline navigation fallback to cached ./index.html
  let navFallbackP = null;
  for (const fn of listeners.get('fetch') || []) {
    fn({
      request: { method: 'GET', mode: 'navigate', url: 'http://127.0.0.1/app-route?tab=bills' },
      respondWith(p) { navFallbackP = p; },
    });
  }
  const navResp = await navFallbackP;
  assertEqual(navResp?.body, 'cached:./index.html', 'Offline navigate miss must fall back to cached ./index.html');

  // 5. Non-navigation asset failure must NOT receive HTML fallback
  let assetErr = null;
  let assetP = null;
  for (const fn of listeners.get('fetch') || []) {
    fn({
      request: { method: 'GET', mode: 'no-cors', url: 'http://127.0.0.1/missing-asset.js' },
      respondWith(p) { assetP = p; },
    });
  }
  try {
    await assetP;
  } catch (err) {
    assetErr = err;
  }
  assert(assetErr !== null, 'Offline non-navigation asset miss must reject rather than returning ./index.html');

  // 6. Online dynamic response must never be runtime-cached
  networkOffline = false;
  let dynP = null;
  for (const fn of listeners.get('fetch') || []) {
    fn({
      request: { method: 'GET', mode: 'cors', url: 'http://127.0.0.1/api/sensitive.json' },
      respondWith(p) { dynP = p; },
    });
  }
  const dynResp = await dynP;
  assertEqual(dynResp?.fromNetwork, true);
  assertEqual(cachePutCalls, 0, 'Dynamic network responses must never be cached');
});

test('phase4c batch4 M2-2: midnight visibilitychange rolls expired periods, refreshes all routes without duplicate renders, and guards failed sync or open modals', () => {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  let currentToday = '2026-11-30';
  let visState = 'visible';
  const origVisibilityDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visState,
  });

  const backing = createMemoryStorage();
  let failPrimaryWrites = false;
  const storage = {
    get length() { return backing.length; },
    clear() { backing.clear(); },
    key(i) { return backing.key(i); },
    getItem(k) { return backing.getItem(k); },
    setItem(k, v) {
      if (failPrimaryWrites && k === STORAGE_KEYS.PRIMARY) {
        throw new DOMException('Simulated write failure', 'QuotaExceededError');
      }
      backing.setItem(k, v);
    },
    removeItem(k) { backing.removeItem(k); },
  };

  const store = createStore({ storage, getToday: () => currentToday });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-15',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 150000,
  });
  store.addFixedRule({
    title: 'Rent',
    category: 'rent_hostel',
    defaultAmountPaise: 20000,
    dueDay: 5,
    preferredBucket: 'upi',
  });

  const { app, cleanup } = mountUiTestHarness(store);
  try {
    // 1, 2 & 3. Failed sync across expired period boundary must not mark new date as rendered; recovery rolls over cleanly without duplicate render
    currentToday = '2026-12-01';
    failPrimaryWrites = true;
    document.dispatchEvent(new Event('visibilitychange'));
    assertEqual(getActivePeriod(store.getState()).periodKey, '2026-11-01', 'Failed sync must leave prior period active');

    failPrimaryWrites = false;
    let subscribeCount = 0;
    const unsub = store.subscribe(() => { subscribeCount += 1; });
    const mainEl = document.getElementById('app-main');
    const childBeforeRoll = mainEl.firstElementChild;
    const observer = new MutationObserver(() => {});
    observer.observe(mainEl, { childList: true });

    document.dispatchEvent(new Event('visibilitychange'));
    const addedCount = observer
      .takeRecords()
      .reduce((sum, rec) => sum + rec.addedNodes.length, 0);
    observer.disconnect();
    unsub();

    assertEqual(getActivePeriod(store.getState()).periodKey, '2026-12-01', 'Recovered midnight visibilitychange must roll active period');
    assert(mainEl.firstElementChild !== childBeforeRoll, 'Dashboard must re-render after rolled period');
    assertEqual(subscribeCount, 1, 'Rollover must commit once');
    assertEqual(addedCount, 1, 'Rollover must render #app-main exactly once without duplicate render');

    // 4. Intra-cycle date change must not mutate financial state
    const stateBeforeIntra = JSON.stringify(store.getState());
    currentToday = '2026-12-02';
    document.dispatchEvent(new Event('visibilitychange'));
    assertEqual(JSON.stringify(store.getState()), stateBeforeIntra, 'Intra-cycle midnight refresh must not mutate financial state');

    // 5. Bills, History, and Settings routes all refresh on a new day
    app.navigate('bills');
    currentToday = '2026-12-03';
    const billsChildBefore = mainEl.firstElementChild;
    document.dispatchEvent(new Event('visibilitychange'));
    assert(mainEl.firstElementChild !== billsChildBefore, 'Bills route must re-render on midnight visibilitychange');

    app.navigate('history');
    currentToday = '2026-12-04';
    const historyChildBefore = mainEl.firstElementChild;
    document.dispatchEvent(new Event('visibilitychange'));
    assert(mainEl.firstElementChild !== historyChildBefore, 'History route must re-render on midnight visibilitychange');

    app.navigate('settings');
    currentToday = '2026-12-05';
    const settingsChildBefore = mainEl.firstElementChild;
    document.dispatchEvent(new Event('visibilitychange'));
    assert(mainEl.firstElementChild !== settingsChildBefore, 'Settings route must re-render on midnight visibilitychange');

    // 6. Open-modal guard prevents refresh while open, then refreshes after closing
    app.navigate('dashboard');
    Array.from(document.querySelectorAll('.quick-action')).find((b) => b.textContent.includes('Add Expense'))?.click();
    assert(Boolean(document.querySelector('#modal-root .modal-card')), 'Modal must open');
    currentToday = '2026-12-06';
    const dashChildWithModal = mainEl.firstElementChild;
    document.dispatchEvent(new Event('visibilitychange'));
    assertEqual(mainEl.firstElementChild, dashChildWithModal, 'Open modal must defer midnight refresh');

    Array.from(document.querySelectorAll('#modal-root button')).find((b) => b.textContent.trim() === 'Cancel')?.click();
    assertEqual(document.querySelector('#modal-root .modal-card'), null);
    document.dispatchEvent(new Event('visibilitychange'));
    assert(mainEl.firstElementChild !== dashChildWithModal, 'Closing modal and resuming visibility must refresh Dashboard');
  } finally {
    if (origVisibilityDesc) {
      Object.defineProperty(document, 'visibilityState', origVisibilityDesc);
    }
    cleanup();
  }
});

test('phase4c batch4 M2-3: window focus synchronizes after midnight without duplicate renders, respects open modals, and cleans up on destroy()', () => {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  let currentToday = '2026-11-30';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => currentToday });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-11-15',
    cycleStartDay: 1,
    openingCashPaise: 40000,
    openingUpiPaise: 100000,
  });

  const { app, cleanup } = mountUiTestHarness(store);
  const mainEl = document.getElementById('app-main');
  try {
    // 1. Focus after midnight rolls expired period and updates UI
    const childBeforeFocus = mainEl.firstElementChild;
    currentToday = '2026-12-01';
    window.dispatchEvent(new Event('focus'));
    assertEqual(getActivePeriod(store.getState()).periodKey, '2026-12-01', 'Window focus after midnight must roll expired period');
    assert(mainEl.firstElementChild !== childBeforeFocus, 'Dashboard UI must re-render after midnight focus rollover');

    // 2. Repeated focus on same day does not cause duplicate mutations or renders
    const childAfterRoll = mainEl.firstElementChild;
    const stateSnap = JSON.stringify(store.getState());
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('focus'));
    assertEqual(mainEl.firstElementChild, childAfterRoll, 'Repeated same-day focus must not re-render');
    assertEqual(JSON.stringify(store.getState()), stateSnap);

    // 3. Open-modal guard blocks focus refresh until closed
    Array.from(document.querySelectorAll('.quick-action')).find((b) => b.textContent.includes('Add Expense'))?.click();
    assert(Boolean(document.querySelector('#modal-root .modal-card')), 'Modal must open');
    currentToday = '2026-12-02';
    const childWhileModal = mainEl.firstElementChild;
    window.dispatchEvent(new Event('focus'));
    assertEqual(mainEl.firstElementChild, childWhileModal, 'Open modal must block focus refresh');
    Array.from(document.querySelectorAll('#modal-root button')).find((b) => b.textContent.trim() === 'Cancel')?.click();

    // 4. Visibility + focus together on the same new day do not duplicate synchronization or renders
    const renderNode = mainEl.firstElementChild;
    document.dispatchEvent(new Event('visibilitychange'));
    const childAfterVis = mainEl.firstElementChild;
    assert(childAfterVis !== renderNode, 'Visibilitychange must refresh once for new day');
    window.dispatchEvent(new Event('focus'));
    assertEqual(mainEl.firstElementChild, childAfterVis, 'Immediate focus after visibilitychange must not re-render');

    // 5. Destroyed app removes focus listener
    cleanup();
    currentToday = '2026-12-03';
    window.dispatchEvent(new Event('focus'));
    assertEqual(mainEl.firstElementChild, childAfterVis, 'Destroyed app must remove window focus listener');
  } finally {
    cleanup();
  }
});

test('phase4c batch5 restore: Settings JSON Restore prevents async file.text() races and clears stale state on cancel, empty pick, and failure', async () => {
  if (typeof document === 'undefined') return;

  const today = '2026-12-30';
  const backing = createMemoryStorage();
  let failPrimaryWrites = false;
  const storage = {
    get length() { return backing.length; },
    clear() { backing.clear(); },
    key(i) { return backing.key(i); },
    getItem(k) { return backing.getItem(k); },
    setItem(k, v) {
      if (failPrimaryWrites && k === STORAGE_KEYS.PRIMARY) {
        throw new DOMException('Simulated quota error', 'QuotaExceededError');
      }
      backing.setItem(k, v);
    },
    removeItem(k) { backing.removeItem(k); },
  };

  const store = createStore({ storage, getToday: () => today });
  store.init();
  store.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 100000 });

  const seedA = createStore({ storage: createMemoryStorage(), getToday: () => today });
  seedA.init();
  seedA.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 222200 });
  const backupA = seedA.exportBackup();

  const seedB = createStore({ storage: createMemoryStorage(), getToday: () => today });
  seedB.init();
  seedB.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 333300 });
  const backupB = seedB.exportBackup();

  function selectBackupFile(inputEl, fileObj) {
    Object.defineProperty(inputEl, 'files', {
      configurable: true,
      get: () => (fileObj ? [fileObj] : []),
    });
    if (fileObj) {
      Object.defineProperty(inputEl, 'value', {
        configurable: true,
        writable: true,
        value: `C:\\fakepath\\${fileObj.name}`,
      });
    }
    inputEl.dispatchEvent(new Event('change'));
  }

  const { app, cleanup } = mountUiTestHarness(store);
  try {
    app.navigate('settings');
    const getRestoreInput = () => document.getElementById('restore-file-input');
    const getRestoreConfirmBox = () =>
      Array.from(document.querySelectorAll('.settings-card .confirm-box')).find((box) =>
        box.textContent.includes('Backup Preview:')
      );
    const getConfirmRestoreBtn = () =>
      Array.from(document.querySelectorAll('.settings-card .confirm-box button')).find((b) =>
        b.textContent.includes('Confirm Replace Data')
      );
    const getCancelRestoreBtn = () =>
      Array.from(document.querySelectorAll('.settings-card .confirm-box button')).find(
        (b) => b.textContent.trim() === 'Cancel'
      );
    const getVisibleRestoreErr = () =>
      Array.from(document.querySelectorAll('.settings-card .form-error[role="alert"]')).find(
        (el) => !el.hidden && el.textContent.trim().length > 0
      );

    // 1. Slow file.text() must never overwrite newer backup selection
    let resolveSlowA;
    selectBackupFile(getRestoreInput(), {
      name: 'slowA.json',
      text: () => new Promise((r) => { resolveSlowA = r; }),
    });
    selectBackupFile(getRestoreInput(), {
      name: 'fastB.json',
      text: async () => backupB,
    });
    await flushUiMicrotasks();
    assert(getRestoreConfirmBox()?.textContent.includes('fastB.json'), 'Fast selection must open confirm preview');

    resolveSlowA(backupA);
    await flushUiMicrotasks();
    assert(
      getRestoreConfirmBox()?.textContent.includes('fastB.json') &&
        !getRestoreConfirmBox()?.textContent.includes('slowA.json'),
      'Slow file.text() must never overwrite newer JSON backup selection'
    );

    // 2. Cancel while slow file.text() is pending prevents stale confirm box from reopening
    let resolveSlowCancel;
    getCancelRestoreBtn().click();
    selectBackupFile(getRestoreInput(), {
      name: 'slowCancel.json',
      text: () => new Promise((r) => { resolveSlowCancel = r; }),
    });
    selectBackupFile(getRestoreInput(), null);
    resolveSlowCancel(backupA);
    await flushUiMicrotasks();
    assert(
      !getRestoreConfirmBox() || getRestoreConfirmBox().hidden,
      'Pending backup file.text() resolved after empty selection/cancel must stay hidden'
    );

    // 3. Non-conflict restore failure clears pendingBackupText and restoreInput.value
    selectBackupFile(getRestoreInput(), {
      name: 'failA.json',
      text: async () => backupA,
    });
    await flushUiMicrotasks();
    assert(!getRestoreConfirmBox().hidden);

    failPrimaryWrites = true;
    const confirmBtn1 = getConfirmRestoreBtn();
    confirmBtn1.click();
    for (let i = 0; i < 30 && !getVisibleRestoreErr(); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    failPrimaryWrites = false;

    assert(Boolean(getVisibleRestoreErr()), 'Failed restore must display error alert');
    assertEqual(getRestoreInput().value, '', 'Failed restore must reset file input value');
    assertEqual(getRestoreConfirmBox().hidden, true, 'Failed restore must hide confirm box');

    // Re-clicking stale confirm button must be a no-op
    document.getElementById('toast-region').textContent = '';
    confirmBtn1.click();
    await flushUiMicrotasks();
    assertEqual(document.querySelector('.toast--danger'), null, 'Stale restore confirm click must no-op');
    assertEqual(store.getBalances().upi, 100000, 'Failed restore must preserve original balances');
  } finally {
    cleanup();
  }
});

test('phase4c batch5 quarantine download: Download Quarantined Data handles URL/download failure gracefully', () => {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  const backing = createMemoryStorage();
  backing.setItem(STORAGE_KEYS.PRIMARY, '{corrupt json');
  const store = createStore({ storage: backing, getToday: () => '2026-12-30' });

  const origCreateObjectURL = URL.createObjectURL;
  let unhandledErrors = 0;
  const onErr = () => { unhandledErrors += 1; };
  window.addEventListener('error', onErr);

  const { cleanup } = mountUiTestHarness(store);
  try {
    const dlBtn = Array.from(document.querySelectorAll('.notice-banner button')).find((b) =>
      b.textContent.includes('Download Quarantined Data')
    );
    assert(Boolean(dlBtn), 'Quarantine recovery banner must render download button');

    URL.createObjectURL = () => {
      throw new Error('Simulated blob URL failure');
    };
    document.getElementById('toast-region').textContent = '';
    dlBtn.click();

    assert(Boolean(document.querySelector('.toast--danger')), 'Quarantine download failure must show danger toast');
    assertEqual(unhandledErrors, 0, 'Quarantine download failure must not emit unhandled window error');
  } finally {
    URL.createObjectURL = origCreateObjectURL;
    window.removeEventListener('error', onErr);
    cleanup();
  }
});

test('stage3 undo domain: restores ordinary expense, income, allowance, and internal transfer with original identity and invariants', () => {
  const today = '2026-12-30';
  const backing = createMemoryStorage();
  const store = createStore({ storage: backing, getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 200000,
  });

  const exp = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 15000,
    effectiveDate: '2026-12-10',
    note: 'Lunch',
  }).entry;
  const inc = store.logTransaction({
    type: 'income',
    bucket: 'upi',
    source: 'freelance',
    amountPaise: 80000,
    effectiveDate: '2026-12-11',
    note: 'Freelance',
  }).entry;
  const allow = store.logTransaction({
    type: 'allowance',
    bucket: 'cash',
    amountPaise: 30000,
    effectiveDate: '2026-12-12',
    note: 'Allowance',
  }).entry;
  const tr = store.logTransaction({
    type: 'transfer',
    transferKind: 'internal',
    fromBucket: 'upi',
    toBucket: 'cash',
    amountPaise: 25000,
    effectiveDate: '2026-12-13',
    note: 'ATM',
  }).entry;

  const expectedBalances = store.getBalances();
  assertEqual(typeof store.undoDelete, 'function', 'store.undoDelete must exist');
  assertEqual(typeof store.getPendingUndoMeta, 'function', 'store.getPendingUndoMeta must exist');

  for (const target of [exp, inc, allow, tr]) {
    store.deleteEntry(target.id);
    assertEqual(store.getState().ledger.some((e) => e.id === target.id), false);
    const meta = store.getPendingUndoMeta();
    assert(meta && meta.entryId === target.id, 'Pending undo meta must reference deleted entry');

    const res = store.undoDelete(meta.undoId);
    assertEqual(res.restored, true);
    const restored = store.getState().ledger.find((e) => e.id === target.id);
    assert(Boolean(restored), `Restored ${target.type} must preserve original id`);
    assertEqual(restored.createdAt, target.createdAt);
    assertEqual(JSON.stringify(store.getBalances()), JSON.stringify(expectedBalances), `Balances must match after restoring ${target.type}`);
    assertEqual(store.getPendingUndoMeta(), null, 'Pending undo must clear after restoration');
  }

  // Reloading from storage confirms persisted integrity
  const reloaded = createStore({ storage: backing, getToday: () => today });
  assertEqual(reloaded.init().status, 'loaded');
  assertEqual(JSON.stringify(reloaded.getBalances()), JSON.stringify(expectedBalances));
});

test('stage3 undo linked records: restores goal contributions, goal withdrawals, un-repaid splits, and recurring occurrences atomically', async () => {
  const today = '2026-12-30';
  const backing = createMemoryStorage();
  const store = createStore({ storage: backing, getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 300000,
    openingSavingsPaise: 100000,
  });

  // 1. Goal contribution + withdrawal
  const goal = store.addSavingsGoal({ name: 'Laptop', targetPaise: 500000 });
  const contrib1 = store.contributeToGoal({
    goalId: goal.id,
    amountPaise: 40000,
    source: 'upi',
    effectiveDate: '2026-12-05',
  }).transferEntry;
  const contrib2 = store.contributeToGoal({
    goalId: goal.id,
    amountPaise: 20000,
    source: 'upi',
    effectiveDate: '2026-12-05',
  }).transferEntry;
  const withdraw = store.withdrawFromGoal({
    goalId: goal.id,
    amountPaise: 15000,
    destination: 'upi',
    effectiveDate: '2026-12-06',
  }).transferEntry;
  assertEqual(store.getState().savingsGoals.find((g) => g.id === goal.id).savedPaise, 45000);

  store.deleteEntry(contrib2.id);
  assertEqual(store.getState().savingsGoals.find((g) => g.id === goal.id).savedPaise, 25000);
  store.undoDelete(store.getPendingUndoMeta().undoId);
  assertEqual(store.getState().savingsGoals.find((g) => g.id === goal.id).savedPaise, 45000);

  store.deleteEntry(withdraw.id);
  assertEqual(store.getState().savingsGoals.find((g) => g.id === goal.id).savedPaise, 60000);
  store.undoDelete(store.getPendingUndoMeta().undoId);
  assertEqual(store.getState().savingsGoals.find((g) => g.id === goal.id).savedPaise, 45000);
  assert(Boolean(contrib1.id));

  // 2. Split expense (un-repaid SplitRecord)
  const splitTx = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 60000,
    effectiveDate: '2026-12-10',
    note: 'Group dinner',
    split: { friendName: 'Asha', owedPaise: 30000 },
  });
  const origSplitId = store.getState().splitRecords.find((s) => s.sourceEntryId === splitTx.entry.id).id;
  store.deleteEntry(splitTx.entry.id);
  assertEqual(store.getState().splitRecords.some((s) => s.id === origSplitId), false);
  store.undoDelete(store.getPendingUndoMeta().undoId);
  const restoredSplit = store.getState().splitRecords.find((s) => s.id === origSplitId);
  assert(Boolean(restoredSplit), 'Un-repaid splitRecord must be restored with original id');
  assertEqual(restoredSplit.sourceEntryId, splitTx.entry.id);

  // 3. Recurring transaction + posted occurrence tombstoned to deleted -> restored to posted
  const rule = store.addRecurringRule({
    title: 'Internet',
    kind: 'expense',
    category: 'utilities_recharge',
    amountPaise: 50000,
    bucket: 'upi',
    frequency: 'monthly',
    startDate: '2026-12-08',
  });
  const posted = await store.confirmRecurringOccurrence(rule.id, '2026-12-08');
  const recEntryId = posted.entry.id;
  store.deleteEntry(recEntryId);
  assertEqual(
    store.getState().recurringOccurrences.find((o) => o.ruleId === rule.id).status,
    'deleted'
  );
  store.undoDelete(store.getPendingUndoMeta().undoId);
  const restoredOcc = store.getState().recurringOccurrences.find((o) => o.ruleId === rule.id);
  assertEqual(restoredOcc.status, 'posted', 'Recurring occurrence must restore from deleted to posted');
  assertEqual(restoredOcc.ledgerEntryId, recEntryId);
  validateStateInvariants(store.getState(), { today });
});

test('stage3 undo safety: prevents duplicate restore, handles TTL/day expiration, concurrent storage writes, persistence failures, and stale tokens', () => {
  let today = '2026-12-30';
  let now = 1700000000000;
  const backing = createMemoryStorage();
  let failPrimaryWrites = false;
  const storage = {
    get length() { return backing.length; },
    clear() { backing.clear(); },
    key(i) { return backing.key(i); },
    getItem(k) { return backing.getItem(k); },
    setItem(k, v) {
      if (failPrimaryWrites && k === STORAGE_KEYS.PRIMARY) {
        throw new DOMException('Simulated QuotaExceededError', 'QuotaExceededError');
      }
      backing.setItem(k, v);
    },
    removeItem(k) { backing.removeItem(k); },
  };

  const store = createStore({
    storage,
    getToday: () => today,
    nowMs: () => now,
    undoTtlMs: 5000,
  });
  store.init();
  store.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 200000 });

  const e1 = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 10000,
    effectiveDate: '2026-12-10',
    note: 'E1',
  }).entry;
  const e2 = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'travel',
    amountPaise: 20000,
    effectiveDate: '2026-12-11',
    note: 'E2',
  }).entry;

  // 1. Repeated Undo attempts & invalid tokens
  store.deleteEntry(e1.id);
  const undo1 = store.getPendingUndoMeta().undoId;
  store.undoDelete(undo1);
  assertThrows(() => store.undoDelete(undo1), 'Repeated undoDelete must reject cleanly');
  assertThrows(() => store.undoDelete('undo_nonexistent'), 'Invalid undoId must reject cleanly');

  // 2. Expiration by TTL and by calendar day change
  store.deleteEntry(e1.id);
  const undoExpired = store.getPendingUndoMeta().undoId;
  now += 6000;
  assertEqual(store.getPendingUndoMeta(), null, 'Expired undo meta must return null');
  assertThrows(() => store.undoDelete(undoExpired), 'Expired undoDelete must reject');

  store.deleteEntry(e2.id);
  const undoDayChanged = store.getPendingUndoMeta().undoId;
  today = '2026-12-31';
  assertThrows(() => store.undoDelete(undoDayChanged), 'Day rollover must invalidate prior-day undo');
  today = '2026-12-30';

  // 3. Rapid two deletes supersede first undo; intervening mutation invalidates undo
  const e3 = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'other',
    amountPaise: 5000,
    effectiveDate: '2026-12-12',
    note: 'E3',
  }).entry;
  const e4 = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'other',
    amountPaise: 6000,
    effectiveDate: '2026-12-12',
    note: 'E4',
  }).entry;
  store.deleteEntry(e3.id);
  const supersededId = store.getPendingUndoMeta().undoId;
  store.deleteEntry(e4.id);
  assertThrows(() => store.undoDelete(supersededId), 'Superseded undoId must reject');
  store.undoDelete(store.getPendingUndoMeta().undoId);
  assert(Boolean(store.getState().ledger.find((e) => e.id === e4.id)));

  // 4. Failed persistence rolls back cleanly without corrupting state
  store.deleteEntry(e4.id);
  const undoPersistFail = store.getPendingUndoMeta().undoId;
  failPrimaryWrites = true;
  assertThrows(() => store.undoDelete(undoPersistFail), 'Persistence failure must throw');
  failPrimaryWrites = false;
  assertEqual(store.getState().ledger.some((e) => e.id === e4.id), false, 'Failed persistence must not mutate in-memory state');
  // Recovery succeeds on retry
  store.undoDelete(undoPersistFail);
  assert(Boolean(store.getState().ledger.find((e) => e.id === e4.id)));

  // 5. Concurrent external storage modification blocks undo without overwriting external data
  store.deleteEntry(e4.id);
  const undoConcurrent = store.getPendingUndoMeta().undoId;
  const extStore = createStore({ storage: createMemoryStorage(), getToday: () => today });
  extStore.init();
  extStore.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 99900 });
  const extRaw = extStore.exportBackup();
  backing.setItem(STORAGE_KEYS.PRIMARY, extRaw);

  let concurrentErr = null;
  try {
    store.undoDelete(undoConcurrent);
  } catch (err) {
    concurrentErr = err;
  }
  assert(concurrentErr && concurrentErr.code === 'CONCURRENT_STORAGE_WRITE', 'Concurrent write must reject undo');
  assertEqual(backing.getItem(STORAGE_KEYS.PRIMARY), extRaw, 'External storage data must remain preserved');
});

test('stage3 undo UI: History delete shows accessible Undo toast, restores entry & focus, handles rapid delete, and fits mobile', () => {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-30' });
  store.init();
  store.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 200000 });
  const exp1 = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 15000,
    effectiveDate: '2026-12-10',
    note: 'Undo UI 1',
  }).entry;
  const exp2 = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'travel',
    amountPaise: 25000,
    effectiveDate: '2026-12-11',
    note: 'Undo UI 2',
  }).entry;

  const { app, cleanup } = mountUiTestHarness(store);
  try {
    app.navigate('history');

    // Delete exp1 via 2-step History delete
    const delBtn1 = document.querySelector(`.tx-row--history[data-entry-id="${exp1.id}"] .tx-actions button[data-history-action="delete"]`);
    assert(Boolean(delBtn1));
    delBtn1.click();
    const confirmBtn1 = document.querySelector(`.tx-row--history[data-entry-id="${exp1.id}"] .tx-actions button[data-history-action="confirm-delete"]`);
    assert(Boolean(confirmBtn1));
    confirmBtn1.click();

    const undoToast = document.querySelector('#toast-region .toast--undo');
    const undoBtn = undoToast?.querySelector('.toast__action');
    assert(Boolean(undoToast) && Boolean(undoBtn), 'Delete must show accessible Undo toast with action button');
    assertEqual(undoBtn.textContent.trim(), 'Undo');

    // Rapid delete of exp2 replaces prior Undo toast cleanly
    const delBtn2 = document.querySelector(`.tx-row--history[data-entry-id="${exp2.id}"] .tx-actions button[data-history-action="delete"]`);
    delBtn2.click();
    document.querySelector(`.tx-row--history[data-entry-id="${exp2.id}"] .tx-actions button[data-history-action="confirm-delete"]`).click();
    assertEqual(document.querySelectorAll('#toast-region .toast--undo').length, 1, 'Rapid delete must replace previous Undo toast');

    // Click Undo on the active toast restores exp2 and focuses restored row
    document.querySelector('#toast-region .toast--undo .toast__action').click();
    assert(Boolean(store.getState().ledger.find((e) => e.id === exp2.id)), 'Clicking Undo must restore exp2');
    assertEqual(store.getState().ledger.some((e) => e.id === exp1.id), false, 'Superseded exp1 must stay deleted');
    assertEqual(document.querySelector('#toast-region .toast--undo'), null, 'Undo toast must dismiss after restoration');
    assert(
      document.activeElement?.closest?.(`.tx-row--history[data-entry-id="${exp2.id}"]`) !== null,
      'Restored History row must receive focus after Undo'
    );
  } finally {
    cleanup();
  }
});

test('phase4d batch1 restore concurrency: detects external write between preview and confirm, preserves newer data, and allows recovery', async () => {
  if (typeof document === 'undefined') return;

  const today = '2026-12-30';
  const backing = createMemoryStorage();
  const store = createStore({ storage: backing, getToday: () => today });
  store.init();
  store.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 100000 });

  const seedBackup = createStore({ storage: createMemoryStorage(), getToday: () => today });
  seedBackup.init();
  seedBackup.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 250000 });
  const staleRestoreJson = seedBackup.exportBackup();

  const extTab = createStore({ storage: createMemoryStorage(), getToday: () => today });
  extTab.init();
  extTab.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 77700 });
  const extRaw = extTab.exportBackup();

  function selectBackupFile(inputEl, fileObj) {
    Object.defineProperty(inputEl, 'files', {
      configurable: true,
      get: () => (fileObj ? [fileObj] : []),
    });
    if (fileObj) {
      Object.defineProperty(inputEl, 'value', {
        configurable: true,
        writable: true,
        value: `C:\\fakepath\\${fileObj.name}`,
      });
    }
    inputEl.dispatchEvent(new Event('change'));
  }

  const { app, cleanup } = mountUiTestHarness(store);
  try {
    app.navigate('settings');
    const getRestoreInput = () => document.getElementById('restore-file-input');
    const getConfirmBtn = () =>
      Array.from(document.querySelectorAll('.settings-card .confirm-box button')).find((b) =>
        b.textContent.includes('Confirm Replace Data')
      );
    const getVisibleRestoreErr = () =>
      Array.from(document.querySelectorAll('.settings-card .form-error[role="alert"]')).find(
        (el) => !el.hidden && el.textContent.trim().length > 0
      );

    selectBackupFile(getRestoreInput(), { name: 'restore.json', text: async () => staleRestoreJson });
    await flushUiMicrotasks();
    const confirmBtn = getConfirmBtn();
    assert(Boolean(confirmBtn), 'Confirm Replace Data button must render');

    // External tab modifies storage between preview and confirm click
    backing.setItem(STORAGE_KEYS.PRIMARY, extRaw);
    document.getElementById('toast-region').textContent = '';
    confirmBtn.click();
    for (let i = 0; i < 30 && !getVisibleRestoreErr(); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const errEl = getVisibleRestoreErr();
    assert(errEl && /another tab|concurrent/i.test(errEl.textContent), 'Must show actionable CONCURRENT_STORAGE_WRITE message');
    assertEqual(backing.getItem(STORAGE_KEYS.PRIMARY), extRaw, 'External tab data must remain preserved');
    assertEqual(store.getBalances().upi, 77700, 'Store must sync to newer external data');

    // Stale confirm click must not overwrite newer data
    confirmBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    assertEqual(backing.getItem(STORAGE_KEYS.PRIMARY), extRaw);

    // Recovery: selecting and confirming a valid backup after failure succeeds
    selectBackupFile(getRestoreInput(), { name: 'recover.json', text: async () => staleRestoreJson });
    await flushUiMicrotasks();
    assertEqual(getVisibleRestoreErr(), undefined, 'New file pick must clear prior restore error');
    getConfirmBtn().click();
    for (let i = 0; i < 30 && store.getBalances().upi !== 250000; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assertEqual(store.getBalances().upi, 250000, 'Subsequent valid restore must recover cleanly');
  } finally {
    cleanup();
  }
});

test('phase4d batch1 downloadBlob cleanup: revokes Object URL in finally even when a.click() throws', () => {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;

  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  const origClick = HTMLAnchorElement.prototype.click;

  const revokedUrls = [];
  URL.createObjectURL = () => 'blob:mock-url-123';
  URL.revokeObjectURL = (u) => { revokedUrls.push(u); };
  HTMLAnchorElement.prototype.click = () => {
    throw new Error('Simulated anchor click failure');
  };

  try {
    let caught = null;
    try {
      downloadBlob('col1,col2\r\na,b', 'text/csv', 'test.csv');
    } catch (err) {
      caught = err;
    }
    assert(caught && caught.message.includes('Simulated anchor click failure'), 'Original error must propagate');
    assertEqual(revokedUrls.length, 1, 'URL.revokeObjectURL must run in finally');
    assertEqual(revokedUrls[0], 'blob:mock-url-123');
  } finally {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
    HTMLAnchorElement.prototype.click = origClick;
  }
});

test('phase4d batch1 csv export failure: Export Importable CSV surfaces errors without false success toast and persists across re-render', () => {
  if (typeof document === 'undefined') return;

  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-30' });
  store.init();
  store.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 50000 });

  const origExportImportable = store.exportImportableCSV;
  const origClick = HTMLAnchorElement.prototype.click;
  const { app, cleanup } = mountUiTestHarness(store);
  try {
    app.navigate('settings');
    const getBtn = () =>
      Array.from(document.querySelectorAll('.settings-card button')).find((b) =>
        b.textContent.includes('Export Importable CSV')
      );
    const getVisibleCsvErr = () =>
      Array.from(document.querySelectorAll('.settings-card .form-error[role="alert"]')).find(
        (el) => !el.hidden && el.textContent.trim().length > 0
      );

    // 1. exportImportableCSV() throws
    store.exportImportableCSV = () => {
      throw new Error('Simulated importable CSV failure');
    };
    document.getElementById('toast-region').textContent = '';
    getBtn().click();
    assert(Boolean(getVisibleCsvErr()), 'Must display inline CSV error');
    assert(Boolean(document.querySelector('.toast--danger')), 'Must display danger toast');
    assertEqual(document.querySelector('.toast--success'), null, 'Must never show false success toast');

    // Error must survive Settings re-render
    const errText = getVisibleCsvErr().textContent;
    app.render();
    assert(Boolean(getVisibleCsvErr()), 'CSV export error must persist across Settings re-render');
    assertEqual(getVisibleCsvErr().textContent, errText);

    // 2. downloadBlob() failure via anchor click throw
    store.exportImportableCSV = origExportImportable;
    HTMLAnchorElement.prototype.click = () => {
      throw new Error('Simulated download failure');
    };
    document.getElementById('toast-region').textContent = '';
    getBtn().click();
    assert(getVisibleCsvErr()?.textContent.includes('Simulated download failure'));
    assert(Boolean(document.querySelector('.toast--danger')));
    assertEqual(document.querySelector('.toast--success'), null);

    // 3. Recovery clears prior error on successful export
    HTMLAnchorElement.prototype.click = origClick;
    document.getElementById('toast-region').textContent = '';
    getBtn().click();
    assertEqual(getVisibleCsvErr(), undefined, 'Successful export must clear prior CSV error');
    assert(Boolean(document.querySelector('.toast--success')));
  } finally {
    store.exportImportableCSV = origExportImportable;
    HTMLAnchorElement.prototype.click = origClick;
    cleanup();
  }
});

test('phase4d batch1 cross-tab confirmation: external PRIMARY update and localStorage.clear() discard stale Settings confirm boxes', async () => {
  if (typeof document === 'undefined' || typeof window === 'undefined' || !window.localStorage) return;

  const today = '2026-12-30';
  const savedLocalSnapshot = new Map();
  for (let i = 0; i < window.localStorage.length; i += 1) {
    const k = window.localStorage.key(i);
    if (k !== null) savedLocalSnapshot.set(k, window.localStorage.getItem(k));
  }

  function dispatchStorageSync({ key, newValue = null, storageArea = window.localStorage }) {
    const ev = new Event('storage');
    Object.defineProperties(ev, {
      key: { value: key, enumerable: true },
      newValue: { value: newValue, enumerable: true },
      storageArea: { value: storageArea, enumerable: true },
    });
    window.dispatchEvent(ev);
  }

  function selectFile(inputEl, fileObj) {
    Object.defineProperty(inputEl, 'files', {
      configurable: true,
      get: () => (fileObj ? [fileObj] : []),
    });
    Object.defineProperty(inputEl, 'value', {
      configurable: true,
      writable: true,
      value: `C:\\fakepath\\${fileObj.name}`,
    });
    inputEl.dispatchEvent(new Event('change'));
  }

  try {
    window.localStorage.clear();
    const store = createStore({ getToday: () => today });
    store.init();
    store.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 100000 });

    const { app, cleanup } = mountUiTestHarness(store);
    try {
      app.navigate('settings');

      // Open CSV confirm box, then fire external PRIMARY update
      const csvHeader = 'id,effectiveDate,periodKey,type,categoryOrDetail,bucket,fromBucket,toBucket,amountINR,amountPaise,note';
      const csvText = `${csvHeader}\r\nct_1,2026-12-10,2026-12-01,expense,food_mess,upi,,,100.00,10000,Stale CSV`;
      selectFile(document.getElementById('import-csv-input'), { name: 'ct.csv', text: async () => csvText });
      await flushUiMicrotasks();

      const staleCsvConfirmBtn = Array.from(document.querySelectorAll('.settings-card .confirm-box button')).find((b) =>
        b.textContent.includes('Confirm Import')
      );
      assert(Boolean(staleCsvConfirmBtn));

      const extSeed = createStore({ storage: createMemoryStorage(), getToday: () => today });
      extSeed.init();
      extSeed.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 88800 });
      const extRaw = extSeed.exportBackup();
      window.localStorage.setItem(STORAGE_KEYS.PRIMARY, extRaw);
      dispatchStorageSync({ key: STORAGE_KEYS.PRIMARY, newValue: extRaw });

      assertEqual(staleCsvConfirmBtn.isConnected, false, 'External sync must detach stale CSV confirm box');
      assertEqual(store.getBalances().upi, 88800);
      staleCsvConfirmBtn.click();
      assertEqual(store.getBalances().upi, 88800, 'Clicking detached CSV confirm must not mutate state');

      // Open Restore confirm box, then fire localStorage.clear() (key === null)
      selectFile(document.getElementById('restore-file-input'), { name: 'ct.json', text: async () => extRaw });
      await flushUiMicrotasks();
      const staleRestoreConfirmBtn = Array.from(document.querySelectorAll('.settings-card .confirm-box button')).find((b) =>
        b.textContent.includes('Confirm Replace Data')
      );
      assert(Boolean(staleRestoreConfirmBtn));

      window.localStorage.clear();
      dispatchStorageSync({ key: null, newValue: null });
      assertEqual(staleRestoreConfirmBtn.isConnected, false, 'Clear sync must detach stale Restore confirm box');
      assertEqual(store.getState().onboardingCompleted, false);
    } finally {
      cleanup();
    }
  } finally {
    window.localStorage.clear();
    for (const [k, v] of savedLocalSnapshot.entries()) {
      window.localStorage.setItem(k, v);
    }
  }
});

test('phase4d batch1 app-shell integrity: all APP_SHELL_ASSETS exist and support multi-route navigation without network fallback errors', async () => {
  if (typeof fetch !== 'function' || typeof document === 'undefined') return;

  const swResp = await fetch('../sw.js');
  assertEqual(swResp.ok, true);
  const swSource = await swResp.text();
  const match = swSource.match(/const APP_SHELL_ASSETS = \[([\s\S]*?)\];/);
  assert(Boolean(match), 'sw.js must define APP_SHELL_ASSETS');

  const assetPaths = Array.from(match[1].matchAll(/'([^']+)'/g)).map((m) => m[1]);
  assert(assetPaths.length >= 40, 'APP_SHELL_ASSETS must include complete app shell');

  for (const rel of assetPaths) {
    const url = rel === './' ? '../index.html' : `../${rel.slice(2)}`;
    const r = await fetch(url);
    assertEqual(r.ok, true, `APP_SHELL_ASSETS entry ${rel} must be fetchable`);
  }

  // Multi-route navigation across all 5 supported routes succeeds cleanly
  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-30' });
  store.init();
  store.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 100000 });
  const { app, cleanup } = mountUiTestHarness(store);
  try {
    for (const route of ['dashboard', 'analytics', 'bills', 'history', 'settings']) {
      app.navigate(route);
      assert(document.getElementById('app-main').children.length > 0, `Route ${route} must render content`);
    }
  } finally {
    cleanup();
  }
});

test('phase4d batch2 A: complete backup round trip preserves all transactions, goals, splits, recurring records, and resists failed restore', async () => {
  const today = '2026-12-30';
  const s1 = createStore({ storage: createMemoryStorage(), getToday: () => today });
  s1.init();
  s1.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 300000,
    openingSavingsPaise: 100000,
  });

  const inc = s1.logTransaction({
    type: 'income',
    bucket: 'upi',
    source: 'freelance',
    amountPaise: 120000,
    effectiveDate: '2026-12-03',
    note: 'Client A',
  }).entry;
  const allow = s1.logTransaction({
    type: 'allowance',
    bucket: 'cash',
    amountPaise: 40000,
    effectiveDate: '2026-12-04',
    note: 'Pocket',
  }).entry;
  const exp = s1.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 30000,
    effectiveDate: '2026-12-05',
    note: 'Dinner',
    split: { friendName: 'Riya', owedPaise: 15000 },
  }).entry;
  const tr = s1.logTransaction({
    type: 'transfer',
    transferKind: 'internal',
    fromBucket: 'upi',
    toBucket: 'cash',
    amountPaise: 20000,
    effectiveDate: '2026-12-06',
    note: 'ATM',
  }).entry;

  const goal = s1.addSavingsGoal({ name: 'Emergency', targetPaise: 500000 });
  s1.contributeToGoal({
    goalId: goal.id,
    amountPaise: 50000,
    source: 'upi',
    effectiveDate: '2026-12-07',
  });

  const rule = s1.addRecurringRule({
    title: 'Cloud',
    kind: 'expense',
    category: 'subscriptions',
    amountPaise: 10000,
    bucket: 'upi',
    frequency: 'monthly',
    startDate: '2026-12-08',
  });
  await s1.confirmRecurringOccurrence(rule.id, '2026-12-08');

  const backupJson = s1.exportBackup();
  const origState = s1.getState();

  const freshBacking = createMemoryStorage();
  let failWrites = false;
  const freshStorage = {
    get length() { return freshBacking.length; },
    clear() { freshBacking.clear(); },
    key(i) { return freshBacking.key(i); },
    getItem(k) { return freshBacking.getItem(k); },
    setItem(k, v) {
      if (failWrites && k === STORAGE_KEYS.PRIMARY) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      freshBacking.setItem(k, v);
    },
    removeItem(k) { freshBacking.removeItem(k); },
  };
  const s2 = createStore({ storage: freshStorage, getToday: () => today });
  s2.init();
  await s2.restoreCompleteBackup(backupJson);

  const restored = s2.getState();
  assertEqual(restored.ledger.length, origState.ledger.length, 'Ledger entry count must match');
  for (const id of [inc.id, allow.id, exp.id, tr.id]) {
    assert(restored.ledger.some((e) => e.id === id), `Entry ${id} must preserve original ID`);
  }
  assertEqual(restored.savingsGoals.find((g) => g.id === goal.id).savedPaise, 50000);
  assertEqual(restored.splitRecords.length, origState.splitRecords.length);
  assertEqual(restored.recurringOccurrences.length, origState.recurringOccurrences.length);
  assertEqual(JSON.stringify(s2.getBalances()), JSON.stringify(s1.getBalances()));
  validateStateInvariants(restored, { today });

  // Failed restore (corrupt JSON & quota write failure) must preserve existing restored data
  await assertRejects(() => s2.restoreCompleteBackup('{broken json'), 'Corrupt backup must reject');
  failWrites = true;
  await assertRejects(() => s2.restoreCompleteBackup(backupJson), 'Quota failure must reject');
  failWrites = false;
  assertEqual(JSON.stringify(s2.getBalances()), JSON.stringify(s1.getBalances()));
});

test('phase4d batch2 B: CSV export/import round trip preserves special chars, enforces strict rejections, and isolates closed periods', () => {
  const today = '2026-12-30';
  const s1 = createStore({ storage: createMemoryStorage(), getToday: () => today });
  s1.init();
  s1.completeOnboarding({
    onboardingDate: '2026-11-10',
    cycleStartDay: 1,
    openingUpiPaise: 150000,
  });
  s1.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 10000,
    effectiveDate: '2026-11-15',
    note: 'Closed Nov',
  });
  s1.syncPeriodsToDate(today);

  s1.logTransaction({
    type: 'allowance',
    bucket: 'cash',
    amountPaise: 50000,
    effectiveDate: '2026-12-02',
    note: 'Dec "allowance", cash',
  });
  s1.logTransaction({
    type: 'income',
    bucket: 'upi',
    source: 'freelance',
    amountPaise: 70000,
    effectiveDate: '2026-12-03',
    note: '=SUM(A1:A2) note',
  });
  s1.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'travel',
    amountPaise: 15000,
    effectiveDate: '2026-12-04',
    note: 'Cab\nreceipt',
  });

  const importableCsv = s1.exportImportableCSV();
  const s2 = createStore({ storage: createMemoryStorage(), getToday: () => today });
  s2.init();
  s2.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1 });
  const res = s2.importTransactionsFromCSV(importableCsv);
  assertEqual(res.importedCount, 3);
  assertEqual(s2.getBalances().cash, 50000);
  assertEqual(s2.getBalances().upi, 55000);

  // Duplicate import into s2 rejects
  assertThrows(() => s2.importTransactionsFromCSV(importableCsv), 'Re-importing same CSV IDs must reject');

  // Empty dataset & malformed CSV reject
  const sEmpty = createStore({ storage: createMemoryStorage(), getToday: () => today });
  sEmpty.init();
  sEmpty.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1 });
  assertThrows(() => s2.importTransactionsFromCSV(sEmpty.exportImportableCSV()), 'Header-only CSV must reject');
  assertThrows(() => s2.importTransactionsFromCSV('bad,csv'), 'Malformed CSV must reject');

  // Full export containing closed-period & opening_balance rejects direct import
  assertThrows(() => s2.importTransactionsFromCSV(s1.exportCSV()), 'Full CSV with closed/opening rows must reject');
});

test('phase4d batch2 C: multi-tab conflicts prevent stale overwrites, sync UI, and discard open Settings confirmations', async () => {
  if (typeof document === 'undefined' || typeof window === 'undefined' || !window.localStorage) return;

  const today = '2026-12-30';
  const savedLocalSnapshot = new Map();
  for (let i = 0; i < window.localStorage.length; i += 1) {
    const k = window.localStorage.key(i);
    if (k !== null) savedLocalSnapshot.set(k, window.localStorage.getItem(k));
  }

  function dispatchStorageSync({ key, newValue = null, storageArea = window.localStorage }) {
    const ev = new Event('storage');
    Object.defineProperties(ev, {
      key: { value: key, enumerable: true },
      newValue: { value: newValue, enumerable: true },
      storageArea: { value: storageArea, enumerable: true },
    });
    window.dispatchEvent(ev);
  }

  try {
    window.localStorage.clear();
    const tabA = createStore({ getToday: () => today });
    tabA.init();
    tabA.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 100000 });
    const backupBeforeB = tabA.exportBackup();

    const { app, cleanup } = mountUiTestHarness(tabA);
    try {
      tabA.logTransaction({
        type: 'expense',
        bucket: 'upi',
        category: 'food_mess',
        amountPaise: 10000,
        effectiveDate: '2026-12-10',
        note: 'Tab A',
      });
      assertEqual(tabA.getBalances().upi, 90000);

      // Tab B writes independently to shared localStorage
      const tabB = createStore({ getToday: () => today });
      tabB.init();
      tabB.logTransaction({
        type: 'expense',
        bucket: 'upi',
        category: 'travel',
        amountPaise: 20000,
        effectiveDate: '2026-12-11',
        note: 'Tab B',
      });
      const rawAfterB = window.localStorage.getItem(STORAGE_KEYS.PRIMARY);

      // Stale Tab A destructive restore detects Tab B write and rejects without overwriting
      let conflictErr = null;
      try {
        await tabA.restoreCompleteBackup(backupBeforeB);
      } catch (err) {
        conflictErr = err;
      }
      assert(conflictErr && conflictErr.code === 'CONCURRENT_STORAGE_WRITE');
      assertEqual(window.localStorage.getItem(STORAGE_KEYS.PRIMARY), rawAfterB);
      assertEqual(tabA.getBalances().upi, 70000, 'Tab A must sync Tab B change');

      // Tab A receives storage event on Settings with open confirm box -> discards stale confirm
      app.navigate('settings');
      const restoreInput = document.getElementById('restore-file-input');
      Object.defineProperty(restoreInput, 'files', { configurable: true, get: () => [{ name: 'b.json', text: async () => backupBeforeB }] });
      restoreInput.dispatchEvent(new Event('change'));
      await flushUiMicrotasks();
      const staleBtn = Array.from(document.querySelectorAll('.settings-card .confirm-box button')).find((b) =>
        b.textContent.includes('Confirm Replace Data')
      );
      assert(Boolean(staleBtn));

      dispatchStorageSync({ key: STORAGE_KEYS.PRIMARY, newValue: rawAfterB });
      assertEqual(staleBtn.isConnected, false, 'Storage sync must detach stale confirm button');

      // Storage clear event resets Tab A cleanly without overwriting cleared storage
      window.localStorage.clear();
      dispatchStorageSync({ key: null, newValue: null });
      assertEqual(tabA.getState().onboardingCompleted, false);
      assertEqual(window.localStorage.getItem(STORAGE_KEYS.PRIMARY), null);
    } finally {
      cleanup();
    }
  } finally {
    window.localStorage.clear();
    for (const [k, v] of savedLocalSnapshot.entries()) {
      window.localStorage.setItem(k, v);
    }
  }
});

test('phase4d batch2 D: undo delete under concurrent changes, linked records, expiry, and persistence failures', async () => {
  let today = '2026-12-30';
  let now = 1700000000000;
  const backing = createMemoryStorage();
  let failPrimary = false;
  const storage = {
    get length() { return backing.length; },
    clear() { backing.clear(); },
    key(i) { return backing.key(i); },
    getItem(k) { return backing.getItem(k); },
    setItem(k, v) {
      if (failPrimary && k === STORAGE_KEYS.PRIMARY) {
        throw new DOMException('QuotaExceededError', 'QuotaExceededError');
      }
      backing.setItem(k, v);
    },
    removeItem(k) { backing.removeItem(k); },
  };
  const store = createStore({ storage, getToday: () => today, nowMs: () => now, undoTtlMs: 5000 });
  store.init();
  store.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 300000 });

  const goal = store.addSavingsGoal({ name: 'Trip', targetPaise: 100000 });
  const contrib = store.contributeToGoal({ goalId: goal.id, amountPaise: 30000, source: 'upi', effectiveDate: '2026-12-05' }).transferEntry;
  const splitExp = store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 40000,
    effectiveDate: '2026-12-06',
    note: 'Split',
    split: { friendName: 'Sam', owedPaise: 20000 },
  }).entry;
  const rule = store.addRecurringRule({
    title: 'Music',
    kind: 'expense',
    category: 'subscriptions',
    amountPaise: 10000,
    bucket: 'upi',
    frequency: 'monthly',
    startDate: '2026-12-07',
  });
  const recEntry = (await store.confirmRecurringOccurrence(rule.id, '2026-12-07')).entry;

  for (const id of [contrib.id, splitExp.id, recEntry.id]) {
    store.deleteEntry(id);
    const undoId = store.getPendingUndoMeta().undoId;
    store.undoDelete(undoId);
    assertThrows(() => store.undoDelete(undoId), 'Duplicate undo must reject');
  }
  assertEqual(store.getState().savingsGoals.find((g) => g.id === goal.id).savedPaise, 30000);
  assertEqual(store.getState().splitRecords.length, 1);
  assertEqual(store.getState().recurringOccurrences[0].status, 'posted');

  // Persistence failure rolls back cleanly and allows retry
  store.deleteEntry(contrib.id);
  const undoRetryId = store.getPendingUndoMeta().undoId;
  failPrimary = true;
  assertThrows(() => store.undoDelete(undoRetryId));
  failPrimary = false;
  store.undoDelete(undoRetryId);
  assertEqual(store.getState().savingsGoals.find((g) => g.id === goal.id).savedPaise, 30000);

  // Expiry & external modification block undo
  store.deleteEntry(splitExp.id);
  const expiredId = store.getPendingUndoMeta().undoId;
  now += 6000;
  assertThrows(() => store.undoDelete(expiredId), 'Expired undo must reject');

  store.deleteEntry(recEntry.id);
  const concurrentId = store.getPendingUndoMeta().undoId;
  const ext = createStore({ storage: createMemoryStorage(), getToday: () => today });
  ext.init();
  ext.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 99000 });
  const extRaw = ext.exportBackup();
  backing.setItem(STORAGE_KEYS.PRIMARY, extRaw);
  let errCaught = null;
  try { store.undoDelete(concurrentId); } catch (e) { errCaught = e; }
  assert(errCaught && errCaught.code === 'CONCURRENT_STORAGE_WRITE');
  assertEqual(backing.getItem(STORAGE_KEYS.PRIMARY), extRaw);
});

test('phase4d batch2 E: Service Worker v20->v21 upgrade, offline navigation, missing asset rejection, and network recovery', async () => {
  if (typeof fetch !== 'function' || typeof document === 'undefined') return;

  const swResp = await fetch('../sw.js');
  const swSource = await swResp.text();

  const backingCaches = new Map([
    ['budget-manager-shell-v20', new Map([['./index.html', 'v20-index']])],
  ]);
  let offline = true;
  const listeners = new Map();
  function matchInMap(storeMap, req, opts = {}) {
    const raw = typeof req === 'string' ? req : req.url;
    const u = new URL(raw, 'http://127.0.0.1/');
    const pathOnly = '.' + u.pathname;
    if (opts?.ignoreSearch) return storeMap.get(pathOnly) ?? storeMap.get(raw);
    return storeMap.get(raw) ?? (u.search === '' ? storeMap.get(pathOnly) : undefined);
  }
  const fakeCaches = {
    async open(name) {
      if (!backingCaches.has(name)) backingCaches.set(name, new Map());
      const m = backingCaches.get(name);
      return {
        async addAll(urls) { for (const u of urls) m.set(u, `cached:${u}`); },
        async match(req, opts) { const h = matchInMap(m, req, opts); return h ? { fromCache: name, body: h } : undefined; },
      };
    },
    async keys() { return Array.from(backingCaches.keys()); },
    async delete(name) { return backingCaches.delete(name); },
    async match(req, opts) {
      for (const [name, m] of backingCaches.entries()) {
        if (!name.startsWith('budget-manager-shell-')) continue;
        const h = matchInMap(m, req, opts);
        if (h) return { fromCache: name, body: h };
      }
      return undefined;
    },
  };
  const fakeSelf = {
    location: { origin: 'http://127.0.0.1' },
    caches: fakeCaches,
    clients: { async claim() {} },
    skipWaiting() { return Promise.resolve(); },
    addEventListener(t, fn) {
      if (!listeners.has(t)) listeners.set(t, []);
      listeners.get(t).push(fn);
    },
  };
  fakeSelf.self = fakeSelf;
  const fakeFetch = async (req) => {
    if (offline) throw new TypeError('Offline');
    return { fromNetwork: true, url: typeof req === 'string' ? req : req.url };
  };

  new Function('self', 'caches', 'fetch', swSource)(fakeSelf, fakeCaches, fakeFetch);
  let p1 = null;
  for (const fn of listeners.get('install') || []) fn({ waitUntil(p) { p1 = p; } });
  await p1;
  let p2 = null;
  for (const fn of listeners.get('activate') || []) fn({ waitUntil(p) { p2 = p; } });
  await p2;

  assertEqual(backingCaches.has('budget-manager-shell-v20'), false, 'v20 must be removed');
  assertEqual(backingCaches.has('budget-manager-shell-v21'), true, 'v21 must be active');

  // Offline query-string & navigation fallback
  let qResp = null;
  for (const fn of listeners.get('fetch') || []) {
    fn({ request: { method: 'GET', mode: 'navigate', url: 'http://127.0.0.1/?source=pwa' }, respondWith(p) { qResp = p; } });
  }
  assertEqual((await qResp)?.fromCache, 'budget-manager-shell-v21');

  let navResp = null;
  for (const fn of listeners.get('fetch') || []) {
    fn({ request: { method: 'GET', mode: 'navigate', url: 'http://127.0.0.1/bills' }, respondWith(p) { navResp = p; } });
  }
  assertEqual((await navResp)?.body, 'cached:./index.html');

  // Missing non-navigation asset must reject
  let assetErr = null;
  let assetP = null;
  for (const fn of listeners.get('fetch') || []) {
    fn({ request: { method: 'GET', mode: 'no-cors', url: 'http://127.0.0.1/missing.js' }, respondWith(p) { assetP = p; } });
  }
  try { await assetP; } catch (e) { assetErr = e; }
  assert(assetErr !== null);

  // Network recovery after reconnecting
  offline = false;
  let onlineP = null;
  for (const fn of listeners.get('fetch') || []) {
    fn({ request: { method: 'GET', mode: 'cors', url: 'http://127.0.0.1/api/ping.json' }, respondWith(p) { onlineP = p; } });
  }
  assertEqual((await onlineP)?.fromNetwork, true);
});

test('phase4d batch2 F: storage SecurityError, QuotaExceededError, quarantine, and post-recovery backup restore', async () => {
  const today = '2026-12-30';

  // 1. SecurityError on storage access
  const secStore = createStore({ storage: null, getToday: () => today });
  assertEqual(secStore.init().status, 'storage_unavailable');
  assertThrows(() => secStore.completeOnboarding({ onboardingDate: today, cycleStartDay: 1 }));

  // 2. Corrupt PRIMARY -> quarantine -> recovery once storage works
  const backing = createMemoryStorage();
  backing.setItem(STORAGE_KEYS.PRIMARY, '{corrupt json');
  let blockWrites = false;
  const stor = {
    get length() { return backing.length; },
    clear() { backing.clear(); },
    key(i) { return backing.key(i); },
    getItem(k) { return backing.getItem(k); },
    setItem(k, v) {
      if (blockWrites && k === STORAGE_KEYS.PRIMARY) throw new DOMException('QuotaExceededError', 'QuotaExceededError');
      backing.setItem(k, v);
    },
    removeItem(k) { backing.removeItem(k); },
  };

  const s = createStore({ storage: stor, getToday: () => today });
  assertEqual(s.init().status, 'quarantined');
  assertEqual(s.getQuarantinedPayload()?.rawPayload, '{corrupt json');

  // Seed a valid backup, simulate QuotaExceededError during restore, then recover cleanly
  const validSeed = createStore({ storage: createMemoryStorage(), getToday: () => today });
  validSeed.init();
  validSeed.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 123400 });
  const validBackup = validSeed.exportBackup();

  blockWrites = true;
  await assertRejects(() => s.restoreCompleteBackup(validBackup), 'Quota failure must reject restore');
  blockWrites = false;
  await s.restoreCompleteBackup(validBackup);
  assertEqual(s.getBalances().upi, 123400);
  assertEqual(s.getStartupNotice(), null);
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
