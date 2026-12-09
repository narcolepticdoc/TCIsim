/**
 * keypad.js — Keypad Modal Controller
 * 
 * Handles the numeric keypad modal for entering targets, rates, and
 * bolus doses. Uses units.js for all conversions. Keeps the existing
 * HTML/CSS keypad structure — no dynamic DOM generation.
 * 
 * On confirm, calls the provided callback with canonical values.
 * The keypad never touches the model directly.
 */

import { toCanonical, fromCanonical, getAllowedUnits, getDefaultUnit, getPrefKey, getQuantStep,
         formatValue, formatValueStep, formatValueEntry, getRoundingNoteText }
  from '../util/units.js';
import { DRUG_DEFS, isPumpEnabled as pumpEnabledFor } from '../util/constants.js';
import { applyBufferKey, convertBufferUnit, bolusTimeText } from './keypad-buffer.js';
import { defaultBolusMg } from '../util/default-bolus.js';

const $ = id => document.getElementById(id);

let buffer = '';
let currentType = 'ceTarget';  // 'ceTarget' | 'rate' | 'bolus' | 'intermittent' | 'exitCe'
let currentDrug = 'propofol';
let currentUnit = 'mcg/mL';
let onConfirm = null;          // (type, canonicalValue, displayText, deliveryMode) => void
let getPatient = null;         // () => { weight, ... }
let getMode = null;            // () => mode string
let getCeTarget = null;        // () => current Ce target
let isTciDrug = null;          // () => bool — does the selected drug support TCI?
let getExitCe = null;          // () => current Exit Ce for selected drug
let getIntermittentThreshold = null; // () => current redose threshold for selected drug
let isPumpEnabled = null;      // () => bool — is an infusion pump enabled for the selected drug?
let prefilled = false;         // true when buffer is pre-populated, clears on first keypress
let currentRoundOverride = null; // bool when ceTarget modal exposes the round-in-display
                                 // override checkbox; null otherwise (= use global setting).
// One-shot custom session (showCustom) — set while the keypad serves an
// out-of-case caller (setup-screen starting doses). While set:
//   - setUnit does NOT persist the working unit-pref key (the entry carries
//     its own unit; the CLAUDE.md working-key invariant is in-case only)
//   - weight context comes from customSession.getWeightKg (no confirmed patient)
//   - confirm/Clear route to customSession.onDone instead of the global onConfirm
// Cleared by close(), and defensively by show().
let customSession = null;      // { onDone, getWeightKg, getConcentration?, isPumpEnabled?, getBolusRateMlH? }
// Planning-mode hooks (js/app/planning.js). onChange fires on every buffer
// edit so the planning screen can redraw its preview; onPlan opens planning
// mode; autoPlan decides whether show() should skip the modal and go there
// directly (the "default to planning mode" setting).
let onChange = null;           // (entry) => void
let onPlan = null;             // () => void
let autoPlan = null;           // (type) => bool
// Where the keypad box lives when it is NOT hosted inside the planning
// screen. Captured on first attachTo() so detach() can always put it back.
let keypadHome = null;

const TITLES = {
  ceTarget: 'Set Ce Target',
  rate: 'Set Manual Rate',
  bolus: 'Add Bolus',
  intermittent: 'Set Redose Threshold',
  exitCe: 'Set Emergence',
};

const CONFIRM_LABELS = {
  ceTarget: { label: 'Set Target', cls: 'modal-btn-confirm-target' },
  rate: { label: 'Set Rate', cls: 'modal-btn-confirm-rate' },
  bolus: { label: 'Pump Bolus', cls: 'modal-btn-confirm-bolus' },
  intermittent: { label: 'Set Threshold', cls: 'modal-btn-confirm-target' },
  exitCe: { label: 'Set Emergence', cls: 'modal-btn-confirm-exit' },
};

/**
 * Initialize keypad module.
 * @param {Object} opts
 * @param {Function} opts.onConfirm - (type, canonicalValue, displayText) => void
 * @param {Function} opts.getPatient - () => patient object
 * @param {Function} opts.getMode - () => current mode string
 * @param {Function} opts.getCeTarget - () => current Ce target
 * @param {Function} [opts.isTciDrug] - () => bool, true if selected drug supports TCI
 */
export function init(opts = {}) {
  onConfirm = opts.onConfirm || null;
  getPatient = opts.getPatient || (() => ({ weight: 70 }));
  getMode = opts.getMode || (() => 'none');
  getCeTarget = opts.getCeTarget || (() => 0);
  isTciDrug = opts.isTciDrug || (() => true);
  getExitCe = opts.getExitCe || (() => 0);
  getIntermittentThreshold = opts.getIntermittentThreshold || (() => 0);
  isPumpEnabled = opts.isPumpEnabled || (() => true);
  onChange = opts.onChange || null;
  onPlan = opts.onPlan || null;
  autoPlan = opts.autoPlan || null;

  // Wire keypad buttons (numeric keys).
  // pointerdown (not click) so rapid taps register reliably — synthesized
  // click events can be coalesced or dropped under fast touch input.
  document.querySelectorAll('#modal-keypad .key').forEach(btn => {
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      handleKey(btn.textContent);
    });
  });

  // Wire control buttons
  const btnTarget = $('btn-target');
  const btnRate = $('btn-rate');
  const btnBolus = $('btn-bolus');
  const btnCancel = $('keypad-cancel-btn');
  const btnConfirm = $('keypad-confirm-btn');

  if (btnTarget) btnTarget.addEventListener('click', () => {
    if (isTciDrug()) show('ceTarget');
    else show('intermittent');
  });
  if (btnRate) btnRate.addEventListener('click', () => show('rate'));
  if (btnBolus) btnBolus.addEventListener('click', () => show('bolus'));
  if (btnCancel) btnCancel.addEventListener('click', close);
  if (btnConfirm) btnConfirm.addEventListener('click', () => confirm('pump'));

  const btnPush = $('keypad-push-btn');
  if (btnPush) btnPush.addEventListener('click', () => confirm('push'));

  const btnExit = $('btn-exit');
  if (btnExit) btnExit.addEventListener('click', () => show('exitCe'));

  const btnClear = $('keypad-clear-btn');
  if (btnClear) btnClear.addEventListener('click', () => {
    if (customSession) {
      const s = customSession;
      close();
      s.onDone(null); // clear the template entry
      return;
    }
    close();
    if (onConfirm) onConfirm(currentType, 0, '', 'clear');
  });

  const btnPlan = $('keypad-plan-btn');
  if (btnPlan) btnPlan.addEventListener('click', () => { if (onPlan) onPlan(); });

  const roundCb = $('keypad-round-in-display');
  if (roundCb) roundCb.addEventListener('change', () => {
    currentRoundOverride = roundCb.checked;
    updateRoundNote();
    // The rounding grid changes what the plan looks like, so a live preview
    // has to hear about it too.
    emitChange();
  });
}

function updateRoundNote() {
  const note = $('keypad-round-note');
  if (!note) return;
  const enabled = !!currentRoundOverride;
  note.textContent = getRoundingNoteText(currentDrug, enabled);
  note.classList.toggle('active', enabled);
}

/**
 * Show the keypad modal for a given type.
 */
export function show(type) {
  customSession = null; // belt and braces — a normal show ends any custom session
  currentType = type;
  buffer = '';

  // Determine title
  let title = TITLES[type] || 'Enter Value';
  if (type === 'ceTarget' && getMode() === 'tci' && getCeTarget() > 0) {
    title = 'Change Ce Target';
  } else if (type === 'intermittent' && getIntermittentThreshold() > 0) {
    title = 'Change Redose Threshold';
  } else if (type === 'exitCe' && getExitCe() > 0) {
    title = 'Change Emergence';
  }
  $('keypad-title').textContent = title;

  // Restore preferred unit or use default
  // 'intermittent' and 'exitCe' use the same Ce units as 'ceTarget' for the selected drug
  const unitTask = (type === 'intermittent' || type === 'exitCe') ? 'ceTarget' : type;
  const allowed = getAllowedUnits(currentDrug, unitTask);
  const prefKey = getPrefKey(currentDrug, unitTask);
  let savedUnit = null;
  if (prefKey) {
    try { savedUnit = localStorage.getItem(prefKey); } catch (e) {}
  }
  currentUnit = (savedUnit && allowed.includes(savedUnit))
    ? savedUnit
    : (getDefaultUnit(currentDrug, unitTask) || allowed[0]);

  // Build unit toggle buttons (hide for exitCe — no unit conversion needed)
  if (type === 'exitCe') {
    const container = $('keypad-units');
    if (container) { container.innerHTML = ''; container.style.display = 'none'; }
  } else {
    renderUnitToggle(allowed);
  }

  // No pump, or a redose threshold (intermittent dosing — a drug running TCI or
  // a rate cannot hold one) → bolus is always IV Push ("Administer" button)
  const isIntermittentBolus = (type === 'bolus') && (
    !isPumpEnabled() || getIntermittentThreshold() > 0
  );

  // Confirm button style
  const cc = CONFIRM_LABELS[type];
  const confirmBtn = $('keypad-confirm-btn');
  confirmBtn.textContent = isIntermittentBolus ? 'Administer' : cc.label;
  confirmBtn.className = isIntermittentBolus ? 'modal-btn-confirm-bolus' : cc.cls;

  // Show "IV Push" button only for bolus type when NOT in intermittent mode
  const pushBtn = $('keypad-push-btn');
  if (pushBtn) pushBtn.style.display = (type === 'bolus' && !isIntermittentBolus) ? '' : 'none';

  // Show "Clear" button for exitCe or intermittent when a value is already set
  const clearBtn = $('keypad-clear-btn');
  if (clearBtn) clearBtn.style.display =
    (type === 'exitCe' && getExitCe() > 0) ||
    (type === 'intermittent' && getIntermittentThreshold() > 0)
      ? '' : 'none';

  // Per-target rounding override: only relevant for ceTarget (TCI plan).
  // Defaults to the global config value each time the modal opens; toggles
  // are one-shot (not persisted) and apply only to the plan being confirmed.
  const roundRow = $('keypad-round-row');
  const roundCb  = $('keypad-round-in-display');
  if (type === 'ceTarget' && roundRow && roundCb) {
    let globalRound = false;
    try { globalRound = localStorage.getItem('tci-pref-quantizeInDisplay') === 'true'; }
    catch (e) {}
    roundCb.checked = globalRound;
    currentRoundOverride = globalRound;
    roundRow.style.display = '';
    updateRoundNote();
  } else {
    if (roundRow) roundRow.style.display = 'none';
    currentRoundOverride = null;
  }

  // Pre-fill if changing an existing value. Every source is canonical (the
  // setup default bolus is converted to mg first), so they all go through the
  // one prefill path — see prefillFromCanonical.
  if (type === 'ceTarget' && getMode() === 'tci' && getCeTarget() > 0) {
    prefillFromCanonical(getCeTarget(), 'ceTarget');
  }
  if (type === 'exitCe' && getExitCe() > 0) {
    prefillFromCanonical(getExitCe(), 'ceTarget');
  }
  if (type === 'intermittent' && getIntermittentThreshold() > 0) {
    prefillFromCanonical(getIntermittentThreshold(), 'ceTarget');
  }
  // Last rate for this drug, remembered in canonical mg/min.
  if (type === 'rate') {
    try {
      const last = parseFloat(localStorage.getItem('tci_lastRate_' + currentDrug));
      if (Number.isFinite(last) && last > 0) prefillFromCanonical(last, 'rate');
    } catch (e) {}
  }
  // Bolus: the last one given from here, else the drug's default from setup.
  if (type === 'bolus') {
    const mg = bolusPrefillMg();
    if (mg != null) prefillFromCanonical(mg, 'bolus');
  }

  // The Plan button is an in-case affordance: it commits through onConfirm,
  // which a custom (setup starting-dose) session never reaches.
  const planBtn = $('keypad-plan-btn');
  if (planBtn) planBtn.style.display = onPlan ? '' : 'none';

  updateDisplay();

  // "Default to planning mode" — go straight there rather than showing the
  // modal first and then replacing it, which would flash.
  if (autoPlan && onPlan && autoPlan(type)) { onPlan(); return; }

  $('modal-keypad').classList.add('open');
}

function close() {
  customSession = null;
  $('modal-keypad').classList.remove('open');
}

/**
 * One-shot custom keypad session for out-of-case entry (setup-screen starting
 * doses). Reuses the full modal — unit toggle, conversion preview, delivery
 * time — but routes the result to `onDone` instead of the global onConfirm.
 *
 * @param {Object} opts
 * @param {string} opts.drugId       - drug the entry belongs to
 * @param {'bolus'|'rate'} opts.task - dose task (selects allowed units)
 * @param {string} opts.title        - modal title, e.g. "Propofol starting bolus"
 * @param {number|null} opts.value   - existing display value to prefill (null = empty)
 * @param {string|null} opts.unit    - existing entry's unit (falls back to drug/task default)
 * @param {Function} [opts.getWeightKg] - live weight for per-kg conversion previews (default 70)
 * @param {Function} [opts.getConcentration] - mg/mL for mL conversions. The setup
 *   screen passes its own <select>: the live pump setting still holds the
 *   previous case's, which units.js would otherwise fall back to.
 * @param {Function} [opts.isPumpEnabled] - () => bool, and
 * @param {Function} [opts.getBolusRateMlH] - () => mL/h: the same, for whether
 *   a bolus is a push and how long it takes to give. Both default to the live
 *   pump settings.
 * @param {Function} opts.onDone     - ({value, unit} | null) => void; null = entry cleared
 */
export function showCustom({ drugId, task, title, value, unit, getWeightKg, getConcentration,
                             isPumpEnabled: customPumpEnabled, getBolusRateMlH, onDone }) {
  customSession = { onDone, getWeightKg: getWeightKg || (() => 70), getConcentration,
                    isPumpEnabled: customPumpEnabled, getBolusRateMlH };
  currentDrug = drugId;
  currentType = task;
  currentRoundOverride = null;

  $('keypad-title').textContent = title || 'Enter Value';

  const allowed = getAllowedUnits(drugId, task);
  currentUnit = (unit && allowed.includes(unit))
    ? unit
    : (getDefaultUnit(drugId, task) || allowed[0]);
  renderUnitToggle(allowed);

  // Prefill from the existing entry; first keypress replaces (shared semantics)
  const hasValue = isFinite(value) && value > 0;
  buffer = hasValue
    ? formatValueEntry(value, currentUnit, getQuantStep(drugId, task, currentUnit))
    : '';
  prefilled = hasValue;

  // Single confirm; no IV-push split, no per-target rounding override
  const confirmBtn = $('keypad-confirm-btn');
  confirmBtn.textContent = 'Set Dose';
  confirmBtn.className = 'modal-btn-confirm-bolus';
  const pushBtn = $('keypad-push-btn');
  if (pushBtn) pushBtn.style.display = 'none';
  const roundRow = $('keypad-round-row');
  if (roundRow) roundRow.style.display = 'none';
  // Clear removes the entry — only offered when one exists
  const clearBtn = $('keypad-clear-btn');
  if (clearBtn) clearBtn.style.display = hasValue ? '' : 'none';
  // No planning mode out of case — there is no curve to plan against.
  const planBtn = $('keypad-plan-btn');
  if (planBtn) planBtn.style.display = 'none';

  updateDisplay();
  $('modal-keypad').classList.add('open');
}

function handleKey(k) {
  const key = k === 'C' ? 'clear' : k === '⌫' ? 'back' : k;
  ({ buffer, prefilled } = applyBufferKey({ buffer, prefilled }, key));
  updateDisplay();
}

// Weight context for unit conversions: the confirmed patient in normal
// sessions, the caller-supplied getter in custom (setup-screen) sessions.
function weightCtx() {
  if (customSession) {
    const ctx = { weightKg: customSession.getWeightKg() || 70 };
    const conc = customSession.getConcentration?.();
    if (conc > 0) ctx.concentration = conc;
    return ctx;
  }
  const patient = getPatient();
  return { weightKg: patient?.weight || 70 };
}

/**
 * The bolus the in-case Bolus keypad offers, in canonical mg, or null for an
 * empty buffer: the last bolus given from the keypad in this case, else the
 * drug's default bolus from the setup screen (util/default-bolus.js). The
 * last-bolus memory is cleared when a case begins, so the first Bolus of every
 * case opens on the default.
 */
function bolusPrefillMg() {
  try {
    const last = parseFloat(localStorage.getItem(`tci_lastBolus_${currentDrug}`));
    if (Number.isFinite(last) && last > 0) return last;
  } catch (e) {}
  return defaultBolusMg(currentDrug, weightCtx());
}

/**
 * Seed the buffer from a canonical value, in the current display unit.
 *
 * The single prefill path for every in-case source (Ce target, redose
 * threshold, emergence, last rate, last bolus, and the setup default bolus via
 * bolusPrefillMg) — they are all canonical by the time they get here, and each
 * used to carry its own copy of this conversion.
 *
 * Precision comes from formatValueEntry, not formatValue: the unit's display
 * cap alone is coarser than some drugs' titration grids, which rounded a
 * fentanyl threshold of 0.35 ng/mL down to 0.3 on the way back to the user.
 *
 * @param {number} canonicalValue
 * @param {'ceTarget'|'rate'|'bolus'} task - unit table to convert against
 */
function prefillFromCanonical(canonicalValue, task) {
  try {
    const disp = fromCanonical(canonicalValue, currentUnit, currentDrug, task, weightCtx());
    if (!Number.isFinite(disp)) return;
    buffer = formatValueEntry(disp, currentUnit, getQuantStep(currentDrug, task, currentUnit));
    prefilled = true;
  } catch (e) { /* an unconvertible value just leaves the buffer empty */ }
}

function setUnit(u) {
  const prev = currentUnit;
  currentUnit = u;
  const unitTask = convTaskFor(currentType);
  const convTask = unitTask;
  // Custom sessions never touch the in-case working unit-pref keys —
  // template entries carry their own unit.
  const prefKey = customSession ? null : getPrefKey(currentDrug, unitTask);
  if (prefKey) {
    try { localStorage.setItem(prefKey, u); } catch (e) {}
  }
  // Update toggle button highlighting
  document.querySelectorAll('#keypad-units button').forEach(btn => {
    btn.classList.toggle('active', btn.textContent === u);
  });
  // Default behavior: convert the current buffer value from the previous unit
  // to the new unit. Preserves what the user typed (or what was pre-filled) and
  // re-arms `prefilled` so the next keypress overwrites.
  const converted = convertBufferUnit(buffer, prev, u, currentDrug, convTask, weightCtx());
  if (converted) {
    ({ buffer, prefilled } = converted);
  } else if (buffer === '' && currentType === 'bolus' && !customSession) {
    // Nothing typed yet: offer the same bolus show() would (last given, else
    // the setup default), in the new unit.
    const mg = bolusPrefillMg();
    if (mg != null) prefillFromCanonical(mg, 'bolus');
  }
  updateDisplay();
}

function renderUnitToggle(allowed) {
  const container = $('keypad-units');
  if (!container) return;
  container.innerHTML = '';
  container.style.display = 'flex';
  allowed.forEach(u => {
    const btn = document.createElement('button');
    btn.textContent = u;
    btn.className = u === currentUnit ? 'active' : '';
    btn.addEventListener('click', () => setUnit(u));
    container.appendChild(btn);
  });
}

/**
 * Task used for unit conversion. `intermittent` and `exitCe` are both Ce
 * values and borrow the ceTarget unit table.
 */
function convTaskFor(type) {
  return (type === 'intermittent' || type === 'exitCe') ? 'ceTarget' : type;
}

/** Would this bolus be forced to an IV push regardless of the pump? */
function isPushOnlyBolus() {
  if (customSession) {
    return customSession.isPumpEnabled ? !customSession.isPumpEnabled() : !pumpEnabledFor(currentDrug);
  }
  return !isPumpEnabled() || getIntermittentThreshold() > 0;
}

/**
 * Snapshot of what the user currently has entered, in both display and
 * canonical units. `canonical` is null when the buffer isn't a usable number.
 */
export function getEntry() {
  const task = convTaskFor(currentType);
  const v = parseFloat(buffer);
  let canonical = null;
  if (Number.isFinite(v) && v >= 0) {
    try { canonical = toCanonical(v, currentUnit, currentDrug, task, weightCtx()).value; }
    catch (e) { canonical = null; }
  }
  return {
    type: currentType,
    drugId: currentDrug,
    task,
    unit: currentUnit,
    buffer,
    value: Number.isFinite(v) ? v : null,
    canonical,
    roundOverride: currentType === 'ceTarget' ? currentRoundOverride : null,
    pushOnly: currentType === 'bolus' ? isPushOnlyBolus() : false,
  };
}

/**
 * Write a canonical value into the buffer, formatted in the current display
 * unit. Used by planning mode's ± buttons and drag handle, both of which
 * think in canonical units. Re-arms `prefilled`, matching the unit-toggle
 * convention (CLAUDE.md) — a titrated value is a proposal, so the next
 * keypress should replace it rather than append a digit to it.
 */
export function setCanonical(canonicalValue, opts = {}) {
  if (!Number.isFinite(canonicalValue) || canonicalValue < 0) return;
  try {
    const disp = fromCanonical(canonicalValue, currentUnit, currentDrug,
      convTaskFor(currentType), weightCtx());
    if (!Number.isFinite(disp)) return;
    // Precision follows the caller's titration step, not the unit's general
    // display convention — see formatValueStep. Without this a fentanyl Ce
    // drag would snap to 0.1 ng/mL, most of its clinical range in one step.
    buffer = opts.step > 0
      ? formatValueStep(disp, currentUnit, opts.step)
      : formatValue(disp, currentUnit);
    prefilled = true;
    updateDisplay();
  } catch (e) { /* leave the buffer alone on a conversion failure */ }
}

/** Notify the planning screen that the entry changed. */
function emitChange() {
  if (!onChange) return;
  try { onChange(getEntry()); }
  catch (e) { console.error('[TCI Sim] Keypad onChange failed:', e); }
}

/**
 * Move the keypad box out of its modal overlay and into `hostEl` — the
 * planning screen's entry column. The box is MOVED, never cloned: the digit
 * keys are bound once at init() by querySelectorAll, so a copy would be dead.
 */
export function attachTo(hostEl) {
  const box = document.querySelector('.modal-keypad');
  if (!box || !hostEl) return false;
  if (!keypadHome) keypadHome = box.parentElement;
  hostEl.appendChild(box);
  box.classList.add('keypad-inline');
  $('modal-keypad')?.classList.remove('open');
  return true;
}

/**
 * Put the keypad box back in its overlay.
 * @param {Object} [opts]
 * @param {boolean} [opts.reopen] - also re-show the modal (planning cancelled)
 */
export function detach({ reopen = false } = {}) {
  const box = document.querySelector('.modal-keypad');
  if (!box || !keypadHome) return;
  keypadHome.appendChild(box);
  box.classList.remove('keypad-inline');
  const overlay = $('modal-keypad');
  if (overlay) overlay.classList.toggle('open', !!reopen);
}

function updateDisplay() {
  renderDisplay();
  emitChange();
}

function renderDisplay() {
  // Main value display
  const el = $('keypad-value');
  if (el) {
    el.textContent = buffer || '0';
    el.classList.toggle('empty', !buffer);
  }

  // Estimated bolus delivery time — cleared here, populated below for bolus
  const bt = $('keypad-bolus-time');
  if (bt) bt.textContent = '';

  // Conversion preview (skip for exitCe — no unit conversion)
  const cv = $('keypad-conversion');
  if (!cv) return;
  if (currentType === 'exitCe') { cv.textContent = ''; return; }

  const v = parseFloat(buffer);
  if (isNaN(v) || v <= 0 || (!customSession && !getPatient())) { cv.textContent = ''; return; }

  try {
    const ctx = weightCtx();
    const convTask = convTaskFor(currentType);
    const canonical = toCanonical(v, currentUnit, currentDrug, convTask, ctx);

    // Show conversion to other allowed units
    const allowed = getAllowedUnits(currentDrug, convTask);
    const others = allowed.filter(u => u !== currentUnit);

    const parts = others.map(u => {
      const displayVal = fromCanonical(canonical.value, u, currentDrug, convTask, ctx);
      return `${formatValue(displayVal, u)} ${u}`;
    });

    // If current unit isn't canonical, also show canonical
    if (currentUnit !== canonical.unit && !others.includes(canonical.unit)) {
      parts.unshift(`${formatValue(canonical.value, canonical.unit)} ${canonical.unit}`);
    }

    cv.textContent = parts.length > 0 ? '= ' + parts.join(' · ') : '';

    // For bolus, show how long the dose will be delivered over (canonical = mg).
    if (currentType === 'bolus') updateBolusTime(canonical.value);
  } catch (e) {
    cv.textContent = '';
  }
}

/**
 * Populate the bolus-time line with the estimated delivery duration(s).
 * Same push-only condition as show(): no pump, or a redose threshold is set
 * → the bolus is always an IV push.
 * @param {number} doseMg - bolus dose in canonical mg
 */
function updateBolusTime(doseMg) {
  const bt = $('keypad-bolus-time');
  if (!bt) return;
  // A custom (setup-screen) session times the dose at the pump it describes.
  const pump = customSession
    ? { concentration: customSession.getConcentration?.(), bolusRateMlH: customSession.getBolusRateMlH?.() }
    : undefined;
  bt.textContent = bolusTimeText(doseMg, currentDrug, { pushOnly: isPushOnlyBolus(), pump });
}

function confirm(deliveryMode) {
  // Custom session: hand the display value + unit back to the caller.
  // An emptied buffer (or 0) confirms as "clear this entry" — the buffer
  // opened prefilled, so empty means the user deliberately cleared it.
  if (customSession) {
    const s = customSession;
    const v = parseFloat(buffer);
    close();
    s.onDone(isFinite(v) && v > 0 ? { value: v, unit: currentUnit } : null);
    return;
  }

  const v = parseFloat(buffer);
  if (isNaN(v) || v < 0) return;

  const patient = getPatient();
  if (!patient) return;

  try {
    const ctx = { weightKg: patient.weight };
    const canonical = toCanonical(v, currentUnit, currentDrug, convTaskFor(currentType), ctx);

    // Build a human-readable display string for the annotation
    let displayText = `${buffer} ${currentUnit}`;
    if (currentUnit !== canonical.unit) {
      displayText += ` (${formatValue(canonical.value, canonical.unit)} ${canonical.unit})`;
    }

    // Remember bolus dose in canonical mg for quick re-dose
    if (currentType === 'bolus') {
      try { localStorage.setItem(`tci_lastBolus_${currentDrug}`, String(canonical.value)); } catch (e) {}
    }

    // Remember rate in canonical mg/min for quick resume
    if (currentType === 'rate') {
      try { localStorage.setItem(`tci_lastRate_${currentDrug}`, String(canonical.value)); } catch (e) {}
    }

    const extras = {
      roundOverride: currentType === 'ceTarget' ? currentRoundOverride : null,
    };

    close();
    if (onConfirm) {
      onConfirm(currentType, canonical.value, displayText, deliveryMode, extras);
    }
  } catch (e) {
    console.error('[TCI Sim] Keypad confirm error:', e);
  }
}

/**
 * Set the active drug for the keypad.
 */
export function setDrug(drugId) {
  currentDrug = drugId;
}
