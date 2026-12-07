import { STORAGE_KEYS } from './domain/constants.js';
import { createDefaultHistoryFilters } from './state/selectors.js';
import { createStore } from './state/store.js';
import { el, showToast } from './ui/dom.js';
import { createIcon } from './ui/icons.js';
import { openEntryModal } from './ui/modals/entryModal.js';
import { renderBillsView } from './ui/views/billsView.js';
import { renderDashboardView } from './ui/views/dashboardView.js';
import { renderHistoryView } from './ui/views/historyView.js';
import { renderOnboardingView } from './ui/views/onboardingView.js';
import { renderSettingsView } from './ui/views/settingsView.js';

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker
    .register('./sw.js')
    .then((registration) => {
      registration.addEventListener('updatefound', () => {
        const installing = registration.installing;
        if (!installing) return;
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed' && navigator.serviceWorker.controller) {
            showToast('App update ready. Reload to apply.', 'info');
          }
        });
      });
    })
    .catch(() => {
      // Service Worker unavailable in current context
    });
}

/**
 * Mounts the Budget Manager application onto the DOM.
 * @param {{ store?: ReturnType<typeof createStore> }} [options]
 */
export function mountApp({ store = createStore() } = {}) {
  store.init();
  store.syncPeriodsToDate();

  let activeRoute = 'dashboard';
  let deferredInstallPrompt = null;
  let summaryPeriodKey = null;
  let selectedQuickBucket = null;
  let prevDefaultSpendBucket = store.getState().settings.defaultSpendBucket;
  let prevOnboardingCompleted = store.getState().onboardingCompleted;
  const historyFilters = createDefaultHistoryFilters();
  const recurringUiState = {
    busyKeys: new Map(),
    errorMessage: null,
  };
  const settingsUiState = {
    restoreError: null,
    resetError: null,
  };

  const mainEl = document.getElementById('app-main');
  const topNavEl = document.getElementById('top-nav');
  const bottomNavEl = document.getElementById('bottom-nav');

  function navigate(route) {
    activeRoute = route;
    settingsUiState.restoreError = null;
    settingsUiState.resetError = null;
    render();
  }

  function handleOpenEntryModal(opts) {
    openEntryModal(store, opts);
  }

  async function triggerInstall() {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    try {
      await deferredInstallPrompt.userChoice;
    } catch {
      // Ignore user cancel
    }
    deferredInstallPrompt = null;
    render();
  }

  function renderNav(isOnboarded) {
    if (topNavEl) topNavEl.textContent = '';
    if (bottomNavEl) bottomNavEl.textContent = '';
    if (!isOnboarded) {
      if (bottomNavEl) bottomNavEl.hidden = true;
      return;
    }
    if (bottomNavEl) bottomNavEl.hidden = false;

    const items = [
      ['dashboard', 'Dashboard', 'dashboard'],
      ['bills', 'Bills & Splits', 'bills'],
      ['history', 'History', 'history'],
      ['settings', 'Settings', 'settings'],
    ];

    for (const [route, label, icon] of items) {
      const active = activeRoute === route;
      if (topNavEl) {
        topNavEl.appendChild(
          el(
            'button',
            {
              type: 'button',
              className: `nav-pill ${active ? 'nav-pill--active' : ''}`,
              'aria-current': active ? 'page' : undefined,
              onClick: () => navigate(route),
            },
            createIcon(icon, 16),
            label
          )
        );
      }
      if (bottomNavEl) {
        bottomNavEl.appendChild(
          el(
            'button',
            {
              type: 'button',
              className: `bottom-nav__item ${active ? 'bottom-nav__item--active' : ''}`,
              'aria-current': active ? 'page' : undefined,
              onClick: () => navigate(route),
            },
            createIcon(icon, 20),
            el('span', {}, label)
          )
        );
      }
    }
  }

  function renderQuarantineRecovery(notice) {
    const quarantined = store.getQuarantinedPayload();
    return el(
      'div',
      { className: 'glass-card notice-banner notice-banner--danger', role: 'alert' },
      createIcon('alert', 18),
      el(
        'div',
        { className: 'notice-banner__body' },
        el('strong', {}, notice.message),
        el(
          'div',
          { className: 'button-row' },
          quarantined
            ? el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn--xs btn--secondary',
                  onClick: () => {
                    const blob = new Blob([quarantined.rawPayload], { type: 'application/json' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = `budget-manager-corrupt-${store.getToday()}.json`;
                    a.click();
                    URL.revokeObjectURL(url);
                  },
                },
                'Download Quarantined Data'
              )
            : null
        )
      )
    );
  }

  function render() {
    if (!mainEl) return;
    const state = store.getState();
    const notice = store.getStartupNotice();

    if (!state.onboardingCompleted && prevOnboardingCompleted) {
      selectedQuickBucket = null;
      summaryPeriodKey = null;
      recurringUiState.busyKeys.clear();
      recurringUiState.errorMessage = null;
      settingsUiState.restoreError = null;
      settingsUiState.resetError = null;
      Object.assign(historyFilters, createDefaultHistoryFilters());
    } else if (state.settings.defaultSpendBucket !== prevDefaultSpendBucket) {
      selectedQuickBucket = null;
    }
    prevOnboardingCompleted = state.onboardingCompleted;
    prevDefaultSpendBucket = state.settings.defaultSpendBucket;

    renderNav(state.onboardingCompleted);
    mainEl.textContent = '';

    if (notice) {
      mainEl.appendChild(renderQuarantineRecovery(notice));
    }

    if (!state.onboardingCompleted) {
      mainEl.appendChild(renderOnboardingView(store));
      return;
    }

    if (activeRoute === 'bills') {
      mainEl.appendChild(renderBillsView(store));
      return;
    }

    if (activeRoute === 'history') {
      mainEl.appendChild(
        renderHistoryView(store, {
          onOpenEntryModal: handleOpenEntryModal,
          filterState: historyFilters,
        })
      );
      return;
    }

    if (activeRoute === 'settings') {
      mainEl.appendChild(
        renderSettingsView(store, {
          installPrompt: deferredInstallPrompt,
          onTriggerInstall: triggerInstall,
          settingsUiState,
          onSettingsUiChange: () => {
            if (activeRoute === 'settings') {
              render();
            }
          },
        })
      );
      return;
    }

    mainEl.appendChild(
      renderDashboardView(store, {
        onOpenEntryModal: handleOpenEntryModal,
        onNavigate: navigate,
        summaryPeriodKey,
        onSelectSummaryPeriod: (key) => {
          summaryPeriodKey = key || null;
          render();
        },
        selectedQuickBucket,
        onSelectQuickBucket: (bucket) => {
          selectedQuickBucket = bucket;
        },
        recurringUiState,
        onRecurringUiChange: () => {
          if (activeRoute === 'dashboard') {
            render();
          }
        },
      })
    );
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      deferredInstallPrompt = event;
      render();
    });
  }

  store.subscribe((_nextState, meta) => {
    if (meta?.reason === 'backup_restore' || meta?.reason === 'reset' || meta?.reason === 'reload') {
      Object.assign(historyFilters, createDefaultHistoryFilters());
      selectedQuickBucket = null;
      summaryPeriodKey = null;
      recurringUiState.errorMessage = null;
      settingsUiState.restoreError = null;
      settingsUiState.resetError = null;
    } else {
      recurringUiState.errorMessage = null;
      settingsUiState.restoreError = null;
      settingsUiState.resetError = null;
    }
    render();
  });
  render();

  return { store, navigate, render };
}

function bootstrap() {
  const { store } = mountApp();

  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEYS.PRIMARY) {
      store.reloadFromStorage();
      showToast('Synced changes from another tab.', 'info');
    }
  });

  if (navigator.storage && typeof navigator.storage.persist === 'function') {
    navigator.storage.persist().catch(() => {});
  }

  registerServiceWorker();
}

if (typeof document !== 'undefined' && !globalThis.__BUDGET_MANAGER_TEST_MODE__) {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap);
  } else {
    bootstrap();
  }
}
