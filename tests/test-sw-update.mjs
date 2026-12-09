/**
 * test-sw-update.mjs — an installed app picks up a deploy (v0.6.8.2).
 *
 * The report: "App updated but not showing changes". The setup screen read
 * v0.6.8.1 while the screens were 0.6.7.5's. Two faults, both reproduced in
 * Chromium against a local deploy:
 *
 *  1. sw.js served js/version.js network-first and wrote the server's copy
 *     into the running cache. After a deploy, a relaunch ran the old cache's
 *     modules under the new version number, and the update poller, comparing
 *     the server's version with that same number, found nothing to update.
 *     Now the page's own import comes from the cache like every module, and
 *     only the poller's probe (`?_=`) goes to the network, uncached.
 *
 *  2. sw-register.js missed an update the browser itself installed during
 *     page load (its update check on a relaunch). A controllerchange with no
 *     SKIP_WAITING of ours was taken for a first install, and one that came
 *     before init() was not seen at all, so the old screens stayed until
 *     another relaunch. Now:
 *       - any controller change on a page that loaded controlled reloads it;
 *       - an update already installing when init() runs is watched;
 *       - init() and the poller ask the controlling worker its version, and
 *         reload when it is not the page's (once per version: no loops).
 *     Mid-case, every reload still waits for the setup screen.
 *
 * Part 1 runs sw.js's fetch handler in a vm with stub caches and fetch. Part 2
 * imports sw-register.js afresh per scenario against stub browser globals.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { APP_VERSION } = await import('../js/util/constants.js');

let passed = 0, failed = 0;
function eq(actual, expected, msg) {
  if (actual === expected) { passed++; console.log('  ok   ' + msg); }
  else { failed++; console.log(`  FAIL ${msg}\n         got=${JSON.stringify(actual)}\n        want=${JSON.stringify(expected)}`); }
}
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 5)); };

// ---- Part 1: sw.js fetch handler ----

console.log('\n  sw.js — js/version.js comes from the cache');
{
  const ORIGIN = 'https://app.test';
  const swSrc = readFileSync(join(ROOT, 'sw.js'), 'utf8');
  const SW_VERSION = swSrc.match(/const\s+VERSION\s*=\s*['"]([^'"]+)['"]/)[1];
  const keyOf = r => new URL(typeof r === 'string' ? r : r.url, ORIGIN + '/').href;
  const store = new Map();   // cacheName → Map(url → body)
  const cachesStub = {
    async open(name) {
      if (!store.has(name)) store.set(name, new Map());
      const m = store.get(name);
      return {
        async match(r) { const b = m.get(keyOf(r)); return b == null ? undefined : new Response(b); },
        async put(r, res) { m.set(keyOf(r), await res.clone().text()); },
      };
    },
    async keys() { return [...store.keys()]; },
    async delete(name) { return store.delete(name); },
  };
  const network = [];
  const fetchStub = async (r) => {
    const url = keyOf(r);
    network.push(url);
    return new Response(new URL(url).pathname.endsWith('/js/version.js')
      ? "export const VERSION = '9.9.9';" : '// server copy');
  };
  const handlers = {};
  const self = {
    addEventListener: (t, f) => { handlers[t] = f; },
    skipWaiting() {}, clients: { claim() {} }, location: { origin: ORIGIN },
  };
  vm.runInNewContext(swSrc, { self, caches: cachesStub, fetch: fetchStub, URL, Response, console });

  const cacheName = `tcisim-v${SW_VERSION}`;
  const c = await cachesStub.open(cacheName);
  await c.put('js/version.js', new Response(`export const VERSION = '${SW_VERSION}';`));
  await c.put('js/app.js', new Response('// cached app'));

  async function request(path) {
    let responded = null;
    handlers.fetch({
      request: { method: 'GET', url: ORIGIN + '/' + path, mode: 'cors' },
      respondWith: p => { responded = p; },
    });
    return responded ? (await responded).text() : null;
  }

  network.length = 0;
  const imported = await request('js/version.js');
  eq(imported, `export const VERSION = '${SW_VERSION}';`,
     "the page's import of version.js gets the cached version (was the server's)");
  eq(network.length, 0, '…without going to the network');
  eq(await request('js/app.js'), '// cached app', 'other modules come from the same cache');

  const probe = await request(`js/version.js?_=${Date.now()}`);
  eq(probe, null, "the poller's probe (?_=) is not intercepted: the browser fetches the server");
  eq(store.get(cacheName).get(ORIGIN + '/js/version.js'), `export const VERSION = '${SW_VERSION}';`,
     "the cached version.js is never overwritten with the server's");
  eq([...store.get(cacheName).keys()].some(k => k.includes('?_=')), false, 'no probe response is cached');
  eq(await request('api/sync?code=X'), null, '/api/ is still left to the network');
}

// ---- Part 2: sw-register.js ----

function makeEl() {
  return {
    className: '', textContent: '', children: [],
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); } },
    appendChild(c) { this.children.push(c); return c; },
    addEventListener() {},
  };
}

let run = 0;
/**
 * Boot sw-register.js against stub globals and run its window load handler.
 * @param {Object} o
 * @param {boolean} o.controlled   - page under a SW when it loaded
 * @param {?string} o.served       - version the controlling worker answers
 * @param {string}  o.server       - version the server's version.js declares
 * @param {boolean} o.onSetup      - setup screen active
 * @param {Object}  [o.installing] - a worker already installing at register()
 * @param {Object}  [o.session]    - sessionStorage contents
 */
async function boot(o) {
  const swListeners = {};
  const docListeners = {};
  const winListeners = {};
  const t = { reloads: 0, updates: 0, posted: [] };
  const controller = o.controlled || o.served ? {
    postMessage(msg) {
      t.posted.push(msg);
      if (msg === 'GET_VERSION' && o.served) {
        setTimeout(() => (swListeners.message || []).forEach(f => f({ data: { type: 'VERSION', version: o.served } })), 1);
      }
    },
  } : null;
  const registration = {
    installing: o.installing || null, waiting: null,
    addEventListener(tp, f) { (registration['_' + tp] ||= []).push(f); },
    async update() { t.updates++; },
  };
  const sw = {
    controller: o.controlled ? controller : null,
    async register() { return registration; },
    addEventListener(tp, f) { (swListeners[tp] ||= []).push(f); },
    removeEventListener(tp, f) { swListeners[tp] = (swListeners[tp] || []).filter(g => g !== f); },
    startMessages() {},
  };
  Object.defineProperty(globalThis, 'navigator', { value: { serviceWorker: sw, onLine: true }, configurable: true, writable: true });
  const setup = makeEl();
  if (o.onSetup) setup.classList.add('active');
  const status = makeEl();
  const els = { 'setup-screen': setup, 'app-status-tag': status, 'app-version-tag': makeEl() };
  globalThis.document = {
    getElementById: id => els[id] || null,
    createElement: () => makeEl(),
    addEventListener(tp, f) { (docListeners[tp] ||= []).push(f); },
    visibilityState: 'visible',
  };
  globalThis.window = { addEventListener(tp, f) { (winListeners[tp] ||= []).push(f); } };
  const ls = new Map(), ss = new Map(Object.entries(o.session || {}));
  globalThis.localStorage = { getItem: k => ls.get(k) ?? null, setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k) };
  globalThis.sessionStorage = { getItem: k => ss.get(k) ?? null, setItem: (k, v) => ss.set(k, String(v)), removeItem: k => ss.delete(k) };
  globalThis.location = { reload() { t.reloads++; } };
  globalThis.fetch = async () => new Response(`export const VERSION = '${o.server}';`);
  globalThis.setInterval = () => 0;

  await import(`../js/app/sw-register.js?scenario=${++run}`);
  (winListeners.load || []).forEach(f => f());
  await flush();
  t.status = () => status.children.map(c => c.textContent).join('');
  t.controllerChange = async () => { (swListeners.controllerchange || []).forEach(f => f()); await flush(); };
  t.toSetup = async () => {
    setup.classList.add('active');
    (docListeners['tcisim:screenchange'] || []).forEach(f => f({ detail: { id: 'setup-screen' } }));
    await flush();
  };
  t.sw = sw; t.registration = registration; t.session = ss; t.controller = controller;
  return t;
}

console.log('\n  sw-register.js — steady state');
{
  const t = await boot({ controlled: true, served: APP_VERSION, server: APP_VERSION, onSetup: true });
  eq(t.reloads, 0, 'worker, page and server on one version: no reload');
  eq(t.updates, 0, '…and no update call');
  eq(t.posted.includes('GET_VERSION'), true, 'it asks the controlling worker its version');
}

console.log('\n  sw-register.js — the browser activated an update before init()');
{
  const t = await boot({ controlled: true, served: '9.9.9', server: '9.9.9', onSetup: true });
  eq(t.reloads, 1, 'the worker serves 9.9.9, the page runs the old files: reload once (was: none)');
  eq(t.session.get('tcisim:justUpdated'), '1', '…announced as "New update installed" after the reload');
}
{
  const t = await boot({ controlled: true, served: '9.9.9', server: '9.9.9', onSetup: true,
    session: { 'tcisim:reloadedForVersion': '9.9.9' } });
  eq(t.reloads, 0, 'already reloaded for 9.9.9 this session: no second reload (no loop)');
}
{
  const t = await boot({ controlled: true, served: '9.9.9', server: '9.9.9', onSetup: false });
  eq(t.reloads, 0, 'mid-case: no reload');
  eq(t.status().includes('Update queued'), true, '…the status says the update is queued');
  await t.toSetup();
  eq(t.reloads, 1, '…and it reloads on returning to the setup screen');
}

console.log('\n  sw-register.js — a controller change we did not ask for');
{
  const t = await boot({ controlled: true, served: APP_VERSION, server: APP_VERSION, onSetup: true });
  await t.controllerChange();
  eq(t.reloads, 1, 'a page that loaded controlled reloads on a controller change (was: ignored as a first install)');
}
{
  const t = await boot({ controlled: true, served: APP_VERSION, server: APP_VERSION, onSetup: false });
  await t.controllerChange();
  eq(t.reloads, 0, '…mid-case it waits');
  await t.toSetup();
  eq(t.reloads, 1, '…until the setup screen');
}
{
  const t = await boot({ controlled: false, served: null, server: APP_VERSION, onSetup: true });
  await t.controllerChange();
  eq(t.reloads, 0, 'first install (page loaded with no controller): no reload, as before');
}

console.log('\n  sw-register.js — an update already installing at init()');
{
  const listeners = [];
  const installing = { state: 'installing', posted: [], addEventListener: (tp, f) => listeners.push(f),
    postMessage(m) { this.posted.push(m); } };
  const t = await boot({ controlled: true, served: APP_VERSION, server: APP_VERSION, onSetup: true, installing });
  eq(listeners.length, 1, 'init() watches the worker the browser was already installing');
  installing.state = 'installed';
  listeners.forEach(f => f());
  eq(installing.posted.includes('SKIP_WAITING'), true, '…and activates it once installed, on the setup screen');
  await t.controllerChange();
  eq(t.reloads, 1, '…then reloads onto it');
}

console.log('\n  sw-register.js — the poller');
{
  const t = await boot({ controlled: true, served: APP_VERSION, server: '9.9.9', onSetup: true });
  eq(t.updates, 1, 'server newer than the worker: registration.update() is called');
  eq(t.reloads, 0, '…and nothing reloads until the new worker takes over');
  eq(t.status().includes('Update available (v9.9.9)'), true, '…status: Update available (v9.9.9)');
}

console.log(`\n  ${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
