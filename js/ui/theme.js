import { STORAGE_KEYS } from '../domain/constants.js';
import { getSafeLocalStorage } from '../storage/storageAdapter.js';

export const THEME_PREFERENCES = Object.freeze(['light', 'dark', 'system']);

export const THEME_META_COLORS = Object.freeze({
  light: '#f4f6fb',
  dark: '#0b1120',
});

/**
 * Validates and normalizes a raw theme preference string.
 * @param {unknown} value
 * @returns {'light' | 'dark' | 'system'}
 */
export function normalizeThemePreference(value) {
  return value === 'light' || value === 'dark' || value === 'system' ? value : 'system';
}

/**
 * Resolves a stored preference to an effective theme ('light' or 'dark').
 * @param {'light' | 'dark' | 'system'} preference
 * @param {boolean} systemPrefersDark
 * @returns {'light' | 'dark'}
 */
export function resolveEffectiveTheme(preference, systemPrefersDark) {
  const normalized = normalizeThemePreference(preference);
  if (normalized === 'dark') return 'dark';
  if (normalized === 'light') return 'light';
  return systemPrefersDark ? 'dark' : 'light';
}

/**
 * Safely reads the saved theme preference from storage without modifying AppState.
 * @param {Storage | null} storage
 * @returns {'light' | 'dark' | 'system'}
 */
export function readStoredThemePreference(storage = undefined) {
  const resolvedStorage =
    storage === undefined
      ? getSafeLocalStorage(typeof window !== 'undefined' ? window : null)
      : storage;
  if (!resolvedStorage || typeof resolvedStorage.getItem !== 'function') {
    return 'system';
  }
  try {
    return normalizeThemePreference(resolvedStorage.getItem(STORAGE_KEYS.THEME));
  } catch {
    return 'system';
  }
}

/**
 * Creates a standalone theme controller backed by STORAGE_KEYS.THEME in localStorage,
 * decoupled from AppState financial data and backups.
 */
export function createThemeController(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rootElement =
    opts.rootElement !== undefined
      ? opts.rootElement
      : typeof document !== 'undefined'
        ? document.documentElement
        : null;
  const documentObj =
    opts.documentObj !== undefined
      ? opts.documentObj
      : typeof document !== 'undefined'
        ? document
        : null;
  const windowObj =
    opts.windowObj !== undefined
      ? opts.windowObj
      : typeof window !== 'undefined'
        ? window
        : null;
  const storage = Object.prototype.hasOwnProperty.call(opts, 'storage')
    ? opts.storage
    : getSafeLocalStorage(windowObj);
  const matchMedia =
    opts.matchMedia !== undefined
      ? opts.matchMedia
      : typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? (q) => window.matchMedia(q)
        : null;
  let preference = readStoredThemePreference(storage);
  let transitionTimer = null;
  const listeners = new Set();
  const mediaQuery = matchMedia ? matchMedia('(prefers-color-scheme: dark)') : null;

  function prefersReducedMotion() {
    try {
      return Boolean(matchMedia && matchMedia('(prefers-reduced-motion: reduce)')?.matches);
    } catch {
      return false;
    }
  }

  function getResolvedTheme() {
    return resolveEffectiveTheme(preference, Boolean(mediaQuery?.matches));
  }

  function applyThemeToDom({ animate = false } = {}) {
    const resolved = getResolvedTheme();
    if (rootElement) {
      if (animate && !prefersReducedMotion()) {
        rootElement.classList.add('theme-transition');
        if (windowObj && typeof windowObj.clearTimeout === 'function' && transitionTimer !== null) {
          windowObj.clearTimeout(transitionTimer);
        }
        if (windowObj && typeof windowObj.setTimeout === 'function') {
          transitionTimer = windowObj.setTimeout(() => {
            rootElement.classList.remove('theme-transition');
            transitionTimer = null;
          }, 240);
        }
      }
      rootElement.dataset.theme = resolved;
      rootElement.dataset.themePreference = preference;
    }
    if (documentObj) {
      const meta = documentObj.querySelector('meta[name="theme-color"]');
      if (meta) {
        meta.setAttribute('content', THEME_META_COLORS[resolved]);
      }
    }
    return resolved;
  }

  function notifyListeners() {
    const snapshot = {
      preference,
      resolved: getResolvedTheme(),
    };
    for (const fn of listeners) {
      fn(snapshot);
    }
  }

  function setPreference(nextPreference, { persist = true, animate = true } = {}) {
    const normalized = normalizeThemePreference(nextPreference);
    preference = normalized;
    if (persist && storage && typeof storage.setItem === 'function') {
      try {
        storage.setItem(STORAGE_KEYS.THEME, normalized);
      } catch {
        // Ignore storage errors so theme toggling stays responsive
      }
    }
    applyThemeToDom({ animate });
    notifyListeners();
    return { preference, resolved: getResolvedTheme() };
  }

  function toggleLightDark() {
    const currentResolved = getResolvedTheme();
    return setPreference(currentResolved === 'dark' ? 'light' : 'dark');
  }

  function onMediaChange() {
    if (preference === 'system') {
      applyThemeToDom({ animate: true });
      notifyListeners();
    }
  }

  function onStorageEvent(event) {
    if (!event) return;
    if (event.storageArea && (!storage || event.storageArea !== storage)) {
      return;
    }
    if (event.key !== STORAGE_KEYS.THEME && event.key !== null) {
      return;
    }
    const nextPref =
      event.key === null
        ? readStoredThemePreference(storage)
        : normalizeThemePreference(event.newValue);
    if (nextPref !== preference) {
      preference = nextPref;
      applyThemeToDom({ animate: true });
      notifyListeners();
    }
  }

  if (mediaQuery) {
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', onMediaChange);
    } else if (typeof mediaQuery.addListener === 'function') {
      mediaQuery.addListener(onMediaChange);
    }
  }

  if (windowObj && typeof windowObj.addEventListener === 'function') {
    windowObj.addEventListener('storage', onStorageEvent);
  }

  applyThemeToDom({ animate: false });

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function destroy() {
    if (mediaQuery) {
      if (typeof mediaQuery.removeEventListener === 'function') {
        mediaQuery.removeEventListener('change', onMediaChange);
      } else if (typeof mediaQuery.removeListener === 'function') {
        mediaQuery.removeListener(onMediaChange);
      }
    }
    if (windowObj && typeof windowObj.removeEventListener === 'function') {
      windowObj.removeEventListener('storage', onStorageEvent);
    }
    if (transitionTimer !== null && windowObj && typeof windowObj.clearTimeout === 'function') {
      windowObj.clearTimeout(transitionTimer);
      transitionTimer = null;
    }
    rootElement?.classList.remove('theme-transition');
    listeners.clear();
  }

  return {
    getPreference: () => preference,
    getResolvedTheme,
    setPreference,
    toggleLightDark,
    subscribe,
    destroy,
  };
}
