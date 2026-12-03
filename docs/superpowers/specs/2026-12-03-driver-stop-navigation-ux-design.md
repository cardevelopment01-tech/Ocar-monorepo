# Driver stops inside the navigation window: design

Status: proposed, not built. Date: 2026-12-03. Size: small change (one screen, no server or schema change).

## Intent

When a ride has stops, the driver should always know, at a glance and without leaving the map, **which stop is next, that arriving at it was recorded, and what to do next**. Today the guided map (Google `NavigationView`, which owns the whole screen) shows none of this: on a one-way ride it closes itself on arrival and drops the driver on the stop card, on other ride types it silently auto-marks the stop, and if the server call fails the stop stays pending and nobody is told.

## Goals

- Stop context (next stop, how many, distance) visible in the map at all times, readable in one glance while driving.
- Arrival is acknowledged within a moment: a clear, calm confirmation, a soft haptic, and (one-way) the wait clock visibly running.
- One-way: the map **stays open** through the wait. The driver never loses their place; continuing is one deliberate slide, and the route to the next stop resumes.
- A failed save is visible and recoverable with one tap.
- Premium, restrained feel: the existing brand tokens and type, one spring, no decoration that competes with the road.

## Non-goals and anti-goals

- No server, API or schema change. No change to what the stop endpoints do or to billing.
- Not restyling Google's own turn banner (the black block). That is a separate investigation.
- Not a new map, not custom turn-by-turn. A design that makes the driver look at the phone longer is a failure even if it looks good. Never cover anything on the screen.
- Never let a stray touch start or end the metered wait (the existing `SlideToConfirm` rule stays).

## Constraints

- Google's navigation view cannot host our views except one portrait-only secondary-header slot, and it draws its own UI inside the map: the turn banner on top, a trip-progress bar at the bottom (about 64-72 dp, e.g. "2 hr 28 min · 109 km"), a report-incident button and a compass at the right edge. Seen on the real screen (realme RMX3381, 2026-12-03 23:28).
- **Nothing of ours may cover any of that.** A floating card over the map was tried first and rejected by the owner for overlapping the screen.
- `exactOptionalPropertyTypes` and the repo's lint rules apply. Animation uses `react-native-reanimated` (already used by `TransientToast`).

## Approaches considered

- **A. Stop dock: the stop row is part of the bottom control area (chosen).** The ride screen already ends the map where the control strip (`GUIDED_CONTROLS_HEIGHT`: Close guidance, sound, SOS) begins. The dock is that strip plus a stop row above it; the map view is laid out in the space that is left. Nothing overlaps, Google's bars and buttons stay fully visible, and SOS never moves. Same idea Uber's engineers describe: the bottom panel registers the space it takes so the driver's pin and route are never hidden.
- **B. Floating card over the map.** Rejected: it covers Google's trip bar and report button.
- **C. Keep today's close-and-hand-off.** Rejected on the owner's choice: the map and the wait timer stay two separate screens.

## Design

### The dock (below the map, above nothing)

Layout, top to bottom: map (flex, shrinks), **stop row**, slide area (only while a slide is needed), existing control strip (unchanged).

1. **Driving to a stop.** One row, about 60 dp: a count chip, `Stop 1 of 2` over the short address, and distance with time on the right. Hidden when no stop is pending. Distance comes from the navigation SDK's remaining-distance listener; fall back to straight-line distance from the driver's position.
2. **Arrived, one-way (wait is billed).** The chip becomes a green tick (drawn in), the row reads `Reached Stop 1` with the running wait clock in the same warning-tint pill as `StopCard`, and the slide area folds open under it: `Slide to continue trip`. Guidance is paused (not closed), the map stays open. Like Uber's confirm-stop bar, it never ends the trip; the final destination has its own state, described below.
3. **Reached, other ride types (no wait).** The row shows the tick and `Reached Stop 1 · continuing` for about 2.5 s, then the next stop takes its place and guidance moves on by itself (today's behaviour, now with feedback).
4. **Error.** The row turns amber-red: `Couldn't save this stop` with one `Retry`; the slide stays available. The stop stays pending server-side exactly as today.
5. **Rider adds or skips a stop.** The count updates with one soft chip pulse and a light haptic. Nothing else moves.

Manual fallback: if the SDK never fires arrival (GPS miss), tapping the row opens the same slides `StopCard` already has (`Slide when you arrive` / `Slide when stop reached`), so the driver is never stuck in guidance. "Can't reach this stop" stays in the overflow menu, unchanged.

### Reaching the pickup or the drop (final destination of the guided leg)

Today `onArrival` at the final destination calls `stopGuidance()` and `onClose()`: the map vanishes and the driver finds the next step underneath with nothing to say what happened. The dock handles it too, with the ride's own actions (no new server behaviour):

- **Pickup** (ride status `accepted`): the row shows the green tick and `Reached the pickup`, with the slide `Slide: I've arrived`. The slide runs the same action as the stage sheet's arrived slide (`markArrivedAction`), which tells the rider the driver is here. Then the row says `Arrived · ask for the start code`, guidance closes after a short beat, and the start-code screen is in front.
- **Drop** (`in_progress` or `returning`, no stop pending): `Reached the drop`, with the slide `Slide when you arrive at drop`, the same action as the stage sheet (`arrivedAtDropAction`, which also releases the rider's end code). Then `Arrived · ask for the end code`, guidance closes, and the end-code screen is in front.
- The OTP keypad is deliberately not inside the dock: it is a large input and already has its own screen. The dock's job ends at the hand-off.
- If the driver ignores the dock, nothing is lost: `Close guidance` still works and the stage sheet shows the same slide.
- A repeated arrival event (GPS jitter) is ignored by the same `resolvingStop` guard.

### Map and layout

- The map shrinks by the dock's height (about 60 dp driving, about 125 dp while a slide is open). The dock slides; the native map resizes in one step behind it, not a continuous animation (resizing a native map every frame is costly). Guidance is paused while stopped, so the step is not noticeable.
- Google's own bars stay inside the map view, so they are never covered.
- The dock height is measured with `onLayout`, never hard-coded.

### Motion and feel

- Exponential ease-out (`cubic-bezier(.22, 1, .36, 1)`), no overshoot; the Reanimated spring (damping 22, stiffness 240, mass 0.9 to start) is near critically damped. Opacity and transform for content; the slide area uses a height transition.
- Wait digits do not shift each second (tabular figures).
- Haptics: one soft tap on arrival, one success tap when a stop is confirmed or the wait ends. `expo-haptics` is not installed; adding it is a new native dependency (SDK-aligned, tiny) and ships with the next build. Fallback: React Native `Vibration` with a 10 ms pulse.
- Reduce-motion: no spring, a plain fade. Screen readers announce `Reached Stop 1` and the wait state.
- Voice: the existing sound toggle is untouched; no new spoken text.

### Behaviour changes in `GoogleGuidedMap`

- One-way arrival no longer calls `onClose()`. It stamps arrival (`markStopArrived`, as today), calls `stopGuidance()` to pause, and shows state 2. `Slide to continue` calls `markStopStatus(..., 'reached')`, then `continueToNextDestination()` and `startGuidance()`; only then does the row advance.
- The idempotency guard (`resolvingStop`) stays and covers the new path, so a re-fired arrival while the slide is open does nothing.
- The ride screen's `onStopResolved` refetch still runs after each confirmed step.
- Final destination arrival no longer closes the map immediately: it shows the dock slide above, runs the ride's existing arrived action, and only then closes.

## What is left to the builder

- Exact copy, spacing and the final spring numbers (tuned on the phone, not here).
- Whether the SDK's remaining-distance listener is exposed by our `@googlemaps/react-native-navigation-sdk` version; if not, use the straight-line fallback and say so in the PR.
- File layout: a pure function for the card's state (inputs: ride type, stop status, arrival, error, pending count; output: which state and which actions) so it can be unit tested without React, plus one presentational component.

## Testing

- Unit tests for the pure state function (each ride type, arrival, error and retry, a stop added mid-trip, jitter re-fire).
- The existing `GoogleGuidedMap` arrival tests updated for the new one-way path (guidance paused, not closed; continue resumes).
- Device check before merge, on a real ride with two stops, one-way and round trip: arrival feedback appears, wait runs, slide continues, map resumes, a forced save failure shows Retry. Not verifiable from a desk; the owner or I run it on the phone.

## Calls I made (for the owner to check)

- A layout dock below the map, not an overlay. History: the first draft floated a card over the map (rejected by the owner for overlapping the screen), a second put it above the control strip and still covered Google's trip bar and report button.
- Add `expo-haptics` (new native dependency), with `Vibration` as the fallback.
