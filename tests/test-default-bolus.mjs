/**
 * test-default-bolus.mjs — the setup screen's per-drug default bolus, and the
 * Bolus keypad that prefills it.
 *
 * The user's request: "default bolus amounts that will prepopulate the bolus
 * dialogs for each drug the first time a bolus is requested". Pinned here:
 *   - util/default-bolus.js stores {value, unit}, rejects anything that is not
 *     a positive value in one of the drug's bolus units, and converts to mg
 *     against the patient's weight and the live pump concentration;
 *   - the in-case Bolus keypad opens on the default until a bolus is given from
 *     it; after that it opens on the last bolus, as before. Cancelling gives
 *     nothing, so the default stays. A new case (resetCaseCarryOver) brings
 *     the default back;
 *   - it shows in the working unit, scales with weight, and is reloaded when
 *     the unit changes on an empty buffer;
 *   - it never fills the rate keypad, another drug's keypad, or the setup
 *     screen's own custom keypad sessions;
 *   - it is a setup default: it survives resetCaseCarryOver and syncs with the
 *     preferences;
 *   - the setup screen has a button for each drug, wired to it.
 *
 * The keypad runs as the real module against a stub DOM.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0, failed = 0;
function eq(actual, expected, msg) {
  if (actual === expected) { passed++; console.log('  ok   ' + msg); }
  else { failed++; console.log(`  FAIL ${msg}\n         got=${JSON.stringify(actual)}\n        want=${JSON.stringify(expected)}`); }
}

// ---- localStorage ----
const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: k => { store.delete(k); },
  clear: () => store.clear(),
};

// ---- Stub DOM: any id resolves to an element ----
function makeEl() {
  const listeners = {};
  const cls = new Set();
  const el = {
    textContent: '', value: '', className: '', disabled: false, dataset: {}, style: {},
    children: [],
    set innerHTML(_) { this.children = []; },
    get innerHTML() { return ''; },
    appendChild(c) { this.children.push(c); return c; },
    classList: {
      add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c),
      toggle: (c, on) => { if (on === undefined) on = !cls.has(c); on ? cls.add(c) : cls.delete(c); },
    },
    addEventListener(t, f) { (listeners[t] ||= []).push(f); },
    fire(t) { for (const f of listeners[t] || []) f({ target: el, preventDefault() {} }); },
  };
  return el;
}
const els = new Map();
const byId = id => { if (!els.has(id)) els.set(id, makeEl()); return els.get(id); };
// The digit keys, bound by keypad.init through querySelectorAll.
const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '.', 'C', '⌫'].map(k => {
  const b = makeEl(); b.textContent = k; return b;
});
globalThis.document = {
  getElementById: byId,
  createElement: () => makeEl(),
  querySelectorAll: sel => (sel === '#modal-keypad .key' ? keys : []),
  addEventListener() {},
};
const press = (...ks) => { for (const k of ks) keys.find(b => b.textContent === k).fire('pointerdown'); };

const db = await import('../js/util/default-bolus.js');
const keypad = await import('../js/ui/keypad.js');
const { setPumpSettings } = await import('../js/util/constants.js');
const { getPrefKey } = await import('../js/util/units.js');
const { resetCaseCarryOver } = await import('../js/app/session.js');
const { prefsManifest } = await import('../js/sync/prefs-sync.js');

// ---- 1. The store ----

console.log('\n  default-bolus.js — store');
eq(db.defaultBolusKey('propofol'), 'tci-pref-defaultBolus-propofol', 'key is tci-pref-defaultBolus-{drug}');
eq(db.loadDefaultBolus('propofol'), null, 'nothing set → null');
eq(db.defaultBolusMg('propofol', { weightKg: 80 }), null, '…and no mg');
eq(JSON.stringify(db.saveDefaultBolus('propofol', { value: 500, unit: 'mcg/kg' })), '{"value":500,"unit":"mcg/kg"}',
   'save returns the normalized entry');
eq(store.get('tci-pref-defaultBolus-propofol'), '{"value":500,"unit":"mcg/kg"}', 'stored as JSON {value, unit}');
eq(JSON.stringify(db.loadDefaultBolus('propofol')), '{"value":500,"unit":"mcg/kg"}', 'loads back');
for (const [label, bad] of [
  ['zero', { value: 0, unit: 'mg' }], ['negative', { value: -5, unit: 'mg' }],
  ['NaN', { value: NaN, unit: 'mg' }], ['a string value', { value: '50', unit: 'mg' }],
  ['a unit the drug has no bolus in', { value: 1, unit: 'mg/kg' }], ['no unit', { value: 5 }],
]) {
  eq(db.normalizeDefaultBolus('propofol', bad), null, `rejects ${label}`);
}
eq(db.normalizeDefaultBolus('ketamine', { value: 0.5, unit: 'mg/kg' })?.unit, 'mg/kg', 'ketamine accepts mg/kg');
store.set('tci-pref-defaultBolus-fentanyl', '{not json');
eq(db.loadDefaultBolus('fentanyl'), null, 'corrupt JSON reads as unset');
store.set('tci-pref-defaultBolus-fentanyl', '{"value":1,"unit":"mg"}');
eq(db.loadDefaultBolus('fentanyl'), null, 'a stored unit the drug does not offer reads as unset');
db.saveDefaultBolus('fentanyl', null);
eq(store.has('tci-pref-defaultBolus-fentanyl'), false, 'save(null) clears it');

console.log('\n  default-bolus.js — mg');
eq(db.defaultBolusMg('propofol', { weightKg: 80 }), 40, '500 mcg/kg at 80 kg → 40 mg');
eq(db.defaultBolusMg('propofol', { weightKg: 60 }), 30, '…at 60 kg → 30 mg');
db.saveDefaultBolus('propofol', { value: 5, unit: 'mL' });
setPumpSettings('propofol', { concentration: 20 });
eq(db.defaultBolusMg('propofol', { weightKg: 80 }), 100, '5 mL at the live 2% → 100 mg');
setPumpSettings('propofol', { concentration: 10 });
eq(db.defaultBolusMg('propofol', { weightKg: 80 }), 50, '5 mL at the live 1% → 50 mg');
db.saveDefaultBolus('fentanyl', { value: 1, unit: 'mcg/kg' });
eq(Math.round(db.defaultBolusMg('fentanyl', { weightKg: 73 }) * 1e6) / 1e6, 0.073, 'fentanyl 1 mcg/kg at 73 kg → 0.073 mg');

// ---- 2. The Bolus keypad ----

let weight = 80;
const confirmed = [];
keypad.init({
  getPatient: () => ({ weight }),
  onConfirm: (type, value, text, mode) => confirmed.push({ type, value, mode }),
  isPumpEnabled: () => true,
});
const shown = () => byId('keypad-value').textContent;
const isOpen = () => byId('modal-keypad').classList.contains('open');
const open = (drug, type = 'bolus') => { keypad.setDrug(drug); keypad.show(type); };
const cancel = () => byId('keypad-cancel-btn').fire('click');
const unitBtn = u => byId('keypad-units').children.find(b => b.textContent === u);
const setWorkingUnit = (drug, u) => localStorage.setItem(getPrefKey(drug, 'bolus'), u);

console.log('\n  keypad.js — the first bolus of a case');
db.saveDefaultBolus('propofol', { value: 500, unit: 'mcg/kg' });
db.saveDefaultBolus('fentanyl', null);
setWorkingUnit('propofol', 'mg');
open('propofol');
eq(isOpen(), true, 'Bolus opens the keypad');
eq(shown(), '40', 'opens on the default: 500 mcg/kg at 80 kg shows as 40 mg');
cancel();
open('propofol');
eq(shown(), '40', 'cancelled: the next open still shows the default');
cancel();

setWorkingUnit('propofol', 'mcg/kg');
open('propofol');
eq(shown(), '500', 'in a mcg/kg working unit it shows 500');
cancel();
setWorkingUnit('propofol', 'mL');
open('propofol');
eq(shown(), '4', 'in mL (1%) it shows 4');
cancel();

setWorkingUnit('propofol', 'mg');
weight = 60;
open('propofol');
eq(shown(), '30', 'it scales with the patient: 60 kg → 30 mg');
cancel();
weight = 80;

console.log('\n  keypad.js — after a bolus, the last one wins');
open('propofol');
press('2', '5');
eq(shown(), '25', 'typing replaces the prefilled default (25, not 4025)');
byId('keypad-confirm-btn').fire('click');
eq(confirmed.length, 1, 'confirm delivers one bolus');
eq(confirmed[0].value, 25, '…of 25 mg');
eq(store.get('tci_lastBolus_propofol'), '25', 'the keypad remembers it, as before');
open('propofol');
eq(shown(), '25', 'next Bolus opens on the last bolus (25), not the default');
cancel();

console.log('\n  keypad.js — a new case');
resetCaseCarryOver();
eq(store.has('tci_lastBolus_propofol'), false, 'resetCaseCarryOver drops the last bolus');
eq(JSON.stringify(db.loadDefaultBolus('propofol')), '{"value":500,"unit":"mcg/kg"}', '…and keeps the default');
setWorkingUnit('propofol', 'mg');
open('propofol');
eq(shown(), '40', 'the first Bolus of the new case opens on the default again');

console.log('\n  keypad.js — unit change on an empty buffer');
press('⌫');
eq(byId('keypad-value').classList.contains('empty'), true, 'backspace on the prefill empties the buffer');
unitBtn('mcg/kg').fire('click');
eq(shown(), '500', 'switching to mcg/kg reloads the default in mcg/kg');
unitBtn('mg').fire('click');
eq(shown(), '40', 'switching back converts it to 40 mg');
cancel();
setWorkingUnit('propofol', 'mg');

console.log('\n  keypad.js — where it must not appear');
open('propofol', 'rate');
eq(byId('keypad-value').classList.contains('empty'), true, 'the rate keypad stays empty');
cancel();
open('fentanyl');
eq(byId('keypad-value').classList.contains('empty'), true, 'a drug with no default opens empty');
cancel();
db.saveDefaultBolus('fentanyl', { value: 1, unit: 'mcg/kg' });
setWorkingUnit('fentanyl', 'mcg');
open('fentanyl');
eq(shown(), '80', 'fentanyl 1 mcg/kg at 80 kg opens on 80 mcg');
cancel();
let done = 'unset';
keypad.showCustom({ drugId: 'propofol', task: 'bolus', title: 't', value: null, unit: 'mg',
  onDone: d => { done = d; } });
eq(byId('keypad-value').classList.contains('empty'), true,
   'a setup-screen custom session (starting dose) is not prefilled with it');
cancel();

console.log('\n  keypad.js — the setup screen edits it through a custom session');
keypad.showCustom({ drugId: 'ketamine', task: 'bolus', title: 'Ketamine default bolus', value: null,
  unit: 'mg/kg', getWeightKg: () => 80, onDone: d => { done = d; db.saveDefaultBolus('ketamine', d); } });
press('0', '.', '5');
byId('keypad-confirm-btn').fire('click');
eq(JSON.stringify(done), '{"value":0.5,"unit":"mg/kg"}', 'Set Dose hands back {value, unit} in the entry unit');
eq(JSON.stringify(db.loadDefaultBolus('ketamine')), '{"value":0.5,"unit":"mg/kg"}', '…which is saved');
setWorkingUnit('ketamine', 'mg');
open('ketamine');
eq(shown(), '40', 'and the ketamine Bolus keypad opens on 40 mg');
cancel();
keypad.showCustom({ drugId: 'ketamine', task: 'bolus', title: 'Ketamine default bolus', value: 0.5,
  unit: 'mg/kg', onDone: d => { done = d; db.saveDefaultBolus('ketamine', d); } });
eq(shown(), '0.5', 'reopening the setup entry shows the saved 0.5 mg/kg');
byId('keypad-clear-btn').fire('click');
eq(done, null, 'Clear hands back null');
eq(db.loadDefaultBolus('ketamine'), null, '…and the default is gone');

// ---- 3. Preferences and wiring ----

console.log('\n  preferences and setup wiring');
const manifest = prefsManifest();
for (const d of ['propofol', 'fentanyl', 'ketamine']) {
  eq(manifest.includes(`tci-pref-defaultBolus-${d}`), true, `${d}'s default bolus syncs with the preferences`);
}
const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
const setup = readFileSync(join(ROOT, 'js/ui/setup.js'), 'utf8');
for (const d of ['propofol', 'fentanyl', 'ketamine']) {
  const panel = html.slice(html.indexOf(`id="setup-panel-${d}"`));
  const end = panel.indexOf('class="drug-setup-panel"', 10);
  const body = end > 0 ? panel.slice(0, end) : panel.slice(0, panel.indexOf('start-doses-section'));
  eq(body.includes(`id="btn-${d}-default-bolus"`), true, `${d}'s setup panel has a Default bolus button`);
}
eq(/btn-\$\{drugId\}-default-bolus/.test(setup) && /saveDefaultBolus\(drugId, d\)/.test(setup), true,
   'setup.js opens the keypad from it and saves what comes back');
eq(/initDefaultBolusControls\(\);/.test(setup), true, 'setup.js wires the buttons at init');

console.log(`\n  ${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
