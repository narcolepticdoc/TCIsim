/**
 * time-picker.js — Shared case-time / real-time picker for modals.
 *
 * Extracted from event-editor.js and reconcile-modal.js, which carried
 * near-identical copies. One factory, parameterized by the only deliberate
 * divergences between the two:
 *   - labelStyle: 'prefix' (`= RT h:mm`, event editor) vs
 *                 'suffix' (`= h:mm RT`, reconcile modal)
 *   - isRunning: the "real" tab enable source — controls.isCaseStarted()
 *     (event editor) vs wall-clock presence (reconcile modal)
 *
 * The case↔real unit toggle round-trips the in-progress selection through
 * case minutes (CLAUDE.md: unit toggles convert, they don't clear).
 *
 * A real-time pick is resolved against the live case, not pinned to the start's
 * calendar day: in a case that crosses midnight, 00:30 is after the 23:00 start,
 * not 22.5 h before it (see util/clock-time.js).
 *
 * Every dialog that offers case time or real time opens in whichever the user
 * last entered a time with (getTimeEntryUnit, below), the clock popover's
 * Elapsed Time / Start Time tabs included.
 */

import { resolveCaseClockTime } from '../util/clock-time.js';

const $ = (id) => document.getElementById(id);

// ---- Last-used case/real choice ----

/**
 * One choice shared by every time-entry dialog that offers case time or real
 * time: Add/Edit Event, Dose Reconciliation, and the clock popover (Elapsed
 * Time is case time, Start Time is real time). Each opens in the last one used
 * in any of them.
 *
 * "Used" means an entry was committed with it (Save, Confirm, Apply), not a
 * toggle the user then cancelled, and only while real time was on offer: a
 * pre-case entry, where the Real tab is disabled, is not a choice and must not
 * overwrite one.
 */
export const TIME_ENTRY_UNIT_KEY = 'tci-pref-time-entry-unit';

/** @returns {'case'|'real'|null} null when nothing has been used yet */
export function getTimeEntryUnit() {
  try {
    const v = localStorage.getItem(TIME_ENTRY_UNIT_KEY);
    return v === 'case' || v === 'real' ? v : null;
  } catch (e) { return null; }
}

/** @param {'case'|'real'} unit */
export function setTimeEntryUnit(unit) {
  if (unit !== 'case' && unit !== 'real') return;
  try { localStorage.setItem(TIME_ENTRY_UNIT_KEY, unit); } catch (e) {}
}

export function buildTimeSelect(selectEl, count, padLen, selectedVal, onchange) {
  if (!selectEl) return;
  selectEl.innerHTML = '';
  for (let i = 0; i < count; i++) {
    const opt = document.createElement('option');
    opt.value = i;
    opt.textContent = String(i).padStart(padLen, '0');
    if (i === selectedVal) opt.selected = true;
    selectEl.appendChild(opt);
  }
  selectEl.onchange = onchange;
}

export function getSelectInt(id) {
  const el = $(id);
  return el ? parseInt(el.value, 10) || 0 : 0;
}

/**
 * Case minutes → the [hours, minutes] the selects show. Rounds once, on the
 * total: rounding only the minutes turned 59.6 into 0:60, which matches no
 * option, so the select fell back to 00 and read 0:00 — an hour early.
 */
function splitHM(minutes) {
  const total = Math.round(minutes);
  return [Math.floor(total / 60), total % 60];
}

/**
 * Hour options for a case-time select: 0–23, and never too few for the hour
 * shown. Past ET 24:00 the hour had no option, the select fell back to 00, and
 * saving the event moved it back by all of its hours.
 */
function caseHourCount(h) {
  return Math.max(24, h + 1);
}

/**
 * Minute options for a minutes-only case-time select: a day's worth, and never
 * too few for the minute shown (the same rule as caseHourCount).
 */
export function caseMinuteCount(totalMin) {
  return Math.max(24 * 60, totalMin + 1);
}

/**
 * The case-time entry format that mirrors the chart's time axis: 'min' when
 * the axis reads straight minutes, else 'hmin' (h:min, and real time, whose
 * case-time counterpart is h:min).
 */
export function caseTimeFormatFor(timeAxisMode) {
  return timeAxisMode === 'min' ? 'min' : 'hmin';
}

/**
 * Show an hours + minutes select pair as h:mm (both selects and the ':'
 * between them) or as minutes only (the hours select and ':' hidden, the
 * hours select held at 0 so hours × 60 + minutes still reads the total).
 */
export function fillCaseTimeSelects(hoursEl, minutesEl, totalMin, format, onchange) {
  const total = Math.max(0, Math.round(totalMin));
  const minutesOnly = format === 'min';
  if (minutesOnly) {
    buildTimeSelect(hoursEl, 1, 2, 0, onchange);
    buildTimeSelect(minutesEl, caseMinuteCount(total), 1, total, onchange);
  } else {
    const [h, m] = splitHM(total);
    buildTimeSelect(hoursEl, caseHourCount(h), 2, h, onchange);
    buildTimeSelect(minutesEl, 60, 2, m, onchange);
  }
  showHoursPart(hoursEl, !minutesOnly);
}

function showHoursPart(hoursEl, show) {
  if (!hoursEl) return;
  if (hoursEl.style) hoursEl.style.display = show ? '' : 'none';
  const sep = hoursEl.nextElementSibling;
  if (sep && sep.classList && sep.classList.contains('ee-time-sep') && sep.style) {
    sep.style.display = show ? '' : 'none';
  }
}

/**
 * @param {Object} cfg
 * @param {string} cfg.hoursId        - <select> id for hours
 * @param {string} cfg.minutesId      - <select> id for minutes
 * @param {string} cfg.unitRowSel     - querySelector for the case/real .tp-unit buttons
 * @param {string} cfg.conversionId   - element id for the conversion label
 * @param {Function} cfg.getWallClockStart - () => Date|null
 * @param {Function} cfg.getNowMinutes - () => current case time (min); a real-time
 *                                       pick is read relative to it across midnight
 * @param {Function} cfg.isRunning    - () => boolean ("real" tab enabled + case→RT label)
 * @param {'prefix'|'suffix'} cfg.labelStyle
 * @param {Function} [cfg.onChange]   - called after any select change or unit toggle
 * @param {Function} [cfg.getCaseFormat] - () => 'hmin'|'min': case time as h:mm
 *                                       or as minutes only (caseTimeFormatFor
 *                                       the chart's time axis). Default 'hmin'.
 * @returns {{ open, setCaseMinutes, getCaseMinutes, setUnit, getUnit, rememberUnit,
 *             wireUnitButtons }}
 */
export function makeTimePicker({
  hoursId, minutesId, unitRowSel, conversionId,
  getWallClockStart, getNowMinutes, isRunning, labelStyle, onChange, getCaseFormat,
}) {
  let timeUnit = 'case'; // 'case' | 'real'
  const caseFormat = () => (getCaseFormat && getCaseFormat() === 'min' ? 'min' : 'hmin');

  function fillCase(caseMin) {
    fillCaseTimeSelects($(hoursId), $(minutesId), caseMin, caseFormat(), handleSelectChange);
  }

  const wallStart = () => (getWallClockStart ? getWallClockStart() : null);
  // The Real tab is usable: enabled (isRunning) and with a start to read against.
  const realAvailable = () => !!(isRunning() && wallStart());

  function fmtLabel(kind /* 'RT' | 'ET' */, h, mStr) {
    return labelStyle === 'suffix' ? `= ${h}:${mStr} ${kind}` : `= ${kind} ${h}:${mStr}`;
  }

  // The case-time side of the conversion label, in the entry's own format.
  function fmtCaseLabel(caseMin) {
    if (caseFormat() === 'min') {
      const t = Math.round(caseMin);
      return labelStyle === 'suffix' ? `= ${t} min ET` : `= ET ${t} min`;
    }
    const [h, m] = splitHM(caseMin);
    return fmtLabel('ET', h, String(m).padStart(2, '0'));
  }

  function handleSelectChange() {
    updateConversion();
    if (onChange) onChange();
  }

  function syncUnitButtons() {
    const running = isRunning();
    document.querySelectorAll(unitRowSel).forEach(btn => {
      btn.classList.toggle('active', btn.dataset.unit === timeUnit);
      if (btn.dataset.unit === 'real') btn.disabled = !running;
    });
  }

  function getCaseMinutes() {
    if (timeUnit === 'case') {
      return getSelectInt(hoursId) * 60 + getSelectInt(minutesId);
    }
    const ws = wallStart();
    if (!ws) return getSelectInt(hoursId) * 60 + getSelectInt(minutesId);
    const nowMin = getNowMinutes ? getNowMinutes() : 0;
    const target = resolveCaseClockTime(getSelectInt(hoursId), getSelectInt(minutesId),
      ws, new Date(ws.getTime() + nowMin * 60000));
    // A time before the start still clamps onto it.
    return Math.max(0, (target - ws) / 60000);
  }

  function updateConversion() {
    const cv = $(conversionId);
    if (!cv) return;
    const ws = wallStart();
    if (timeUnit === 'case') {
      const caseMin = getSelectInt(hoursId) * 60 + getSelectInt(minutesId);
      if (isRunning() && ws) {
        const rd = new Date(ws.getTime() + caseMin * 60000);
        cv.textContent = fmtLabel('RT', rd.getHours(), String(rd.getMinutes()).padStart(2, '0'));
      } else { cv.textContent = ''; }
    } else if (ws) {
      cv.textContent = fmtCaseLabel(getCaseMinutes());
    } else { cv.textContent = ''; }
  }

  /** Reset picker to case mode at the given case time. Modals open with open(). */
  function setCaseMinutes(minutes) {
    timeUnit = 'case';
    fillCase(minutes);
    syncUnitButtons();
    updateConversion();
  }

  /**
   * Modal open path: the given case time, shown in the last-used unit
   * (getTimeEntryUnit), or in case time when Real isn't on offer. Doesn't call
   * onChange — the opener renders once it has set everything else up.
   */
  function open(minutes) {
    setCaseMinutes(minutes);
    if (getTimeEntryUnit() === 'real' && realAvailable()) applyUnit('real');
  }

  /**
   * Record the unit this entry was made in as the last one used. Call when
   * the entry is committed. Ignored while Real isn't on offer (see above).
   */
  function rememberUnit() {
    if (realAvailable()) setTimeEntryUnit(timeUnit);
  }

  /** Toggle case↔real, converting the in-progress selection. */
  function setUnit(unit) {
    if (unit === timeUnit) return;
    applyUnit(unit);
    if (onChange) onChange();
  }

  function applyUnit(unit) {
    const caseMin = getCaseMinutes();
    timeUnit = unit;
    syncUnitButtons();
    if (unit === 'case') {
      fillCase(caseMin);
    } else {
      const ws = wallStart();
      if (ws) {
        showHoursPart($(hoursId), true);
        const realDate = new Date(ws.getTime() + caseMin * 60000);
        buildTimeSelect($(hoursId), 24, 2, realDate.getHours(), handleSelectChange);
        buildTimeSelect($(minutesId), 60, 2, realDate.getMinutes(), handleSelectChange);
      }
    }
    updateConversion();
  }

  /** Bind the case/real toggle buttons (call once at init). */
  function wireUnitButtons() {
    document.querySelectorAll(unitRowSel).forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        setUnit(btn.dataset.unit);
      });
    });
  }

  return {
    open, setCaseMinutes, getCaseMinutes, setUnit, rememberUnit, wireUnitButtons,
    getUnit: () => timeUnit,
    refreshConversion: updateConversion,
    // The pause-duration selects share the select builder and historically
    // refresh the conversion label on change — pass this as their onchange.
    handleSelectChange,
  };
}
