/**
 * test-history-edit-scroll.mjs — entering the Log's edit mode must not hide
 * the end of the log.
 *
 * Reported from use: "When entering edit mode, the bottom entry of the log can
 * get covered up, resulting in the need to scroll to find the most recent
 * entry." Edit mode shows the Reconcile Totals row under the list, so the
 * list's scroll box (.history-area, flex:1) loses that height at its bottom
 * edge. The browser keeps scrollTop, which holds the top still: on an iPad mini
 * the box went from 507 to 461 px and the newest row, scrolled into view a
 * moment before, sat under the new row.
 *
 * history.js now runs the class change through _keepLogEndInView: if the last
 * row was on screen, even in part, the box keeps its distance from the end of
 * the log; otherwise the rows hold still, so older rows being read near the
 * top don't move. Leaving edit mode goes the same way, so a round trip lands
 * where it began.
 *
 * Driven through the real toggleEditMode / exitEditMode against a stub scroll
 * box that clamps scrollTop the way a layout pass does. The sizes are the ones
 * measured in Chromium at 1133×744 (iPad mini landscape), default text size.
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

// ---- A stub Log: .history-area holding .history-list's rows ----

const BOX_H = 507;        // .history-area clientHeight outside edit mode
const RECONCILE_H = 46;   // what the Reconcile Totals row takes from it
const PAD = 8;            // .history-area padding, top and bottom
const ROW_H = 40;         // a two-line event row
const GAP = 2;            // .history-list gap
const AREA_TOP = 100;     // the box's top on screen (any value)
const EDIT = 'edit-history-mode';

const boxes = [];

/** body.classList — a change lays the page out again, as the browser does. */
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
function relayout() { for (const b of boxes) b.clamp(); }

/**
 * A scroll box whose height drops by RECONCILE_H in edit mode. scrollTop is
 * clamped to [0, scrollHeight − clientHeight] on write and on every layout.
 */
function makeLog(rowCount, { hidden = false } = {}) {
  const contentH = rowCount ? 2 * PAD + rowCount * ROW_H + (rowCount - 1) * GAP : 2 * PAD;
  const area = {
    _top: 0,
    writes: 0,
    hidden,
    get clientHeight() {
      if (this.hidden) return 0;
      return BOX_H - (bodyClasses.has(EDIT) ? RECONCILE_H : 0);
    },
    get scrollHeight() { return this.hidden ? 0 : Math.max(contentH, this.clientHeight); },
    get maxTop() { return Math.max(0, this.scrollHeight - this.clientHeight); },
    get scrollTop() { return this._top; },
    set scrollTop(v) { this.writes++; this._top = Math.max(0, Math.min(v, this.maxTop)); },
    clamp() { this._top = Math.min(this._top, this.maxTop); },
    getBoundingClientRect() { return { top: AREA_TOP, bottom: AREA_TOP + this.clientHeight }; },
    /** How far the visible window sits above the end of the log. */
    get fromEnd() { return this.scrollHeight - this._top - this.clientHeight; },
  };
  boxes.length = 0;
  boxes.push(area);
  const rowTop = i => AREA_TOP + PAD + i * (ROW_H + GAP) - area._top;
  const lastRow = rowCount ? {
    getBoundingClientRect() {
      const top = rowTop(rowCount - 1);
      return { top, bottom: top + ROW_H };
    },
  } : null;
  const list = { parentElement: area, lastElementChild: lastRow };
  /** Last row wholly inside the box. */
  const lastFullyVisible = () => {
    const r = lastRow.getBoundingClientRect(), a = area.getBoundingClientRect();
    return r.top >= a.top && r.bottom <= a.bottom;
  };
  const firstTop = () => rowTop(0);
  document.getElementById = id => (id === 'history-list' ? list : null);
  return { area, lastFullyVisible, firstTop };
}

globalThis.document = {
  body: { classList },
  getElementById: () => null,
  querySelectorAll: () => [],
};

const history = await import('../js/ui/history.js');

function reset() { bodyClasses.clear(); }

// ---- 1. Scrolled to the end: the newest row stays in view ----

console.log('\n  Scrolled to the end of a long log (14 rows)');
{
  reset();
  const { area, lastFullyVisible } = makeLog(14);
  area.scrollTop = 1e9;                       // the bottom, as scrollToNow lands it
  const start = area.scrollTop;
  ok(start > 0 && lastFullyVisible(), `start: scrolled to the end (scrollTop ${start}), last row in full view`);

  eq(history.toggleEditMode(), true, 'toggleEditMode() reports edit mode on');
  ok(classList.contains(EDIT), 'body carries edit-history-mode');
  eq(area.clientHeight, BOX_H - RECONCILE_H, 'the Reconcile Totals row took its height from the box');
  ok(lastFullyVisible(), 'the last row is still in full view (it was covered before the fix)');
  eq(area.fromEnd, 0, 'still at the end of the log');
  eq(area.scrollTop, start + RECONCILE_H, 'the rows moved up by exactly the row it gained');

  eq(history.toggleEditMode(), false, 'toggleEditMode() again reports edit mode off');
  eq(area.scrollTop, start, 'leaving edit mode returns to the starting position');
  ok(lastFullyVisible(), 'the last row is in full view after leaving');
}

// ---- 2. Older rows being read near the top hold still ----

console.log('\n  Scrolled to the top of a long log (14 rows), end out of view');
{
  reset();
  const { area, lastFullyVisible, firstTop } = makeLog(14);
  area.scrollTop = 0;
  const top0 = firstTop();
  ok(!lastFullyVisible(), 'start: the last row is below the fold');
  history.toggleEditMode();
  eq(area.scrollTop, 0, 'entering edit mode leaves scrollTop alone');
  eq(firstTop(), top0, 'the first row has not moved');
  eq(area.writes, 1, 'no scroll write beyond the test\'s own');
  history.toggleEditMode();
  eq(area.scrollTop, 0, 'leaving edit mode leaves it alone too');
}

// ---- 3. A partly visible last row keeps its share of the view ----

console.log('\n  Last row partly in view (20 px above the end)');
{
  reset();
  const { area } = makeLog(14);
  area.scrollTop = area.maxTop - 20;
  const start = area.scrollTop;
  history.toggleEditMode();
  eq(area.fromEnd, 20, 'the same 20 px from the end in edit mode');
  history.toggleEditMode();
  eq(area.scrollTop, start, 'and the same position after leaving');
}

// ---- 4. A log that fits until edit mode shortens the box ----

console.log('\n  A log that only overflows in edit mode (11 rows)');
{
  reset();
  const { area, lastFullyVisible } = makeLog(11);
  ok(area.scrollHeight === area.clientHeight && lastFullyVisible(), 'start: every row fits, nothing to scroll');
  history.toggleEditMode();
  ok(area.scrollHeight > area.clientHeight, 'edit mode makes the log overflow');
  ok(lastFullyVisible(), 'the last row is scrolled into full view');
  eq(area.fromEnd, 0, 'at the end of the log');
  history.toggleEditMode();
  eq(area.scrollTop, 0, 'leaving edit mode returns to the top, where it began');
}

// ---- 5. exitEditMode — the outside-tap path ----

console.log('\n  exitEditMode (tap outside the panel)');
{
  reset();
  const { area, lastFullyVisible } = makeLog(14);
  area.scrollTop = 1e9;
  const start = area.scrollTop;
  history.toggleEditMode();
  eq(history.exitEditMode(), true, 'exitEditMode() reports a change');
  ok(!classList.contains(EDIT), 'edit mode is off');
  eq(area.scrollTop, start, 'back at the starting position');
  ok(lastFullyVisible(), 'the last row is in full view');
  const writes = area.writes;
  eq(history.exitEditMode(), false, 'exitEditMode() outside edit mode reports no change');
  eq(area.writes, writes, '…and does not touch the scroll position');
}

// ---- 6. Nothing to keep: hidden panel, empty log ----

console.log('\n  Nothing on screen to keep');
{
  reset();
  const { area } = makeLog(14, { hidden: true });   // another Events tab, or the Chart tab on a phone
  eq(history.toggleEditMode(), true, 'hidden panel: edit mode still turns on');
  eq(area.writes, 0, 'hidden panel: no scroll write');
  eq(history.exitEditMode(), true, 'hidden panel: edit mode still turns off');
  eq(area.writes, 0, 'hidden panel: still no scroll write');

  reset();
  const empty = makeLog(0);
  let threw = false;
  try { history.toggleEditMode(); history.toggleEditMode(); } catch (e) { threw = true; }
  ok(!threw, 'empty log: edit mode toggles without throwing');
  eq(empty.area.writes, 0, 'empty log: no scroll write');
  ok(!classList.contains(EDIT), 'empty log: back out of edit mode');
}

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
