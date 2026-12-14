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
import { createThemeController } from './ui/theme.js';

/**
 * Registers the Service Worker and manages user-confirmed update activation via SKIP_WAITING.
 * Never auto-reloads on background updates; reloads at most once on `controllerchange`
 * only after the user explicitly triggers `applyUpdate()`.
 * @param {{
 *   serviceWorker?: ServiceWorkerContainer | null,
 *   onUpdateStateChange?: (state: { status: 'idle' | 'available' | 'applying' }) => void,
 *   onStatusToast?: (message: string, tone?: 'info' | 'success' | 'warning' | 'danger') => void,
 *   reloadPage?: () => void
 * }} [options]
 */
export function registerServiceWorker({
  serviceWorker = typeof navigator !== 'undefined' ? navigator.serviceWorker : null,
  onUpdateStateChange,
  onStatusToast = showToast,
  reloadPage = () => window.location.reload(),
} = {}) {
  let registration = null;
  let waitingWorker = null;
  let applyingWorker = null;
  let dismissedWorker = null;
  let status = 'idle';
  let pendingUserReload = false;
  let pendingWithoutController = false;
  let reloaded = false;
  const trackedWorkers = new WeakSet();

  function getSnapshot() {
    return { status };
  }

  function notifyState() {
    onUpdateStateChange?.(getSnapshot());
  }

  function resetApplyingState() {
    pendingUserReload = false;
    pendingWithoutController = false;
    applyingWorker = null;
  }

  function clearWaitingUi() {
    waitingWorker = null;
    status = 'idle';
    resetApplyingState();
    notifyState();
  }

  function finalizeReload() {
    if (reloaded) return;
    reloaded = true;
    resetApplyingState();
    waitingWorker = null;
    status = 'idle';
    notifyState();
    reloadPage();
  }

  function tryFinalizeApplyingUpdate() {
    if (!pendingUserReload || reloaded || !applyingWorker) {
      return false;
    }
    if (applyingWorker.state !== 'activated') {
      return false;
    }
    const currentController = serviceWorker?.controller ?? null;
    if (
      currentController === applyingWorker ||
      (pendingWithoutController && currentController === null)
    ) {
      finalizeReload();
      return true;
    }
    return false;
  }

  function watchWorker(worker) {
    if (!worker || trackedWorkers.has(worker)) return;
    trackedWorkers.add(worker);
    worker.addEventListener('statechange', () => {
      if (
        worker.state === 'installed' &&
        (serviceWorker?.controller || registration?.waiting === worker)
      ) {
        if (!registration?.waiting) {
          waitingWorker = worker;
        }
        syncWaitingWorker({ emitToast: true });
        return;
      }

      if (worker.state === 'redundant') {
        const wasApplying = pendingUserReload;
        if (waitingWorker === worker || applyingWorker === worker || wasApplying) {
          resetApplyingState();
          if (waitingWorker === worker) waitingWorker = null;
          status = 'idle';
          syncWaitingWorker({ emitToast: false });
          if (wasApplying) {
            onStatusToast?.('App update could not be applied.', 'warning');
          }
          notifyState();
        }
        return;
      }

      if (worker.state === 'activated') {
        if (pendingUserReload && applyingWorker === worker) {
          tryFinalizeApplyingUpdate();
          return;
        }
        if (
          !pendingUserReload &&
          waitingWorker === worker &&
          registration?.waiting !== worker
        ) {
          clearWaitingUi();
        }
      }
    });
  }

  function syncWaitingWorker({ emitToast = true } = {}) {
    if (!registration) return;
    const candidate = registration.waiting;
    if (!candidate || candidate.state === 'redundant') {
      if (status === 'available' && (!waitingWorker || waitingWorker.state === 'redundant')) {
        clearWaitingUi();
      }
      return;
    }

    watchWorker(candidate);
    if (dismissedWorker === candidate) return;

    const isNewCandidate = waitingWorker !== candidate;
    waitingWorker = candidate;
    if (!pendingUserReload) {
      status = 'available';
    }
    notifyState();
    if (isNewCandidate && emitToast) {
      onStatusToast?.('App update ready. Use Reload to Update when ready.', 'info');
    }
  }

  function applyUpdate() {
    if (reloaded || pendingUserReload) {
      return false;
    }
    const targetWaiting = registration?.waiting ?? waitingWorker;
    if (!targetWaiting || targetWaiting.state === 'redundant' || targetWaiting.state === 'activated') {
      clearWaitingUi();
      onStatusToast?.('No pending app update is waiting right now.', 'info');
      return false;
    }

    watchWorker(targetWaiting);
    applyingWorker = targetWaiting;
    pendingUserReload = true;
    pendingWithoutController = !serviceWorker?.controller;
    status = 'applying';
    notifyState();

    try {
      targetWaiting.postMessage({ type: 'SKIP_WAITING' });
      return true;
    } catch {
      resetApplyingState();
      const stillWaiting = registration?.waiting;
      status = stillWaiting && stillWaiting.state !== 'redundant' ? 'available' : 'idle';
      notifyState();
      onStatusToast?.('Unable to signal update to waiting service worker.', 'warning');
      return false;
    }
  }

  function dismiss() {
    dismissedWorker = registration?.waiting ?? waitingWorker;
    if (!pendingUserReload && status !== 'idle') {
      status = 'idle';
      notifyState();
    }
  }

  if (serviceWorker && typeof serviceWorker.register === 'function') {
    if (typeof serviceWorker.addEventListener === 'function') {
      serviceWorker.addEventListener('controllerchange', () => {
        if (pendingUserReload) {
          tryFinalizeApplyingUpdate();
          return;
        }
        if (status !== 'idle') {
          clearWaitingUi();
          onStatusToast?.('App updated in another tab. Refresh when convenient.', 'info');
        }
      });
    }

    Promise.resolve()
      .then(() => serviceWorker.register('./sw.js'))
      .then((reg) => {
        if (!reg) return;
        registration = reg;
        syncWaitingWorker({ emitToast: true });
        if (reg.installing) {
          watchWorker(reg.installing);
        }
        if (typeof reg.addEventListener === 'function') {
          reg.addEventListener('updatefound', () => {
            watchWorker(reg.installing);
          });
        }
      })
      .catch(() => {
        // Service Worker unavailable in current context
      });
  }

  return {
    applyUpdate,
    dismiss,
    getState: getSnapshot,
  };
}

/**
 * Mounts the Budget Manager application onto the DOM.
 * @param {{
 *   store?: ReturnType<typeof createStore>,
 *   serviceWorker?: ServiceWorkerContainer | null,
 *   reloadPage?: () => void
 * }} [options]
 */
export function mountApp({
  store = createStore(),
  serviceWorker = null,
  reloadPage = () => window.location.reload(),
  themeController: providedThemeController = null,
} = {}) {
  store.init();
  store.syncPeriodsToDate();
  const ownsThemeController = !providedThemeController;
  const themeController = providedThemeController ?? createThemeController();

  let activeRoute = 'dashboard';
  let deferredInstallPrompt = null;
  let summaryPeriodKey = null;
  let selectedQuickBucket = null;
  let activeViewCleanup = null;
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
  let swUpdater = null;

  const mainEl = document.getElementById('app-main');
  const topNavEl = document.getElementById('top-nav');
  const bottomNavEl = document.getElementById('bottom-nav');

  function ensureHeaderActionsMount() {
    let mountEl = document.getElementById('theme-toggle-mount');
    if (mountEl) return mountEl;
    const headerInnerEl = topNavEl?.parentElement ?? document.querySelector('.app-header__inner');
    if (!headerInnerEl) return null;
    let actionsEl = document.getElementById('header-actions');
    if (!actionsEl) {
      actionsEl = el('div', { id: 'header-actions', className: 'app-header__actions' });
      headerInnerEl.appendChild(actionsEl);
      if (topNavEl && topNavEl.parentElement === headerInnerEl) {
        actionsEl.appendChild(topNavEl);
      }
    }
    mountEl = el('div', { id: 'theme-toggle-mount' });
    actionsEl.appendChild(mountEl);
    return mountEl;
  }

  function renderThemeToggleButton() {
    const mountEl = ensureHeaderActionsMount();
    if (!mountEl) return;
    const resolved = themeController.getResolvedTheme();
    const isDark = resolved === 'dark';

    let toggleBtn = mountEl.querySelector('#theme-toggle-btn');
    let iconWrap = toggleBtn?.querySelector('.theme-toggle-btn__icon');
    let labelSpan = toggleBtn?.querySelector('.theme-toggle-btn__label');

    if (!toggleBtn || !iconWrap || !labelSpan) {
      mountEl.textContent = '';
      iconWrap = el('span', { className: 'theme-toggle-btn__icon', 'aria-hidden': 'true' });
      labelSpan = el('span', { className: 'theme-toggle-btn__label' }, 'Dark');
      toggleBtn = el(
        'button',
        {
          id: 'theme-toggle-btn',
          type: 'button',
          className: 'theme-toggle-btn',
          'aria-label': 'Dark mode',
          onClick: () => {
            themeController.toggleLightDark();
          },
        },
        iconWrap,
        labelSpan
      );
      mountEl.appendChild(toggleBtn);
    }

    toggleBtn.setAttribute('aria-pressed', String(isDark));
    toggleBtn.classList.toggle('theme-toggle-btn--active', isDark);
    toggleBtn.title = isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode';
    iconWrap.textContent = '';
    iconWrap.appendChild(createIcon('moon', 16));
    labelSpan.textContent = 'Dark';
  }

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

  function renderUpdateBanner() {
    const swState = swUpdater?.getState();
    if (!swState || swState.status === 'idle') return null;
    const isApplying = swState.status === 'applying';
    return el(
      'div',
      { className: 'glass-card notice-banner notice-banner--info sw-update-banner', role: 'status' },
      createIcon('history', 18),
      el(
        'div',
        { className: 'notice-banner__body notice-banner__body--row' },
        el(
          'div',
          {},
          el('strong', {}, 'App update ready'),
          el('p', {}, 'Reload to apply the latest offline version cleanly.')
        ),
        el(
          'div',
          { className: 'button-row' },
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--xs btn--primary',
              disabled: isApplying,
              onClick: () => swUpdater?.applyUpdate(),
            },
            isApplying ? 'Updating…' : 'Reload to Update'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--xs btn--ghost',
              disabled: isApplying,
              onClick: () => swUpdater?.dismiss(),
            },
            'Later'
          )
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

    activeViewCleanup?.();
    activeViewCleanup = null;
    renderNav(state.onboardingCompleted);
    mainEl.textContent = '';

    const updateBanner = renderUpdateBanner();
    if (updateBanner) {
      mainEl.appendChild(updateBanner);
    }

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
          themeController,
          onCleanup: (fn) => {
            activeViewCleanup = fn;
          },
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

  function onBeforeInstallPrompt(event) {
    event.preventDefault();
    deferredInstallPrompt = event;
    render();
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
  }

  const unsubStore = store.subscribe((_nextState, meta) => {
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
  function syncUpdateBannerOnly() {
    if (!mainEl) return;
    const existing = mainEl.querySelector('.sw-update-banner');
    const next = renderUpdateBanner();
    if (!next) {
      existing?.remove();
      return;
    }
    if (existing) {
      existing.replaceWith(next);
    } else {
      mainEl.prepend(next);
    }
  }

  if (serviceWorker) {
    swUpdater = registerServiceWorker({
      serviceWorker,
      reloadPage,
      onUpdateStateChange: () => {
        syncUpdateBannerOnly();
      },
    });
  }

  const unsubTheme = themeController.subscribe(() => {
    renderThemeToggleButton();
  });

  renderThemeToggleButton();
  render();

  function destroy() {
    activeViewCleanup?.();
    activeViewCleanup = null;
    unsubTheme?.();
    unsubStore?.();
    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    }
    if (ownsThemeController) {
      themeController.destroy();
    }
  }

  return { store, navigate, render, swUpdater, themeController, destroy };
}

function bootstrap() {
  const { store } = mountApp({
    serviceWorker: typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? navigator.serviceWorker : null,
  });

  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEYS.PRIMARY) {
      store.reloadFromStorage();
      showToast('Synced changes from another tab.', 'info');
    }
  });

  if (navigator.storage && typeof navigator.storage.persist === 'function') {
    navigator.storage.persist().catch(() => {});
  }
}

if (typeof document !== 'undefined' && !globalThis.__BUDGET_MANAGER_TEST_MODE__) {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap);
  } else {
    bootstrap();
  }
}
