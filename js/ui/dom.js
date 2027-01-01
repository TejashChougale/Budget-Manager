/**
 * XSS-safe DOM element builder. Never interpolates raw HTML strings.
 * @param {string} tag
 * @param {Record<string, any>} [attrs]
 * @param {...(Node | string | null | undefined | false)} children
 * @returns {HTMLElement}
 */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);

  if (attrs) {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === 'className') {
        node.className = String(val);
      } else if (key === 'textContent') {
        node.textContent = String(val);
      } else if (key === 'dataset' && typeof val === 'object') {
        for (const [dKey, dVal] of Object.entries(val)) {
          node.dataset[dKey] = String(dVal);
        }
      } else if (key.startsWith('on') && typeof val === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (val === true) {
        node.setAttribute(key, '');
      } else {
        node.setAttribute(key, String(val));
      }
    }
  }

  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }

  return node;
}

/**
 * Displays a non-blocking toast notification inside #toast-region.
 * @param {string} message
 * @param {'info' | 'success' | 'warning' | 'danger'} [tone]
 */
export function showToast(message, tone = 'info', options = {}) {
  const region = document.getElementById('toast-region');
  if (!region) return null;
  const {
    actionLabel = null,
    onAction = null,
    durationMs = 4200,
    toastClass = '',
    pauseOnHoverOrFocus = true,
  } = options || {};

  if (toastClass === 'toast--undo') {
    for (const stale of region.querySelectorAll('.toast--undo')) {
      stale.remove();
    }
  }

  const classes = ['toast', `toast--${tone}`];
  if (toastClass) classes.push(toastClass);

  const toast = el('div', { className: classes.join(' '), role: 'status' });
  toast.appendChild(el('span', { className: 'toast__message' }, message));

  let leaveTimer = null;
  let removeTimer = null;
  let closed = false;

  function clearTimers() {
    if (leaveTimer !== null) {
      window.clearTimeout(leaveTimer);
      leaveTimer = null;
    }
    if (removeTimer !== null) {
      window.clearTimeout(removeTimer);
      removeTimer = null;
    }
  }

  function scheduleDismiss() {
    clearTimers();
    if (closed) return;
    const leaveDelay = Math.max(0, durationMs - 260);
    leaveTimer = window.setTimeout(() => {
      toast.classList.add('toast--leaving');
    }, leaveDelay);
    removeTimer = window.setTimeout(() => {
      closed = true;
      toast.remove();
    }, durationMs);
  }

  if (actionLabel && typeof onAction === 'function') {
    let acted = false;
    const actionBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn--xs toast__action',
        onClick: () => {
          if (acted) return;
          acted = true;
          closed = true;
          clearTimers();
          actionBtn.disabled = true;
          toast.remove();
          onAction();
        },
      },
      actionLabel
    );
    toast.appendChild(actionBtn);

    if (pauseOnHoverOrFocus) {
      toast.addEventListener('mouseenter', clearTimers);
      toast.addEventListener('mouseleave', scheduleDismiss);
      toast.addEventListener('focusin', clearTimers);
      toast.addEventListener('focusout', () => {
        if (!toast.contains(document.activeElement)) {
          scheduleDismiss();
        }
      });
    }
  }

  region.appendChild(toast);
  scheduleDismiss();
  return toast;
}

/**
 * Triggers a browser file download for text, binary buffer, or Blob content.
 * @param {string | Blob | Uint8Array} content
 * @param {string} mimeType
 * @param {string} filename
 */
export function downloadBlob(content, mimeType, filename) {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  try {
    a.click();
  } finally {
    URL.revokeObjectURL(url);
  }
}
