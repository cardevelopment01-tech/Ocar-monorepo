# Native location: baseline measurement plan

Date: 2 December 2026. Companion to `docs/superpowers/specs/2026-12-02-native-location-ownership-design.md`. Nothing here has been run.

## Why measure

The design claims three benefits from moving location work into native code: fewer JavaScript wake-ups (efficiency), fewer stalls (reliability) and a
safer fare trail. Only the second has any numbers (14 ride-track gaps in two days, 5 with native pings still arriving). The first has none: we do
not know what the JavaScript path costs in battery or CPU. This plan produces that number before stage 3 is built, and the same plan is re-run
after, so the claim is checked rather than assumed.

## What counts as a "JavaScript wake-up"

Each fix reaches the JavaScript task (`backgroundTask.ts`), which checks accuracy, saves to the trail on disk, sends the live position and
updates the position store. Ride profile: a fix up to every 3 s and 5 m (`ACTIVE_RIDE_INTERVAL_MS`, `distanceMeters: 5`), high accuracy. Idle
profile: every 30 s, no distance filter. A phone that is standing still gets far fewer ride fixes than the 3 s ceiling suggests, so a desk test
undercounts; the ride scenarios below must move.

## Metrics

| # | Metric | Source | Why |
|---|---|---|---|
| M1 | JavaScript location task calls per hour | counter in the measurement build (below) | the wake-ups themselves |
| M2 | App CPU time (user + system) per hour | `dumpsys batterystats` for the app UID | what the wake-ups cost |
| M3 | App estimated power (mAh) and phone battery % per hour | `dumpsys batterystats`, battery level | the cost the driver feels |
| M4 | Wake locks, alarms, jobs for the app UID | `dumpsys batterystats` | other wake sources |
| M5 | Requests and bytes per ride-hour | server logs (`/sessions/location`, `/rides/:id/track`, pings) and phone data usage | network and radio cost |
| M6 | Trail coverage per ride: points kept, longest gap, share of ride minutes without a fix | `gps_tracks` for the ride | whether less work lost anything |
| M7 | Live-position age at the server during the ride (p95) | `driver_location_snapshots.recorded_at` sampled each 10 s | rider and admin view |
| M8 | Stalls: ride-track gaps of 150 s or more per ride-hour | production logs (query exists in this session's scratchpad) | field reliability |

M1 to M4 come from a test phone. M5 to M7 come from the server for the test rides. M8 is a field number and needs no test phone.

## Test setup

- **Phone:** a real one, not an emulator (an emulator reports no meaningful power). At least two: one from a cleaner-heavy brand we have seen
  killed (vivo, OPPO family or Xiaomi) and one plain Android (Pixel or Samsung). Same Android version across runs of one phone. The owner
  supplies the phones; I have none.
- **Build:** a release build made with the local recipe, not a Metro development build, because development mode inflates JavaScript cost. The
  measurement build adds only the M1 counter (a number kept in memory and written to the log and a health event once a minute), so the same
  build is used for baseline and for the variant under test by switching the server cohort (`native_pinger_percent`, force list).
- **Power:** unplugged for the whole run. Use wireless debugging (`adb pair`, `adb connect`) so a USB cable does not charge the phone. Screen off
  unless the scenario says otherwise, fixed brightness, same network (mobile data, same SIM), Wi-Fi off, no other apps open.
- **Repeats:** three runs per scenario and variant; report the median and the spread. One run proves nothing about battery.
- **Counters:** `adb shell dumpsys batterystats --reset` before each run; after it `adb shell dumpsys batterystats --charged <package>` and
  keep the output with the run. Optional: `adb bugreport` for Battery Historian if a result looks odd.
- **Moving rides:** replay a recorded route with a mock location provider on the phone, or drive a real hour. Replay keeps runs comparable;
  one real drive per variant checks that replay did not hide a stall.

## Scenarios

| ID | What | Length | Measures |
|---|---|---|---|
| S1 | Online, no ride, screen off, stationary | 60 min | M1 to M4 for the idle profile |
| S2 | In a one-way ride, screen off, route replay | 60 min | M1 to M7: the main one |
| S3 | In a ride, screen on, navigation in the foreground | 30 min | shows that native ownership changes little when the screen is on |
| S4 | In a ride, mobile data off for 3 min, then on | 20 min | M6 catch-up of the trail after loss of network |
| S5 | In a ride, `adb shell am kill com.ocarindia.driver` at minute 10 | 20 min | M6 durability after a kill (what is lost, what is resent) |

## Variants

- **A:** current main behaviour (heartbeats only during a ride).
- **B:** the unpushed branch (native live position during a ride). Expect no CPU change, since JavaScript still runs; it tests the live-position fix.
- **C:** stage 3 (native owns the trail and live sync), when it exists. Never run with the JavaScript trail also enabled for the same ride
  (see the design note, section 5).

Phase 1 (now): A on every scenario. Phase 2: B on S2 and S4. Phase 3: C on every scenario, compared with A.

## How the result is used

- The efficiency case for stage 3 stands only if the JavaScript path is a meaningful share of the app's CPU and power in S2. If M2 and M3 differ
  by very little between "task calls counted" and idle, battery is not a reason and the case rests on reliability and the trail. The cut-off is
  the owner's decision; I suggest deciding it before the baseline is read, so it is not chosen to fit the answer.
- Stage 3 passes only if M6 (coverage, longest gap) and M7 (live-position age) are at least as good as A, in S2, S4 and S5, on both phones.
- A regression in any of M6, M7 or M8 outweighs a saving in M2 and M3.

## Not covered

- Real-world driver battery over a shift (screen on, navigation app, charging in the car): this plan compares variants, it does not predict a
  driver's day.
- Phone-maker kills: they are not reproducible on demand, so M8 from production is the measure.
- iOS.

## Deliverables

A results table per phone and scenario (median and spread of M1 to M7), the raw `batterystats` files, and one page of conclusions. Estimated
effort for phase 1: a measurement build (small), then about one working day with two phones.
