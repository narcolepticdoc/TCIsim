/**
 * units.js — Unit Conversion Layer
 * 
 * Functions for converting between display units and canonical
 * (engine) units. No DOM. Used by keypad, drug panel, history panel,
 * chart labels — anywhere units are displayed or entered.
 *
 * mL and mL/h need a concentration. A caller converting for some other
 * context (a planner config, a dose template) passes `ctx.concentration`;
 * everyone else gets the drug's live pump concentration — the one the case
 * is running at, which session.restore() installs from the saved case. The
 * fallback used to be the DRUG_DEFS default, and ten call sites passed no
 * concentration, so a 2% propofol case read and wrote every mL figure at 1%:
 * 50 mL/h typed into the keypad was simulated as half the drug.
 * 
 * Canonical units (what the engine uses):
 *   bolus:    mg
 *   rate:     mg/min
 *   ceTarget: mcg/mL
 * 
 * Display units (what the clinician sees):
 *   Propofol bolus:  mg, mcg/kg, mL
 *   Propofol rate:   mL/h, mcg/kg/min, mg/min
 *   Fentanyl bolus:  mcg, mcg/kg, mL
 *   Fentanyl rate:   mcg/kg/min, mcg/h, mL/h
 *   etc. (configured in constants.js DRUG_TASK_UNITS)
 *
 * Report units (the Totals tab's averages) may go beyond the keypad's list:
 *   Fentanyl rate:   mcg/kg/h, mcg/h
 *   Ketamine rate:   mg/kg/h, mg/h
 * The conversions accept them; the keypad (getAllowedUnits) never offers them.
 */

import { DRUG_TASK_UNITS, getPumpSettings } from './constants.js';

// ---- Public API ----

/**
 * Convert from a display unit to the canonical (engine) unit.
 * 
 * @param {number} value - Value in display units
 * @param {string} displayUnit - The display unit string
 * @param {string} drugId - e.g. 'propofol'
 * @param {string} task - 'bolus' | 'rate' | 'ceTarget'
 * @param {Object} ctx - { weightKg, concentration? }
 * @returns {{ value: number, unit: string }} Canonical value and unit
 */
export function toCanonical(value, displayUnit, drugId, task, ctx = {}) {
  const config = getConfig(drugId, task);
  checkAllowed(displayUnit, config, drugId, task);

  if (displayUnit === config.canonical) {
    return { value, unit: config.canonical };
  }

  const conc = ctx.concentration || getPumpSettings(drugId).concentration;
  const wt = ctx.weightKg;

  const result = convert(value, displayUnit, config.canonical, task, wt, conc);
  return { value: result, unit: config.canonical };
}

/**
 * Convert from canonical unit back to a display unit.
 * 
 * @param {number} value - Value in canonical units
 * @param {string} displayUnit - Desired display unit
 * @param {string} drugId
 * @param {string} task
 * @param {Object} ctx - { weightKg, concentration? }
 * @returns {number} Value in display units
 */
export function fromCanonical(value, displayUnit, drugId, task, ctx = {}) {
  const config = getConfig(drugId, task);
  checkAllowed(displayUnit, config, drugId, task);

  if (displayUnit === config.canonical) return value;

  const conc = ctx.concentration || getPumpSettings(drugId).concentration;
  const wt = ctx.weightKg;

  return convert(value, config.canonical, displayUnit, task, wt, conc);
}

/**
 * Get the canonical unit string for a drug/task.
 */
export function getCanonicalUnit(drugId, task) {
  return DRUG_TASK_UNITS[drugId]?.[task]?.canonical || null;
}

/**
 * Get the list of allowed display units for a drug/task.
 */
export function getAllowedUnits(drugId, task) {
  return DRUG_TASK_UNITS[drugId]?.[task]?.allowed || [];
}

/**
 * Get the fixed units a summary states a drug/task in (the Totals average),
 * or null when the drug has none and the summary follows the working unit.
 */
export function getReportUnits(drugId, task) {
  return DRUG_TASK_UNITS[drugId]?.[task]?.reportUnits || null;
}

/**
 * Get the default display unit for a drug/task.
 */
export function getDefaultUnit(drugId, task) {
  const cfg = DRUG_TASK_UNITS[drugId]?.[task];
  if (!cfg) return null;
  return cfg.defaultDisplay || cfg.allowed[0];
}

/**
 * Get the localStorage preference key for a drug/task's unit selection.
 *
 * This is the *working* (in-case) key: the keypad/event-editor/drug-panel
 * read and write it, so mid-case unit swaps stick for the rest of the case
 * and survive save/restore. It is reseeded from the setup default on New Case.
 */
export function getPrefKey(drugId, task) {
  return DRUG_TASK_UNITS[drugId]?.[task]?.prefKey || null;
}

/**
 * Resolve the *working* (in-case) display unit for a drug/task: the value the
 * user last selected if it is still a legal unit for that task, otherwise the
 * static default.
 *
 * This is the unit anything showing a dose back to the user should format in —
 * the drug panel's step bar, warning popups, the planning-mode readouts, the
 * redose button. Reads through a try/catch because a locked-down or full
 * localStorage must degrade to the default rather than throw mid-render.
 */
export function getWorkingUnit(drugId, task) {
  const key = getPrefKey(drugId, task);
  if (key) {
    try {
      const saved = localStorage.getItem(key);
      if (saved && getAllowedUnits(drugId, task).includes(saved)) return saved;
    } catch (e) { /* fall through to the default */ }
  }
  return getDefaultUnit(drugId, task);
}

/**
 * Get the localStorage preference key for a drug/task's *setup default* unit.
 *
 * Distinct from the working key (`getPrefKey`) so the new-case setup screen
 * owns a persistent default that mid-case swaps can't overwrite. Returns null
 * when the drug/task has no persisted preference.
 */
export function getDefaultPrefKey(drugId, task) {
  const base = getPrefKey(drugId, task);
  return base ? `${base}-default` : null;
}

/**
 * Resolve the setup-screen default display unit for a drug/task: the value
 * stored under the default key if valid, otherwise the static default.
 */
export function getSetupDefaultUnit(drugId, task) {
  const key = getDefaultPrefKey(drugId, task);
  if (key) {
    try {
      const saved = localStorage.getItem(key);
      if (saved && getAllowedUnits(drugId, task).includes(saved)) return saved;
    } catch (e) {}
  }
  return getDefaultUnit(drugId, task);
}

/**
 * Get the quantization step size for a drug/task/display-unit.
 * Returns null when no step is defined for that unit.
 */
export function getQuantStep(drugId, task, displayUnit) {
  return DRUG_TASK_UNITS[drugId]?.[task]?.quantSteps?.[displayUnit] ?? null;
}

/**
 * Quantize a canonical value by rounding it to the nearest step defined
 * for the given display unit, then converting back to canonical.
 *
 * The TCI planner uses this inside its iteration loops so that every
 * subsequent engine.advance() call sees the value the pump will actually
 * deliver — preventing the stacking errors that would result from
 * post-hoc rounding of the planner's final output.
 *
 * When no step is defined (or the input is non-finite), the canonical
 * value is returned unchanged — callers can invoke this unconditionally.
 *
 * @param {number} canonicalValue - value in canonical units (mg, mg/min, ...)
 * @param {string} displayUnit    - target display unit (e.g. 'mL/h')
 * @param {string} drugId
 * @param {string} task           - 'bolus' | 'rate'
 * @param {Object} ctx            - { weightKg, concentration }
 * @param {number} [stepOverride] - snap on this display-unit step instead of
 *   the drug/task default (e.g. a finer maintenance-tail grid). null = default.
 * @returns {number} canonical value snapped to the display-unit grid
 */
export function quantizeInDisplay(canonicalValue, displayUnit, drugId, task, ctx = {}, stepOverride = null) {
  const step = stepOverride != null ? stepOverride : getQuantStep(drugId, task, displayUnit);
  if (!step || !Number.isFinite(canonicalValue)) return canonicalValue;
  const displayVal = fromCanonical(canonicalValue, displayUnit, drugId, task, ctx);
  const snapped = Math.round(displayVal / step) * step;
  if (!Number.isFinite(snapped)) return canonicalValue;
  return toCanonical(snapped, displayUnit, drugId, task, ctx).value;
}

/**
 * Read the current quantize-in-display configuration for a drug from
 * localStorage. Falls back to defaults when no preference is stored or
 * the stored unit is no longer in the allowed list.
 *
 * Pass an explicit boolean as `enabledOverride` to bypass the localStorage
 * read — used by the Set Target modal so a per-plan override can flip the
 * rounding flag without touching the persisted global setting.
 *
 * @param {string} drugId
 * @param {boolean} [enabledOverride] - if a boolean, overrides the global flag
 * @returns {Object} { quantizeInDisplay, bolusDisplayUnit?, rateDisplayUnit? }
 */
export function getQuantizeConfig(drugId, enabledOverride) {
  let enabled;
  if (typeof enabledOverride === 'boolean') {
    enabled = enabledOverride;
  } else {
    enabled = false;
    try { enabled = localStorage.getItem('tci-pref-quantizeInDisplay') === 'true'; }
    catch (e) { /* ignore */ }
  }
  if (!enabled) return { quantizeInDisplay: false };

  const bolusKey = getPrefKey(drugId, 'bolus');
  const rateKey  = getPrefKey(drugId, 'rate');
  let bolusDisplayUnit = null, rateDisplayUnit = null;
  try {
    if (bolusKey) bolusDisplayUnit = localStorage.getItem(bolusKey);
    if (rateKey)  rateDisplayUnit  = localStorage.getItem(rateKey);
  } catch (e) { /* ignore */ }

  const bolusAllowed = getAllowedUnits(drugId, 'bolus');
  const rateAllowed  = getAllowedUnits(drugId, 'rate');
  if (!bolusDisplayUnit || !bolusAllowed.includes(bolusDisplayUnit))
    bolusDisplayUnit = getDefaultUnit(drugId, 'bolus');
  if (!rateDisplayUnit || !rateAllowed.includes(rateDisplayUnit))
    rateDisplayUnit = getDefaultUnit(drugId, 'rate');

  return { quantizeInDisplay: true, bolusDisplayUnit, rateDisplayUnit };
}

/**
 * Format the rounding-note line shown next to the "Round in display units"
 * checkbox. Mirrors the setup-screen note so the keypad modal and setup
 * screen describe the same grid using the same wording.
 *
 * @param {string} drugId
 * @param {boolean} enabled - the live checkbox state
 * @param {Object} [opts]
 * @param {string} [opts.bolusUnit] - override the resolved bolus display unit
 * @param {string} [opts.rateUnit]  - override the resolved rate display unit
 * @returns {string}
 */
export function getRoundingNoteText(drugId, enabled, opts = {}) {
  if (!enabled) {
    return 'Planner rounds in engine-canonical units (mg / mg/min). ' +
      'Enable rounding to align with your selected display units.';
  }
  const cfg = getQuantizeConfig(drugId, true);
  const bolusUnit = opts.bolusUnit || cfg.bolusDisplayUnit || getDefaultUnit(drugId, 'bolus');
  const rateUnit  = opts.rateUnit  || cfg.rateDisplayUnit  || getDefaultUnit(drugId, 'rate');
  const bolusStep = getQuantStep(drugId, 'bolus', bolusUnit);
  const rateStep  = getQuantStep(drugId, 'rate',  rateUnit);
  const fmt = (s) => Number.isInteger(s) ? String(s) : String(parseFloat(s.toFixed(4)));
  const bolusPart = bolusStep != null
    ? `bolus → nearest ${fmt(bolusStep)} ${bolusUnit}`
    : `bolus → ${bolusUnit} (no rounding)`;
  const ratePart = rateStep != null
    ? `rate → nearest ${fmt(rateStep)} ${rateUnit}`
    : `rate → ${rateUnit} (no rounding)`;
  return `Plan rounds to: ${bolusPart}, ${ratePart}`;
}

/**
 * Format a value with appropriate decimal places for its unit.
 * 
 * @param {number} value
 * @param {string} unit
 * @returns {string}
 */
// Display precision cap per unit. Trailing zeros are stripped after rounding
// (25.0 → 25, 0.10 → 0.1) so the cap bounds noise without forcing decimals.
const UNIT_DECIMALS = {
  'mL/h': 1, 'mcg/kg/min': 1, 'mcg/kg': 1, 'mg/min': 2, 'mg': 1, 'mcg': 1,
  'mL': 1, 'mcg/mL': 2, 'ng/mL': 1, 'mcg/h': 1, 'mg/kg': 2, 'mg/kg/h': 1,
  'mcg/kg/h': 1, 'mg/h': 1,
};

export function formatValue(value, unit) {
  const dp = UNIT_DECIMALS[unit] ?? 2;
  // Round to the unit's precision, then drop trailing zeros: 25.0 → 25,
  // 0.10 → 0.1, 25.50 → 25.5. parseFloat→String is the codebase idiom.
  return parseFloat(value.toFixed(dp)).toString();
}

/**
 * Format at the unit's display precision and KEEP trailing zeros: 131.0 stays
 * "131.0" where formatValue gives "131". For a readout that repaints in place
 * as its number moves (the Totals tab's average rates). formatValue's string
 * loses two characters every time the value crosses a whole number, and the
 * line around it re-flows. The drug cards' live Ce readouts keep fixed
 * decimals for the same reason.
 */
export function formatValueFixed(value, unit) {
  return value.toFixed(UNIT_DECIMALS[unit] ?? 2);
}

/**
 * Decimal places needed to write `step` exactly (0.05 → 2, 0.1 → 1, 10 → 0).
 * Capped at 4; falls back to 2 for a non-positive or non-finite step.
 */
export function decimalsForStep(step) {
  if (!Number.isFinite(step) || step <= 0) return 2;
  if (step >= 1) return 0;
  // toPrecision first so float noise (0.1+0.2 → 0.30000000000000004) doesn't
  // report 17 decimals.
  const s = step.toPrecision(12).replace(/0+$/, '');
  const dot = s.indexOf('.');
  return dot < 0 ? 0 : Math.min(4, s.length - dot - 1);
}

/**
 * Format a value at the precision its TITRATION STEP implies, rather than the
 * unit's general display precision.
 *
 * The two differ where a unit spans very different clinical ranges. `ng/mL`
 * carries 1 decimal — right for ketamine at 800 ng/mL, but it quantises
 * fentanyl to 0.1 ng/mL steps across a range that rarely passes 1, which is
 * far too coarse to titrate against. Driving the precision from the drug's own
 * step gives fentanyl 0.05 (2 dp) and ketamine 10 (0 dp) from one rule.
 *
 * Only used where a value is being *set* by stepping or dragging. Readouts and
 * history keep formatValue's per-unit convention.
 */
export function formatValueStep(value, unit, step) {
  if (!(step > 0)) return formatValue(value, unit);
  return parseFloat(value.toFixed(decimalsForStep(step))).toString();
}

/**
 * Format a value for an ENTRY BUFFER — a keypad or event-editor field that is
 * echoing back a value the user already set, and that they may confirm again
 * untouched.
 *
 * Neither of the two formatters above is right on its own here:
 *
 *   formatValue     rounds to the unit's general display cap, which is blind to
 *                   the drug's titration grid. A fentanyl redose threshold of
 *                   0.35 ng/mL (grid 0.05) came back as 0.3 — confirming the
 *                   prefill silently moved the threshold.
 *   formatValueStep rounds to the grid, which is *coarser* than the cap for
 *                   drugs whose grid is wide: a 22.5 mg propofol bolus (grid
 *                   1 mg) would come back as 23.
 *
 * So take the finer of the two. Echoing a value back may never lose precision
 * the user could have entered; only a deliberate titration (formatValueStep,
 * via keypad.setCanonical) may snap to the grid.
 *
 * A positive value also never renders as '0': a conversion into an
 * unsuitable unit (3 mcg/h of fentanyl is 0.00076 mcg/kg/min) widens to about
 * two significant figures instead, so the buffer shows a small number rather
 * than a zero the user might confirm.
 *
 * @param {number} value - display-unit value
 * @param {string} unit
 * @param {?number} [step] - the drug/task grid for this unit (getQuantStep);
 *   null/absent falls back to the unit's display cap alone.
 */
export function formatValueEntry(value, unit, step) {
  if (!Number.isFinite(value)) return formatValue(value, unit);
  let dp = UNIT_DECIMALS[unit] ?? 2;
  if (step > 0) dp = Math.max(dp, decimalsForStep(step));
  let out = parseFloat(value.toFixed(dp));
  if (out === 0 && value > 0) {
    // Two significant figures: one decimal past the value's leading digit.
    dp = Math.min(10, 1 - Math.floor(Math.log10(value)));
    out = parseFloat(value.toFixed(dp));
  }
  return out.toString();
}

/**
 * Show a value the user entered and the app stored, as it was entered: a
 * readout of a setting, not a live quantity. Used by the setup screen's
 * Starting Doses and Default bolus buttons, and a starting dose's history label.
 *
 * Neither of the formatters above is right here. The keypad buffer has no
 * decimal limit, so the stored number can be finer than both:
 *
 *   formatValue      showed a 0.25 mcg/kg fentanyl starting bolus as 0.3,
 *                    while 0.25 was what was stored and given.
 *   formatValueEntry rounds to the finer of cap and grid, which still shows a
 *                    typed 0.125 mcg/kg (grid 0.25) as 0.13.
 *
 * Every digit is kept, to 4 decimals (which also clears float noise: 0.1 + 0.2
 * reads 0.3). A positive value never renders as '0'; it falls back to
 * formatValueEntry's two significant figures.
 *
 * @param {number} value - display-unit value, as stored
 * @param {string} unit
 */
export function formatValueStored(value, unit) {
  if (!Number.isFinite(value)) return formatValue(value, unit);
  const out = parseFloat(value.toFixed(4));
  if (out === 0 && value > 0) return formatValueEntry(value, unit);
  return out.toString();
}

/**
 * Format a value with its unit as a single token that never wraps between the
 * number and the unit (non-breaking space). Use anywhere a "value unit" pair
 * is displayed in flowing text — e.g. the event-log notations.
 */
export function formatValueUnit(value, unit) {
  return `${formatValue(value, unit)}\u00A0${unit}`;
}

// ---- Internal ----

function getConfig(drugId, task) {
  const config = DRUG_TASK_UNITS[drugId]?.[task];
  if (!config) throw new Error(`No unit config for ${drugId}/${task}`);
  return config;
}

function checkAllowed(unit, config, drugId, task) {
  if (!config.allowed.includes(unit) && !config.reportUnits?.includes(unit)) {
    throw new Error(`Unit '${unit}' not allowed for ${drugId}/${task}. Allowed: ${config.allowed.join(', ')}`);
  }
}

/**
 * Core conversion between any two units for a given task.
 * Routes through canonical as intermediate if needed.
 * 
 * All conversions go: fromUnit → mg (or mg/min or mcg/mL) → toUnit
 */
function convert(value, fromUnit, toUnit, task, weightKg, concMgMl) {
  // Normalize to canonical first, then to target
  const canonical = toBase(value, fromUnit, task, weightKg, concMgMl);
  return fromBase(canonical, toUnit, task, weightKg, concMgMl);
}

/**
 * Convert any unit to the canonical base for its task.
 */
function toBase(value, unit, task, wt, conc) {
  // ---- Bolus: canonical = mg ----
  if (task === 'bolus') {
    if (unit === 'mg') return value;
    if (unit === 'mcg') return value / 1000;
    if (unit === 'mcg/kg') {
      if (!wt) throw new Error('weightKg required for mcg/kg conversion');
      return value * wt / 1000;
    }
    if (unit === 'mg/kg') {
      if (!wt) throw new Error('weightKg required for mg/kg conversion');
      return value * wt;
    }
    if (unit === 'mL') {
      if (!conc) throw new Error('concentration required for mL conversion');
      return value * conc;
    }
  }

  // ---- Rate: canonical = mg/min ----
  if (task === 'rate') {
    if (unit === 'mg/min') return value;
    if (unit === 'mcg/kg/min') {
      if (!wt) throw new Error('weightKg required for mcg/kg/min conversion');
      return value * wt / 1000;
    }
    if (unit === 'mL/h') {
      if (!conc) throw new Error('concentration required for mL/h conversion');
      return value * conc / 60;
    }
    if (unit === 'mcg/h') {
      return value / 1000 / 60; // mcg/h → mg/h → mg/min
    }
    if (unit === 'mg/kg/h') {
      if (!wt) throw new Error('weightKg required for mg/kg/h conversion');
      return value * wt / 60; // mg/kg/h → mg/h → mg/min
    }
    if (unit === 'mcg/kg/h') {
      if (!wt) throw new Error('weightKg required for mcg/kg/h conversion');
      return value * wt / 1000 / 60; // mcg/kg/h → mcg/h → mg/h → mg/min
    }
    if (unit === 'mg/h') {
      return value / 60; // mg/h → mg/min
    }
  }

  // ---- Ce target: canonical = mcg/mL ----
  if (task === 'ceTarget') {
    if (unit === 'mcg/mL') return value;
    if (unit === 'ng/mL') return value / 1000;
  }

  throw new Error(`Cannot convert ${unit} to canonical for task ${task}`);
}

/**
 * Convert from canonical base to any display unit.
 */
function fromBase(value, unit, task, wt, conc) {
  // ---- Bolus: from mg ----
  if (task === 'bolus') {
    if (unit === 'mg') return value;
    if (unit === 'mcg') return value * 1000;
    if (unit === 'mcg/kg') {
      if (!wt) throw new Error('weightKg required for mcg/kg conversion');
      return value * 1000 / wt;
    }
    if (unit === 'mg/kg') {
      if (!wt) throw new Error('weightKg required for mg/kg conversion');
      return value / wt;
    }
    if (unit === 'mL') {
      if (!conc) throw new Error('concentration required for mL conversion');
      return value / conc;
    }
  }

  // ---- Rate: from mg/min ----
  if (task === 'rate') {
    if (unit === 'mg/min') return value;
    if (unit === 'mcg/kg/min') {
      if (!wt) throw new Error('weightKg required for mcg/kg/min conversion');
      return value * 1000 / wt;
    }
    if (unit === 'mL/h') {
      if (!conc) throw new Error('concentration required for mL/h conversion');
      return value * 60 / conc;
    }
    if (unit === 'mcg/h') {
      return value * 1000 * 60; // mg/min → mcg/min → mcg/h
    }
    if (unit === 'mg/kg/h') {
      if (!wt) throw new Error('weightKg required for mg/kg/h conversion');
      return value * 60 / wt; // mg/min → mg/h → mg/kg/h
    }
    if (unit === 'mcg/kg/h') {
      if (!wt) throw new Error('weightKg required for mcg/kg/h conversion');
      return value * 1000 * 60 / wt; // mg/min → mcg/h → mcg/kg/h
    }
    if (unit === 'mg/h') {
      return value * 60; // mg/min → mg/h
    }
  }

  // ---- Ce target: from mcg/mL ----
  if (task === 'ceTarget') {
    if (unit === 'mcg/mL') return value;
    if (unit === 'ng/mL') return value * 1000;
  }

  throw new Error(`Cannot convert canonical to ${unit} for task ${task}`);
}
