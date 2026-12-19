/**
 * Checks whether the user prefers reduced motion.
 * @returns {boolean}
 */
export function prefersReducedMotion() {
  try {
    return Boolean(
      typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)')?.matches
    );
  } catch {
    return false;
  }
}

/**
 * Applies staggered entrance indices to cards inside a container only on route entry.
 * @param {HTMLElement | null} containerEl
 * @param {{ animateEntrance?: boolean, selector?: string }} [options]
 */
export function applyRouteEntrance(
  containerEl,
  { animateEntrance = false, selector = '.glass-card, .quick-actions, .dashboard-welcome' } = {}
) {
  if (!containerEl || !animateEntrance || prefersReducedMotion()) return;
  containerEl.classList.add('is-route-entering');
  const cards = containerEl.querySelectorAll(selector);
  cards.forEach((card, index) => {
    card.style.setProperty('--stagger-index', String(Math.min(index, 6)));
  });
}

/**
 * Displays an exact financial value immediately (synchronously for screen readers and tests),
 * while subtly easing the displayed value on interactive route entry in live browsers.
 *
 * @param {HTMLElement | null} node
 * @param {number} targetPaise
 * @param {(paise: number) => string} formatter
 * @param {{ shouldAnimate?: boolean, durationMs?: number }} [options]
 */
export function animateCountUpPaise(
  node,
  targetPaise,
  formatter,
  { shouldAnimate = false, durationMs = 380 } = {}
) {
  if (!node) return;
  const finalFormatted = formatter(targetPaise);
  node.textContent = finalFormatted;
  node.setAttribute('aria-label', finalFormatted);

  if (
    !shouldAnimate ||
    targetPaise <= 0 ||
    prefersReducedMotion() ||
    globalThis.__BUDGET_MANAGER_TEST_MODE__ ||
    typeof requestAnimationFrame !== 'function'
  ) {
    return;
  }

  const startVal = Math.round(targetPaise * 0.78);
  if (startVal === targetPaise) return;
  let startTime = null;

  const step = (ts) => {
    if (!node.isConnected) return;
    if (startTime === null) startTime = ts;
    const elapsed = ts - startTime;
    const progress = Math.min(1, elapsed / durationMs);
    const eased = 1 - (1 - progress) ** 3;
    const currentPaise = Math.round(startVal + (targetPaise - startVal) * eased);
    node.textContent = progress >= 1 ? finalFormatted : formatter(currentPaise);
    if (progress < 1) {
      requestAnimationFrame(step);
    }
  };

  requestAnimationFrame(() => {
    if (node.isConnected) {
      requestAnimationFrame(step);
    }
  });
}

/**
 * Plays a non-blocking closing visual fade/scale inside #modal-closing-layer
 * after #modal-root has already been cleared and focus has been restored synchronously.
 * @param {HTMLElement | null} dialogEl
 */
export function playNonBlockingModalExit(dialogEl) {
  if (
    !dialogEl ||
    prefersReducedMotion() ||
    globalThis.__BUDGET_MANAGER_TEST_MODE__ ||
    typeof document === 'undefined'
  ) {
    return;
  }
  const layer = document.getElementById('modal-closing-layer');
  if (!layer) return;

  const ghost = dialogEl.cloneNode(true);
  ghost.querySelectorAll('[id]').forEach((elWithId) => elWithId.removeAttribute('id'));
  ghost.classList.add('modal-backdrop--closing');
  ghost.setAttribute('aria-hidden', 'true');
  const card = ghost.querySelector('.modal-card');
  card?.classList.add('modal-card--closing');

  layer.textContent = '';
  layer.appendChild(ghost);
  window.setTimeout(() => {
    if (ghost.parentNode === layer) {
      ghost.remove();
    }
  }, 180);
}
