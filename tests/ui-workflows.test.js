import { computeMonthlySummary, computeStreaks } from '../js/domain/analytics.js';
import { computeBucketBalances } from '../js/domain/balances.js';
import { deriveFixedInstanceState } from '../js/domain/fixedExpenses.js';
import { RECURRING_STATE_LOCK_NAME, SCHEMA_VERSION } from '../js/domain/constants.js';
import { getActivePeriod, getSortedPeriods } from '../js/domain/periods.js';
import { deriveSplitRecordState } from '../js/domain/splits.js';
import { validateStateInvariants } from '../js/domain/validation.js';
import {
  HISTORY_PAGE_SIZE,
  countAdvancedHistoryFilters,
  prepareHistorySearchContext,
  selectDashboardViewModel,
  selectHistoryResults,
  selectRecurringHistoryViewModel,
  selectSmartSpendingInsights,
} from '../js/state/selectors.js';
import { createStore } from '../js/state/store.js';
import {
  parseAndValidateBackup,
  parseAndValidateCSVImport,
  parseRFC4180CSV,
} from '../js/storage/backup.js';
import { createMemoryStorage } from '../js/storage/storageAdapter.js';
import { mountApp } from '../js/app.js';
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
import {
  assert,
  assertEqual,
  assertThrows,
  assertRejects,
  createTestSuite,
  mountUiTestHarness,
  flushUiMicrotasks,
} from './test-helpers.js';

export const MODULE_NAME = 'ui-workflows';

const { test, getTests, runTests } = createTestSuite(MODULE_NAME);
export { getTests, runTests };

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

test('phase4e batch1 settings accessibility: Quick Spend add/edit fields and showPaiseCheckbox have unique accessible labels and working interactions', () => {
  if (typeof document === 'undefined') return;

  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-30' });
  store.init();
  store.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 100000 });

  const { app, cleanup } = mountUiTestHarness(store);
  try {
    app.navigate('settings');

    // 1. Explicit showPaiseCheckbox label association & toggle
    const paiseCb = document.getElementById('set-show-paise');
    const paiseLabel = document.querySelector('label[for="set-show-paise"]');
    assert(Boolean(paiseCb) && Boolean(paiseLabel), 'showPaiseCheckbox must have explicit label[for="set-show-paise"]');
    const wasChecked = paiseCb.checked;
    paiseLabel.click();
    assertEqual(paiseCb.checked, !wasChecked, 'Clicking explicit label must toggle checkbox');

    // 2. No duplicate IDs in Settings
    const allIds = Array.from(document.querySelectorAll('#app-main [id]')).map((el) => el.id);
    assertEqual(new Set(allIds).size, allIds.length, 'Settings must contain zero duplicate IDs');

    // 3. Quick Spend Add form fields have accessible names and add works
    const shortcutsCard = Array.from(document.querySelectorAll('.settings-card')).find((c) =>
      c.textContent.includes('Quick Spend Shortcuts')
    );
    const addBtn = Array.from(shortcutsCard?.querySelectorAll('button') || []).find((b) =>
      b.textContent.includes('+ Add')
    );
    assert(Boolean(addBtn), 'Quick Spend + Add button must exist');
    addBtn.click();

    const addForm = Array.from(document.querySelectorAll('.settings-card form')).find((f) =>
      f.querySelector('button[type="submit"]')?.textContent.includes('Save Shortcut')
    );
    assert(Boolean(addForm));
    const addName = addForm.querySelector('input[type="text"]');
    const addAmt = addForm.querySelector('input[inputmode="decimal"]');
    const addCat = addForm.querySelector('select');
    assert(Boolean(addName?.getAttribute('aria-label')?.trim()), 'addName must have aria-label');
    assert(Boolean(addAmt?.getAttribute('aria-label')?.trim()), 'addAmt must have aria-label');
    assert(Boolean(addCat?.getAttribute('aria-label')?.trim()), 'addCat must have aria-label');

    addName.value = 'Tea';
    addAmt.value = '20';
    addForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assert(store.getState().quickSpendShortcuts.some((s) => s.name === 'Tea' && s.amountPaise === 2000));

    // 4. Quick Spend Edit form fields have accessible names and edit works
    const editBtn = Array.from(document.querySelectorAll('.settings-card button')).find(
      (b) => b.getAttribute('aria-label')?.includes('Edit shortcut Tea') || b.title === 'Edit shortcut'
    );
    const shortcutEditBtn =
      editBtn ||
      Array.from(document.querySelectorAll('.settings-card .icon-btn')).find((b) =>
        b.getAttribute('aria-label')?.toLowerCase().includes('edit')
      );
    assert(Boolean(shortcutEditBtn), 'Quick Spend edit button must exist');
    shortcutEditBtn.click();

    const editForm = Array.from(document.querySelectorAll('.settings-card form')).find((f) =>
      f.querySelector('button[type="submit"]')?.textContent.includes('Update Shortcut')
    );
    assert(Boolean(editForm));
    const editName = editForm.querySelector('input[type="text"]');
    const editAmt = editForm.querySelector('input[inputmode="decimal"]');
    const editCat = editForm.querySelector('select');
    assert(Boolean(editName?.getAttribute('aria-label')?.trim()), 'editName must have aria-label');
    assert(Boolean(editAmt?.getAttribute('aria-label')?.trim()), 'editAmt must have aria-label');
    assert(Boolean(editCat?.getAttribute('aria-label')?.trim()), 'editCat must have aria-label');

    editName.value = 'Masala Tea';
    editAmt.value = '25';
    editForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assert(store.getState().quickSpendShortcuts.some((s) => s.name === 'Masala Tea' && s.amountPaise === 2500));
  } finally {
    cleanup();
  }
});

test('phase4e batch1 mobile touch targets: targeted controls meet >= 44px on 320px/375px/430px without overflow or desktop regression', async () => {
  if (typeof document === 'undefined') return;

  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-30' });
  store.init();
  store.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 150000 });
  store.addQuickSpendShortcut({ name: 'Coffee', amountPaise: 3000, category: 'chai_snacks' });
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 10000,
    effectiveDate: '2026-12-10',
    note: 'Lunch',
  });

  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.left = '-9999px';
  iframe.style.top = '0';
  iframe.style.height = '844px';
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
        <header class="app-header"><div class="app-header__inner"><nav id="top-nav" class="top-nav"></nav></div></header>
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

    // Render Dashboard & Settings inside iframe to verify real computed CSS dimensions
    const mainEl = iframeDoc.getElementById('app-main');
    const measureForWidth = (widthPx, routeFn) => {
      iframe.style.width = `${widthPx}px`;
      mainEl.textContent = '';
      mainEl.appendChild(routeFn());
      // Force layout
      void iframeDoc.documentElement.offsetWidth;
      return iframeDoc.documentElement.scrollWidth - iframeDoc.documentElement.clientWidth;
    };

    for (const widthPx of [320, 375, 430]) {
      const dashOverflow = measureForWidth(widthPx, () =>
        renderDashboardView(store, { onOpenEntryModal: () => {}, onNavigate: () => {} })
      );
      assertEqual(dashOverflow <= 0, true, `Dashboard must not overflow at ${widthPx}px`);
      for (const el of mainEl.querySelectorAll('.quick-bucket-btn, .quick-chip, .btn--sm, .btn--xs, .link-btn')) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        assert(rect.height >= 43.5, `Mobile control ${el.className} height ${rect.height}px < 44px at ${widthPx}px`);
        if (el.classList.contains('quick-bucket-btn')) {
          assert(rect.width >= 43.5, `quick-bucket-btn width ${rect.width}px < 44px at ${widthPx}px`);
        }
      }

      const settingsOverflow = measureForWidth(widthPx, () => renderSettingsView(store));
      assertEqual(settingsOverflow <= 0, true, `Settings must not overflow at ${widthPx}px`);
      for (const el of mainEl.querySelectorAll('.icon-btn, .btn--sm, .btn--xs')) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        assert(rect.height >= 43.5, `Settings control ${el.className} height ${rect.height}px < 44px at ${widthPx}px`);
        if (el.classList.contains('icon-btn')) {
          assert(rect.width >= 43.5, `Settings icon-btn width ${rect.width}px < 44px at ${widthPx}px`);
        }
      }
    }

    // Desktop (1280px) preserves compact .btn--sm / .icon-btn sizing (< 44px)
    measureForWidth(1280, () => renderSettingsView(store));
    const desktopIconBtn = mainEl.querySelector('.icon-btn');
    assert(Boolean(desktopIconBtn));
    assert(desktopIconBtn.getBoundingClientRect().height < 44, 'Desktop .icon-btn must remain compact (< 44px)');
  } finally {
    iframe.remove();
  }
});

test('phase4e batch2 render snapshots: single getState() clone per route render and zero clones on same-day focus/visibility', () => {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  const store = createStore({ storage: createMemoryStorage(), getToday: () => '2026-12-30' });
  store.init();
  store.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingUpiPaise: 200000 });
  store.logTransaction({ type: 'expense', bucket: 'upi', category: 'food_mess', amountPaise: 15000, effectiveDate: '2026-12-10', note: 'Lunch' });

  let getStateCalls = 0;
  const origGetState = store.getState;
  store.getState = () => {
    getStateCalls += 1;
    return origGetState();
  };

  const { app, cleanup } = mountUiTestHarness(store);
  try {
    // Same-day focus / visibilitychange must perform 0 full-state clones
    getStateCalls = 0;
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    assertEqual(getStateCalls, 0, 'Same-day focus/visibility must not call store.getState()');

    // Navigating across all 5 routes must perform at most 1 store.getState() clone per render
    for (const route of ['dashboard', 'bills', 'analytics', 'history', 'settings']) {
      getStateCalls = 0;
      app.navigate(route);
      assert(getStateCalls <= 1, `Route ${route} render must call store.getState() at most once (got ${getStateCalls})`);
    }
  } finally {
    store.getState = origGetState;
    cleanup();
  }
});

test('mobile a11y touch targets: Smart Insights, .btn--xs, and shared targets meet strict >= 44px across 320px/375px/430px while preserving 768px/1280px layouts', async () => {
  if (typeof document === 'undefined') return;

  let today = '2026-10-30';
  const store = createStore({ storage: createMemoryStorage(), getToday: () => today });
  store.init();
  store.completeOnboarding({
    onboardingDate: '2026-10-01',
    cycleStartDay: 1,
    expectedAllowancePaise: 1500000,
    openingUpiPaise: 1500000,
  });
  for (let d = 5; d <= 20; d += 3) {
    store.logTransaction({
      type: 'expense',
      bucket: 'upi',
      category: 'food_mess',
      amountPaise: 25000,
      effectiveDate: `2026-10-${String(d).padStart(2, '0')}`,
      note: 'Meal',
    });
  }
  today = '2026-11-30';
  store.syncPeriodsToDate(today);
  for (let d = 5; d <= 20; d += 3) {
    store.logTransaction({
      type: 'expense',
      bucket: 'upi',
      category: 'food_mess',
      amountPaise: 25000,
      effectiveDate: `2026-11-${String(d).padStart(2, '0')}`,
      note: 'Meal',
    });
  }
  today = '2026-12-08';
  store.syncPeriodsToDate(today);
  store.logTransaction({
    type: 'expense',
    bucket: 'upi',
    category: 'food_mess',
    amountPaise: 650000,
    effectiveDate: '2026-12-05',
    note: 'Celebratory dinner with group',
  });
  store.addQuickSpendShortcut({ name: 'Tea', amountPaise: 2000, category: 'chai_snacks' });
  store.addSavingsGoal({ name: 'Laptop Fund', targetPaise: 500000 });

  const iframe = document.createElement('iframe');
  iframe.style.cssText = 'position:fixed;left:-10000px;top:0;width:1280px;height:900px;border:0;visibility:hidden;';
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
        <aside id="app-sidebar" class="app-sidebar"><div class="sidebar-top"><div class="sidebar-brand"><div class="sidebar-brand__text"><span class="sidebar-brand__name">Budget Manager</span></div></div></div><nav id="side-nav" class="side-nav"></nav></aside>
        <div id="sidebar-backdrop" class="sidebar-backdrop"></div>
        <div class="app-workspace">
          <header class="app-header"><div class="app-header__inner"><span id="header-page-title" class="app-header__page-title">App</span></div></header>
          <main id="app-main" class="app-main"></main>
        </div>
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

    const mainEl = iframeDoc.getElementById('app-main');
    const waitFrame = () =>
      new Promise((resolve) => iframeWin.requestAnimationFrame(() => iframeWin.requestAnimationFrame(resolve)));

    function assertNoOverlap(container, label) {
      const children = Array.from(container.children).filter((child) => {
        const r = child.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      for (let i = 0; i < children.length; i += 1) {
        const ra = children[i].getBoundingClientRect();
        for (let j = i + 1; j < children.length; j += 1) {
          const rb = children[j].getBoundingClientRect();
          const overlaps =
            ra.right > rb.left + 0.5 &&
            rb.right > ra.left + 0.5 &&
            ra.bottom > rb.top + 0.5 &&
            rb.bottom > ra.top + 0.5;
          assert(!overlaps, `Overlapping controls in ${label}`);
        }
      }
    }

    const routes = [
      {
        name: 'analytics',
        render: () => {
          const view = renderAnalyticsView(store, { onNavigate: () => {} });
          view.querySelector('.smart-insight-why-btn')?.click();
          return view;
        },
        mobileSelector: '.smart-insight-why-btn, .smart-insight-action-btn, .btn--sm, .btn--xs',
        squareSelector: '',
      },
      {
        name: 'dashboard',
        render: () => renderDashboardView(store, { onOpenEntryModal: () => {}, onNavigate: () => {} }),
        mobileSelector: '.smart-insights-view-all-btn, .smart-insight-why-btn, .smart-insight-action-btn, .quick-bucket-btn, .quick-chip, .btn--sm, .btn--xs',
        squareSelector: '.quick-bucket-btn',
      },
      {
        name: 'history',
        render: () => renderHistoryView(store, { onOpenEntryModal: () => {} }),
        mobileSelector: '.history-layout .filter-pill, .history-layout .icon-btn, .history-layout .btn--sm, .history-layout .btn--xs',
        squareSelector: '.history-layout .icon-btn',
      },
      {
        name: 'settings',
        render: () => renderSettingsView(store),
        mobileSelector: '.icon-btn, .btn--sm, .btn--xs',
        squareSelector: '.icon-btn',
      },
    ];

    for (const route of routes) {
      mainEl.textContent = '';
      mainEl.appendChild(iframeDoc.adoptNode(route.render()));

      for (const widthPx of [320, 375, 430, 768, 1280]) {
        iframe.style.width = `${widthPx}px`;
        await waitFrame();

        const layoutWidth = iframeDoc.documentElement.clientWidth;
        assert(
          iframeDoc.documentElement.scrollWidth <= layoutWidth,
          `${route.name} overflowed at ${widthPx}px: ${iframeDoc.documentElement.scrollWidth} > ${layoutWidth}`
        );

        for (const group of mainEl.querySelectorAll('.smart-insight-card__controls, .tx-actions, .quick-bucket-group')) {
          assertNoOverlap(group, `${route.name}@${widthPx}px`);
        }

        const targets = Array.from(mainEl.querySelectorAll(route.mobileSelector)).filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        assert(targets.length > 0, `Expected touch targets in ${route.name}`);

        if (widthPx <= 430) {
          for (const el of targets) {
            const rect = el.getBoundingClientRect();
            assert(
              rect.height >= 44,
              `${route.name} at ${widthPx}px control "${el.className}" unrounded height ${rect.height} < 44`
            );
            assert(
              rect.right <= layoutWidth + 0.5,
              `${route.name} at ${widthPx}px control "${el.className}" exceeds viewport width`
            );
          }
          if (route.squareSelector) {
            for (const sq of mainEl.querySelectorAll(route.squareSelector)) {
              const rect = sq.getBoundingClientRect();
              if (rect.width === 0 && rect.height === 0) continue;
              assert(
                rect.width >= 44,
                `${route.name} at ${widthPx}px square target "${sq.className}" unrounded width ${rect.width} < 44`
              );
            }
          }
        } else {
          // Tablet (768px) and Desktop (1280px) preserve compact button heights (< 44px)
          const compactBtn =
            mainEl.querySelector('.smart-insight-action-btn') ||
            mainEl.querySelector('.btn--xs') ||
            mainEl.querySelector('.icon-btn') ||
            mainEl.querySelector('.btn--sm');
          assert(Boolean(compactBtn), `Expected compact control on ${route.name} at ${widthPx}px`);
          assert(
            compactBtn.getBoundingClientRect().height < 44,
            `${route.name} at ${widthPx}px should preserve compact height (< 44px), got ${compactBtn.getBoundingClientRect().height}`
          );
        }
      }
    }
  } finally {
    iframe.remove();
  }
});
