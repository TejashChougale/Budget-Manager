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
import { computeBucketBalances } from '../js/domain/balances.js';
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
import {
  advanceRecurringDueDate,
  calculateNextRecurringDueDate,
  createRecurringRuleRecord,
  derivePendingRecurringOccurrences,
  isRecurringRuleDue,
  nextMonotonicIso,
  resolveInitialNextDueDate,
  validateRecurringOccurrenceShape,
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
  getEntryPermissions,
  selectDashboardViewModel,
  selectFixedBillsViewModel,
  selectHistoryGroups,
  selectHistoryResults,
  selectPendingRecurringOccurrences,
  selectRecurringHistoryViewModel,
  selectSavingsGoalsViewModel,
  selectSmartSpendingInsights,
  selectUpcomingRecurringOccurrences,
} from '../js/state/selectors.js';
import { createStore } from '../js/state/store.js';
import { parseAndValidateBackup } from '../js/storage/backup.js';
import { createInitialAppState } from '../js/storage/migrations.js';
import { createMemoryStorage } from '../js/storage/storageAdapter.js';
import { STORAGE_KEYS } from '../js/domain/constants.js';
import {
  assert,
  assertEqual,
  assertThrows,
  createTestSuite,
  mountUiTestHarness,
} from './test-helpers.js';

export const MODULE_NAME = 'domain-core';

const { test, getTests, runTests } = createTestSuite(MODULE_NAME);
export { getTests, runTests };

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

test('phase4e batch2 state isolation: getState snapshots are isolated and isOnboardingCompleted tracks state without cloning', () => {
  const today = '2026-12-30';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.init();
  assertEqual(typeof store.isOnboardingCompleted, 'function', 'store.isOnboardingCompleted must exist');
  assertEqual(store.isOnboardingCompleted(), false);

  store.completeOnboarding({
    onboardingDate: '2026-12-01',
    cycleStartDay: 1,
    openingCashPaise: 50000,
    openingUpiPaise: 150000,
  });
  assertEqual(store.isOnboardingCompleted(), true);

  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 10000,
    effectiveDate: '2026-12-10',
    note: 'Meal',
  });

  const snap1 = store.getState();
  const snap2 = store.getState();
  assert(snap1 !== snap2, 'Separate getState() calls must return distinct references');
  assert(snap1.ledger !== snap2.ledger && snap1.settings !== snap2.settings);

  // Mutating snap1 deeply must not affect snap2 or internal store state
  snap1.ledger.push({ id: 'injected', amountPaise: 999999 });
  snap1.settings.protectedReservePaise = 999999;
  snap1.periods['2026-12-01'].status = 'closed';

  assertEqual(store.getState().ledger.some((e) => e.id === 'injected'), false);
  assertEqual(store.getBalances().upi, 140000);
  assertEqual(getActivePeriod(store.getState()).status, 'active');
  assertEqual(snap2.ledger.length, store.getState().ledger.length);
});

test('phase4e batch2 selector memoization: cached selectors isolate returned mutations, invalidate on changes, and isolate stores', () => {
  const today = '2026-12-30';
  const sA = createStore({ storage: createMemoryStorage(), getToday: () => today });
  sA.init();
  sA.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 200000 });
  sA.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 20000, effectiveDate: '2026-12-05', note: 'Food A' });
  sA.logTransaction({ type: 'expense', bucket: 'upi', category: 'travel', amountPaise: 10000, effectiveDate: '2026-12-08', note: 'Cab A' });

  const sB = createStore({ storage: createMemoryStorage(), getToday: () => today });
  sB.init();
  sB.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 500000 });
  sB.logTransaction({ type: 'expense', bucket: 'upi', category: 'shopping', amountPaise: 50000, effectiveDate: '2026-12-09', note: 'Shop B' });

  const snapA = sA.getState();
  const snapB = sB.getState();

  // 1. Mutating returned selector results must not corrupt future calls on the same state
  const vmA1 = selectDashboardViewModel(snapA, today);
  vmA1.balances.upi = -123456;
  vmA1.recentTransactions.push({ entry: { id: 'forged' } });
  const vmA2 = selectDashboardViewModel(snapA, today);
  assertEqual(vmA2.balances.upi, 170000, 'Mutating returned Dashboard VM must not poison cache');
  assertEqual(vmA2.recentTransactions.some((r) => r.entry.id === 'forged'), false);

  const histA1 = selectHistoryResults(snapA, { query: 'Food' });
  histA1.groups.push({ date: null, items: [] });
  const histA2 = selectHistoryResults(snapA, { query: 'Food' });
  assertEqual(histA2.groups.length, 1, 'Mutating returned History result must not poison cache');

  const insA1 = selectSmartSpendingInsights(snapA, today);
  insA1.cards.push({ id: 'fake_insight' });
  const insA2 = selectSmartSpendingInsights(snapA, today);
  assertEqual(insA2.cards.some((c) => c.id === 'fake_insight'), false, 'Mutating returned Insights result must not poison cache');

  // 2. Different stores / states stay isolated
  assertEqual(selectDashboardViewModel(snapB, today).balances.upi, 450000);
  assertEqual(selectDashboardViewModel(snapA, today).balances.upi, 170000);

  // 3. In-place mutation of a passed state object invalidates cache cleanly
  const mutableSnap = sA.getState();
  assertEqual(selectDashboardViewModel(mutableSnap, today).totalSpentThisMonthPaise, 30000);
  mutableSnap.ledger.push({
    id: 'inplace_1',
    type: 'expense',
    bucket: 'upi',
    category: 'other',
    amountPaise: 5000,
    effectiveDate: '2026-12-12',
    periodKey: '2026-12-01',
    note: 'InPlace',
    createdAt: '2026-12-12T10:00:00.000Z',
    updatedAt: '2026-12-12T10:00:00.000Z',
  });
  assertEqual(selectDashboardViewModel(mutableSnap, today).totalSpentThisMonthPaise, 35000, 'In-place ledger mutation must invalidate Dashboard selector cache');
  assertEqual(selectHistoryResults(mutableSnap, { query: 'InPlace' }).totalMatchingCount, 1, 'In-place ledger mutation must invalidate History selector cache');

  // 4. LRU rotation across > 10 states preserves accuracy
  for (let i = 0; i < 12; i += 1) {
    const tmp = sA.getState();
    const expEntry = tmp.ledger.find((e) => e.type === 'expense');
    expEntry.amountPaise += i * 100;
    const tmpVm = selectDashboardViewModel(tmp, today);
    assertEqual(tmpVm.totalSpentThisMonthPaise, 30000 + i * 100);
  }
});
