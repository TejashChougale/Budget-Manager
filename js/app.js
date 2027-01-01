import { STORAGE_KEYS } from './domain/constants.js';
import { getActivePeriod } from './domain/periods.js';
import { createDefaultHistoryFilters } from './state/selectors.js';
import { createStore } from './state/store.js';
import { el, showToast } from './ui/dom.js';
import { formatCivilDateHuman } from './ui/formatters.js';
import { createIcon } from './ui/icons.js';
import { openEntryModal } from './ui/modals/entryModal.js';
import { renderAnalyticsView } from './ui/views/analyticsView.js';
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

  const SIDEBAR_COLLAPSED_KEY = 'budget_manager_sidebar_collapsed_v1';
  const ROUTE_TITLES = {
    dashboard: 'Dashboard',
    analytics: 'Analytics & Insights',
    bills: 'Bills & Splits',
    history: 'Transactions',
    settings: 'Settings',
  };

  let activeRoute = 'dashboard';
  let deferredInstallPrompt = null;
  let summaryPeriodKey = null;
  let selectedQuickBucket = null;
  let activeViewCleanup = null;
  let lastRenderedToday = store.getToday();
  let shouldAnimateRoute = true;
  let newlyAddedEntryId = null;
  let isDrawerOpen = false;
  let isSidebarCollapsed = false;
  try {
    isSidebarCollapsed = window.localStorage?.getItem(SIDEBAR_COLLAPSED_KEY) === '1';
  } catch {
    isSidebarCollapsed = false;
  }
  const initialState = store.getState();
  let prevLedgerIds = new Set((initialState.ledger ?? []).map((e) => e.id));
  let prevDefaultSpendBucket = initialState.settings.defaultSpendBucket;
  let prevOnboardingCompleted = initialState.onboardingCompleted;
  const historyFilters = createDefaultHistoryFilters();
  const recurringUiState = {
    busyKeys: new Map(),
    errorMessage: null,
  };
  const settingsUiState = {
    restoreError: null,
    resetError: null,
    exportWarning: null,
    exportError: null,
    csvError: null,
  };
  let swUpdater = null;

  const appShellEl = document.getElementById('app');
  const mainEl = document.getElementById('app-main');
  const topNavEl = document.getElementById('top-nav');
  const sideNavEl = document.getElementById('side-nav');
  const bottomNavEl = document.getElementById('bottom-nav');
  const sidebarToggleBtn = document.getElementById('sidebar-toggle-btn');
  const sidebarNewTxBtn = document.getElementById('sidebar-new-tx-btn');
  const sidebarFooterEl = document.getElementById('sidebar-footer');
  const sidebarBackdropEl = document.getElementById('sidebar-backdrop');
  const headerTitleEl = document.getElementById('header-page-title');
  const headerPeriodEl = document.getElementById('header-period-chip');
  const headerQuickAddBtn = document.getElementById('header-quick-add-btn');

  function isTabletViewport() {
    return (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(min-width: 768px) and (max-width: 1023px)').matches
    );
  }

  function syncSidebarState() {
    if (appShellEl) {
      appShellEl.classList.toggle('app-shell--sidebar-collapsed', isSidebarCollapsed);
      appShellEl.classList.toggle('app-shell--drawer-open', isDrawerOpen);
    }
    if (sidebarBackdropEl) {
      sidebarBackdropEl.setAttribute('aria-hidden', isDrawerOpen ? 'false' : 'true');
    }
    if (sidebarToggleBtn) {
      const expanded = isTabletViewport() ? isDrawerOpen : !isSidebarCollapsed;
      sidebarToggleBtn.setAttribute('aria-expanded', String(expanded));
      sidebarToggleBtn.setAttribute(
        'aria-label',
        expanded ? 'Collapse navigation sidebar' : 'Expand navigation sidebar'
      );
      sidebarToggleBtn.title = expanded ? 'Collapse navigation' : 'Expand navigation';
      sidebarToggleBtn.textContent = '';
      sidebarToggleBtn.appendChild(createIcon(expanded ? 'chevronLeft' : 'chevronRight', 16));
    }
  }

  function onSidebarToggleClick() {
    if (isTabletViewport()) {
      isDrawerOpen = !isDrawerOpen;
    } else {
      isSidebarCollapsed = !isSidebarCollapsed;
      try {
        window.localStorage?.setItem(SIDEBAR_COLLAPSED_KEY, isSidebarCollapsed ? '1' : '0');
      } catch {
        // Ignore storage write restriction for layout preference
      }
    }
    syncSidebarState();
  }

  function onSidebarBackdropClick() {
    if (!isDrawerOpen) return;
    isDrawerOpen = false;
    syncSidebarState();
  }

  function onSidebarNewTxClick() {
    isDrawerOpen = false;
    syncSidebarState();
    handleOpenEntryModal({ mode: 'expense', sourceButton: sidebarNewTxBtn });
  }

  function onHeaderQuickAddClick() {
    handleOpenEntryModal({ mode: 'expense', sourceButton: headerQuickAddBtn });
  }

  function onShellKeyDown(event) {
    if (event.key === 'Escape' && isDrawerOpen) {
      isDrawerOpen = false;
      syncSidebarState();
      sidebarToggleBtn?.focus();
    }
  }

  function onShellResize() {
    if (!isTabletViewport() && isDrawerOpen) {
      isDrawerOpen = false;
    }
    syncSidebarState();
  }

  if (sidebarNewTxBtn) {
    sidebarNewTxBtn.textContent = '';
    sidebarNewTxBtn.append(
      createIcon('plus', 16),
      el('span', { className: 'sidebar-cta__label' }, 'New Entry')
    );
    sidebarNewTxBtn.addEventListener('click', onSidebarNewTxClick);
  }
  if (headerQuickAddBtn) {
    headerQuickAddBtn.textContent = '';
    headerQuickAddBtn.append(createIcon('plus', 15), el('span', {}, 'New Entry'));
    headerQuickAddBtn.addEventListener('click', onHeaderQuickAddClick);
  }
  sidebarToggleBtn?.addEventListener('click', onSidebarToggleClick);
  sidebarBackdropEl?.addEventListener('click', onSidebarBackdropClick);
  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', onShellKeyDown);
    window.addEventListener('resize', onShellResize);
  }
  syncSidebarState();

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

  function applyDashboardIntent(intent) {
    if (!intent || !mainEl || activeRoute !== 'dashboard') return false;
    if (intent === 'transfer') {
      const transferBtn = mainEl.querySelector('.quick-action[data-quick-action="transfer"]');
      handleOpenEntryModal({ mode: 'transfer', sourceButton: transferBtn || null });
      return true;
    }
    if (intent === 'allocate_goal') {
      const goalTarget =
        mainEl.querySelector('button[data-goal-action="add"][data-goal-incomplete="true"]') ||
        mainEl.querySelector('button[data-goal-action="add"]') ||
        mainEl.querySelector('button[data-goal-action="create"]');
      if (goalTarget) {
        const goalCard = goalTarget.closest('.summary-card');
        if (typeof goalCard?.scrollIntoView === 'function') {
          try {
            goalCard.scrollIntoView({ block: 'nearest', behavior: 'auto' });
          } catch {
            goalCard.scrollIntoView();
          }
        }
        if (typeof goalTarget.focus === 'function') {
          try {
            goalTarget.focus({ preventScroll: true });
          } catch {
            goalTarget.focus();
          }
        }
        return true;
      }
    }
    return false;
  }

  function focusDestinationHeading() {
    if (!mainEl) return;
    const focusTarget =
      mainEl.querySelector('h1') ||
      mainEl.querySelector('.page-title, .card-title') ||
      mainEl;
    if (focusTarget && typeof focusTarget.focus === 'function') {
      if (!focusTarget.hasAttribute('tabindex')) {
        focusTarget.setAttribute('tabindex', '-1');
      }
      try {
        focusTarget.focus({ preventScroll: true });
      } catch {
        focusTarget.focus();
      }
    }
  }

  function navigate(route, options = null) {
    const routeChanged = activeRoute !== route;
    const prevFocused =
      typeof document !== 'undefined' ? document.activeElement : null;
    const shouldMoveFocus = Boolean(
      routeChanged && prevFocused && mainEl && mainEl.contains(prevFocused)
    );
    const dashboardIntent =
      route === 'dashboard' &&
      options &&
      typeof options === 'object' &&
      typeof options.dashboardIntent === 'string'
        ? options.dashboardIntent
        : null;

    if (routeChanged) {
      shouldAnimateRoute = true;
    }
    activeRoute = route;
    isDrawerOpen = false;
    settingsUiState.restoreError = null;
    settingsUiState.resetError = null;
    settingsUiState.exportWarning = null;
    settingsUiState.exportError = null;
    if (route === 'history' && options && typeof options === 'object' && options.historyPreset) {
      const preset = options.historyPreset;
      const hasAdvancedPreset = Boolean(
        (preset.bucketFilter && preset.bucketFilter !== 'all') ||
          (preset.categoryFilter && preset.categoryFilter !== 'all') ||
          preset.fromDate ||
          preset.toDate ||
          preset.minAmountText ||
          preset.maxAmountText
      );
      Object.assign(historyFilters, createDefaultHistoryFilters(), preset, {
        advancedOpen: Boolean(preset.advancedOpen ?? hasAdvancedPreset),
      });
    }
    syncSidebarState();
    render();
    if (routeChanged && typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      try {
        window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
      } catch {
        window.scrollTo(0, 0);
      }
    }
    const handledIntent = applyDashboardIntent(dashboardIntent);
    if (shouldMoveFocus && !handledIntent) {
      focusDestinationHeading();
    }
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

  function syncNavContainer(containerEl, items, baseClass, activeClass, createBtn) {
    if (!containerEl) return;
    const existing = Array.from(containerEl.children);
    const canReuse =
      existing.length === items.length &&
      existing.every((btn, idx) => btn.dataset?.navRoute === items[idx][0]);
    if (canReuse) {
      items.forEach(([route], idx) => {
        const active = activeRoute === route;
        const btn = existing[idx];
        btn.classList.toggle(activeClass, active);
        if (active) btn.setAttribute('aria-current', 'page');
        else btn.removeAttribute('aria-current');
      });
      return;
    }
    containerEl.textContent = '';
    for (const item of items) {
      const [route] = item;
      const active = activeRoute === route;
      containerEl.appendChild(
        createBtn(item, active, active ? `${baseClass} ${activeClass}` : baseClass)
      );
    }
  }

  function renderNav(state) {
    const isOnboarded = Boolean(state.onboardingCompleted);
    if (sidebarFooterEl) sidebarFooterEl.textContent = '';

    if (appShellEl) {
      appShellEl.classList.toggle('app-shell--no-onboarding', !isOnboarded);
      if (!isOnboarded) {
        isDrawerOpen = false;
        appShellEl.classList.remove('app-shell--drawer-open');
      }
    }

    if (!isOnboarded) {
      if (topNavEl) topNavEl.textContent = '';
      if (sideNavEl) sideNavEl.textContent = '';
      if (bottomNavEl) {
        bottomNavEl.textContent = '';
        bottomNavEl.hidden = true;
      }
      if (sidebarNewTxBtn) sidebarNewTxBtn.hidden = true;
      if (headerQuickAddBtn) headerQuickAddBtn.hidden = true;
      if (headerPeriodEl) headerPeriodEl.hidden = true;
      if (headerTitleEl) headerTitleEl.textContent = 'Welcome Setup';
      return;
    }

    if (bottomNavEl) bottomNavEl.hidden = false;
    if (sidebarNewTxBtn) sidebarNewTxBtn.hidden = false;
    if (headerQuickAddBtn) headerQuickAddBtn.hidden = false;

    if (headerTitleEl) {
      headerTitleEl.textContent = ROUTE_TITLES[activeRoute] ?? 'Dashboard';
    }

    const activePeriod = getActivePeriod(state);
    if (activePeriod) {
      const periodText = `${formatCivilDateHuman(activePeriod.startDate)} – ${formatCivilDateHuman(activePeriod.endDate)}`;
      if (headerPeriodEl) {
        headerPeriodEl.hidden = false;
        headerPeriodEl.textContent = periodText;
      }
      if (sidebarFooterEl) {
        sidebarFooterEl.append(
          el('span', { className: 'sidebar-footer__label' }, 'Active Cycle'),
          el('span', { className: 'sidebar-footer__period' }, periodText)
        );
      }
    } else if (headerPeriodEl) {
      headerPeriodEl.hidden = true;
    }

    const items = [
      ['dashboard', 'Dashboard', 'dashboard', 'Home'],
      ['analytics', 'Analytics', 'analytics', 'Analytics'],
      ['bills', 'Bills & Splits', 'bills', 'Bills'],
      ['history', 'History', 'history', 'History'],
      ['settings', 'Settings', 'settings', 'Settings'],
    ];

    syncNavContainer(topNavEl, items, 'nav-pill', 'nav-pill--active', ([route, label, icon], active, className) =>
      el(
        'button',
        {
          type: 'button',
          className,
          dataset: { navRoute: route },
          'aria-current': active ? 'page' : undefined,
          onClick: () => navigate(route),
        },
        createIcon(icon, 16),
        label
      )
    );

    syncNavContainer(sideNavEl, items, 'side-nav__item', 'side-nav__item--active', ([route, label, icon], active, className) =>
      el(
        'button',
        {
          type: 'button',
          className,
          dataset: { navRoute: route },
          'aria-current': active ? 'page' : undefined,
          title: label,
          onClick: () => navigate(route),
        },
        createIcon(icon, 18),
        el('span', { className: 'side-nav__label' }, label)
      )
    );

    syncNavContainer(bottomNavEl, items, 'bottom-nav__item', 'bottom-nav__item--active', ([route, label, icon, mobileLabel], active, className) =>
      el(
        'button',
        {
          type: 'button',
          className,
          dataset: { navRoute: route },
          'aria-current': active ? 'page' : undefined,
          'aria-label': label,
          onClick: () => navigate(route),
        },
        createIcon(icon, 20),
        el('span', {}, mobileLabel)
      )
    );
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
                    let url = null;
                    try {
                      const blob = new Blob([quarantined.rawPayload], { type: 'application/json' });
                      url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = `budget-manager-corrupt-${store.getToday()}.json`;
                      a.click();
                      showToast('Quarantined data downloaded.', 'success');
                    } catch (err) {
                      showToast(
                        `Unable to download quarantined data: ${err?.message || 'download failed.'}`,
                        'danger'
                      );
                    } finally {
                      if (url) {
                        try {
                          URL.revokeObjectURL(url);
                        } catch {
                          // Best-effort URL cleanup.
                        }
                      }
                    }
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
    lastRenderedToday = store.getToday();
    const state = store.getState();
    const notice = store.getStartupNotice();

    if (!state.onboardingCompleted && prevOnboardingCompleted) {
      selectedQuickBucket = null;
      summaryPeriodKey = null;
      recurringUiState.busyKeys.clear();
      recurringUiState.errorMessage = null;
      settingsUiState.restoreError = null;
      settingsUiState.resetError = null;
      settingsUiState.exportWarning = null;
      settingsUiState.exportError = null;
      settingsUiState.csvError = null;
      Object.assign(historyFilters, createDefaultHistoryFilters());
    } else if (state.settings.defaultSpendBucket !== prevDefaultSpendBucket) {
      selectedQuickBucket = null;
    }
    prevOnboardingCompleted = state.onboardingCompleted;
    prevDefaultSpendBucket = state.settings.defaultSpendBucket;

    const animateEntrance = shouldAnimateRoute;
    const highlightEntryId = newlyAddedEntryId;
    shouldAnimateRoute = false;
    newlyAddedEntryId = null;

    activeViewCleanup?.();
    activeViewCleanup = null;
    renderNav(state);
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

    if (activeRoute === 'analytics') {
      mainEl.appendChild(
        renderAnalyticsView(store, {
          initialState: state,
          summaryPeriodKey,
          onSelectSummaryPeriod: (key) => {
            summaryPeriodKey = key || null;
            render();
          },
          onNavigate: navigate,
          animateEntrance,
        })
      );
      return;
    }

    if (activeRoute === 'bills') {
      mainEl.appendChild(renderBillsView(store, { initialState: state, onNavigate: navigate, animateEntrance }));
      return;
    }

    if (activeRoute === 'history') {
      mainEl.appendChild(
        renderHistoryView(store, {
          initialState: state,
          onOpenEntryModal: handleOpenEntryModal,
          filterState: historyFilters,
          animateEntrance,
          newlyAddedEntryId: highlightEntryId,
        })
      );
      return;
    }

    if (activeRoute === 'settings') {
      mainEl.appendChild(
        renderSettingsView(store, {
          initialState: state,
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
          animateEntrance,
        })
      );
      return;
    }

    mainEl.appendChild(
      renderDashboardView(store, {
        initialState: state,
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
        animateEntrance,
        newlyAddedEntryId: highlightEntryId,
      })
    );
  }

  function onBeforeInstallPrompt(event) {
    event.preventDefault();
    deferredInstallPrompt = event;
    render();
  }

  function syncForNewDayIfNeeded() {
    if (typeof document !== 'undefined' && document.querySelector('#modal-root .modal-card')) return;
    const onboarded =
      typeof store.isOnboardingCompleted === 'function'
        ? store.isOnboardingCompleted()
        : store.getState().onboardingCompleted;
    if (!onboarded) return;
    const currentToday = store.getToday();
    if (currentToday === lastRenderedToday) return;

    try {
      const syncRes = store.syncPeriodsToDate(currentToday);
      if (syncRes?.changed && lastRenderedToday === currentToday) {
        return;
      }
    } catch {
      return;
    }

    if (lastRenderedToday !== currentToday) {
      render();
    }
  }

  function onVisibilityChange() {
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') return;
    syncForNewDayIfNeeded();
  }

  function onWindowFocus() {
    syncForNewDayIfNeeded();
  }

  function onStorageSync(event) {
    if (!event) return;
    const storeBackend = typeof store.getStorageBackend === 'function' ? store.getStorageBackend() : null;
    if (!storeBackend || event.storageArea !== storeBackend) return;
    if (event.key !== STORAGE_KEYS.PRIMARY && event.key !== null) return;

    const result = store.reloadFromStorage();
    if (!result || !result.status) return;
    if (result.status === 'loaded') {
      showToast('Synced changes from another tab.', 'info');
    } else if (result.status === 'fresh') {
      showToast('Storage was cleared or reset in another tab.', 'warning');
    } else if (result.status === 'loaded_persistence_warning') {
      showToast(
        result.notice?.message || 'Synced changes from another tab, but saving updates failed.',
        'warning'
      );
    } else if (result.status === 'quarantined') {
      showToast(
        result.notice?.message || 'Data from another tab was corrupted and quarantined.',
        'danger'
      );
    } else if (result.status === 'storage_unavailable') {
      showToast(
        result.notice?.message || 'Browser storage is unavailable.',
        'danger'
      );
    }
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    window.addEventListener('storage', onStorageSync);
    window.addEventListener('focus', onWindowFocus);
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  const unsubStore = store.subscribe((nextState, meta) => {
    const nextLedgerIds = new Set((nextState.ledger ?? []).map((e) => e.id));
    if (meta?.reason === 'backup_restore' || meta?.reason === 'reset' || meta?.reason === 'reload') {
      Object.assign(historyFilters, createDefaultHistoryFilters());
      selectedQuickBucket = null;
      summaryPeriodKey = null;
      newlyAddedEntryId = null;
      shouldAnimateRoute = true;
      recurringUiState.errorMessage = null;
      settingsUiState.restoreError = null;
      settingsUiState.resetError = null;
      settingsUiState.exportWarning = null;
      settingsUiState.exportError = null;
      settingsUiState.csvError = null;
    } else {
      if (!prevOnboardingCompleted && nextState.onboardingCompleted) {
        shouldAnimateRoute = true;
        newlyAddedEntryId = null;
      } else {
        const added = (nextState.ledger ?? []).filter((e) => !prevLedgerIds.has(e.id));
        newlyAddedEntryId = added.length === 1 || added.length === 2 ? added[added.length - 1].id : null;
      }
      recurringUiState.errorMessage = null;
      settingsUiState.restoreError = null;
      settingsUiState.resetError = null;
      settingsUiState.exportWarning = null;
      settingsUiState.exportError = null;
      settingsUiState.csvError = null;
    }
    prevLedgerIds = nextLedgerIds;
    if (
      meta?.reason === 'backup_restore' ||
      meta?.reason === 'reset' ||
      meta?.reason === 'reload' ||
      store.getPendingUndoMeta?.() === null
    ) {
      for (const stale of document.querySelectorAll('#toast-region .toast--undo')) {
        stale.remove();
      }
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
    sidebarToggleBtn?.removeEventListener('click', onSidebarToggleClick);
    sidebarBackdropEl?.removeEventListener('click', onSidebarBackdropClick);
    sidebarNewTxBtn?.removeEventListener('click', onSidebarNewTxClick);
    headerQuickAddBtn?.removeEventListener('click', onHeaderQuickAddClick);
    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
      window.removeEventListener('storage', onStorageSync);
      window.removeEventListener('focus', onWindowFocus);
      window.removeEventListener('keydown', onShellKeyDown);
      window.removeEventListener('resize', onShellResize);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (ownsThemeController) {
      themeController.destroy();
    }
  }

  return { store, navigate, render, swUpdater, themeController, destroy };
}

function bootstrap() {
  mountApp({
    serviceWorker: typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? navigator.serviceWorker : null,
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
