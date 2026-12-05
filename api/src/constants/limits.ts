export const OTP_LENGTH = 6
export const RIDE_OTP_LENGTH = 4
// 10 minutes: the approved SMS wording says "Valid for 10 minutes" (DLT template 193042), so a code must really live that long.
export const OTP_TTL_SECONDS = 600
export const OTP_MAX_ATTEMPTS = 10
export const OTP_LOCK_DURATION_MINUTES = 5
export const OTP_RATE_LIMIT_WINDOW_MINUTES = 5
export const OTP_RATE_LIMIT_MAX_REQUESTS = 10
// Ride OTP (4-digit, DB-stored) brute-force protection. Independent of the
// login-OTP limiter (OTP_MAX_ATTEMPTS) — only the attempt COUNTER lives in
// Redis; the OTP hash itself stays in rides.start_otp_hash/end_otp_hash.
export const RIDE_OTP_MAX_ATTEMPTS = 5
export const RIDE_OTP_LOCKOUT_SECONDS = 15 * 60

export const JWT_ACCESS_EXPIRY = '15m'
export const JWT_REFRESH_EXPIRY_USER = '30d'
export const JWT_REFRESH_EXPIRY_ADMIN = '24h'
export const REFRESH_TOKEN_BYTES = 32
export const BCRYPT_ROUNDS = 12

export const BROADCAST_WINDOW_SECONDS = 20
export const BROADCAST_MAX_DRIVERS = 5
export const BROADCAST_ROUND_MAX = 3
// Driver-to-pickup radius for ride requests. Client spec; TBC Monday.
// City = rental. Outstation = one_way + round_trip.
// Round 1 uses the base value; each later broadcast round adds BROADCAST_ROUND_STEP_METRES.
export const BROADCAST_ROUND_STEP_METRES = 1_000
export function maxPickupRadiusMetres(
  rideType: string, categorySlug: string | null, tripHours?: number, round = 1, tripMode: 'standard' | 'city' = 'standard',
): number {
  return baseRadiusMetres(rideType, categorySlug, tripHours, tripMode) + (Math.max(round, 1) - 1) * BROADCAST_ROUND_STEP_METRES
}
function baseRadiusMetres(rideType: string, categorySlug: string | null, tripHours: number | undefined, tripMode: 'standard' | 'city'): number {
  // A city ride is a short in-city hop: it searches the same radius as a short rental (owner decision), not the 10 km of an intercity one-way.
  if (tripMode === 'city' && rideType === 'one_way') return categorySlug === 'auto_rickshaw' ? 2_000 : 2_500
  if (rideType !== 'rental') return 10_000
  if (tripHours !== undefined && tripHours > 2) return 4_000
  return categorySlug === 'auto_rickshaw' ? 2_000 : 2_500
}
// A driver whose tab backgrounded (pauseAvailability, is_available=false,
// ds.status stays 'online') within this many seconds is still matched into
// broadcasts and push-notified immediately, rather than being invisible
// until they reopen the app on their own.
export const BACKGROUND_MATCH_GRACE_SECONDS = 60
// Longer per-assignment response window for a backgrounded match than a live
// one — realistic time to notice a push, tap it, and let the app reconnect.
export const BACKGROUND_ACCEPT_WINDOW_SECONDS = 45
// Dispatch phase 1 rides: a ride-request push cannot be delivered after its 30 s time-to-live, so a longer window only keeps a driver
// "holding" an offer nothing can reach.
export const BACKGROUND_ACCEPT_WINDOW_PHASE1_SECONDS = 30
// Open offers one ride may have at once across rounds (twice a round's maximum), so backfilling around still-open offers cannot grow it.
export const BROADCAST_MAX_LIVE_OFFERS = BROADCAST_MAX_DRIVERS * 2
/** Dispatch experiment (variant 2): the nearest N drivers get a round-1 offer this long before the rest. */
export const HEAD_START_COUNT = 2
export const HEAD_START_MS = 2_500
// Admin manual-assign: longer than a broadcast ping since the driver was
// deliberately picked and deserves a beat to check the trip before responding.
export const MANUAL_ASSIGN_REQUEST_TIMEOUT_SECONDS = 30
// How long a force-assigned (no accept step) driver has to show GPS activity
// before the ride auto-reverts to unassigned and flags the admin.
export const FORCE_ASSIGN_GRACE_MINUTES = 4
/** How long an assigned ride may go unanswered before ops are told (see assignment.service.ts). */
export const ASSIGNMENT_UNSEEN_ALERT_MINUTES = 2

export const GPS_FLUSH_INTERVAL_SECONDS = 30
export const GPS_ACCURACY_THRESHOLD_METRES = 50
export const GPS_TRAIL_RETENTION_DAYS = 90
export const SPEED_LIMIT_CITY_KMPH = 50
export const SPEED_LIMIT_HIGHWAY_KMPH = 70

export const DRIVER_MIN_WALLET_BALANCE = 500
// First driver app build whose active-ride card shows the server's cash_due (and the rider-offer note).
// Cash discounts must not be switched on until app_update_driver_android_min is at least this (Task 11 guard);
// an older build would tell the driver to collect the undiscounted fare.
export const CASH_DUE_MIN_DRIVER_VERSION = '1.2.0'
export const CASHBACK_RIDE_PERCENT = 0.05
export const CASHBACK_EXPIRY_DAYS = 30
export const REFERRAL_REFERRER_BONUS = 100
export const REFERRAL_REFEREE_BONUS = 50
export const REFERRAL_UNLOCK_AFTER_RIDES = 1

export const GEOCODE_CACHE_TTL_DAYS = 90
// notification_logs retention — read items are no longer actionable quickly,
// unread ones are kept longer in case the owner hasn't opened the app yet.
export const NOTIFICATION_READ_RETENTION_DAYS = 30
export const NOTIFICATION_UNREAD_RETENTION_DAYS = 90
// Backstop under whatever cadence callers refetch at (e.g. driver nav polling) —
// see docs/MAP_NAVIGATION_AUDIT_AND_PROPOSAL.md Phase 1 item 3 cost math.
export const ROUTE_CACHE_TTL_SECONDS = 90

// Shadow ETA (migration 136, docs/superpowers/plans/2026-11-10-google-maps-cost.md phase B).
// How long a ride leg's route is kept for the comparison: longer than any single leg, short enough to vanish the same day.
export const ETA_SHADOW_LEG_TTL_SECONDS = 6 * 60 * 60
// At most one 'ours' sample per ride this often, and one 'google' sample per ride this often.
export const ETA_SHADOW_SAMPLE_MS = 30_000
export const ETA_SHADOW_GOOGLE_SAMPLE_MS = 20_000
// A rider's route request counts as being for the stored leg when its destination is this close to the leg's destination.
export const ETA_SHADOW_DEST_MATCH_M = 150
export const ETA_SHADOW_RETENTION_DAYS = 90
// A rider's active ride id, cached briefly because it is asked on every tracking refresh.
export const ACTIVE_RIDE_USER_CACHE_SEC = 10
// Driver turn-by-turn reroute tuning (apps/driver/src/lib/useTurnByTurn.ts mirrors
// these locally — the driver app can't import server constants — keep both in sync).
export const OFF_ROUTE_THRESHOLD_METRES = 40
export const OFF_ROUTE_CONSECUTIVE_FIXES = 2
export const REROUTE_COOLDOWN_SECONDS = 12
// Voice-announce distance-before-maneuver policy (Google doesn't supply this timing
// metadata — see docs/MAP_NAVIGATION_AUDIT_AND_PROPOSAL.md §4 provider decision).
export const MANEUVER_ANNOUNCE_FAR_METRES = 300
export const MANEUVER_ANNOUNCE_NEAR_METRES = 100
// Ceiling stays readable on a 360px route card and matches the majors' cap
// (Uber tops out at 2 extra stops) — see docs/MULTI_STOP_PLAN.md §2.1.
export const MAX_STOPS_PER_RIDE = 3
export const STOP_DUPLICATE_RADIUS_METRES = 100
// Free wait window per stop before metered wait kicks in (one-way only — an
// intercity stop is an errand, so 10 min, not the 3-min city-handoff cap).
// Beyond this, wait is billed at the rate card's rate_per_min. See docs research.
export const STOP_FREE_WAIT_MINUTES = 10
export const ADVANCE_BOOKING_DISPATCH_BUFFER_MINUTES = 15
export const MIN_ADVANCE_BOOKING_MINUTES = 60
export const MAX_ADVANCE_BOOKING_DAYS = 7
export const MAX_CONCURRENT_SCHEDULED_BOOKINGS = 3
// Post-booking pickup-pin edit ("Uber grey circle" pattern) — bounded so the
// distance delta never crosses a fare rate bucket, meaning no fare recompute
// is needed. Enforced server-side via distanceMetres, same helper as the
// stop-duplicate check above — never trust a client-only radius.
export const PICKUP_EDIT_RADIUS_METRES = 150
export const RETURN_CAB_MATCH_RADIUS_METRES = 2000
// Khorda/Bhubaneswar/Cuttack share one boundary box (see 055_merge_khorda_bbsr_ctc_boundary.sql)
// so a genuine Bhubaneswar<->Cuttack intercity trip can still land inside it. Only block
// one_way/round_trip as "book a City Ride instead" when the trip is actually short.
export const IN_CITY_MAX_TRIP_DISTANCE_METRES = 15_000
// A one-way or round trip whose pickup and drop are closer than this is the same place, not a trip.
export const MIN_TRIP_DISTANCE_METRES = 100

// A one-way ride is billed on the km and minutes actually driven, but never more than this far above or below the
// estimate the rider was shown (which already follows stops added or skipped). Outside the band the fare is held at
// the edge and the ride is flagged for ops, so one bad GPS trail cannot overcharge a rider or underpay a driver.
export const ONE_WAY_FARE_BAND_OVER  = 0.25
export const ONE_WAY_FARE_BAND_UNDER = 0.25
// GPS trail gaps (phone offline, app killed, tunnel). Up to GPS_GAP_SECONDS between pings is just a straight line (about 2% error
// at this size). Longer silence WITH movement of GPS_GAP_MIN_METRES or more is a real gap: the biggest GPS_MAX_ROUTED_GAPS are filled
// with a route between the two fixes, the rest with straight line x a road factor. If the real gaps add up to more than
// GPS_MAX_SILENT_SHARE of the ride, the trail is not trusted and the estimate stands. Silence without movement is a car waiting
// (the driver app only pings after 5 m of movement), never a gap.
export const GPS_GAP_SECONDS = 120
export const GPS_GAP_MIN_METRES = 300
export const GPS_MAX_ROUTED_GAPS = 5
export const GPS_MAX_SILENT_SHARE = 0.2

// Rental overage is billed in full: every km and minute beyond the package is charged at the package's
// extra_per_km / extra_per_min. The 2 km / 5 min tolerance (RENTAL_FIT_GRACE_* in the apps' recommendPackage)
// only decides which package is the best fit; it is never a free allowance.
// GPS distance implying a higher average speed than this over the WHOLE trip (waits and
// stops included) is treated as noise (ST_Length over a jumpy trail) — km overage is
// skipped and the ride is flagged. City rentals rarely average anywhere near this.
export const RENTAL_MAX_PLAUSIBLE_AVG_KMH = 60

// City boundary editor (admin) — see docs/superpowers/specs/2026-09-25-admin-city-boundary-editor-plan.md
export const CITY_BOUNDARY_MAX_VERTICES = 10_000
export const CITY_BOUNDARY_MIN_AREA_KM2 = 0.5
export const CITY_BOUNDARY_MAX_AREA_KM2 = 5_000

export const PAGINATION_DEFAULT_LIMIT = 20
export const PAGINATION_MAX_LIMIT = 100

// How long a ride can sit in a non-terminal status before it's treated as
// orphaned (broadcast job died, driver app crashed mid-flow, etc.) — both
// for excluding it from "is this user's active ride" lookups and for the
// cleanup sweep that actually force-resolves it. Gated on updated_at, not
// requested_at, so advance-booking dispatch (which bumps updated_at when it
// flips 'scheduled' -> 'requested') is never mistaken for stale.
export const STALE_REQUESTED_MINUTES = 20
/** Dispatch watchdog (variant >= 1 rides): rounds end by ~50 s and the longest offer window is 30 s, so past this with no live offer the dispatch is lost. */
export const DISPATCH_WATCHDOG_SECONDS = 120
export const STALE_ACCEPTED_HOURS = 3
export const STALE_DRIVER_ARRIVED_HOURS = 1
export const STALE_IN_PROGRESS_CEILING_HOURS = 12

// Idle "online" (not on_trip) driver whose GPS ping has gone stale — see
// cleanup.worker.ts's idle-heartbeat sweep. Two tiers: pull from the matching
// pool fast (cheap, reversible — a driver's tab backgrounding is the primary,
// client-reported path, this is only the backstop for a real crash/OS-kill),
// end the session only after a much longer silence.
export const IDLE_HEARTBEAT_PAUSE_SECONDS = 90
/** Defaults; the live values are the admin settings driver_idle_pause_seconds / driver_idle_offline_minutes (see system-config-bounds.ts). */
export const IDLE_HEARTBEAT_OFFLINE_MINUTES = 60
/** A driver whose last position is older than this is paused even if their app still heartbeats or is connected: matching ranks by that
 *  position, so it must not be arbitrarily old. */
export const POSITION_MAX_AGE_SECONDS = 10 * 60
/** Hard ceiling: a driver with no usable position for this long has their session ended even if the app still heartbeats or is connected
 *  (a dead GPS or a phone left on is not a driver who can take a ride). */
export const SESSION_POSITION_HARD_LIMIT_SECONDS = 3 * 60 * 60
export const HEARTBEAT_TTL_SECONDS = 15 * 60
export const HEARTBEAT_MIN_INTERVAL_SECONDS = 5

export const RATE_CARD_CACHE_TTL_SECONDS = 3600 // 1h — money-affecting, short backstop TTL
export const CONFIG_CACHE_TTL_SECONDS = 30 // kill switches — bounds worst-case staleness only; a real flip is invalidated immediately
export const STRUCTURAL_CACHE_TTL_SECONDS = 21600 // 6h — structural, changes are rare and deliberate
export const NOTIFICATION_TEMPLATE_CACHE_TTL_SECONDS = 900 // 15min — edited via admin UI, keep the feedback loop tight

// Round-trip booked window (pricing_version 2, bookings up to 24h): time past the booked
// hours is free for this long, then billed per minute at hour_rate / 60. Same value as the
// rental grace by design; clients receive it as `overtimeGraceMin` rather than hardcoding it.
export const ROUND_TRIP_OVERTIME_GRACE_MIN = 5
// Overtime beyond this many billed minutes is still billed in full but flagged for ops review.
export const ROUND_TRIP_OVERTIME_REVIEW_MIN = 60
// Longest booking priced per hour; above this the per-day package applies (unchanged).
export const ROUND_TRIP_HOURLY_MAX_HOURS = 24

// Offers: how long the active-offer list and a looked-up code are cached (admin writes invalidate them).
export const OFFERS_CACHE_TTL_SECONDS = 30

// Admin broadcasts (push + in-app announcements). A person gets at most this many broadcasts in any rolling 24 hours, so a few
// well-meant sends in a row never turn into spam. Sends aimed at specific phone numbers (tests, one-off reminders) are exempt.
export const BROADCAST_DAILY_CAP_PER_PERSON = 2
// A registered phone counts as reachable if it has been seen this recently (FCM treats a registration as stale after a month).
export const PUSH_TOKEN_FRESH_DAYS = 30
// Recipients are notified in groups of this size, with a short pause between groups, so one broadcast never floods the database or
// the push queue (FCM's own guidance is to ramp up rather than spike).
// One database round trip and one Firebase call per group; 500 is Firebase's limit for one call.
export const BROADCAST_CHUNK_SIZE = 500
// Pause between groups, so a big send ramps up smoothly instead of spiking (Firebase: ramp over minutes, never burst).
export const BROADCAST_CHUNK_PAUSE_MS = 250
// A group whose Firebase call hit trouble that a retry could fix is retried this many times in total, pausing longer each time.
export const BROADCAST_PUSH_ATTEMPTS = 3
export const BROADCAST_PUSH_RETRY_PAUSE_MS = 2000
// A broadcast job is tried this many times (a retry only notifies people not yet notified).
export const BROADCAST_JOB_ATTEMPTS = 3

// Waiting at the pickup counts only from the moment the driver is really there: the later of their "arrived" tap and the first
// recorded position within this distance of the pickup, so tapping "arrived" from far away cannot start the meter. For an advance booking
// it also cannot start before the pickup time the rider booked (lib/pickup-wait-floor.ts): a driver who is early has not made anyone wait.
export const PICKUP_WAIT_RADIUS_METRES = 150

// ── Reserved advance bookings (modules/rides/reservation.service.ts) ──
// Kept here, not in the service, because SQL strings in other modules are built from them when the module loads.
/** A far-off driver's booking goes live no earlier than this long before the pickup. */
export const GO_LIVE_MAX_LEAD_MIN = 90
/** The driver is nudged to set off this long before the latest moment they could still reach the pickup on time. */
export const HEAD_OUT_BUFFER_MIN = 10
/** Turns "distance to the pickup" into minutes for the fit and lead checks; deliberately slow so they err on the safe side. */
export const RESERVATION_PICKUP_SPEED_KMH = 25
/** A driver's last position only counts for drive-time maths when it is this recent; an older one (offline overnight) is ignored. */
export const DRIVER_POSITION_FRESH_MIN = 10

/** Most seats a vehicle category may have (a large traveller van is 17; this leaves room for a minibus). The driver vehicle step and the admin category form share it, so the admin can never save a category the driver step then refuses. */
export const VEHICLE_SEATS_MAX = 60
/** Most luggage bags a vehicle category may have. */
export const VEHICLE_LUGGAGE_MAX = 50
