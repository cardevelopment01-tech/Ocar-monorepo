<!-- /autoplan restore point: "C:\\ocar-adv\\.gstack\\tmp\\autoplan\\feat-driver-exit-telemetry-autoplan-restore-20261130-131138.md" -->
## Implementation plan
# Native driver tracking (pinger): design

Status: reviewed and approved through /autoplan (CEO, DX, Eng), 2026-11-30; nothing built yet. Where the "Accepted Eng/DX items" at the end of section 8 differ from earlier text, they win; this text has been reconciled to them. Owner decision already taken: Ocar builds its own native tracking (no commercial library). Research and sources: `C:\ocar-releases\driver-tracking-research-2026-11-30.md` (copy into `docs/superpowers/research/` when approved).

## 1. Problem
Drivers are paused by the server because their phone goes quiet. Production logs (27-29 Nov): 627 / 470 / 300 pauses a day across 114 / 107 / 71 drivers; ~99% "silent" (no location, heartbeat or socket for `driver_idle_pause_seconds`, default 90 s). 29 Nov: of 297 silent pauses 29% were back within 2 min, 24% within 2-15 min, 47% after more than 15 min or never. Paused drivers get no ride offers. Demand is low today (3-28 bookings/day, 3 rides in three days found no driver), so the loss in rides is small, but drivers are blaming the app and the pause rate will matter as volume grows.

Root-cause candidates, not yet separated: (a) delivery fragility: every idle fix goes FusedLocation -> PendingIntent -> JobScheduler (expedited job on Android 12+) -> JavaScript -> JS network call, and the heartbeat is sent only from that task (Android 16 applies job runtime quota to jobs running next to a foreground service); (b) process death by phone-maker battery managers; (c) real network loss. A 20-minute test on a Realme (Android 13) with screen off, forced Doze and swipe-away did not reproduce it.

### 1a. Alternatives considered
| Option | Cost | Expected effect | Verdict |
|---|---|---|---|
| Server tolerance only (pause 300 s, grace 300 s) | S, no app release | removes the pauses where the phone is back within about 5 minutes (29% back within 2 min) | do first (0a) |
| FCM high-priority data wake plus a short background report | M: new background handler, server push, Android caps on high-priority messages | can wake a dozing live process; cannot start a location service on Android 14+; does nothing for a killed process | not now; revisit with the telemetry data |
| WorkManager periodic heartbeat | S | Android's 15-minute minimum period and Doze deferral make it too coarse for a 5-minute tolerance | rejected |
| Guided phone settings (existing Keep Ocar running guide) | S | the only lever against phone-maker kills; cannot be verified from the app | do (0b) |
| In-process native pinger | M | removes the job-scheduler and JavaScript hops for process-alive drivers | build now, switched off until the go/no-go (owner D1) |
| Dedicated foreground service / commercial SDK | L | survives UI crashes; same phone-maker limits | later / rejected |

## 2. Goals and non-goals
Goals
- G1. Process-alive pauses (cause unknown: our delivery path, Doze and network cannot be told apart per pause) fall measurably in the native cohort compared with the control, as in section 6. Doze can still defer a timer, so this is a measured target, not a guarantee.
- G2. One owner of "stay alive" for the idle signal; tracking is not re-registered on every return to the app.
- G3. Lightweight: no long-held wake lock, no polling loops, no raw sensor streams; battery drain and app memory no higher than today.
- G4. Measurable: telemetry (PR #424) shows pause rate per online driver-hour, cause, brand/OS.
- G5. Zero change to fare billing.

Non-goals: the ride trail/billing path, sensors, rider background tracking (never), iOS, an admin health panel (Athena queries only for now).

## 3. Phases
| Phase | Scope | Release | Gate |
|---|---|---|---|
| 0a | Server levers: pause 300 s; matching grace 60 s -> 300 s with live drivers first (section 5). Ships first; its effect is measured for a few days and sets the baseline for the go/no-go | server deploy only | guard rule in section 6 |
| 0b | App copy and guidance: honest pause reason, battery/autostart guide, settings re-prompt (section 4a) | in the driver binary of phase 1; the `idle_paused` push copy deploys on the server after that binary is published | copy and trigger tests |
| 1 | One driver binary with everything (owner decision D1: build together): PR #424 telemetry (exit reasons, health snapshot, resume gap, GPS probe), 0b, and the native pinger (Kotlin owns the idle "I'm alive" signal, in-process under the foreground service expo-location already runs; no second service or notification), shipped with the pinger switched off (`native_pinger_percent` 0) | driver binary | the pinger is switched on (10% step) only after the go/no-go rule below |
| later | Dedicated foreground service, native ride trail with a durable queue, sensor events (owner's first report: fake-GPS check; consent and privacy review precede any sensors): future, not approved, no design here | - | - |

Go/no-go rule (to switch the pinger on): the 47% of pauses where the phone is gone for more than 15 minutes cannot be fixed by any in-process pinger, so it is switched on only if data shows enough process-alive pauses. A classified event is one pause classified from exit data or from the proxy (section 6). Before the week starts, check that at least 40% of daily online drivers run the new binary [estimated]; otherwise wait. The week of data is taken after 0a has been live for at least 3 days, so the 30% is measured on the residual pauses, not the original ones. GO when, over about one week, at least 100 events were classified, only events classified from exit data (Android 11+) count toward the gate, proxy-classified events are reported separately, and at least 30% of them were process-alive. If fewer than 100 events arrive, extend once by a week, then decide on what exists: still fewer than 100 is "NO-GO (not enough data)", recorded as different from "NO-GO (answer is no)". NO-GO leaves the pinger off: ship server levers and guidance only and revisit with more data. Preconditions: a Xiaomi or Vivo test phone for the on-device tests (owner confirmed D2: this week); at least 15 GB free on the build drive (clean old release folders with the owner's OK, or build on another drive).

## 4. Architecture (the pinger, off by default)
One native module (`OcarTracking`) in the existing module package.
- No new service: the pinger runs inside the process that expo-location's foreground service keeps alive; expo-location's task keeps feeding the JS position store (map marker, speed alert, tracking-health card). The pinger starts only after JS has started tracking successfully and stops when tracking stops; if JS fails to start tracking, nothing changes from today (trackingFailed card, JS path).
- `LocationSource`: FusedLocationProviderClient callback on its own `HandlerThread` (no PendingIntent, no JobScheduler). Idle: 30 s, high accuracy, same acceptance rule as `locationPolicy.ts` (accuracy <= 80 m; rough fix <= 300 m allowed after 120 s without a live send; never during a ride). Location callbacks are the primary wake source.
- `PingPolicy` (pure Kotlin, JVM unit tests): location vs heartbeat vs nothing; a 20 s timer sends a heartbeat when no fix arrived in 45 s. The timer is secondary: a Handler can be deferred in Doze, so the on-device matrix includes a long Doze run with a pass/fail rule (section 6), and the JS path plus the server watchdog remain the fallback.
- `Uploader`: `HttpURLConnection` (no new dependency), https only with the base URL taken from the app config, 8 s timeouts, backoff 3 s -> 30 s with full jitter, no queue: after an outage it sends only the latest fix plus a heartbeat (a flush would exceed the rate limit), and retries on network change and app foreground.
- Error contract (native): 200 ok; 401 with code `AUTH_TOKEN_EXPIRED`: mark unhealthy and ask JS for a new token; 401 with `AUTH_SESSION_REPLACED` or `AUTH_TOKEN_INVALID`, 403 banned, 409 `SESSION_ENDED` (the token's online session is no longer the driver's online session) and 410 `NATIVE_DISABLED` (cohort switch turned off): stop and hand back to the JS path (no token-refresh loop); 422: drop the item; 429, 5xx and network errors: backoff and retry.
- JS bridge: `start(baseUrl, pingToken)`, `updateToken(token)`, `stop()`, `setRideActive(bool)`, `status()` (last success age, last error, healthy flag) and an `onPingerStopped` event. The token lives in memory only (no secret on disk); a process restart re-fetches it from `/sessions/current` through the existing resync. Token wiped on stop, go-offline and logout. `healthy` means the last success was at most 60 s ago and the pinger is not in 401 or 429 backoff (well below the 300 s server tolerance). JS silences its own idle pings only while healthy; it polls `status()` every 15 s while the app is active and reacts at once to `onPingerStopped`, so the handoff gap while JS is alive is at most 15 s. JS refreshes the token from `/sessions/current` when the app returns to the front and every 6 h while alive; if JS is dead, the 24 h expiry ends in a 401 and the server watchdog and push nudge take over. During a ride the pinger sends heartbeats only.
- Telemetry: `ApplicationExitInfo` and the health snapshot from #424, plus pinger status in the `driver health event` stream; Crashlytics custom keys `native_pinger_cohort` and `ping_writer` so crash rates can be split by cohort. (Service callbacks such as `onTaskRemoved` only exist for a future dedicated service.)
- No wake lock. Android vitals flags more than 2 h per 24 h of non-exempt wake locks, and 2,880 pings x 2 s would be about 96 min [estimated]. Add a timed lock (<= 3 s, released in `finally`, fixed tag) only if telemetry shows uploads cut short.

### 4a. App copy and guidance (0b)
- Pause reason: the app already knows the cause (`assessTracking`) and its other causes (permission, background permission, location services off, not running) already carry cause-specific copy in `ISSUE_COPY`; only `no_signal` changes, from "Move to open sky" to a neutral line that points to the Keep Ocar running guide. The `idle_paused` push is hardcoded in `api/src/modules/rides/idle-paused.ts` (not a `notification_templates` row), so the copy change is a code change, English like its neighbours, and becomes: "We have not heard from your phone for a few minutes. Open Ocar to get back online. If this keeps happening, set Ocar's battery to Unrestricted (Profile > Keep Ocar running)." Test: copy follows the cause.
- The guide already exists: `apps/driver-mobile/src/app/keep-running.tsx` with per-brand steps in `features/keep-running/steps.ts` (Xiaomi, Oppo/Realme/OnePlus, Vivo, Samsung, Huawei). It is reused; 0b adds a "lock Ocar in the recent apps list" step for Xiaomi, Vivo and Oppo and the prompts below. It opens the phone's own battery settings, never the restricted exemption permission.
- Settings re-prompt: autostart and vendor battery state cannot be read through any Android API, so the guide is shown once at first go-online and again when the app version or the Android build changes, or after 30 days. Pure trigger function with a unit test.

## 5. Server changes
- Settings: the new keys (`native_pinger_enabled`, `native_pinger_min_version`, `native_pinger_percent`, `native_pinger_brands_off`, `driver_match_grace_seconds`) are registered in `api/src/lib/system-config-bounds.ts` (with bounds, e.g. percent 0-100, grace 60-900) and `apps/admin/lib/system-config-model.ts`, and edited in the admin Config > System Config page by a super admin; a save invalidates the cache at once and the cache TTL (`CONFIG_CACHE_TTL_SECONDS`, 30 s) bounds the delay otherwise.
- Ping token: JWT signed with the existing access secret, `purpose: 'ping'`, `onl` (the online session id) and `dsid` (the device session id), 24 h, shaped without `role` so it can never pass `authenticate()`. Minted in the `/sessions/online` and `/sessions/current` responses only for drivers in the cohort (the server already receives the app version in `X-App-Version` and the brand comes from the health event); a missing ping token means "stay on JS".
- `POST /api/v1/rides/sessions/ping` (new): own middleware verifies the token (bad signature: 401 `AUTH_TOKEN_INVALID`; expired: 401 `AUTH_TOKEN_EXPIRED`), rejects replaced devices (401 `AUTH_SESSION_REPLACED` via `isDriverSessionReplaced`) and banned/deleted drivers (403), checks that `onl` is still the driver's online session (else 409 `SESSION_ENDED`) and that the cohort switch is on (else 410 `NATIVE_DISABLED`), then calls `updateLocation` / `driverHeartbeat`. A location received while the driver has an active ride (the existing cached active-ride lookup `updateLocation` already uses) is treated as a heartbeat only. Rate limit: a dedicated 12 per minute per driver limiter (a 429 does not mark the pinger unhealthy; it waits `retry_after`) (the general 600 per minute per principal limiter also applies).
- Cohort: a driver is in the cohort when `native_pinger_enabled` is true, the app version is at least `native_pinger_min_version`, the driver's brand is not in `native_pinger_brands_off`, and `driverId mod 100 < native_pinger_percent` (defaults: off, 0%).
- Matching grace (0a): the number of seconds after a sweep pause during which the driver is still matchable and push-notified (constant `BACKGROUND_MATCH_GRACE_SECONDS`, 60) becomes the setting `driver_match_grace_seconds` (default 60, planned 300; raise to 600 only after 14 days at 300 without tripping the guard rule). "Live drivers first" means `ORDER BY is_available DESC, distance` in `findNearbyDrivers`.
- Observability: Athena queries over `driver process exits` and `driver health event` log lines, joined on driver id, session id and timestamp (no admin panel). Every accepted ping log line carries `writer: native|js` and the cohort flag. `ApplicationExitInfo` needs Android 11 or later; older phones are classified by the proxy only.

## 6. Acceptance and rollout
- Metrics: process-alive pauses per online driver-hour (native cohort vs control); share back within 2 min; pause by brand and Android version; app memory online in the background and battery per hour no higher than today; Play vitals wake-lock and background-ANR unchanged.
- Outcome metric (CEO review): per week, rides that ended "no drivers available" or timed out while at least one paused driver was within the search radius, plus driver complaints in the group; reported at each rollout step so the work is judged by missed matches and driver trust, not only by pause counts. Near-zero at current volume is a finding to report to the owner, not a stop rule.
- Classifier. A pause is process-death if an `ApplicationExitInfo` record with importance <= 125 has a timestamp between the driver's last accepted ping and the next time the app is opened (the pause window). Where no exit data exists: no return within 15 minutes of the pause counts as process-death or unreachable; a return within 15 minutes with no exit record counts as process-alive (cause unknown), and its error (a killed app reopened by the driver) is accepted and reported.
- Rollout ladder and promotion rule: 10% (about 10 drivers) is a safety soak of at least 2 days with absolute abort rules (any crash attributed to the pinger is investigated; abort, `native_pinger_percent` 0, if 3 or more cohort drivers show 10 consecutive failed pings). Advance to 50% when the soak ends with no abort. At 50% the percentage abort rules apply (more than 5% of cohort pings failing with 401 or 5xx on any day, or a cohort crash-rate rise above 0.5 points in Crashlytics, split by the custom keys). The comparison of total pauses per online driver-hour (primary) and process-alive pauses (diagnosis), stratified by brand, starts when each arm has at least 30 drivers (a floor, not a significance test); the 4-week clock starts when the 50% step starts. Advance to 100% only when the native arm shows at least a 30% lower pause rate than the control (the target remains halving), the 95% confidence interval of the rate ratio excludes "no effect", and no abort trigger fired. If 4 weeks pass underpowered, hold at 50% on a safety-only basis and report; never advance on an underpowered result. The control is drivers on the same app version outside the cohort. Battery is measured on test phones (`dumpsys batterystats`, 1 hour online, screen off) before any rollout; Play vitals is the late check.
- Guard rule for the grace change (0a): median time from ride request to first accept and offer-timeout rate, against a 14-day baseline, judged only on windows with at least 20 rides. Because demand is 3-28 rides a day, a window may not qualify, so there is also a driver-side proxy: the share of push offers acknowledged by silent (grace) drivers. If after 14 days at the new grace value there is no qualifying window and the proxy is below 20%, grace returns to 60 s; on a qualifying window, roll back if the median accept time worsens by more than 20% or the offer-timeout rate rises by more than 10 points.
- Rollback of the pinger: set `native_pinger_percent` to 0; the next ping from an online driver returns 410 `NATIVE_DISABLED`, native stops and the JS path takes over without a new binary.
- Tests: JVM unit tests for `PingPolicy`, plus a shared JSON fixture of accept/reject cases run by both the Kotlin tests and the `locationPolicy.ts` tests so the two copies of the acceptance rule cannot drift; server integration tests for the ping route (each status code above, token scope, ride guard, replaced device, banned driver, rate limit); unit tests for the copy-by-cause, the settings re-prompt trigger and the cohort function; on-device on one Xiaomi/Vivo and one Realme/Samsung phone: screen off 30 min, swipe from recents, airplane-mode flap, reboot, and a 30-minute forced-Doze run where the pinger must report healthy at least 90% of the time or that brand is NO-GO (added to `native_pinger_brands_off`).

## 7. Risks
- Phone-maker kills cannot be beaten by code (no vendor page confirms a notified foreground service survives; a Xiaomi swipe kill is reported). Mitigation: guided settings, server watchdog, honest copy, telemetry to quantify.
- A service cannot start itself from the background on Android 14+; recovery after a kill depends on the driver opening the app. The push nudge stays.
- Token in memory only; a leak is limited to spoofing that driver's location for that session.
- Two writers (JS and native) during rollout: the server treats both as ordinary fixes; JS is silenced only while native is healthy.
- The ping token adds a spoofing surface limited to one driver and session; when the fake-GPS check (owner D3) is designed, the token and the check are designed together.
- Build machine disk space is tight (11 GB free; the 15 GB precondition in section 3 applies).

## 8. Open decisions for the owner
1. Resolved 2026-11-30: the owner reads the daily Athena output during each rollout step.

<!-- autoplan-accepted:ceo -->
- Phase 1 is one driver binary (owner answer D1 = B): PR #424 telemetry, the 0b app copy and guidance, and the native pinger, shipped with the pinger switched off (`native_pinger_percent` 0). The pinger is switched on (10% step) only after the go/no-go rule. Verify: release checklist shows the setting at 0 and the pinger code present; the go/no-go note exists before the setting changes.
- Go/no-go rule: a classified event is a pause classified from exit data or the proxy; the week is taken after 0a has been live at least 3 days; GO when it has at least 100 classified events, counting exit-data events only, and at least 30% process-alive; check first that at least 40% of daily online drivers run the new binary [estimated]; fewer than 100 events: extend once by a week, then "NO-GO (not enough data)" is recorded separately from "NO-GO (answer is no)". Preconditions: Xiaomi/Vivo test phone (owner D2 = A, this week) and at least 15 GB free on the build drive. Verify: dated note with the counts.
- The pinger runs in-process under the foreground service expo-location already keeps; no second service or notification; expo-location's task keeps feeding the JS position store; it starts only after JS tracking started. Verify: on-device, one notification only, map marker and speed alert unchanged, nothing changes when JS tracking fails to start.
- Classifier: process-death = `ApplicationExitInfo` record with importance <= 125 between the last accepted ping and the next app open; with no exit data, no return within 15 min = process-death/unreachable, return within 15 min with no exit record = process-alive (cause unknown, error accepted and reported). G1 and the gate use "process-alive, cause unknown". Verify: classifier unit test with the four cases.
- Ping route and native contract: token claims `onl` and `dsid` signed with the existing access secret, minted only for cohort drivers; status codes 401 `AUTH_TOKEN_EXPIRED` (ask JS for a new token) versus 401 `AUTH_SESSION_REPLACED`/`AUTH_TOKEN_INVALID`, 403, 409 `SESSION_ENDED`, 410 `NATIVE_DISABLED` (all stop and hand back to JS), 422 drop, 429/5xx/network backoff; ride guard via the existing cached active-ride lookup; https only; dedicated 12/min rate limit, non-fatal 429; `healthy` = last success <= 60 s and not in 401/429 backoff; JS polls `status()` every 15 s and reacts to `onPingerStopped`; no queue, after an outage only the latest fix plus a heartbeat. Verify: an integration test per status code, a unit test for `healthy`, a handoff test.
- Token lifecycle: in memory only, `updateToken`, refreshed on foreground and every 6 h, wiped on stop/offline/logout. Verify: unit tests for refresh and wipe.
- Settings: the five new keys are registered with bounds in `system-config-bounds.ts` and the admin model, edited in Config > System Config (super admin), cache TTL 30 s with invalidation on save; cohort = enabled, min version, brand not in `native_pinger_brands_off`, `driverId mod 100 < percent`. Verify: bounds tests and a cohort unit test.
- Rollout: 10% soak of at least 2 days with absolute abort rules (investigate any pinger crash; abort if 3 or more cohort drivers show 10 consecutive failed pings), then 50% with percentage abort rules (5% failing pings, 0.5-point crash rise, split by Crashlytics custom keys `native_pinger_cohort` and `ping_writer`); the 4-week comparison clock starts at the 50% step and needs at least 30 drivers per arm; advance to 100% only with at least a 30% lower pause rate, a 95% confidence interval that excludes no effect, and no abort; underpowered after 4 weeks means hold at 50%. Verify: Athena queries for the arm split and the daily check, read by a named person (open decision 1).
- Grace (0a): `driver_match_grace_seconds` 60 -> 300 (600 only after 14 days at 300 without tripping the guard) with live drivers first; guard rule: 14-day baseline, windows of at least 20 rides, driver-side proxy below 20% after 14 days with no qualifying window returns grace to 60 s, roll back on a qualifying window if accept time worsens by more than 20% or offer timeouts rise by more than 10 points. Verify: baseline and window queries recorded with the rollout note.
- Outcome metric and alternatives: weekly missed-match count (no driver or timed out while a paused driver was in radius) plus driver complaints reported at each rollout step; section 1a compares the alternatives (server tolerance, FCM wake, WorkManager, guide, native pinger). Verify: the weekly query is saved with the rollout note; the table exists in the plan.
- 0b: honest pause reason (only `no_signal` copy changes; `idle_paused` push copy deploys on the server after the binary is published), the existing Keep Ocar running guide reused with a "lock in recents" step for Xiaomi/Vivo/Oppo, and the settings re-prompt (first go-online, app version or Android build change, 30 days). Verify: copy-by-cause and re-prompt trigger unit tests.
- Parity of the acceptance rule between Kotlin and `locationPolicy.ts` through one shared JSON fixture; long-Doze pass rule (healthy at least 90% of a 30-minute run, else that brand goes into `native_pinger_brands_off`). Verify: both suites read the fixture; on-device result recorded.
- Audit and observability: structured log lines `ping token minted` (driver id, `onl`) and `native pinger stopped` (reason); a saved Athena query pack (pauses by class and brand, native vs JS arm, ping status codes by hour, missed matches); runbook rows for an unhealthy-pinger loop (set percent 0) and a tripped grace guard (set grace 60). Verify: the log lines appear in a scratch run; the queries run read-only on prod logs.
- Not approved and not designed here: dedicated foreground service, native ride trail, sensor events (owner's first sensor report: fake-GPS check, D3). Deferred to TODOS.md: adaptive per-driver tolerance (cut as speculative), admin per-driver health panel, remote config, sensor events and their consent/legal review.
<!-- /autoplan-accepted:ceo -->

<!-- autoplan-accepted:dx -->
- Single-driver cohort override: settings `native_pinger_force_driver_ids` and `native_pinger_deny_driver_ids` (deny > force > percent/version/brand rules), registered with bounds and in the admin model. Verify: cohort unit test covers all three orders.
- Ping-route error contract: problem+json body with a stable `code`, `request_id` in body and `X-Request-Id` header, `retry_after` on 429, one runbook anchor per code; the code enum shared with the native client through a fixture; `ping token minted` and `native pinger stopped` log lines carry the request id. Verify: integration test asserts the body for 401 (three codes), 403, 409, 410, 422, 429.
- Bridge contract: `status()` returns `{healthy, lastSuccessAgeS, lastErrorCode}`; `onPingerStopped` carries a `reason` enum reused in the log line; leaving backoff after 10 minutes of continuous failure emits `onPingerStopped(BACKOFF_TIMEOUT)` and JS continues alone until the next foreground resync; one token-refresh attempt per expiry, then stop; 422 dropped items are logged with the validation reason (never coordinates or tokens) and counted. Verify: JVM and JS unit tests for each path.
- Redaction: the ping token is never written to logs, Crashlytics keys, `status()` or telemetry; only `onl` and `dsid` are logged. Verify: a test greps the captured log lines of a scratch run for the token.
- Operator documentation in `docs/OPS_RUNBOOK.md`: "enable on your own phone" (setting values, log line to grep, expected `status()`), the unhealthy-pinger loop, the tripped grace guard, error-code anchors, one worked example (ping request with 200 and 409, and the `start` -> `updateToken` -> `stop` call sequence); the Athena query pack committed as files. Verify: entries and files exist; queries run read-only on prod logs.
- Admin settings: a rejected save shows the field, the allowed range and the current value. Verify: admin component test.
- Timing constants (idle fix 30 s, heartbeat timer 20 s, no-fix 45 s, timeouts 8 s, backoff 3-30 s, healthy window 60 s) live in one `PingerConfig`; http is allowed only in debug builds through a build flag, release builds refuse it. Verify: unit test and a release-build check.
<!-- /autoplan-accepted:dx -->

<!-- autoplan-accepted:eng -->
- Classifier and metric: the GO gate counts only events classified from exit data; proxy-classified events are reported separately and never counted toward the gate; the primary rollout metric is total pauses per online driver-hour, native vs control; the classifier is for diagnosis. Verify: gate query unit-checked on a fixture of mixed events.
- Foreground-service liveness: the pinger checks that the expo-location foreground service is running and stops with `onPingerStopped(FGS_DEAD)` otherwise; the on-device matrix adds an Android 14 and an Android 15 phone. Verify: on-device stop of the service, one event, JS resumes.
- Handoff rule: JS reads `lastSuccessAgeS` at every poll and resumes its own pings at once when the poll fails, is late, or the age exceeds 60 s; it never trusts a cached flag. Verify: JS unit test with a stale and a missing poll.
- Ping-token separation: claim `aud: 'ocar-ping'`, a dedicated `verifyPingToken`, and tests that the socket handshake, the rate-limit key resolver and every `authenticate()` path reject it. Verify: those tests.
- Ordering: the ping body carries `recordedAt`; `upsertDriverLocation` ignores a fix older than the stored one; the existing clock-skew window stays. Verify: integration test with an older fix after a newer one.
- Limiter: 12 per minute per driver; a 429 does not mark the pinger unhealthy, it waits `retry_after`. Verify: unit test for the 429 path.
- One cached decision per ping keyed by `dsid` (replaced session, banned, cohort switch, online session), 30 s TTL, invalidated by the settings save and session replacement. Verify: integration test that a ping makes at most one cache read and no DB read on a hit.
- Cohort analysis: results are stratified by brand; the 100% step needs the 95% confidence interval of the pause-rate ratio (native vs control, within brand where sample allows) to exclude "no effect", with the minimum detectable effect stated before each step; 30 drivers per arm stays a floor, not a significance test. Verify: stated in the rollout note and the query pack.
- Guarded native init: loading the native module and calling `start` are wrapped so any native error is caught, logged as `native pinger stopped` with reason `INIT_ERROR`, and leaves the JS path and telemetry running. Verify: a test that forces the native module to throw and shows telemetry still sends.
- Transport: no custom TrustManager or HostnameVerifier, redirects disabled (`instanceFollowRedirects = false`), https only. Verify: JVM test on a redirect-to-http response.
- Extra tests: clock-skew (device clock wrong), `updateToken` during an in-flight request, process restart mid-request, airplane-mode flap (backoff cap and bounded jitter), boundary values 80 m, 300 m and 120 s in the shared fixture. Verify: tests exist and pass.
- Release note in the runbook: the staged Play rollout means old binaries also receive the new `idle_paused` push wording once the server deploys after publish; the wording stays valid without the new guide step. Verify: runbook line.
<!-- /autoplan-accepted:eng -->
## Review record
<!-- autoplan-baseline-edits:ceo {"sourceSha256":"ec17479e719b0212d57a9004ded7a21916d4f6e565860b45b51f344526be82b9","replacements":[{"oldText":"# Native driver tracking (pinger and location service): design\n\nStatus: draft for review, 2026-11-30. Owner decision already taken: Ocar builds its own native location service (no commercial library). Research and sources: `C:\\ocar-releases\\driver-tracking-research-2026-11-30.md` (also copy into `docs/superpowers/research/` when approved).\n\n## 1. Problem\nDrivers are paused by the server because their phone goes quiet. Production logs (27-29 Nov): 627 / 470 / 300 pauses a day across 114 / 107 / 71 drivers; ~99% \"silent\" (no location, heartbeat or socket for `driver_idle_pause_seconds`, default 90 s). 29 Nov: of 297 silent pauses 29% were back within 2 min, 24% within 2-15 min, 47% after more than 15 min or never. Paused drivers get no ride offers. Today demand is low (3-28 bookings/day, 3 rides in three days found no driver), so the loss in rides is small, but drivers are blaming the app and the pause rate will matter as volume grows.\n\nRoot-cause candidates, not yet separated: (a) delivery fragility: every idle fix goes FusedLocation -> PendingIntent -> JobScheduler (expedited job on Android 12+) -> JavaScript -> JS network call, and the heartbeat is sent only from that task (Android 16 now applies job runtime quota to jobs running next to a foreground service); (b) process death by phone-maker battery managers (Xiaomi, Vivo, Oppo/Realme); (c) real network loss. A 20-minute test on a Realme (Android 13) with screen off, forced Doze and swipe-away did not reproduce it, so (b)/(c) or Android 16 delivery are the live suspects.\n\n## 2. Goals and non-goals\nGoals\n- G1. A driver who is online and whose phone is alive and reachable is never paused because of our delivery path.\n- G2. One owner of \"stay alive\" (Uber's lesson); tracking not re-registered on every return to the app.\n- G3. Lightweight: no wake lock held long, no polling loops, no raw sensor streams, battery within today's level, app memory not higher.\n- G4. Measurable: telemetry (PR #424) shows pause rate per online driver-hour, cause, brand/OS.\n- G5. Zero change to fare billing in Phase 1.\n\nNon-goals (this design): rewriting the ride trail/billing path (Phase 2), sensors (Phase 3), rider background tracking (never), iOS.\n\nSequencing (CEO review): the 47% of pauses where the phone is gone for more than 15 minutes cannot be fixed by any in-process pinger, so the order is: (1) server levers and the telemetry binary first (no dependency on this design), (2) a go/no-go on Phase 1 after about one week of exit-reason and health data, (3) the in-process pinger only for the share of pauses where the process was alive.\n\n## 3. Phases\n| Phase | Scope | Gate |\n|---|---|---|\n| 0 | Settings guidance by brand (autostart, battery \"unrestricted\", lock in recents), honest \"Waiting for GPS\" copy; server tolerance (pause 300 s now; adaptive per-driver tolerance; matching grace 60 s -> ~10 min with live drivers first) | none (server levers need no app release) |\n| 1 | Native pinger, in-process under the foreground service expo-location already runs (no second foreground service or notification in Phase 1): Kotlin owns the idle \"I'm alive\" signal; telemetry (PR #424) ships in the same binary | pauses where the app process was alive (socket back within 15 min) at least halved on real phones; process-death pauses (not back within 15 min) reported separately, not part of this gate |\n| 2 | Native location service also owns the ride trail with a durable queue; adaptive interval via activity recognition | silent shadow run next to the old trail on real rides; distances match |\n| 3 | Sensor events during rides only (harsh braking/acceleration/turn, crash detection, fake-GPS checks), reports for ops | consent text and privacy review done; driver communication |\n\n## 4. Architecture (Phase 1)\nSingle native module inside the existing `OcarOverlay`-style Expo module package (new `OcarTracking` module).\n- Phase 1 has no new service: the native pinger runs inside the process that expo-location's foreground service already keeps alive, and expo-location's task keeps feeding the JS position store (map marker, speed alert, tracking-health card). A dedicated `TrackingService` (Kotlin foreground service, type `location`, own notification, `stopWithTask=false`, `START_STICKY`, `startForeground()` wrapped in try/catch for `ForegroundServiceStartNotAllowedException`/`SecurityException`, started only from the visible go-online flow per the Android 14 rule, restart after a kill best effort and never assumed) is a Phase 2 item, and only if telemetry shows process death or memory dominates; two foreground services would show two notifications.\n- `LocationSource`: FusedLocationProviderClient callback on its own `HandlerThread` (not a PendingIntent, no JobScheduler). Idle: 30 s, high accuracy, same acceptance rule as `locationPolicy.ts` (accuracy <= 80 m, rough fix <= 300 m allowed after 120 s without a live send, never during a ride).\n- `PingPolicy` (pure Kotlin, JVM unit tests): decides location vs heartbeat vs nothing; a 20 s timer sends a heartbeat when no fix arrived in 45 s, so \"alive\" never depends on GPS.\n- `Uploader`: `HttpURLConnection` (no new dependency), 8 s timeouts, backoff 3 s -> 30 s with full jitter, bounded in-memory queue (Phase 1), reconnect on network change and on app foreground. Stops on `409 SESSION_ENDED`.\n- JS bridge: `start(baseUrl, pingToken)`, `stop()`, `setRideActive(bool)`, `status()` (last success age, last error, healthy flag). JS silences its own idle pings only while `status().healthy`; otherwise the existing JS path continues (redundancy). During a ride the service sends heartbeats only; the existing trail/billing path is untouched.\n- Telemetry: `onTaskRemoved`, `onDestroy`, `onTimeout` logged with battery/memory state into the existing diagnostics endpoint; `ApplicationExitInfo` already in PR #424.\n- No wake lock in Phase 1 (location callbacks wake the device; Android vitals flags >2 h/24 h of non-exempt wake locks and 2,880 pings x 2 s would be ~96 min). Add a timed lock (<= 3 s, released in `finally`, fixed tag) only if telemetry shows uploads cut short.\n\n## 5. Server changes (Phase 1)\n- Ping token: JWT with `purpose: 'ping'`, `ses` (session id), `sid` (device session), 24 h, shaped without `role` so it can never pass `authenticate()`. Minted in the `/sessions/online` and `/sessions/current` responses.\n- `POST /api/v1/rides/sessions/ping` (new): own middleware verifies the token, rejects replaced devices (`isDriverSessionReplaced`) and banned/deleted drivers (same cache), then calls the existing `updateLocation` / `driverHeartbeat`. A location received while the driver has an active ride is treated as a heartbeat only (defence in depth so native pings can never add breadcrumbs to a billed ride).\n- Kill switch `system_config.native_pinger_enabled` (default off, then on by app version); the app reads it with the session.\n- Matching: `BACKGROUND_MATCH_GRACE_SECONDS` 60 -> ~600 and order live drivers before silent ones; adaptive per-driver pause tolerance (phi-accrual idea: floor 90 s, cap ~10 min) behind a switch.\n- Admin: pause-rate panel/queries over the `driver process exits` / `driver health event` log lines.\n\n## 6. Acceptance and rollout\n- Metrics (Athena + PostHog): silent pauses per online driver-hour (target at least 50% down), share back within 2 min (toward 0), pause by brand/Android version, app memory online background (< 300 MB, stretch 150 MB for the service), battery drain per hour online (no worse than today), Play vitals wake-lock and background-ANR unchanged.\n- Rollout: telemetry first; native pinger behind the kill switch to 10% of drivers, then 50%, then all; each step watched for 2 days. Rollback = switch off (JS path keeps working).\n- Test: JVM unit tests for `PingPolicy`; server integration tests for the ping route (token scope, ride guard, replaced device, banned driver); on-device runs on at least one Xiaomi/Vivo and one Realme/Samsung phone: screen off 30 min, swipe from recents, Doze, airplane-mode flap, reboot.\n\n## 7. Risks\n- Phone-maker kills cannot be beaten by code (no vendor page confirms a notified foreground service survives; Xiaomi swipe kill reported). Mitigation: guided settings, server watchdog, honest copy, telemetry to quantify.\n- Native service cannot start itself from the background on Android 14+; recovery after a kill depends on the driver opening the app. The push nudge (\"You're paused\") stays.\n- Token handling in native storage (24 h, scoped to location/heartbeat of one session): leak impact limited to spoofing that driver's location for that session.\n- Two writers (JS and native) during rollout: server treats both as ordinary fixes; JS silenced only while native is healthy.\n- Scope creep from sensors into Phase 1: explicitly out.\n- Disk space on the build machine is tight (11 GB free; a release build needs ~10 GB).\n\n## 8. Open decisions for the owner\n1. Which reports matter for Phase 3 (driver safety score, crash alert for SOS, fake-GPS detection, trip quality)?\n2. Rollout percentages and who watches the metrics.\n3. A Xiaomi/Vivo test phone.\n4. Legal review of consent wording before Phase 3 (data protection law, Play data-safety form).\n","newText":"# Native driver tracking (pinger): design\n\nStatus: draft for review, 2026-11-30. Owner decision already taken: Ocar builds its own native tracking (no commercial library). Research and sources: `C:\\ocar-releases\\driver-tracking-research-2026-11-30.md` (copy into `docs/superpowers/research/` when approved).\n\n## 1. Problem\nDrivers are paused by the server because their phone goes quiet. Production logs (27-29 Nov): 627 / 470 / 300 pauses a day across 114 / 107 / 71 drivers; ~99% \"silent\" (no location, heartbeat or socket for `driver_idle_pause_seconds`, default 90 s). 29 Nov: of 297 silent pauses 29% were back within 2 min, 24% within 2-15 min, 47% after more than 15 min or never. Paused drivers get no ride offers. Demand is low today (3-28 bookings/day, 3 rides in three days found no driver), so the loss in rides is small, but drivers are blaming the app and the pause rate will matter as volume grows.\n\nRoot-cause candidates, not yet separated: (a) delivery fragility: every idle fix goes FusedLocation -> PendingIntent -> JobScheduler (expedited job on Android 12+) -> JavaScript -> JS network call, and the heartbeat is sent only from that task (Android 16 applies job runtime quota to jobs running next to a foreground service); (b) process death by phone-maker battery managers; (c) real network loss. A 20-minute test on a Realme (Android 13) with screen off, forced Doze and swipe-away did not reproduce it.\n\n### 1a. Alternatives considered\n| Option | Cost | Expected effect | Verdict |\n|---|---|---|---|\n| Server tolerance only (pause 300 s, grace 300 s) | S, no app release | removes the pauses where the phone is back within about 5 minutes (29% back within 2 min) | do first (0a) |\n| FCM high-priority data wake plus a short background report | M: new background handler, server push, Android caps on high-priority messages | can wake a dozing live process; cannot start a location service on Android 14+; does nothing for a killed process | not now; revisit with the telemetry data |\n| WorkManager periodic heartbeat | S | Android's 15-minute minimum period and Doze deferral make it too coarse for a 5-minute tolerance | rejected |\n| Guided phone settings (existing Keep Ocar running guide) | S | the only lever against phone-maker kills; cannot be verified from the app | do (0b) |\n| In-process native pinger | M | removes the job-scheduler and JavaScript hops for process-alive drivers | build now, switched off until the go/no-go (owner D1) |\n| Dedicated foreground service / commercial SDK | L | survives UI crashes; same phone-maker limits | later / rejected |\n\n## 2. Goals and non-goals\nGoals\n- G1. Process-alive pauses (cause unknown: our delivery path, Doze and network cannot be told apart per pause) fall measurably in the native cohort compared with the control, as in section 6. Doze can still defer a timer, so this is a measured target, not a guarantee.\n- G2. One owner of \"stay alive\" for the idle signal; tracking is not re-registered on every return to the app.\n- G3. Lightweight: no long-held wake lock, no polling loops, no raw sensor streams; battery drain and app memory no higher than today.\n- G4. Measurable: telemetry (PR #424) shows pause rate per online driver-hour, cause, brand/OS.\n- G5. Zero change to fare billing.\n\nNon-goals: the ride trail/billing path, sensors, rider background tracking (never), iOS, an admin health panel (Athena queries only for now).\n\n## 3. Phases\n| Phase | Scope | Release | Gate |\n|---|---|---|---|\n| 0a | Server levers: pause 300 s; matching grace 60 s -> 300 s with live drivers first (section 5). Ships first; its effect is measured for a few days and sets the baseline for the go/no-go | server deploy only | guard rule in section 6 |\n| 0b | App copy and guidance: honest pause reason, battery/autostart guide, settings re-prompt (section 4a) | in the driver binary of phase 1; the `idle_paused` push copy deploys on the server after that binary is published | copy and trigger tests |\n| 1 | One driver binary with everything (owner decision D1: build together): PR #424 telemetry (exit reasons, health snapshot, resume gap, GPS probe), 0b, and the native pinger (Kotlin owns the idle \"I'm alive\" signal, in-process under the foreground service expo-location already runs; no second service or notification), shipped with the pinger switched off (`native_pinger_percent` 0) | driver binary | the pinger is switched on (10% step) only after the go/no-go rule below |\n| later | Dedicated foreground service, native ride trail with a durable queue, sensor events (owner's first report: fake-GPS check; consent and privacy review precede any sensors): future, not approved, no design here | - | - |\n\nGo/no-go rule (to switch the pinger on): the 47% of pauses where the phone is gone for more than 15 minutes cannot be fixed by any in-process pinger, so it is switched on only if data shows enough process-alive pauses. A classified event is one pause classified from exit data or from the proxy (section 6). Before the week starts, check that at least 40% of daily online drivers run the new binary [estimated]; otherwise wait. The week of data is taken after 0a has been live for at least 3 days, so the 30% is measured on the residual pauses, not the original ones. GO when, over about one week, at least 100 events were classified, at least half of them from exit data (Android 11+, so the \"returned within 15 minutes\" proxy cannot inflate the result), and at least 30% were process-alive. If fewer than 100 events arrive, extend once by a week, then decide on what exists: still fewer than 100 is \"NO-GO (not enough data)\", recorded as different from \"NO-GO (answer is no)\". NO-GO leaves the pinger off: ship server levers and guidance only and revisit with more data. Preconditions: a Xiaomi or Vivo test phone for the on-device tests (owner confirmed D2: this week); at least 15 GB free on the build drive (clean old release folders with the owner's OK, or build on another drive).\n\n## 4. Architecture (the pinger, off by default)\nOne native module (`OcarTracking`) in the existing module package.\n- No new service: the pinger runs inside the process that expo-location's foreground service keeps alive; expo-location's task keeps feeding the JS position store (map marker, speed alert, tracking-health card). The pinger starts only after JS has started tracking successfully and stops when tracking stops; if JS fails to start tracking, nothing changes from today (trackingFailed card, JS path).\n- `LocationSource`: FusedLocationProviderClient callback on its own `HandlerThread` (no PendingIntent, no JobScheduler). Idle: 30 s, high accuracy, same acceptance rule as `locationPolicy.ts` (accuracy <= 80 m; rough fix <= 300 m allowed after 120 s without a live send; never during a ride). Location callbacks are the primary wake source.\n- `PingPolicy` (pure Kotlin, JVM unit tests): location vs heartbeat vs nothing; a 20 s timer sends a heartbeat when no fix arrived in 45 s. The timer is secondary: a Handler can be deferred in Doze, so the on-device matrix includes a long Doze run with a pass/fail rule (section 6), and the JS path plus the server watchdog remain the fallback.\n- `Uploader`: `HttpURLConnection` (no new dependency), https only with the base URL taken from the app config, 8 s timeouts, backoff 3 s -> 30 s with full jitter, no queue: after an outage it sends only the latest fix plus a heartbeat (a flush would exceed the rate limit), and retries on network change and app foreground.\n- Error contract (native): 200 ok; 401 with code `AUTH_TOKEN_EXPIRED`: mark unhealthy and ask JS for a new token; 401 with `AUTH_SESSION_REPLACED` or `AUTH_TOKEN_INVALID`, 403 banned, 409 `SESSION_ENDED` (the token's online session is no longer the driver's online session) and 410 `NATIVE_DISABLED` (cohort switch turned off): stop and hand back to the JS path (no token-refresh loop); 422: drop the item; 429, 5xx and network errors: backoff and retry.\n- JS bridge: `start(baseUrl, pingToken)`, `updateToken(token)`, `stop()`, `setRideActive(bool)`, `status()` (last success age, last error, healthy flag) and an `onPingerStopped` event. The token lives in memory only (no secret on disk); a process restart re-fetches it from `/sessions/current` through the existing resync. Token wiped on stop, go-offline and logout. `healthy` means the last success was at most 60 s ago and the pinger is not in 401 or 429 backoff (well below the 300 s server tolerance). JS silences its own idle pings only while healthy; it polls `status()` every 15 s while the app is active and reacts at once to `onPingerStopped`, so the handoff gap while JS is alive is at most 15 s. JS refreshes the token from `/sessions/current` when the app returns to the front and every 6 h while alive; if JS is dead, the 24 h expiry ends in a 401 and the server watchdog and push nudge take over. During a ride the pinger sends heartbeats only.\n- Telemetry: `ApplicationExitInfo` and the health snapshot from #424, plus pinger status in the `driver health event` stream; Crashlytics custom keys `native_pinger_cohort` and `ping_writer` so crash rates can be split by cohort. (Service callbacks such as `onTaskRemoved` only exist for a future dedicated service.)\n- No wake lock. Android vitals flags more than 2 h per 24 h of non-exempt wake locks, and 2,880 pings x 2 s would be about 96 min [estimated]. Add a timed lock (<= 3 s, released in `finally`, fixed tag) only if telemetry shows uploads cut short.\n\n### 4a. App copy and guidance (0b)\n- Pause reason: the app already knows the cause (`assessTracking`) and its other causes (permission, background permission, location services off, not running) already carry cause-specific copy in `ISSUE_COPY`; only `no_signal` changes, from \"Move to open sky\" to a neutral line that points to the Keep Ocar running guide. The `idle_paused` push is hardcoded in `api/src/modules/rides/idle-paused.ts` (not a `notification_templates` row), so the copy change is a code change, English like its neighbours, and becomes: \"We have not heard from your phone for a few minutes. Open Ocar to get back online. If this keeps happening, set Ocar's battery to Unrestricted (Profile > Keep Ocar running).\" Test: copy follows the cause.\n- The guide already exists: `apps/driver-mobile/src/app/keep-running.tsx` with per-brand steps in `features/keep-running/steps.ts` (Xiaomi, Oppo/Realme/OnePlus, Vivo, Samsung, Huawei). It is reused; 0b adds a \"lock Ocar in the recent apps list\" step for Xiaomi, Vivo and Oppo and the prompts below. It opens the phone's own battery settings, never the restricted exemption permission.\n- Settings re-prompt: autostart and vendor battery state cannot be read through any Android API, so the guide is shown once at first go-online and again when the app version or the Android build changes, or after 30 days. Pure trigger function with a unit test.\n\n## 5. Server changes\n- Settings: the new keys (`native_pinger_enabled`, `native_pinger_min_version`, `native_pinger_percent`, `native_pinger_brands_off`, `driver_match_grace_seconds`) are registered in `api/src/lib/system-config-bounds.ts` (with bounds, e.g. percent 0-100, grace 60-900) and `apps/admin/lib/system-config-model.ts`, and edited in the admin Config > System Config page by a super admin; a save invalidates the cache at once and the cache TTL (`CONFIG_CACHE_TTL_SECONDS`, 30 s) bounds the delay otherwise.\n- Ping token: JWT signed with the existing access secret, `purpose: 'ping'`, `onl` (the online session id) and `dsid` (the device session id), 24 h, shaped without `role` so it can never pass `authenticate()`. Minted in the `/sessions/online` and `/sessions/current` responses only for drivers in the cohort (the server already receives the app version in `X-App-Version` and the brand comes from the health event); a missing ping token means \"stay on JS\".\n- `POST /api/v1/rides/sessions/ping` (new): own middleware verifies the token (bad signature: 401 `AUTH_TOKEN_INVALID`; expired: 401 `AUTH_TOKEN_EXPIRED`), rejects replaced devices (401 `AUTH_SESSION_REPLACED` via `isDriverSessionReplaced`) and banned/deleted drivers (403), checks that `onl` is still the driver's online session (else 409 `SESSION_ENDED`) and that the cohort switch is on (else 410 `NATIVE_DISABLED`), then calls `updateLocation` / `driverHeartbeat`. A location received while the driver has an active ride (the existing cached active-ride lookup `updateLocation` already uses) is treated as a heartbeat only. Rate limit: a dedicated 6 per minute per driver limiter (the general 600 per minute per principal limiter also applies).\n- Cohort: a driver is in the cohort when `native_pinger_enabled` is true, the app version is at least `native_pinger_min_version`, the driver's brand is not in `native_pinger_brands_off`, and `driverId mod 100 < native_pinger_percent` (defaults: off, 0%).\n- Matching grace (0a): the number of seconds after a sweep pause during which the driver is still matchable and push-notified (constant `BACKGROUND_MATCH_GRACE_SECONDS`, 60) becomes the setting `driver_match_grace_seconds` (default 60, planned 300; raise to 600 only after 14 days at 300 without tripping the guard rule). \"Live drivers first\" means `ORDER BY is_available DESC, distance` in `findNearbyDrivers`.\n- Observability: Athena queries over `driver process exits` and `driver health event` log lines, joined on driver id, session id and timestamp (no admin panel). Every accepted ping log line carries `writer: native|js` and the cohort flag. `ApplicationExitInfo` needs Android 11 or later; older phones are classified by the proxy only.\n\n## 6. Acceptance and rollout\n- Metrics: process-alive pauses per online driver-hour (native cohort vs control); share back within 2 min; pause by brand and Android version; app memory online in the background and battery per hour no higher than today; Play vitals wake-lock and background-ANR unchanged.\n- Outcome metric (CEO review): per week, rides that ended \"no drivers available\" or timed out while at least one paused driver was within the search radius, plus driver complaints in the group; reported at each rollout step so the work is judged by missed matches and driver trust, not only by pause counts. Near-zero at current volume is a finding to report to the owner, not a stop rule.\n- Classifier. A pause is process-death if an `ApplicationExitInfo` record with importance <= 125 has a timestamp between the driver's last accepted ping and the next time the app is opened (the pause window). Where no exit data exists: no return within 15 minutes of the pause counts as process-death or unreachable; a return within 15 minutes with no exit record counts as process-alive (cause unknown), and its error (a killed app reopened by the driver) is accepted and reported.\n- Rollout ladder and promotion rule: 10% (about 10 drivers) is a safety soak of at least 2 days with absolute abort rules (any crash attributed to the pinger is investigated; abort, `native_pinger_percent` 0, if 3 or more cohort drivers show 10 consecutive failed pings). Advance to 50% when the soak ends with no abort. At 50% the percentage abort rules apply (more than 5% of cohort pings failing with 401 or 5xx on any day, or a cohort crash-rate rise above 0.5 points in Crashlytics, split by the custom keys). The comparison of process-alive pauses per online driver-hour starts when each arm has at least 30 drivers; the 4-week clock starts when the 50% step starts. Advance to 100% only when the native arm shows at least a 30% lower process-alive pause rate than the control (the target remains halving) with no abort trigger. If 4 weeks pass underpowered, hold at 50% on a safety-only basis and report; never advance on an underpowered result. The control is drivers on the same app version outside the cohort. Battery is measured on test phones (`dumpsys batterystats`, 1 hour online, screen off) before any rollout; Play vitals is the late check.\n- Guard rule for the grace change (0a): median time from ride request to first accept and offer-timeout rate, against a 14-day baseline, judged only on windows with at least 20 rides. Because demand is 3-28 rides a day, a window may not qualify, so there is also a driver-side proxy: the share of push offers acknowledged by silent (grace) drivers. If after 14 days at the new grace value there is no qualifying window and the proxy is below 20%, grace returns to 60 s; on a qualifying window, roll back if the median accept time worsens by more than 20% or the offer-timeout rate rises by more than 10 points.\n- Rollback of the pinger: set `native_pinger_percent` to 0; the next ping from an online driver returns 410 `NATIVE_DISABLED`, native stops and the JS path takes over without a new binary.\n- Tests: JVM unit tests for `PingPolicy`, plus a shared JSON fixture of accept/reject cases run by both the Kotlin tests and the `locationPolicy.ts` tests so the two copies of the acceptance rule cannot drift; server integration tests for the ping route (each status code above, token scope, ride guard, replaced device, banned driver, rate limit); unit tests for the copy-by-cause, the settings re-prompt trigger and the cohort function; on-device on one Xiaomi/Vivo and one Realme/Samsung phone: screen off 30 min, swipe from recents, airplane-mode flap, reboot, and a 30-minute forced-Doze run where the pinger must report healthy at least 90% of the time or that brand is NO-GO (added to `native_pinger_brands_off`).\n\n## 7. Risks\n- Phone-maker kills cannot be beaten by code (no vendor page confirms a notified foreground service survives; a Xiaomi swipe kill is reported). Mitigation: guided settings, server watchdog, honest copy, telemetry to quantify.\n- A service cannot start itself from the background on Android 14+; recovery after a kill depends on the driver opening the app. The push nudge stays.\n- Token in memory only; a leak is limited to spoofing that driver's location for that session.\n- Two writers (JS and native) during rollout: the server treats both as ordinary fixes; JS is silenced only while native is healthy.\n- The ping token adds a spoofing surface limited to one driver and session; when the fake-GPS check (owner D3) is designed, the token and the check are designed together.\n- Build machine disk space is tight (11 GB free; the 15 GB precondition in section 3 applies).\n\n## 8. Open decisions for the owner\n1. Who reads the daily Athena output during each rollout step (until a person is named, no step advances).\n"}]} -->
### CEO review (autoplan) - Step 0
Mode: SELECTIVE EXPANSION (autoplan override). Depth: implementation-ready.

**0A Premise challenge.** Real problem: drivers are paused (no offers) when their phone goes quiet, and the owner is being blamed in the drivers' group. Outcome wanted: fewer pauses for drivers whose phone is alive, and proof of the cause. Do-nothing cost: 300-627 pauses/day today, but only 3 "no driver" rides in 3 days (demand 3-28 bookings/day), so the loss is trust and future scale, not today's revenue. The plan solves the pain directly only for the share of pauses where the app process is alive; for the 47% where the phone is gone more than 15 min (or never back) it solves a proxy.

| premise | claim | file:line receipt | verdict |
|---|---|---|---|
| P1 | idle fix goes FusedLocation -> PendingIntent -> JobScheduler -> JS | expo-location LocationTaskConsumer.kt:247-266; expo-task-manager TaskManagerUtils.java:108-173 (expedited job on API 31+) | verified |
| P2 | heartbeat is sent only from the location task | apps/driver-mobile/src/services/location/backgroundTask.ts:20 (only caller of emitHeartbeat) | verified |
| P3 | tracking is re-registered on every return to the app | apps/driver-mobile/src/features/go-online/useSessionResync.ts:36; LocationTaskConsumer.kt:70-79 (setOptions stops and restarts updates) | verified |
| P4 | pause after 90 s of silence, default | api/src/constants/limits.ts:183; api/src/jobs/workers/cleanup.worker.ts:106 | verified |
| P5 | ~99% of pauses are "silent"; 29/24/47% reconnect split | [measured: prod Athena logs 27-29 Nov, `idle driver paused` lines] | verified (measured) |
| P6 | demand 3-28 bookings/day, 3 "no driver" rides | [measured: prod request logs, POST /api/v1/rides 201 counts]; may undercount other booking routes | verified with caveat |
| P7 | mobile app never calls /sessions/pause | grep: only apps/driver/src/lib/ride-api.ts:128 (web app) | verified |
| P8 | a swept-paused driver stays matchable only 60 s | api/src/constants/limits.ts:44; api/src/modules/rides/rides.repository.ts:247 | verified |
| P9 | Android 14+ forbids starting a location foreground service from the background | developer.android.com restrictions-bg-start (external) | unverified in repo (external doc) |
| P10 | a native pinger in the same process helps | no receipt: depends on the unmeasured split between delivery delay and process death | unverified |
| P11 | "own notification replacing expo-location's for idle mode" is feasible without breaking the JS position store | backgroundTask.ts:44-56 feeds useDriverPositionStore (map marker, speed alert, tracking-health); plan did not say how JS keeps getting fixes | finding (amended in plan) |
unverified=2 (P9 external, P10 pending telemetry)

REALITY: premise-table finding 11 premises, 1 plan gap (P11) fixed in the plan, 2 unverified (P9 external doc, P10 pending telemetry) apps/driver-mobile/src/services/location/backgroundTask.ts:44-56
REALITY: already-done finding PR #401 (ack, HTTP fallback, heartbeat) and #419/#420 already on main; this plan builds on #401, not a duplicate; commit 67610631
REALITY: surface-check pass /sessions/location and /sessions/heartbeat exist; /sessions/ping is new, no clash api/src/modules/rides/rides.routes.ts:154
REALITY: binding-decisions pass no branch decisions recorded; the plan's binding decision (owner builds in-house) is preserved docs/superpowers/specs/2026-11-30-native-driver-tracking-design.md:5
REALITY: numbers pass pause counts 627/470/300 a day are [measured: prod logs 27-29 Nov, re-measure before gate] `docs/superpowers/specs/2026-11-30-native-driver-tracking-design.md:19`; 2,880 pings/day and 96 min wake lock are [estimated] `docs/superpowers/specs/2026-11-30-native-driver-tracking-design.md:62`
REALITY: deferred-asks pass no linked issue, nothing left out docs/superpowers/specs/2026-11-30-native-driver-tracking-design.md:1
REALITY: pr-count pass no ship-policy file, default one PR per wave; PR #424 open, phase 1 binary would be a second PR docs/superpowers/specs/2026-11-30-native-driver-tracking-design.md:5

**0B Existing code leverage.** Reuse: `locationPolicy.ts` thresholds (80 m / 300 m / 120 s), `locationSync.ts` ack and backoff logic (port to Kotlin, do not redesign), `persistedSession.ts`, server `updateLocation` / `driverHeartbeat` / `canResumeAfterSweep`, `isDriverSessionReplaced`, PR #424 telemetry endpoint, OcarOverlay module package. Rebuild: only the delivery leg (job scheduler + JS) moves to Kotlin.

**0C Dream state.**
```
CURRENT STATE                       THIS PLAN                           12-MONTH IDEAL
JS-delivered idle ping, fixed  ---> server levers + telemetry, then --> small native keep-alive owned by one
90 s pause, no cause data           in-process native pinger            service, adaptive per-driver presence,
                                    (Phase 1), service/trail (Ph 2)     cause known per brand/OS, driver-facing
                                                                        "why paused", sensor events for safety
```

**0D/0E Mode.** SELECTIVE EXPANSION. No new approach choice needed beyond the amendments below ("No new approach decision was needed": the owner already chose build-in-house).

**0F/0G Scope candidates (auto-decided, SELECTIVE EXPANSION).**
| # | Candidate | Effort | Decision | Reason |
|---|---|---|---|---|
| 1 | Per-driver adaptive pause tolerance (phi-accrual idea) | M | ACCEPTED (taste) | server-only, no app release, targets the 29% back-in-2-min share; already named in Phase 0 |
| 2 | Honest driver-facing reason for a pause (card and push copy by cause) | S | ACCEPTED | in blast radius, removes the misleading "move to open sky" line |
| 3 | Re-check phone settings after app or OS updates (Xiaomi resets autostart) | S | ACCEPTED | extends Layer 0 guidance, < 1 day |
| 4 | Admin per-driver health panel (cause, brand, last seen) | M | DEFERRED to TODOS.md (P3) | Athena queries cover day 1; panel after telemetry shows what ops needs |
| 5 | Server-driven remote config for intervals and thresholds | M | DEFERRED to TODOS.md (P3) | not needed to test the hypothesis |
| 6 | Phase 3 sensor events (harsh braking, crash, fake-GPS) | XL | DEFERRED to TODOS.md (P2, owner decision) | outside blast radius; owner wants it, needs consent review first |
| 7 | Buy a commercial tracking SDK instead of building | L | SKIPPED | owner decided in-house; recorded in plan section 8 |

**0H CEO scope summary** is written to the CEO archive (see below). **0I Temporal interrogation:** hour 1 the implementer needs to know how JS keeps getting fixes if expo's task is dropped (resolved: it is not dropped in Phase 1); hours 2-3 they will hit token minting for the ping route and the ride guard; hours 4-5 the surprise is two writers (JS and native) and the server's per-driver heartbeat throttle (`HEARTBEAT_MIN_INTERVAL_SECONDS`=5); hours 6+ they will wish they had a Kotlin test harness for `PingPolicy` and a device matrix.

**Owner answers (AskUserQuestion), 2026-11-30:** D1 sequencing = B (build telemetry and pinger together in one binary, pinger off until data says go); D2 test phone = A (a Xiaomi/Redmi/Vivo phone this week); D3 first sensor report = fake-GPS check. The D1 answer resolves the CEO sequencing change in favour of the owner's speed instinct while keeping the safety switch.

**Spec review (0H loop, 3 of 3 launches used): scores 6/10, 7/10, 7/10, all FAIL.** After launch 3 the loop is capped: the 5 failing dimensions' numbered gaps were fixed in the plan text (issues verified: see audit row 11); the plan was not re-reviewed after launch 3 (`spec not re-verified`).

<!-- autoplan-accepted:ceo -->
- Phase 1 is one driver binary (owner answer D1 = B): PR #424 telemetry, the 0b app copy and guidance, and the native pinger, shipped with the pinger switched off (`native_pinger_percent` 0). The pinger is switched on (10% step) only after the go/no-go rule. Verify: release checklist shows the setting at 0 and the pinger code present; the go/no-go note exists before the setting changes.
- Go/no-go rule: a classified event is a pause classified from exit data or the proxy; the week is taken after 0a has been live at least 3 days; GO when it has at least 100 classified events, at least half from exit data, and at least 30% process-alive; check first that at least 40% of daily online drivers run the new binary [estimated]; fewer than 100 events: extend once by a week, then "NO-GO (not enough data)" is recorded separately from "NO-GO (answer is no)". Preconditions: Xiaomi/Vivo test phone (owner D2 = A, this week) and at least 15 GB free on the build drive. Verify: dated note with the counts.
- The pinger runs in-process under the foreground service expo-location already keeps; no second service or notification; expo-location's task keeps feeding the JS position store; it starts only after JS tracking started. Verify: on-device, one notification only, map marker and speed alert unchanged, nothing changes when JS tracking fails to start.
- Classifier: process-death = `ApplicationExitInfo` record with importance <= 125 between the last accepted ping and the next app open; with no exit data, no return within 15 min = process-death/unreachable, return within 15 min with no exit record = process-alive (cause unknown, error accepted and reported). G1 and the gate use "process-alive, cause unknown". Verify: classifier unit test with the four cases.
- Ping route and native contract: token claims `onl` and `dsid` signed with the existing access secret, minted only for cohort drivers; status codes 401 `AUTH_TOKEN_EXPIRED` (ask JS for a new token) versus 401 `AUTH_SESSION_REPLACED`/`AUTH_TOKEN_INVALID`, 403, 409 `SESSION_ENDED`, 410 `NATIVE_DISABLED` (all stop and hand back to JS), 422 drop, 429/5xx/network backoff; ride guard via the existing cached active-ride lookup; https only; dedicated 6/min rate limit; `healthy` = last success <= 60 s and not in 401/429 backoff; JS polls `status()` every 15 s and reacts to `onPingerStopped`; no queue, after an outage only the latest fix plus a heartbeat. Verify: an integration test per status code, a unit test for `healthy`, a handoff test.
- Token lifecycle: in memory only, `updateToken`, refreshed on foreground and every 6 h, wiped on stop/offline/logout. Verify: unit tests for refresh and wipe.
- Settings: the five new keys are registered with bounds in `system-config-bounds.ts` and the admin model, edited in Config > System Config (super admin), cache TTL 30 s with invalidation on save; cohort = enabled, min version, brand not in `native_pinger_brands_off`, `driverId mod 100 < percent`. Verify: bounds tests and a cohort unit test.
- Rollout: 10% soak of at least 2 days with absolute abort rules (investigate any pinger crash; abort if 3 or more cohort drivers show 10 consecutive failed pings), then 50% with percentage abort rules (5% failing pings, 0.5-point crash rise, split by Crashlytics custom keys `native_pinger_cohort` and `ping_writer`); the 4-week comparison clock starts at the 50% step and needs at least 30 drivers per arm; advance to 100% only with at least a 30% lower process-alive pause rate and no abort; underpowered after 4 weeks means hold at 50%. Verify: Athena queries for the arm split and the daily check, read by a named person (open decision 1).
- Grace (0a): `driver_match_grace_seconds` 60 -> 300 (600 only after 14 days at 300 without tripping the guard) with live drivers first; guard rule: 14-day baseline, windows of at least 20 rides, driver-side proxy below 20% after 14 days with no qualifying window returns grace to 60 s, roll back on a qualifying window if accept time worsens by more than 20% or offer timeouts rise by more than 10 points. Verify: baseline and window queries recorded with the rollout note.
- Outcome metric and alternatives: weekly missed-match count (no driver or timed out while a paused driver was in radius) plus driver complaints reported at each rollout step; section 1a compares the alternatives (server tolerance, FCM wake, WorkManager, guide, native pinger). Verify: the weekly query is saved with the rollout note; the table exists in the plan.
- 0b: honest pause reason (only `no_signal` copy changes; `idle_paused` push copy deploys on the server after the binary is published), the existing Keep Ocar running guide reused with a "lock in recents" step for Xiaomi/Vivo/Oppo, and the settings re-prompt (first go-online, app version or Android build change, 30 days). Verify: copy-by-cause and re-prompt trigger unit tests.
- Parity of the acceptance rule between Kotlin and `locationPolicy.ts` through one shared JSON fixture; long-Doze pass rule (healthy at least 90% of a 30-minute run, else that brand goes into `native_pinger_brands_off`). Verify: both suites read the fixture; on-device result recorded.
- Audit and observability: structured log lines `ping token minted` (driver id, `onl`) and `native pinger stopped` (reason); a saved Athena query pack (pauses by class and brand, native vs JS arm, ping status codes by hour, missed matches); runbook rows for an unhealthy-pinger loop (set percent 0) and a tripped grace guard (set grace 60). Verify: the log lines appear in a scratch run; the queries run read-only on prod logs.
- Not approved and not designed here: dedicated foreground service, native ride trail, sensor events (owner's first sensor report: fake-GPS check, D3). Deferred to TODOS.md: adaptive per-driver tolerance (cut as speculative), admin per-driver health panel, remote config, sensor events and their consent/legal review.
<!-- /autoplan-accepted:ceo -->

### CEO review - sections 1-11 (autoplan, SELECTIVE EXPANSION)
Current scope: mode SELECTIVE EXPANSION (autoplan override); accepted: 0a server levers (pause 300 s, grace 300 s), 0b app copy and guidance, phase 1 binary with telemetry plus a native pinger switched off, honest pause reason, settings re-prompt, outcome metric, alternatives table; deferred: adaptive tolerance, admin health panel, remote config, sensors; skipped: commercial SDK; pending: who reads the daily Athena output (owner). Outside voice: Codex unavailable; native CEO voice completed (10 findings).

**Section 1 - Architecture.** 3 issues, all resolved in the plan: (a) the pinger must not replace expo's task (JS position store coupling), (b) two writers during rollout, (c) handoff gap between native stop and JS resume (15 s poll plus `onPingerStopped`).
```
                      driver phone (one process, kept alive by expo-location's foreground service)
  +------------------------------------------------------------------------------------------+
  | JS: expo task --> position store (map, speed alert, health card)                          |
  |     JS ping path (fallback) --socket/HTTP--------------------------------+               |
  | Kotlin OcarTracking (pinger, off by default)                              |               |
  |   FusedLocation callback (HandlerThread) -> PingPolicy -> Uploader --HTTPS|--+            |
  |   status()/onPingerStopped <--> JS bridge                                 |  |            |
  +---------------------------------------------------------------------------|--|------------+
                                                                              v  v
        API: /sessions/ping (new, ping token)   /sessions/location, /sessions/heartbeat (existing)
              |  verify token, onl session, cohort switch, ride guard
              v
        updateLocation / driverHeartbeat --> Postgres driver_location_snapshots, Redis heartbeat keys
        silence sweep (existing, 300 s) --> pause --> matching grace (setting) --> push offers
        system_config (5 new keys) <-- admin Config page (super admin)
```
Data flow, four paths: happy (fix -> accept rule -> POST -> 200 -> healthy); nil (no fix for 45 s -> heartbeat only); empty (fix with accuracy over 300 m -> heartbeat only); error (non-200 -> status-code map in section 4 of the plan). State machine:
```
 STOPPED --start(token), JS tracking ok--> HEALTHY <--200-- UNHEALTHY(backoff 3..30 s, jitter)
    ^                                        |  401 expired -> ask JS for token   ^
    |--stop / 401 replaced|invalid / 403 / 409 / 410 / logout / go-offline---------|
 invalid: start while already started (idempotent no-op); ride active (heartbeats only, no location)
```
Single points of failure: the process itself (phone-maker kills, not fixable in code); the `system_config` cache (30 s). Security architecture: new endpoint `/sessions/ping`, callers: a driver's own app holding a ping token; gets: 200 or a status code; can change: only that driver's location and heartbeat for the token's online session. Rollback: `native_pinger_percent` 0 -> next ping returns 410 -> native stops; worst case about 30 s (cache) plus one ping interval (30 s).

**Section 2 - Error & Rescue Map** (implementation-ready).
| METHOD/CODEPATH | WHAT CAN GO WRONG | EXCEPTION / STATUS | RESCUED? | RESCUE ACTION | USER SEES |
|---|---|---|---|---|---|
| Uploader.post | timeout | SocketTimeoutException | Y | backoff 3..30 s with jitter, JS path continues | nothing |
| Uploader.post | offline / DNS | UnknownHostException, IOException | Y | backoff, retry on network change, latest fix plus heartbeat after outage | nothing |
| Uploader.post | token expired | 401 AUTH_TOKEN_EXPIRED | Y | mark unhealthy, ask JS for a new token | nothing |
| Uploader.post | replaced device / bad token | 401 AUTH_SESSION_REPLACED, AUTH_TOKEN_INVALID | Y | stop, hand back to JS (no refresh loop) | nothing (JS path shows normal "signed in elsewhere") |
| Uploader.post | banned driver / ended session / switch off | 403, 409, 410 | Y | stop, hand back to JS | nothing |
| Uploader.post | bad body | 422 | Y | drop the item, log once | nothing |
| Uploader.post | rate limited / server error | 429, 5xx | Y | backoff and retry | nothing |
| Uploader.post | 200 with non-JSON body | JSON parse error | Y | treat as success of the HTTP call, ignore body | nothing |
| LocationSource | permission revoked | SecurityException | Y | stop pinger, JS tracking-health card reports it | existing permission card |
| LocationSource | provider disabled / no fix | none (no callback) | Y | heartbeat timer; JS fallback | existing "no signal" card |
| Ping route | Redis down (active-ride cache) | redis error | Y | falls through to DB query (same as `updateLocation`) | nothing |
| Ping route | DB timeout | pg error | Y | 5xx, native backs off | nothing |
| Token mint | JWT or config read error | exception | Y | no token minted, driver stays on JS | nothing |
| Bridge | module missing (old binary) | null native module | Y | `overlay`-style guard, JS path only | nothing |
Catch-all handlers are not used; the native layer maps status codes and a small set of IO exceptions explicitly. Logging: every non-200 logs what was attempted, status, error code, attempt count, driver id (server side), never the token. 0 GAPS.

**Section 3 - Security & threat model.** 4 findings.
| Threat | Likelihood | Impact | Mitigated? |
|---|---|---|---|
| Stolen ping token spoofs one driver's location | Low | Medium | Yes: scoped to location/heartbeat, tied to `onl` and `dsid`, 24 h, memory only, refused after offline or replacement; designed together with the fake-GPS check later |
| Token used as an access token | Low | High | Yes: no `role` claim, `authenticate()` rejects it |
| Native client floods the route | Low | Low | Yes: 6/min per driver plus the general limiter |
| Switch or setting tampered by a non-super-admin | Low | Medium | Yes: existing admin Config page role gate and audit log |
| No audit trail for token minting | Medium | Low | Accepted fix: log `ping token minted` (driver id, `onl`) and `native pinger stopped` (reason) lines |
Input validation: the route reuses `updateLocation` bounds (coordinates, heading, speed, clock-skew window); new settings are range-checked in `system-config-bounds.ts`. No new secrets (existing access secret). No new dependency (HttpURLConnection).

**Section 4 - Data flow and interaction edge cases.**
| Interaction | Edge case | Handled? | How |
|---|---|---|---|
| go online / offline quickly | start then stop races | Y | start only after JS tracking started; `stop()` idempotent; token wiped on stop |
| app foreground / background | repeated JS resync | Y | pinger unaffected; JS only refreshes the token |
| token refresh race | JS and native refresh together | Y | JS is the only refresher; native only asks |
| ride accepted mid-ping | location lands as breadcrumb | Y | `setRideActive` plus server ride guard (defence in depth) |
| setting flips to 0 | online drivers still hold a token | Y | 410 on the next ping, native stops |
| airplane mode flap | queue flood on reconnect | Y | no queue: latest fix plus heartbeat |
| device clock wrong | stale or future fix | Y | server clock-skew window in `updateLocation` |
| two writers | duplicate pings | Y | JS silenced only while healthy; server treats both as fixes; `writer` logged |
| old binary online | no native module | Y | stays on JS |
Async ordering (shared state: `healthy`): schedule native-success vs JS-poll: if the poll runs between a 401 and the stop, JS sees unhealthy and resumes (safe); if native recovers between polls, JS silences again at the next poll (a short double-write is harmless). Regression test: controlled pause points around the 401 handling.

**Section 5 - Code quality.** 2 findings: the acceptance rule exists twice (parity fixture, accepted); keep `PingPolicy` under 6 branches by splitting "choose message" from "schedule". No abstractions beyond the module.

**Section 6 - Test review.** Test diagram:
```
 NEW THING                      UNIT                 INTEGRATION                 ON DEVICE
 PingPolicy (accept rule)       Kotlin JVM + shared fixture, parity with locationPolicy.ts
 Uploader status map            Kotlin JVM (fake server)    -                      airplane flap
 healthy / handoff              JS unit (poll + event)      -                      kill-server test
 /sessions/ping (all codes)     -                    supertest, scratch DB       -
 ping token (claims, no role)   unit                 supertest                   -
 cohort function, settings      unit + bounds        admin save invalidates cache -
 classifier (4 cases)           unit (SQL/query test on scratch logs)             -
 copy by cause, re-prompt       unit                 -                           Xiaomi guide step
 long Doze, swipe, reboot       -                    -                           Xiaomi/Vivo + Realme/Samsung
```
2am-Friday test: cohort set to 0 while online -> next ping 410 -> JS resumes, no gap over 15 s. Hostile QA: replay an old token after logout (expect 409/401), send location during a ride (expect heartbeat only). Chaos: kill the API for 10 minutes (expect backoff, no flood on return). No LLM or prompt changes. Flakiness: timers are injected clocks in Kotlin and JS tests. 0 gaps.

**Section 7 - Performance.** About 100 drivers x 2 pings/min = 200 requests/min on a route that upserts one row (existing cost); active-ride lookup is cached; no N+1; no new indexes; no queue memory in the app; a second FusedLocation request shares the GPS hardware, battery to be measured on test phones; p99 expected like `/sessions/location`. 0 issues.

**Section 8 - Observability.** 2 gaps closed: the mint/stop log lines (above) and a saved Athena query pack: pauses by class and brand, native vs JS arm, ping status codes by hour, missed-match count. Alerts: ping 401/5xx above 5% of cohort pings for an hour (manual daily check until a named person exists, open decision 1). Runbook rows: "pinger unhealthy loop" -> set percent 0; "grace guard tripped" -> set grace to 60.

**Section 9 - Deployment & rollout.** No migration; new settings read with defaults when unset. Order: server (0a settings, ping route, token minting off) first, then the binary; old binaries ignore everything; new binary with the setting at 0 behaves like today. Deploy-time window: old and new server code both accept old clients. Rollback: set the setting to 0 or the previous server image; no data to undo. Post-deploy checklist: first 5 minutes ping route 404-free and 401 for bad tokens; first hour no change in pause rate; first day the 0a baseline. 3 risks flagged: cache TTL delay, disk space for the build, the unnamed daily reader.

**Section 10 - Long-term trajectory.** Reversibility 4/5. Debt: second copy of the acceptance rule (parity fixture), two writers during rollout (retire JS idle ping after full rollout), `OcarTracking` module must be kept in sync with Expo upgrades. The 1-year question: obvious if the plan and the one-page rollout note are kept. Platform: the ping token and `status()` bridge are what a later dedicated service and sensors would reuse.

**Section 11 - Design.** SKIPPED (no UI scope): the only user-visible change is one line of copy and a guide step.

**NOT in scope**
- Deferred to TODOS.md: adaptive per-driver tolerance (speculative; revisit if the 2-15 minute group stays large after 0a), admin per-driver health panel, remote config for intervals, automated daily Athena check with alert, sensor events (fake-GPS check first) with consent and legal review.
- Rejected: commercial tracking SDK (owner decided in-house), WorkManager heartbeat (15-minute floor), a second foreground service in the first release.

**What already exists:** `locationPolicy.ts` and `locationSync.ts` (acceptance rule, ack, backoff) reused as the spec; PR #401 reliability work (ack, HTTP fallback, heartbeat) on main; `updateLocation` / `driverHeartbeat` / `canResumeAfterSweep`; `isDriverSessionReplaced`; the Keep Ocar running guide and per-brand steps; `idle-paused.ts` push; PR #424 telemetry endpoint and events; admin System Config page and bounds; `BACKGROUND_MATCH_GRACE_SECONDS` matching path.

**Dream state delta:** this plan moves from "JS-delivered idle ping, fixed 90 s pause, no cause data" to "server tolerance that fits phones, honest driver messages, measured causes per brand/OS, and an off-by-default native pinger with a proven switch"; the 12-month ideal (one small native keep-alive owner, per-driver presence, sensor safety events) stays ahead and is explicitly not approved.

**Error & Rescue Registry:** 14 rows (section 2 table), 0 CRITICAL GAPS.

**Failure Modes Registry**
| CODEPATH | FAILURE MODE | RESCUED? | TEST? | USER SEES? | LOGGED? |
|---|---|---|---|---|---|
| Uploader | network loss | Y | Y (airplane flap) | nothing | Y |
| Uploader | token expiry / replaced | Y | Y | nothing | Y |
| Ping route | Redis or DB down | Y | Y (chaos) | nothing | Y |
| Cohort switch | stale cache after flip | Y (410 + 30 s TTL) | Y | nothing | Y |
| JS handoff | native stops silently | Y (15 s poll + event) | Y | nothing | Y |
| Process | killed by phone maker | N (not fixable in code) | measured by telemetry | existing "You're paused" push | Y (exit reasons) |
| Doze | network suspended for the pinger | Y (JS path + watchdog) | Y (long-Doze rule) | nothing | Y |
| Grace change | offers to unreachable drivers | Y (guard rule, auto-revert) | Y (proxy query) | rider may wait longer | Y |
The "killed by phone maker" row has RESCUED=N by nature; it is not silent (push nudge, telemetry) and is the stated reason for the go/no-go, so it is recorded as an accepted limit, not a critical gap. 0 CRITICAL GAPS.

**Diagrams produced:** system architecture, data flow, state machine (above); deployment sequence and rollback:
```
 deploy: server(settings+route, token off) -> verify 5 min -> binary (setting 0) -> 0a baseline 3 days -> go/no-go -> 10% soak 2 d -> 50% -> compare -> 100%
 rollback: percent 0 -> (<= 30 s cache) next ping 410 -> native stops -> JS path;  grace -> 60
```
**Stale diagram audit:** no ASCII diagrams exist in the touched files (`locationSync.ts`, `backgroundTask.ts`, `cleanup.worker.ts` carry only prose comments); none stale.

**CEO consensus table**
```
CEO DUAL VOICES - CONSENSUS TABLE:
  Dimension                             Claude(native)  Codex  Consensus
  1. Premises valid?                     partly          N/A    N/A
  2. Right problem to solve?             yes, over-built N/A    N/A
  3. Scope calibration correct?          too large       N/A    N/A
  4. Alternatives sufficiently explored? no (fixed: 1a) N/A    N/A
  5. Competitive/market risks covered?   low urgency     N/A    N/A
  6. 6-month trajectory sound?           risk: kills     N/A    N/A
Codex outside voice unavailable (model policy): all consensus cells N/A, no CONFIRMED.
```

**Implementation Tasks**
- [ ] **T1 (P1, human: ~1h / CC: ~10min)** - server - ship 0a settings (pause 300 s, grace setting 300 s, live-drivers-first ordering) with bounds and admin model - Surfaced by: Section 9 - Files: `api/src/lib/system-config-bounds.ts`, `apps/admin/lib/system-config-model.ts`, `api/src/modules/rides/rides.repository.ts`, `api/src/constants/limits.ts` - Verify: bounds tests, matching test with grace 300
- [ ] **T2 (P1, human: ~2h / CC: ~20min)** - server - ping token, `/sessions/ping`, status-code map, ride guard, rate limit, mint/stop log lines - Surfaced by: Sections 2, 3, 8 - Files: `api/src/lib/jwt.ts`, `api/src/middleware/auth.middleware.ts`, `api/src/modules/rides/*` - Verify: integration test per status code
- [ ] **T3 (P1, human: ~2d / CC: ~3h)** - app - Kotlin `OcarTracking` (LocationSource, PingPolicy, Uploader), bridge, JS silencing and handoff - Surfaced by: Sections 1, 4 - Files: `apps/driver-mobile/modules/` (new), `src/services/location/*` - Verify: JVM tests with shared fixture; on-device matrix
- [ ] **T4 (P2, human: ~2h / CC: ~15min)** - app - 0b copy, lock-in-recents guide step, settings re-prompt - Surfaced by: Section 4a - Files: `features/tracking-health/trackingHealth.ts`, `features/keep-running/steps.ts`, `api/src/modules/rides/idle-paused.ts` - Verify: copy-by-cause and trigger unit tests
- [ ] **T5 (P1, human: ~3h / CC: ~30min)** - ops - Athena query pack (classifier, arms, status codes, missed matches) and the go/no-go note template - Surfaced by: Sections 6, 8 - Files: `docs/superpowers/` (to be determined) - Verify: queries run on prod logs read-only
- [ ] **T6 (P2, human: ~1h / CC: ~10min)** - build - free 15 GB on the build drive (owner approves what to delete) and get the Xiaomi/Vivo phone - Surfaced by: Section 9 - Files: none - Verify: `df` shows 15 GB; phone listed by `adb devices`

**Completion Summary**
```
  +====================================================================+
  |            MEGA PLAN REVIEW - COMPLETION SUMMARY                   |
  +====================================================================+
  | Mode selected        | SELECTIVE EXPANSION                         |
  | System Audit         | builds on PR #401/#420, no clash; demand low|
  | Step 0               | in-process pinger, gate on process-alive    |
  | Section 1  (Arch)    | 3 issues found                              |
  | Section 2  (Errors)  | 14 error paths mapped, 0 GAPS               |
  | Section 3  (Security)| 4 issues found, 0 High severity             |
  | Section 4  (Data/UX) | 9 edge cases mapped, 0 unhandled            |
  | Section 5  (Quality) | 2 issues found                              |
  | Section 6  (Tests)   | Diagram produced, 0 gaps                    |
  | Section 7  (Perf)    | 0 issues found                              |
  | Section 8  (Observ)  | 2 gaps found (closed)                       |
  | Section 9  (Deploy)  | 3 risks flagged                             |
  | Section 10 (Future)  | Reversibility: 4/5, debt items: 3           |
  | Section 11 (Design)  | SKIPPED (no UI scope)                       |
  +--------------------------------------------------------------------+
  | NOT in scope         | written (7 items)                           |
  | What already exists  | written                                     |
  | Dream state delta    | written                                     |
  | Error/rescue registry| 14 rows, 0 CRITICAL GAPS                    |
  | Failure modes        | 8 total, 0 CRITICAL GAPS                    |
  | TODOS.md updates     | 5 items proposed (deferred)                 |
  | Scope proposals      | 7 proposed, 3 accepted (adaptive cut later) |
  | CEO plan             | written (ceo-plans/2026-11-30-...)          |
  | Outside voice        | codex unavailable; native completed         |
  | Lake Score           | 3/4 recommendations chose complete option   |
  | Diagrams produced    | 5 (architecture, data flow, state, deploy, rollback) |
  | Stale diagrams found | 0                                           |
  | Unresolved decisions | 1 (daily Athena reader)                     |
  | Reality rows         | 7/7 rows (PLAN_REALITY), 2 unverified       |
  +====================================================================+
```


### DX review (autoplan, DX POLISH)
Product type: API/Service plus an internal Kotlin-to-JS bridge and ops settings (an internal engineering surface). Mode: DX POLISH (autoplan override). Outside voice: Codex unavailable (model policy); native DX voice completed (no Critical findings, 3 High error-contract gaps, 1 High getting-started gap, about 12 Medium).

**Developer persona card**
- Who: the Ocar maintainer-operator (the owner plus an AI coding agent working in this repo) who builds, ships and turns the pinger on.
- Context: meets it when implementing the Kotlin module, running the on-device matrix, flipping the setting and reading Athena during rollout.
- Tolerance: a few minutes to enable it on their own phone; will not read the whole plan during a rollout.
- Expects: one setting to turn it on for one test driver, one log line to confirm, one setting to turn it off.

**Developer empathy narrative.** I have the new binary on my Xiaomi test phone, signed in as my own driver. I open Config > System Config and find five settings. I want my driver, and only mine, on the native pinger. The rule is `driverId mod 100 < percent`, so I would have to find a percent that happens to include my id, which also switches on other drivers. I turn it on anyway, go online, lock the screen, and wonder whether it works: there is no stated log line to grep and no `status()` example. Twenty minutes later I see a 401 in the logs and the plan does not say what the body contains or how to reproduce it. I switch it off by setting the percent to 0 and trust the 410, which is the one thing the plan explains well. (Predicted from the plan text, not observed; no runtime exists yet.)

**Competitive DX benchmark** (boundaries differ; times are labeled, not compared)
| Tool | Start -> result | Time + evidence | DX choice | Source |
|---|---|---|---|---|
| Transistorsoft background geolocation | install -> `ready(config)` -> `start()` -> first location in the app | unknown, not measured | config object with sane defaults, headless events, native upload queue | vendor docs read in the research file |
| Uber driver app keep-alive | not applicable to outsiders | unknown | one small keep-alive owner with a reference count | Uber engineering post, research file |
| This plan, as written | binary installed -> setting flipped -> first ping seen in logs | [estimated] about 20 min (cohort arithmetic, no runbook) | off by default, percent/brand/version switches, 410 remote kill | the plan |

**TTHW assessment.** Clock: persona above, from "binary with the pinger installed on my test phone" to "first ping visible in the server log"; the build itself is excluded. Current trajectory [estimated]: about 20 minutes. Target: Competitive (2-5 minutes), reached with the single-driver override, the runbook and the status example. Not measured.

**Magical moment specification.** Moment: a real phone pings from a locked screen and the log line appears on its own. Delivery vehicle (lowest effort, existing capability): the single-driver override setting plus a runbook entry "enable on your own phone" with the exact setting values, the log line to grep and the expected `status()` output.

**Developer journey map**
```
STAGE           | DEVELOPER DOES                         | FRICTION POINTS                         | STATUS
1. Discover     | reads the plan section 3 and 8         | section 8 repeats 3-6                   | ok (accepted block is the checklist)
2. Install      | builds binary, installs on test phone  | disk 11 GB vs 15 GB, Xiaomi phone       | preconditions listed in the plan
3. Hello World  | enables pinger for own driver          | modulo cohort cannot target one driver  | fixed (force/deny driver id lists)
4. Real Usage   | rollout ladder, daily Athena check     | no named reader, no query files         | query pack committed; reader open (owner)
5. Debug        | reads a 401/409/410 from logs          | no body shape, no request id            | fixed (problem+json, code enum, request id)
6. Upgrade      | next Expo upgrade, old binaries online | old binaries ignore the feature         | ok (410 and missing token keep JS)
```

**First-time developer confusion report**
```
Persona: maintainer-operator (with an agent). Attempting: enable the pinger on one test driver.
T+0:00  Opens Config > System Config, sees native_pinger_enabled/min_version/percent/brands_off.
T+0:30  Wants "only my driver": the cohort is driverId mod 100; no id list. (addressed: force/deny lists)
T+1:00  Goes online, locks screen. Which log line proves it? Not stated. (addressed: runbook with grep line)
T+3:00  Sees a 401: which code, what to do? Body shape unspecified. (addressed: problem+json + code enum)
T+3:30  Pinger "unhealthy" for hours: when does it give up? Undefined. (addressed: 10-minute backoff bound)
```

**DX consensus table**
```
DX DUAL VOICES - CONSENSUS TABLE:
  Dimension                           Claude  Codex  Consensus
  1. Getting started < 5 min?          no      N/A    N/A
  2. API/CLI naming guessable?         mostly  N/A    N/A
  3. Error messages actionable?        no      N/A    N/A
  4. Docs findable & complete?         partly  N/A    N/A
  5. Upgrade path safe?                yes     N/A    N/A
  6. Dev environment friction-free?    partly  N/A    N/A
Codex outside voice unavailable: all consensus cells N/A, never CONFIRMED.
```

**Error path matrix (agent-ready-v1)**
```
Path                          | Class   | what | fix  | recovery | code | context | trace | redaction | channel | Cap
ping route 401/403/409/410    | api     | gap  | gap  | gap      | pass | gap     | gap   | pass      | pass    | CAP6 (fixed in plan)
bridge: unhealthy, no end     | sdk     | pass | gap  | gap      | pass | pass    | N/A   | pass      | pass    | CAP6 (fixed in plan)
422 dropped item              | api     | gap  | N/A  | pass     | gap  | pass    | N/A   | pass      | gap     | gap (fixed in plan)
unexpected: native crash/kill | sdk     | pass | pass | pass     | pass | pass    | pass  | pass      | pass    | covered by ApplicationExitInfo (#424)
```
No CAP4 finding: no failure is signalled as success, no secret leak, no unsafe fix, no block on a terminal; the rollback (percent 0, in-band 410) is safe.

**DX Review Scorecard**
```
+====================================================================+
|              DX PLAN REVIEW - SCORECARD                             |
+====================================================================+
| Dimension            | Score  | Prior  | Trend  |
|----------------------|--------|--------|--------|
| Getting Started      | 6->8   | n/a    | first  |
| API/CLI/SDK          | 7->8   | n/a    | first  |
| Error Messages       | 5->8   | n/a    | first  |
| Documentation        | 6->8   | n/a    | first  |
| Upgrade Path         | 7->8   | n/a    | first  |
| Dev Environment      | 6->7   | n/a    | first  |
| Community            | N/A    | n/a    | internal repo, no external developers |
| DX Measurement       | 8->9   | n/a    | first  |
+--------------------------------------------------------------------+
| TTHW                 | ~20 -> 2-5 min [estimated, not measured]     |
| Competitive Rank     | Needs Work -> Competitive (after fixes)      |
| Magical Moment       | designed via override setting + runbook      |
| Product Type         | API/Service + internal bridge + ops settings |
| Mode                 | POLISH                                       |
| Overall DX           | 6.4 -> 8.0 (7 scored dimensions)             |
+====================================================================+
| DX PRINCIPLE COVERAGE                                               |
| Zero Friction      | covered after override setting                 |
| Learn by Doing     | covered after worked example in the runbook    |
| Fight Uncertainty  | covered after error contract                   |
| Opinionated + Escape Hatches | covered (off by default, 410 kill)   |
| Code in Context    | covered after worked example                   |
| Magical Moments    | covered                                        |
| Agents Are Users   | covered: typed codes, structured errors        |
+====================================================================+
```
The "after" scores assume the accepted requirements below are built; they are not measured.

**NOT in scope (DX):** external-developer docs or a public SDK (internal repo), a hosted playground, a codemod or migration guide (no breaking change; old binaries keep working), a feedback button in the app, per-driver opt-out UI beyond the setting.

**What already exists (DX):** the admin System Config page and bounds pattern; `docs/OPS_RUNBOOK.md` for runbook entries; `apps/driver-mobile/src/features/keep-running`; the RFC-9457-style error handler pattern in the API (to be confirmed in the Eng phase); PR #424 telemetry endpoint and log lines.

**DX Implementation Checklist**
```
[ ] Time to first visible ping on my own phone < 5 min (runbook + override), then measured once
[ ] Enabling is one setting for one driver (force list); disabling is one setting (percent 0 or deny list)
[ ] First run produces a meaningful log line (named in the runbook)
[ ] Every ping-route error is problem+json with a stable code, request id and retry_after on 429
[ ] status() has a typed shape; onPingerStopped carries a reason enum reused in the log line
[ ] The token never appears in logs, Crashlytics keys or status()
[ ] Worked example of ping request/response (200, 409) and the bridge call sequence
[ ] Athena query pack committed as files
[ ] Settings save rejection shows field, allowed range, current value
[ ] Timing constants live in one PingerConfig; local/staging http documented as a debug-only exception
```

**Implementation Tasks (DX)**
- [ ] **T1 (P1, human: ~2h / CC: ~15min)** - server - ping route returns problem+json with stable `code`, request id (body and header) and `retry_after`; code enum shared with Kotlin via a fixture; log lines carry the request id - Surfaced by: Pass 3 CAP6 - Files: `api/src/modules/rides/*`, `api/src/lib/errors.ts` - Verify: integration test asserts body shape for each code
- [ ] **T2 (P1, human: ~1h / CC: ~10min)** - server - `native_pinger_force_driver_ids` and `native_pinger_deny_driver_ids` settings (deny wins over force, force over the percent rule) with bounds and admin model - Surfaced by: Pass 1 - Files: `api/src/lib/system-config-bounds.ts`, `apps/admin/lib/system-config-model.ts` - Verify: cohort unit test
- [ ] **T3 (P1, human: ~2h / CC: ~20min)** - driver app - typed `status()` and `onPingerStopped(reason)`, 10-minute backoff bound, one token-refresh attempt per expiry, 422 logged with reason and counted, `PingerConfig`, token redaction - Surfaced by: Pass 2, 3 - Files: `apps/driver-mobile/modules/` - Verify: JVM and JS unit tests
- [ ] **T4 (P2, human: ~2h / CC: ~15min)** - docs - OPS_RUNBOOK entries: enable on your own phone, unhealthy-pinger loop, tripped grace guard, error-code anchors, worked ping example; commit the Athena query pack as files - Surfaced by: Pass 1, 4 - Files: `docs/OPS_RUNBOOK.md` - Verify: entries exist and the queries run read-only
- [ ] **T5 (P3, human: ~1h / CC: ~10min)** - driver app - debug-only http exception for local/staging servers via a build flag - Surfaced by: Pass 5/6 - Files: `apps/driver-mobile/app.json` (to be determined) - Verify: release build refuses http

<!-- autoplan-accepted:dx -->
- Single-driver cohort override: settings `native_pinger_force_driver_ids` and `native_pinger_deny_driver_ids` (deny > force > percent/version/brand rules), registered with bounds and in the admin model. Verify: cohort unit test covers all three orders.
- Ping-route error contract: problem+json body with a stable `code`, `request_id` in body and `X-Request-Id` header, `retry_after` on 429, one runbook anchor per code; the code enum shared with the native client through a fixture; `ping token minted` and `native pinger stopped` log lines carry the request id. Verify: integration test asserts the body for 401 (three codes), 403, 409, 410, 422, 429.
- Bridge contract: `status()` returns `{healthy, lastSuccessAgeS, lastErrorCode}`; `onPingerStopped` carries a `reason` enum reused in the log line; leaving backoff after 10 minutes of continuous failure emits `onPingerStopped(BACKOFF_TIMEOUT)` and JS continues alone until the next foreground resync; one token-refresh attempt per expiry, then stop; 422 dropped items are logged with the validation reason (never coordinates or tokens) and counted. Verify: JVM and JS unit tests for each path.
- Redaction: the ping token is never written to logs, Crashlytics keys, `status()` or telemetry; only `onl` and `dsid` are logged. Verify: a test greps the captured log lines of a scratch run for the token.
- Operator documentation in `docs/OPS_RUNBOOK.md`: "enable on your own phone" (setting values, log line to grep, expected `status()`), the unhealthy-pinger loop, the tripped grace guard, error-code anchors, one worked example (ping request with 200 and 409, and the `start` -> `updateToken` -> `stop` call sequence); the Athena query pack committed as files. Verify: entries and files exist; queries run read-only on prod logs.
- Admin settings: a rejected save shows the field, the allowed range and the current value. Verify: admin component test.
- Timing constants (idle fix 30 s, heartbeat timer 20 s, no-fix 45 s, timeouts 8 s, backoff 3-30 s, healthy window 60 s) live in one `PingerConfig`; http is allowed only in debug builds through a build flag, release builds refuse it. Verify: unit test and a release-build check.
<!-- /autoplan-accepted:dx -->

### Eng review (autoplan)
Scope challenge: scope accepted as-is (P2, never reduce). Work counted: about 14 proposed changed files (Kotlin module, config plugin entry, JS bridge, `rides.routes.ts`, `rides.service.ts`, `jwt.ts`, `system-config-bounds.ts`, admin model, runbook, tests) and 1 new module (`OcarTracking`) plus 1 new route: complexity gate tripped (8+ files), structure arrangement kept as originally proposed (the smaller arrangement would drop the shared acceptance fixture or the status contract, which are approved commitments). Outside voice: Codex unavailable (model policy); native ENG voice completed (no Critical, 3 High, 6 Medium, 6 Low/nits).

REALITY: premise-table pass 9 premises checked, unverified=2 (Android 16 job quota stays a hypothesis; ApplicationExitInfo history depth unmeasured) `api/src/lib/jwt.ts:30`
REALITY: already-done pass no commit on origin/main since 2026-11-30 touches driver modules or rides module; no `sessions/ping` route exists `api/src/modules/rides/rides.routes.ts:138-195`
REALITY: surface-check pass routes `/sessions/online`, `/sessions/current`, `/sessions/heartbeat`, `/sessions/pause` exist; `/sessions/ping` is new `api/src/modules/rides/rides.routes.ts:138`
REALITY: binding-decisions pass owner D1=B, D2=A, D3=fake-GPS kept; no overruled default reintroduced `plan accepted block`
REALITY: numbers pass pause counts 627/470/300 a day are [measured: prod logs 27-29 Nov, re-measure before gate] `docs/superpowers/specs/2026-11-30-native-driver-tracking-design.md:19`; 2,880 pings/day and 96 min wake lock are [estimated] `docs/superpowers/specs/2026-11-30-native-driver-tracking-design.md:62`
REALITY: deferred-asks pass no linked issue; owner asks covered (native pinger, telemetry, sensors deferred with reason) `plan section 3`
REALITY: pr-count pass one wave, two PRs expected: server (0a, ping route, settings) and driver binary (telemetry, 0b, pinger); extra PR costs one CI and review cycle but server must ship first `plan section 3`

**Dual voices.** Claude subagent completed (INPUT matched snapshot hash `ee8b586d...`); Codex unavailable.
```
ENG DUAL VOICES — CONSENSUS TABLE:
  Dimension                           Claude  Codex  Consensus
  1. Architecture sound?               yes*    N/A    N/A   (*bridge lifecycle and FGS liveness need guards)
  2. Test coverage sufficient?         no      N/A    N/A   (clock skew, refresh race, restart, boundary fixture)
  3. Perf risks + budget/bench named?  partly  N/A    N/A   (rate limit headroom, one cached lookup per ping)
  4. Security threats covered?         partly  N/A    N/A   (token separation, TLS, redirects)
  5. Error paths handled?              partly  N/A    N/A   (stale healthy flag, 429 flap)
  6. Deployment risk manageable?       yes     N/A    N/A   (one binary couples telemetry to pinger crash risk)
Codex outside voice unavailable: every consensus cell is N/A, never CONFIRMED.
```

**1. Architecture.**
```
 driver phone                                        Ocar API
 ┌───────────────────────────────┐   ping token    ┌─────────────────────────────┐
 │ JS app  (resync, status poll) │◄───────────────│ /sessions/online|current     │
 │   │ start/updateToken/stop    │                 │   (mint if in cohort)        │
 │   ▼                           │                 ├─────────────────────────────┤
 │ OcarTracking (Kotlin)         │  POST /sessions │ /sessions/ping (new)         │
 │  LocationSource─PingPolicy    │  /ping (https)  │  verify token, one cached    │
 │  Uploader (HttpURLConnection) │────────────────►│  lookup by dsid, ride guard, │
 │   ▲ FGS-alive check           │                 │  stale-fix guard, 10/min     │
 │ expo-location FGS (process)   │                 ├─────────────────────────────┤
 └───────────────────────────────┘                 │ updateLocation / heartbeat   │
        JS path stays as fallback                  │ cleanup sweep (300 s pause)  │
                                                   └─────────────────────────────┘
```
Design twice: shape B = a dedicated foreground service owning location and upload (rejected for now: second notification, larger blast radius; kept as "later"). Shape A (in-process under expo-location's service) hides policy, upload and backoff behind `start/updateToken/stop/status`, a small surface. Red flags: split ownership of the driver position while two writers exist (finding 4, fixed by a server-side stale-fix guard); hand-synced acceptance rule between Kotlin and `locationPolicy.ts` (already solved by the shared fixture); no other flag.
Findings:
- [CRITICAL-adjacent HIGH] (confidence: 8/10) plan section 6 classifier — a killed app reopened within 15 minutes counts as process-alive, and the gate and G1 both use that classifier. Fix: the GO gate uses exit-data events only; the proxy is reported separately; the primary rollout metric is total pauses per online driver-hour, native vs control (no classifier). Accepted (mechanical, P1/P5).
- [HIGH] (confidence: 7/10) `apps/driver-mobile/app.json:26-27` declares `FOREGROUND_SERVICE_LOCATION`, but the pinger would keep running if expo-location's service stops (timeout or dismissed notification) and report healthy. Fix: pinger checks the foreground service is alive and emits `onPingerStopped(FGS_DEAD)`; on-device matrix adds an Android 14 and an Android 15 phone. Accepted.
- [HIGH] (confidence: 7/10) `status()` polled every 15 s, JS silences its pings on a cached healthy flag. Fix: JS compares `lastSuccessAgeS` at poll time to a threshold (60 s) and resumes its own pings the moment a poll fails or is late. Accepted.
- [MEDIUM] (confidence: 9/10) `api/src/middleware/auth.middleware.ts:63`, `rateLimit.middleware.ts:85`, `websocket/socket.server.ts:118` all call `verifyAccessToken`, which does not check `role` (`lib/jwt.ts:30`). The existing pending-TOTP token (`jwt.ts:41-48`) relies on its missing `role` the same way, so the pattern has precedent. Fix: the ping token gets a distinct `aud: 'ocar-ping'`, a dedicated `verifyPingToken` that requires it, and tests that the socket handshake, the rate-limit key resolver and every `authenticate()` role path reject it. Accepted.
- [MEDIUM] (confidence: 7/10) two writers: `upsertDriverLocation` (`rides.repository.ts` near line 141) has no stale-fix guard. Fix: the upsert keeps the newer `recorded_at` (ignore an older fix); the ping body carries `recordedAt` (the existing `MAX_PING_CLOCK_SKEW_MS` window already handles a wrong device clock, `rides.service.ts:512-517`). Accepted.
- [MEDIUM] (confidence: 6/10) ping limiter 6 per minute is tight against the 30 s idle cadence plus a 20 s heartbeat timer and retry bursts. Fix: limit 12 per minute per driver; a 429 does not flip `healthy`, the pinger waits `retry_after`. Accepted.
- [MEDIUM] (confidence: 6/10) per-ping cost: replaced-session, banned and cohort checks. Fix: one cached lookup keyed by `dsid` (Redis, 30 s TTL, invalidated by the settings save and session replace). Accepted.
- [MEDIUM] (confidence: 6/10) cohort `driverId mod 100` is not stratified by brand and 30 drivers per arm is too small for a 30% effect. Fix: report by brand and compare within brand; the 100% step needs the 95% confidence interval of the rate ratio to exclude "no effect"; the minimum detectable effect is stated before each step. Accepted (replaces the driver-count rule; the 30-driver floor remains a minimum, not a significance test).
- [MEDIUM] (confidence: 7/10) one binary bundles telemetry, guidance and pinger: a pinger crash on init blocks the telemetry. Fix: native module load and `start` are wrapped so any native init error is caught, logged and leaves the JS path running. Accepted.
- Notes (no change): `idle_paused` push wording in old binaries (harmless); 410 rollback needs a reachable ping (JS already covers); "Android 16 job quota" stays labelled a hypothesis.

**2. Code quality.** No DRY problem in the plan: one cohort function shared by token minting and the ping route (single `isInPingCohort(driverId, version, brand)` in `api/src/modules/rides/`), one `PingerConfig` for timing, one code enum fixture shared by Kotlin and the server tests, one acceptance fixture shared by Kotlin and `locationPolicy.ts`. Hand-synced list risk: the error-code enum and the acceptance fixture are both derived from one JSON file each, so a mismatch fails a test. No issues beyond the accepted items above.

**3. Test review (test plan artifact written separately).**
```
CODE PATHS                                              USER FLOWS
[+] api ping route + cohort                              [+] driver goes online, locks screen
  ├── verifyPingToken (sig, exp, aud, purpose)             ├── [GAP][→E2E] ping reaches server, log line seen
  │    ├── [GAP] bad sig / expired / wrong aud              ├── [GAP] airplane-mode flap: backoff capped, jitter bounded
  │    └── [GAP] role-less token rejected by socket,        └── [GAP] reboot: token re-fetched via /sessions/current
  │              rateLimit key, authenticate()            [+] rollout
  ├── session replaced / banned / ended / disabled         ├── [GAP] percent 0 -> next ping 410 -> JS takes over
  │    └── [GAP] one test per status code (6)              └── [GAP] force/deny lists beat percent
  ├── ride guard (heartbeat only during a ride)          [+] ops
  ├── [GAP] stale-fix guard (older recordedAt ignored)     └── [GAP] settings rejection message in admin
  └── [GAP] limiter 12/min, 429 body has retry_after
[+] Kotlin PingPolicy / Uploader / status
  ├── [GAP] boundary fixture (80 m, 300 m, 120 s) shared with locationPolicy.ts
  ├── [GAP] token refresh race (updateToken mid-request), restart mid-request
  ├── [GAP] 10-minute BACKOFF_TIMEOUT, FGS_DEAD stop reason
  └── [GAP] no custom TrustManager, no redirect to http, token never logged
[+] JS handoff
  └── [GAP] poll-time lastSuccessAgeS rule; silence only while fresh
COVERAGE: 0/22 planned paths have tests yet (all new) | every GAP gets a test in the build; clock-skew case covered by the existing server window plus one new test
```
Value cards are in the test plan file. Tests made obsolete: none.

**4. Performance.** Hot path = ping route at about 400 drivers x 2-3 pings per minute (about 17 requests per second peak, [estimated]); budget: one Redis lookup and one upsert per ping, p95 under 50 ms server-side, checked by the existing request-duration histogram `http_request_duration_seconds` in the Athena/Grafana pack before the 50% step. No N+1: the three per-ping checks collapse into one cached lookup. Memory/battery: measured on the test phones before rollout (already in plan).

**NOT in scope (Eng):** dedicated foreground service, native ride trail with a durable queue, sensor events, rider background tracking, iOS, an admin health panel, certificate pinning (matching the existing no-trust-all rule is enough), FCM wake path.

**What already exists (Eng):** `verifyAccessToken`/`signPendingTotpToken` pattern (`api/src/lib/jwt.ts`), `isDriverSessionReplaced` (`auth.middleware.ts:40`), `updateLocation` with clock-skew window (`rides.service.ts:497-517`), `driver_idle_pause_seconds` bounds (`system-config-bounds.ts:54`), expo-location foreground service already declared (`app.json:26-27`), the keep-running guide, the shared settings cache and admin model, PR #424 telemetry.

**Failure modes registry**
```
Path                      | Failure                              | Test | Handling                    | Visible?        | Critical gap
ping route                | token leaks into a role check        | gap->test | aud + verifyPingToken  | 401             | no
two writers               | old JS fix overwrites newer native   | gap->test | stale-fix guard        | silent->fixed   | no
status handoff            | stale healthy, JS stays silent       | gap->test | poll-time age rule     | silent->fixed   | no
FGS dies, pinger alive    | reports healthy while unprotected    | gap->test | FGS_DEAD stop          | event+log       | no
limiter                   | 429 flap flips healthy               | gap->test | non-fatal 429          | log             | no
native init crash         | blocks telemetry and the app         | gap->test | guarded init           | log             | no
classifier                | proxy inflates process-alive         | unit | gate on exit data only         | report          | no
```
No critical gap remains once the accepted items are built.

**Worktree parallelization.** Lane A (server): settings bounds + cohort + token + ping route + stale guard (`api/`, `apps/admin/lib`). Lane B (driver binary): Kotlin module + JS bridge + guide copy (`apps/driver-mobile`). Lane C: runbook, Athena pack, TODOS (`docs/`). Lane B depends on the Lane A error-code fixture, so: build the fixture first, launch A + B, merge A first, then C. Phase 0a (server settings and grace) ships before any lane.

**Completion summary**
- Step 0: Scope Challenge — scope accepted as-is
- Reality rows: 7/7 emitted, 2 unverified premises
- Architecture Review: 9 issues found (all accepted into the plan)
- Code Quality Review: 0 issues found
- Test Review: diagram produced, 22 gaps identified (all new code)
- Performance Review: 1 issue found (per-ping lookup, accepted)
- NOT in scope: written; What already exists: written
- TODOS.md updates: 3 items proposed (brand-stratified analysis report; admin per-driver health panel; sensor consent review) written below
- Failure modes: 0 critical gaps flagged
- Unresolved decisions: 1 in this review (who reads the daily Athena output, owner)
- Outside voice: Codex unavailable (model policy); native ENG voice completed
- Parallelization: 3 lanes, 2 parallel / 1 sequential
- Lake Score: N/A (no scored questions; decisions auto-made by the autoplan principles)

**Implementation Tasks (Eng)**
- [ ] **T1 (P1, human: ~2h / CC: ~15min)** - server - ping token with `aud: 'ocar-ping'`, `verifyPingToken`, tests that socket handshake, rate-limit key and `authenticate()` reject it - Surfaced by: Architecture finding 6 - Files: `api/src/lib/jwt.ts`, `api/src/middleware/rateLimit.middleware.ts`, `api/src/websocket/socket.server.ts` - Verify: unit tests
- [ ] **T2 (P1, human: ~1h / CC: ~10min)** - server - stale-fix guard in `upsertDriverLocation`; one cached per-`dsid` lookup; limiter 12/min with non-fatal 429 - Surfaced by: findings 4, 5, 7 - Files: `api/src/modules/rides/rides.repository.ts`, `rides.service.ts`, `rides.routes.ts` - Verify: integration tests
- [ ] **T3 (P1, human: ~2h / CC: ~15min)** - rollout analysis - GO gate from exit-data events only, primary metric pauses per online driver-hour, brand-stratified comparison and confidence-interval promotion rule in the Athena pack - Surfaced by: findings 1, 8, 9 - Files: `docs/ops/` query pack - Verify: queries run read-only
- [ ] **T4 (P1, human: ~2h / CC: ~20min)** - driver app - FGS-alive check and `FGS_DEAD` stop, poll-time `lastSuccessAgeS` rule, guarded native init, no custom TrustManager and no http redirect, tests for refresh race, restart, boundary fixture - Surfaced by: findings 2, 3, 15, 13, 14 - Files: `apps/driver-mobile/modules/ocar-tracking/` - Verify: JVM + JS tests
- [ ] **T5 (P2, human: ~1h / CC: ~10min)** - on-device matrix - add an Android 14 and an Android 15 phone - Surfaced by: finding 2 - Verify: dated result note

<!-- autoplan-accepted:eng -->
- Classifier and metric: the GO gate counts only events classified from exit data; proxy-classified events are reported separately and never counted toward the gate; the primary rollout metric is total pauses per online driver-hour, native vs control; the classifier is for diagnosis. Verify: gate query unit-checked on a fixture of mixed events.
- Foreground-service liveness: the pinger checks that the expo-location foreground service is running and stops with `onPingerStopped(FGS_DEAD)` otherwise; the on-device matrix adds an Android 14 and an Android 15 phone. Verify: on-device stop of the service, one event, JS resumes.
- Handoff rule: JS reads `lastSuccessAgeS` at every poll and resumes its own pings at once when the poll fails, is late, or the age exceeds 60 s; it never trusts a cached flag. Verify: JS unit test with a stale and a missing poll.
- Ping-token separation: claim `aud: 'ocar-ping'`, a dedicated `verifyPingToken`, and tests that the socket handshake, the rate-limit key resolver and every `authenticate()` path reject it. Verify: those tests.
- Ordering: the ping body carries `recordedAt`; `upsertDriverLocation` ignores a fix older than the stored one; the existing clock-skew window stays. Verify: integration test with an older fix after a newer one.
- Limiter: 12 per minute per driver; a 429 does not mark the pinger unhealthy, it waits `retry_after`. Verify: unit test for the 429 path.
- One cached decision per ping keyed by `dsid` (replaced session, banned, cohort switch, online session), 30 s TTL, invalidated by the settings save and session replacement. Verify: integration test that a ping makes at most one cache read and no DB read on a hit.
- Cohort analysis: results are stratified by brand; the 100% step needs the 95% confidence interval of the pause-rate ratio (native vs control, within brand where sample allows) to exclude "no effect", with the minimum detectable effect stated before each step; 30 drivers per arm stays a floor, not a significance test. Verify: stated in the rollout note and the query pack.
- Guarded native init: loading the native module and calling `start` are wrapped so any native error is caught, logged as `native pinger stopped` with reason `INIT_ERROR`, and leaves the JS path and telemetry running. Verify: a test that forces the native module to throw and shows telemetry still sends.
- Transport: no custom TrustManager or HostnameVerifier, redirects disabled (`instanceFollowRedirects = false`), https only. Verify: JVM test on a redirect-to-http response.
- Extra tests: clock-skew (device clock wrong), `updateToken` during an in-flight request, process restart mid-request, airplane-mode flap (backoff cap and bounded jitter), boundary values 80 m, 300 m and 120 s in the shared fixture. Verify: tests exist and pass.
- Release note in the runbook: the staged Play rollout means old binaries also receive the new `idle_paused` push wording once the server deploys after publish; the wording stays valid without the new guide step. Verify: runbook line.
<!-- /autoplan-accepted:eng -->

### Decision Audit Trail
<!-- AUTONOMOUS DECISION LOG -->
| # | Phase | Decision | Classification | Principle | Rationale | Rejected |
|---|-------|----------|----------------|-----------|-----------|----------|
| 1 | CEO | Mode SELECTIVE EXPANSION | Mechanical | autoplan override | fixed by the pipeline | other modes |
| 2 | CEO | Phase 1 in-process, no second foreground service | Mechanical | P5 explicit | removes unspecified coupling to the JS position store and a double notification | dedicated service in Phase 1 |
| 3 | CEO | Gate counts process-alive pauses only | Taste | P1 completeness | a pinger cannot fix a dead process; the old gate could not be met honestly | all-pause gate |
| 4 | CEO | Server levers and telemetry first, go/no-go after ~1 week | Taste | P3 pragmatic | cheapest evidence before the largest build | start Phase 1 immediately |
| 5 | CEO | Accept adaptive tolerance, honest pause copy, settings re-check | Mechanical/Taste | P2 boil lakes | in blast radius, each < 1 day | defer |
| 6 | CEO | Defer admin panel, remote config, sensors | Mechanical | P3 | outside blast radius or not needed to test the hypothesis | accept now |
| 7 | CEO | Skip buy-vs-build | Mechanical | owner decision | in-house already decided | commercial SDK |
| 8 | CEO | Spec-review fixes: split phases 0a/0b/1a/1b, token lifecycle, cohort + statistics, grace setting with guard metrics, adaptive-tolerance data source, error contract, rate limit, Phases 2-3 collapsed to "not approved" | Mechanical | P1 completeness / P5 explicit | the first spec review (6/10) found these gaps and contradictions; each fix is inside the plan and needs no new scope | leave as drafted |
| 9 | CEO | Spec-review round 2 fixes: go/no-go numbers, ping-route contract (onl/dsid claims, 409/410 codes), healthy rule, adaptive-tolerance limits, abort thresholds, control definition, guard-metric windows, parity fixture, preconditions | Mechanical | P1 completeness / P5 explicit | review 2 (7/10) found undefined thresholds an implementer would have to ask about | leave undefined |
| 10 | CEO | Owner answers D1=B, D2=A, D3=fake-GPS: phases 1a/1b merged into one binary with the pinger off by default; go/no-go decides turn-on, not the build | User Challenge (owner decided) | owner direction | the owner wants it built now; the safety switch keeps the CEO concern covered | telemetry-first-then-build; everyone at once |
| 11 | CEO | Spec-review round 3 fixes: promotion rule and underpowered handling, grace guard when demand is low, native status-code mapping, existing guide reused, settings path and cache TTL, Crashlytics cohort keys, adaptive-tolerance purpose and turn-on rule, G1/gate wording, push-copy ordering, handoff poll interval, classifier direction, go/no-go count basis, cohort function, soak abort rules, adoption check, long-Doze pass rule | Mechanical | P1 completeness / P5 explicit | review 3 (7/10) listed gaps an implementer would have to stop and ask about | leave undefined |
| 12 | CEO | Independent CEO voice findings applied: grace 300 s first, adaptive tolerance cut (to TODOS), go/no-go measured on the post-0a residual with half the events from exit data, outcome metric and alternatives table added, token/fake-GPS co-design risk noted. Codex outside voice unavailable (custom model not accepted by policy). Kept despite the reviewer: pinger built now but off (owner D1), cohort ladder and brand off-list (taste, shown at the gate) | Taste | P3 pragmatic / P5 explicit | the voice found these cheaper or clearer; the owner decision D1 stands | build pinger only after telemetry; cut the ladder |
| 13 | DX | DX POLISH, persona = maintainer-operator; accepted: single-driver force/deny lists, ping-route problem+json with code/request id, typed bridge contract with 10-minute backoff bound, token redaction, runbook and committed query pack, admin rejection message, PingerConfig and debug-only http | Mechanical | P5 explicit / P1 completeness | the native DX voice found 3 High error-contract gaps and 1 High getting-started gap; fixes are inside the accepted scope | leave unspecified |
| 14 | DX | Codex DX voice unavailable (model policy); community pass scored N/A (internal repo) | Mechanical | P3 | no external developers; outside voice cannot run | score community 5 |
| 15 | Eng | Accepted 12 Eng items: exit-data-only gate and total-pause primary metric, FGS-alive stop, poll-time handoff rule, ping-token aud and verifier, stale-fix guard, limiter 12/min with non-fatal 429, one cached decision per ping, brand-stratified CI promotion rule, guarded native init, transport hardening, extra tests, release note | Mechanical | P1 completeness / P5 explicit | each item verified against code (jwt.ts:30, rides.service.ts:512-517, app.json:26-27) or a plan quote; all inside approved scope | defer to build time |
| 16 | Eng | Codex Eng voice unavailable (model policy); consensus table all N/A; structure arrangement kept as original | Mechanical | P3 | cannot run; smaller arrangement would drop approved commitments | invent a second voice |
