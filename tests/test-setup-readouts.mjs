/**
 * test-setup-readouts.mjs — two setup-screen bugs fixed in 0.6.8.1.
 *
 *  1. Stored doses read back rounded. The Starting Doses buttons and a
 *     starting dose's history label used formatValue, so a 0.25 mcg/kg
 *     fentanyl starting bolus read "0.3 mcg/kg" while 0.25 was stored and
 *     given, and a 0.015 mcg/kg/min starting infusion read "0 mcg/kg/min".
 *     formatValueEntry is not enough either: the keypad has no decimal
 *     limit, and a typed 0.125 mcg/kg (grid 0.25) would read 0.13. These
 *     readouts now use formatValueStored, the value as entered. So does the
 *     Default bolus button.
 *
 *  2. The dev-only TCI Planning Mode row showed for every user. `.form-row`
 *     sets display:flex, which beats the UA [hidden]{display:none}, so
 *     `#row-tci-mode hidden` did nothing. `.form-row[hidden]` re-asserts it.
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

const { formatValueStored, formatValue, formatValueEntry, getQuantStep } = await import('../js/util/units.js');
const { normalizeTemplate, buildTemplateDoses } = await import('../js/sync/dose-template.js');

// ---- 1a. The formatter ----

console.log('\n  formatValueStored — the value as entered');
eq(formatValue(0.25, 'mcg/kg'), '0.3', '(the bug) formatValue reads 0.25 mcg/kg as 0.3');
eq(formatValueEntry(0.125, 'mcg/kg', getQuantStep('fentanyl', 'bolus', 'mcg/kg')), '0.13',
   '(why not formatValueEntry) it reads a typed 0.125 mcg/kg as 0.13');
for (const [v, unit, want, why] of [
  [0.25, 'mcg/kg', '0.25', 'fentanyl 0.25 mcg/kg'],
  [0.125, 'mcg/kg', '0.125', 'a finer-than-grid 0.125 mcg/kg'],
  [0.75, 'mcg/kg/min', '0.75', 'a 0.75 mcg/kg/min rate'],
  [100, 'mg', '100', 'whole numbers stay whole'],
  [22.5, 'mg', '22.5', '22.5 mg is not rounded to the 1 mg grid'],
  [30, 'mL/h', '30', '30 mL/h'],
  [0.1 + 0.2, 'mg', '0.3', 'float noise is cleared (0.1 + 0.2)'],
  [1.23456789, 'mg', '1.2346', 'capped at 4 decimals'],
]) eq(formatValueStored(v, unit), want, `${why} → ${want}`);
eq(formatValueStored(0.00001, 'mg') !== '0', true, 'a tiny positive value never reads 0');

// ---- 1b. Starting-dose labels ----

console.log('\n  dose-template.js — starting-dose labels');
{
  const t = normalizeTemplate({ drugs: {
    fentanyl: { bolus: { value: 0.25, unit: 'mcg/kg' }, rate: { value: 0.015, unit: 'mcg/kg/min' } },
    propofol: { bolus: { value: 100, unit: 'mg' } },
  } });
  const items = buildTemplateDoses(t, {
    weightKg: 80,
    pump: { propofol: { concentration: 10, pumpEnabled: true }, fentanyl: { concentration: 0.05, pumpEnabled: true } },
  });
  const label = (drug, type) => items.find(i => i.drugId === drug && i.type === type)?.displayText;
  eq(label('fentanyl', 'bolus'), '0.25 mcg/kg', 'fentanyl 0.25 mcg/kg bolus is labelled 0.25 (was 0.3)');
  eq(label('fentanyl', 'rate'), '0.015 mcg/kg/min', 'a 0.015 mcg/kg/min rate is labelled 0.015 (was "0 mcg/kg/min")');
  eq(label('propofol', 'bolus'), '100 mg', 'whole doses unchanged, with the no-break space');
}

// ---- 1c. The setup buttons ----

console.log('\n  setup.js — button readouts');
const setup = readFileSync(join(ROOT, 'js/ui/setup.js'), 'utf8');
const fn = name => {
  const i = setup.indexOf(`function ${name}(`);
  return i < 0 ? '' : setup.slice(i, setup.indexOf('\n}\n', i));
};
for (const name of ['refreshTemplateInputs', 'refreshDefaultBolusInputs']) {
  const body = fn(name);
  eq(body.length > 0, true, `${name} exists`);
  eq(/formatValueStored\(d\.value, d\.unit\)/.test(body), true, `${name} shows the stored value as entered`);
  eq(/formatValue\(|formatValueEntry\(/.test(body), false, `${name} uses no rounding formatter`);
}

// ---- 2. Hidden form rows ----

console.log('\n  index.html — hidden form rows');
const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
eq(/\.form-row\{display:flex/.test(html), true, '.form-row sets display:flex (why the re-assert is needed)');
eq(/\.form-row\[hidden\]\{display:none\}/.test(html), true, '.form-row[hidden]{display:none} re-asserts hidden');
eq(/<div class="form-row" id="row-tci-mode" hidden>/.test(html), true, 'the TCI Planning Mode row starts hidden');
eq(/modeRow\.hidden = !devPlannersEnabled\(\)/.test(setup), true, '…and setup.js shows it only for the dev flag');

console.log(`\n  ${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
