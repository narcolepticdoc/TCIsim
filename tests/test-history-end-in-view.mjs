/**
 * test-history-end-in-view.mjs — the Log keeps its end in view.
 *
 * Two reports from use, one cause: the browser keeps scrollTop, which holds the
 * top of the list still, so the newest rows at the bottom went out of view.
 *
 *  1. (v0.6.8.3) "When entering edit mode, the bottom entry of the log can get
 *     covered up, resulting in the need to scroll to find the most recent
 *     entry." Edit mode shows the Reconcile Totals row under the list, and the
 *     scroll box (.history-area, flex:1) gives up that height at its bottom
 *     edge: 507 → 461 px on an iPad mini.
 *  2. (v0.6.8.4) "The stop row is a common edit point and should not be hidden
 *     if it was previously visible." render() rebuilds the rows. A Stop pressed
 *     with the Log at its end was added below the fold, showing 6 px of its
 *     24 px row.
 *
 * history.js runs both changes through _keepEndInView: if the last row was on
 * screen, even in part, scroll to the new end, unless that would take the old
 * last row off the top. It checks once more just before the frame paints,
 * because later steps of the same refresh can still shrink the box (the
 * control bar gaining a Redose button wraps onto a new line on a phone). That exception is a TCI plan, whose steps reach hours
 * ahead; following them would jump the Log past "now". The rows also hold
 * still when the end was out of view (older rows being read), and when the old
 * last row is gone.
 *
 * Driven through the real render(), toggleEditMode() and exitEditMode() with a
 * real model, against a stub scroll box. The stub lays rows out from the HTML
 * render() writes, and clamps scrollTop the way a layout pass does. Its sizes
 * are those measured in Chromium at 1133×744 (iPad mini landscape).
 */

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log('  ok   ' + msg); }
  else      { failed++; console.log('  FAIL ' + msg); }
}
function eq(actual, expected, msg) {
  if (actual === expected) { passed++; console.log('  ok   ' + msg); }
  else { failed++; console.log(`  FAIL ${msg}\n         got=${actual}\n        want=${expected}`); }
}

// ---- Sizes (Chromium, 1133×744, default text size) ----

const BOX_H = 537;        // .history-area clientHeight, nothing below it but the action bar
const TOTALS_H = 30;      // what the totals strip takes from it once a dose is given
const RECONCILE_H = 46;   // what edit mode's Reconcile Totals row takes
const PAD = 8;            // .history-area padding, top and bottom
const GAP = 2;            // .history-list gap
const LINE = 16;          // a row is 8 px of padding plus 16 px per line
const AREA_TOP = 100;     // the box's top on screen (any value)
const EDIT = 'edit-history-mode';
let barGrowth = 0;        // what later layout (the control bar) takes from the box

// requestAnimationFrame, run by hand: flushFrames() is the next paint.
let frameSeq = 0;
const frames = new Map();
globalThis.requestAnimationFrame = cb => { frames.set(++frameSeq, cb); return frameSeq; };
globalThis.cancelAnimationFrame = id => { frames.delete(id); };
function flushFrames() { const cbs = [...frames.values()]; frames.clear(); cbs.forEach(cb => cb()); }

// ---- A stub DOM: just what history.js touches ----

const bodyClasses = new Set();
const classList = {
  contains: c => bodyClasses.has(c),
  add(c) { bodyClasses.add(c); relayout(); },
  remove(c) { bodyClasses.delete(c); relayout(); },
  toggle(c, on) {
    if (on === undefined) on = !bodyClasses.has(c);
    on ? bodyClasses.add(c) : bodyClasses.delete(c);
    relayout();
    return on;
  },
};

const totals = {
  _hidden: true,
  innerHTML: '',
  get hidden() { return this._hidden; },
  set hidden(v) { this._hidden = !!v; relayout(); },
};

const area = {
  _top: 0,
  writes: 0,
  hidden: false,
  get clientHeight() {
    if (this.hidden) return 0;
    return BOX_H - (totals.hidden ? 0 : TOTALS_H) - (bodyClasses.has(EDIT) ? RECONCILE_H : 0) - barGrowth;
  },
  get scrollHeight() { return this.hidden ? 0 : Math.max(list.contentHeight(), this.clientHeight); },
  get maxTop() { return Math.max(0, this.scrollHeight - this.clientHeight); },
  get scrollTop() { return this._top; },
  set scrollTop(v) { this.writes++; this._top = Math.max(0, Math.min(v, this.maxTop)); },
  getBoundingClientRect() { return { top: AREA_TOP, bottom: AREA_TOP + this.clientHeight }; },
  /** How far the visible window sits above the end of the log. */
  get fromEnd() { return this.scrollHeight - this._top - this.clientHeight; },
};
/** A layout pass: content or box size changed, so clamp scrollTop. */
function relayout() { area._top = Math.min(area._top, area.maxTop); }

const DATA_RE = /data-(evt-id|evt-time|annot-id|annot-time)="([^"]*)"/g;
const ROW_RE = /<div class="(history-row[^"]*)"([^>]*)>([\s\S]*?)<\/div>/g;
const camel = s => s.replace(/-(\w)/g, (_, c) => c.toUpperCase());

/** One rendered row, laid out from the markup render() wrote. */
function makeRow(cls, attrs, inner) {
  const dataset = {};
  for (const m of attrs.matchAll(DATA_RE)) dataset[camel(m[1])] = m[2];
  // A line for time and type, one for the value or the note's heading, one for a note's sub.
  const lines = 1 + (/class="h-(value|note-head)"/.test(inner) ? 1 : 0)
                  + (/class="h-note-sub"/.test(inner) ? 1 : 0);
  return {
    dataset,
    className: cls,
    text: inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
    height: 8 + LINE * lines,
    offset: 0,
    classList: { toggle() {}, contains: c => cls.split(' ').includes(c), add() {}, remove() {} },
    getBoundingClientRect() {
      const top = AREA_TOP + this.offset - area._top;
      return { top, bottom: top + this.height };
    },
  };
}

const list = {
  parentElement: area,
  children: [],
  _html: '',
  get innerHTML() { return this._html; },
  set innerHTML(v) {
    this._html = String(v);
    this.children = [...this._html.matchAll(ROW_RE)].map(m => makeRow(m[1], m[2], m[3]));
    let y = PAD;
    for (const r of this.children) { r.offset = y; y += r.height + GAP; }
    relayout();
  },
  get lastElementChild() { return this.children[this.children.length - 1] || null; },
  contentHeight() {
    const n = this.children.length;
    if (!n) return 2 * PAD;
    return 2 * PAD + this.children.reduce((s, r) => s + r.height, 0) + GAP * (n - 1);
  },
  addEventListener() {},
  querySelectorAll() { return []; },
};

const els = {
  'history-list': list,
  'history-empty': { style: {} },
  'history-totals': totals,
};
globalThis.document = {
  body: { classList },
  getElementById: id => els[id] || null,
  querySelectorAll: () => [],
  addEventListener() {},
};
globalThis.localStorage = {
  _d: {},
  getItem(k) { return this._d[k] ?? null; },
  setItem(k, v) { this._d[k] = String(v); },
  removeItem(k) { delete this._d[k]; },
};

const { createModel } = await import('../js/sim/simulation.js');
const history = await import('../js/ui/history.js');

// ---- A case: a 70 y female, propofol, the clock at 2:45 ----

const PATIENT = { age: 70, weight: 71.2, height: 162.6, male: false, opioid: false };
const DRUG = 'propofol';
const NOW = 165;
let clock = NOW;          // the case clock, in minutes
const mgMin = mcgKgMin => mcgKgMin * PATIENT.weight / 1000;
let notes = [];

/** A fresh model and Log. `build(model)` adds the case's events. */
function newCase(build) {
  const model = createModel();
  model.setPatient(PATIENT);
  build(model);
  notes = [];
  bodyClasses.clear();
  area.hidden = false;
  area._top = 0;
  barGrowth = 0;
  frames.clear();
  clock = NOW;
  history.init({
    model,
    getElapsedMinutes: () => clock,
    getPatient: () => PATIENT,
    getAnnotations: () => notes,
  });
  history.render(DRUG);
  area.writes = 0;
  return model;
}

/** Induction bolus, then 13 rate changes: a log longer than the box. */
function longCase(model, { paused = true } = {}) {
  model.addBolus(DRUG, 0, 1.5 * PATIENT.weight);
  for (let i = 0; i < 13; i++) model.addRate(DRUG, 1 + i * 10, mgMin(140 - i * 5));
  if (paused) model.addPause(DRUG, 145);
}

function visible(row) {
  const r = row.getBoundingClientRect(), a = area.getBoundingClientRect();
  if (r.top >= a.top && r.bottom <= a.bottom) return 'full';
  return r.bottom > a.top && r.top < a.bottom ? 'part' : 'none';
}
const last = () => list.lastElementChild;
const toEnd = () => { area.scrollTop = 1e9; area.writes = 0; };

// ---- 1. Stop pressed with the Log at its end ----

console.log('\n  Stop Pump with the Log scrolled to its end');
{
  const model = newCase(longCase);
  toEnd();
  const start = area.scrollTop;
  ok(start > 0 && visible(last()) === 'full', `start: at the end (scrollTop ${start}), Paused in full view`);
  const stop = model.addPause(DRUG, NOW, null, { endsInfusion: true });
  history.render(DRUG);
  eq(last().dataset.evtId, stop.id, 'the Stop is the last row');
  ok(/Stopped/.test(last().text), 'and it reads Stopped');
  eq(visible(last()), 'full', 'the Stop row is in full view (it showed 6 px of 24 before the fix)');
  eq(area.fromEnd, 0, 'the Log is at its end');
  eq(area.scrollTop, start + last().height + GAP, 'it moved up by exactly the new row');
}

console.log('\n  Stop Pump while reading older rows at the top');
{
  const model = newCase(longCase);
  ok(visible(last()) === 'none', 'start: the end of the log is below the fold');
  model.addPause(DRUG, NOW, null, { endsInfusion: true });
  history.render(DRUG);
  eq(area.scrollTop, 0, 'the rows hold still');
  eq(area.writes, 0, 'no scroll write');
}

// ---- 2. A manual bolus at the end: the bolus and its rate restore ----

console.log('\n  A manual bolus with the Log at its end');
{
  const model = newCase(m => longCase(m, { paused: false }));
  toEnd();
  const before = list.children.length;
  const bolus = model.addBolus(DRUG, NOW, 20);
  history.render(DRUG);
  const [b, r] = list.children.slice(-2);
  eq(list.children.length, before + 2, 'two rows added: the bolus and its rate restore');
  eq(b.dataset.evtId, bolus.id, 'the bolus is second to last');
  ok(/Resumed/.test(r.text) && parseFloat(r.dataset.evtTime) > NOW,
     'the last row is the AUTO Resumed, still in the future');
  eq(visible(b), 'full', 'the bolus row is in full view');
  eq(visible(r), 'full', 'so is the Resumed row');
}

// ---- 2b. The rest of the refresh can still shrink the box ----

console.log('\n  A later step of the refresh shrinks the box before the frame paints');
{
  const model = newCase(longCase);
  toEnd();
  model.addPause(DRUG, NOW, null, { endsInfusion: true });
  history.render(DRUG);
  eq(visible(last()), 'full', 'render(): the Stop row in full view');
  barGrowth = 20; relayout();                      // mode.refreshUI(): the control bar wraps
  ok(visible(last()) !== 'full', '(the hazard) the bar\'s 20 px covers part of it');
  flushFrames();
  eq(visible(last()), 'full', 'before the paint: the Stop row is in full view again');
  eq(area.fromEnd, 0, 'at the end');
}

console.log('\n  scrollToNow() is not undone by a pending follow');
{
  const model = newCase(m => {
    longCase(m, { paused: false });
    for (let i = 1; i <= 10; i++) m.addRate(DRUG, NOW + i * 10, mgMin(60 - i * 4));  // scheduled ahead
  });
  toEnd();
  model.addRate(DRUG, NOW + 110, mgMin(15));
  history.render(DRUG);
  eq(area.fromEnd, 0, 'render(): the end is followed');
  history.scrollToNow();                           // a drug swap does this right after render()
  const placed = area.scrollTop;
  ok(placed < area.maxTop, `scrollToNow(): the now boundary mid-panel (scrollTop ${placed})`);
  flushFrames();
  eq(area.scrollTop, placed, 'the next frame leaves scrollToNow\'s position alone');
}

// ---- 3. A TCI plan doesn't drag the Log to its last step ----

console.log('\n  A TCI target set with a short Log, its end on screen');
{
  const model = newCase(m => {
    m.addBolus(DRUG, 0, 1.5 * PATIENT.weight);
    for (let i = 0; i < 4; i++) m.addRate(DRUG, 1 + i * 30, mgMin(140 - i * 10));
  });
  const oldLast = last();
  const oldTop = oldLast.getBoundingClientRect().top;
  ok(area.scrollHeight === area.clientHeight && visible(oldLast) === 'full',
     'start: the whole Log fits, its end in view');
  model.planTCI(DRUG, NOW, 3, { tciMode: 'cet-emulation', ceTolerance: 5 });
  history.render(DRUG);
  const added = list.children.length - 6;
  ok(added >= 10, `the plan added ${added} rows`);
  ok(area.scrollHeight > area.clientHeight, 'the Log now overflows');
  eq(area.writes, 0, 'no scroll: the rows hold still');
  const again = list.children.find(r => r.dataset.evtId === oldLast.dataset.evtId);
  eq(again.getBoundingClientRect().top, oldTop, 'the last row before the plan has not moved');
  eq(visible(list.children[6]), 'full', 'the plan\'s first step shows below it');
  eq(visible(last()), 'none', 'the plan\'s last step, hours ahead, stays below the fold');
}

// ---- 4. Rows that come and go elsewhere in the list ----

console.log('\n  Notes hidden and shown again, at the end');
{
  newCase(longCase);
  notes = [
    { id: 'note_1', timeMin: 0, heading: 'Case Started', sub: '', drug: null, pre: true },
    { id: 'note_2', timeMin: 31, heading: 'Deeper', sub: 'Surgical stimulation', drug: DRUG, pre: false },
    { id: 'note_3', timeMin: 145, heading: 'Pump paused', sub: '', drug: DRUG, pre: false },
  ];
  history.render(DRUG);
  toEnd();
  ok(/Pump paused/.test(last().text) && visible(last()) === 'full', 'start: at the end, the last note in view');
  history.toggleNotations();                       // hide
  ok(/Paused/.test(last().text) && visible(last()) === 'full', 'notes hidden: the Paused row is in full view');
  history.toggleNotations();                       // show
  eq(visible(last()), 'full', 'notes shown again: the last note is in full view');
  eq(area.fromEnd, 0, 'at the end');
}

console.log('\n  The last row deleted, at the end');
{
  const model = newCase(longCase);
  toEnd();
  model.deleteEvent(last().dataset.evtId);
  history.render(DRUG);
  eq(area.writes, 0, 'no scroll write: the row it followed is gone');
  eq(visible(last()), 'full', 'the box\'s own clamp keeps the new last row in view');
}

console.log('\n  A drug\'s first dose: the totals strip shows on the next tick');
{
  const model = newCase(() => {});
  for (let i = 0; i < 12; i++) {
    notes.push({ id: 'note_' + i, timeMin: i * 10, heading: 'Note ' + i, sub: '', drug: DRUG, pre: false });
  }
  history.render(DRUG);
  toEnd();
  ok(totals.hidden, 'start: no dose, no totals strip');
  ok(visible(last()) === 'full', 'start: at the end of a Log of notes');
  model.addBolus(DRUG, NOW, 20);
  history.render(DRUG);
  ok(totals.hidden, 'render(): the bolus has delivered nothing yet, so still no strip');
  eq(visible(last()), 'full', 'the new rows are in full view');
  clock = NOW + 2 / 60;                            // the bridge's 2 s slow lane
  history.updateDimming();
  ok(!totals.hidden, 'updateDimming(): the totals strip appeared');
  eq(area.clientHeight, BOX_H - TOTALS_H, 'and took its height from the box');
  eq(visible(last()), 'full', 'the newest row is still in full view');
  eq(area.fromEnd, 0, 'at the end');
}

// ---- 5. Edit mode (v0.6.8.3) ----

console.log('\n  Edit mode, at the end');
{
  newCase(longCase);
  toEnd();
  const start = area.scrollTop;
  eq(history.toggleEditMode(), true, 'toggleEditMode() reports edit mode on');
  ok(classList.contains(EDIT), 'body carries edit-history-mode');
  eq(area.clientHeight, BOX_H - TOTALS_H - RECONCILE_H, 'the Reconcile Totals row took its height from the box');
  eq(visible(last()), 'full', 'the last row is in full view (it was covered before v0.6.8.3)');
  eq(area.scrollTop, start + RECONCILE_H, 'the rows moved up by exactly the row it gained');
  eq(history.toggleEditMode(), false, 'toggleEditMode() again reports edit mode off');
  eq(area.scrollTop, start, 'leaving edit mode returns to the starting position');
}

console.log('\n  Edit mode, reading older rows at the top');
{
  newCase(longCase);
  history.toggleEditMode();
  eq(area.scrollTop, 0, 'entering leaves the rows still');
  history.toggleEditMode();
  eq(area.scrollTop, 0, 'leaving does too');
  eq(area.writes, 0, 'no scroll write');
}

console.log('\n  Edit mode, the last row only partly in view');
{
  newCase(longCase);
  area.scrollTop = area.maxTop - 20;
  ok(visible(last()) === 'part', 'start: the last row shows in part');
  history.toggleEditMode();
  eq(visible(last()), 'full', 'edit mode scrolls it fully into view');
  eq(area.fromEnd, 0, 'at the end');
  history.toggleEditMode();
}

console.log('\n  Edit mode with a Log that only overflows once it is on');
{
  newCase(m => {
    m.addBolus(DRUG, 0, 1.5 * PATIENT.weight);
    for (let i = 0; i < 9; i++) m.addRate(DRUG, 1 + i * 10, mgMin(140 - i * 5));
  });
  ok(area.scrollHeight === area.clientHeight && visible(last()) === 'full', 'start: every row fits');
  history.toggleEditMode();
  ok(area.scrollHeight > area.clientHeight, 'edit mode makes it overflow');
  eq(visible(last()), 'full', 'the last row is scrolled into full view');
  history.toggleEditMode();
  eq(area.scrollTop, 0, 'leaving returns to the top, where it began');
}

console.log('\n  exitEditMode (a tap outside the panel)');
{
  newCase(longCase);
  toEnd();
  const start = area.scrollTop;
  history.toggleEditMode();
  eq(history.exitEditMode(), true, 'exitEditMode() reports a change');
  ok(!classList.contains(EDIT), 'edit mode is off');
  eq(area.scrollTop, start, 'back at the starting position');
  const writes = area.writes;
  eq(history.exitEditMode(), false, 'exitEditMode() outside edit mode reports no change');
  eq(area.writes, writes, '…and does not touch the scroll position');
}

// ---- 6. Nothing on screen to keep ----

console.log('\n  Nothing on screen to keep');
{
  const model = newCase(longCase);
  area.hidden = true;   // another Events tab, the Chart tab on a phone, the chart expanded
  model.addPause(DRUG, NOW, null, { endsInfusion: true });
  history.render(DRUG);
  eq(history.toggleEditMode(), true, 'hidden panel: edit mode still turns on');
  eq(history.exitEditMode(), true, 'hidden panel: and off');
  eq(area.writes, 0, 'hidden panel: no scroll write for a render or edit mode');

  newCase(() => {});
  let threw = false;
  try { history.toggleEditMode(); history.toggleEditMode(); history.render(DRUG); } catch (e) { threw = true; }
  ok(!threw, 'empty Log: edit mode and render run without throwing');
  eq(area.writes, 0, 'empty Log: no scroll write');
}

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
