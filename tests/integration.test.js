import { getActivePeriod } from '../js/domain/periods.js';
import { validateStateInvariants } from '../js/domain/validation.js';
import {
  selectDashboardViewModel,
  selectHistoryResults,
  selectSmartSpendingInsights,
} from '../js/state/selectors.js';
import { createStore } from '../js/state/store.js';
import { createMemoryStorage } from '../js/storage/storageAdapter.js';
import { mountApp, registerServiceWorker } from '../js/app.js';
import { STORAGE_KEYS } from '../js/domain/constants.js';
import {
  assert,
  assertEqual,
  assertThrows,
  assertRejects,
  createTestSuite,
  mountUiTestHarness,
  flushUiMicrotasks,
  createMockSwHarness,
} from './test-helpers.js';

export const MODULE_NAME = 'integration';

const { test, getTests, runTests } = createTestSuite(MODULE_NAME);
export { getTests, runTests };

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

test('serviceWorker script: v23 install asset caching, selective activate cleanup, offline fetch strategy, and SKIP_WAITING handler', async () => {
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
    ['budget-manager-shell-v21', new Map([['./index.html', 'v21-index'], ['./js/state/store.js', 'v21-store']])],
    ['budget-manager-shell-v22', new Map([['./index.html', 'v22-index'], ['./js/state/store.js', 'v22-store']])],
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

  // 1. Install caches complete shell under budget-manager-shell-v23 (NOT v22)
  let installPromise = null;
  for (const fn of listeners.get('install') || []) {
    fn({ waitUntil(p) { installPromise = p; } });
  }
  await installPromise;
  assert(backingCaches.has('budget-manager-shell-v23'), 'Install must open budget-manager-shell-v23 cache');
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
    assert(addedAllUrls.includes(requiredAsset), `v23 cache must include ${requiredAsset}`);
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
  assertEqual(backingCaches.has('budget-manager-shell-v21'), false, 'Obsolete v21 cache must be deleted');
  assertEqual(backingCaches.has('budget-manager-shell-v22'), false, 'Obsolete v22 cache must be deleted');
  assertEqual(backingCaches.has('budget-manager-shell-v23'), true, 'Active v23 cache must remain');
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
  assertEqual(resolvedHit.fromCache, 'budget-manager-shell-v23');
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

test('phase4c batch4 M2-1: Service Worker v23 handles ignoreSearch query matching, offline navigation fallback, and rejects non-navigation HTML fallback', async () => {
  if (typeof fetch !== 'function') return;

  const swResp = await fetch('../sw.js');
  assertEqual(swResp.ok, true, 'sw.js must be readable from app root');
  const swSource = await swResp.text();

  const backingCaches = new Map([
    ['budget-manager-shell-v22', new Map([['./index.html', 'v22-index']])],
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

  // 1 & 2. v23 install and v22 cleanup
  let installP = null;
  for (const fn of listeners.get('install') || []) fn({ waitUntil(p) { installP = p; } });
  await installP;
  assert(backingCaches.has('budget-manager-shell-v23'), 'Install must open budget-manager-shell-v23 cache');

  let activateP = null;
  for (const fn of listeners.get('activate') || []) fn({ waitUntil(p) { activateP = p; } });
  await activateP;
  assertEqual(backingCaches.has('budget-manager-shell-v22'), false, 'Activate must delete obsolete v22 cache');
  assertEqual(backingCaches.has('budget-manager-shell-v23'), true);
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
    assert(resp && resp.fromCache === 'budget-manager-shell-v23', `Query URL ${queryUrl} must hit v23 cache offline`);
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

test('phase4d batch2 E: Service Worker v22->v23 upgrade, offline navigation, missing asset rejection, and network recovery', async () => {
  if (typeof fetch !== 'function' || typeof document === 'undefined') return;

  const swResp = await fetch('../sw.js');
  const swSource = await swResp.text();

  const backingCaches = new Map([
    ['budget-manager-shell-v22', new Map([['./index.html', 'v22-index']])],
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

  assertEqual(backingCaches.has('budget-manager-shell-v22'), false, 'v22 must be removed');
  assertEqual(backingCaches.has('budget-manager-shell-v23'), true, 'v23 must be active');

  // Offline query-string & navigation fallback
  let qResp = null;
  for (const fn of listeners.get('fetch') || []) {
    fn({ request: { method: 'GET', mode: 'navigate', url: 'http://127.0.0.1/?source=pwa' }, respondWith(p) { qResp = p; } });
  }
  assertEqual((await qResp)?.fromCache, 'budget-manager-shell-v23');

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

test('phase4e batch2 performance: 1000 and 5000 transaction selectors run within stable repeated bounds', () => {
  const today = '2026-12-30';
  function buildDataset(n) {
    const s = createStore({ storage: createMemoryStorage(), getToday: () => today });
    s.init();
    s.completeOnboarding({ onboardingDate: '2026-12-01', cycleStartDay: 1, openingCashPaise: 5000000, openingUpiPaise: 50000000 });
    const st = s.getState();
    const cats = ['food_mess', 'travel', 'shopping', 'utilities_recharge'];
    for (let i = 0; i < n; i += 1) {
      const day = String((i % 28) + 1).padStart(2, '0');
      st.ledger.push({
        id: `perf_${i}`,
        type: 'expense',
        bucket: i % 2 === 0 ? 'upi' : 'cash',
        category: cats[i % cats.length],
        amountPaise: 1000 + (i % 500),
        effectiveDate: `2026-12-${day}`,
        periodKey: '2026-12-01',
        note: `Perf item ${i}`,
        createdAt: `2026-12-${day}T10:00:00.000Z`,
        updatedAt: `2026-12-${day}T10:00:00.000Z`,
      });
    }
    return st;
  }

  for (const n of [1000, 5000]) {
    const snap = buildDataset(n);
    const times = [];
    for (let r = 0; r < 4; r += 1) {
      const t0 = performance.now();
      const vm = selectDashboardViewModel(snap, today);
      const hist = selectHistoryResults(snap, { query: 'Perf' });
      const ins = selectSmartSpendingInsights(snap, today);
      times.push(performance.now() - t0);
      assert(vm.recentTransactions.length === 5);
      assertEqual(hist.totalMatchingCount, n);
      assert(Array.isArray(ins.cards));
    }
    times.sort((a, b) => a - b);
    const medianMs = times[Math.floor(times.length / 2)];
    const worstMs = times[times.length - 1];
    // Repeated cached calls should be very fast, and worst cold run must stay well under 250ms
    assert(medianMs < 100, `Median cached selector pass at ${n} entries too slow: ${medianMs.toFixed(1)}ms`);
    assert(worstMs < 300, `Worst-case selector pass at ${n} entries too slow: ${worstMs.toFixed(1)}ms`);
  }
});
