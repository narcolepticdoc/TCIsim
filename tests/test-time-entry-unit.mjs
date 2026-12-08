/**
 * test-time-entry-unit.mjs — time-entry dialogs open in the last-used
 * case/real choice.
 *
 * The user's rule: "In dialogs where time entry is necessary and an option is
 * given to use case time or real time, default to the last one used." Three
 * dialogs offer it, and they share one remembered choice
 * (`tci-pref-time-entry-unit`, time-picker.js):
 *   - Add/Edit Event (Case / Real) and Dose Reconciliation (ET / RT), both
 *     through makeTimePicker: `open()` restores it, `rememberUnit()` records it;
 *   - the clock popover (timer.js): Elapsed Time is case time, Start Time is
 *     real time.
 *
 * Pinned here:
 *   - the choice is recorded when an entry is committed, not on a toggle the
 *     user then cancels;
 *   - a pre-case entry (Real disabled) neither opens in real time nor
 *     overwrites a remembered real-time choice;
 *   - opening in real time shows the same moment and reads it back exactly;
 *   - one dialog's choice carries to the others;
 *   - the popover's Pump Total, Now and a no-op Start Time apply record nothing.
 *
 * The picker and the popover are driven through their real modules against a
 * stub DOM; the two modals' wiring is pinned at source level.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

process.env.TZ = 'America/New_York';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0, failed = 0;
function eq(actual, expected, msg) {
  if (actual === expected) { passed++; console.log('  ok   ' + msg); }
  else { failed++; console.log(`  FAIL ${msg}\n         got=${actual}\n        want=${expected}`); }
}

// ---- Fake clock ----
const RealDate = Date;
let fakeNowMs = null;
class FakeDate extends RealDate {
  constructor(...a) {
    if (a.length === 0 && fakeNowMs != null) super(fakeNowMs);
    else super(...a);
  }
  static now() { return fakeNowMs != null ? fakeNowMs : RealDate.now(); }
}
globalThis.Date = FakeDate;

// ---- localStorage ----
const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: k => { store.delete(k); },
  clear: () => store.clear(),
};
const KEY = 'tci-pref-time-entry-unit';

// ---- Mini DOM ----
function makeEl(extra = {}) {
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
    ...extra,
  };
}
function makeSelect() {
  return {
    options: [], _value: null, onchange: null, style: {},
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
function unitButtons() {
  return ['case', 'real'].map(u => { const b = makeEl(); b.dataset.unit = u; return b; });
}

const els = new Map();
for (const id of ['ee-hours', 'ee-minutes', 'rm-hours', 'rm-minutes', 'tp-elapsed-h', 'tp-elapsed-m']) {
  els.set(id, makeSelect());
}
for (const id of ['ee-conv', 'rm-conv', 'elapsed-timer', 'tp-btn-apply', 'tp-btn-now', 'tp-btn-cancel',
                  'input-start-time', 'tp-mode-start', 'tp-mode-elapsed', 'timer-wrap',
                  'timer-popover', 'tp-elapsed-row', 'tp-info', 'elapsed-time-val',
                  'case-start-val']) els.set(id, makeEl());
const buttons = { '#ee-unit .tp-unit': unitButtons(), '#rm-unit .tp-unit': unitButtons() };
globalThis.document = {
  getElementById: id => els.get(id) || null,
  createElement: () => ({}),
  querySelectorAll: sel => buttons[sel] || [],
  addEventListener() {},
};

const { makeTimePicker, getTimeEntryUnit, TIME_ENTRY_UNIT_KEY } = await import('../js/ui/time-picker.js');
const timer = await import('../js/ui/timer.js');

const at = (mo, d, h, m, s = 0) => new Date(2026, mo - 1, d, h, m, s);

// ---- 1. The picker ----

let ws = at(10, 6, 8, 0);          // case started 08:00
let nowMin = 120;                  // now 10:00
let running = true;
let changes = 0;
function mkPicker(prefix, sel) {
  return makeTimePicker({
    hoursId: `${prefix}-hours`, minutesId: `${prefix}-minutes`, unitRowSel: sel,
    conversionId: `${prefix}-conv`,
    getWallClockStart: () => ws, getNowMinutes: () => nowMin,
    isRunning: () => running, labelStyle: 'prefix', onChange: () => { changes++; },
  });
}
const ee = mkPicker('ee', '#ee-unit .tp-unit');
const rm = mkPicker('rm', '#rm-unit .tp-unit');
ee.wireUnitButtons();
rm.wireUnitButtons();
const sel = p => `${els.get(`${p}-hours`).value}:${els.get(`${p}-minutes`).value.padStart(2, '0')}`;
const activeBtn = s => buttons[s].find(b => b.classList.contains('active'))?.dataset.unit;
const realBtn = s => buttons[s].find(b => b.dataset.unit === 'real');

console.log('\n  time-picker.js — nothing used yet');
eq(TIME_ENTRY_UNIT_KEY, KEY, 'the key is tci-pref-time-entry-unit');
eq(getTimeEntryUnit(), null, 'no stored choice reads null');
ee.open(90);
eq(ee.getUnit(), 'case', 'first open is in case time, as before');
eq(sel('ee'), '1:30', '…at ET 1:30');

console.log('\n  time-picker.js — a toggle the user cancels is not "used"');
realBtn('#ee-unit .tp-unit').fire('click');
eq(ee.getUnit(), 'real', 'tapping Real switches the picker');
eq(store.has(KEY), false, '…but records nothing until the entry is committed');
ee.open(90);
eq(ee.getUnit(), 'case', 'reopened after a cancel: still case time');

console.log('\n  time-picker.js — committed in real time');
realBtn('#ee-unit .tp-unit').fire('click');
ee.rememberUnit();
eq(store.get(KEY), 'real', 'committing in real time records "real"');
changes = 0;
ee.open(90);
eq(ee.getUnit(), 'real', 'next open is in real time');
eq(activeBtn('#ee-unit .tp-unit'), 'real', '…with the Real button active');
eq(sel('ee'), '9:30', '…showing ET 1:30 as RT 09:30');
eq(ee.getCaseMinutes(), 90, '…which reads back as ET 1:30 unchanged');
eq(els.get('ee-conv').textContent, '= ET 1:30', '…and the label converts it back to ET');
eq(changes, 0, 'open() does not fire onChange (the opener renders)');
ee.open(0);
eq(sel('ee'), '8:00', 'opening at ET 0:00 in real time shows the 08:00 start');
eq(ee.getCaseMinutes(), 0, '…and reads back as ET 0:00');

console.log('\n  time-picker.js — shared across dialogs');
rm.open(45);
eq(rm.getUnit(), 'real', 'the reconcile picker opens in the choice made in the event editor');
eq(sel('rm'), '8:45', '…showing ET 0:45 as RT 08:45');
rm.setUnit('case');
rm.rememberUnit();
eq(store.get(KEY), 'case', 'committing in case time there records "case"');
ee.open(90);
eq(ee.getUnit(), 'case', '…and the event editor follows it');
eq(sel('ee'), '1:30', '…at ET 1:30');
changes = 0;
ee.setUnit('real');
eq(changes, 1, 'a user toggle still fires onChange');

console.log('\n  time-picker.js — Real not on offer');
store.set(KEY, 'real');
running = false;
ee.open(5);
eq(ee.getUnit(), 'case', 'pre-case (Real disabled): opens in case time despite "real"');
eq(realBtn('#ee-unit .tp-unit').disabled, true, '…with Real disabled');
eq(sel('ee'), '0:05', '…at ET 0:05');
ee.rememberUnit();
eq(store.get(KEY), 'real', 'a forced case-time entry does not overwrite "real"');
running = true;
const savedWs = ws;
ws = null;
ee.open(5);
eq(ee.getUnit(), 'case', 'no wall-clock start: opens in case time');
ee.rememberUnit();
eq(store.get(KEY), 'real', '…and records nothing');
ws = savedWs;
ee.open(5);
eq(ee.getUnit(), 'real', 'once Real is on offer again, the remembered choice returns');

console.log('\n  time-picker.js — a bad stored value');
store.set(KEY, 'bogus');
eq(getTimeEntryUnit(), null, 'an unknown value reads null');
ee.open(30);
eq(ee.getUnit(), 'case', '…and the picker opens in case time');

// ---- 2. The clock popover ----

console.log('\n  timer.js — clock popover');
store.clear();
fakeNowMs = at(10, 6, 10, 0).getTime();
timer.init({});
timer.setWallClockStart(at(10, 6, 8, 0));
const pop = els.get('timer-popover');
const tab = () => els.get('tp-mode-elapsed').classList.contains('active') ? 'elapsed'
  : els.get('tp-mode-start').classList.contains('active') ? 'start' : '?';
function openPopover() { if (pop.classList.contains('open')) els.get('tp-btn-cancel').fire('click'); els.get('elapsed-timer').fire('click'); }

openPopover();
eq(tab(), 'start', 'nothing used yet: opens on Start Time, as before');
eq(els.get('tp-elapsed-row').style.display, 'none', '…with the elapsed row hidden');

els.get('tp-mode-elapsed').fire('click');
els.get('tp-btn-cancel').fire('click');
eq(store.has(KEY), false, 'switching to Elapsed Time and cancelling records nothing');
openPopover();
eq(tab(), 'start', '…so it reopens on Start Time');

els.get('tp-mode-elapsed').fire('click');
els.get('tp-elapsed-h').value = 1; els.get('tp-elapsed-m').value = 45;
els.get('tp-btn-apply').fire('click');
eq(store.get(KEY), 'case', 'Apply on Elapsed Time records "case"');
eq(timer.getElapsedMinutes(), 105, '…and sets the clock to 1:45');
openPopover();
eq(tab(), 'elapsed', 'reopens on Elapsed Time');
eq(els.get('tp-elapsed-row').style.display, '', '…with the elapsed row shown');
eq(els.get('input-start-time').parentElement.style.display, 'none', '…and the start-time row hidden');
eq(`${els.get('tp-elapsed-h').value}:${els.get('tp-elapsed-m').value}`, '1:45', '…prefilled with the clock');

els.get('tp-btn-now').fire('click');
eq(store.get(KEY), 'case', 'Now records nothing');

openPopover();
els.get('tp-mode-start').fire('click');
els.get('input-start-time').value = '10:30';      // the future
els.get('tp-btn-apply').fire('click');
eq(store.get(KEY), 'case', 'a Start Time apply that changes nothing (future time) records nothing');

openPopover();
els.get('tp-mode-start').fire('click');
els.get('input-start-time').value = '09:15';
els.get('tp-btn-apply').fire('click');
eq(store.get(KEY), 'real', 'Apply on Start Time records "real"');
eq(timer.getElapsedMinutes(), 45, '…and starts the case at 09:15');
openPopover();
eq(tab(), 'start', 'reopens on Start Time');
els.get('tp-btn-cancel').fire('click');

console.log('\n  shared between the pickers and the popover');
ee.setUnit('case');
ee.rememberUnit();
openPopover();
eq(tab(), 'elapsed', 'a case-time event entry makes the popover open on Elapsed Time');
els.get('tp-btn-cancel').fire('click');
ws = timer.getWallClockStart();
nowMin = timer.getElapsedMinutes();
openPopover();
els.get('tp-mode-start').fire('click');
els.get('input-start-time').value = '09:00';
els.get('tp-btn-apply').fire('click');
ws = timer.getWallClockStart();
ee.open(10);
eq(ee.getUnit(), 'real', 'setting the clock by Start Time makes the event editor open in real time');
eq(sel('ee'), '9:10', '…showing ET 0:10 as RT 09:10');

// ---- 3. The modals' wiring (source) ----

console.log('\n  event-editor.js / reconcile-modal.js wiring');
const src = f => readFileSync(join(ROOT, f), 'utf8');
for (const f of ['js/ui/event-editor.js', 'js/ui/reconcile-modal.js']) {
  const s = src(f);
  eq(/_picker\.setCaseMinutes\(/.test(s), false, `${f} never opens with setCaseMinutes (always case time)`);
  eq(/_picker\.open\(/.test(s), true, `${f} opens through picker.open()`);
  eq(/_picker\.rememberUnit\(\)/.test(s), true, `${f} records the unit on commit`);
}
{
  const s = src('js/ui/event-editor.js');
  const confirm = s.slice(s.indexOf('function doConfirm('), s.indexOf('function applyWithRules('));
  eq((confirm.match(/_picker\.rememberUnit\(\)/g) || []).length, 2,
     'event editor records on both the pause and the bolus/rate confirm');
}
{
  const s = src('js/ui/reconcile-modal.js');
  const confirm = s.slice(s.indexOf('function _confirm('), s.indexOf('function _doReconcile('));
  eq(/if \(_mode === 'single'\) _picker\.rememberUnit\(\)/.test(confirm), true,
     'reconcile records only in single-bolus mode (spread has no time entry)');
}

const { prefsManifest } = await import('../js/sync/prefs-sync.js');
eq(prefsManifest().includes(KEY), true, 'the choice syncs with the other preferences');

console.log(`\n  ${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
