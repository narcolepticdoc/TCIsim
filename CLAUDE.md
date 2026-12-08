# TCI Sim — Claude Code Reference

Mobile-first PWA for anesthesia training. Simulates propofol (Eleveld 2018), fentanyl (Shafer 1990 + Shibutani 2004), and ketamine (Domino 1982 / Navarrete 2000) pharmacokinetics with Target Controlled Infusion (TCI) planning. Current version lives in `js/version.js` (single source of truth — never state or hardcode it elsewhere except `sw.js`, see Workflows).

## Commands

No build step — pure ES modules served as static files. `index.html` is the single-page entry point; `js/app.js` boots everything.

```bash
python3 -m http.server 8080     # serve locally (any static server works)
node tests/run-tests.js         # full test suite — must be 100% green before any commit
```

## Architecture in One Paragraph

The engine (`js/pk/engine.js`) stores compartment amounts as a `Float64Array[5]` and advances via matrix exponential — any step size, no accumulation error. The event list (bolus/rate/pause) is the source of truth; concentrations at any time are computed by replaying events through the engine. `js/sim/simulation.js` is a pure command/query facade — no internal clock or state machine. The UI owns time display and playback. TCI planners generate arrays of `{type, time, value}` events that get inserted into the event list.

## Invariants — Do Not Break

- **Engine time unit is minutes.** `simtiva-reference.js` converts internally to seconds; everything else uses minutes.
- **`findActiveBolus` uses strict less-than boundaries.** Boundary collisions (e.g. a rate change at the exact end of a bolus) require the explicit scans in `addRate`/`addPause` — do not rely on `findActiveBolus` alone.
- **Cramér's rule is the eigenstate pattern.** When syncing SimTIVA eigenstate (`ps1/ps2/ps3`) to engine reality, use the 3-sample Cramér's rule refit (`refitEigenstate()`), never second-by-second replay.
- **System events stay visible.** Rate-restore events (`source: 'system'`) render in history as dimmed italic rows — never filter them from the UI. Separately: TCI-sourced boluses deliberately create **no** rate-restore (`addBolus` skips it when `source === 'tci'`) because the plan's own rate steps define post-bolus delivery; only manual boluses generate one.
- **Quantize inside the planning loop, not after.** When `cfg.quantizeInDisplay` is set, apply `qBolus`/`qRate` (from `makeQuantizers`) **before** every `engine.advance()`. Rounding planner output as a final pass stacks error across maintenance-loop iterations.
- **`DRUG_IDS` is the iteration source of truth** (`js/util/constants.js`) — multi-drug loops in `app.js`, `session.js`, `chart-bridge.js` consume it. `remifentanil` is in `DRUG_DEFS` but not `DRUG_IDS` (no PK model yet).
- **Chart setters are idempotent; the bridge calls them unconditionally.** `setCpOpacity`/`setNomogramOpacity`/`setOverlayOpacity`/`setEventMarkerSize`/`setFontScale`/`setSteadyStateLine`/`setPlateauRegion` early-return on unchanged values, and `chart-bridge.js onFrame` pushes them every frame with no cache. This makes chart recreation (New Case) self-healing. Do not reintroduce bridge-level `last*` caches on these setters: one outlives the chart, and the bridge never pushes an unchanged value to the new chart (the steady-state line went missing after New Case → Restore).
- **Keypad unit toggles convert, they don't clear.** `keypad.js`, `event-editor.js`, `patient-modal.js` round-trip the buffer through `toCanonical → fromCanonical` on unit change and re-arm `prefilled = true`.
- **Entry buffers format with `formatValueEntry`, readouts with `formatValue`.** `formatValue`'s per-unit decimal cap is blind to each drug's `quantSteps` grid, and where the grid is finer it rounds away precision the user could have entered (a fentanyl redose threshold of 0.35 ng/mL echoed back as 0.3, and confirming the prefill moved it). `formatValueEntry` takes the *finer* of cap and grid, so it can neither truncate nor — as `formatValueStep` alone would — coarsen a 22.5 mg propofol bolus to 23, and it never renders a positive value as `0`. Every keypad/event-editor prefill and `convertBufferUnit` uses it; drug cards, history and notations keep `formatValue`; planning-mode titration (`setCanonical`) keeps `formatValueStep`, where snapping to the grid is the point.
- **mL conversions default to the live pump concentration.** `units.js` `toCanonical`/`fromCanonical` fall back to `getPumpSettings(drugId).concentration` — the case's own, installed by setup and by `session.restore()` — never the `DRUG_DEFS` default. Pass `ctx.concentration` only when converting for a different context (a planner `cfg`, a dose template, a case that is not the live one). The `DRUG_DEFS` fallback made every keypad, editor, history, Next Up and drug-card mL figure read and write at 1% in a 2% propofol case: typed doses simulated as half the drug, planned rates labelled at twice the pump setting.
- **In-case keypad prefills share one path.** `keypad.js prefillFromCanonical(canonicalValue, task)` serves Ce target, redose threshold, emergence, last rate and last bolus — all five sources are canonical. Do not re-inline a `fromCanonical` + format block per type; that is how the `ceTarget` prefill drifted into reading raw canonical with `.toString()`.
- **The emergence countdown's "idle" is a direction, not a rate.** `exit-readout.js` ticks the countdown down 1 s/s and re-predicts only every 5 s while idle, which is valid *only* while Ce is falling. `getRateAtTime` walks rate/pause events and cannot see boluses, so a zero rate says nothing about a bolus that has just gone in: `isIdle` combines `rate === 0` with `!rising` and `!isInBolusPhase` (the latter covers the first seconds, where the plasma is loaded but the effect site is still coasting down). Never simplify it back to the pump rate — that counted the wrong way for the whole post-bolus rise, by 76 s on propofol and ~52 min on a ketamine push.
- **`predictTroughTime`'s bisection tolerance is relative to the target, never absolute.** An absolute µg/mL band is 0.01% of a propofol emergence target and 33% of a fentanyl one; at that width bisection returns on its first probe and the answer collapses onto the 0.5 min coarse grid. This function backs both the emergence and redose countdowns for every drug.
- **The Next Up panel never promises a counter-factual.** `exit-readout.js` answers "if you stopped now" while the pump runs, and SS/plateau assume the current rate holds. `js/ui/next-up.js` therefore surfaces Emergence only when `getEmergenceArrival().isIdle`, and `collectUpcoming` drops any milestone with a scheduled pump event before it. Do not relax either guard to make the list fuller.
- **Pump events and clinical forecasts get separate horizons in `collectUpcoming`.** A TCI plan is dense (dozens of steps over hours) so it needs `horizonMin`/`maxItems`; a forecast is sparse and legitimately distant (a ketamine redose threshold sits hundreds of minutes out) so it gets `milestoneHorizonMin`/`maxMilestones`. Never merge them back under one budget — that regression silences exactly the drugs with nothing else scheduled.
- **The pump horizon may hide a drug's later steps, never its next one.** `guaranteeNextPerDrug` admits each drug's soonest future pump event however distant — once, and only when the horizon walk left that drug with no row. The horizon is a *density* control (a dense TCI plan), and late in a long case the planner's maintenance steps spread out past 20 min apart, so without the floor the panel goes silent about the only action that drug has scheduled. Do not "simplify" it into a wider `horizonMin` — that re-breaks the dense early-case plan the 20 min budget exists for.
- **Below the redose threshold is not the same as due — direction decides.** `checkBelowThreshold` compares Ce to the previous sample on the first frame below: falling means it fell through and alarms at once; rising (or unknown) enters the same wait-and-watch state a dose does, resolving silently if Ce crosses upward or firing if Ce peaks below. Without this, arming a threshold mid-upswing alarms instantly for a dose that simply has not peaked. `js/pk/decay-predictor.js` carries the same idea as `hasBeenAbove`.
- **A dose only silences the redose alert while it is taking effect.** `settings.js` owns the occurrence lifecycle (`checkBelowThreshold` / `noteRedoseDose`): a dose sets `quietSince` and the panel goes quiet, then once Ce falls away from its post-dose peak *while still under threshold* the alert re-arms, counting from that dose. Peak-relative, not a fixed timer, so it tracks each drug's own onset. Never make "a dose clears it" permanent — an inadequate top-up then silences the panel for the rest of the case while the drug card still reads "Below Redose Threshold". `collectUpcoming` deliberately does **not** decide this: "was that dose enough?" needs Ce's direction, which an event list cannot answer.
- **Milestone acknowledgement keys must be occurrence-scoped.** `drugId:kind` is a per-drug slot that never leaves `liveKeys`, so a `cleared`/muted entry against it can never be pruned and one tap silences that drug's redose for the whole case. `milestoneKey()` appends an `occurrence` token; `next-up.js` builds it from `getRedoseGeneration()` plus whether the item is latched.
- **A crossed redose threshold latches; it is not a user action.** `approach.js` reports `belowThreshold`, `settings.getBelowSince(drugId)` stamps the crossing, and `collectUpcoming` keeps the item as `elapsed` with its own budget (exempt from `elapsedLookbackMin`/`maxElapsed`) until a tap or a bolus at/after the crossing clears it. Never let it expire on its own — the chime fires at that instant, so a self-clearing row alarms about something it just removed.
- **An unacknowledged overdue item owns the Next Up clock, counting up.** Skipping to the next item while the panel pulses red made the alarm read as belonging to that next item. `_renderClock` prefers `i.elapsed && _isActionable(i) && !_alarmMuted.has(i.key)` (oldest first — `collectUpcoming` guarantees elapsed items lead ascending, and `tests/test-upcoming.mjs` pins it). The count-up must use raw `t - item.time`: `_remSec` routes pump events through `displayedSecToEvent`, which floors at 0 for `source:'tci'` once `reactionDelaySec > 0`, freezing the display at `-0:00`.
- **Forecast caches that Next Up reads must be cleared, not just invalidated.** `getEmergenceArrival` (exit-readout.js) and `getMilestones` (approach.js) read per-drug module caches from outside the frame loop. Every branch of `updateExitReadout` that has nothing to forecast calls `_clearForecast()`, and `initSimScreen` calls `drugPanel.reset()` so each case starts them empty. An early return that only blanked the card, plus `invalidateAll()` keeping the values, put the previous day's emergence rows on a new case's Next Up.
- **A redose threshold is intermittent dosing only — never on a drug running TCI or a rate.** The user's rule. `js/sim/redose-threshold.js redoseThresholdBlock` decides "running" from the **event list** (TCI mode, a rate above 0 in force now, or one scheduled later). It ignores dose-reconciliation rates (`source: 'reconcile'`), and judges each drug at its own `entryTime`. The mode can't decide it: the event editor adds rates without `mode.set`, and a keypad rate of 0 is 'manual' with nothing running. `chartBridge.refresh()` runs app.js `enforceRedoseThresholdRule` first, so every mutation path, restore included, clears a blocked threshold. Clock changes count too: the timer popover refreshes through `onAdjust`, and the bridge's slow lane repaints the bar when a scheduled stop unblocks the drug. That clear is **always annotated** ("Redose Threshold Cleared · Infusion Running"): v0.5.17 made the two independent because a silent clear and a hidden rate display confused users. Set Threshold hides while blocked; never hide the rate display instead. Don't reintroduce INF + REDOSE or mode-based "is infusing" checks.
- **`nextUp.render(t)` must never default `t` to 0.** A rebuild against a zero clock makes every event look pending, poisons `_seenFuture`, and brings already-performed actions back as `missed`. It defaults to the live clock via `_now()`.
- **Next Up's rebuild throttle is not the thing that picks up an edit.** `next-up.js` reads its forecasts out of the drug-panel approach caches, and `chart-bridge.refresh()` invalidates those *then* calls `nextUp.render()` in the same pass — so that render always collects pre-mutation milestones. `render()` therefore sets `_dirty`, which `onFrame` honours ahead of `REBUILD_INTERVAL_MIN`; the throttle counts sim minutes and never elapses on a paused clock. Likewise `_renderList`'s signature must describe the row's *content* (`_verbFor`/`_valueFor`), not just `key:elapsed` — a redose key is deliberately stable across threshold edits and an event key is its id, so an identity-only signature freezes the visible text.
- **Only genuinely-pending items can be reported as `missed`.** `collectUpcoming` gates elapsed rows on the caller's `seenFuture` set — an event the user creates at the clock (manual bolus, Pause or Stop Pump) was never outstanding. This is not a `source` filter: a manually-added *future* event can genuinely be missed.
- **The Totals tab's numbers are defined, not tuned.** `case-stats.js` follows `getCumulativeDose`'s walk step for step, so a drug's total always equals the Log's "Total delivered" (the tests assert it). Each drug's average rate is **its total ÷ the case time**, and the case time is **global**: one span for every drug, from the first time any drug was given, by any route, to the last time any drug was given (the end of the last delivery, or a Stop pressed after it), or now while anything is still being given (`computeCaseStats`). Gaps (pauses, TCI holds, time between doses) are **not** subtracted. In the user's words: "the total amount of drug given over the case / the case time (simplified to first time drug was given to last time drug was given)" and "case time should be global for all drugs". It is deliberately not the rate while a pump ran. Averages show once the case has an infusion or a dose that starts after another has finished. Doses given together, such as an induction template, are a case time of 0. Negative amounts (dose reconciliations) stay in the total but are never a dose or a time drug was given (`correctionMg`). These definitions were chosen by the user; don't switch to per-drug or pump-only windows or infusion-only amounts, and don't subtract gaps. So were the units: fentanyl's average reads mcg/kg/h over mcg/h and ketamine's mg/kg/h over mg/h, whatever the keypad or pump shows (`DRUG_TASK_UNITS` `reportUnits`, which `checkAllowed` accepts but the keypad never offers). Propofol follows its working unit.
- **The service worker caches one version, whole.** `sw.js` precaches each same-origin file from `url?v=VERSION` (stored under the plain URL), then aborts the install unless the cached `js/version.js` and a fresh server read both equal `VERSION`; every lookup opens `CACHE_NAME`, never `caches.match()` across caches. A mixed cache (a new UI over an old model module) logged every Stop Pump as one more pause. Don't revert to plain-URL precache fetches or unscoped `caches.match()`; `tests/test-meta.mjs` pins all three.
- **Pump Total sync solves against `getCumulativeDose`, never a copy, and only Sync forgets skipped steps.** The clock popover's Pump Total mode (`js/ui/pump-sync.js` → `js/sim/dose-sync.js solveElapsedForTotal`) moves the clock to where the sim had delivered the typed total. It bisects the Log's own dose function, so the Log reads the typed number afterwards. Where several times fit (a pause, a TCI hold, a negative reconciliation), it takes the one nearest the current clock. `nextUp.forgetPassed` is Sync-only: its premise is that the pump ran the steps it jumped over. Apply and Now make no such claim and keep MISSED reporting. All three move the clock through `timer.js _jump`, the one `onAdjust` call. The pane's buttons toggle classes rather than re-render, because the popover closes on a click whose target has left the DOM.
- **The chart stack is vendored, never CDN-loaded.** Chart.js and its annotation/zoom/hammer plugins live in `js/vendor/` and are listed in `sw.js`'s *mandatory* same-origin precache. This is not a preference: a missing annotation plugin does not throw — Chart.js draws the curves and silently discards every annotation, so the threshold lines and nomogram bands vanish with an empty console. `createChart` asserts both plugins registered (`assertChartPlugins`). Never move these to a CDN, and never move them into the tolerant precache group.
- **`pharmacology.js` is GPL-3.0.** Never import, bundle, or copy code from `/mnt/project/pharmacology.js`. Reference only.

## Code Map

Explore with Glob/Grep for details; this is orientation, not an index. Four files are thin re-export shims over directories of the same name: `js/sim/events.js`, `js/sim/tci-planner.js`, `js/ui/drug-panel.js`, `js/ui/chart.js` — edit the modules inside the directory, keep the shim's export surface stable.

```
js/pk/        PK-PD models (eleveld, fentanyl, ketamine, pd), matrix engine,
              decay + steady-state predictors
js/sim/       events/  event list: replay, query, CRUD, actions (findActiveBolus)
              tci/     planners (stepped, cet, cet-conservative, emulation) +
                       shared.js (DEFAULT_SCHEME_CONFIG, makeQuantizers)
              simulation.js (facade), simtiva-reference.js (clean-room eigenvalue math)
              upcoming.js (pure: classifyFutureEvents + Next Up curation),
              case-stats.js (pure: per-drug totals; global case time + averages),
              redose-threshold.js (pure: may a drug hold a redose threshold?),
              dose-sync.js (pure: when had the sim delivered a given total?)
js/util/      constants.js (DRUG_DEFS, DRUG_IDS, DRUG_TASK_UNITS, pump settings,
              PUMP_MANDATORY), units.js (conversion + quantize), math.js,
              event-label.js (formatEventAction — one formatter, 3 variants)
js/ui/        chart/ (index, annotations, gestures, plugins/), drug-panel/,
              settings, keypad, event-editor, patient-modal, setup, history,
              next-up (Next Up HUD), case-totals (Totals tab), mode, timer,
              pump-sync (clock popover's Pump Total pane),
              controls, persist, alert-sound
js/sync/      cloud sync: patient pull, case/template push-pull, dose templates
js/app.js     entry point + wiring; js/app/ has settings-ui, tci-modal, session,
              chart-bridge (per-frame updates), portrait-layout
js/version.js APP_VERSION — bump here (and sw.js) only
```

## TCI Planners

| Mode | Key characteristic | Function |
|---|---|---|
| `stepped` | Conservative, binary-search bolus | `planTCIScheme` |
| `cet` | Fast onset, peak-matched bolus | `planTCISchemeCET` |
| `cet-conservative` | SimTIVA-style, rate-corrected bolus | `planTCISchemeCETConservative` |
| `cet-emulation` | SimTIVA deliver_cpt port, best accuracy | `planTCISchemeEmulation` |

**Production uses `cet-emulation` only** (factory default; the setup picker is hidden unless `localStorage['tci-dev-planners'] === 'true'`). `stepped`/`cet`/`cet-conservative` are retained for development but never shipped — `simulation.js planTCI` still dispatches all four by `tciMode`.

The emulation planner maintains a parallel SimTIVA eigenstate (`ps1/ps2/ps3`); after any Ce-boost `engine.advance()`, call `refitEigenstate()` before resuming Cp-targeting. `computeRateCorrFactor` in `simtiva-reference.js` takes `(rawBolusMg, peakTimeSec, maxRateMgSec, e_coef, lambda)` — not pump-rate scalars — and simulates Ce second-by-second to find the correction duration. Full algorithms and validation data: `TCI-PLANNERS.md`.

## Pump Settings

- Always read via `getPumpSettings(drugId)` — never hardcode 750 ml/h or 10 mg/mL. `maxRate` is auto-derived (`bolusRateMlH * concentration / 60` mg/min).
- **Concentration is saved per-case**: `session.js save()` records a `pumpConcentrations` map and `restore()` prefers it over the live global, so old cases replay at the concentration they were planned under. **8.33 mg/mL propofol is non-sticky** (`NONSTICKY_PROPOFOL_CONCS`): valid for the live case and its save, but never persisted as the setup default.
- The global max pump rate has two UI controls (setup screen `#input-max-pump-rate` and Settings → Simulation `#set-max-pump-rate`) kept in lockstep via `setup.js setGlobalMaxPumpRate()`. Changes affect subsequent plans/boluses only — no automatic replan.
- `pumpEnabled` is per-drug delivery method. Propofol is pump-mandatory (`PUMP_MANDATORY`); fentanyl/ketamine default to manual — when pump is OFF, `mode.js updateModeUI()` hides rate controls and locks the drug to intermittent IV-push boluses.

## Settings & LocalStorage

User settings live in `js/ui/settings.js` (`getSettings()`/`setSettings()`, one JSON blob under `'tci-warn-settings'`); the `DEFAULTS` object there is the authoritative key/default/range list. UI wiring is in `js/app/settings-ui.js`. To add a setting: extend `DEFAULTS` + its validator, add the `<input>` to the matching tab in `index.html`, wire it in `settings-ui.js`.

Keys persisted outside the blob — note the working-vs-default unit split:

- `tci-pref-{bolus|rate}Unit-{drug}` — **working** (in-case) display unit, mutated by mid-case keypad/editor swaps; reseeded on New Case.
- `tci-pref-{bolus|rate}Unit-{drug}-default` — **setup default**, owned by the setup screen (`getSetupDefaultUnit`). Deliberately decoupled so mid-case swaps never overwrite the setup default.
- `tci_lastBolus_{drug}` / `tci_lastRate_{drug}` — last dose given, in canonical mg / mg/min; prefills the bolus and rate keypads. **Cleared when a case begins**, by `session.js resetCaseCarryOver()` — which also reseeds the working unit keys, and must be called from `newCase()`, from setup's `onConfirm`, and from the cloud-pull handler (a pulled case is a different case on this device): a cold start (page reload, PWA relaunch, or the reload after a service-worker update) reaches the setup screen without `newCase()` ever running. A canonical dose re-derives against the new patient's weight in a per-kg display unit, so carrying it across cases showed the previous patient's dose as a different mg/kg. Cross-case doses belong in the starting-dose template; `restore()` deliberately keeps the memory, since it resumes the same case.
- `tci-pref-quantizeInDisplay`, `tci-pump-enabled-{drugId}`, `tci-pump-max-rate`, `tci-pref-history-show-notations`, `tci-sync-code`, `tci-dose-template`, `tci-dose-template-armed`; pump settings and saved cases via `js/ui/persist.js`.
- `tci-pref-time-entry-unit` — `'case'|'real'`, the last-used choice in every time-entry dialog that offers one (Add/Edit Event, Dose Reconciliation, the clock popover's Elapsed Time / Start Time). The user's rule: such dialogs default to the last one used. One shared key, owned by `time-picker.js` (`getTimeEntryUnit`/`setTimeEntryUnit`); modals open through `picker.open()` and record with `picker.rememberUnit()` **on commit only**, never on a toggle the user cancels, and never while Real is unavailable (a pre-case entry is not a choice). Pump Total is not a time entry and is never the default.
- **Preferences cloud-sync** (`js/sync/prefs-sync.js`): `prefsManifest()` is the single list of keys that push/pull under the pairing code (kind `prefs`). When adding a persisted preference key, add it to the manifest (or deliberately exclude it there with a comment). `applyPrefs` only ever writes manifest keys — never extend it to arbitrary payload keys.

## UI Conventions & Gotchas

- **Emergence naming**: the "time until Ce decays to a target" concept is labelled **Emerge → / Emergence** in all user-facing text, but internal symbols (`exitCe`, `setExitLine`, `.btn-ctrl-exit`, `#<drug>-exit`, …) intentionally keep the old `exit` names — do not rename them.
- **Prefilled keypad buffers replace on first keypress**: pre-populated buffers are flagged `prefilled`; the first digit/decimal/backspace clears instead of appending, and switching fields re-arms the flag.
- **Notations are not PK events**: editorial notes live in the `annotations[]` array (`addAnnotation`/`deleteAnnotation` in `app.js`), merged time-sorted into history with events ranked before same-timestamp notes — except notes with `pre: true` ("Case Started"-style announcements) which rank first. Drug-tagged notes show only in that drug's history.
- **Chart gesture handling**: `gestures.js` binds inspect-handle drag listeners on `canvas.parentElement` in **capture phase** so they beat Chart.js's hammer listeners, and disables `plugins.zoom.pan` during an active handle drag (iPad pan hijacking). Keep `touch-action: none` on the canvas.
- **The iOS status bar is solid (`default`), never `black-translucent`.** Since iOS/iPadOS 26.1 (still in 27) the system draws a dark gradient over Home Screen apps using black-translucent; it lay across the top bar as a drop shadow. `theme-color` (static meta, `settings-ui.js THEME_META_COLORS`, manifest) is each theme's `--bg-card` so the bar continues the top bar, and `:root` declares `color-scheme` per theme (iPadOS 27 has painted the bar white without it). iOS reads the tag at install time: changing it only reaches a device after a Home Screen reinstall. **On iPad that is not enough**: iPadOS 27 darkens the top ~35 px of the page whatever the style (confirmed after a clean reinstall). A 34 px band below it (v0.6.7.2) worked but was an ugly black strip. What's used instead is an r/PWA workaround: iOS drops the gradient while a full-width fixed element sits at the top. The `<head>` script `#ios-top-edge` flags the iOS/iPadOS Home Screen app (`html.ios-top-edge`) and slides `#ios-top-edge-bar`, the first element in `<body>`, from `top:5px` to `4px` (`.arrived`) two frames after load. It does that again on return from the background, on `pageshow` and on rotation. The rules are empirical and every one matters:
  - the bar must *arrive*, never just be there at launch;
  - it must be over 10 px tall and carry a colour (30 px, `background-color:var(--bg-card)`). WebKit reads the colour from the style and paints the status bar with it, so `background-clip:text` (no text, `-webkit-` prefixed too) keeps the colour while drawing nothing;
  - it must be the **topmost** fixed box at the spot WebKit checks (about 4 px down, mid top edge), so it sits above every layer (`z-index:2147483647`, `pointer-events:none`). v0.6.7.3 put it under the screens; an open dialog's fixed, backdrop-filtered overlay then won that spot, and now and then the gradient stayed after the dialog closed, until a relaunch (v0.6.7.4). Never give anything a z-index above the bar's; the test checks every z-index in `index.html` and `js/`;
  - it must stay.

  Undocumented iOS behaviour, so an update can break it. If it does, the measured fallback is v0.6.7.2's band. `tests/test-meta.mjs` pins all of it.
- **Portrait layout measures with `getBoundingClientRect()`**, summing children — `scrollHeight` lies when content fits inside a larger container (`js/app/portrait-layout.js`).
- **A Stop is a flagged pause, and only the Totals reads the flag.** Stop Pump (the pump button once the pump is paused) writes a `pause` with `endsInfusion: true`. Delivery is already 0, so replay, curves, emergence and Next Up treat it as a pause, and `upcoming.js` draws no marker for it. Its one effect is in `case-stats.js`: the drug's `lastGiven` moves to the Stop, so the global case time, and every drug's average, runs to it (the paused time counts as giving at 0 rate). A plain pause still ends the giving where it is. `pumpButtonAction` (app.js) decides Pause vs Stop for both the click and the label (`awaitingStop`), so they can't disagree. Stop is offered once the drug is idle and, since its last Stop, either infused or was paused after a dose (a Pause in the TCI induction hold counts); while a mid-bolus Pause waits for the bolus end (`pauseAwaitingBolusEnd`) the button offers nothing. `onPumpPause` clears forward **before** `addPause`: `addPause` defers a mid-bolus pause to the bolus end, and clearing after it deleted that pause, so the pump ran on. The Stop path also sets the flag on the event `addPause` returns, so a stale model module can't turn a Stop into one more pause. Save, restore, preview clones and the event editor all carry the flag; dropping it anywhere silently shortens every average.
- **A value that repaints in place must hold its width.** The Totals Avg rate formats with `formatValueFixed` (trailing zeros kept) and stacks its units one per row (`case-totals.js stackParts`). `formatValue` turned `52.1` into `52` whenever an average crossed a whole number. With an inline ` · ` join, that made the line wrap and unwrap as it ticked in the iPad mini's side column. Don't route it back through either.
- **Check a CSS class prefix is free before using it.** Most of `index.html`'s rules are unscoped, so a new `.foo-label` restyles every existing `.foo-label`. `.ct-*` is the top-bar case-time clock; the Totals tab uses `.tot-*` after an unscoped `.ct-value` shrank the ET clock.
- **Dim/bright buttons** (`mode.js`): controls are muted by default; full color + glow only with `active-mode`. Clinical look — no halos or transforms.
- New chart overlays get a setter on `js/ui/chart.js` plus a propagation step in `chart-bridge.js onFrame`; user-dimmable overlays plumb through `_overlayAlpha`/`_nomogramOpacity` in chart scope so they survive annotation rebuilds.

Detailed UI/UX history and rationale for all of the above: `DEVELOPMENT.md` (session log).

## Versioning

`js/version.js` is the single source of truth; `sw.js` `VERSION` must stay in lockstep (service-worker reload keys off both).

- `1.0` — reserved for release
- `0.x` — major revisions or feature additions
- `0.x.x` — minor revisions and feature changes
- `0.x.x.x` — bug fixes and tweaks

Patch numbers may go multi-digit (`0.3.14.15` is valid). **Never bump a higher level because a lower level looks "full"** — `0.5.9 → 0.5.10` is correct; `0.5.9 → 0.6.0` for a routine patch is not.

## Workflows

- **Every code change** (not docs-only): bump `js/version.js` + `sw.js` per the scheme above, add a `CHANGELOG.md` entry and a matching "Interim" block at the top of `DEVELOPMENT.md`, and confirm `node tests/run-tests.js` is green before committing.
- **Commits open a PR by default** on `narcolepticdoc/tcisim` via the GitHub MCP tools, unless the user says otherwise.
- **Before follow-up commits to a branch that already has a PR, check the PR's state first** (`mcp__github__list_pull_requests` with `head: narcolepticdoc:<branch>`, or `pull_request_read`). Open → keep committing, push updates it. Merged/closed → do **not** reuse the branch (push won't reopen it); branch off current `HEAD` (`git checkout -b claude/<descriptive-name>`) and open a new PR. Re-run this check after every merge.
- **Adding a drug**: implement `js/pk/<drug>.js` exporting `MODEL_NAME`, `MODEL_DESCRIPTION`, `calc<Drug>Params(patient)`; register in `DRUG_DEFS`, `DRUG_IDS`, `DRUG_TASK_UNITS`; wire `simulation.js modelNames`; add `chart-bridge.js CHART_DRUG_CONFIG` entry; add setup tab + drug card markup in `index.html`.
- **Editing a TCI planner**: thread `cfg` through and call `makeQuantizers(cfg)` so the planner participates in display-unit rounding; in the emulation planner, `refitEigenstate()` after any direct `engine.advance()`.

## Docs

- `ARCHITECTURE.md` — engine, event system, module responsibilities
- `TCI-PLANNERS.md` — planner algorithms, validation data, remaining gaps
- `DEVELOPMENT.md` — complete session log, known issues, roadmap
- `CHANGELOG.md` — versioned release notes
- `DEPLOY.md` — Vercel + Upstash cloud-sync backend setup
- `SCRATCHPAD-SYNC-SPEC.md` — sender-side contract for cloud patient sync
- `LICENSE-NOTES.md` — clean-room implementation notes, file audit
- `CASE-LOG-PLAN.md` — scoped plan for a multi-case log with read-only review (not started)
