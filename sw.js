/**
 * sw.js — TCI Sim service worker.
 *
 * Offline-first: precaches the full app on install (HTML, every JS module
 * under js/ including the vendored Chart.js stack, the manifest, and the
 * Google Fonts CSS). Each version of the app gets its own cache, keyed by
 * the VERSION constant below.
 *
 * Server-version check: VERSION must be kept in lockstep with
 * js/version.js. When the deployed sw.js bytes change, the browser detects
 * an update on the next navigation (or on registration.update() from the
 * client poller in js/app/sw-register.js), installs the new SW, wipes old
 * caches, and the page reloads onto the new version.
 *
 * js/version.js is served from the cache like every other module: the
 * poller can only spot an update if the version the page runs under is the
 * version of its files. Only the poller's own probe goes to the network.
 */

const VERSION = '0.6.8.2';
const CACHE_NAME = `tcisim-v${VERSION}`;

const PRECACHE_URLS = [
  './',
  'index.html',
  'manifest.json',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',

  'js/version.js',
  'js/app.js',
  'js/app/chart-bridge.js',
  'js/app/planning.js',
  'js/app/portrait-layout.js',
  'js/app/session.js',
  'js/app/settings-ui.js',
  'js/app/sw-register.js',
  'js/app/tci-modal.js',

  'js/pk/decay-predictor.js',
  'js/pk/cubic.js',
  'js/pk/eigenvalues.js',
  'js/pk/eleveld.js',
  'js/pk/engine.js',
  'js/pk/fentanyl.js',
  'js/pk/ketamine.js',
  'js/pk/pd.js',
  'js/pk/steady-state-predictor.js',

  'js/sim/case-stats.js',
  'js/sim/dose-sync.js',
  'js/sim/events.js',
  'js/sim/events/actions.js',
  'js/sim/events/delivery.js',
  'js/sim/events/index.js',
  'js/sim/events/list-ops.js',
  'js/sim/events/query.js',
  'js/sim/events/replay.js',
  'js/sim/simtiva-reference.js',
  'js/sim/preview.js',
  'js/sim/redose.js',
  'js/sim/redose-threshold.js',
  'js/sim/simulation.js',
  'js/sim/tci-planner.js',
  'js/sim/tci/cet-conservative.js',
  'js/sim/tci/cet.js',
  'js/sim/tci/emulation.js',
  'js/sim/tci/index.js',
  'js/sim/tci/shared.js',
  'js/sim/tci/stepped.js',
  'js/sim/upcoming.js',

  'js/ui/alert-sound.js',
  'js/ui/case-totals.js',
  'js/ui/chart.js',
  'js/ui/chart/annotations.js',
  'js/ui/chart/gestures.js',
  'js/ui/chart/index.js',
  'js/ui/chart/interpolation.js',
  'js/ui/chart/plugins/crossover-dots.js',
  'js/ui/chart/plugins/cursor-dots.js',
  'js/ui/chart/plugins/event-markers.js',
  'js/ui/chart/plugins/inspect-dots.js',
  'js/ui/chart/plugins/inspect-handle.js',
  'js/ui/chart/plugins/plan-handle.js',
  'js/ui/chart/plugins/readout-panel.js',
  'js/ui/chart/plugins/target-label.js',
  'js/ui/chart/rate-format.js',
  'js/ui/chart/shapes.js',
  'js/ui/chart/state.js',
  'js/ui/chart/time-format.js',
  'js/ui/compartment-viz.js',
  'js/ui/controls.js',
  'js/ui/drug-panel.js',
  'js/ui/drug-panel/approach.js',
  'js/ui/drug-panel/exit-readout.js',
  'js/ui/drug-panel/formatters.js',
  'js/ui/drug-panel/index.js',
  'js/ui/drug-panel/step-bar.js',
  'js/ui/event-editor.js',
  'js/ui/history.js',
  'js/ui/keypad-buffer.js',
  'js/ui/keypad.js',
  'js/ui/mode.js',
  'js/ui/next-up.js',
  'js/ui/patient-modal.js',
  'js/ui/persist.js',
  'js/ui/pump-sync.js',
  'js/ui/reconcile-modal.js',
  'js/ui/settings.js',
  'js/ui/setup.js',
  'js/ui/time-picker.js',
  'js/ui/timer.js',

  'js/sync/cloud-sync.js',
  'js/sync/dose-template.js',
  'js/sync/patient-sync.js',
  'js/sync/prefs-sync.js',

  'js/util/clock-time.js',
  'js/util/color.js',
  'js/util/constants.js',
  'js/util/default-bolus.js',
  'js/util/event-label.js',
  'js/util/math.js',
  'js/util/units.js',

  // The chart stack is vendored, not CDN-loaded, precisely so it lands in the
  // MANDATORY same-origin group below. A missing annotation plugin does not
  // throw: Chart.js renders the curves and silently drops every annotation, so
  // the threshold lines and nomogram bands just vanish with nothing in the
  // console. Under the old tolerant CDN precache that was one flaky jsdelivr
  // fetch away on every version bump, because activate() deletes the previous
  // cache first.
  'js/vendor/chart.umd.min.js',
  'js/vendor/chartjs-plugin-annotation.min.js',
  'js/vendor/hammer.min.js',
  'js/vendor/chartjs-plugin-zoom.min.js',

  'https://fonts.googleapis.com/css2?family=DM+Mono:wght@400;500&family=Outfit:wght@300;400;500;600;700&display=swap',
];

// `url?v=VERSION` (or `&v=`), for the precache fetches.
function versioned(url) {
  return `${url}${url.includes('?') ? '&' : '?'}v=${encodeURIComponent(VERSION)}`;
}

// The VERSION a js/version.js response declares, or null.
async function versionOf(res) {
  if (!res || !res.ok) return null;
  const m = (await res.clone().text()).match(/VERSION\s*=\s*['"]([^'"]+)['"]/);
  return m ? m[1] : null;
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // Same-origin app files are MANDATORY: a partial app cache mixes module
    // versions across deploys (e.g. an old units.js beside a new session.js
    // that imports an export the old file doesn't have), which kills the
    // whole ES-module graph at link time. If any app file fails, abort the
    // install — the previous SW and its complete, version-consistent cache
    // stay active until the next update attempt. This now covers the vendored
    // chart stack too (js/vendor/*), which used to be tolerant CDN URLs; the
    // only remaining tolerant entry is the Google Fonts CSS, where a miss
    // degrades typography rather than breaking rendering.
    //
    // Each same-origin file is fetched as `url?v=VERSION` and stored under its
    // plain URL. The query is a key no cache layer has seen, so a stale copy
    // held anywhere between here and the deployment can't be cached as this
    // version's. A cache that mixed an old model module into a new UI logged
    // every Stop Pump as one more pause (v0.6.6.1).
    const failures = [];
    await Promise.all(PRECACHE_URLS.map(async (url) => {
      const sameOrigin = !/^https?:/i.test(url);
      try {
        const res = await fetch(sameOrigin ? versioned(url) : url, { cache: 'reload' });
        if (res.ok || res.type === 'opaque') {
          await cache.put(url, res);
        } else if (sameOrigin) {
          failures.push(`${url}: HTTP ${res.status}`);
        }
      } catch (err) {
        if (sameOrigin) failures.push(`${url}: ${err.message}`);
      }
    }));
    // One deployment only: the cached version.js must be this sw.js's version,
    // and the server must still be on it once every file is in. A deploy that
    // landed before or during the fetches fails one of the two, and the next
    // update check installs the newer sw.js instead.
    if (failures.length === 0) {
      const cachedVersion = await versionOf(await cache.match('js/version.js'));
      const serverVersion = await versionOf(
        await fetch(`js/version.js?v=${Date.now()}`, { cache: 'no-store' }).catch(() => null));
      if (cachedVersion !== VERSION || serverVersion !== VERSION) {
        failures.push(`version mismatch: sw ${VERSION}, cached ${cachedVersion}, server ${serverVersion}`);
      }
    }
    if (failures.length > 0) {
      await caches.delete(CACHE_NAME);
      throw new Error('[TCI Sim SW] Precache incomplete, aborting install: ' + failures.join('; '));
    }
    self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Never cache or intercept the serverless sync API — always hit the network
  // so the cloud patient pull returns live data (and never serves stale/offline
  // responses). Lets the browser handle it normally.
  if (url.pathname.startsWith('/api/')) return;

  // js/version.js. The page's own import (no query) is an app module like any
  // other, served from this version's cache below, so the APP_VERSION a page
  // runs under is the version of the files it was actually given. The update
  // poller's probe (sw-register.js: `js/version.js?_=<ms>`, cache 'no-store')
  // is left to the network, untouched and never cached, so it always reads
  // the server.
  //
  // This used to be network-first for every version.js request, and it wrote
  // the server's copy into this cache. After a deploy, a relaunch ran the old
  // cache's files under the new version number, and the poller, comparing the
  // server's version against that same number, found nothing to update. Users
  // saw "v0.6.8.1" over the 0.6.7.5 screens (v0.6.8.2).
  if (url.pathname.endsWith('/js/version.js') && url.search) return;

  // Cache-first for everything else. On miss, fetch + opportunistically cache
  // (covers Google Fonts woff2 files pulled in at runtime by the cached CSS).
  // Only this version's cache: caches.match() searches every cache, so while
  // another version's cache exists (a newer one installing beside it), a file
  // missing here would be served from that version, a mixed module graph.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(req);
    if (cached) return cached;
    try {
      // Same-origin misses revalidate with the server ('no-cache') so a stale
      // browser HTTP cache can never inject an old module version into the
      // current versioned cache (the mixed-version poisoning path).
      const sameOrigin = url.origin === self.location.origin;
      const fresh = await fetch(req, sameOrigin ? { cache: 'no-cache' } : undefined);
      if (fresh && (fresh.ok || fresh.type === 'opaque')) {
        cache.put(req, fresh.clone());
      }
      return fresh;
    } catch (err) {
      if (req.mode === 'navigate') {
        const fallback = await cache.match('index.html');
        if (fallback) return fallback;
      }
      throw err;
    }
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (data === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }
  if (data === 'GET_VERSION') {
    if (event.source) event.source.postMessage({ type: 'VERSION', version: VERSION });
  }
});
