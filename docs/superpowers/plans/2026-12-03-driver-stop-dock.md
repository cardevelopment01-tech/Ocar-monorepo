# Driver Stop Dock Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Inside the Google guided-navigation screen, show the driver which stop is next, acknowledge arrival, run the one-way wait with a slide to continue, and acknowledge reaching the pickup or drop, all in a row that is part of the bottom control area and never covers anything.

**Architecture:** Two pure modules (a view model and an arrival resolver with injected dependencies) carry all the logic and are unit tested. One presentational component (`StopDock`) renders the view model. `GoogleGuidedMap` owns the phase state, calls the resolver from the arrival handler, and lays the dock out between the native `NavigationView` and the existing control strip (the map shrinks; nothing is overlaid).

**Tech Stack:** React Native (Expo SDK 57 on `main`), TypeScript with `exactOptionalPropertyTypes`, `react-native-reanimated`, `@googlemaps/react-native-navigation-sdk`, vitest.

**Spec:** `docs/superpowers/specs/2026-12-03-driver-stop-navigation-ux-design.md` (mockup: https://claude.ai/artifact/TDtCMCYazWVqwY2NvHhbRn)

## Global Constraints

- No server, API or schema change. Reuse `markStopArrived` and `markStopStatus(rideId, seq, 'reached')` from `features/active-ride/api.ts`.
- Nothing of ours is drawn over the map or over Google's own UI. The dock is a sibling View below `NavigationView`, above the control strip.
- SOS stays where the ride screen docks it (bottom-right of the control strip). `GUIDED_CONTROLS_HEIGHT` (76) is unchanged.
- Slides, never taps, start or end a metered wait (`SlideToConfirm`).
- `exactOptionalPropertyTypes: true`: build objects first, set optional fields conditionally.
- Final destination: no ride action from the map. The dock acknowledges, then the existing `handleClose()` runs; the arrived slide and the code entry stay on the stage sheet.
- Haptics use React Native `Vibration` (already used by `SlideToConfirm`); do not add `expo-haptics`.
- No `Co-authored-by` line in any commit.

## Review Focus

- A repeated arrival event (GPS jitter) while a slide is open or a save is in flight must do nothing.
- The server save fails (arrive or reach): the row says so, offers Retry, and the stop is not silently lost; `Close guidance` still works.
- The rider adds or skips a stop while the dock shows: the count updates and nothing jumps.
- The screen unmounts or guidance is re-initialised while a save or the resume call is awaited: do not call `startGuidance()` on a dead screen.
- Arrival at the final destination while a stop is still pending (or none exists): never throws, never leaves the map stuck open.

---

### Task 1: Dock view model

**Files:**
- Create: `apps/driver-mobile/src/features/active-ride/stopDock.ts`
- Test: `apps/driver-mobile/src/features/active-ride/stopDock.test.ts`

**Interfaces:**
- Produces:
  - `type DockPhase = 'driving' | 'arrived' | 'reached' | 'resuming' | 'error' | 'destination'`
  - `type DockInput = { phase: DockPhase; meterWait: boolean; ordinal: number; total: number; address: string | null; hasPendingStop: boolean; hasNextStop: boolean; destination: 'pickup' | 'drop' }` (`ordinal` is the 1-based position of the stop in focus, `total` counts reached plus pending stops, skipped excluded)
  - `type DockView = { visible: boolean; chip: { kind: 'count'; n: number } | { kind: 'tick' } | { kind: 'alert' }; tone: 'neutral' | 'success' | 'error'; title: string; subtitle: string; showDistance: boolean; showWait: boolean; slide: { label: string; doneLabel: string } | null; action: 'retry' | 'exit' | null }`
  - `dockView(input: DockInput): DockView`
  - `formatDistance(metres: number | null): string` (`null` gives `''`; under 1000 m gives `450 m` rounded to the nearest 10; otherwise `3.2 km`)
  - `formatWait(totalSeconds: number): string` (`m:ss`, negative clamps to `0:00`)

- [ ] **Step 1: Write the failing tests** in `stopDock.test.ts`, one `it` per row, with these exact expectations:
  - driving, `ordinal 1, total 2, address 'Cuttack bus stand', hasPendingStop true`: `visible true`, `title 'Stop 1 of 2'`, `subtitle 'Cuttack bus stand'`, `showDistance true`, `chip {kind:'count', n:1}`, `slide null`, `action null`.
  - driving with `hasPendingStop false`: `visible false`.
  - driving with `address null`: `subtitle 'Next stop'`.
  - arrived with `meterWait true`: `title 'Reached Stop 1'`, `subtitle 'Wait is billed from arrival'`, `showWait true`, `slide {label:'Slide to continue trip', doneLabel:'Continuing'}`, `chip {kind:'tick'}`, `tone 'success'`.
  - reached with `meterWait false, hasNextStop true`: `title 'Reached Stop 1 · continuing'`, `slide null`, `showWait false`; with `hasNextStop false`: `title 'Reached Stop 1'`.
  - resuming: `title 'Continuing to Stop 2'` when `hasNextStop`, else `'Continuing to the drop'`.
  - error: `title "Couldn't save this stop"`, `subtitle 'Stop 1 of 2'`, `action 'retry'`, `chip {kind:'alert'}`, `tone 'error'`, `slide null` (the error row offers Retry only), `showWait false`, `showDistance false`.
  - destination with `destination 'drop'`: `title 'Reached the drop'`, `subtitle 'Your ride steps are next'`, `action 'exit'`; with `'pickup'`: `title 'Reached the pickup'`.
  - `formatDistance(null)` is `''`, `formatDistance(450)` is `'450 m'`, `formatDistance(444)` is `'440 m'`, `formatDistance(3200)` is `'3.2 km'`, `formatDistance(999)` is `'1000 m'`.
  - `formatWait(0)` is `'0:00'`, `formatWait(75)` is `'1:15'`, `formatWait(-5)` is `'0:00'`.
- [ ] **Step 2: Run** `cd apps/driver-mobile && npx vitest run src/features/active-ride/stopDock.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** the exports above in `stopDock.ts`. Pure functions, no React, no imports. The strings are exactly those in Step 1.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(driver): stop dock view model`.

### Task 2: Arrival resolver

**Files:**
- Create: `apps/driver-mobile/src/features/active-ride/stopArrival.ts`
- Test: `apps/driver-mobile/src/features/active-ride/stopArrival.test.ts`

**Interfaces:**
- Consumes: nothing from other tasks.
- Produces:
  - `type ArrivalDeps = { markArrived: (seq: number) => Promise<void>; markReached: (seq: number) => Promise<void>; pauseGuidance: () => Promise<void>; resumeGuidance: () => Promise<void>; isCancelled: () => boolean }` (`pauseGuidance` is `stopGuidance`; `resumeGuidance` is `continueToNextDestination` then `startGuidance`; both must already swallow their own errors)
  - `type ArrivalOutcome = { kind: 'destination' } | { kind: 'waiting'; seq: number } | { kind: 'reached'; seq: number } | { kind: 'save-failed'; seq: number; step: 'arrive' | 'reach' } | { kind: 'ignored' }`
  - `resolveArrival(input: { isFinalDestination: boolean; stopSeq: number | null; meterWait: boolean }, deps: ArrivalDeps): Promise<ArrivalOutcome>`
  - `confirmContinue(seq: number, deps: ArrivalDeps): Promise<ArrivalOutcome>` (the slide: `markReached`, then `resumeGuidance` unless cancelled)
  - `retryStep(step: 'arrive' | 'reach', seq: number, deps: ArrivalDeps): Promise<ArrivalOutcome>` (`'arrive'` repeats `markArrived` and returns `waiting`; `'reach'` is `confirmContinue`)

- [ ] **Step 1: Write the failing tests** with fake deps (`vi.fn`), one per rule:
  - final destination returns `{kind:'destination'}` and calls none of the deps.
  - not final, `stopSeq null`: calls `resumeGuidance`, returns `{kind:'ignored'}`.
  - one-way (`meterWait true`) with a stop: calls `markArrived(seq)` then `pauseGuidance`; returns `{kind:'waiting', seq}`; never calls `markReached` or `resumeGuidance`.
  - one-way, `markArrived` rejects: still calls `pauseGuidance`; returns `{kind:'save-failed', seq, step:'arrive'}`.
  - other ride types with a stop (`meterWait false`): calls `markReached(seq)` then `resumeGuidance`; returns `{kind:'reached', seq}`; never calls `markArrived`.
  - other ride types, `markReached` rejects: calls `pauseGuidance`, not `resumeGuidance`; returns `{kind:'save-failed', seq, step:'reach'}`.
  - `confirmContinue`: success calls `markReached` then `resumeGuidance` and returns `reached`; rejection returns `save-failed` with `step 'reach'` and does not resume; when `isCancelled()` is true after `markReached`, it does not call `resumeGuidance` (still returns `reached`).
  - `retryStep('arrive', seq)` success returns `waiting` and does not call `pauseGuidance` again; `retryStep('reach', seq)` behaves as `confirmContinue`.
- [ ] **Step 2: Run** `npx vitest run src/features/active-ride/stopArrival.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the three functions in `stopArrival.ts`: plain async functions with `try/catch` around the two server calls. Decision (ceiling): a failed save pauses guidance until Retry or `Close guidance` (today the map keeps guiding and the stop stays pending); revisit if drivers report being held at a stop by a flaky network.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(driver): arrival resolver for stops, with save failure and retry`.

### Task 3: StopDock component

**Files:**
- Create: `apps/driver-mobile/src/features/active-ride/components/StopDock.tsx`

**Interfaces:**
- Consumes: `DockView`, `formatWait` from `../stopDock`; `SlideToConfirm` from `./SlideToConfirm` (props `label`, `doneLabel`, `onConfirm`).
- Produces: `StopDock(props: StopDockProps): JSX.Element | null` with `type StopDockProps = { view: DockView; distanceText: string; waitSince: string | null; total: number; onSlideConfirm: () => Promise<boolean>; onAction: () => void }`

- [ ] **Step 1: Implement** the component. Renders `null` when `!view.visible`. Layout: a row (min height 60, white `colors.surface`, a 1 px top border, `colors.line` or the existing hairline token) with a 36 px chip (teal `colors.tealCta` for `count`, green for `tick`, error red for `alert`), title over subtitle (title `fonts.bold`, subtitle `colors.ink600`, both single line with ellipsis), then on the right either the distance (`distanceText`, bold, with tabular figures) when `view.showDistance`, or the wait pill (warning tint, same style as `StopCard`'s `waitPill`, running `formatWait` from `waitSince` via a 1 s interval started only while `showWait`), or a button for `view.action` (`Retry` in the error colour, `Exit` neutral). Under the row, when `view.slide` is set, a `SlideToConfirm` with `view.slide.label`, `doneLabel` and `onConfirm={onSlideConfirm}`. Use `serverNow()` from `@/services/api` for the wait clock like `StopCard`.
- [ ] **Step 2: Motion.** Use `react-native-reanimated` only with opacity and transform, easing `Easing.out(Easing.cubic)` at 220 to 380 ms, `useReducedMotion()` to drop to a plain 120 ms fade. The chip gets a single scale pulse (1 to 1.18 to 1 over 350 ms) whenever `total` changes after mount (a rider added a stop). The slide area fades and rises in on entry. No layout animation on the native map.
- [ ] **Step 3: Accessibility.** The row has `accessibilityRole="summary"` and `accessibilityLiveRegion="polite"`; the action button has a label (`Retry saving this stop` / `Exit navigation`).
- [ ] **Step 4: Type-check** `cd apps/driver-mobile && npx tsc --noEmit`. Expected: no errors.
- [ ] **Step 5: Commit** `feat(driver): StopDock row for stops and arrival`.

### Task 4: Wire into the guided map and the ride screen

**Files:**
- Modify: `apps/driver-mobile/src/features/active-ride/components/GoogleGuidedMap.tsx` (props, arrival handler, layout)
- Modify: `apps/driver-mobile/src/app/active-ride/[id]/index.tsx:230-233` (guidedStops) and `:309-316` (props)

**Interfaces:**
- Consumes: `dockView`, `formatDistance`, `DockPhase` (Task 1); `resolveArrival`, `confirmContinue`, `retryStep` (Task 2); `StopDock` (Task 3); `haversineMetres` from `../geo`; `useDriverPositionStore` from `@/services/location/driverPositionStore`.
- Produces: `GuidedStop` becomes `{ sequence: number; lat: number; lng: number; address?: string | null; arrivedAt?: string | null }`; `GoogleGuidedMapProps` gains `stopCounts?: { done: number; total: number }` (done = reached stops, total = reached plus pending, skipped excluded).

- [ ] **Step 1:** In the ride screen, extend `guidedStops` to include `address: s.address ?? null` and `arrivedAt: s.arrivedAt`, and compute `stopCounts` (`done` = stops with status `'reached'`, `total` = stops not `'skipped'`); pass it to `GoogleGuidedMap`. Build the objects, no `undefined` values.
- [ ] **Step 2:** In `GuidedMapInner`, add state `dock: { phase: DockPhase; seq: number | null; step: 'arrive' | 'reach' | null; arrivedAt: string | null }` starting at `{ phase: 'driving', seq: null, step: null, arrivedAt: null }`. Build `ArrivalDeps` once per call (wrapping `navigationController.stopGuidance().catch(() => {})` and `continueToNextDestination().catch(() => {})` then `startGuidance().catch(() => {})`, `isCancelled` reading a `cancelledRef` set false on mount and true in the init effect's cleanup).
- [ ] **Step 3:** Replace the `setOnArrival` body with: keep the `resolvingStop` ref guard; call `resolveArrival({ isFinalDestination: event.isFinalDestination, stopSeq: stopsRef.current[0]?.sequence ?? null, meterWait }, deps)`; map the outcome to dock state and side effects:
  - `destination`: phase `'destination'`, `Vibration.vibrate(15)`, start a 2000 ms timer (kept in a ref, cleared on unmount and on exit) that calls `handleClose()`; leave `resolvingStop` true.
  - `waiting`: phase `'arrived'`, `arrivedAt` = the stop's `arrivedAt` from props if present else `new Date(serverNow()).toISOString()`, `Vibration.vibrate(15)`, call `onStopResolved?.()`, leave `resolvingStop` true until the slide completes.
  - `reached`: phase `'reached'`, `Vibration.vibrate(15)`, `onStopResolved?.()`, then after 2500 ms (ref timer) set phase `'driving'` and clear `resolvingStop`.
  - `save-failed`: phase `'error'` with `seq` and `step`; clear `resolvingStop`.
  - `ignored`: clear `resolvingStop`.
- [ ] **Step 4:** Implement the dock handlers: `onSlideConfirm` runs `confirmContinue(dock.seq, deps)` and resolves `true` unless the outcome is `save-failed` (then set phase `'error'` and resolve `false` so the slide springs back); on success set phase `'driving'`, call `onStopResolved?.()`, clear `resolvingStop`. `onAction`: for `'retry'` run `retryStep(dock.step, dock.seq, deps)` and apply the same outcome mapping; for `'exit'` clear the destination timer and call `handleClose()`.
- [ ] **Step 5:** Compute the view: `dockView({ phase, meterWait, ordinal: (stopCounts?.done ?? 0) + 1, total: stopCounts?.total ?? stops.length, address: stops[0]?.address ?? null, hasPendingStop: stops.length > 0, hasNextStop: stops.length > 1, destination: curbPickup ? 'pickup' : 'drop' })`. Distance: `formatDistance` of `haversineMetres` between `useDriverPositionStore((s) => s.position)` and `stops[0]`, only while phase is `'driving'` and both exist (straight-line; an SDK road-distance listener is a later step).
- [ ] **Step 6:** Render `<StopDock …/>` between `<NavigationView style={styles.nav} />` and the controls `View`. Do not change the control strip.
- [ ] **Step 7:** The init effect's re-init key and the added-stop effect stay as they are.
- [ ] **Step 8: Verify** `cd apps/driver-mobile && npx tsc --noEmit && npx eslint src/features/active-ride src/app/active-ride && npx vitest run`. Expected: no type or lint errors; all tests pass.
- [ ] **Step 9: Commit** `feat(driver): stop dock in the guided map, final destination acknowledges and exits`.

### Task 5: Verification and hand-off

- [ ] **Step 1:** Run the full driver test suite and the rider type-check (`cd apps/rider-mobile && npx tsc --noEmit`) since `packages/mobile-shared` is untouched but confirm nothing else moved.
- [ ] **Step 2:** Push the branch and open a PR to `main` with the mockup link, the list of states, the decisions (straight-line distance in v1, Vibration not expo-haptics, failed save pauses guidance until Retry or Close guidance), and what is **not** verified.
- [ ] **Step 3: Device checklist** (needs the phone and a real ride; state plainly in the PR that it was not run if it was not): a one-way ride with two stops (arrival shows, wait runs, slide continues, route resumes); a round-trip ride (reached shows, guidance continues); a forced save failure (Retry works, `Close guidance` works); the rider adds a stop mid-trip (count updates); arrival at the pickup (curb waypoint) and at the drop (acknowledge, exit, stage sheet slide present).
