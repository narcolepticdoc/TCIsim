/**
 * app.js — Application Entry Point
 *
 * Creates the simulation model, initializes UI modules, manages
 * screen navigation. Sub-modules under js/app/ handle:
 *   settings-ui.js  — Settings modal DOM wiring
 *   tci-modal.js    — TCI delay + first-step countdown modals
 *   session.js      — Case save / restore / new case
 *   chart-bridge.js — Chart refresh, effect overlay, per-frame updates
 */

import { createModel, NO_TCI_DRUGS } from './sim/simulation.js';
import * as setup from './ui/setup.js';
import * as timer from './ui/timer.js';
import * as controls from './ui/controls.js';
import * as keypad from './ui/keypad.js';
import * as mode from './ui/mode.js';
import * as drugPanel from './ui/drug-panel.js';
import * as history from './ui/history.js';
import * as nextUp from './ui/next-up.js';
import * as caseTotals from './ui/case-totals.js';
import * as eventEditor from './ui/event-editor.js';
import * as reconcileModal from './ui/reconcile-modal.js';
import * as pumpSync from './ui/pump-sync.js';
import { createChart } from './ui/chart.js';
import { bolusDeliveryMinutes, APP_VERSION, DRUG_IDS, DRUG_DEFS, isPumpEnabled, getPumpSettings } from './util/constants.js';
import { hexToRgba } from './util/color.js';
import { getQuantizeConfig, getWorkingUnit, fromCanonical, formatValue } from './util/units.js';
import { findRedoseBolus } from './sim/redose.js';
import { redoseThresholdBlock, redoseThresholdFixes, REDOSE_BLOCK_NOTE } from './sim/redose-threshold.js';
import { awaitingStop, pauseAwaitingBolusEnd } from './sim/case-stats.js';
import * as persist from './ui/persist.js';
import * as settings from './ui/settings.js';
import { caseTimeFormatFor } from './ui/time-picker.js';
import { initSettingsUI } from './app/settings-ui.js';
import { createTciModal } from './app/tci-modal.js';
import { createSession, resetCaseCarryOver } from './app/session.js';
import { initPortraitLayout, syncPortraitLayout } from './app/portrait-layout.js';
import { createChartBridge } from './app/chart-bridge.js';
import { createPlanning } from './app/planning.js';
import { initCompartmentViz } from './ui/compartment-viz.js';
import { _writeHidden } from './ui/patient-modal.js';
import * as patientSync from './sync/patient-sync.js';
import * as cloudSync from './sync/cloud-sync.js';
import * as doseTemplate from './sync/dose-template.js';
import './app/sw-register.js';

const $ = id => document.getElementById(id);

// ---- Application State ----
let model = null;
let confirmedPatient = null;
let selectedDrug = 'propofol';
let chart = null;
const preStartClock = {}; // { [drugId]: minutes } — per-drug so multi-drug events can overlap
function getPreStartClock(drugId) { return preStartClock[drugId] || 0; }
function advancePreStartClock(drugId, by) { preStartClock[drugId] = (preStartClock[drugId] || 0) + by; }
let annotations = []; // notations: mode transitions, editorial actions
let _annotSeq = 0;     // monotonic id source for notations (stable across a session)

// Controllers — created in boot()
let tciModal = null;
let session = null;
let chartBridge = null;
let compartmentViz = null;
let planning = null;

/**
 * Time a new entry lands at: the running clock, or this drug's own pre-start
 * clock while the case hasn't started. Shared by the keypad's onConfirm and
 * by planning mode, so a projection is anchored where the commit will land.
 */
function entryTime(drugId) {
  return controls.isCaseStarted() ? timer.getElapsedMinutes() : getPreStartClock(drugId);
}

/**
 * Decide how a bolus is actually delivered.
 *
 * No pump means IV push. So does a redose threshold: it is an intermittent-
 * bolus setting, which a drug running TCI or a rate cannot hold
 * (sim/redose-threshold.js), so a threshold always means intermittent dosing.
 *
 * onConfirm and planning mode both call this, so the projected curve and the
 * committed one can never disagree about the delivery duration.
 */
function resolveBolusDeliveryMode(drugId, requested) {
  if (!isPumpEnabled(drugId)) return 'push';
  if (mode.getIntermittentThreshold(drugId) > 0) return 'push';
  return requested || 'pump';
}

/**
 * Why `drugId` cannot hold a redose threshold right now — it runs TCI, or a
 * rate is running or scheduled — or null if it can. See sim/redose-threshold.js.
 * Judged where a new entry for the drug would land (its own pre-start clock
 * before Start), the same time the keypad commits at.
 */
function redoseBlock(drugId) {
  if (!model) return null;
  return redoseThresholdBlock(mode.get(drugId), model.getEvents(drugId), entryTime(drugId));
}

/**
 * What the pump button does now: 'pause' while the drug is being given or has
 * delivery queued (the guard Stop Pump always had), 'stop' once the pump sits
 * paused with its infusion still open (sim/case-stats.js awaitingStop), else
 * null. The click (onPumpPause) and the label (mode.js) both read this, so the
 * button always does what it says.
 */
function pumpButtonAction(drugId) {
  if (!model || !isPumpEnabled(drugId)) return null;
  const t = timer.getElapsedMinutes();
  const list = model.getEventList();
  const deliveryMinutes = evt => list.getBolusDelivery(evt).duration;
  // A Pause pressed mid-bolus waits for the bolus to finish: nothing to press
  // until it lands, and then Stop is offered.
  if (pauseAwaitingBolusEnd(model.getEvents(drugId), t, deliveryMinutes)) return null;
  // Probe current rate and any events queued in the future. During a case
  // replay (current time set into the past) the user may sit on a momentary
  // rate=0 gap with rate-resume / bolus events scheduled ahead — Pause must
  // still fire there to cancel them.
  let conc = null;
  let hasFuture = false;
  try {
    conc = model.getConcentrationsAt(drugId, t);
    hasFuture = model.getEvents(drugId).some(e => e.time > t + 0.0001);
  } catch (e) {}
  // Idle only when the rate is 0, TCI is off and nothing is queued ahead.
  if (!(conc && conc.rate === 0 && mode.get(drugId) !== 'tci' && !hasFuture)) return 'pause';
  return awaitingStop(model.getEvents(drugId), t, deliveryMinutes) ? 'stop' : null;
}

// The last Pause the button made. An accidental double-tap's second tap
// arrives with the button already reading Stop Pump; inside this window it is
// ignored. Short enough that a deliberate press, read off the new label, isn't.
let lastPauseTap = { drugId: null, ms: 0 };
const STOP_AFTER_PAUSE_GUARD_MS = 400;

/**
 * Hold the redose-threshold rule after any change (sim/redose-threshold.js
 * redoseThresholdFixes): a drug that runs TCI or a rate loses its threshold,
 * with a notation saying why, and one holding a threshold in 'manual' with
 * nothing running goes back to 'none'.
 *
 * Runs at the head of every chart refresh — the one pass every mutation ends
 * in, whether it came from the keypad, the TCI modal, the event editor, a
 * reconciliation, the starting-dose template or a restored case (an older save
 * can hold both) — and before that refresh renders the Log, so its filter is
 * already right. The clear is never silent: v0.5.17 made the threshold
 * independent of the infusion because a rate used to wipe it without a trace.
 */
function enforceRedoseThresholdRule() {
  if (!model) return;
  const fixes = redoseThresholdFixes(DRUG_IDS, {
    getMode: d => mode.get(d),
    getThreshold: d => mode.getIntermittentThreshold(d),
    getEvents: d => model.getEvents(d),
    getTime: d => entryTime(d),
  });
  for (const { drugId, action, reason } of fixes) {
    if (action === 'clear') {
      mode.clearIntermittentThreshold(drugId);
      addAnnotation({ heading: 'Redose Threshold Cleared', sub: REDOSE_BLOCK_NOTE[reason] }, drugId);
      if (drugId === selectedDrug) syncHistoryFilter(drugId);
    } else {
      mode.set(drugId, 'none');
    }
  }
}

/**
 * Give a bolus: the whole side-effect set, in one place.
 *
 * A bolus is not just an event — it ends a TCI plan, moves the drug to manual,
 * annotates why, picks pump-vs-push, and (pre-case) advances that drug's own
 * clock by the delivery duration. The keypad's onConfirm and the one-touch
 * Redose button both need every one of those, and a second copy is exactly how
 * they would drift apart.
 *
 * @param {string} drugId
 * @param {number} canonicalMg
 * @param {string} displayText   - e.g. "100 mcg", for the history row
 * @param {'pump'|'push'} [requestedMode]
 */
function commitBolus(drugId, canonicalMg, displayText, requestedMode) {
  const t = entryTime(drugId);
  const pumpOn = isPumpEnabled(drugId);

  // In TCI, a manual bolus wipes the forward plan and drops to manual.
  if (mode.get(drugId) === 'tci') {
    model.clearAfter(drugId, t);
    mode.set(drugId, 'manual');
    addAnnotation({ heading: 'TCI Ended', sub: 'Manual Bolus' }, drugId);
  } else if (mode.get(drugId) === 'none' && !NO_TCI_DRUGS.has(drugId) && pumpOn) {
    // TCI-capable drug with pump: bolus from 'none' implies manual mode
    mode.set(drugId, 'manual');
  }

  const dm = resolveBolusDeliveryMode(drugId, requestedMode);
  const label = dm === 'push' ? 'IV Push' : 'Pump Bolus';
  model.addBolus(drugId, t, canonicalMg, `${label} ${displayText}`, { deliveryMode: dm });

  // If this drug is under its redose threshold, this dose is the response to
  // that alert: quiet it while the dose takes effect. settings re-arms it if Ce
  // turns over still under the threshold, so an inadequate top-up cannot
  // silence the panel for the rest of the case.
  settings.noteRedoseDose(drugId, t);

  // Advance this drug's clock by its bolus delivery duration
  if (!controls.isCaseStarted()) {
    const deliveryMin = dm === 'push'
      ? 10 / 60  // 10 seconds
      : bolusDeliveryMinutes(canonicalMg, drugId);
    advancePreStartClock(drugId, deliveryMin);
  }
  return dm;
}

/**
 * The dose the Redose button offers for a drug, or null when it should hide.
 *
 * Hidden in TCI mode by design: a bolus there ends the running plan, and that
 * is far too large a consequence for a control whose entire point is that it
 * takes one unconsidered tap.
 *
 * @returns {{ canonicalMg: number, deliveryMode: string, label: string }|null}
 */
function getRedoseDose(drugId) {
  if (!model) return null;
  if (mode.get(drugId) === 'tci') return null;
  const last = findRedoseBolus(model.getEvents(drugId));
  if (!last) return null;
  try {
    const unit = getWorkingUnit(drugId, 'bolus');
    const weightKg = model.getPatient()?.weight || 70;
    const disp = fromCanonical(last.value, unit, drugId, 'bolus', { weightKg });
    if (!Number.isFinite(disp)) return null;
    return {
      canonicalMg: last.value,
      deliveryMode: last.deliveryMode,
      label: `${formatValue(disp, unit)} ${unit}`,
    };
  } catch (e) {
    return null;
  }
}

// ---- Screen Navigation ----

/**
 * Re-read the saved case and repaint the Restore button.
 *
 * Must run on every setup-screen visit, not once at boot. Read once, the
 * button froze for the whole session and lied in both directions: after
 * running a second case it still advertised the FIRST case's patient while
 * restoring the second ("Restore 66y M 69.4kg" landing you in the 30y F 55kg
 * case), and a session that booted with no saved case kept the button hidden
 * even after a case had been saved — so an accidental New Case was
 * unrecoverable although the case was sitting in storage.
 *
 * The summary is the only thing naming WHOSE case this restores, so it is
 * rendered as its own element and styled to be read (see .restore-summary).
 */
function refreshRestoreButton() {
  const btn = $('btn-restore');
  if (!btn) return;
  const summary = persist.hasSavedCase() ? persist.getSavedCaseSummary() : null;
  if (!summary) { btn.style.display = 'none'; return; }
  btn.innerHTML = '<span class="restore-label">Restore Last Case</span>' +
                  `<span class="restore-summary">${summary}</span>`;
  btn.style.display = '';
}

function showScreen(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  $(id).classList.add('active');
  // When the sim screen becomes visible, re-measure the drug panel for the
  // portrait-layout dynamic row sizing — scrollHeight lies while display:none.
  if (id === 'sim-screen') {
    requestAnimationFrame(() => requestAnimationFrame(syncPortraitLayout));
  }
  // Every route back to setup passes through here — boot, newCase(), and
  // anything added later — so the Restore button cannot go stale again.
  if (id === 'setup-screen') refreshRestoreButton();
  // Notify sw-register so it can gate version checks/reloads to the setup
  // screen — we never want the SW to swap out from under a running case.
  document.dispatchEvent(new CustomEvent('tcisim:screenchange', { detail: { id } }));
}

// ---- Analysis (retrospective) screen ----
// Teleports the .chart-area DOM node between sim-screen and analysis-screen
// so the chart instance (and its inspect cursor) is shared across both.
let chartAreaHomeParent = null;

function teleportChart(targetHost) {
  const chartArea = document.querySelector('.chart-area');
  if (!chartArea || !targetHost) return;
  if (!chartAreaHomeParent) chartAreaHomeParent = chartArea.parentElement;
  targetHost.appendChild(chartArea);
  if (chart && chart.chart) {
    requestAnimationFrame(() => { try { chart.chart.resize(); } catch (_) {} });
  }
}

function syncAnalysisDrugButtons() {
  document.querySelectorAll('.btn-analysis-drug').forEach(b => {
    b.classList.toggle('active', b.dataset.drug === selectedDrug);
  });
}

/**
 * Push DRUG_DEFS[drugId].color into the CSS custom properties that drive
 * every drug-keyed UI surface (drug-card border/highlight, analysis-screen
 * drug button, future drug-tinted panels). Called once at boot so the
 * per-drug color is sourced from a single place — DRUG_DEFS.
 */
function applyDrugColorVars() {
  for (const drugId of DRUG_IDS) {
    const def = DRUG_DEFS[drugId];
    if (!def || !def.color) continue;
    const card = document.getElementById('drug-' + drugId);
    if (card) {
      card.style.setProperty('--drug-color', def.color);
      card.style.setProperty('--drug-color-muted', hexToRgba(def.color, 0.25));
    }
    document.querySelectorAll('.btn-analysis-drug[data-drug="' + drugId + '"]').forEach(btn => {
      btn.style.setProperty('--drug-color', def.color);
      btn.style.setProperty('--drug-color-muted', hexToRgba(def.color, 0.25));
    });
  }
}

function enterAnalysisScreen() {
  if (!model) return;
  teleportChart($('analysis-chart-host'));
  if (compartmentViz) compartmentViz.setActive(true);
  syncAnalysisDrugButtons();
  showScreen('analysis-screen');
}

function exitAnalysisScreen() {
  if (compartmentViz) compartmentViz.setActive(false);
  if (chartAreaHomeParent) teleportChart(chartAreaHomeParent);
  showScreen('sim-screen');
}

// ---- Sim Screen Initialization ----

/**
 * The Log shows boluses only for a drug with no pump, or one with a redose
 * threshold (intermittent dosing: a drug running TCI or a rate cannot hold
 * one). One rule for every caller: drug selection, a mode change, a threshold
 * edit, and every case entry.
 */
function syncHistoryFilter(drugId) {
  history.setBolusOnly(!isPumpEnabled(drugId) || mode.getIntermittentThreshold(drugId) > 0);
}

function initSimScreen(patient) {
  const p = patient;
  const bmi = (p.weight / Math.pow(p.height / 100, 2)).toFixed(1);
  $('patient-summary').innerHTML =
    `<span class="ps-val">${p.age}y</span> ` +
    `<span class="ps-val">${p.male ? 'M' : 'F'}</span> ` +
    `<span class="ps-val">${p.weight}kg</span> ` +
    `<span class="ps-val">${p.height}cm</span> ` +
    `BMI <span class="ps-val">${bmi}</span>`;

  // Update drug model labels. Model names come from model.getModelName()
  // so swapping in a different PK model later is a one-place change.
  // Concentrations come from the live pump settings — the case's own. The
  // setup inputs hold this device's default, which a restored or pulled case
  // need not share (a 2% case read "10 mg/mL" here).
  const modelLabel = $('propofol-model-label');
  if (modelLabel) {
    const conc = getPumpSettings('propofol').concentration;
    const opioid = p.opioid ? ' · +opioid' : '';
    const tciMode = setup.getTciMode ? setup.getTciMode() : 'cet-emulation';
    const modeLabel = tciMode === 'cet' ? ' · CET' :
                      tciMode === 'cet-conservative' ? ' · CET(C)' :
                      tciMode === 'cet-emulation' ? ' · CET(E)' : '';
    modelLabel.textContent = `${model.getModelName('propofol')} · ${conc} mg/mL${opioid}${modeLabel}`;
  }
  const fentLabel = $('fentanyl-model-label');
  if (fentLabel) {
    const fConcMcg = (getPumpSettings('fentanyl').concentration * 1000).toFixed(0);
    fentLabel.textContent = `${model.getModelName('fentanyl')} · ${fConcMcg} mcg/mL`;
  }
  const ketLabel = $('ketamine-model-label');
  if (ketLabel) {
    const kConc = getPumpSettings('ketamine').concentration;
    ketLabel.textContent = `${model.getModelName('ketamine')} · ${kConc} mg/mL`;
  }

  // Reset modules
  controls.reset();
  mode.reset();
  Object.keys(preStartClock).forEach(k => delete preStartClock[k]);
  annotations = [];
  _annotSeq = 0;

  // Reset drug selection to propofol (default)
  selectedDrug = 'propofol';
  document.querySelectorAll('.drug-card').forEach(c => c.classList.remove('active'));
  document.getElementById('drug-propofol')?.classList.add('active');
  keypad.setDrug('propofol');
  eventEditor.setDrug('propofol');
  history.setDrug('propofol');
  // The Log's bolus-only filter is module state in history.js: re-derive it
  // for this case, or a fentanyl push-only view from the last case hides the
  // new propofol infusion until a drug card is tapped.
  syncHistoryFilter('propofol');

  // Reset sim screen state
  $('history-list').innerHTML = '';
  $('history-empty').style.display = 'block';
  // Totals keeps its sub-tab across cases: repaint against this case so it
  // never shows the previous patient's cards until Start or the first dose.
  caseTotals.render();
  // The drug panel's forecast caches outlive a case (Next Up reads them), so
  // every case starts them empty — New Case, restore, and a pulled case alike.
  drugPanel.reset();

  // Reset chart placeholder
  const placeholder = $('chart-placeholder');
  const canvas = $('chart-canvas');
  const chartControls = $('chart-controls');
  if (placeholder) placeholder.style.display = '';
  if (canvas) canvas.style.display = 'none';
  if (chartControls) chartControls.style.display = 'none';

  // Reset chart-control button state so it matches the fresh chart below.
  // The new chart starts with inspect/event-annotations off and unexpanded,
  // but the `.active` classes (and expand glyph) persist across cases.
  $('btn-chart-tooltip')?.classList.remove('active');
  $('btn-chart-events')?.classList.remove('active');
  // Ghost-trace toggle is persisted via settings; reflect that on the
  // fresh chart's button so the user's preference survives New Case.
  const btnGhosts = $('btn-chart-ghosts');
  if (btnGhosts) btnGhosts.classList.toggle('active', !!settings.getSettings().ghostTracesEnabled);
  const btnExpand = $('btn-chart-expand');
  if (btnExpand) {
    btnExpand.classList.remove('active');
    btnExpand.textContent = '⤢';
    btnExpand.title = 'Expand chart';
  }
  $('sim-content')?.classList.remove('chart-expanded');

  // Destroy old chart if exists
  if (chart) { chart.destroy(); chart = null; }

  // Create new chart
  if (canvas) {
    try {
      chart = createChart(canvas, { drugId: selectedDrug, showCp: true, showCe: true });
      // Give chart access to PD model for BIS in tooltips
      const pd = model.getPDModel(selectedDrug);
      if (pd) chart.setPDModel(pd);
      // Give chart patient weight for rate unit conversion in tooltip
      try { const pt = model.getPatient(); if (pt) chart.setPatientWeight(pt.weight); } catch (e) {}
      // Apply per-drug y-axis config (label, scale, default range)
      const initCfg = chartBridge.getConfig(selectedDrug);
      chart.switchDrug(selectedDrug, initCfg.yLabel, initCfg.yDefault, initCfg.yScale);
      chartBridge.computeEffectOverlay();
    } catch (err) {
      console.error('[TCI Sim] Chart creation failed:', err);
    }
  }
}

// ---- Annotations ----

/** Case minutes as the ET clock shows them, h:mm:ss (seconds floored). */
function fmtCaseClock(min) {
  const t = Math.floor(Math.max(0, min) * 60 + 1e-6);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}

/**
 * Record a notation in the editorial log.
 *
 * @param {string|{heading:string, sub?:string, pre?:boolean}} text - plain
 *   heading, or a two-line `{ heading, sub }` notation. `pre: true` makes the
 *   note rank BEFORE same-timestamp events in the history (an announcement of
 *   what follows, e.g. "Starting Doses Queued") instead of the default
 *   caption-after-the-event ordering.
 * @param {string|null} [drugId] - drug this notation belongs to. Drug-tagged
 *   notations show only in that drug's history; `null` = global (all drugs).
 */
function addAnnotation(text, drugId = null) {
  const heading = (text && typeof text === 'object') ? (text.heading || '') : text;
  const sub = (text && typeof text === 'object') ? (text.sub || '') : '';
  const pre = !!(text && typeof text === 'object' && text.pre);
  if (!heading) return;

  const timeMin = timer.getElapsedMs() / 60000;
  const ts = fmtCaseClock(timeMin);

  annotations.push({
    id: 'note_' + (_annotSeq++),
    timeMin,
    time: ts,
    heading,
    sub,
    drug: drugId,
    pre,
  });

  // Repaint via the unified history renderer so the notation interleaves
  // chronologically with pump events instead of being clobbered.
  history.render(selectedDrug);
}

/** Delete a notation by id (from the history Edit-mode ✕ affordance). */
function deleteAnnotation(annotId) {
  const i = annotations.findIndex(a => a.id === annotId);
  if (i === -1) return;
  annotations.splice(i, 1);
  history.render(selectedDrug);
  if (session) session.save();
}

// ---- Starting-dose template ----

/**
 * Queue the armed starting-dose template as ordinary pre-start events.
 * Called once from setup's onConfirm, right after the sim screen loads on a
 * NEW case — never on restore (restore doesn't go through onConfirm; the
 * restored event list already contains whatever was given).
 *
 * The doses are inserted exactly as if the user had keyed them in before
 * pressing Start: per drug, rate at the pre-start clock then bolus after it
 * (advancing the clock by the bolus delivery time, mirroring the keypad
 * flow), so they're visible in the event history immediately, editable via
 * Edit mode, and delivered when Start runs the case. A "Starting Doses
 * Queued" notation summarizes what's pending; failures skip the item and
 * surface there — they never block confirm.
 */
function queueStartingDoses() {
  try {
    if (!doseTemplate.isArmed()) return;
    const template = doseTemplate.loadTemplate();
    if (doseTemplate.isTemplateEmpty(template)) return;
    if (!model || !confirmedPatient) return;

    const pump = {};
    for (const drugId of DRUG_IDS) pump[drugId] = getPumpSettings(drugId);
    const items = doseTemplate.buildTemplateDoses(template, {
      weightKg: confirmedPatient.weight,
      pump,
      noTciDrugs: NO_TCI_DRUGS,
    });

    // Safety net: never double-queue onto a drug that somehow already has
    // events (onConfirm only fires on a fresh model, but this is cheap).
    const skipDrugs = new Set(
      DRUG_IDS.filter(d => template.drugs[d] && model.getEvents(d).length > 0)
    );

    const drugName = d => DRUG_DEFS[d]?.name || d;
    const queuedByDrug = new Map();
    const skipped = [];
    for (const d of skipDrugs) skipped.push(`${drugName(d)} — already planned`);

    for (const item of items) {
      if (skipDrugs.has(item.drugId)) continue;
      if (item.error) {
        console.warn(`[TCI Sim] Starting dose skipped (${item.error}): ${item.drugId} ${item.type} ${item.displayText}`);
        skipped.push(`${drugName(item.drugId)} ${item.type} ${item.displayText}`);
        continue;
      }
      const t = getPreStartClock(item.drugId);
      if (item.type === 'rate') {
        model.addRate(item.drugId, t, item.canonicalValue, `Rate ${item.displayText}`);
        advancePreStartClock(item.drugId, 0.01);
      } else {
        const label = item.deliveryMode === 'push' ? 'IV Push' : 'Pump Bolus';
        model.addBolus(item.drugId, t, item.canonicalValue, `${label} ${item.displayText}`, {
          deliveryMode: item.deliveryMode,
        });
        const deliveryMin = item.deliveryMode === 'push'
          ? 10 / 60  // 10 seconds
          : bolusDeliveryMinutes(item.canonicalValue, item.drugId);
        advancePreStartClock(item.drugId, deliveryMin);
      }
      if (item.setManualMode && mode.get(item.drugId) !== 'manual') {
        mode.set(item.drugId, 'manual');
      }
      const parts = queuedByDrug.get(item.drugId) || [];
      parts.push(item.displayText);
      queuedByDrug.set(item.drugId, parts);
    }

    if (queuedByDrug.size || skipped.length) {
      const queued = [...queuedByDrug.entries()]
        .map(([d, parts]) => `${drugName(d)} ${parts.join(' + ')}`)
        .join(' · ');
      const sub = skipped.length
        ? `${queued}${queued ? ' · ' : ''}(skipped: ${skipped.join(', ')})`
        : queued;
      // pre:true — the note announces the queued events, so it must render
      // ABOVE the t=0 rows rather than as a caption under them.
      addAnnotation({ heading: 'Starting Doses Queued', sub, pre: true });
      mode.refreshUI(selectedDrug);
      if (chartBridge) chartBridge.refresh();
      if (session) session.save();
    }
  } catch (err) {
    console.error('[TCI Sim] queueStartingDoses error:', err);
  }
}

// ---- Boot ----

function boot() {
  // Display app version
  const vt = document.getElementById('app-version-tag');
  if (vt) vt.textContent = 'v' + APP_VERSION;

  // Push DRUG_DEFS[].color into the per-element CSS custom properties so
  // drug-card highlights and analysis buttons read from the single source
  // of truth. Done before any drug surface paints.
  applyDrugColorVars();

  // Create the model
  model = createModel({ primaryDrug: 'propofol' });

  // Create chart bridge (refreshChart, effect overlay, onFrame).
  // Uses late-binding for session.save() since session is created below.
  chartBridge = createChartBridge({
    getChart: () => chart,
    getModel: () => model,
    timer,
    getSelectedDrug: () => selectedDrug,
    mode, drugPanel, history, settings, nextUp, caseTotals,
    save: () => session.save(),
    beforeRefresh: enforceRedoseThresholdRule,
    getPumpAction: pumpButtonAction,
    getRedoseBlock: redoseBlock,
  });

  // Convenience alias — many call sites in boot() use refreshChart()
  const refreshChart = () => chartBridge.refresh();

  // Compartment-flow visualization (self-contained; ripout-able).
  compartmentViz = initCompartmentViz({
    getModel: () => model,
    getSelectedDrug: () => selectedDrug,
    getInspectTime: () => (chart && 'inspectTime' in chart) ? chart.inspectTime : null,
  });

  // Create TCI modal controller
  tciModal = createTciModal({ model, timer, mode, refreshChart, closeModal, addAnnotation });

  // Dose planning mode (chart + live dose entry on its own screen)
  planning = createPlanning({
    getModel: () => model,
    getChart: () => chart,
    getSelectedDrug: () => selectedDrug,
    getEntryTime: () => entryTime(selectedDrug),
    isCaseStarted: () => controls.isCaseStarted(),
    getTciMode: () => (setup.getTciMode ? setup.getTciMode() : 'cet-emulation'),
    getTciDelayMin: () => tciModal.getLastDelay() / 60,
    resolveBolusDeliveryMode,
    mode, keypad, chartBridge, settings,
    showScreen,
    teleportChart,
    getChartHome: () => chartAreaHomeParent,
    refreshChart,
  });
  planning.initListeners();

  // Create session controller (save/restore/new case)
  session = createSession({
    getModel: () => model,
    getConfirmedPatient: () => confirmedPatient,
    setConfirmedPatient: (p) => { confirmedPatient = p; },
    getSelectedDrug: () => selectedDrug,
    getAnnotations: () => annotations,
    setAnnotations: (a) => {
      annotations = Array.isArray(a) ? a : [];
      // Keep the id sequence ahead of any restored ids so new notations stay unique.
      for (const an of annotations) {
        const n = (typeof an.id === 'string' && an.id.startsWith('note_'))
          ? parseInt(an.id.slice(5), 10) : NaN;
        if (!isNaN(n) && n >= _annotSeq) _annotSeq = n + 1;
      }
    },
    getChart: () => chart,
    destroyChart: () => { if (chart) { chart.destroy(); chart = null; } },
    timer, mode, settings, nextUp, controls, setup,
    initSimScreen, showScreen, addAnnotation, refreshChart,
  });

  // Bind the restore click ONCE. The button's label and visibility are
  // refreshed on every setup-screen visit (refreshRestoreButton), so binding
  // inside that would stack a listener per visit.
  $('btn-restore')?.addEventListener('click', () => session.restore());
  refreshRestoreButton();

  // Initialize setup screen
  setup.init({
    onConfirm(patient) {
      try {
        // A case begins here on every path, including a cold start that never
        // went through New Case (a fresh load, or the reload after a
        // service-worker update). Drop the previous case's carry-over before
        // anything can read it — the keypad's last-dose prefills in
        // particular. Idempotent when newCase() has already run.
        resetCaseCarryOver();
        confirmedPatient = patient;
        model.setPatient(patient);
        // Refresh every drug's config (pump settings may have changed)
        for (const drugId of DRUG_IDS) model.refreshDrugConfig(drugId);
        initSimScreen(patient);
      } catch (err) {
        console.error('[TCI Sim] onConfirm error:', err);
      }
      showScreen('sim-screen');
      // Queue armed starting doses as visible pre-start events so the user
      // sees exactly what Start will deliver (and can edit/delete it first).
      queueStartingDoses();
    },
  });

  // Cloud patient pull — fetch demographics from the scratch area for the
  // stored pairing code and inject them into the setup pipeline. On-demand;
  // degrades gracefully when /api is unavailable (e.g. local static server).
  const btnPullPatient = $('btn-pull-patient');
  const makeStatusSetter = (el) => (text, cls) => {
    if (!el) return;
    el.textContent = text || '';
    el.hidden = !text;
    el.classList.remove('is-error', 'is-stale', 'is-ok');
    if (cls) el.classList.add(cls);
  };
  const setPullStatus     = makeStatusSetter($('pull-patient-status'));
  const setCaseStatus     = makeStatusSetter($('case-sync-status'));
  const setTemplateStatus = makeStatusSetter($('template-sync-status'));
  // These lines report an action on the setup screen ("Pulled — updated
  // 3 min ago"). New Case clears the form they describe, so clear them too.
  const clearSetupSyncStatus = () => { setPullStatus(''); setCaseStatus(''); setTemplateStatus(''); };
  // Map a sync transport failure to a user-facing diagnostic line. Shared by
  // every cloud pull/push button so misconfiguration reads the same everywhere.
  // Returns null for "not found" results so callers supply their own message.
  const describeSyncError = (res) => {
    if (res.error === 'invalid-code') return 'Invalid pairing code — re-check it in Settings → Sync';
    if (res.error === 'network') return "Can't reach sync server — check connection";
    if (res.error === 'timeout') return 'Sync request timed out — check connection and retry';
    if (res.error === 'http') {
      if (res.serverError === 'rate-limited') return 'Too many sync requests — wait a minute and retry';
      if (res.serverError === 'kv-not-configured') return 'Sync backend not configured (KV env vars missing)';
      if (res.status === 404) return 'Sync endpoint not found (/api not deployed)';
      if (res.status === 413) return 'Payload too large for the sync server';
      return `Sync error ${res.status}${res.serverError ? ' — ' + res.serverError : ''}`;
    }
    if (res.error === 'bad-payload') return 'Received data was invalid';
    return null;
  };
  // Open the settings modal directly on the Sync tab — the settings gear lives
  // on the sim screen, so this is the only way to reach pairing from setup.
  const openSettingsToSync = () => {
    const modal = $('modal-settings');
    if (modal) modal.classList.add('open');
    const tab = document.querySelector('.settings-tab[data-tab="sync"]');
    if (tab) tab.click();
    const codeInput = $('set-sync-code');
    if (codeInput) codeInput.focus();
  };
  // All five sync buttons get the same unpaired treatment as the original
  // patient button: relabel to '⚙ Pair to enable …' (the text explains the
  // state), a light dim, and the tap opens Settings → Sync. Labels swap back
  // when a code is stored.
  const SYNC_BUTTON_LABELS = [
    ['btn-pull-case',     '↓ Pull case from cloud',      '⚙ Pair to enable case sync'],
    ['btn-push-case',     '↑ Push last case to cloud',   '⚙ Pair to enable case sync'],
    ['btn-push-template', '↑ Push',                      '⚙ Pair'],
    ['btn-pull-template', '↓ Pull',                      '⚙ Pair'],
  ];
  const refreshSyncButtons = () => {
    const hasCode = !!patientSync.getStoredCode();
    if (btnPullPatient) {
      // Keep the button enabled either way: when unpaired it opens Settings → Sync
      // so pairing is reachable from the setup screen (the gear is sim-screen only).
      btnPullPatient.textContent = hasCode
        ? '↓ Pull patient from cloud'
        : '⚙ Pair to enable cloud pull';
      btnPullPatient.classList.toggle('is-unpaired', !hasCode);
      // The button label communicates the unpaired state, so no separate hint.
      if (!hasCode) setPullStatus('');
    }
    for (const [id, pairedLabel, unpairedLabel] of SYNC_BUTTON_LABELS) {
      const btn = $(id);
      if (!btn) continue;
      btn.textContent = hasCode ? pairedLabel : unpairedLabel;
      btn.classList.toggle('is-unpaired', !hasCode);
    }
    if (!hasCode) { setCaseStatus(''); setTemplateStatus(''); }
  };
  if (btnPullPatient) {
    btnPullPatient.addEventListener('click', async () => {
      const code = patientSync.getStoredCode();
      if (!code) { openSettingsToSync(); return; }
      btnPullPatient.disabled = true;
      setPullStatus('Pulling…', 'is-ok');
      const res = await patientSync.fetchPatient(code);
      btnPullPatient.disabled = false;
      if (res.found && res.patient) {
        patientSync.applyPatientToInputs(res.patient, { getUnits: setup.getUnits, writeHidden: _writeHidden });
        const rel = patientSync.formatRelativeTime(res.patient.updatedAt);
        const ageMin = (Date.now() - res.patient.updatedAt) / 60000;
        setPullStatus(rel ? `Pulled — updated ${rel}` : 'Pulled', ageMin > 10 ? 'is-stale' : 'is-ok');
      } else {
        setPullStatus(describeSyncError(res) || 'No patient found for that code yet', 'is-error');
      }
    });
  }
  document.addEventListener('tci:sync-code-change', refreshSyncButtons);
  refreshSyncButtons();

  // Cloud case transfer — manual push/pull of the saved-case blob under the
  // same pairing code (24 h server TTL) so a case can move to another device.
  // Push is also reachable mid-case from Settings → Sync; pull is setup-screen
  // only since restoring would clobber a running case.
  const pushCase = async (btn, setStatus) => {
    const code = patientSync.getStoredCode();
    if (!code) { openSettingsToSync(); return; }
    // Snapshot the live case first so the push reflects current state.
    if (confirmedPatient && session) {
      try { session.save(); } catch (e) {}
    }
    const saved = persist.loadCase();
    if (!saved) { setStatus('No saved case to push yet', 'is-error'); return; }
    const blob = cloudSync.prepareCaseForPush(saved);
    if (!blob) { setStatus('Case too large to push', 'is-error'); return; }
    if (btn) btn.disabled = true;
    setStatus('Pushing…', 'is-ok');
    const res = await cloudSync.pushPayload(code, 'case', blob);
    if (btn) btn.disabled = false;
    if (res.ok) setStatus('Case pushed — kept in the cloud for 24 h', 'is-ok');
    else setStatus(describeSyncError(res) || 'Push failed', 'is-error');
  };
  const btnPushCase = $('btn-push-case');
  if (btnPushCase) btnPushCase.addEventListener('click', () => pushCase(btnPushCase, setCaseStatus));
  const btnSyncPushCase = $('btn-sync-push-case');
  if (btnSyncPushCase) {
    const setSyncStatus = makeStatusSetter($('sync-transfer-status'));
    btnSyncPushCase.addEventListener('click', () => pushCase(btnSyncPushCase, setSyncStatus));
  }

  const btnPullCase = $('btn-pull-case');
  if (btnPullCase) {
    btnPullCase.addEventListener('click', async () => {
      const code = patientSync.getStoredCode();
      if (!code) { openSettingsToSync(); return; }
      btnPullCase.disabled = true;
      setCaseStatus('Pulling…', 'is-ok');
      const res = await cloudSync.fetchPayload(code, 'case');
      btnPullCase.disabled = false;
      if (!res.found) {
        setCaseStatus(describeSyncError(res) || 'No case found for that code yet', 'is-error');
        return;
      }
      if (cloudSync.isNewerSchema(res.payload)) {
        setCaseStatus('This case was saved by a newer app version — update this device to load it', 'is-error');
        return;
      }
      const valid = cloudSync.validateIncomingCase(res.payload);
      if (!valid) { setCaseStatus('Received case data was invalid', 'is-error'); return; }
      if (persist.hasSavedCase() && !window.confirm('Replace the locally saved case with the cloud copy?')) {
        setCaseStatus('Pull cancelled — local case kept', 'is-ok');
        return;
      }
      // The pulled blob becomes the local saved case, then the normal restore
      // path replays it (its own v/savedAt survive saveCase's spread).
      persist.saveCase(valid);
      // A pulled case is not the case this device's last-dose memory belongs
      // to, so it starts clean, as New Case and setup confirm do. restore()
      // itself keeps the memory, which is right only for resuming the same case.
      resetCaseCarryOver();
      const rel = patientSync.formatRelativeTime(res.updatedAt);
      setCaseStatus(rel ? `Case pulled — pushed ${rel}` : 'Case pulled', 'is-ok');
      session.restore();
    });
  }

  // Starting-dose template transfer — same pairing code, kind 'template'.
  const btnPushTemplate = $('btn-push-template');
  if (btnPushTemplate) {
    btnPushTemplate.addEventListener('click', async () => {
      const code = patientSync.getStoredCode();
      if (!code) { openSettingsToSync(); return; }
      const t = doseTemplate.loadTemplate();
      if (doseTemplate.isTemplateEmpty(t)) {
        setTemplateStatus('No starting doses defined yet', 'is-error');
        return;
      }
      btnPushTemplate.disabled = true;
      setTemplateStatus('Pushing…', 'is-ok');
      const res = await cloudSync.pushPayload(code, 'template', t);
      btnPushTemplate.disabled = false;
      if (res.ok) setTemplateStatus('Starting doses pushed to cloud', 'is-ok');
      else setTemplateStatus(describeSyncError(res) || 'Push failed', 'is-error');
    });
  }
  const btnPullTemplate = $('btn-pull-template');
  if (btnPullTemplate) {
    btnPullTemplate.addEventListener('click', async () => {
      const code = patientSync.getStoredCode();
      if (!code) { openSettingsToSync(); return; }
      btnPullTemplate.disabled = true;
      setTemplateStatus('Pulling…', 'is-ok');
      const res = await cloudSync.fetchPayload(code, 'template');
      btnPullTemplate.disabled = false;
      if (!res.found) {
        setTemplateStatus(describeSyncError(res) || 'No starting doses found for that code yet', 'is-error');
        return;
      }
      const t = doseTemplate.normalizeTemplate(res.payload);
      if (doseTemplate.isTemplateEmpty(t)) {
        setTemplateStatus('Received starting doses were empty or invalid', 'is-error');
        return;
      }
      doseTemplate.saveTemplate(t);
      setup.refreshTemplateInputs();
      const rel = patientSync.formatRelativeTime(res.updatedAt);
      setTemplateStatus(rel ? `Starting doses pulled — pushed ${rel}` : 'Starting doses pulled', 'is-ok');
    });
  }

  // Pump Total: the clock popover's sync to the pump's delivered total.
  pumpSync.init({
    model,
    getSelectedDrug: () => selectedDrug,
    getNowMinutes: () => timer.getElapsedMinutes(),
  });

  // Initialize timer
  timer.init({
    onTick(elapsedMs) {
      // Will drive live readout in Step 4
    },
    // The clock popover moves "now" without touching the event list. Refresh
    // as for an edit: what is running at the new time decides the redose
    // threshold rule, the Set Threshold button, Next Up and the Log's dimming.
    onAdjust: () => refreshChart(),
    // Elapsed Time entry mirrors the chart's time axis (h:mm or minutes only).
    getCaseTimeFormat: () => caseTimeFormatFor(settings.getSettings().timeAxisMode),
    sync: pumpSync,
    syncHooks: {
      // The clinician forgot to press Start: Sync presses it for them first,
      // so "Case Started" lands at ET 0:00 as in Start-then-adjust.
      beforeJump: () => { controls.ensureStarted(); },
      afterJump({ label, fromMin, toMin }) {
        // The pump ran everything up to the new time; nothing it skipped over
        // is a missed step.
        nextUp.forgetPassed(toMin);
        addAnnotation({
          heading: 'Case Start Synced',
          sub: `${label} · ET ${fmtCaseClock(fromMin)} → ${fmtCaseClock(toMin)}`,
        });
      },
    },
  });

  // Initialize controls (start case / pause and stop pump)
  controls.init({
    timer,
    onCaseStart(opts = {}) {
      Object.keys(preStartClock).forEach(k => delete preStartClock[k]);
      // On restore the original "Case Started" is already in the loaded
      // annotations — don't mint a duplicate (restore adds "Case Restored").
      // Starting doses need no handling here — they were queued as ordinary
      // pre-start events at confirm time and deliver as the clock runs.
      // pre:true — announcement note, ranks above the t=0 delivery rows.
      if (!opts.restored) addAnnotation({ heading: 'Case Started', pre: true });
      // Re-evaluate button visibility now that case has started —
      // hides the pump button for drugs without a pump.
      mode.refreshUI(selectedDrug);
    },
    onPumpPause() {
      const action = pumpButtonAction(selectedDrug);
      if (!action) return; // no pump, or nothing to pause or stop
      const t = timer.getElapsedMinutes();
      const m = mode.get(selectedDrug);

      if (action === 'stop') {
        if (lastPauseTap.drugId === selectedDrug &&
            Date.now() - lastPauseTap.ms < STOP_AFTER_PAUSE_GUARD_MS) return;
        // The pump is already paused, so delivery doesn't change: the Stop
        // marks where the infusion ended, and the Totals case time runs to it
        // (sim/case-stats.js). The Log's "Stopped" row is the record.
        const stopEvt = model.addPause(selectedDrug, t, 'Infusion stopped', { endsInfusion: true });
        // Mark it here as well. A model module older than this file (a stale
        // copy left in the cache by an update) ignores the opts, and every
        // Stop was then logged as one more pause, with Stop still offered.
        if (stopEvt) stopEvt.endsInfusion = true;
        if (m !== 'none') mode.set(selectedDrug, 'none');
        refreshChart();
        return;
      }

      // Pause drops out of current mode and clears all future events,
      // regardless of mode — the user is asking to halt forward delivery.
      // Clear first: a Pause pressed mid-bolus lands at the bolus end (addPause
      // defers it), and clearing after it deleted that pause, so the pump
      // carried on at its old rate.
      model.clearAfter(selectedDrug, t);
      model.addPause(selectedDrug, t, 'Pump paused');
      lastPauseTap = { drugId: selectedDrug, ms: Date.now() };
      // The TCI step popups announce steps that were just cleared; left open,
      // their "Missed it — Recalculate" would restart TCI.
      settings.dismissForDrug(selectedDrug);
      if (m === 'tci') {
        addAnnotation({ heading: 'TCI Ended', sub: 'Pump Paused' }, selectedDrug);
      } else {
        addAnnotation({ heading: 'Pump Paused' }, selectedDrug);
      }
      if (m !== 'none') {
        mode.set(selectedDrug, 'none');  // no detail — notation emitted explicitly above
      }
      refreshChart();
    },
  });

  // Initialize mode tracking
  mode.init({
    onModeChange(drugId, newMode, oldMode, detail) {
      if (detail) addAnnotation(detail, drugId);
      // Keep history filter in sync — bolus-only in intermittent dosing
      if (drugId === selectedDrug) syncHistoryFilter(drugId);
    },
    getRedoseDose,
    getRedoseBlock: redoseBlock,
    getPumpAction: pumpButtonAction,
  });

  // One-touch redose. No keypad and no planning mode even when
  // planningModeDefault is on — a single tap giving the dose is the point of
  // the control, and mode.js has already hidden it wherever that would be
  // more consequence than a tap should carry.
  const btnRedose = $('btn-redose');
  if (btnRedose) btnRedose.addEventListener('click', () => {
    const dose = getRedoseDose(selectedDrug);
    if (!dose) return;
    commitBolus(selectedDrug, dose.canonicalMg, dose.label, dose.deliveryMode);
    refreshChart();
  });

  // Initialize keypad
  keypad.init({
    getPatient: () => model ? model.getPatient() : null,
    getMode: () => mode.get(selectedDrug),
    getCeTarget: () => mode.getCeTarget(selectedDrug),
    isTciDrug: () => !NO_TCI_DRUGS.has(selectedDrug),
    getExitCe: () => mode.getExitCe(selectedDrug),
    getIntermittentThreshold: () => mode.getIntermittentThreshold(selectedDrug),
    isPumpEnabled: () => isPumpEnabled(selectedDrug),
    onChange: (entry) => planning && planning.handleEntryChange(entry),
    onPlan: () => planning && planning.enter(),
    // "Default to planning mode" sends supported entries straight there
    // instead of showing the modal first. Never before the case screen
    // exists — there is no chart to plan against.
    autoPlan: () => !!settings.getSettings().planningModeDefault && !!chart,
    onConfirm(type, canonicalValue, displayText, deliveryMode, extras) {
      // Running clock, or this drug's own pre-start clock so multi-drug
      // pre-case events can overlap. Same helper planning mode anchors on.
      let t = entryTime(selectedDrug);

      if (type === 'ceTarget') {
        const tciMode = setup.getTciMode ? setup.getTciMode() : 'cet-emulation';
        const override = extras?.roundOverride;
        const quantConfig = getQuantizeConfig(selectedDrug,
          typeof override === 'boolean' ? override : undefined);
        if (controls.isCaseStarted()) {
          // During running case: show delay modal so user can pre-set the pump.
          // planTCI is deferred to when the user confirms the delay.
          tciModal.setPending({ drugId: selectedDrug, ceTarget: canonicalValue, tciMode, ceTolerance: settings.getSettings().ceTolerance, quantConfig });
          tciModal.showDelay(canonicalValue, selectedDrug);
          return; // skip refreshChart — nothing committed yet
        } else {
          // Pre-case re-target: a new "Set Target" defines the plan from
          // scratch. Wipe any prior events for this drug and rewind the
          // per-drug pre-start clock to 0 so the fresh plan starts at the
          // case origin — otherwise the prior plan's loading bolus at t=0
          // survives clearAfter(advancedClock) and stacks with the new one.
          preStartClock[selectedDrug] = 0;
          model.clearFrom(selectedDrug, 0);
          t = 0;
          mode.setCeTarget(selectedDrug, canonicalValue);
          model.planTCI(selectedDrug, t, canonicalValue, { tciMode, ceTolerance: settings.getSettings().ceTolerance, ...quantConfig });
          mode.set(selectedDrug, 'tci');
          addAnnotation({ heading: 'TCI Target Set', sub: `Ce ${displayText}` }, selectedDrug);
          advancePreStartClock(selectedDrug, 0.01);
        }
      } else if (type === 'rate') {
        if (!isPumpEnabled(selectedDrug)) return; // no pump — rate not available
        // Manual rate — drops out of TCI
        const rateWasTci = mode.get(selectedDrug) === 'tci';
        if (rateWasTci) {
          model.clearAfter(selectedDrug, t);
        }
        model.addRate(selectedDrug, t, canonicalValue, `Rate ${displayText}`);
        mode.set(selectedDrug, 'manual');
        if (rateWasTci) addAnnotation({ heading: 'TCI Ended', sub: 'Manual Rate Set' }, selectedDrug);
        // Rate change is near-instantaneous
        if (!controls.isCaseStarted()) advancePreStartClock(selectedDrug, 0.01);
      } else if (type === 'intermittent') {
        // Redose threshold — intermittent dosing only. The control is hidden
        // while the drug runs TCI or a rate (mode.js); refuse here as well, so
        // nothing that reaches this commit (planning mode) can set one then.
        if (canonicalValue <= 0) {
          if (mode.getIntermittentThreshold(selectedDrug) > 0) {
            mode.clearIntermittentThreshold(selectedDrug);
            addAnnotation({ heading: 'Redose Threshold Cleared' }, selectedDrug);
          }
        } else {
          if (redoseBlock(selectedDrug)) return;
          mode.setIntermittentThreshold(selectedDrug, canonicalValue);
          addAnnotation({ heading: 'Redose Threshold Set', sub: displayText }, selectedDrug);
        }
        mode.refreshUI(selectedDrug);
        // Update history filter for the new threshold state
        syncHistoryFilter(selectedDrug);
        refreshChart();
        return; // refreshChart already called
      } else if (type === 'exitCe') {
        if (canonicalValue <= 0) {
          mode.clearExitCe(selectedDrug);
          addAnnotation({ heading: 'Emergence Cleared' }, selectedDrug);
        } else {
          // Extract just the numeric part the user typed (e.g. "1.5" from "1.5 mcg/mL")
          const numLabel = displayText.split(' ')[0];
          mode.setExitCe(selectedDrug, canonicalValue, numLabel);
          addAnnotation({ heading: 'Emergence Set', sub: `Ce ${displayText}` }, selectedDrug);
        }
        refreshChart();   // updates the exit line with correct yScale
        return;
      } else if (type === 'bolus') {
        // Every side effect lives in commitBolus, shared with the Redose button.
        commitBolus(selectedDrug, canonicalValue, displayText, deliveryMode);
      }

      refreshChart();
    },
  });

  // Wire drug card selection
  document.querySelectorAll('.drug-card').forEach(card => {
    card.addEventListener('click', () => {
      const drugId = card.id.replace('drug-', '');
      selectedDrug = drugId;
      keypad.setDrug(drugId);
      eventEditor.setDrug(drugId);
      mode.refreshUI(drugId);
      syncHistoryFilter(drugId);
      history.setDrug(drugId);
      history.render();
      // Switch chart to new drug's y-axis config (label, scale, persisted range)
      if (chart) {
        const cfg = chartBridge.getConfig(drugId);
        chart.switchDrug(drugId, cfg.yLabel, cfg.yDefault, cfg.yScale);
      }
      refreshChart();
      // Land the history at the "now" boundary so the swap doesn't strand the
      // user at the top of a long past-event list (render() resets scrollTop).
      history.scrollToNow();
      document.querySelectorAll('.drug-card').forEach(c => c.classList.remove('active'));
      card.classList.add('active');
    });
  });

  // Initialize drug panel (live readout)
  drugPanel.init({
    model,
    timer,
    getMode: () => mode.get(selectedDrug),
    getCeTarget: () => {
      // Non-TCI drugs: ceTarget is the redose threshold (intermittent dosing only)
      if (NO_TCI_DRUGS.has(selectedDrug)) return mode.getIntermittentThreshold(selectedDrug);
      return mode.getCeTarget(selectedDrug);
    },
    getIntermittentThreshold: () => mode.getIntermittentThreshold(selectedDrug),
    getDrugId: () => selectedDrug,
    getDrugIds: () => DRUG_IDS,
    getModeForDrug: (drugId) => mode.get(drugId),
    getIntermittentThresholdForDrug: (drugId) => mode.getIntermittentThreshold(drugId),
    getCeTargetForDrug: (drugId) => mode.getCeTarget(drugId),
    getExitCeForDrug: (drugId) => mode.getExitCe(drugId),
    getExitCeLabelForDrug: (drugId) => mode.getExitCeLabel(drugId),
    // tciFraction (time-to-target band for drug panel) is now a hardcoded
    // clinical default — the user-facing slider controls ceTolerance instead.
    getTciFraction: () => 0.95,
    getSsSlopeTol:  () => settings.getSettings().ssSlopeTol,
    getSsExitBand:  () => settings.getSettings().exitBandPct,
    onFrame: (t) => { chartBridge.onFrame(t); compartmentViz.onFrame(t); },
  });

  history.init({
    model,
    getElapsedMinutes: () => timer.getElapsedMinutes(),
    getPatient: () => model ? model.getPatient() : { weight: 70 },
    getWallClockStart: () => timer.getWallClockStart(),
    onEventTap: (evtId) => eventEditor.openEdit(evtId),
    getAnnotations: () => annotations,
    onNotationDelete: (id) => deleteAnnotation(id),
  });

  nextUp.init({
    model,
    getPatient: () => model ? model.getPatient() : { weight: 70 },
    getDrugIds: () => DRUG_IDS,
    getWallClockStart: () => timer.getWallClockStart(),
    getElapsedMinutes: () => timer.getElapsedMinutes(),
  });

  caseTotals.init({
    model,
    getPatient: () => model ? model.getPatient() : { weight: 70 },
    getDrugIds: () => DRUG_IDS,
    getElapsedMinutes: () => timer.getElapsedMinutes(),
    // Pump-window times follow the Log's ET/RT setting.
    getTimeMode: () => ((settings.getSettings().timeAxisMode ?? 'min') === 'rt' ? 'rt' : 'et'),
    getWallClockStart: () => timer.getWallClockStart(),
  });

  // Events-panel sub-toggle: Log (retrospective) / Next Up (prospective) /
  // Totals (what each drug has given).
  for (const view of EVENTS_VIEWS) {
    $(`hv-tab-${view}`)?.addEventListener('click', () => setEventsView(view));
  }

  // Seed the history log's time format from the persisted x-axis mode so it
  // renders correctly before the first rAF frame (no ET→RT flash on load).
  history.setTimeFormat((settings.getSettings().timeAxisMode ?? 'min') === 'rt' ? 'rt' : 'et');
  const btnHistoryTime = $('btn-history-time');
  if (btnHistoryTime) {
    // The history ET/RT button flips the shared real-time dimension. Turning
    // real-time off restores the chart's last non-'rt' tick style (min/h:min).
    // Reflection (spans, history rows, chart axis, on-chart button) flows from
    // chart-bridge onFrame; here we only write the setting + apply immediately.
    btnHistoryTime.addEventListener('click', () => {
      const cur = settings.getSettings();
      const isRt = (cur.timeAxisMode ?? 'min') === 'rt';
      const next = isRt ? chartBridge.getLastNonRtMode() : 'rt';
      settings.setSettings({ ...cur, timeAxisMode: next });
      if (chart) {
        const wc = timer.getWallClockStart();
        chart.setTimeAxisMode(next, wc ? wc.getTime() : null);
      }
    });
  }
  const btnHistoryEdit = $('btn-history-edit');
  if (btnHistoryEdit) {
    btnHistoryEdit.addEventListener('click', () => {
      const on = history.toggleEditMode();
      btnHistoryEdit.classList.toggle('active', on);
    });
  }

  const btnHistoryNotes = $('btn-history-notes');
  if (btnHistoryNotes) {
    const notesVerb = btnHistoryNotes.querySelector('.notes-verb');
    notesVerb.textContent = history.getNotationsVisible() ? 'Hide' : 'Show';
    btnHistoryNotes.addEventListener('click', () => {
      const on = history.toggleNotations();
      notesVerb.textContent = on ? 'Hide' : 'Show';
    });
  }

  const btnReconcile = $('btn-reconcile');
  if (btnReconcile) {
    btnReconcile.addEventListener('click', () => reconcileModal.open(selectedDrug));
  }

  initPortraitLayout();

  eventEditor.init({
    model,
    mode,
    timer,
    controls,
    refreshChart,
    getPatient: () => model ? model.getPatient() : { weight: 70 },
  });

  reconcileModal.init({
    model,
    timer,
    refreshChart,
    addAnnotation,
  });

  // Initialize warnings
  settings.init({
    model,
    getDrugIds: () => DRUG_IDS,
    getPatient:  () => model ? model.getPatient() : null,
    timer,
    // "Got it" on a popup is an acknowledgement everywhere — clear the matching
    // Next Up row rather than making the user tap it a second time.
    onDismiss: (evtId) => nextUp.markCleared(evtId),
    onMissedRecalculate: (drugId, missedEventTime) => {
      const ceTarget = mode.getCeTarget(drugId);
      if (!ceTarget) return;
      const tciMode     = setup.getTciMode ? setup.getTciMode() : 'cet-emulation';
      const quantConfig = getQuantizeConfig(drugId);
      const { ceTolerance } = settings.getSettings();
      model.clearFrom(drugId, missedEventTime);
      const currentTime = timer.getElapsedMinutes();
      const lastDelay   = tciModal.getLastDelay();
      const futureTime  = currentTime + lastDelay / 60;
      const { scheme } = model.planTCI(drugId, futureTime, ceTarget, { tciMode, ceTolerance, ...quantConfig });
      mode.set(drugId, 'tci');
      mode.setCeTarget(drugId, ceTarget);
      addAnnotation({ heading: 'TCI Recalculated', sub: 'Missed step — restarted from now' }, drugId);
      refreshChart();
      settings.dismissForDrug(drugId);
      if (scheme && scheme.length) tciModal.showFirstStepImmediate(scheme, drugId, { ceTarget, tciMode, ceTolerance, quantConfig }, lastDelay);
    },
  });

  // Wire settings modal (sliders, checkboxes, tabs, open/close)
  initSettingsUI({
    getSettings: () => settings.getSettings(),
    setSettings: s => settings.setSettings(s),
    // Mid-case pump max-rate change = a correction applied across the whole
    // case: sync the engine's bolus-delivery config to the new rate and
    // re-anchor every existing bolus's following step to its recomputed
    // bolus-end, then redraw. Dose (mg) is preserved; only delivery timing
    // moves. See js/sim/events/actions.js reanchorBolusDeliveries.
    onMaxPumpRateChange: (oldRate, newRate) => {
      if (!model || !(oldRate > 0) || !(newRate > 0) || oldRate === newRate) return;
      for (const drugId of DRUG_IDS) {
        model.refreshDrugConfig(drugId);
        model.reanchorBolusDeliveries(drugId, oldRate, newRate);
      }
      refreshChart();
    },
  });

  // Wire new case dialog
  const btnNewCase = $('btn-new-case');
  if (btnNewCase) btnNewCase.addEventListener('click', () => {
    $('modal-new-case').classList.add('open');
  });

  // Wire retrospective Analysis screen (teleports the chart canvas
  // into a side-by-side layout with the compartment visualization).
  $('btn-analyze')?.addEventListener('click', () => enterAnalysisScreen());
  $('btn-analysis-back')?.addEventListener('click', () => exitAnalysisScreen());

  // Drug-switcher buttons in the analysis topbar — programmatically click
  // the matching drug card so all the existing switch logic runs.
  document.querySelectorAll('.btn-analysis-drug').forEach(btn => {
    btn.addEventListener('click', () => {
      const drugId = btn.dataset.drug;
      if (!drugId) return;
      document.getElementById('drug-' + drugId)?.click();
      syncAnalysisDrugButtons();
    });
  });

  // Wire chart controls
  const btnChartReset = $('btn-chart-reset');
  if (btnChartReset) btnChartReset.addEventListener('click', () => {
    if (chart) chart.resetView();
  });
  const btnChartExpand = $('btn-chart-expand');
  if (btnChartExpand) btnChartExpand.addEventListener('click', () => {
    const sc = $('sim-content');
    const expanded = sc.classList.toggle('chart-expanded');
    btnChartExpand.textContent = expanded ? '⤡' : '⤢';
    btnChartExpand.title = expanded ? 'Restore split view' : 'Expand chart';
    btnChartExpand.classList.toggle('active', expanded);
    if (chart) setTimeout(() => chart.chart.resize(), 0);
  });
  const btnChartTooltip = $('btn-chart-tooltip');
  if (btnChartTooltip) btnChartTooltip.addEventListener('click', () => {
    if (chart) {
      const enabled = chart.toggleInspect();
      btnChartTooltip.classList.toggle('active', enabled);
    }
  });
  const btnChartEvents = $('btn-chart-events');
  if (btnChartEvents) btnChartEvents.addEventListener('click', () => {
    if (chart) {
      const enabled = chart.toggleEventAnnotations();
      btnChartEvents.classList.toggle('active', enabled);
    }
  });
  const btnChartGhosts = $('btn-chart-ghosts');
  if (btnChartGhosts) btnChartGhosts.addEventListener('click', () => {
    if (!chart) return;
    const enabled = chart.toggleGhostTraces();
    btnChartGhosts.classList.toggle('active', enabled);
    // Persist via the settings store so the toggle survives reload.
    const cur = settings.getSettings();
    settings.setSettings({ ...cur, ghostTracesEnabled: enabled });
    // Push fresh ghost curves immediately so toggling on doesn't wait
    // for the next refresh trigger (e.g. an event edit or rAF tick).
    chartBridge.refresh();
  });
  // On-chart x-axis time-scale cycle: min → h:min → real time → min. Persists
  // via the settings store (single source of truth, shared with the Settings →
  // Appearance segmented control). The button's label is reflected from the
  // setting by chart-bridge onFrame; here we persist + apply immediately.
  const btnChartTimeAxis = $('btn-chart-timeaxis');
  if (btnChartTimeAxis) btnChartTimeAxis.addEventListener('click', () => {
    const order = ['min', 'hmin', 'rt'];
    const cur = settings.getSettings();
    const next = order[(order.indexOf(cur.timeAxisMode ?? 'min') + 1) % order.length];
    settings.setSettings({ ...cur, timeAxisMode: next });
    if (chart) {
      const wc = timer.getWallClockStart();
      chart.setTimeAxisMode(next, wc ? wc.getTime() : null);
    }
  });
  const btnNewCaseConfirm = $('btn-new-case-confirm');
  if (btnNewCaseConfirm) btnNewCaseConfirm.addEventListener('click', () => {
    closeModal('modal-new-case');
    session.newCase();
    clearSetupSyncStatus();
  });
  const btnNewCaseCancel = $('btn-new-case-cancel');
  if (btnNewCaseCancel) btnNewCaseCancel.addEventListener('click', () => {
    closeModal('modal-new-case');
  });

  // Wire TCI delay and first-step countdown modals
  tciModal.initListeners();

  // Wire modal close (click overlay or Escape)
  document.querySelectorAll('.modal-overlay').forEach(o => {
    o.addEventListener('click', e => {
      if (e.target !== o) return;
      if (o.id === 'modal-tci-delay') tciModal.cleanupDelay();
      if (o.id === 'modal-tci-firststep') tciModal.cleanupFirstStep();
      o.classList.remove('open');
    });
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if ($('modal-tci-delay').classList.contains('open')) tciModal.cleanupDelay();
      if ($('modal-tci-firststep').classList.contains('open')) tciModal.cleanupFirstStep();
      document.querySelectorAll('.modal-overlay.open').forEach(m => m.classList.remove('open'));
    }
  });

  // Wire view tabs (chart/history) — basic toggle for now
  const viewChart = $('view-chart');
  const viewHistory = $('view-history');
  if (viewChart) viewChart.addEventListener('click', () => setView('chart'));
  if (viewHistory) viewHistory.addEventListener('click', () => setView('history'));

  // Orientation lock removed — portrait layout now supported on phones
}

function closeModal(id) {
  $(id).classList.remove('open');
}

/** The Events panel's sub-views; each has #hv-tab-<v> and #hv-view-<v>. */
const EVENTS_VIEWS = ['log', 'next', 'totals'];

/**
 * Switch the Events panel between the chronological Log, the Next Up
 * heads-up display and the Totals view. All live inside #panel-history, so
 * this is independent of setView's chart/history switching and of the tablet
 * split layout.
 */
function setEventsView(v) {
  const view = EVENTS_VIEWS.includes(v) ? v : 'log';
  for (const k of EVENTS_VIEWS) {
    $(`hv-tab-${k}`)?.classList.toggle('active', k === view);
    $(`hv-view-${k}`)?.classList.toggle('active', k === view);
  }
  nextUp.setActive(view === 'next');
  caseTotals.setActive(view === 'totals');   // renders on activation
  if (view === 'next') nextUp.render(timer.getElapsedMinutes());
  else if (view === 'log') history.scrollToNow();
}

function setView(v) {
  // Tab buttons (kept in sync even on tablet in case of resize back to phone)
  $('view-chart').classList.toggle('active', v === 'chart');
  $('view-history').classList.toggle('active', v === 'history');
  // On tablet (split layout ≥1020px), both panels are always visible via CSS
  if (window.innerWidth < 1020) {
    $('panel-chart').classList.toggle('active', v === 'chart');
    $('panel-history').classList.toggle('active', v === 'history');
  }
}

// ---- Expose for shim compatibility and debugging ----
window.__tciSim = {
  get model() { return model; },
  get timer() { return timer; },
  get controls() { return controls; },
  addAnnotation,
};

// ---- Go ----
try {
  boot();
  window.__tciSimLoaded = true;
  console.log('[TCI Sim] app.js loaded successfully');
} catch (err) {
  console.error('[TCI Sim] boot failed:', err);
  const el = document.getElementById('derived-bar');
  if (el) {
    el.style.display = 'flex';
    el.innerHTML = `<div style="color:red;font-size:12px">App failed to initialize: ${err.message}</div>`;
  }
}
