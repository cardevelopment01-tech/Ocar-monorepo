# RCA: driver and rider app issues, 25 Nov to 2 Dec 2026

One entry per issue: what people saw, why it happened, how we know, what fixed it, where it stands, and how to check it again.
Written 2026-12-02 from what was verified on that date. Dates are IST unless marked UTC. "Not verified" says what has not been seen on a real phone or in production.
Operational steps are in `docs/OPS_RUNBOOK.md` (sections named at the end of each entry).

| # | Issue | Fixed in | Live in production |
|---|---|---|---|
| 1 | Ride request sound plays non-stop with no request on screen | driver 1.5.1 (8) and API deploy `d50c87e2` | API: yes. App: when 1.5.1 reaches drivers |
| 2 | Rider is not asked for notification permission at the start | rider 1.4.2 (8) | When 1.4.2 reaches riders |
| 3 | Update prompt never shows; its Play link was wrong | API deploy `d50c87e2` (link); admin settings (prompt) | Link: yes. Prompt: off until the settings are set |
| 4 | A new vehicle category blocked driver onboarding, and was missing for riders | API deploy of 2 Dec | Yes |
| 5 | Drivers paused for "Waiting for GPS" and going offline between rides | Native pinger (driver 1.5.1) plus server, and a longer idle-pause setting | Server: deployed. Pinger switched on 2 Dec for phones on 1.5.1; first pings confirmed |

---

## 1. Ride request sound plays non-stop with no request on screen

**What drivers saw.** The ride request ring keeps playing, sometimes continuously, when no request is on screen.

**Root cause.** The in-app ring is a looping sound. expo-audio (the audio library) pauses a playing sound by itself when the app goes to the background or loses audio focus for a moment (for example a phone call), and plays it again when the app comes back. Our own stop (`player.pause()`) goes straight to the native player and does **not** cancel that automatic resume (`AudioModule.kt`: the `isPaused` flag is cleared only by coming to the foreground or regaining focus). So: a request rings, the driver switches to another app or the screen locks, the request ends while they are away (for example the rider cancels), and when they return the ring starts again, looping, with nothing on screen to dismiss.

**How we know.** Reproduced on an Android emulator, reading the audio state from `dumpsys audio`: ring playing, press Home (paused by the library), rider cancels, reopen the app. Before the fix the player was `started` on return and still `started` 25 seconds later. After the fix it stayed `paused`. Production logs for 25 Nov to 2 Dec (read from `app_logs`) show the overlap on the push side too: of 35 loud background pushes, 1 arrived after the app had already acknowledged the request, 6 were followed within 22 seconds by the driver opening the request in the app, and 1 by a decline within 22 seconds.

**Second, smaller cause.** The silent "ride request ended" push that stops a ringing notification was sent only for accepted, cancelled and assigned rides, never when the driver declined. A driver who declined could still be rung for the full 22 seconds by the loud push.

**Fix.**
- App (#436): each ring gets its own player, released with `remove()` when the request ends, so the library has nothing left to resume (`apps/driver-mobile/src/features/ride-requests/ring.ts`).
- API (#436): `declineRide` marks the request gone for that driver, which silences a ringing push and stops a not-yet-sent one, and clears their ack key so the 4-second re-send stops. Live check: a decline leaves `ride:gone:<ride>:<driver>` in Redis.

**Not changed.** A request that times out sends no silent push: the 22 s ring outlasts the 20 s window by about 2 s.

**Not verified.** On a real phone or from a release build (only the emulator, debug build); the audio-focus case (a phone call) was not reproduced, only the background case. A driver on an older app version still has the bug until they update.

**How to check again.** Emulator or phone: get a request ringing, press Home, cancel the ride from the rider side, reopen the driver app. The ring must stay silent. Audio state: `adb shell dumpsys audio`, look for the app's player in `state:started`.

**Prevention.** `ring.test.ts` pins that ending a ring releases the player.

## 2. Rider is not asked for notification permission at the start

**What riders saw.** A new rider signs in and is never asked whether to allow notifications.

**Root cause.** After a successful sign-in the app called `setupPushNotifications()` with no prompt (a silent registration) and went to Home or onboarding. The only place that asks, the permissions screen, is reached through the launch routing in `index.tsx`, which runs on the **next cold start** of an already-signed-in app. A fresh sign-in never goes through it.

**Fix (#439).** Sign-in now calls `setupPushNotifications({ prompt: true })`, which shows Android's own dialog. Same approach the driver app took in #417. The rider is version 1.4.2 (8).

**How we know.** Emulator, Android 15, fresh app data and the permission revoked: after signing in, "Allow Ocar to send you notifications?" appeared over the Home screen.

**Not verified.** On a real phone or from the release bundle; behaviour on Android 12 and older (no dialog exists there: notifications are on or off in Settings). A rider who taps "Don't allow" is not asked again by this call; the permissions screen and Home banner remain for that.

**How to check again.** Install fresh, sign in: the dialog appears right after the code is accepted.

## 3. Update prompt never shows; its Play link was wrong

**What people saw.** No "update available" prompt ever appeared. Where the app opens the store page, the link led nowhere.

**Root causes.**
1. The prompt is driven by two settings per app, `app_update_<app>_android_recommended` (soft sheet) and `_min` (hard block). Both default to `0.0.0`, and on 2 Dec production answered `0.0.0` for both, so the server returned `action: none` for every version.
2. The server's store links used `com.ocar.driver` and `com.ocar.rider`, the ids from before the apps were renamed. The real ids are `com.ocarindia.driver` and `com.ocarindia.rider`. Play's in-app update does not use this link, so Play installs were unaffected; the link is the fallback for an app without that module or when Play's update is unavailable.

**Fix.** The links are corrected (#438, live since deploy `d50c87e2`; confirmed against `https://api.ocarindia.com/api/v1/app/version-policy`). The prompt itself is a setting, see the runbook section "Update prompt".

**Who can get it.** The update gate shipped in the code on 3 Nov, so builds from the 6 Nov uploads onward have it (driver 1.2.0, rider 1.1.0 and later). Older installs cannot be prompted.

**Not verified.** The prompt screen itself on a device in this review.

## 4. A new vehicle category blocked driver onboarding, and was missing for riders

**What was seen.** An admin created a "Luxury Van" category. A driver onboarding with a 16-seat Urbania got an error on the vehicle details step.

**Root causes.**
1. The vehicle details validator capped seats and bags at 10.
2. Admin could create the category but the pricing screen could not price a brand-new category or change its slug, and the slug used a hyphen.
3. (Found while testing) A category appears in the rider's "Choose a ride" list only if the fare estimate succeeds for the trip type. A category with no City Ride rate card is hidden from city rides, with no error shown.

**Fixes.** Seat and bag limits are 60 and 50 with a clear error (#431). Admin can price a new category and rename its slug; slugs use underscores; built-in slugs are protected (#433). Both live in the 2 Dec API deploy.

**How to check.** A new category needs a rate card for every ride type it should be sold for, including **City Ride**. Check: `POST /api/v1/pricing/estimate` for the category with `trip_mode: city` returns a price, not `CITY_RIDE_UNAVAILABLE`.

**Not verified.** In production for the real Luxury Van category: the City Ride rate card must be added there by an admin.

## 5. Drivers paused for "Waiting for GPS" while the app was asleep

**What drivers saw.** Drivers were paused by the server for silence (shown as "Waiting for GPS") and stopped receiving rides, including between rides.

**Cause (summary).** When location pings stop reaching the server, the server pauses the driver after the idle-pause window (90 seconds by default). The pings stop when the phone puts the app's work to sleep. The design and the reasoning are in `docs/superpowers/specs/2026-11-30-native-driver-tracking-design.md`.

**Response.** A native (Kotlin) keep-alive inside the app's location service sends a ping about every 30 seconds, plus a setting for how long a silent driver can still be matched. Designed to be rolled out by cohort and switched off instantly.

**Status.** Server side deployed on 2 Dec (migration 167 applied). Driver 1.5.1 contains the pinger. It was switched on in the admin panel on 2 Dec; the owner reported setting `native_pinger_enabled` on, `native_pinger_percent` 100, `native_pinger_min_version` 1.5.1, `native_pinger_brands_off` `xiaomi,vivo` and `driver_idle_pause_seconds` 300 (not independently read back). Only phones on 1.5.1 can use it: 2 of 142 active drivers on 1 and 2 Dec.

**First production evidence** (`app_logs`, from 06:30 UTC on 2 Dec): 10 ping tokens issued to 2 drivers, 15 pings accepted with `writer: native`, every ping request answered 200, no failures. A phone gets its token when it goes online or re-syncs its session, so drivers who were already online when the settings changed start later.

**Not verified.** Other phone brands, a 30-minute screen-off test, and the case where the app is swiped from recents. The longer idle-pause helps every driver whatever app version they run; its effect on ride accept times has not been measured.

**Next.** Check the failure rate and the number of drivers on the pinger each day (runbook: "Unhealthy pinger loop"). Stop by switching `native_pinger_enabled` off if more than 5% of pings fail once many drivers are on it. See the runbook section "Native pinger (driver app keep-alive)".

---

## Release and process notes from the same period
- `main` CI went red on 1 Dec UTC because a fleet-report test used a fixed date equal to that day. Fixed with relative dates (#437).
- A production deploy started while CI on `main` was still running fails at "Detect relevant changes" with "CI has not passed on <sha>". Nothing is deployed. Wait for CI to finish, then run it again.
- A first "fixed" emulator test ran stale code because Metro did not see a new file. Restart Metro with `--clear` after adding a file and check the served bundle.
