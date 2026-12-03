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
- Not a new map, not custom turn-by-turn. A design that makes the driver look at the phone longer is a failure even if it looks good.
- Never let a stray touch start or end the metered wait (the existing `SlideToConfirm` rule stays).

## Constraints

- Google's navigation view cannot host our views except one portrait-only secondary-header slot; layout control beyond that means taking over the whole screen. So the stop UI is a **React Native overlay above the map**, like the existing control strip and SOS button.
- The overlay must not collide with Google's own UI: the turn banner on top (it is a black block only while there is no maneuver to show), and at the bottom Google's trip-progress bar (about 72 dp, e.g. "2 hr 28 min · 109 km") sitting directly above our control strip (`GUIDED_CONTROLS_HEIGHT`: Close guidance, sound, SOS). Google also draws a report-incident button and a compass at the right edge above that bar. Seen on the real screen (realme RMX3381, 2026-12-03 23:28).
- `exactOptionalPropertyTypes` and the repo's lint rules apply. Animation uses `react-native-reanimated` (already used by `TransientToast`).

## Approaches considered

- **A. Keep the map open through the stop (chosen).** A bottom card above the control strip carries the stop state, the wait timer and the slide to continue. Continuous, nothing to re-find. Cost: the arrival handler no longer closes the map on a one-way stop, so it must pause and resume guidance itself.
- **B. Keep today's close-and-hand-off.** Polish the transition only. Safer, but the map and the wait timer stay two separate screens and the driver re-opens guidance each stop. Rejected on the owner's choice (2026-12-03).

## Design

### The stop card (bottom, above Google's trip-progress bar)

One component, three visual states, one container that morphs between them.

1. **Collapsed (default while driving to a stop).** Placed above Google's trip-progress bar (control strip height plus about 72 dp plus a small gap, measured at runtime, not hard-coded) and kept narrow, leaving about 72 dp free at the right so Google's report button is never covered. A slim pill: `Stop 1 of 2 · <short address> · 3.2 km`. Distance comes from the navigation SDK's remaining-distance listener; if it is not available, fall back to straight-line distance from the driver's position. Hidden when no stop is pending (the final leg shows nothing extra).
2. **Arrived, one-way (wait is billed).** On the SDK's arrival event the pill widens to full width and springs open into a card (covering the report button for the length of the stop is acceptable): headline `Reached Stop 1`, the wait pill `Waiting 0:42` (same warning tone and style as `StopCard`'s wait pill), and `SlideToConfirm` labelled `Slide to continue trip`. Guidance is paused (not closed) while it is open.
3. **Reached, other ride types (no wait).** The pill briefly expands to `Reached Stop 1 · continuing to Stop 2`, holds about 2.5 s, then folds back to collapsed as guidance moves on by itself (today's behaviour, now with feedback).
4. **Error.** Amber state: `Couldn't save this stop`, a single `Retry` button. The stop stays pending server-side exactly as today; Retry repeats the same call.

Manual fallback: if the SDK never fires arrival (GPS miss), the collapsed pill's chevron expands the card to `Slide when you arrive` (one-way) or `Slide when stop reached`, the same slides `StopCard` already uses. This is the in-map copy of the existing escape hatch, so the driver is never stuck in guidance. "Can't reach this stop" stays in the overflow menu, unchanged.

Rider adds or skips a stop mid-trip: the count in the pill updates and the pill gives one soft scale pulse (the same moment `StopAddedBanner` covers outside guidance).

### Motion and feel

- One spring for expand and collapse (starting values: damping 22, stiffness 240, mass 0.9; tune on the phone). Collapse after the hold uses a short ease-out (220 ms, the `TransientToast` curve).
- Opacity and transform only (no layout animation), so nothing jitters on a mid-range phone.
- Wait digits do not shift each second (tabular figures or a fixed-width timer box).
- Surface: the existing card surface with a light blur behind it (`expo-blur`, already a dependency) so the map reads through; shadow from `shadows` tokens; radius from `radii`.
- Haptics: one soft tap when the card opens on arrival, one success tap when a stop is confirmed or the wait ends. `expo-haptics` is not installed; adding it is a new native dependency (SDK-aligned, tiny) and needs a native build, so it ships with the next build. If that is unwelcome, the fallback is React Native's `Vibration` with a 10 ms pulse.
- Reduce-motion: no spring, a plain 120 ms fade. Screen readers announce `Reached Stop 1` and the wait state.
- Voice: the existing sound toggle is untouched. No new spoken text in this change.

### Behaviour changes in `GoogleGuidedMap`

- One-way arrival no longer calls `onClose()`. It stamps arrival (`markStopArrived`, as today), calls `stopGuidance()` to pause, and shows state 2. `Slide to continue` calls `markStopStatus(..., 'reached')`, then `continueToNextDestination()` and `startGuidance()`; only then does the card fold.
- The idempotency guard (`resolvingStop`) stays and covers the new path, so a re-fired arrival while the card is open does nothing.
- The ride screen's `onStopResolved` refetch still runs after each confirmed step so the stage header and sheet are correct when the driver closes guidance.
- Final destination arrival is unchanged.

## What is left to the builder

- Exact copy, spacing and the final spring numbers (tuned on the phone, not here).
- Whether the SDK's remaining-distance listener is exposed by our `@googlemaps/react-native-navigation-sdk` version; if not, use the straight-line fallback and say so in the PR.
- File layout: a pure function for the card's state (inputs: ride type, stop status, arrival, error, pending count; output: which state and which actions) so it can be unit tested without React, plus one presentational component.

## Testing

- Unit tests for the pure state function (each ride type, arrival, error and retry, a stop added mid-trip, jitter re-fire).
- The existing `GoogleGuidedMap` arrival tests updated for the new one-way path (guidance paused, not closed; continue resumes).
- Device check before merge, on a real ride with two stops, one-way and round trip: arrival feedback appears, wait runs, slide continues, map resumes, a forced save failure shows Retry. Not verifiable from a desk; the owner or I run it on the phone.

## Calls I made (for the owner to check)

- Bottom placement (above Google's trip-progress bar and our control strip) rather than top, to stay clear of Google's header and to keep it in thumb reach. Corrected 2026-12-03 after seeing the real screen: the first draft put the card directly above the control strip and would have overlapped Google's trip-progress bar and report button.
- Collapsed-by-default so the map stays the hero.
- Add `expo-haptics` (new native dependency), with `Vibration` as the fallback.
