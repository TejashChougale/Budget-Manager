const CACHE_NAME = 'budget-manager-shell-v20';

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './assets/icons/icon.svg',
  './css/tokens.css',
  './css/base.css',
  './css/layout.css',
  './css/components.css',
  './js/app.js',
  './js/domain/constants.js',
  './js/domain/money.js',
  './js/domain/dates.js',
  './js/domain/periods.js',
  './js/domain/recurring.js',
  './js/domain/balances.js',
  './js/domain/fixedExpenses.js',
  './js/domain/splits.js',
  './js/domain/safeToSpend.js',
  './js/domain/analytics.js',
  './js/domain/insights.js',
  './js/domain/goals.js',
  './js/domain/validation.js',
  './js/storage/migrations.js',
  './js/storage/storageAdapter.js',
  './js/storage/backup.js',
  './js/storage/pdfReport.js',
  './js/state/store.js',
  './js/state/selectors.js',
  './js/ui/animate.js',
  './js/ui/charts.js',
  './js/ui/dom.js',
  './js/ui/formatters.js',
  './js/ui/icons.js',
  './js/ui/smartInsights.js',
  './js/ui/theme.js',
  './js/ui/modals/entryModal.js',
  './js/ui/views/onboardingView.js',
  './js/ui/views/dashboardView.js',
  './js/ui/views/analyticsView.js',
  './js/ui/views/billsView.js',
  './js/ui/views/historyView.js',
  './js/ui/views/settingsView.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL_ASSETS))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('budget-manager-shell-') && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const requestUrl = new URL(event.request.url);
  if (requestUrl.origin !== self.location.origin) return;

  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((cachedResponse) => {
      if (cachedResponse) return cachedResponse;
      return fetch(event.request).catch((err) => {
        if (event.request.mode === 'navigate') {
          return caches.match('./index.html').then((fallback) => {
            if (fallback) return fallback;
            throw err;
          });
        }
        throw err;
      });
    })
  );
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});
