import { buildMonthlyReportData, computeStreaks } from '../js/domain/analytics.js';
import {
  assertSavingsNonNegativeChronological,
  computeBucketBalances,
  getNegativeSpendWarnings,
} from '../js/domain/balances.js';
import { RECURRING_STATE_LOCK_NAME, SCHEMA_VERSION } from '../js/domain/constants.js';
import { getActivePeriod } from '../js/domain/periods.js';
import { computeSafeToSpend } from '../js/domain/safeToSpend.js';
import {
  buildDeterministicRecurringLedgerEntryId,
  buildDeterministicRecurringOccurrenceId,
  createRecurringOccurrenceRecord,
  createRecurringRuleRecord,
  validateRecurringOccurrenceShape,
  validateRecurringOccurrencesCollection,
} from '../js/domain/recurring.js';
import { validateStateInvariants } from '../js/domain/validation.js';
import {
  selectCategoryBreakdown,
  selectHistoryResults,
  selectPendingRecurringOccurrences,
  selectRecurringHistoryViewModel,
  selectRecurringOccurrencesHistory,
} from '../js/state/selectors.js';
import { createStore } from '../js/state/store.js';
import * as backupApi from '../js/storage/backup.js';
import {
  parseAndValidateBackup,
  parseAndValidateCSVImport,
  parseRFC4180CSV,
  previewBackupJSON,
} from '../js/storage/backup.js';
import { createInitialAppState, migrateState } from '../js/storage/migrations.js';
import { formatPaisePDF, generateMonthlyReportPdf } from '../js/storage/pdfReport.js';
import { createMemoryStorage, createStorageAdapter } from '../js/storage/storageAdapter.js';
import { mountApp } from '../js/app.js';
import { STORAGE_KEYS } from '../js/domain/constants.js';
import { downloadBlob } from '../js/ui/dom.js';
import { createThemeController, readStoredThemePreference } from '../js/ui/theme.js';
import {
  assert,
  assertEqual,
  assertThrows,
  assertRejects,
  createTestSuite,
  assertValidPdfStructure,
  mountUiTestHarness,
  createCompatMockLocks,
  createCompatStorage,
  listStorageKeys,
} from './test-helpers.js';

export const MODULE_NAME = 'storage-safety';

const { test, getTests, runTests } = createTestSuite(MODULE_NAME);
export { getTests, runTests };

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
