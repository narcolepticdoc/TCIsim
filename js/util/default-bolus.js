/**
 * default-bolus.js — Each drug's default bolus: set on the setup screen,
 * prefilled into the in-case Bolus keypad.
 *
 * The user's request: "default bolus amounts that will prepopulate the bolus
 * dialogs for each drug the first time a bolus is requested". The keypad offers
 * the last bolus given from it in this case (`tci_lastBolus_{drug}`, cleared
 * when a case begins), and this default only until there is one. So the first
 * Bolus of a case opens on the default, and later ones on the last bolus, as
 * before. Opening the keypad and cancelling gives nothing, so the next open
 * still shows the default.
 *
 * Stored like a starting-dose entry, `{value, unit}` in display units, so
 * "0.5 mg/kg" scales with each patient (dose-template.js does the same). It is
 * a setup default, not case state: it persists across cases,
 * `resetCaseCarryOver` never touches it, and it syncs with the preferences
 * (prefs-sync.js).
 *
 * An mL default converts at the live case's pump concentration: units.js's
 * default, and the same thing a keypad entry in mL does.
 */

import { toCanonical, getAllowedUnits } from './units.js';

/** localStorage key for a drug's default bolus (JSON `{value, unit}`). */
export function defaultBolusKey(drugId) {
  return `tci-pref-defaultBolus-${drugId}`;
}

/**
 * A stored or entered default, checked: a positive finite value in one of the
 * drug's bolus units. Anything else (missing, garbage, a unit the drug doesn't
 * offer) is null. Never throws.
 *
 * @returns {{value:number, unit:string}|null}
 */
export function normalizeDefaultBolus(drugId, raw) {
  if (!raw || typeof raw !== 'object') return null;
  const { value, unit } = raw;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  let allowed;
  try { allowed = getAllowedUnits(drugId, 'bolus'); } catch (e) { return null; }
  if (typeof unit !== 'string' || !allowed.includes(unit)) return null;
  return { value, unit };
}

/** The drug's default bolus, or null when none is set. */
export function loadDefaultBolus(drugId) {
  try {
    const json = localStorage.getItem(defaultBolusKey(drugId));
    return json ? normalizeDefaultBolus(drugId, JSON.parse(json)) : null;
  } catch (e) {
    return null;
  }
}

/** Set the drug's default bolus, or clear it with null (or anything invalid). */
export function saveDefaultBolus(drugId, entry) {
  const norm = normalizeDefaultBolus(drugId, entry);
  try {
    if (norm) localStorage.setItem(defaultBolusKey(drugId), JSON.stringify(norm));
    else localStorage.removeItem(defaultBolusKey(drugId));
  } catch (e) {}
  return norm;
}

/**
 * The drug's default bolus in canonical mg, or null when none is set or it
 * can't be converted.
 *
 * @param {string} drugId
 * @param {Object} ctx - `{ weightKg }`; pass `concentration` only for a
 *   context other than the live case (units.js CLAUDE.md invariant)
 */
export function defaultBolusMg(drugId, ctx = {}) {
  const d = loadDefaultBolus(drugId);
  if (!d) return null;
  try {
    const mg = toCanonical(d.value, d.unit, drugId, 'bolus', ctx).value;
    return Number.isFinite(mg) && mg > 0 ? mg : null;
  } catch (e) {
    return null;
  }
}
