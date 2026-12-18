/**
 * test-time-axis-entry.mjs — case time is read and entered in the chart's
 * time-axis units.
 *
 * The user's request: the chart's inspect readout ("t = 84.2 min") mirrors the
 * current time axis (min, h:m or rt), and case-time entry mirrors it too: with
 * the axis in minutes, the entry is a single minutes picker.
 *
 * Pinned here:
 *   - fmtInspectTime: `t = 84.2 min`, `t = 1:24`, `RT 12:30`;
 *   - the shared picker (Add/Edit Event, Dose Reconciliation) in 'min' shows
 *     minutes only (hours select and ':' hidden), reads the total back, and
 *     round-trips through Real and back without moving the time;
 *   - h:min keeps both selects;
 *   - the clock popover's Elapsed Time follows the same rule;
 *   - every entry dialog is wired to the setting, and the readout uses it.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

process.env.TZ = 'America/New_York';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = p => readFileSync(join(ROOT, p), 'utf8');

let passed = 0, failed = 0;
function eq(actual, expected, msg) {
  if (actual === expected) { passed++; console.log('  ok   ' + msg); }
  else { failed++; console.log(`  FAIL ${msg}\n         got=${actual}\n        want=${expected}`); }
}

const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: k => { store.delete(k); },
  clear: () => store.clear(),
};

function makeEl() {
  const listeners = {};
  const cls = new Set();
  return {
    textContent: '', value: '', disabled: false, dataset: {}, style: {},
    parentElement: { style: {} },
    classList: {
      add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c),
      toggle: (c, on) => { if (on === undefined) on = !cls.has(c); on ? cls.add(c) : cls.delete(c); },
    },
    addEventListener(t, f) { (listeners[t] ||= []).push(f); },
    fire(t) { for (const f of listeners[t] || []) f({ target: this }); },
    contains: () => true,
  };
}
function makeSep() { const e = makeEl(); e.classList.add('ee-time-sep'); return e; }
function makeSelect(sep) {
  return {
    options: [], _value: null, onchange: null, style: {}, nextElementSibling: sep,
    set innerHTML(_) { this.options = []; this._value = null; },
    get innerHTML() { return ''; },
    appendChild(o) { this.options.push(o); if (o.selected) this._value = String(o.value); },
    get value() { return this._value ?? (this.options.length ? String(this.options[0].value) : ''); },
    set value(v) {
      const s = String(v);
      this._value = this.options.some(o => String(o.value) === s) ? s : '';
    },
  };
}

const els = new Map();
const seps = {};
for (const p of ['ee', 'tp-elapsed']) {
  seps[p] = makeSep();
  els.set(p === 'ee' ? 'ee-hours' : 'tp-elapsed-h', makeSelect(seps[p]));
  els.set(p === 'ee' ? 'ee-minutes' : 'tp-elapsed-m', makeSelect(null));
}
for (const id of ['ee-conv', 'elapsed-timer', 'tp-btn-apply', 'tp-btn-now', 'tp-btn-cancel',
                  'input-start-time', 'tp-mode-start', 'tp-mode-elapsed', 'timer-wrap',
                  'timer-popover', 'tp-elapsed-row', 'tp-info', 'elapsed-time-val',
                  'case-start-val']) els.set(id, makeEl());
const btns = ['case', 'real'].map(u => { const b = makeEl(); b.dataset.unit = u; return b; });
globalThis.document = {
  getElementById: id => els.get(id) || null,
  createElement: () => ({}),
  querySelectorAll: sel => (sel === '#ee-unit .tp-unit' ? btns : []),
  addEventListener() {},
};

const { makeTimePicker, caseTimeFormatFor } = await import('../js/ui/time-picker.js');
const { fmtInspectTime } = await import('../js/ui/chart/time-format.js');
const timer = await import('../js/ui/timer.js');

// ---- 1. The inspect readout ----
console.log('\n  fmtInspectTime — the readout mirrors the axis');
const ws = new Date(2026, 11, 18, 11, 6, 0);
eq(fmtInspectTime(84.2, 'min', ws.getTime()), 't = 84.2 min', 'min: minutes to a tenth');
eq(fmtInspectTime(84, 'min', null), 't = 84.0 min', 'min: whole minutes keep the decimal');
eq(fmtInspectTime(84.2, 'hmin', ws.getTime()), 't = 1:24', 'h:min: as the ticks read');
eq(fmtInspectTime(84.2, 'rt', ws.getTime()), 'RT 12:30', 'rt: clock time');
eq(fmtInspectTime(84.2, 'rt', null), 't = 1:24', 'rt with no start yet: h:min, as the axis falls back');

eq(caseTimeFormatFor('min'), 'min', 'axis min → minutes-only entry');
eq(caseTimeFormatFor('hmin'), 'hmin', 'axis h:min → h:mm entry');
eq(caseTimeFormatFor('rt'), 'hmin', 'axis rt → h:mm case entry');
eq(caseTimeFormatFor(undefined), 'hmin', 'unknown → h:mm');

// ---- 2. The shared picker ----
let fmt = 'min';
const picker = makeTimePicker({
  hoursId: 'ee-hours', minutesId: 'ee-minutes', unitRowSel: '#ee-unit .tp-unit',
  conversionId: 'ee-conv', getWallClockStart: () => ws, getNowMinutes: () => 130,
  isRunning: () => true, labelStyle: 'prefix', getCaseFormat: () => fmt,
});
picker.wireUnitButtons();
const H = els.get('ee-hours'), M = els.get('ee-minutes');

console.log('\n  time-picker.js — minutes only');
picker.open(125);
eq(H.style.display, 'none', 'the hours select is hidden');
eq(seps.ee.style.display, 'none', '…and so is the ":"');
eq(M.value, '125', 'the minutes select holds the whole case time');
eq(M.options.length >= 1440, true, 'a day of minutes on offer');
eq(picker.getCaseMinutes(), 125, 'reads back as 125 min');
eq(els.get('ee-conv').textContent, '= RT 13:11', 'the RT conversion still shows');
M.value = 30;
eq(picker.getCaseMinutes(), 30, 'picking 30 reads 30');
picker.open(1500);
eq(M.value, '1500', 'past a day: the minute is still on offer');
picker.open(125);
picker.setUnit('real');
eq(H.style.display, '', 'Real shows the clock h:mm');
eq(seps.ee.style.display, '', '…with its ":"');
eq(`${H.value}:${M.value}`, '13:11', '…at the same moment');
eq(els.get('ee-conv').textContent, '= ET 125 min', 'the ET conversion reads in minutes');
picker.setUnit('case');
eq(H.style.display, 'none', 'back to Case: minutes only again');
eq(picker.getCaseMinutes(), 125, '…at the same time');

console.log('\n  time-picker.js — h:min');
fmt = 'hmin';
picker.open(125);
eq(H.style.display, '', 'both selects show');
eq(seps.ee.style.display, '', '…with the ":"');
eq(`${H.value}:${M.value}`, '2:5', 'reads 2:05');
eq(M.options.length, 60, 'minutes are 0–59');
eq(picker.getCaseMinutes(), 125, 'reads back as 125 min');

// ---- 3. The clock popover ----
console.log('\n  timer.js — Elapsed Time follows the axis');
let tFmt = 'min';
timer.init({ getCaseTimeFormat: () => tFmt });
timer.setWallClockStart(new Date(Date.now() - 95 * 60000 - 20000));   // 95 min 20 s in
const EH = els.get('tp-elapsed-h'), EM = els.get('tp-elapsed-m');
els.get('elapsed-timer').fire('click');
eq(EH.style.display, 'none', 'min: the hours select is hidden');
eq(seps['tp-elapsed'].style.display, 'none', '…and the ":"');
eq(EM.value, '95', '…minutes prefilled with the clock (whole minutes run)');
els.get('tp-mode-elapsed').fire('click');
EM.value = 50;
els.get('tp-btn-apply').fire('click');
eq(timer.getElapsedMinutes(), 50, 'Apply at 50 min sets the clock to 50 min');
tFmt = 'hmin';
els.get('elapsed-timer').fire('click');
eq(EH.style.display, '', 'h:min: both selects show');
eq(`${EH.value}:${EM.value}`, '0:50', '…prefilled 0:50');
els.get('tp-btn-cancel').fire('click');

// ---- 4. Wiring ----
console.log('\n  wiring');
for (const f of ['js/ui/event-editor.js', 'js/ui/reconcile-modal.js']) {
  eq(/getCaseFormat: \(\) => caseTimeFormatFor\(getSettings\(\)\.timeAxisMode\)/.test(src(f)), true,
     `${f} picks its case-time format from the time axis`);
}
eq(/getCaseTimeFormat: \(\) => caseTimeFormatFor\(settings\.getSettings\(\)\.timeAxisMode\)/.test(src('js/app.js')), true,
   'app.js hands the clock popover the time axis format');
eq(/fmtInspectTime\(s\.inspectTime, s\.timeAxisMode, s\.wallClockStartMs\)/.test(src('js/ui/chart/plugins/readout-panel.js')), true,
   'the inspect readout formats with the axis mode');
eq(/' min'/.test(src('js/ui/chart/plugins/readout-panel.js')), false,
   'the readout no longer hardcodes minutes');

console.log(`\n  ${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
