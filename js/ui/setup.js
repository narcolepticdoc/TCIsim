/**
 * setup.js — Setup Screen Controller
 * 
 * Handles patient demographics form: unit toggle (metric/imperial),
 * input validation, derived values display (BMI, FFM, Ce50),
 * and patient confirmation.
 * 
 * Replaces the inline calcFFM() and calcCe50() from index.html
 * with calls to the real eleveld.js functions. The inline calcCe50
 * had the wrong coefficient (-0.0517); this module uses the correct
 * value via calcEleveldParams().
 */

import {
  calcEleveldParams,
  fatFreeMass,
  MODEL_NAME as ELEVELD_MODEL_NAME,
  MODEL_DESCRIPTION as ELEVELD_MODEL_DESCRIPTION,
} from '../pk/eleveld.js';
import * as patientModal from './patient-modal.js';
import {
  MODEL_NAME as FENTANYL_MODEL_NAME,
  MODEL_DESCRIPTION as FENTANYL_MODEL_DESCRIPTION,
} from '../pk/fentanyl.js';
import {
  MODEL_NAME as KETAMINE_MODEL_NAME,
  MODEL_DESCRIPTION as KETAMINE_MODEL_DESCRIPTION,
} from '../pk/ketamine.js';
import { setPumpSettings, getPumpSettings, isPumpEnabled, isStickyPropofolConc } from '../util/constants.js';
import { getAllowedUnits, getDefaultUnit, getPrefKey, getDefaultPrefKey, getSetupDefaultUnit, getQuantStep, formatValue, formatValueEntry } from '../util/units.js';
import { loadTemplate, saveTemplate, isArmed, setArmed } from '../sync/dose-template.js';
import { loadDefaultBolus, saveDefaultBolus } from '../util/default-bolus.js';
import * as keypad from './keypad.js';

// Drugs that have a tabbed setup panel. Remifentanil has no PK model yet.
const SETUP_DRUGS = ['propofol', 'fentanyl', 'ketamine'];

// Model display metadata for the setup-screen info block, keyed by drug id.
// Imported directly from each PK module so the setup screen shows accurate
// provenance without needing a live model instance (model is only created
// on confirmPatient()).
const MODEL_INFO = {
  propofol: { name: ELEVELD_MODEL_NAME,  description: ELEVELD_MODEL_DESCRIPTION  },
  fentanyl: { name: FENTANYL_MODEL_NAME, description: FENTANYL_MODEL_DESCRIPTION },
  ketamine: { name: KETAMINE_MODEL_NAME, description: KETAMINE_MODEL_DESCRIPTION },
};

const $ = id => document.getElementById(id);

let currentUnits = 'metric';
let onConfirm = null; // callback: (patient) => void

/**
 * Initialize the setup screen.
 * @param {Object} opts
 * @param {Function} opts.onConfirm - called with patient object when confirmed
 */
export function init(opts = {}) {
  onConfirm = opts.onConfirm || null;

  // Patient Demographics modal owns numeric entry now — init it and wire
  // the summary row as its trigger.
  patientModal.init({
    onConfirm: () => { updatePreviews(); updateDerived(); updateSummary(); },
    getUnits: () => currentUnits,
    setUnits: (u) => setUnits(u),
  });
  const summaryEl = $('patient-summary-display');
  if (summaryEl) {
    summaryEl.addEventListener('click', () => patientModal.open());
    summaryEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); patientModal.open(); }
    });
  }

  // Restore saved unit preference
  restoreUnits();

  // Hidden inputs still dispatch 'input'/'change' events when the modal
  // writes to them; keep the same reactive pipeline so downstream previews /
  // derived values / summary all recompute.
  ['input-age', 'input-height', 'input-weight'].forEach(id => {
    const el = $(id);
    if (el) {
      el.addEventListener('input', () => {
        updatePreviews();
        updateDerived();
        updateSummary();
        const row = el.closest('.form-row');
        if (row) row.classList.remove('error');
      });
    }
  });

  // Select fires 'change', not 'input'
  const sexEl = $('input-sex');
  if (sexEl) {
    sexEl.addEventListener('change', () => {
      updatePreviews();
      updateDerived();
      updateSummary();
      const row = sexEl.closest('.form-row');
      if (row) row.classList.remove('error');
    });
  }

  // Wire unit toggle buttons
  const btnMetric = $('btn-metric');
  const btnImperial = $('btn-imperial');
  if (btnMetric) btnMetric.addEventListener('click', () => setUnits('metric'));
  if (btnImperial) btnImperial.addEventListener('click', () => setUnits('imperial'));

  // Wire confirm button
  const btnConfirm = $('btn-confirm');
  if (btnConfirm) btnConfirm.addEventListener('click', confirmPatient);

  // Wire drug setup tabs
  ['propofol', 'fentanyl', 'ketamine'].forEach(d => {
    const tab = $(`setup-tab-${d}`);
    if (tab) tab.addEventListener('click', () => switchDrugTab(d));
  });

  // Wire global Max Pump Rate — single control that drives all three drugs
  const maxRateEl = $('input-max-pump-rate');
  if (maxRateEl) maxRateEl.addEventListener('change', updateAllPumpDerived);

  // Wire pump settings (propofol)
  const concEl = $('input-concentration');
  const tciModeEl = $('input-tci-mode');
  const opioidEl = $('input-opioid');
  if (concEl) concEl.addEventListener('change', updatePumpDerived);
  if (opioidEl) opioidEl.addEventListener('change', () => {
    updateDerived();
  });

  // Wire pump settings (fentanyl)
  const fentConcEl = $('input-fentanyl-concentration');
  if (fentConcEl) fentConcEl.addEventListener('change', updatePumpDerivedFentanyl);

  // Wire pump settings (ketamine)
  const ketConcEl = $('input-ketamine-concentration');
  if (ketConcEl) ketConcEl.addEventListener('change', updatePumpDerivedKetamine);

  // Wire delivery-method toggles (fentanyl, ketamine — propofol is always pump)
  const fentPumpEl = $('input-fentanyl-pump');
  if (fentPumpEl) fentPumpEl.addEventListener('change', () => updatePumpToggleVisibility('fentanyl'));
  const ketPumpEl = $('input-ketamine-pump');
  if (ketPumpEl) ketPumpEl.addEventListener('change', () => updatePumpToggleVisibility('ketamine'));

  // Populate model info blocks and default-unit selectors for each drug panel
  populateModelInfo();
  populateUnitSelectors();

  // Starting-dose template editor (per-drug bolus/rate + arming checkbox)
  initTemplateControls();
  initDefaultBolusControls();

  // Wire the "round in display units" checkbox + per-drug rounding-note line
  populateRoundingControls();

  // Restore saved pump settings
  restorePumpSettingsUI();
  updateAllPumpDerived();

  // Set initial visibility of pump-dependent rows
  updatePumpToggleVisibility('fentanyl');
  updatePumpToggleVisibility('ketamine');
}

// ---- Model info block ----

function populateModelInfo() {
  for (const drugId of SETUP_DRUGS) {
    const info = MODEL_INFO[drugId];
    if (!info) continue;
    const nameEl = $(`model-info-name-${drugId}`);
    const descEl = $(`model-info-desc-${drugId}`);
    if (nameEl) nameEl.textContent = info.name;
    if (descEl) descEl.textContent = info.description;
  }
}

// ---- Default unit selectors ----

/**
 * Build the bolus/rate unit <select> options for each drug panel and
 * preselect the saved preference (or the hardcoded default).
 *
 * Reads from the persistent setup *default* keys (`getSetupDefaultUnit`),
 * which are separate from the working keys that drug-panel.js and the keypad
 * mutate at runtime. This keeps mid-case unit swaps from overwriting the
 * setup default; New Case reseeds the working key from the default.
 */
function populateUnitSelectors() {
  for (const drugId of SETUP_DRUGS) {
    for (const task of ['bolus', 'rate']) {
      const sel = $(`input-${drugId}-${task}-unit`);
      if (!sel) continue;

      const allowed = getAllowedUnits(drugId, task) || [];
      sel.innerHTML = '';
      for (const unit of allowed) {
        const opt = document.createElement('option');
        opt.value = unit;
        opt.textContent = unit;
        sel.appendChild(opt);
      }

      // Preselect from the persistent setup *default* key (not the working
      // in-case key), falling back to the static default. Keeping these
      // separate means a mid-case unit swap never overwrites the setup default.
      const current = getSetupDefaultUnit(drugId, task);
      if (current && allowed.includes(current)) sel.value = current;
    }
  }
}

// ---- Starting-dose template ----

/**
 * Wire the per-drug "Starting bolus / Starting infusion" inputs and the
 * "Give starting doses on Start" arming checkbox. The fields live in a section
 * below the checkbox and are hidden until it's checked. The template persists
 * to localStorage on every edit (dose-template.js); app.js queues it as
 * pre-start events when the patient is confirmed.
 */
function initTemplateControls() {
  for (const drugId of SETUP_DRUGS) {
    for (const task of ['bolus', 'rate']) {
      const btn = $(`btn-${drugId}-start-${task}`);
      if (!btn) continue;
      btn.addEventListener('click', () => openTemplateKeypad(drugId, task));
    }
  }

  const chk = $('chk-start-doses');
  if (chk) {
    chk.checked = isArmed();
    chk.addEventListener('change', () => {
      setArmed(chk.checked);
      updateStartDosesVisibility();
    });
  }

  refreshTemplateInputs();
}

/** The setup <select> holding each drug's concentration (mg/mL). */
const SETUP_CONC_INPUT = {
  propofol: 'input-concentration',
  fentanyl: 'input-fentanyl-concentration',
  ketamine: 'input-ketamine-concentration',
};

/** The setup <select> holding each optional pump's on/off ('true'/'false'). */
const SETUP_PUMP_INPUT = {
  fentanyl: 'input-fentanyl-pump',
  ketamine: 'input-ketamine-pump',
};

/** Pump on for this drug as set on this screen (propofol always is). */
function setupPumpEnabled(drugId) {
  const el = $(SETUP_PUMP_INPUT[drugId]);
  return el ? el.value === 'true' : isPumpEnabled(drugId);
}

/**
 * Open the shared keypad in a one-shot custom session for a starting-dose
 * entry — same entry surface as everywhere else in the app (no iOS keyboard,
 * no native selects). The keypad's unit toggle converts the typed value and
 * the entry keeps its own {value, unit}; working unit-pref keys are untouched.
 */
function openTemplateKeypad(drugId, task) {
  const entry = loadTemplate().drugs[drugId]?.[task] || null;
  const drugName = drugId.charAt(0).toUpperCase() + drugId.slice(1);
  keypad.showCustom({
    drugId,
    task,
    title: `${drugName} starting ${task === 'bolus' ? 'bolus' : 'infusion'}`,
    value: entry ? entry.value : null,
    unit: entry ? entry.unit : getSetupDefaultUnit(drugId, task),
    // Per-kg previews use the live (unconfirmed) setup weight when present,
    // and mL conversions the concentration selected here — not the live pump
    // setting, which still holds the previous case's until Confirm.
    getWeightKg: () => parseFloat($('input-weight')?.value) || 70,
    getConcentration: () => parseFloat($(SETUP_CONC_INPUT[drugId])?.value) || undefined,
    // Likewise push-or-pump and delivery time: this screen's pump toggle and
    // Max Pump Rate, not the previous case's live settings.
    isPumpEnabled: () => setupPumpEnabled(drugId),
    getBolusRateMlH: getGlobalPumpRateMlH,
    onDone: (d) => saveTemplateEntry(drugId, task, d),
  });
}

/** Set or clear one starting-dose entry, persist, and repaint. */
function saveTemplateEntry(drugId, task, entryOrNull) {
  const template = loadTemplate();
  const drugs = { ...template.drugs };
  const entry = { ...(drugs[drugId] || {}) };
  if (entryOrNull) entry[task] = entryOrNull;
  else delete entry[task];
  if (entry.bolus || entry.rate) drugs[drugId] = entry;
  else delete drugs[drugId];
  saveTemplate({ v: 1, updatedAt: Date.now(), drugs });
  refreshTemplateInputs();
}

/** Show the starting-dose fields only when the arming checkbox is checked. */
function updateStartDosesVisibility() {
  const fields = $('start-doses-fields');
  if (fields) fields.hidden = !$('chk-start-doses')?.checked;
}

/**
 * Repaint the starting-dose buttons from the persisted template. Exported so
 * app.js can refresh after a cloud template pull. Empty entries show an
 * em-dash placeholder; set entries show "value unit".
 */
export function refreshTemplateInputs() {
  const template = loadTemplate();
  for (const drugId of SETUP_DRUGS) {
    const entry = template.drugs[drugId] || {};
    for (const task of ['bolus', 'rate']) {
      const btn = $(`btn-${drugId}-start-${task}`);
      if (!btn) continue;
      const d = entry[task];
      btn.textContent = d ? `${formatValue(d.value, d.unit)} ${d.unit}` : '—';
      btn.classList.toggle('empty', !d);
    }
  }
  const chk = $('chk-start-doses');
  if (chk) chk.checked = isArmed();
  updateStartDosesVisibility();
}

// ---- Default bolus (Bolus keypad prefill) ----

/**
 * Wire each drug panel's "Default bolus" button. It opens the shared keypad in
 * a custom session, the same way the starting-dose buttons do. The entry keeps
 * its own {value, unit} (so mg/kg scales with the patient) and persists at
 * once (util/default-bolus.js). In a case, the Bolus keypad offers it until a
 * bolus has been given from the keypad.
 */
function initDefaultBolusControls() {
  for (const drugId of SETUP_DRUGS) {
    const btn = $(`btn-${drugId}-default-bolus`);
    if (btn) btn.addEventListener('click', () => openDefaultBolusKeypad(drugId));
  }
  refreshDefaultBolusInputs();
}

function openDefaultBolusKeypad(drugId) {
  const entry = loadDefaultBolus(drugId);
  const drugName = drugId.charAt(0).toUpperCase() + drugId.slice(1);
  // A new entry starts in the unit picked on this screen, saved or not.
  const unitSel = $(`input-${drugId}-bolus-unit`)?.value;
  keypad.showCustom({
    drugId,
    task: 'bolus',
    title: `${drugName} default bolus`,
    value: entry ? entry.value : null,
    unit: entry ? entry.unit : (unitSel || getSetupDefaultUnit(drugId, 'bolus')),
    // Same previews as a starting dose: this screen's weight, concentration,
    // pump toggle and Max Pump Rate, not the previous case's live settings.
    getWeightKg: () => parseFloat($('input-weight')?.value) || 70,
    getConcentration: () => parseFloat($(SETUP_CONC_INPUT[drugId])?.value) || undefined,
    isPumpEnabled: () => setupPumpEnabled(drugId),
    getBolusRateMlH: getGlobalPumpRateMlH,
    onDone: (d) => { saveDefaultBolus(drugId, d); refreshDefaultBolusInputs(); },
  });
}

/**
 * Repaint the default-bolus buttons: "value unit", or an em-dash when unset.
 * formatValueEntry, not formatValue: this shows the setting itself, and
 * formatValue's per-unit cap would show a 0.25 mcg/kg fentanyl default as 0.3.
 */
export function refreshDefaultBolusInputs() {
  for (const drugId of SETUP_DRUGS) {
    const btn = $(`btn-${drugId}-default-bolus`);
    if (!btn) continue;
    const d = loadDefaultBolus(drugId);
    btn.textContent = d
      ? `${formatValueEntry(d.value, d.unit, getQuantStep(drugId, 'bolus', d.unit))} ${d.unit}`
      : '—';
    btn.classList.toggle('empty', !d);
  }
}

// ---- Round TCI plan in display units (opt-in) ----

/**
 * Wire the "round in display units" checkbox and the per-drug rounding-note
 * lines. The checkbox state is persisted under `tci-pref-quantizeInDisplay`,
 * which simulation.js reads via getQuantizeConfig() on every plan call.
 *
 * The rounding-note under each drug's unit selectors updates live whenever
 * the user changes a unit selector or toggles the checkbox, so the clinician
 * can see exactly what grid the planner is going to use.
 */
function populateRoundingControls() {
  const cb = $('input-round-in-display');

  // Restore saved checkbox state
  if (cb) {
    try {
      const saved = localStorage.getItem('tci-pref-quantizeInDisplay');
      cb.checked = saved === 'true';
    } catch (e) {}

    cb.addEventListener('change', () => {
      try {
        localStorage.setItem('tci-pref-quantizeInDisplay',
          cb.checked ? 'true' : 'false');
      } catch (e) {}
      updateAllRoundingNotes();
    });
  }

  // Listen on every unit selector so the note reflects the current selection
  for (const drugId of SETUP_DRUGS) {
    for (const task of ['bolus', 'rate']) {
      const sel = $(`input-${drugId}-${task}-unit`);
      if (sel) sel.addEventListener('change', () => updateRoundingNote(drugId));
    }
  }

  updateAllRoundingNotes();
}

function updateAllRoundingNotes() {
  for (const drugId of SETUP_DRUGS) updateRoundingNote(drugId);
}

/**
 * Write the rounding-note line for a single drug. Shows the current grid
 * (e.g., "bolus → nearest 10 mcg/kg, rate → nearest 1 mL/h") when the
 * checkbox is on, or an off-state hint explaining how to enable it.
 */
function updateRoundingNote(drugId) {
  const note = $(`rounding-note-${drugId}`);
  if (!note) return;

  const cb = $('input-round-in-display');
  const enabled = !!(cb && cb.checked);
  note.classList.toggle('active', enabled);

  if (!enabled) {
    note.textContent =
      'Planner rounds in engine-canonical units (mg / mg/min). ' +
      'Enable "Round TCI plan in display units" to align with your selected units.';
    return;
  }

  const bolusSel = $(`input-${drugId}-bolus-unit`);
  const rateSel  = $(`input-${drugId}-rate-unit`);
  const bolusUnit = bolusSel?.value || getDefaultUnit(drugId, 'bolus');
  const rateUnit  = rateSel?.value  || getDefaultUnit(drugId, 'rate');
  const bolusStep = getQuantStep(drugId, 'bolus', bolusUnit);
  const rateStep  = getQuantStep(drugId, 'rate',  rateUnit);

  const bolusPart = bolusStep != null
    ? `bolus → nearest ${formatStep(bolusStep)} ${bolusUnit}`
    : `bolus → ${bolusUnit} (no rounding)`;
  const ratePart = rateStep != null
    ? `rate → nearest ${formatStep(rateStep)} ${rateUnit}`
    : `rate → ${rateUnit} (no rounding)`;

  note.textContent = `Plan rounds to: ${bolusPart}, ${ratePart}`;
}

/** Strip trailing zeros from a step size (0.10 → 0.1, 1 → 1, 0.25 → 0.25). */
function formatStep(step) {
  return Number.isInteger(step) ? String(step) : String(parseFloat(step.toFixed(4)));
}

// ---- Units ----

function setUnits(u) {
  const prev = currentUnits;
  currentUnits = u;
  try { localStorage.setItem('tci-sim-units', u); } catch (e) {}

  $('btn-metric').classList.toggle('active', u === 'metric');
  $('btn-imperial').classList.toggle('active', u === 'imperial');

  if (u === 'imperial') {
    $('hint-height').textContent = '(inches)';
    $('hint-weight').textContent = '(lbs)';
    $('input-height').placeholder = '67';
    $('input-weight').placeholder = '154';
  } else {
    $('hint-height').textContent = '(cm)';
    $('hint-weight').textContent = '(kg)';
    $('input-height').placeholder = '170';
    $('input-weight').placeholder = '70';
  }

  // Convert height / weight between systems on unit change. Skip on initial
  // restore (prev === u) and leave blank values alone.
  if (prev && prev !== u) {
    const hEl = $('input-height');
    const wEl = $('input-weight');
    const hStr = (hEl?.value || '').trim();
    const wStr = (wEl?.value || '').trim();
    if (hStr) hEl.value = _convertLength(hStr, prev, u);
    if (wStr) wEl.value = _convertWeight(wStr, prev, u);
  }
  updatePreviews();
  updateDerived();
  updateSummary();
  // Keep the Patient modal's internal state (labels, buffers) in sync if it's open.
  patientModal.onUnitsChanged();
}

function restoreUnits() {
  try {
    const s = localStorage.getItem('tci-sim-units');
    if (s === 'imperial' || s === 'metric') { setUnits(s); return; }
  } catch (e) {}
  setUnits('metric');
}

export function getUnits() { return currentUnits; }

// ---- Unit conversion helpers (exported for patient-modal.js) ----

/** Convert a length display value between 'metric' (cm) and 'imperial' (in). */
export function _convertLength(valStr, from, to) {
  const v = parseFloat(valStr);
  if (isNaN(v)) return valStr;
  if (from === to) return valStr;
  const cm  = from === 'imperial' ? v * 2.54 : v;
  const out = to === 'imperial'   ? cm / 2.54 : cm;
  return String(Math.round(out * 10) / 10);
}

/** Convert a weight display value between 'metric' (kg) and 'imperial' (lbs). */
export function _convertWeight(valStr, from, to) {
  const v = parseFloat(valStr);
  if (isNaN(v)) return valStr;
  if (from === to) return valStr;
  const kg  = from === 'imperial' ? v * 0.453592 : v;
  const out = to === 'imperial'   ? kg / 0.453592 : kg;
  return String(Math.round(out * 10) / 10);
}

// ---- Unit conversion ----

function getHeightCm() {
  const r = parseFloat($('input-height').value);
  return isNaN(r) ? NaN : currentUnits === 'imperial' ? r * 2.54 : r;
}

function getWeightKg() {
  const r = parseFloat($('input-weight').value);
  return isNaN(r) ? NaN : currentUnits === 'imperial' ? r * 0.453592 : r;
}

// ---- Summary row (clickable row on the setup screen that opens the modal) ----

/**
 * Read the hidden inputs + current units and render the compact summary.
 * Shows the placeholder when anything's missing.
 */
function updateSummary() {
  const placeholder = $('patient-summary-placeholder') ||
    document.querySelector('#patient-summary-display .patient-summary-placeholder');
  const text = $('patient-summary-text');
  if (!placeholder || !text) return;

  const age = ($('input-age')?.value || '').trim();
  const sex = ($('input-sex')?.value || '').trim();
  const h   = ($('input-height')?.value || '').trim();
  const w   = ($('input-weight')?.value || '').trim();
  if (!age || !sex || !h || !w) {
    placeholder.hidden = false;
    text.hidden = true;
    text.textContent = '';
    return;
  }
  const hUnit = currentUnits === 'imperial' ? 'in' : 'cm';
  const wUnit = currentUnits === 'imperial' ? 'lbs' : 'kg';
  const sexLbl = sex === 'male' ? 'M' : 'F';
  text.textContent = `${age}y · ${sexLbl} · ${h} ${hUnit} · ${w} ${wUnit}`;
  text.hidden = false;
  placeholder.hidden = true;
}

// ---- Metric previews (shown when imperial units selected) ----

function updatePreviews() {
  const hp = $('preview-height'), wp = $('preview-weight');
  if (currentUnits === 'imperial') {
    const h = getHeightCm(), w = getWeightKg();
    if (!isNaN(h) && h > 0) {
      hp.textContent = `→ ${h.toFixed(1)} cm`;
      hp.classList.remove('hidden');
    } else hp.classList.add('hidden');
    if (!isNaN(w) && w > 0) {
      wp.textContent = `→ ${w.toFixed(1)} kg`;
      wp.classList.remove('hidden');
    } else wp.classList.add('hidden');
  } else {
    hp.classList.add('hidden');
    wp.classList.add('hidden');
  }
}

// ---- Derived values (BMI, FFM, Ce50) ----

function updateDerived() {
  try {
    const a = parseInt($('input-age').value);
    const s = $('input-sex').value;
    const h = getHeightCm();
    const w = getWeightKg();

    if (!isNaN(a) && a > 0 && s && !isNaN(h) && h > 30 && !isNaN(w) && w > 0) {
      const male = s === 'male';
      const bmi = w / Math.pow(h / 100, 2);
      const ffm = fatFreeMass(w, h, a, male);

      // Use the real Eleveld params to get Ce50 (not the old inline formula)
      const opioidEl = $('input-opioid');
      const opioid = opioidEl ? opioidEl.value === 'true' : false;
      const params = calcEleveldParams({ age: a, weight: w, height: h, male, opioid });

      $('derived-bmi').textContent = bmi.toFixed(1);
      $('derived-ffm').textContent = ffm.toFixed(1) + ' kg';
      $('derived-ce50').textContent = params.Ce50.toFixed(2) + ' μg/mL';
      $('derived-bar').style.display = 'flex';
    } else {
      $('derived-bar').style.display = 'none';
    }
  } catch (err) {
    console.error('[TCI Sim] updateDerived error:', err);
    $('derived-bar').style.display = 'none';
  }
}

// ---- Validation ----

function validate() {
  let ok = true;

  const a = parseInt($('input-age').value);
  if (isNaN(a) || a < 1 || a > 100) {
    $('err-age').textContent = $('input-age').value !== '' ? '1–100' : '';
    $('row-age').classList.toggle('error', $('input-age').value !== '');
    ok = false;
  } else {
    $('err-age').textContent = '';
    $('row-age').classList.remove('error');
  }

  if (!$('input-sex').value) ok = false;

  const h = getHeightCm();
  if (isNaN(h) || h < 30 || h > 250) {
    if ($('input-height').value !== '') {
      $('err-height').textContent = 'Valid height required';
      $('row-height').classList.add('error');
    }
    ok = false;
  } else {
    $('err-height').textContent = '';
    $('row-height').classList.remove('error');
  }

  const w = getWeightKg();
  if (isNaN(w) || w < 0.5 || w > 300) {
    if ($('input-weight').value !== '') {
      $('err-weight').textContent = 'Valid weight required';
      $('row-weight').classList.add('error');
    }
    ok = false;
  } else {
    $('err-weight').textContent = '';
    $('row-weight').classList.remove('error');
  }

  return ok;
}

// ---- Confirm ----

function confirmPatient() {
  try {
    if (!validate()) return;

    const opioidEl = $('input-opioid');
    const patient = {
      age: parseInt($('input-age').value),
      weight: Math.round(getWeightKg() * 10) / 10,
      height: Math.round(getHeightCm() * 10) / 10,
      male: $('input-sex').value === 'male',
      opioid: opioidEl ? opioidEl.value === 'true' : false,
    };

    // Apply pump settings before confirming
    applyPumpSettings();

    if (onConfirm) onConfirm(patient);
  } catch (err) {
    console.error('[TCI Sim] confirmPatient error:', err);
  }
}

// ---- Pump settings ----

function applyPumpSettings() {
  const concEl = $('input-concentration');
  const maxRateEl = $('input-max-pump-rate');
  const tciModeEl = $('input-tci-mode');
  const opioidEl = $('input-opioid');
  if (!concEl || !maxRateEl) return;

  const concentration = parseFloat(concEl.value) || 10;
  const bolusRateMlH = parseFloat(maxRateEl.value) || 750;

  setPumpSettings('propofol', { concentration, bolusRateMlH });

  // Fentanyl settings — same global rate, per-drug concentration + pump toggle
  const fentConcEl = $('input-fentanyl-concentration');
  const fentPumpEl = $('input-fentanyl-pump');
  if (fentConcEl) {
    const fConc = parseFloat(fentConcEl.value) || 0.05;
    const fPump = fentPumpEl ? fentPumpEl.value === 'true' : false;
    setPumpSettings('fentanyl', { concentration: fConc, bolusRateMlH, pumpEnabled: fPump });
    try {
      localStorage.setItem('tci-pump-concentration-fentanyl', String(fConc));
      localStorage.setItem('tci-pump-enabled-fentanyl', String(fPump));
    } catch (e) {}
  }

  // Ketamine settings — same global rate, per-drug concentration + pump toggle
  const ketConcEl = $('input-ketamine-concentration');
  const ketPumpEl = $('input-ketamine-pump');
  if (ketConcEl) {
    const kConc = parseFloat(ketConcEl.value) || 10;
    const kPump = ketPumpEl ? ketPumpEl.value === 'true' : false;
    setPumpSettings('ketamine', { concentration: kConc, bolusRateMlH, pumpEnabled: kPump });
    try {
      localStorage.setItem('tci-pump-concentration-ketamine', String(kConc));
      localStorage.setItem('tci-pump-enabled-ketamine', String(kPump));
    } catch (e) {}
  }

  // Save propofol concentration + global pump rate + mode/opioid to localStorage.
  // Nonstandard concentrations (e.g. 8.33) are still applied to the live case
  // above and saved with the case, but are NOT persisted as the setup default —
  // the last standard value stays the default so it must be re-entered.
  try {
    if (isStickyPropofolConc(concentration)) {
      localStorage.setItem('tci-pump-concentration', String(concentration));
    }
    localStorage.setItem('tci-pump-max-rate', String(bolusRateMlH));
    if (tciModeEl) localStorage.setItem('tci-mode', tciModeEl.value);
    if (opioidEl) localStorage.setItem('tci-opioid', opioidEl.value);
  } catch (e) {}

  // Persist unit selections to BOTH the setup *default* key and the working
  // in-case key. The default key is what the setup screen reloads next case;
  // writing the working key too means this selection takes effect immediately
  // for the case about to start. Skip silently on invalid values so the
  // existing preference survives.
  for (const drugId of SETUP_DRUGS) {
    for (const task of ['bolus', 'rate']) {
      const el = $(`input-${drugId}-${task}-unit`);
      if (!el || !el.value) continue;
      const allowed = getAllowedUnits(drugId, task) || [];
      if (!allowed.includes(el.value)) continue;
      const workKey = getPrefKey(drugId, task);
      const defKey = getDefaultPrefKey(drugId, task);
      try {
        if (workKey) localStorage.setItem(workKey, el.value);
        if (defKey) localStorage.setItem(defKey, el.value);
      } catch (e) {}
    }
  }

  // Persist "round TCI plan in display units" opt-in (redundant with the
  // change listener in populateRoundingControls, but mirrors the existing
  // on-confirm pattern for the other unit preferences).
  const roundEl = $('input-round-in-display');
  if (roundEl) {
    try {
      localStorage.setItem('tci-pref-quantizeInDisplay',
        roundEl.checked ? 'true' : 'false');
    } catch (e) {}
  }
}

function restorePumpSettingsUI() {
  try {
    const savedConc = localStorage.getItem('tci-pump-concentration');
    // Read the new global key first, falling back to the legacy per-propofol
    // `tci-pump-rate` key for one-shot silent migration from pre-0.5.19.1.
    const savedRate = localStorage.getItem('tci-pump-max-rate')
                   ?? localStorage.getItem('tci-pump-rate');
    const savedMode = localStorage.getItem('tci-mode');
    const savedOpioid = localStorage.getItem('tci-opioid');

    // Never populate the setup screen with a nonstandard concentration (e.g. a
    // stale 8.33 persisted by an older build) — fall back to the standard default.
    if (savedConc && isStickyPropofolConc(savedConc)) {
      const el = $('input-concentration'); if (el) el.value = savedConc;
    }
    if (savedRate) { const el = $('input-max-pump-rate'); if (el) el.value = savedRate; }
    // Planner mode: production is fixed to cet-emulation (the select's default).
    // Honour a saved mode only when the dev picker is unlocked; otherwise any
    // legacy saved value (stepped / cet / cet-conservative from an older build)
    // is ignored so existing users migrate to cet-emulation.
    if (savedMode && devPlannersEnabled()) {
      const el = $('input-tci-mode'); if (el) el.value = savedMode;
    }
    const modeRow = $('row-tci-mode');
    if (modeRow) modeRow.hidden = !devPlannersEnabled();
    if (savedOpioid) { const el = $('input-opioid'); if (el) el.value = savedOpioid; }
  } catch (e) {}

  // Restore fentanyl concentration + pump toggle
  try {
    const fc = localStorage.getItem('tci-pump-concentration-fentanyl');
    if (fc) { const el = $('input-fentanyl-concentration'); if (el) el.value = fc; }
    const fp = localStorage.getItem('tci-pump-enabled-fentanyl');
    if (fp != null) { const el = $('input-fentanyl-pump'); if (el) el.value = fp; }
  } catch (e) {}

  // Restore ketamine concentration + pump toggle
  try {
    const kc = localStorage.getItem('tci-pump-concentration-ketamine');
    if (kc) { const el = $('input-ketamine-concentration'); if (el) el.value = kc; }
    const kp = localStorage.getItem('tci-pump-enabled-ketamine');
    if (kp != null) { const el = $('input-ketamine-pump'); if (el) el.value = kp; }
  } catch (e) {}
}

// ---- Drug setup tab switching ----

function switchDrugTab(drugId) {
  document.querySelectorAll('.drug-setup-tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.drug-setup-panel').forEach(p => p.classList.remove('active'));
  $(`setup-tab-${drugId}`)?.classList.add('active');
  $(`setup-panel-${drugId}`)?.classList.add('active');
}

// ---- Pump toggle visibility ----

/**
 * Show/hide pump-dependent rows in a drug's setup panel.
 * When pump is off, hide: rate unit selector, pump-derived display.
 * Concentration and bolus unit remain visible (needed for mL calculations).
 */
function updatePumpToggleVisibility(drugId) {
  const toggleEl = $(`input-${drugId}-pump`);
  if (!toggleEl) return;
  const pumpOn = toggleEl.value === 'true';

  const rateRow = $(`row-${drugId}-rate-unit`);
  const startRateRow = $(`row-${drugId}-start-rate`);
  const derived = $(`pump-derived-${drugId}`);

  if (rateRow) rateRow.style.display = pumpOn ? '' : 'none';
  if (startRateRow) startRateRow.style.display = pumpOn ? '' : 'none';
  if (derived) derived.style.display = pumpOn ? '' : 'none';
}

// ---- Pump derived displays ----

/**
 * Read the shared global Max Pump Rate in mL/h. Falls back to 750 if the
 * element is missing or unparseable.
 */
function getGlobalPumpRateMlH() {
  return parseFloat($('input-max-pump-rate')?.value) || 750;
}

function updatePumpDerived() {
  const el = $('pump-derived');
  if (!el) return;

  const conc = parseFloat($('input-concentration')?.value) || 10;
  const rateMlH = getGlobalPumpRateMlH();

  const bolusRateMgMin = rateMlH * conc / 60;

  el.textContent = `Max bolus rate: ${bolusRateMgMin.toFixed(1)} mg/min`;
}

function updatePumpDerivedFentanyl() {
  const el = $('pump-derived-fentanyl');
  if (!el) return;
  const conc = parseFloat($('input-fentanyl-concentration')?.value) || 0.05;
  const rateMlH = getGlobalPumpRateMlH();
  const bolusRateMcgMin = rateMlH * conc * 1000 / 60; // convert mg→mcg for display
  el.textContent = `Max bolus rate: ${bolusRateMcgMin.toFixed(1)} mcg/min`;
}

function updatePumpDerivedKetamine() {
  const el = $('pump-derived-ketamine');
  if (!el) return;
  const conc = parseFloat($('input-ketamine-concentration')?.value) || 10;
  const rateMlH = getGlobalPumpRateMlH();
  const bolusRateMgMin = rateMlH * conc / 60;
  el.textContent = `Max bolus rate: ${bolusRateMgMin.toFixed(1)} mg/min`;
}

/**
 * Refresh all three drug panels' pump-derived lines. Called when the
 * global Max Pump Rate changes — every drug's max bolus rate depends on it.
 */
function updateAllPumpDerived() {
  updatePumpDerived();
  updatePumpDerivedFentanyl();
  updatePumpDerivedKetamine();
}

/**
 * Current global max pump rate (mL/h) — the single bolus/infusion delivery rate
 * shared across all pumped drugs. Reads the effective propofol pump setting.
 */
export function getGlobalMaxPumpRate() {
  return getPumpSettings('propofol').bolusRateMlH;
}

/**
 * Set the global max pump rate (mL/h) for every drug, persist it, and keep the
 * setup-screen control + derived displays in sync. Safe to call mid-case — it
 * updates runtime pump settings (and the derived mg/min max), so subsequent TCI
 * plans and bolus deliveries use the new rate; already-delivered events are
 * unaffected.
 */
export function setGlobalMaxPumpRate(mlh) {
  const rate = parseFloat(mlh);
  if (!isFinite(rate) || rate <= 0) return;
  for (const drugId of SETUP_DRUGS) {
    setPumpSettings(drugId, { bolusRateMlH: rate });
  }
  try { localStorage.setItem('tci-pump-max-rate', String(rate)); } catch (e) {}
  // Keep the setup-screen select in lockstep so a later Confirm doesn't revert it.
  const setupEl = $('input-max-pump-rate');
  if (setupEl && setupEl.value !== String(rate)) setupEl.value = String(rate);
  updateAllPumpDerived();
}

/**
 * Get the currently selected TCI planning mode.
 * @returns {string} 'cet-emulation' (production) | 'stepped' | 'cet' |
 *          'cet-conservative' (dev only)
 */
export function getTciMode() {
  const el = $('input-tci-mode');
  return el ? el.value : 'cet-emulation';
}

/**
 * True when the developer planner picker is unlocked
 * (localStorage['tci-dev-planners'] === 'true'). Users always get
 * cet-emulation; a developer can set this flag in the console + reload to
 * reveal the picker and select a legacy planner for testing.
 */
function devPlannersEnabled() {
  try { return localStorage.getItem('tci-dev-planners') === 'true'; }
  catch (e) { return false; }
}

/**
 * Reset the setup form to default state.
 */
export function reset() {
  $('input-age').value = '';
  $('input-sex').value = '';
  $('input-height').value = '';
  $('input-weight').value = '';
  $('derived-bar').style.display = 'none';
  ['row-age', 'row-height', 'row-weight'].forEach(id => {
    $(id).classList.remove('error');
  });
  ['err-age', 'err-height', 'err-weight'].forEach(id => {
    $(id).textContent = '';
  });
  // Re-seed the pump/unit selectors from persisted settings so a New Case
  // reflects the setup defaults rather than the previous case's DOM state:
  // the concentration select drops any nonstandard value (e.g. 8.33) back to
  // the standard default, and the unit selects re-read the setup-default keys.
  populateUnitSelectors();
  restorePumpSettingsUI();
  updateAllPumpDerived();
  updatePreviews();
  updateSummary();
}
