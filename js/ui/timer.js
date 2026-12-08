/**
 * timer.js — Display Timer & Wall-Clock Sync
 * 
 * Manages the elapsed time display and wall-clock anchor.
 * This is pure UI — it has no dependency on the simulation model.
 * The model doesn't track time; the timer provides the "current time"
 * that app.js uses when calling model commands.
 */

import { resolveStartTime } from '../util/clock-time.js';
import { getTimeEntryUnit, setTimeEntryUnit } from './time-picker.js';

const $ = id => document.getElementById(id);

let elapsedMs = 0;
let wallClockStart = null;   // Date when sim "started" (actual or user-adjusted)
let realStartTime = null;    // Date.now() when Start was pressed
let intervalId = null;
let running = false;

let onTick = null; // callback: (elapsedMs) => void, called every 500ms
let onAdjust = null; // callback: () => void, after the popover moves the clock
let sync = null;      // Pump Total adapter (ui/pump-sync.js), or null
let syncHooks = null; // { beforeJump(), afterJump(result) } — app.js side effects

/**
 * Initialize the timer module.
 * @param {Object} opts
 * @param {Function} [opts.onTick] - called every 500ms with elapsed ms
 * @param {Function} [opts.onAdjust] - called after the popover's Apply, Now
 *   or Sync moves the clock (a jump, not the clock running)
 * @param {Object} [opts.sync] - the Pump Total pane (ui/pump-sync.js). The
 *   timer stays free of the model: the pane does the solving, and this module
 *   only moves the clock to where it says. Without it the mode is hidden.
 * @param {Object} [opts.syncHooks] - { beforeJump(), afterJump(result) }, run
 *   around a successful Sync (start the case; note it, forget skipped steps)
 */
export function init(opts = {}) {
  onTick = opts.onTick || null;
  onAdjust = opts.onAdjust || null;
  sync = opts.sync || null;
  syncHooks = opts.syncHooks || null;
  if (sync && sync.bind) sync.bind({ onChange: updatePopoverInfo, onSubmit: applyStartTime });

  // Wire timer click → popover toggle
  const timerEl = $('elapsed-timer');
  if (timerEl) timerEl.addEventListener('click', togglePopover);

  // Wire popover buttons
  const btnApply = $('tp-btn-apply');
  if (btnApply) btnApply.addEventListener('click', applyStartTime);

  const btnNow = $('tp-btn-now');
  if (btnNow) btnNow.addEventListener('click', applyNow);

  const btnCancel = $('tp-btn-cancel');
  if (btnCancel) btnCancel.addEventListener('click', closePopover);

  // Wire time input for live preview
  const inputTime = $('input-start-time');
  if (inputTime) inputTime.addEventListener('input', updatePopoverInfo);

  // Wire mode toggle
  $('tp-mode-start')?.addEventListener('click', () => setPopoverMode('start'));
  $('tp-mode-elapsed')?.addEventListener('click', () => setPopoverMode('elapsed'));
  const syncBtn = $('tp-mode-sync');
  if (syncBtn) {
    syncBtn.style.display = sync ? '' : 'none';
    syncBtn.addEventListener('click', () => setPopoverMode('sync'));
  }

  // Close popover on outside click
  document.addEventListener('click', e => {
    const wrap = $('timer-wrap');
    if (wrap && !wrap.contains(e.target)) closePopover();
  });
}

// ---- Start / Pause / Resume ----

export function start() {
  if (running) return;
  if (!wallClockStart) wallClockStart = new Date();
  realStartTime = Date.now() - elapsedMs;
  running = true;
  intervalId = setInterval(tick, 500);
  updateWallHint();
}

export function pause() {
  if (!running) return;
  elapsedMs = Date.now() - realStartTime;
  running = false;
  if (intervalId) { clearInterval(intervalId); intervalId = null; }
}

export function resume() {
  start(); // same logic — recalculates realStartTime from current elapsedMs
}

export function reset() {
  if (intervalId) { clearInterval(intervalId); intervalId = null; }
  running = false;
  elapsedMs = 0;
  wallClockStart = null;
  realStartTime = null;
  renderDisplay();
  updateWallHint();
  closePopover();
}

/**
 * Set wall clock start externally (for case restore).
 * @param {Date} startDate
 */
export function setWallClockStart(startDate) {
  wallClockStart = startDate;
  elapsedMs = Date.now() - startDate.getTime();
  if (running) realStartTime = Date.now() - elapsedMs;
  renderDisplay();
  updateWallHint();
}

// ---- Queries ----

export function isRunning() { return running; }

/** Get the wall clock start Date, or null if not set. */
export function getWallClockStart() { return wallClockStart; }

/** Get elapsed time in milliseconds. */
export function getElapsedMs() {
  if (running && realStartTime != null) {
    return Date.now() - realStartTime;
  }
  return elapsedMs;
}

/** Get elapsed time in minutes (what the model uses). */
export function getElapsedMinutes() {
  return getElapsedMs() / 60000;
}

/** Get wall-clock Date for current sim time, or null. */
export function getWallClock() {
  if (!wallClockStart) return null;
  return new Date(wallClockStart.getTime() + getElapsedMs());
}

/** Format wall clock as HH:MM. */
export function formatWallClock() {
  const d = getWallClock();
  if (!d) return '--:--';
  return String(d.getHours()).padStart(2, '0') + ':' +
         String(d.getMinutes()).padStart(2, '0');
}

// ---- Internal ----

function tick() {
  if (realStartTime == null) return;
  elapsedMs = Date.now() - realStartTime;
  renderDisplay();
  // Pump Total's "sim now" figure moves with the clock.
  if (_popoverMode === 'sync' && $('timer-popover')?.classList.contains('open')) updatePopoverInfo();
  if (onTick) onTick(elapsedMs);
}

function renderDisplay() {
  const el = $('elapsed-time-val');
  if (!el) return;
  const t = Math.floor(getElapsedMs() / 1000);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  el.textContent = h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}

function updateWallHint() {
  const el = $('case-start-val');
  if (!el) return;
  if (wallClockStart) {
    const h = String(wallClockStart.getHours()).padStart(2, '0');
    const m = String(wallClockStart.getMinutes()).padStart(2, '0');
    el.textContent = h + ':' + m;
  } else {
    el.textContent = '--:--';
  }
}

// ---- Popover ----

function togglePopover() {
  const pop = $('timer-popover');
  if (!pop) return;
  if (pop.classList.contains('open')) { closePopover(); return; }

  // Pre-fill start time
  const input = $('input-start-time');
  if (wallClockStart) {
    input.value = String(wallClockStart.getHours()).padStart(2, '0') + ':' +
                  String(wallClockStart.getMinutes()).padStart(2, '0');
  } else {
    const now = new Date();
    input.value = String(now.getHours()).padStart(2, '0') + ':' +
                  String(now.getMinutes()).padStart(2, '0');
  }

  // Pre-fill elapsed selects
  populateElapsedSelects();

  // Open on the tab last used to set the clock: Elapsed Time is case time,
  // Start Time real time — the same remembered choice as the event editor's
  // and reconcile modal's Case/Real toggle (time-picker.js). Start Time until
  // anything has been used. Pump Total is not a time entry and is never the
  // default.
  setPopoverMode(getTimeEntryUnit() === 'case' ? 'elapsed' : 'start');
  pop.classList.add('open');
}

let _popoverMode = 'start'; // 'start' | 'elapsed' | 'sync'

function setPopoverMode(mode) {
  if (mode === 'sync' && !sync) mode = 'start';
  _popoverMode = mode;
  $('tp-mode-start')?.classList.toggle('active', mode === 'start');
  $('tp-mode-elapsed')?.classList.toggle('active', mode === 'elapsed');
  $('tp-mode-sync')?.classList.toggle('active', mode === 'sync');
  $('input-start-time').parentElement.style.display = mode === 'start' ? '' : 'none';
  $('tp-elapsed-row').style.display = mode === 'elapsed' ? '' : 'none';
  const pane = $('tp-sync-pane');
  if (pane) pane.style.display = mode === 'sync' ? '' : 'none';
  // Sync replaces Apply; Now (restart the clock at 0:00) has no meaning there.
  const apply = $('tp-btn-apply');
  if (apply) apply.textContent = mode === 'sync' ? 'Sync' : 'Apply';
  const now = $('tp-btn-now');
  if (now) now.style.display = mode === 'sync' ? 'none' : '';
  if (mode === 'sync') sync.onShow();
  updatePopoverInfo();
}

function populateElapsedSelects() {
  const elH = $('tp-elapsed-h');
  const elM = $('tp-elapsed-m');
  if (!elH || !elM) return;

  const currentMin = Math.floor(getElapsedMs() / 60000);
  const h = Math.floor(currentMin / 60);
  const m = currentMin % 60;

  // Never fewer hours than the case has run: a restored case past 24 h had no
  // option for its hour, the select fell back to 00, and Apply rewound the
  // clock by a day or more.
  elH.innerHTML = '';
  for (let i = 0; i < Math.max(24, h + 1); i++) {
    const opt = document.createElement('option');
    opt.value = i;
    opt.textContent = String(i).padStart(2, '0');
    if (i === h) opt.selected = true;
    elH.appendChild(opt);
  }

  elM.innerHTML = '';
  for (let i = 0; i < 60; i++) {
    const opt = document.createElement('option');
    opt.value = i;
    opt.textContent = String(i).padStart(2, '0');
    if (i === m) opt.selected = true;
    elM.appendChild(opt);
  }

  elH.onchange = updatePopoverInfo;
  elM.onchange = updatePopoverInfo;
}

function closePopover() {
  const pop = $('timer-popover');
  if (pop) pop.classList.remove('open');
}

function updatePopoverInfo() {
  const info = $('tp-info');
  if (!info) return;

  if (_popoverMode === 'sync') {
    info.textContent = sync ? sync.info() : '';
  } else if (_popoverMode === 'start') {
    const val = $('input-start-time').value;
    if (!val) { info.textContent = ''; return; }
    const [h, m] = val.split(':').map(Number);
    const now = new Date();
    // 23:15 typed at 00:40 is last night, not tonight (see util/clock-time.js).
    const proposed = resolveStartTime(h, m, now);
    if (proposed) {
      const diffSec = Math.floor((now.getTime() - proposed.getTime()) / 1000);
      const eh = Math.floor(diffSec / 3600);
      const em = Math.floor((diffSec % 3600) / 60);
      const es = diffSec % 60;
      const yesterday = proposed.toDateString() !== now.toDateString() ? ' (yesterday)' : '';
      info.textContent = `Elapsed: ${eh}:${String(em).padStart(2, '0')}:${String(es).padStart(2, '0')}${yesterday}`;
    } else {
      info.textContent = 'Start time is in the future';
    }
  } else {
    // Elapsed mode — show what start time would be
    const h = parseInt($('tp-elapsed-h')?.value) || 0;
    const m = parseInt($('tp-elapsed-m')?.value) || 0;
    const elapsedMs = (h * 60 + m) * 60000;
    const startDate = new Date(Date.now() - elapsedMs);
    info.textContent = `Case started at ${String(startDate.getHours()).padStart(2, '0')}:${String(startDate.getMinutes()).padStart(2, '0')}`;
  }
}

/**
 * Move the clock: the one path for Apply, Now and Sync.
 *
 * @param {number} newElapsedMs
 * @param {Object} [o]
 * @param {Date} [o.start] - the start this puts the case at; defaults to
 *   now − newElapsedMs
 * @param {Function} [o.beforeRefresh] - runs after the clock has moved and
 *   before onAdjust's refresh, so the refresh sees what it changed
 */
function _jump(newElapsedMs, { start, beforeRefresh } = {}) {
  wallClockStart = start || new Date(Date.now() - newElapsedMs);
  elapsedMs = newElapsedMs;
  if (realStartTime != null) realStartTime = Date.now() - elapsedMs;

  renderDisplay();
  updateWallHint();
  closePopover();
  if (beforeRefresh) beforeRefresh();
  if (onAdjust) onAdjust();
}

function applyStartTime() {
  if (_popoverMode === 'sync') { applySync(); return; }
  if (_popoverMode === 'start') {
    const val = $('input-start-time').value;
    if (!val) return;
    const [h, m] = val.split(':').map(Number);
    const now = new Date();
    const newStart = resolveStartTime(h, m, now);
    if (!newStart) { closePopover(); return; }
    setTimeEntryUnit('real');
    _jump(now.getTime() - newStart.getTime(), { start: newStart });
  } else {
    // Elapsed mode
    const h = parseInt($('tp-elapsed-h')?.value) || 0;
    const m = parseInt($('tp-elapsed-m')?.value) || 0;
    setTimeEntryUnit('case');
    _jump((h * 60 + m) * 60000);
  }
}

function applyNow() {
  _jump(0, { start: new Date() });
}

/**
 * Pump Total: move the clock to where the sim had delivered the typed total.
 * With no answer the popover stays open, its preview saying why. The case is
 * started first if it hasn't been — the Sync stands in for "press Start, then
 * adjust", so the Case Started note stays at ET 0:00.
 */
function applySync() {
  if (!sync) return;
  const res = sync.resolve(getElapsedMinutes());
  if (!res) { updatePopoverInfo(); return; }
  if (syncHooks && syncHooks.beforeJump) syncHooks.beforeJump();
  const fromMin = getElapsedMinutes();
  const toMin = res.elapsedMs / 60000;
  _jump(res.elapsedMs, {
    beforeRefresh: () => {
      if (syncHooks && syncHooks.afterJump) syncHooks.afterJump({ ...res, fromMin, toMin });
    },
  });
}
