# Native driver location ownership (live position, ride trail, service): design

Status: draft for owner review, 2 December 2026. Nothing in this note is built. It is the "later" phase that
`2026-11-30-native-driver-tracking-design.md` deferred ("dedicated foreground service, native ride trail with a durable queue"), and it keeps that
design's error contract, cohort rollout and server rollback lever.

## 1. Why

The owner's direction: put all driver location work in native code, so it does not depend on the JavaScript runtime, and make the apps lighter.
What the code and the logs show today (read on 2 Dec; each point says where):

- **Two location consumers run in one process.** expo-location's foreground service delivers every fix to a JavaScript task
  (`backgroundTask.ts`); the native pinger (`Pinger.kt`) runs its own second `FusedLocationProviderClient` request (30 s idle) beside it.
- **JavaScript is the system of record during a ride.** It sends the live position, saves the trail to AsyncStorage (every 10 s) and uploads
  it to `POST /rides/:id/track` (every 30 s, batches of 300). A one-way fare is billed from that trail (`recordTrailBatch`, comment in
  `rides.service.ts`). On `main` the native pinger sends heartbeats only during a ride (`PingPolicy.onFix`); an unpushed branch changes that.
- **The pinger is a side-car.** JavaScript starts it only after expo's start succeeds, and it stops itself if expo's service dies (`FGS_DEAD`).
- **JavaScript stalls while the phone is alive.** 14 ride-track gaps of 2.5 minutes or more in two days (4 drivers); in 5 of them native pings
  were still arriving. Small sample, approximate.
- **In a ride a fix costs a JavaScript wake-up every 3 s** (`ACTIVE_RIDE_INTERVAL_MS`). Battery cost is not measured yet (see 7).

What the logs say about kills (50 kills of online drivers with a foreground service running, 25 Nov to 2 Dec, 17 drivers): all vivo kills are
reported as low memory and all OPPO-family kills as other, on phones with 3.6 to 7.6 GB. This points to phone-maker cleaners. **Native ownership
does not fix those**, and this note does not claim it does. Its case is stalls, trail safety and efficiency.

## 2. Goals and non-goals

Goals
- G1. A ride's live position and trail keep flowing while the JavaScript runtime is stalled, frozen or not running.
- G2. The trail is durable on the phone and uploaded without JavaScript, with the semantics the fare relies on (section 5).
- G3. One location source per ride. Never two (section 5, hazard).
- G4. No JavaScript wake-up per fix for server sync; JavaScript receives positions only for the UI.
- G5. Reversible by server setting, without a new binary, as the pinger is.

Non-goals: iOS (the Kotlin module is Android only; evidence in section 8), sensor events, rider app tracking, changing fare formulas.

## 3. Target architecture

Native owns: the location request and its two profiles (idle 30 s balanced; ride 3 s high accuracy, `trackingProfileForRideState`), the 80 m
accuracy rule and the idle rough-fix fallback (`Acceptance`, shared fixture), the durable queue, the uploads (live, heartbeat, trail), backoff
and the token. JavaScript keeps: the UI, go online/offline, the ride state it already has, and the permission and guidance screens.

Bridge (additions to `OcarTrackingModule`): `setRide(rideId | null)`; `flushTrail(rideId): Promise<{pending:number}>` (awaited by the existing
completion step, which today waits up to 4 s for `trail.flush()`); event `onPosition` (throttled) and `getLastFix()` for the map marker, speed
alert, floating icon and tracking-health checks that use `driverPositionStore` today.

Service: stage 4 replaces expo-location's service with an own `foregroundServiceType="location"` service. Until then native rides on expo's.

## 4. Server changes (small, behind the existing flag)

- `POST /rides/sessions/ping/trail` `{rideId, fixes[]}`, authorised like `/sessions/ping` (ping token), then the unchanged `recordTrailBatch`
  (it already checks the ride is the driver's, started, and each fix is within the ride window; `skipExisting` dedupes).
  Reason: `/rides/:id/track` needs a driver access token; native must not hold one.
- Token: the ping token lives 24 h and is renewed by JavaScript (a re-read of `/sessions/current` and a 6 h timer). For independence the ping
  response should return a fresh token when under 6 h remain, so native renews itself.
- The ping response returns the driver's active ride id, so native follows the ride without waiting for JavaScript.
- Already built on branches: `liveOnly` position updates (`feat/ping-live-position-during-ride`).
- Rollback: `native_pinger_percent` 0 gives 410 `NATIVE_DISABLED`; native stops and the JavaScript path resumes (existing contract). The new
  ownership mode needs its own cohort setting, so trail ownership can be turned off without turning the pinger off.

## 5. The fare trail: what must be preserved, and the one hazard

Semantics today (`trailBuffer.ts`, `recordTrailBatch`): fixes only while a ride is under way; bound to a ride id; persisted every 10 s, so a kill
loses at most 10 s unuploaded; cap 4,000 fixes; batches of 300; uploaded every 30 s and on demand before completion; permanent refusals
(400, 403, 404, 422) drop the batch, anything else retries; the server keeps only fixes between `started_at - 60 s` and now `+ 60 s`.

**Hazard: two independent GPS clients on one ride.** Native and expo-location each request fixes with their own timestamps and positions.
Stored together, the points interleave and the path zig-zags, which inflates billed distance. So a ride has exactly one trail source. A
dual-write "shadow" of the trail into the real table is therefore not allowed. Shadow mode reports aggregates only (fix count, longest gap,
distance) as a health event, compared offline with the JavaScript trail of the same ride.

Enforcement (open decision, section 8): the server records which source owns a ride's trail and ignores `/track` batches from the other.

What a trail gap costs today (read from `measureTrailKm` and the one-way settlement in `rides.service.ts`, `constants/limits.ts`): only one-way
rides bill on the trail. A gap is 120 s or more of silence with 300 m or more moved (`GPS_GAP_SECONDS`, `GPS_GAP_MIN_METRES`). Each gap is filled
with a route between the fixes either side (the 5 biggest, `GPS_MAX_ROUTED_GAPS`; others use straight line times `ROAD_FACTOR`). If the
silent-while-moving time is over 20% of the ride (`GPS_MAX_SILENT_SHARE`), or the total is over 2.5 times the booked km, the trail is untrusted:
the fare stays at the estimate and the ride is flagged for review. With fewer than 2 fixes the estimate also stands (not flagged). Any
trail-based fare is held within a band around the estimate. So a gap is bounded and visible, not silent. A trail built from a faked source can
also earn an airport toll, which is flagged for review.

## 6. Stages (each shippable and reversible)

0. On branches now, not pushed: start guard, start-error text, `liveOnly` server path, native live position in rides, vivo Autostart step.
1. **Kotlin tests in CI.** Today no workflow runs Gradle (`grep gradle .github/workflows` finds none), so `LogicTest.kt` is not a gate. First.
2. **Shadow:** native computes ride aggregates; compare with the JavaScript trail for the same rides. Gate: native coverage at least as good
   as JavaScript's on real rides, by brand.
3. **Switch** the ride trail and live sync to native for a cohort; JavaScript task only feeds the UI. Compare pause and gap rates by brand.
4. **Own foreground service** (optional): only if stage 3 data shows foreground-service losses are large.

## 7. Risks and unknowns

- Not fixed by native: Android 14+ refuses to create a location service from the background (the start guard addresses our own timing);
  phone-maker force-stops and cleaners; revoked permission; the driver swiping the app away.
- Checked on 2 Dec, answer: the fare treats a trail gap as bounded (section 5).
- Checked, not answered: whether Android restarts a killed native service for us. The Android docs say a service killed under memory pressure is
  restarted later (Service, "Process Lifecycle") and that `START_STICKY` leaves it in the started state, but the pages read do not say whether
  such a system restart is exempt from the background-start rule, and a location service created in the background can throw
  `SecurityException` even with an exemption (troubleshooting page). Needs a device test on Android 15 and 16 before stage 4.
- Unknown: the battery saving from removing the 3 s JavaScript wake-ups (measure with Android vitals or `batterystats`).
- Release cost: each native change is a Play release; 1.5.1 reached about a quarter of active drivers after a day.
- Native code is harder to test and observe: stage 1 and a `driver health event` for every native stop reason are conditions, not extras.

## 8. Open decisions for the owner

1. Trail upload under the ping token (section 4) versus giving native a scoped driver credential.
2. How single-source ownership is enforced (server records the owner of each ride's trail, or the client decides once at ride start).
3. iOS. Checked on 2 Dec: `apps/driver-mobile/app.json` carries an iOS block (bundle id, entitlements, background modes) and `package.json` has an
   `expo run:ios` script, but `eas.json` has no iOS build profile, CI and the runbook never mention iOS, and Play `.aab` files are built locally
   (no EAS). So iOS looks like unused scaffolding. I cannot rule out a hand-made App Store build; the owner should confirm. If iOS drivers exist
   they stay on JavaScript and this ships Android only.
4. The stage 2 pass mark.
