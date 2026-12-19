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
export function showToast(message, tone = 'info') {
  const region = document.getElementById('toast-region');
  if (!region) return;
  const toast = el('div', { className: `toast toast--${tone}`, role: 'status' }, message);
  region.appendChild(toast);
  window.setTimeout(() => {
    toast.classList.add('toast--leaving');
  }, 3940);
  window.setTimeout(() => toast.remove(), 4200);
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
  a.click();
  URL.revokeObjectURL(url);
}
