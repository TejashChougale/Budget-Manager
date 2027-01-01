import { mountApp } from '../js/app.js';
import { STORAGE_KEYS } from '../js/domain/constants.js';
import { createMemoryStorage } from '../js/storage/storageAdapter.js';

export function assert(condition, message) {
  if (!condition) throw new Error(message || 'Assertion failed');
}

export function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message || 'assertEqual'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

export function assertThrows(fn, message) {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  if (!threw) throw new Error(message || 'Expected function to throw');
}

export async function assertRejects(asyncFn, message) {
  let rejected = false;
  try {
    await asyncFn();
  } catch {
    rejected = true;
  }
  if (!rejected) throw new Error(message || 'Expected async function to reject');
}

export function createTestSuite(moduleName) {
  const tests = [];

  function test(name, fn) {
    tests.push({ module: moduleName, name, fn });
  }

  function getTests() {
    return tests.map((t) => ({ ...t }));
  }

  async function runTests() {
    const results = [];
    let passed = 0;
    let failed = 0;

    for (const t of tests) {
      try {
        await t.fn();
        passed += 1;
        results.push({ module: moduleName, name: t.name, ok: true, error: null });
      } catch (err) {
        failed += 1;
        results.push({
          module: moduleName,
          name: t.name,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { module: moduleName, passed, failed, total: tests.length, results };
  }

  return { test, getTests, runTests };
}

export function assertValidPdfStructure(pdf) {
  const { pdfAscii, bytes, pageCount, filename } = pdf;
  assert(pdfAscii.startsWith('%PDF-1.4\n'), `PDF must start with %PDF-1.4 header (${filename})`);
  assert(pdfAscii.endsWith('%%EOF\n'), 'PDF must end with %%EOF');
  assert(bytes instanceof Uint8Array && bytes.length > 200, 'PDF bytes must be non-empty Uint8Array');
  assert(pdfAscii.includes('/Type /Catalog'), 'PDF must include /Catalog');
  assert(pdfAscii.includes('/Type /Pages'), 'PDF must include /Pages');
  assert(pdfAscii.includes('/BaseFont /Helvetica'), 'PDF must reference /Helvetica');
  assert(pdfAscii.includes(`Page ${pageCount} of ${pageCount}`), 'PDF must contain final page number footer');

  // Verify xref table offsets match actual object byte positions
  const startxrefMatch = /startxref\n(\d+)\n%%EOF\n$/.exec(pdfAscii);
  assert(Boolean(startxrefMatch), 'PDF must contain valid startxref trailer');
  const xrefOffset = Number(startxrefMatch[1]);
  assertEqual(pdfAscii.slice(xrefOffset, xrefOffset + 4), 'xref', 'startxref offset must point directly to xref');

  const xrefSection = pdfAscii.slice(xrefOffset, pdfAscii.indexOf('trailer'));
  const entryLines = xrefSection.split(/\r?\n/).filter((line) => /^\d{10} \d{5} [nf] $/.test(line));
  assert(entryLines.length >= 5, 'xref must index all indirect objects');
  assert(entryLines[0].endsWith(' 65535 f '), 'xref entry 0 must be free head');
  for (let i = 1; i < entryLines.length; i++) {
    const objOffset = Number(entryLines[i].slice(0, 10));
    const expectedPrefix = `${i} 0 obj\n`;
    assertEqual(
      pdfAscii.slice(objOffset, objOffset + expectedPrefix.length),
      expectedPrefix,
      `xref object ${i} offset ${objOffset} must align with "${expectedPrefix.trim()}"`
    );
  }
}

export function mountUiTestHarness(store) {
  const host = document.createElement('div');
  host.innerHTML = `
    <header class="app-header"><div class="app-header__inner"><nav id="top-nav"></nav></div></header>
    <main id="app-main" class="app-main"></main>
    <nav id="bottom-nav" class="bottom-nav"></nav>
    <div id="modal-root"></div>
    <div id="toast-region" class="toast-region"></div>
  `;
  const savedBody = Array.from(document.body.childNodes);
  const savedTheme = document.documentElement.dataset.theme;
  const savedThemePref = document.documentElement.dataset.themePreference;
  document.body.textContent = '';
  document.body.appendChild(host);
  const app = mountApp({ store });
  return {
    host,
    app,
    cleanup() {
      app.destroy?.();
      if (savedTheme === undefined) {
        delete document.documentElement.dataset.theme;
      } else {
        document.documentElement.dataset.theme = savedTheme;
      }
      if (savedThemePref === undefined) {
        delete document.documentElement.dataset.themePreference;
      } else {
        document.documentElement.dataset.themePreference = savedThemePref;
      }
      document.body.textContent = '';
      for (const node of savedBody) document.body.appendChild(node);
    },
  };
}

export async function flushUiMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

export function createMockSwHarness({ controller = null, waiting = null, installing = null } = {}) {
  function createEventEmitter() {
    const map = new Map();
    return {
      addEventListener(type, fn) {
        if (!map.has(type)) map.set(type, new Set());
        map.get(type).add(fn);
      },
      dispatch(type, event = {}) {
        for (const fn of Array.from(map.get(type) || [])) {
          fn(event);
        }
      },
    };
  }

  function createMockWorker(initialState = 'installing') {
    const emitter = createEventEmitter();
    const postedMessages = [];
    let throwOnPost = false;
    return {
      state: initialState,
      postedMessages,
      setThrowOnPost(flag) { throwOnPost = flag; },
      addEventListener: emitter.addEventListener,
      setState(nextState) {
        this.state = nextState;
        emitter.dispatch('statechange');
      },
      postMessage(msg) {
        if (throwOnPost) throw new Error('Simulated postMessage error');
        postedMessages.push(msg);
      },
    };
  }

  const swEmitter = createEventEmitter();
  const regEmitter = createEventEmitter();
  const registration = {
    waiting,
    installing,
    active: controller,
    addEventListener: regEmitter.addEventListener,
    triggerUpdateFound(nextInstalling) {
      this.installing = nextInstalling;
      regEmitter.dispatch('updatefound');
    },
  };
  const container = {
    controller,
    addEventListener: swEmitter.addEventListener,
    async register() {
      return registration;
    },
    triggerControllerChange(nextController) {
      this.controller = nextController;
      registration.waiting = null;
      registration.active = nextController;
      swEmitter.dispatch('controllerchange');
    },
  };
  return { container, registration, createMockWorker };
}

export function createCompatMockLocks() {
  return {
    async request(name, cb) {
      return await cb({ name, mode: 'exclusive' });
    },
  };
}

export function createCompatStorage(flags = {}) {
  const backing = createMemoryStorage();
  const setItemCalls = [];
  const storage = {
    get length() {
      return backing.length;
    },
    clear() {
      backing.clear();
    },
    key(index) {
      return backing.key(index);
    },
    getItem(key) {
      return backing.getItem(key);
    },
    removeItem(key) {
      backing.removeItem(key);
    },
    setItem(key, value) {
      setItemCalls.push({ key, value });
      if (flags.failBackup && key.startsWith(STORAGE_KEYS.MIGRATION_BACKUP_PREFIX)) {
        throw new DOMException('QuotaExceededError: migration backup failed', 'QuotaExceededError');
      }
      if (flags.failPrimary && key === STORAGE_KEYS.PRIMARY) {
        throw new DOMException('QuotaExceededError: primary state write failed', 'QuotaExceededError');
      }
      if (flags.failQuarantine && key === STORAGE_KEYS.QUARANTINE) {
        throw new DOMException('QuotaExceededError: quarantine write failed', 'QuotaExceededError');
      }
      backing.setItem(key, value);
    },
  };
  return { backing, storage, setItemCalls };
}

export function listStorageKeys(backing, prefix = '') {
  const keys = [];
  for (let i = 0; i < backing.length; i += 1) {
    const k = backing.key(i);
    if (k && k.startsWith(prefix)) keys.push(k);
  }
  return keys;
}
