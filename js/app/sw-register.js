/**
 * sw-register.js — Service worker registration, version polling, status display.
 *
 * Hard rule: nothing that could swap the running app's modules out from
 * under it ever fires while a case is in progress. All three failure
 * modes for that — version polling, SKIP_WAITING posts, and the
 * controllerchange→reload chain — are gated on `isOnSetupScreen()`.
 *
 * If an update is detected (or a previous SKIP_WAITING already activated)
 * while the user is on the sim/analysis screen, we park the new worker
 * in `waiting` (or hold a `pendingReload` flag) and apply it the next
 * time the user returns to the setup screen — driven by the
 * `tcisim:screenchange` event dispatched from `app.js#showScreen`.
 *
 * Status display: writes a status line into #app-status-tag (sits under
 * #app-version-tag in the setup-screen brand panel). Steady states show
 * two timestamps: when we last checked the server for a newer version
 * ("Last update check"), and when the running version was downloaded
 * ("Last version updated"):
 *   • just-updated → "✓ New update installed. Last version updated <ts>."
 *                    (sticky for the whole session — survives
 *                     online/offline transitions)
 *   • online       → "No new version available. Last update check <ts>.
 *                     Last version updated <ts>."
 *   • offline      → "Offline. Last version updated <ts>." (+ last check
 *                    time when we have one)
 * Transient states ("Update available (vX)…", "Updating to latest…",
 * "↻ Update queued · applies at next case start.") wrap around the SW
 * update flow. The install timestamp is persisted in localStorage and
 * re-stamped whenever the stored version no longer matches the running
 * APP_VERSION (which is exactly when an update has just been applied).
 * The last-check timestamp is stamped on every completed version poll.
 */

import { APP_VERSION } from '../util/constants.js';

const POLL_INTERVAL_MS = 60_000;
const VERSION_RE = /VERSION\s*=\s*['"]([^'"]+)['"]/;
const STATUS_EL_ID = 'app-status-tag';
const SS_JUST_UPDATED = 'tcisim:justUpdated';
const LS_INSTALLED_VERSION = 'tcisim:installedVersion';
const LS_INSTALLED_AT = 'tcisim:installedAt';
const LS_LAST_CHECKED_AT = 'tcisim:lastCheckedAt';
const SS_RELOADED_FOR = 'tcisim:reloadedForVersion';

const supportsServiceWorker = 'serviceWorker' in navigator;
// Was this page under a service worker when it loaded? If so, any later change
// of controller is an update, whoever started it. Only a page that loaded with
// no controller sees a first-install claim.
let controlled = supportsServiceWorker && !!navigator.serviceWorker.controller;
const installedAt = stampInstallTimeIfNeeded();
const justUpdated = consumeJustUpdatedFlag();
let lastCheckedAt = readLastCheckedAt();
let updateTriggered = false;
let pendingReload = false;
let reloading = false;
let registration = null;

if (supportsServiceWorker) {
  window.addEventListener('load', () => { init().catch(() => {}); });
} else {
  // No SW support — still surface online/offline + last-update timestamp
  // so the user has the same readout as the SW path. Wait for
  // DOMContentLoaded so the status element exists.
  document.addEventListener('DOMContentLoaded', () => {
    refreshConnectivityStatus();
    window.addEventListener('online', refreshConnectivityStatus);
    window.addEventListener('offline', refreshConnectivityStatus);
  });
}

async function init() {
  refreshConnectivityStatus();
  window.addEventListener('online', refreshConnectivityStatus);
  window.addEventListener('offline', refreshConnectivityStatus);
  attachVersionTagHandler();

  registration = await navigator.serviceWorker.register('sw.js');

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    const wasControlled = controlled;
    controlled = true;
    if (!updateTriggered && !wasControlled) {
      // First-install claim — no reload, just refresh the status (we're now
      // controlled and future loads will be served from cache).
      refreshConnectivityStatus();
      return;
    }
    // An update took over this page. Usually our own SKIP_WAITING did it, but
    // the browser's own update check (on a relaunch, during page load) can get
    // there before the updatefound listener below exists, and sw.js's install
    // calls skipWaiting() itself. Either way the page is running the previous
    // version's modules and must reload. Treating this as a first install kept
    // the old screens up under the new version until another relaunch.
    if (reloading) return;
    if (!isOnSetupScreen()) {
      // Update activated mid-case. Hold the reload until the user returns
      // to setup — handled by the screenchange listener below.
      pendingReload = true;
      setStatus('updated', '↻ Update queued · applies at next case start.');
      return;
    }
    triggerReload();
  });

  registration.addEventListener('updatefound', () => {
    if (registration.installing) watchInstalling(registration.installing);
  });
  // An update the browser had already begun before this ran (its own check
  // on a relaunch) fires no updatefound for us: pick it up as it stands.
  if (registration.installing) {
    watchInstalling(registration.installing);
  } else if (registration.waiting && navigator.serviceWorker.controller) {
    if (isOnSetupScreen()) activateWaitingWorker(registration.waiting);
    else setStatus('updated', '↻ Update queued · applies at next case start.');
  }
  // Or it may have finished already: installed, activated and claimed this
  // page before any listener here existed. The worker serving us is then
  // newer than the modules we are running.
  reloadIfControllerNewer().catch(() => {});

  document.addEventListener('tcisim:screenchange', onScreenChange);

  // Repaint the steady-state status after a poll that didn't find an update,
  // so the freshly stamped "Last update check" time shows without a click.
  const poll = () => checkServerVersion()
    .then((found) => { if (!found) refreshConnectivityStatus(); })
    .catch(() => {});
  poll();
  setInterval(poll, POLL_INTERVAL_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') poll();
  });
}

function watchInstalling(installing) {
  installing.addEventListener('statechange', () => {
    if (installing.state !== 'installed') return;
    if (!navigator.serviceWorker.controller) return;
    if (!isOnSetupScreen()) {
      // New worker is parked in `waiting`. Don't activate during a sim;
      // we'll post SKIP_WAITING the next time the user enters setup.
      setStatus('updated', '↻ Update queued · applies at next case start.');
      return;
    }
    activateWaitingWorker(installing);
  });
}

/**
 * Ask the worker controlling this page which version it serves.
 * @returns {Promise<string|null>} null without a controller or an answer
 */
function askControllerVersion(timeoutMs = 2000) {
  const sw = navigator.serviceWorker;
  const controller = sw.controller;
  if (!controller) return Promise.resolve(null);
  return new Promise((resolve) => {
    const done = (v) => { clearTimeout(timer); sw.removeEventListener('message', onMessage); resolve(v); };
    const onMessage = (e) => { if (e.data && e.data.type === 'VERSION') done(e.data.version || null); };
    const timer = setTimeout(() => done(null), timeoutMs);
    sw.addEventListener('message', onMessage);
    try { sw.startMessages(); } catch (_) {}
    controller.postMessage('GET_VERSION');
  });
}

/**
 * Reload onto the version the controlling worker serves, when it is not the
 * one this page is running. That happens when the browser's own update check
 * (on a relaunch, during page load) installs and activates the new worker
 * before init() has attached any listener: no updatefound, no
 * controllerchange, and update() finds nothing newer, because the newer
 * worker is already active. The page kept the old screens until another
 * relaunch.
 *
 * Mid-case the reload waits for the setup screen, like every update. Once per
 * version per session (SS_RELOADED_FOR), so a worker whose cache somehow
 * disagrees with it can never cause a reload loop.
 *
 * @returns {Promise<boolean>} true when a reload is done or queued
 */
async function reloadIfControllerNewer() {
  const served = await askControllerVersion();
  if (!served || served === APP_VERSION) return false;
  let already = null;
  try { already = sessionStorage.getItem(SS_RELOADED_FOR); } catch (_) {}
  if (already === served) return false;
  try { sessionStorage.setItem(SS_RELOADED_FOR, served); } catch (_) {}
  updateTriggered = true;
  if (!isOnSetupScreen()) {
    pendingReload = true;
    setStatus('updated', '↻ Update queued · applies at next case start.');
    return true;
  }
  triggerReload();
  return true;
}

function onScreenChange(event) {
  const id = event && event.detail && event.detail.id;
  if (id !== 'setup-screen') return;
  if (pendingReload && !reloading) {
    triggerReload();
    return;
  }
  if (registration && registration.waiting) {
    activateWaitingWorker(registration.waiting);
    return;
  }
  checkServerVersion().catch(() => {});
}

function activateWaitingWorker(worker) {
  updateTriggered = true;
  setStatus('updating', 'Updating to latest…');
  worker.postMessage('SKIP_WAITING');
}

function triggerReload() {
  if (reloading) return;
  reloading = true;
  try { sessionStorage.setItem(SS_JUST_UPDATED, '1'); } catch (_) {}
  location.reload();
}

async function checkServerVersion() {
  if (!registration) return false;
  if (!isOnSetupScreen()) return false;

  let res;
  try {
    res = await fetch(`js/version.js?_=${Date.now()}`, { cache: 'no-store' });
  } catch (_) {
    return false;
  }
  if (!res.ok) return false;
  const text = await res.text();
  const match = text.match(VERSION_RE);
  if (!match) return false;
  // A real check completed — record when, regardless of the result.
  stampLastCheckedNow();
  const serverVersion = match[1];
  // APP_VERSION is the version of the files this page is running: sw.js
  // serves js/version.js from the same cache as every other module. (It used
  // to fetch it from the network, which made this comparison always equal
  // after a relaunch, so no update was ever found.)
  if (serverVersion !== APP_VERSION) {
    setStatus('updating', `Update available (v${serverVersion})…`);
    // The update may already be the worker serving this page (see
    // reloadIfControllerNewer); update() would then find nothing to install.
    if (await reloadIfControllerNewer()) return true;
    try { await registration.update(); } catch (_) {}
    return true;
  }
  return false;
}

let manualCheckInFlight = false;

async function manualCheck() {
  if (manualCheckInFlight) return;
  if (!registration || !isOnSetupScreen()) return;
  manualCheckInFlight = true;
  setStatus('updating', 'Checking for updates…');
  try {
    const found = await checkServerVersion();
    // checkServerVersion already paints "Update available (vX)…" when it
    // finds something, and the SW lifecycle takes over from there. For
    // the no-update path, fall back to the steady-state status.
    if (!found) refreshConnectivityStatus();
  } finally {
    manualCheckInFlight = false;
  }
}

function isOnSetupScreen() {
  const el = document.getElementById('setup-screen');
  return !!(el && el.classList.contains('active'));
}

// Stamp the install time the first ever boot, and re-stamp on the boot
// right after an update (when stored version no longer matches APP_VERSION).
function stampInstallTimeIfNeeded() {
  let storedVersion = null;
  let storedAt = null;
  try {
    storedVersion = localStorage.getItem(LS_INSTALLED_VERSION);
    storedAt = localStorage.getItem(LS_INSTALLED_AT);
  } catch (_) { /* private mode etc. */ }

  if (storedVersion !== APP_VERSION || !storedAt) {
    const nowIso = new Date().toISOString();
    try {
      localStorage.setItem(LS_INSTALLED_VERSION, APP_VERSION);
      localStorage.setItem(LS_INSTALLED_AT, nowIso);
    } catch (_) {}
    return new Date(nowIso);
  }
  const parsed = new Date(storedAt);
  return isNaN(parsed.getTime()) ? new Date() : parsed;
}

// Read the persisted last-check timestamp (null if never checked / unreadable).
function readLastCheckedAt() {
  try {
    const stored = localStorage.getItem(LS_LAST_CHECKED_AT);
    if (!stored) return null;
    const parsed = new Date(stored);
    return isNaN(parsed.getTime()) ? null : parsed;
  } catch (_) {
    return null;
  }
}

// Stamp "now" as the last successful version check, in memory + localStorage.
function stampLastCheckedNow() {
  lastCheckedAt = new Date();
  try { localStorage.setItem(LS_LAST_CHECKED_AT, lastCheckedAt.toISOString()); } catch (_) {}
}

function formatTimestamp(date) {
  try {
    return date.toLocaleString(undefined, {
      year: 'numeric', month: 'short', day: 'numeric',
      hour: '2-digit', minute: '2-digit',
    });
  } catch (_) {
    return date.toISOString().replace('T', ' ').slice(0, 16);
  }
}

function refreshConnectivityStatus() {
  const updatedTs = formatTimestamp(installedAt);
  const checkedTs = lastCheckedAt ? formatTimestamp(lastCheckedAt) : null;
  // The just-updated state is sticky for the whole session — once an update
  // has been applied, "✓ New update installed." stays the active message
  // (regardless of connectivity) until the user reloads without an update.
  if (justUpdated) {
    setStatus('updated', `✓ New update installed. Last version updated ${updatedTs}.`);
    return;
  }
  const online = navigator.onLine !== false;
  if (online) {
    const check = checkedTs ? `Last update check ${checkedTs}. ` : '';
    setStatus('online', `No new version available. ${check}Last version updated ${updatedTs}.`);
  } else {
    const check = checkedTs ? `Last update check ${checkedTs}. ` : '';
    setStatus('offline', `Offline. ${check}Last version updated ${updatedTs}.`);
  }
}

// Read and clear the sessionStorage flag set just before the post-update
// reload. Returns true once per just-updated boot; subsequent reads are
// false (sessionStorage entry is removed on first read).
function consumeJustUpdatedFlag() {
  let flag = null;
  try { flag = sessionStorage.getItem(SS_JUST_UPDATED); } catch (_) {}
  if (flag !== '1') return false;
  try { sessionStorage.removeItem(SS_JUST_UPDATED); } catch (_) {}
  return true;
}

function attachVersionTagHandler() {
  const tag = document.getElementById('app-version-tag');
  if (!tag) return;
  tag.addEventListener('click', () => { manualCheck(); });
  tag.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      manualCheck();
    }
  });
}

function setStatus(kind, label) {
  const el = document.getElementById(STATUS_EL_ID);
  if (!el) return;
  el.className = 'status-tag ' + kind;
  el.textContent = '';
  const dot = document.createElement('span');
  dot.className = 'dot';
  const text = document.createElement('span');
  text.className = 'text';
  text.textContent = label;
  el.appendChild(dot);
  el.appendChild(text);
}
