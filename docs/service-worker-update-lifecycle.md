# Service Worker Update Lifecycle

This document describes how Budget Manager caches its application shell and coordinates user-confirmed Service Worker updates across [sw.js](../sw.js), [js/app.js](../js/app.js), and [tests/domain.test.js](../tests/domain.test.js).

## Design Goals

- Keep offline shell assets versioned without deleting third-party or unrelated browser caches.
- Never force-activate updates on install (`skipWaiting()`) or auto-reload an active tab during background downloads.
- Surface a non-destructive update banner that preserves in-progress form inputs and application state.
- Confirm both activation (`activated`) and expected controller ownership before triggering at most one reload.
- Recover cleanly back to `available` or `idle` if messaging fails or a waiting worker becomes `redundant`.

---

## 1. Versioned Shell Caching & Cache Cleanup ([sw.js](../sw.js))

- **Shell cache key:** `CACHE_NAME = 'budget-manager-shell-v10'`. Bump the suffix whenever any precached asset changes.
- **Precached asset list:** `APP_SHELL_ASSETS` lists 36 relative shell URLs (`./`, `./index.html`, `./manifest.webmanifest`, `./assets/icons/icon.svg`, CSS files in `./css/`, and JS modules under `./js/`). `./sw.js` itself is intentionally omitted so browser update checks always fetch the worker script fresh.
- **Install (`install`):** Opens `CACHE_NAME` and calls `cache.addAll(APP_SHELL_ASSETS)` inside `event.waitUntil(...)`. Does **not** call `self.skipWaiting()` on install, so updates enter `waiting` cleanly when existing clients are open.
- **Activate (`activate`):** Enumerates `caches.keys()` and deletes only keys matching `key.startsWith('budget-manager-shell-') && key !== CACHE_NAME`, leaving unrelated caches untouched, then calls `self.clients.claim()`.
- **Fetch (`fetch`):** Handles only same-origin `GET` requests (`requestUrl.origin === self.location.origin`) using a cache-first lookup (`caches.match(event.request)` falling back to `fetch(event.request)`). Non-`GET` and cross-origin requests fall through untouched.
- **Message (`message`):** Invokes `self.skipWaiting()` only when `event.data?.type === 'SKIP_WAITING'`.

---

## 2. Detecting Waiting Workers ([js/app.js](../js/app.js))

`bootstrap()` passes `navigator.serviceWorker` (when available) to `mountApp()`, which initializes `swUpdater = registerServiceWorker({ serviceWorker, reloadPage, onUpdateStateChange })`. After `serviceWorker.register('./sw.js')` resolves:

1. **Already-waiting worker:** `syncWaitingWorker({ emitToast: true })` inspects `registration.waiting`. If present and not `redundant`, it tracks the worker, sets `waitingWorker`, updates state from `idle` to `available`, notifies listeners, and shows the toast `"App update ready. Use Reload to Update when ready."` (once per newly seen candidate unless previously dismissed via **Later**).
2. **Installing / future updates:** Attaches `watchWorker(reg.installing)` if a worker is already installing, and listens for `updatefound` on `registration` to watch newly discovered `reg.installing` workers.
3. **Worker state transitions (`watchWorker`):** Listeners are deduplicated in a `WeakSet` (`trackedWorkers`). On `statechange`, when `worker.state === 'installed'` and `(serviceWorker?.controller || registration?.waiting === worker)`, `watchWorker()` ensures `waitingWorker` is recorded and invokes `syncWaitingWorker({ emitToast: true })`. On a clean first-ever install (`!serviceWorker?.controller` and `registration?.waiting` not populated), status remains `idle` with no prompt and no automatic reload.

---

## 3. User-Controlled Banner Actions

`mountApp()` exposes two UI actions inside `.sw-update-banner` (rendered by `renderUpdateBanner()`):

- **Non-destructive updates:** `onUpdateStateChange` calls `syncUpdateBannerOnly()`, which prepends, replaces, or removes only `.sw-update-banner` inside `#app-main`. Active views and unsaved form fields are not re-rendered or wiped when an update arrives in the background. `render()` also includes the banner across route navigation.
- **Reload to Update (`applyUpdate()`):** Moves status from `available` to `applying` (changing the button label to `Updating…` and disabling both buttons) and triggers the `SKIP_WAITING` flow.
- **Later (`dismiss()`):** Records `dismissedWorker = registration?.waiting ?? waitingWorker` and resets non-applying state to `idle`, removing the banner without calling `postMessage`. If a *different* newer worker later becomes waiting (`dismissedWorker !== candidate`), the banner reappears.
- **External-tab updates:** If `controllerchange` fires while `pendingUserReload` is `false` and `status !== 'idle'`, `clearWaitingUi()` hides the banner and shows toast `"App updated in another tab. Refresh when convenient."` without auto-reloading the active tab.

---

## 4. `SKIP_WAITING`, Activation, and Controller Checks

```text
User clicks "Reload to Update"
  └─ applyUpdate()
       ├─ verifies registration.waiting ?? waitingWorker is active/waiting (not redundant/activated)
       ├─ sets applyingWorker, pendingUserReload = true,
       │       pendingWithoutController = !serviceWorker?.controller, status = 'applying'
       └─ posts { type: 'SKIP_WAITING' } to waiting worker
             │
             ▼ (sw.js message handler)
       self.skipWaiting()
             │
             ├─ Controlled page: worker activates -> controllerchange fires
             └─ Uncontrolled page: worker activates (controllerchange may or may not fire)
                   │
                   ▼ (both statechange:'activated' and controllerchange call tryFinalizeApplyingUpdate())
       tryFinalizeApplyingUpdate()
         ├─ requires: pendingUserReload && !reloaded && applyingWorker
         ├─ requires: applyingWorker.state === 'activated'
         └─ requires: serviceWorker.controller === applyingWorker
                      OR (pendingWithoutController && currentController === null)
               │
               ▼
         finalizeReload() -> reloaded = true -> resetApplyingState() -> reloadPage()
```

Key guarantees enforced by `tryFinalizeApplyingUpdate()`:

1. **No reload before activation:** Even if `controllerchange` fires while `applyingWorker.state === 'activating'`, `tryFinalizeApplyingUpdate()` returns `false` and waits until `watchWorker()` receives `statechange` with `applyingWorker.state === 'activated'`.
2. **Ignores unrelated controller changes:** If another worker fires `controllerchange` while `applyingWorker` is not `activated`, or while `serviceWorker.controller !== applyingWorker`, reload does **not** occur.
3. **Uncontrolled-page completion:** When the page originally had no controller (`pendingWithoutController === true`), `tryFinalizeApplyingUpdate()` reloads cleanly once `applyingWorker.state === 'activated'` even if no `controllerchange` event fires (with `currentController === null`), or once `applyingWorker` both reaches `activated` and becomes `serviceWorker.controller`.

---

## 5. Duplicate-Reload Protection

- `applyUpdate()` returns `false` immediately if `reloaded || pendingUserReload` is `true`, ignoring repeated programmatic calls while an update is applying.
- `renderUpdateBanner()` disables both **Reload to Update** and **Later** while `status === 'applying'`.
- `finalizeReload()` sets `reloaded = true` as its first action (after guarding `if (reloaded) return;`) before clearing state and calling `reloadPage()`. Subsequent `controllerchange` or `activated` events are no-ops.

---

## 6. Recovery on `redundant` Workers and Messaging Failures

| Failure / Edge Case | Handling in `registerServiceWorker()` | Resulting State & Feedback |
| --- | --- | --- |
| Waiting worker missing, already `redundant`, or `activated` when `applyUpdate()` runs | Calls `clearWaitingUi()` and returns `false` | `status: 'idle'`, toast `"No pending app update is waiting right now."` |
| `targetWaiting.postMessage(...)` throws inside `applyUpdate()` | Resets `pendingUserReload`, `pendingWithoutController`, `applyingWorker`; checks `registration?.waiting` | Keeps `'available'` if non-redundant waiting worker remains (enabling retry), else `'idle'`; toast `"Unable to signal update to waiting service worker."` |
| Tracked worker transitions to `'redundant'` before or after `SKIP_WAITING` | Resets applying flags, clears matching `waitingWorker`, sets `status = 'idle'`, calls `syncWaitingWorker({ emitToast: false })`, prevents future stale reloads | `'idle'` (or `'available'` if another waiting worker exists); if `wasApplying`, toast `"App update could not be applied."` |
| `registration.waiting` disappears while `available` | `syncWaitingWorker()` calls `clearWaitingUi()` | `'idle'`, banner removed |
| Non-applying `waitingWorker` becomes `activated` externally | `watchWorker()` detects `!pendingUserReload && waitingWorker === worker && registration?.waiting !== worker` | Calls `clearWaitingUi()` -> `'idle'` |

---

## 7. Regression Tests ([tests/domain.test.js](../tests/domain.test.js))

All four Service Worker tests run in the headless Edge browser test suite:

1. **`serviceWorker script: v10 install asset caching, selective activate cleanup, offline fetch strategy, and SKIP_WAITING handler`**
   Executes the actual `sw.js` source against an isolated mock `CacheStorage` and `ServiceWorkerGlobalScope` harness to verify `budget-manager-shell-v10` precaching (without self-precaching `./sw.js` or eager `skipWaiting()`), selective cleanup of obsolete `budget-manager-shell-*` caches while preserving unrelated caches, `clients.claim()`, same-origin `GET` cache-first fetches, and `SKIP_WAITING`-only message handling.
2. **`serviceWorker update flow: detects waiting worker, sends SKIP_WAITING only on reload action, waits for controllerchange without reload loops, and handles edge transitions`**
   Uses `createMockSwHarness()` and `mountApp()` to cover controlled pages: immediate detection of pre-existing waiting workers, disabled `Updating…` state preventing duplicate `SKIP_WAITING` messages, single reload after `activated` + `controllerchange`, non-destructive banner insertion preserving active input DOM (`#set-allowance`), `Later` dismissal and newer-worker reappearance, external-tab `controllerchange` non-interruption, `redundant` transitions before/after apply, and `postMessage` errors.
3. **`serviceWorker no-controller edge cases: sends SKIP_WAITING, reloads once only after activation without controllerchange, recovers on redundant or postMessage error`**
   Covers uncontrolled (`controller: null`) flows: clean first-ever install staying `idle` with zero auto-reloads, waiting worker reloading once upon `activated` without a `controllerchange` event, early `controllerchange` waiting for `state === 'activated'`, duplicate-signal idempotency, `redundant` recovery, and `postMessage` failure followed by retry.
4. **`serviceWorker controllerchange guard: waits for applyingWorker activation and ignores unrelated controllerchange events`**
   Verifies that on controlled pages an early `controllerchange` waits until `applyingWorker` reaches `activated`, unrelated `controllerchange` events never reload while the requested worker is unactivated or not the active controller, and on uncontrolled pages an unrelated `controllerchange` does not falsely trigger reload before `redundant` recovery.

> **Testing scope:** These unit/integration tests verify the real `sw.js` script in a mock `CacheStorage`/`ServiceWorkerGlobalScope` harness and verify `registerServiceWorker()`/`mountApp()` against `createMockSwHarness()`. They do not register a live multi-tab browser Service Worker end-to-end against real `navigator.serviceWorker` and `CacheStorage`.
