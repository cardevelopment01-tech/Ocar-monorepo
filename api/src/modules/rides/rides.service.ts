import { pool } from '@/db/client'
import type { PoolClient } from 'pg'
import { httpError, createHttpError } from '@/lib/errors'
import { AppErrors } from '@/constants/errors'
import { requirePersonName, cleanPersonName } from '@/lib/person-name'
import { client as redis } from '@/db/redis'
import { withTimeout } from '@/lib/with-timeout'
import { startOtpKey, endOtpKey, activeRideByDriverKey, rideAckKey, driverHeartbeatKey, driverHeartbeatThrottleKey, driverSweepPausedKey, pingOnlineSessionKey } from '@/constants/redis-keys'
import { getPresignedUrl } from '@/lib/storage'
import crypto from 'crypto'
import { config } from '@/config'
import { getConfigValue } from '@/lib/system-config'
import { assertCityRideAllowed, cityStopLimitError, parseCityStopLimit, parseTripMode, stopLimitFor } from './city-ride'
import { startAssignment } from './assignment.service'
import * as repo from './rides.repository'
import { storeShadowLeg, recordShadowPing } from './eta-shadow'
import { getTodayStatus } from '@/modules/drivers/driver-verification.repository'
import { getBlockingChallenge } from '@/modules/drivers/driver-verification.service'
import { maybeOpenSpotCheck } from '@/modules/drivers/spot-check.engine'
import { findDocIssues, summarizeDocIssues } from '@/modules/drivers/doc-issues'
import { hasApprovedRequiredDocs } from '@/modules/drivers/drivers.repository'
import { getFareEstimate, clampTripHours } from '@/modules/pricing/pricing.service'
import { resolveForBooking, type AppliedOffer, type PreviewInput } from '@/modules/offers/offers.service'
import { finaliseDiscount, onRideCancelled, payableForRide, payableOf, releaseForRide, settleOfferOnPayment } from '@/modules/offers/settlement'
import { driverFare } from '@/modules/offers/driver-fare'
import { normalizeCode, reserveRedemption } from '@/modules/offers/offers.repository'
import type { FareEstimateRequest } from '@/modules/pricing/pricing.types'
import { queues, QUEUE_NAMES } from '@/jobs/queues'
import { expireRideRequests } from '@/modules/rides/request-expiry'
import { tellBooked, tellNoDrivers, keepSearchingAdvance, broadcastDataFor, redispatchAfterDriverCancel } from '@/modules/rides/advance.service'
import { getAdvancePolicy, lateCancelFee, lateCancelSummary } from '@/lib/advance-policy'
import { advanceBookingEventsTotal } from '@/observability/metrics'
import { pickupWaitFloor } from '@/lib/pickup-wait-floor'
import { reservationClash, lateReleaseCounts, reserveDriver, confirmReservation } from '@/modules/rides/reservation.service'
import { fmtClock } from '@/lib/ist-format'
import { enqueueBreadcrumb, flushBreadcrumbs } from '@/lib/gps-buffer'
import { socketEvents } from '@/websocket/socket.server'
import { publishNearbyCar } from '@/websocket/nearby-bus'
import { generateOtp, hashOtp, deriveRideEndOtp, checkRideOtpAttempts, clearRideOtpAttempts } from '@/lib/otp'
import {
  RIDE_OTP_LENGTH,
  ADVANCE_BOOKING_DISPATCH_BUFFER_MINUTES,
  MIN_ADVANCE_BOOKING_MINUTES,
  MAX_ADVANCE_BOOKING_DAYS,
  MAX_CONCURRENT_SCHEDULED_BOOKINGS,
  IN_CITY_MAX_TRIP_DISTANCE_METRES,
  MIN_TRIP_DISTANCE_METRES,
  MANUAL_ASSIGN_REQUEST_TIMEOUT_SECONDS,
  FORCE_ASSIGN_GRACE_MINUTES,
  HEARTBEAT_TTL_SECONDS,
  HEARTBEAT_MIN_INTERVAL_SECONDS,
  POSITION_MAX_AGE_SECONDS,
} from '@/constants/limits'
import type { BroadcastJobData } from '@/jobs/processors/broadcast.processor'
import type { BillingMode, BookingRequest, Ride, RideCore, StopInput } from './rides.types'
import {
  createPaymentRecord,
  deductCommission,
  creditCashback,
  confirmRidePayment,
  payFromUserWallet,
  createRidePaymentOrder,
  getDriverWallet,
  getMinWalletBalance,
} from '@/modules/payments/payments.service'
import { notifyRidePaymentFailed, notifyAllAdmins, notifyOwner, assignedRideChannel, notifyDriverLowWalletBalance, notifyRideEvent, sendRideRequestGonePush } from '@/modules/notifications/notifications.service'
import { consumePackageBalance } from '@/modules/packages/packages.service'
import { renderTemplate } from '@/modules/notifications/templates.service'
import { tripWindowFields, withTripWindow } from '@/lib/trip-window'
import { nightAllowanceFor } from '@/lib/night-allowance'
import { calculateFare, isHourlyRoundTrip, pickupWaitCharge, settleRentalFare, settleRoundTripOvertime } from '@/lib/fare'
import { classifyTrip, findNearestCity, getRoute, snapTrailToRoads } from '@/modules/geo/geo.service'
import { insertGpsTracks } from '@/modules/geo/geo.repository'
import {
  MAX_STOPS_PER_RIDE, STOP_DUPLICATE_RADIUS_METRES, STOP_FREE_WAIT_MINUTES,
  RENTAL_MAX_PLAUSIBLE_AVG_KMH,
  ONE_WAY_FARE_BAND_OVER, ONE_WAY_FARE_BAND_UNDER,
  GPS_GAP_SECONDS, GPS_GAP_MIN_METRES, GPS_MAX_ROUTED_GAPS, GPS_MAX_SILENT_SHARE, PICKUP_WAIT_RADIUS_METRES,
  PICKUP_EDIT_RADIUS_METRES,
} from '@/constants/limits'
import { logger } from '@/lib/logger'
import * as callMasking from '@/modules/call-masking/call-masking.service'

const log = logger.child({ module: 'rides-service' })

// Share of a collected cancellation fee that compensates the assigned driver for
// the wasted trip toward the rider. ponytail: flat constant; promote to
// system_config only if ops needs to tune it without a deploy.
const DRIVER_COMPENSATION_SHARE = 0.7

// Logs the routing engine's predicted ETA at the start of a leg (see
// docs/PRODUCTION_NAVIGATION_SYSTEM_PLAN.md Phase 4) — instrumentation only,
// never allowed to affect the ride status transition it's attached to.
async function logEtaSnapshot(
  rideId: bigint,
  leg: 'to_pickup' | 'to_destination',
  originLat: number,
  originLng: number,
  destLat: number,
  destLng: number,
): Promise<void> {
  try {
    const route = await getRoute(originLat, originLng, destLat, destLng, { trafficAware: true, caller: 'eta_snapshot' })
    const predicted = route.trafficDurationMin ?? route.durationMin
    await repo.insertEtaSnapshot(rideId, leg, predicted)
    // Shadow ETA (phase B): keep this same route for the comparison. Off unless eta_shadow_enabled; never throws.
    await storeShadowLeg(rideId.toString(), leg, route, { lat: destLat, lng: destLng })
  } catch { /* best-effort instrumentation only */ }
}

// Straight-line distance in metres — used only for the ~100m duplicate-stop
// guard, not for fare or routing (those use the client-supplied distanceKm).
function distanceMetres(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6_371_000
  const dLat = (lat2 - lat1) * Math.PI / 180
  const dLng = (lng2 - lng1) * Math.PI / 180
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2
  return R * 2 * Math.asin(Math.sqrt(a))
}

const INDIAN_PHONE_RE = /^\+91[6-9]\d{9}$/

function validateRider(data: BookingRequest): void {
  if (data.riderName === undefined && data.riderPhone === undefined) return
  if (!data.riderName?.trim()) {
    throw Object.assign(new Error('Rider name is required and must be under 50 characters'), { httpStatus: 422 })
  }
  requirePersonName(data.riderName, { min: 1, max: 50 }) // the name is shown to the driver, so it gets the same rules
  if (!data.riderPhone || !INDIAN_PHONE_RE.test(data.riderPhone)) {
    throw Object.assign(new Error('Rider phone must be a valid Indian mobile number (+91XXXXXXXXXX)'), { httpStatus: 422 })
  }
}

/**
 * The most stops a ride may carry: a city ride has its own limit (system_config city_ride_max_stops, default 2), every other ride the global one.
 * The booking check, the add-stop check and the `max_stops` the apps read from GET /rides/:id all come from here, so they cannot disagree.
 */
export async function maxStopsFor(tripMode: 'standard' | 'city' | null | undefined): Promise<number> {
  if (tripMode !== 'city') return MAX_STOPS_PER_RIDE
  return stopLimitFor('city', parseCityStopLimit(await getConfigValue('city_ride_max_stops', ''), MAX_STOPS_PER_RIDE), MAX_STOPS_PER_RIDE)
}

function validateStops(data: BookingRequest): void {
  if (!data.stops || data.stops.length === 0) return
  if (data.rideType !== 'round_trip' && data.rideType !== 'rental' && data.rideType !== 'one_way') {
    throw Object.assign(new Error('Stops are not supported for this ride type'), { httpStatus: 422 })
  }
  if (data.stops.length > MAX_STOPS_PER_RIDE) {
    throw Object.assign(new Error(`A ride can have at most ${MAX_STOPS_PER_RIDE} stops`), { httpStatus: 422 })
  }
  const anchors: Array<{ lat: number; lng: number }> = [{ lat: data.originLat, lng: data.originLng }]
  if (data.destinationLat !== undefined && data.destinationLng !== undefined) {
    anchors.push({ lat: data.destinationLat, lng: data.destinationLng })
  }
  for (let i = 0; i < data.stops.length; i++) {
    const stop = data.stops[i]!
    const others = [...anchors, ...data.stops.slice(0, i)]
    for (const other of others) {
      if (distanceMetres(stop.lat, stop.lng, other.lat, other.lng) < STOP_DUPLICATE_RADIUS_METRES) {
        throw Object.assign(
          new Error(`Stop ${i + 1} is too close to another point in this trip`),
          { httpStatus: 422 }
        )
      }
    }
  }
}

// A city ride and a rental stay inside the pickup city, so their stops must too. Only an intercity trip may stop elsewhere.
// A pickup outside every city boundary can't be judged, so it is let through (same as booking).
async function assertStopsInPickupCity(origin: { lat: number; lng: number }, stops: Array<{ lat: number; lng: number }>): Promise<void> {
  if (stops.length === 0) return
  if ((await classifyTrip(origin.lat, origin.lng, origin.lat, origin.lng)).scope !== 'in_city') return
  for (const s of stops) {
    if ((await classifyTrip(origin.lat, origin.lng, s.lat, s.lng)).scope !== 'in_city') {
      throw httpError(422, 'Stops for this trip must be inside the city. Choose a place within the city.', 'STOP_OUTSIDE_CITY')
    }
  }
}

// ── Driver session management ─────────────────────────────────

async function deactivateReturnCabRoutes(sessionId: bigint) {
  await pool.query(
    `UPDATE return_cab_routes
     SET is_active = false, deactivated_at = now(),
         deactivation_reason = 'session_ended'
     WHERE session_id = $1 AND is_active = true`,
    [sessionId]
  )
}

export async function goOnline(driverId: bigint, data: {
  mode: 'standard' | 'return_cab'
  vehicleId: bigint
  categoryId: bigint
  lat: number
  lng: number
  destinationCityId?: bigint
}) {
  const verification = await getTodayStatus(driverId)
  if (!verification.selfieDone || !verification.plateDone) {
    throw httpError(428, "Today's selfie and plate verification is required before going online", 'DAILY_CHECK_REQUIRED')
  }
  // A driver taken offline for a re-check (after a few rides or a long ride) redoes the selfie and plate to come back.
  if (await getBlockingChallenge(driverId)) {
    throw httpError(428, 'A quick safety check is needed before you go online', 'SPOT_CHECK_REQUIRED')
  }

  // The SQL gate decides, exactly as before (it is also what dispatch uses). Only when it says no do we ask which documents and why,
  // to word the refusal: the driver, and the admin who answers their call, see what to fix. Same code as before, so older apps still
  // handle it; `details.issues` is the new part. If the two ever disagreed (no issue found), the refusal falls back to the old message.
  if (!(await hasApprovedRequiredDocs(driverId))) {
    const docIssues = await findDocIssues(driverId)
    throw Object.assign(
      docIssues.length > 0
        ? httpError(AppErrors.DRIVER_DOCS_REJECTED.httpStatus, summarizeDocIssues(docIssues), AppErrors.DRIVER_DOCS_REJECTED.code)
        : createHttpError(AppErrors.DRIVER_DOCS_REJECTED),
      { details: { issues: docIssues } },
    )
  }

  // Billing mode is fixed to the driver's assigned operating city
  // (drivers.city_id, set at onboarding — see updatePersonalInfo) — no GPS
  // fallback, so it never flips based on where the driver happens to be.
  const cityRes = await pool.query<{ billing_mode: BillingMode }>(
    `SELECT c.billing_mode FROM drivers d
     JOIN cities c ON c.id = d.city_id AND c.status = 'active'
     WHERE d.id = $1`,
    [driverId]
  )
  if (!cityRes.rows[0]) {
    throw httpError(422, 'Your operating city is not set. Contact support to get it assigned before going online.', 'CITY_NOT_ASSIGNED')
  }
  const billingMode = cityRes.rows[0].billing_mode

  if (billingMode === 'commission') {
    const [minBalance, wallet] = await Promise.all([getMinWalletBalance(), getDriverWallet(driverId)])
    if (wallet?.is_frozen) {
      throw createHttpError(AppErrors.WALLET_FROZEN)
    }
    const balance = wallet ? parseFloat(wallet.balance) : 0
    if (balance < minBalance) {
      throw createHttpError(AppErrors.LOW_WALLET_BALANCE)
    }
  }
  // package-mode: no gate here — a zero/negative package balance only blocks
  // new ride offers (see findNearbyDrivers/findReturnCabDrivers), not going online.

  // vehicleId/categoryId come straight from the client. A session's category decides which rides the driver is
  // offered and at what fare class, so the vehicle must be the driver's own and the category is taken from IT —
  // otherwise a driver in a basic car could go online as a premium category (or use someone else's vehicle).
  const vehicleRes = await pool.query<{ category_id: string | null }>(
    `SELECT category_id::text FROM driver_vehicles
      WHERE id = $1 AND driver_id = $2 AND status = 'active'`,
    [data.vehicleId, driverId]
  )
  const vehicle = vehicleRes.rows[0]
  if (!vehicle) {
    throw httpError(422, 'That vehicle is not available on your account', 'VEHICLE_NOT_ELIGIBLE')
  }
  // driver_vehicles.category_id is nullable. A vehicle with no category cannot be trusted to pick one: falling back
  // to the client's categoryId would let it claim any class (e.g. premium) — the exact hole this check closes.
  if (vehicle.category_id === null) {
    throw httpError(422, 'Your vehicle has no category assigned yet. Contact support.', 'VEHICLE_NOT_ELIGIBLE')
  }
  if (vehicle.category_id !== data.categoryId.toString()) {
    log.warn({ driverId, vehicleId: data.vehicleId, claimed: data.categoryId, actual: vehicle.category_id },
      'goOnline category differs from the vehicle category — using the vehicle category')
    data.categoryId = BigInt(vehicle.category_id)
  }

  const existing = await repo.getActiveSession(driverId)
  if (existing) {
    if (existing.status === 'on_trip') {
      throw Object.assign(new Error('Driver has an active ride in progress'), { httpStatus: 409 })
    }
    await repo.endSession(BigInt(existing.id), 'reconnected')
    await deactivateReturnCabRoutes(BigInt(existing.id))
  }

  const session = await repo.createSession({
    driverId,
    vehicleId:         data.vehicleId,
    categoryId:        data.categoryId,
    mode:              data.mode,
    destinationCityId: data.destinationCityId ?? null,
    originLat:         data.lat,
    originLng:         data.lng,
  })

  // A ride interrupted mid-trip (app crash, connection drop, instance cycled
  // during a deploy) never reaches the normal completion/cancellation path
  // that resets is_available, so it can be stuck false from a previous
  // session. Going online is an explicit "I'm available now" signal --
  // always clear it here rather than leaving the driver silently unmatched.
  await repo.setDriverAvailability(driverId, true)

  if (data.mode === 'return_cab' && data.destinationCityId) {
    const cityRes = await pool.query<{ dest_lat: number; dest_lng: number }>(
      `SELECT
         ST_Y(centroid::geometry) AS dest_lat,
         ST_X(centroid::geometry) AS dest_lng
       FROM cities WHERE id = $1`,
      [data.destinationCityId]
    )
    const cityRow = cityRes.rows[0]
    if (cityRow) {
      await pool.query(
        `INSERT INTO return_cab_routes
           (session_id, driver_id, destination_city_id,
            origin_lat, origin_lng,
            destination_lat, destination_lng,
            corridor)
         VALUES ($1,$2,$3,$4::float8,$5::float8,$6::float8,$7::float8,
           ST_MakeLine(
             ST_SetSRID(ST_MakePoint($5::float8, $4::float8), 4326),
             ST_SetSRID(ST_MakePoint($7::float8, $6::float8), 4326)
           )::geography
         )`,
        [session.id, driverId, data.destinationCityId, data.lat, data.lng, cityRow.dest_lat, cityRow.dest_lng]
      )
    }
  }

  await repo.upsertDriverLocation({
    driverId,
    sessionId:   BigInt(session.id),
    lat:         data.lat,
    lng:         data.lng,
    recordedAt:  new Date().toISOString(),
    isAvailable: true,
  })

  socketEvents.sendAdminDriverUpdate({
    driverId: String(driverId),
    lat:      data.lat,
    lng:      data.lng,
    heading:  0,
    speed:    0,
  })

  return session
}

export async function goOffline(driverId: bigint, reason = 'driver_choice') {
  const session = await repo.getActiveSession(driverId)
  if (!session) return null

  await repo.endSession(BigInt(session.id), reason)
  // A native ping still carrying this session's token must now get 409, not pass on the 30 s cached id.
  await withTimeout(redis.del(pingOnlineSessionKey(driverId.toString()))).catch(() => undefined)
  await deactivateReturnCabRoutes(BigInt(session.id))

  await pool.query(
    `UPDATE driver_location_snapshots
     SET is_available = false
     WHERE driver_id = $1`,
    [driverId]
  )

  return session
}

// After a ride completes: if the driver is due a re-check (a random 2-3 rides, or a long ride), open it, take them offline
// and tell them calmly. It runs once the ride is completed and settled (never mid-ride) and can never fail the
// completion: every error is logged and dropped. forceResolveRide does not call it (an admin or timeout says nothing
// about the driver being present).
export async function runSpotCheckAfterCompletion(driverId: bigint, rideId: bigint): Promise<void> {
  try {
    const challengeId = await maybeOpenSpotCheck(driverId, rideId)
    if (!challengeId) return
    // The challenge is already stored, so the offline step is retried once and the push never depends on it: a driver left
    // online with an open challenge would not be asked again until the next go-online.
    for (let attempt = 1; attempt <= 2; attempt++) {
      try { await goOffline(driverId, 'spot_check'); break } catch (err) {
        log.error({ err, driverId: driverId.toString(), attempt }, 'spot-check goOffline failed')
      }
    }
    let title = 'Quick safety check'
    let body = 'Quick safety check to keep going. Take a selfie and a photo of your number plate to go online.'
    try {
      const rendered = await renderTemplate('verification_required', 'push', {})
      title = rendered.subject ?? title
      body = rendered.body
    } catch {
      // template missing/inactive -- the built-in copy above is used
    }
    await notifyOwner({
      ownerType: 'driver', ownerId: driverId, type: 'verification_required', title, body, payload: { challengeId },
    })
  } catch (err) {
    log.error({ err, rideId: rideId.toString(), driverId: driverId.toString() }, 'spot-check after completion failed')
  }
}

export async function pauseAvailability(driverId: bigint): Promise<void> {
  const session = await repo.getActiveSession(driverId)
  if (!session || session.status !== 'online') return
  await repo.setDriverAvailability(driverId, false)
  // A deliberate pause: a heartbeat must never resume it (the marker means "the idle sweep paused this driver").
  await withTimeout(redis.del(driverSweepPausedKey(driverId.toString()))).catch(() => undefined)
}

export async function resumeAvailability(driverId: bigint): Promise<void> {
  const session = await repo.getActiveSession(driverId)
  if (!session || session.status !== 'online') return
  await repo.setDriverAvailability(driverId, true)
  await withTimeout(redis.del(driverSweepPausedKey(driverId.toString()))).catch(() => undefined)
}

// Per-driver state for the live trail. Keyed by driverId (a small, slowly-growing set) and cleared the moment a
// driver has no active ride, so it never accumulates across completed rides.
interface TrailState { rideId: string; points: Array<{ lat: number; lng: number }>; lastSnapAt: number; snapping: boolean }
const trailByDriver = new Map<string, TrailState>()
const lastAdminBroadcastAt = new Map<string, number>()

const ACTIVE_RIDE_CACHE_TTL_SEC = 10
// Road-snapping is the one paid per-call step in the ping path (Google Roads is billed per request). Pings used to
// snap every hop (~1,200 calls per ride-hour); they are now collected and snapped in one request per interval, and
// the live marker uses the raw fix so the rider's map is never waiting on a paid API call.
const TRAIL_SNAP_INTERVAL_MS = 20_000
const TRAIL_MAX_POINTS = 40 // well under the Roads API's 100-point limit
// The admin live map doesn't need every 3 s ping: one update per driver per interval keeps it smooth while
// cutting the fan-out to every connected admin socket.
const ADMIN_BROADCAST_MIN_INTERVAL_MS = 5_000
// Live "cars near you" feed (websocket/nearby-bus.ts): at most one position per driver per this long, so a driver whose phone
// pings over both the socket and the HTTP fallback is not published twice.
const NEARBY_MIN_INTERVAL_MS = 1_500
const lastNearbyAt = new Map<string, number>()
const NEARBY_SWEEP_MS = 60_000
let lastNearbySweepAt = 0
// recorded_at is the gps_tracks partition key and the snapshot ordering key, and comes from the device clock.
const MAX_PING_CLOCK_SKEW_MS = 10 * 60 * 1000

// A ping for an already-ended session re-sends "you went offline" at most this often per driver, so a client that
// ignores it does not get one event per 3 s ping.
const SESSION_ENDED_NOTICE_MIN_INTERVAL_MS = 60_000
const lastSessionEndedNoticeAt = new Map<string, number>()

/** Returns true when a notice was actually sent (not throttled). Exported for tests. */
export function notifySessionEnded(driverId: bigint, now = Date.now()): boolean {
  const key = driverId.toString()
  if (now - (lastSessionEndedNoticeAt.get(key) ?? 0) < SESSION_ENDED_NOTICE_MIN_INTERVAL_MS) return false
  lastSessionEndedNoticeAt.set(key, now)
  if (lastSessionEndedNoticeAt.size > 10_000) {
    for (const [k, t] of lastSessionEndedNoticeAt) if (now - t > SESSION_ENDED_NOTICE_MIN_INTERVAL_MS) lastSessionEndedNoticeAt.delete(k)
  }
  socketEvents.sendNotification('driver', key, {
    id:         `session-ended-${now}`,
    type:       'session_ended_stale',
    title:      'You went offline',
    body:       'We lost connection to your device and paused your online status. Tap Go Online to start again.',
    tag:        'session-status',
    created_at: new Date(now).toISOString(),
  })
  return true
}

/**
 * Heartbeat from the driver app: "still here", without a position. Stored in Redis only (the app sends one every ~20 s) and read by the idle
 * sweep. It never changes the driver's position, and only resumes availability for a pause the idle SWEEP made (never one the driver chose).
 * A heartbeat for a session id that is not the driver's current one is ignored. Returns 'ended' only when the driver has no live session at all
 * (the app then forgets its saved session id), 'ok' otherwise.
 */
export async function driverHeartbeat(driverId: bigint, sessionId: bigint): Promise<'ok' | 'ended'> {
  const id = driverId.toString()
  // Server-side throttle: a client that loops costs one Redis read, not a database read. It is set only after a heartbeat was recorded, so
  // a failed attempt never blocks the retry.
  // Atomic (SET NX): concurrent heartbeats (socket plus the HTTP fallback) run once, and a looping client with a stale session id is throttled too.
  // If the work below throws, the key is released so the app's retry is not blocked.
  const throttleKey = driverHeartbeatThrottleKey(id)
  const first = await withTimeout(redis.set(throttleKey, '1', 'EX', HEARTBEAT_MIN_INTERVAL_SECONDS, 'NX')).catch(() => 'OK')
  if (first === null) return 'ok'
  try {
    return await recordHeartbeat(driverId, sessionId)
  } catch (err) {
    await withTimeout(redis.del(throttleKey)).catch(() => undefined)
    throw err
  }
}

async function recordHeartbeat(driverId: bigint, sessionId: bigint): Promise<'ok' | 'ended'> {
  const id = driverId.toString()
  const session = await repo.getActiveSession(driverId)
  if (!session) { notifySessionEnded(driverId); return 'ended' }
  if (String(session.id) !== sessionId.toString()) return 'ok'
  await withTimeout(redis.set(driverHeartbeatKey(id), String(Date.now()), 'EX', HEARTBEAT_TTL_SECONDS)).catch(() => undefined)
  // A network blip can get a driver paused by the idle sweep. When the app is heard from again, put them back, but only if the SWEEP paused
  // them (a deliberate pause clears the marker), for this same session, with an approved account, no active ride and a position not too old.
  const pausedFor = await withTimeout(redis.get(driverSweepPausedKey(id))).catch(() => null)
  if (pausedFor === sessionId.toString() && await repo.canResumeAfterSweep(driverId, POSITION_MAX_AGE_SECONDS)) {
    await repo.setDriverAvailability(driverId, true)
    await withTimeout(redis.del(driverSweepPausedKey(id))).catch(() => undefined)
  }
  return 'ok'
}

/** The driver's ride in progress ('' when none), cached for ACTIVE_RIDE_CACHE_TTL_SEC. A slow or down Redis falls through to the database instead of failing the ping. */
async function activeRideIdForDriver(driverId: bigint): Promise<string> {
  const activeRideCacheKey = activeRideByDriverKey(driverId.toString())
  let rideId = await withTimeout(redis.get(activeRideCacheKey)).catch(() => null)
  if (rideId === null) {
    const activeRideRes = await pool.query<{ id: string }>(
      `SELECT id::text FROM rides WHERE driver_id = $1 AND status IN ('accepted','driver_arrived','in_progress','returning') LIMIT 1`,
      [driverId]
    )
    rideId = activeRideRes.rows[0]?.id ?? ''
    await withTimeout(redis.set(activeRideCacheKey, rideId, 'EX', ACTIVE_RIDE_CACHE_TTL_SEC)).catch(() => undefined)
  }
  return rideId
}

export async function driverHasActiveRide(driverId: bigint): Promise<boolean> {
  return (await activeRideIdForDriver(driverId)) !== ''
}

export async function updateLocation(driverId: bigint, data: {
  sessionId: bigint
  lat: number
  lng: number
  heading?: number
  speed?: number
  recordedAt: string
}, opts: { liveOnly?: boolean } = {}) {
  const inRange = (v: unknown, min: number, max: number): v is number =>
    typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max
  if (!inRange(data.lat, -90, 90) || !inRange(data.lng, -180, 180)) {
    throw httpError(422, 'Invalid coordinates', 'VALIDATION_ERROR')
  }
  const heading = inRange(data.heading, 0, 360) ? data.heading : undefined
  const speed   = inRange(data.speed, 0, 400) ? data.speed : undefined
  // A wildly wrong device clock would otherwise fail the partition insert (or pin the snapshot in the future so
  // every later ping looks "stale"): trust it only within a window, else stamp server time.
  const reportedMs = Date.parse(data.recordedAt)
  const recordedAt = Number.isFinite(reportedMs) && Math.abs(reportedMs - Date.now()) <= MAX_PING_CLOCK_SKEW_MS
    ? new Date(reportedMs).toISOString()
    : new Date().toISOString()

  const locationInput: Parameters<typeof repo.upsertDriverLocation>[0] = {
    driverId,
    sessionId:   data.sessionId,
    lat:         data.lat,
    lng:         data.lng,
    recordedAt,
    isAvailable: true,
  }
  if (heading !== undefined) locationInput.heading = heading
  if (speed   !== undefined) locationInput.speed   = speed
  const upserted = await repo.upsertDriverLocation(locationInput)
  if (!upserted.owned) {
    throw httpError(403, 'That session does not belong to this driver', 'SESSION_MISMATCH')
  }
  const driverKey = driverId.toString()
  const now = Date.now()

  // Whether the driver has a ride in progress. Resolved before the ended-session check because a ride must keep
  // being tracked even if its session was ended (goOffline has no active-ride guard), and cached because this
  // runs on every GPS ping (~3 s per online driver): worst case a status change (accept/complete/cancel) takes up
  // to ACTIVE_RIDE_CACHE_TTL_SEC to be reflected, which only delays/extends live tracking by that long.
  const rideId = await activeRideIdForDriver(driverId)

  if (upserted.ended && !rideId) {
    // The server already ended this session (stale-heartbeat sweep) but the phone is still pinging it and showing
    // "Online" -- it was backgrounded and missed both the push and the socket event. Tell it again so it resets;
    // the apps already handle this event. Rejecting also keeps the ping from being treated as a heartbeat.
    notifySessionEnded(driverId)
    throw httpError(409, 'Your online session has ended. Go online again to receive requests.', 'SESSION_ENDED')
  }
  // A native (live-only) ping runs alongside the app's own tracking, so one can arrive late or replayed after a newer position was stored.
  // The store ignores it, and it must not be broadcast either, or the rider's and the admin's map would jump backwards.
  if (opts.liveOnly && upserted.applied === false) return
  if (now - (lastAdminBroadcastAt.get(driverKey) ?? 0) >= ADMIN_BROADCAST_MIN_INTERVAL_MS) {
    lastAdminBroadcastAt.set(driverKey, now)
    if (lastAdminBroadcastAt.size > 10_000) {
      for (const [k, t] of lastAdminBroadcastAt) if (now - t > 60_000) lastAdminBroadcastAt.delete(k)
    }
    socketEvents.sendAdminDriverUpdate({
      driverId: driverKey,
      lat:      data.lat,
      lng:      data.lng,
      heading:  heading ?? 0,
      speed:    speed   ?? 0,
    })
  }

  // Emit live location to the user's tracking page (rideId resolved above).
  if (!rideId) {
    trailByDriver.delete(driverKey)
    // An online driver with no ride is an available car: show it, moving, to riders searching near it. Only an online
    // session (not paused / on a trip) with a known category, and never the driver's real id.
    if (upserted.sessionStatus === 'online' && upserted.categoryId != null && now - (lastNearbyAt.get(driverKey) ?? 0) >= NEARBY_MIN_INTERVAL_MS) {
      const car: Parameters<typeof publishNearbyCar>[0] = {
        id: publicDriverRef(driverKey),
        lat: Math.round(data.lat * 1e6) / 1e6,
        lng: Math.round(data.lng * 1e6) / 1e6,
        categoryId: upserted.categoryId,
      }
      if (heading !== undefined) car.heading = Math.round(heading)
      // Count it only if it went out (Redis not ready = skipped), so the next ping is not suppressed for nothing.
      if (publishNearbyCar(car)) {
        lastNearbyAt.set(driverKey, now)
        // Forget drivers not heard from for a minute, but sweep at most once a minute: an every-ping scan of a big map is O(n^2).
        if (lastNearbyAt.size > 10_000 && now - lastNearbySweepAt > NEARBY_SWEEP_MS) {
          lastNearbySweepAt = now
          for (const [k, t] of lastNearbyAt) if (now - t > 60_000) lastNearbyAt.delete(k)
        }
      }
    }
    return
  }

  const current = { lat: data.lat, lng: data.lng }
  socketEvents.sendDriverLocation(rideId, {
    // Which ride this is, so a listener that moves between ride rooms (the admin SOS view) can drop a late event from the one it left.
    rideId:     String(rideId),
    lat:        current.lat,
    lng:        current.lng,
    heading:    heading ?? 0,
    speed_kmph: speed ?? 0,
  })
  // A position from the native pinger, not the app's own tracking: shown live (rider map, admin map, silent-driver clock) but kept out of the
  // trail, the fare breadcrumbs and the ETA sampling, so the same stretch of road is never recorded twice.
  if (opts.liveOnly) return
  // Shadow ETA (phase B): off unless eta_shadow_enabled, samples at most every 30 s per ride, never throws or delays the ping.
  void recordShadowPing(rideId, current.lat, current.lng)

  let trail = trailByDriver.get(driverKey)
  if (!trail || trail.rideId !== rideId) {
    trail = { rideId, points: [current], lastSnapAt: now, snapping: false }
    trailByDriver.set(driverKey, trail)
  } else {
    trail.points.push(current)
    if (trail.points.length > TRAIL_MAX_POINTS) trail.points.splice(0, trail.points.length - TRAIL_MAX_POINTS)
  }
  if (!trail.snapping && trail.points.length >= 2 && now - trail.lastSnapAt >= TRAIL_SNAP_INTERVAL_MS) {
    const batch = trail.points
    trail.points = [current] // next segment starts where this one ends, so the line stays continuous
    trail.lastSnapAt = now
    trail.snapping = true
    const state = trail
    // Fire-and-forget: a slow/failed Roads call must never delay this response or the driver's ping loop.
    void snapTrailToRoads(batch)
      .then(snapped => socketEvents.sendTrailSegment(state.rideId, snapped))
      .catch(() => undefined)
      .finally(() => { state.snapping = false })
  }

  // Buffered, batched write — see lib/gps-buffer.ts.
  const breadcrumb: import('@/modules/geo/geo.types').GpsTrackPayload = {
    ride_id:     rideId,
    session_id:  data.sessionId.toString(),
    driver_id:   driverKey,
    latitude:    data.lat,
    longitude:   data.lng,
    recorded_at: recordedAt,
  }
  if (heading !== undefined) breadcrumb.heading = heading
  if (speed   !== undefined) breadcrumb.speed_kmph = speed
  enqueueBreadcrumb(breadcrumb)
}

// A driver phone uploading the trail it saved while it had no signal (or the app was frozen). Live pings are best-effort and
// are lost when the network drops, so the app keeps every fix of a ride and sends them here in batches; this is what fills the
// gaps the one-way fare is billed from. Only this driver's own ride; points are stamped by the device GPS clock, so they are
// kept only if they fall between the ride's start and now; points the live ping already stored are skipped.
const MAX_TRAIL_BATCH = 300
export async function recordTrailBatch(driverId: bigint, rideId: bigint, fixes: unknown): Promise<{ accepted: number }> {
  if (!Array.isArray(fixes) || fixes.length === 0 || fixes.length > MAX_TRAIL_BATCH) {
    throw httpError(422, `Send between 1 and ${MAX_TRAIL_BATCH} fixes`, 'VALIDATION_ERROR')
  }
  const ride = await repo.getRideCoreForDriverAction(rideId, driverId)
  if (!ride) throw httpError(404, 'Ride not found', 'RIDE_NOT_FOUND')
  if (!ride.started_at) return { accepted: 0 }
  const sessionId = await repo.getLatestSessionId(driverId)
  if (sessionId === null) return { accepted: 0 }
  const lo = Date.parse(String(ride.started_at)) - 60_000
  const hi = Date.now() + 60_000
  const rows: import('@/modules/geo/geo.types').GpsTrackPayload[] = []
  for (const f of fixes as Array<Record<string, unknown>>) {
    const at = typeof f?.['recordedAt'] === 'string' ? Date.parse(f['recordedAt']) : NaN
    const lat = f?.['lat'], lng = f?.['lng']
    if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) continue
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || !Number.isFinite(at) || at < lo || at > hi) continue
    const row: import('@/modules/geo/geo.types').GpsTrackPayload = {
      ride_id: rideId.toString(), session_id: sessionId.toString(), driver_id: driverId.toString(),
      latitude: lat, longitude: lng, recorded_at: new Date(at).toISOString(),
    }
    if (typeof f['heading'] === 'number') row.heading = f['heading']
    if (typeof f['speed'] === 'number') row.speed_kmph = f['speed']
    if (typeof f['accuracy'] === 'number') row.accuracy_metres = f['accuracy']
    rows.push(row)
  }
  if (rows.length === 0) return { accepted: 0 }
  await insertGpsTracks(rows, pool, { skipExisting: true })
  return { accepted: rows.length }
}

// Strips the *other* party's raw phone number before a ride row leaves the
// API — the rider must never see the driver's number and vice versa (admin
// ops views are exempt). Applied at the route boundary, not the repository,
// so the numbers are still available server-side for SMS/notification jobs.
// Stable per-driver reference that is safe to show to riders: derived with a server secret, so it can't be
// reversed or enumerated into real driver ids.
export function publicDriverRef(driverId: string): string {
  return crypto.createHmac('sha256', config.JWT_REFRESH_SECRET).update(`nearby-driver:${driverId}`).digest('hex').slice(0, 12)
}

/**
 * While the driver is at the pickup, tell the apps when the wait clock started (so both phones count the same free minutes from the
 * same server instant). Absent until the driver has really reached the pickup: an "arrived" tap from far away starts nothing.
 * Never fails the ride fetch.
 */
export async function withPickupWait<T extends {
  id?: unknown; status?: string; driver_arrived_at?: string | Date | null
  origin_lat?: number | null; origin_lng?: number | null; pickup_free_wait_min?: number | null; scheduled_for?: string | Date | null
}>(ride: T): Promise<T & { pickup_wait_started_at?: string | null }> {
  if (ride.status !== 'driver_arrived' || ride.pickup_free_wait_min == null || !ride.driver_arrived_at
    || ride.origin_lat == null || ride.origin_lng == null) return ride
  try {
    const startedAt = await repo.getPickupWaitStartedAt(
      BigInt(ride.id as string | number | bigint), new Date(ride.driver_arrived_at), ride.origin_lat, ride.origin_lng, PICKUP_WAIT_RADIUS_METRES, ...pickupWaitFloor(ride))
    return { ...ride, pickup_wait_started_at: startedAt }
  } catch (err) {
    log.warn({ err }, 'pickup wait start not added to the ride')
    return ride
  }
}

export function maskRideContacts<T extends {
  user_phone?: string | null
  rider_phone?: string | null
  driver_phone?: string | null
  commission_percent?: string | null
  commission_amount?: string | null
  driver_earning?: string | null
  driver_rating_given?: number | null
}>(ride: T, viewer: 'user' | 'driver' | 'admin'): T {
  // Ride OTP hashes are 4-digit SHA-256: whoever holds one recovers the code instantly, which would let a
  // driver start/end a trip without the rider. They never leave the API, for any viewer.
  const { start_otp_hash: _s, end_otp_hash: _e, ...rest } = ride as T & { start_otp_hash?: unknown; end_otp_hash?: unknown }
  const base = rest as unknown as T
  if (viewer === 'admin') return base
  if (viewer === 'user') {
    // Commission/earning are the driver's business, not the rider's — strip
    // them here rather than gating in every route handler that calls this.
    // (How the driver rated the rider is the driver's, too.)
    return { ...base, driver_phone: null, commission_percent: null, commission_amount: null, driver_earning: null, driver_rating_given: null }
  }
  return { ...base, user_phone: null, rider_phone: null }
}

// ── Ride booking ──────────────────────────────────────────────

// Upper bounds on what a booking may claim. Generous for an Odisha intercity product; they exist so a
// tampered request cannot feed absurd numbers into the fare engine (which has no guards of its own).
const MAX_BOOKING_KM = 2000
const MAX_BOOKING_MINUTES = 60 * 72
const MAX_BOOKING_TRIP_HOURS = 24 * 30
const DISTANCE_TOLERANCE = 0.15
// Same factor google.provider's straight-line fallback uses to turn crow-flies into a road estimate.
const ROAD_FACTOR = 1.3

// The client-supplied distance/duration ARE the bill for one-way and rental (total_final = total_estimated at
// completion), so they must never be trusted as sent. This validates them, then re-derives the distance from the
// pickup -> stops -> drop path on the server and corrects the request when the client is outside a 15% band.
//
// It used to run only for stop-less bookings and only when Google answered, so adding one free stop (or any
// routing hiccup) let a modified client book a long trip at near the minimum fare. Now every leg of the path is
// routed (legs are cached and single-flighted by getRoute); if Google is unavailable the straight-line length of
// the path is a hard physical floor — a road can never be shorter than that — so the request is raised to it
// instead of being believed. Correct-don't-reject for staleness/rounding; reject only impossible numbers.
export async function boundBookingDistance(data: BookingRequest, userId: bigint): Promise<void> {
  const isFiniteIn = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max
  const needsPositive = data.rideType !== 'rental'
  if (
    !isFiniteIn(data.distanceKm, needsPositive ? 0.1 : 0, MAX_BOOKING_KM) ||
    !isFiniteIn(data.durationMin, needsPositive ? 1 : 0, MAX_BOOKING_MINUTES) ||
    (data.tripHours !== undefined && !isFiniteIn(data.tripHours, 0, MAX_BOOKING_TRIP_HOURS))
  ) {
    throw httpError(422, 'Trip distance, duration or hours are out of range', 'VALIDATION_ERROR')
  }

  if (data.destinationLat === undefined || data.destinationLng === undefined) return

  // Only a one-way fare is priced on the detour through its stops (per km). Round-trip and rental stops are a flat
  // fee, and their quote (/pricing/estimate) is built on the direct pickup -> drop distance, so bounding them
  // through the stops would re-price the booking above the fare the rider was shown.
  const routeThroughStops = data.rideType === 'one_way'
  const path = [
    { lat: data.originLat, lng: data.originLng },
    ...(routeThroughStops ? (data.stops ?? []) : []).map(s => ({ lat: s.lat, lng: s.lng })),
    { lat: data.destinationLat, lng: data.destinationLng },
  ]
  const legs = path.slice(1).map((to, i) => ({ from: path[i]!, to }))
  const straightKm = legs.reduce((sum, l) => sum + distanceMetres(l.from.lat, l.from.lng, l.to.lat, l.to.lng) / 1000, 0)

  let routed: { km: number; min: number } | null = null
  try {
    const results = await Promise.all(legs.map(l => getRoute(l.from.lat, l.from.lng, l.to.lat, l.to.lng, { caller: 'booking_check' })))
    // Any degraded leg makes the sum no better than a straight-line guess: don't treat it as authoritative.
    if (results.every(r => r.source !== 'fallback')) {
      routed = { km: results.reduce((a, r) => a + r.distanceKm, 0), min: results.reduce((a, r) => a + r.durationMin, 0) }
    }
  } catch (err) {
    log.warn({ err, userId }, 'server route lookup failed during booking; using straight-line floor')
  }

  if (routed) {
    const hi = routed.km * (1 + DISTANCE_TOLERANCE)
    const lo = routed.km * (1 - DISTANCE_TOLERANCE)
    if (data.distanceKm > hi || data.distanceKm < lo) {
      log.warn(
        { userId, clientDistanceKm: data.distanceKm, serverDistanceKm: routed.km, stops: data.stops?.length ?? 0 },
        'Booking distance outside server tolerance — using server value'
      )
      data.distanceKm  = routed.km
      data.durationMin = routed.min
    }
    return
  }

  if (data.distanceKm < straightKm) {
    log.warn(
      { userId, clientDistanceKm: data.distanceKm, straightKm, stops: data.stops?.length ?? 0 },
      'Booking distance below the straight-line floor and routing unavailable — raising to a road estimate'
    )
    const estimateKm = Math.round(straightKm * ROAD_FACTOR * 10) / 10
    // Keep duration consistent with the corrected distance (same 0.5 km/min the fallback route assumes).
    data.durationMin = Math.max(data.durationMin, Math.round(estimateKm / 0.5))
    data.distanceKm  = estimateKm
  }
}

// ── Offers at booking ─────────────────────────────────────────

function offerNotApplicable(message: string, reason: string) {
  return Object.assign(httpError(422, message, 'OFFER_NOT_APPLICABLE'), { details: { reason } })
}

/** 409: the price the rider saw is not the price now. Books nothing; the body carries the new price and why. */
function priceChanged(fareTotal: number, offer: AppliedOffer | null, reason: string, payable: number) {
  return Object.assign(httpError(409, 'The price has changed', 'PRICE_CHANGED'), {
    details: { fareTotal, discount: offer?.discount ?? 0, payable, appliedOffer: offer, reason },
  })
}

/** What the booking response tells the client about price. Absent offer: discount 0, payable = the gross fare. */
function bookingPrice(total: number, offer: AppliedOffer | null) {
  const discount = offer?.discount ?? 0
  return { discount, payable: payableOf({ total, discount_amount: discount }), appliedOffer: offer }
}

/**
 * The offer this booking gets, or null. Offers run only when the rider typed a code or sent the payable they saw
 * (expectedPayable): an older app sends neither, so it never gets an automatic offer and the price it displayed is the
 * price it pays. While offers are off a code is ignored and the booking is at the gross fare. A typed code that does not
 * apply fails the booking (it never silently books at full price); a changed price answers 409 and books nothing.
 */
async function resolveBookingOffer(
  userId: bigint,
  data: BookingRequest,
  fareReq: FareEstimateRequest,
  originCityId: number | null,
  fareEstimate: Awaited<ReturnType<typeof getFareEstimate>>,
): Promise<AppliedOffer | null> {
  const rawCode = data.couponCode
  if (rawCode !== undefined && (typeof rawCode !== 'string' || rawCode.trim().length > 40)) {
    throw httpError(422, 'Invalid coupon code', AppErrors.VALIDATION_ERROR.code)
  }
  const code = rawCode?.trim() ?? ''
  const expected = data.expectedPayable
  if (expected !== undefined && !(typeof expected === 'number' && Number.isFinite(expected) && expected >= 0)) {
    throw httpError(422, 'Invalid expectedPayable', AppErrors.VALIDATION_ERROR.code)
  }
  if (!code && expected === undefined) return null

  const input: PreviewInput = { ...fareReq, paymentChannel: data.paymentChannel ?? 'cash', originCityId, destinationCityId: null }
  if (code) input.code = code
  if (data.scheduledFor !== undefined) input.scheduledFor = data.scheduledFor
  if (data.autoOffer !== undefined) {
    if (typeof data.autoOffer !== 'string' || !/^(none|\d{1,18})$/.test(data.autoOffer)) throw httpError(422, 'Invalid autoOffer', AppErrors.VALIDATION_ERROR.code)
    input.autoOffer = data.autoOffer
  }
  // The destination city is judged from the coordinates, not the client's id (the route rule must not be spoofable).
  if (data.destinationLat !== undefined && data.destinationLng !== undefined) {
    input.destinationCityId = (await findNearestCity(data.destinationLat, data.destinationLng))?.id ?? null
  }
  const evaluation = await resolveForBooking(userId, input, fareEstimate)
  if (!evaluation.enabled) {
    // Offers went off after the rider saw a discounted price: they must be told, not billed the gross fare silently.
    const gross = evaluation.result.fareTotal
    if (expected !== undefined && Math.abs(gross - expected) > 0.01) throw priceChanged(gross, null, 'OFFER_UNAVAILABLE', gross)
    return null
  }

  const offer = evaluation.chosen
  if (code && (!offer || offer.code !== normalizeCode(code))) {
    const why = evaluation.result.rejected[0]
    throw offerNotApplicable(why?.message ?? "This offer isn't available right now", why?.reason ?? 'DISABLED')
  }
  const { fareTotal, payable } = evaluation.result
  if (expected !== undefined && Math.abs(payable - expected) > 0.01) {
    throw priceChanged(fareTotal, offer, offer ? 'FARE_CHANGED' : 'OFFER_UNAVAILABLE', payable)
  }
  return offer
}

export async function createBooking(userId: bigint, data: BookingRequest) {
  // Only immediate bookings conflict with an existing active ride — a
  // scheduled-for-later booking (data.scheduledFor set) is fine to stack on
  // top of a ride happening right now. Reuses the same staleness-aware query
  // the frontend's auto-redirect uses, so this can't false-positive on the
  // class of orphaned ride the cleanup sweep exists to resolve.
  if (data.scheduledFor === undefined) {
    const activeRideId = await repo.getActiveRideIdForUser(userId)
    if (activeRideId) {
      throw httpError(409, 'You already have an active ride', 'RIDE_ALREADY_ACTIVE')
    }
  }

  const tripMode = parseTripMode(data.tripMode)
  // Filled in by the classification below when a drop is given; a city ride with no usable drop is refused before scope matters.
  let cityScope: 'in_city' | 'outstation' = 'outstation'

  if (
    (data.rideType === 'one_way' || data.rideType === 'round_trip') &&
    data.destinationLat !== undefined &&
    data.destinationLng !== undefined
  ) {
    // Pickup and drop on the same spot is a 0 km trip billed at the minimum fare, never a real booking.
    if (distanceMetres(data.originLat, data.originLng, data.destinationLat, data.destinationLng) < MIN_TRIP_DISTANCE_METRES) {
      throw httpError(422, 'Pickup and drop are the same place. Choose a different drop-off.', 'PICKUP_DROP_SAME')
    }
    const classification = await classifyTrip(
      data.originLat, data.originLng, data.destinationLat, data.destinationLng
    )
    if (tripMode === 'city') {
      cityScope = classification.scope
    } else if (classification.scope === 'in_city') {
      const tripDistanceMetres = distanceMetres(
        data.originLat, data.originLng, data.destinationLat, data.destinationLng
      )
      if (tripDistanceMetres < IN_CITY_MAX_TRIP_DISTANCE_METRES) {
        throw Object.assign(
          new Error(`This trip stays within ${classification.cityName} — book an hourly rental package instead`),
          { httpStatus: 422 }
        )
      }
    }
  }

  // The one place a city ride is judged (owner decisions D3, D8): anything inside one city boundary, no distance cap.
  if (tripMode === 'city') {
    assertCityRideAllowed(data, { flagOn: (await getConfigValue('city_rides_enabled', 'false')) === 'true', scope: cityScope })
  }

  if (data.rideType === 'rental' && (data.destinationLat === undefined || data.destinationLng === undefined)) {
    throw Object.assign(
      new Error('Please add a drop-off location before booking this rental'),
      { httpStatus: 422 }
    )
  }

  let scheduledForDate: Date | null = null
  if (data.scheduledFor !== undefined) {
    scheduledForDate = new Date(data.scheduledFor)
    if (isNaN(scheduledForDate.getTime())) {
      throw Object.assign(new Error('Invalid scheduledFor date'), { httpStatus: 422 })
    }
    const minAllowed = Date.now() + MIN_ADVANCE_BOOKING_MINUTES * 60_000
    const maxAllowed = Date.now() + MAX_ADVANCE_BOOKING_DAYS * 24 * 60 * 60_000
    if (scheduledForDate.getTime() < minAllowed) {
      throw Object.assign(
        new Error(`Scheduled rides must be booked at least ${MIN_ADVANCE_BOOKING_MINUTES} minutes ahead`),
        { httpStatus: 422 }
      )
    }
    if (scheduledForDate.getTime() > maxAllowed) {
      throw Object.assign(
        new Error(`Scheduled rides can only be booked up to ${MAX_ADVANCE_BOOKING_DAYS} days ahead`),
        { httpStatus: 422 }
      )
    }
    const scheduledCount = await repo.countScheduledRidesForUser(userId)
    if (scheduledCount >= MAX_CONCURRENT_SCHEDULED_BOOKINGS) {
      throw Object.assign(
        new Error(`You can only have ${MAX_CONCURRENT_SCHEDULED_BOOKINGS} scheduled rides at a time`),
        { httpStatus: 422 }
      )
    }
  }

  validateRider(data)
  validateStops(data)
  if (tripMode === 'city' || data.rideType === 'rental') {
    await assertStopsInPickupCity({ lat: data.originLat, lng: data.originLng }, data.stops ?? [])
  }
  if (tripMode === 'city' && data.stops && data.stops.length > 0) {
    // A city ride has its own stop limit (the client's rule: 2).
    const limit = await maxStopsFor('city')
    if (data.stops.length > limit) throw cityStopLimitError(limit)
  }
  // Derived server-side so the persisted count and ride_stops rows can never
  // diverge — client-supplied stopCount is accepted-but-ignored (see BookingRequest).
  const stopCount = data.stops?.length ?? 0
  // Every ride type passes its stop count; what a stop costs is the rate card's stop_charge
  // (0 = free, the default). Round trips carry a flat fee. One-way is also priced through the
  // detour distance the client routes through the waypoints, so an admin who sets a one-way
  // stop_charge adds a flat fee on top of that — their call, off by default.
  const fareStopCount = stopCount

  // Enforce minimum 4h for round trips — must match pricing.service clamp so
  // fare_snapshots.trip_hours records the same value used to compute the fare.
  const effectiveTripHours = clampTripHours(data.rideType, data.tripHours)

  await boundBookingDistance(data, userId)

  // originCityId is client-supplied and unverified (URL params are tamperable) — the
  // pickup coordinates are what the client actually can't fake without lying about GPS,
  // so re-derive the billing city from them instead of trusting data.originCityId.
  const originCity = await findNearestCity(data.originLat, data.originLng)

  const fareReq: FareEstimateRequest = {
    category_id:  data.categoryId,
    ride_type:    data.rideType,
    is_return_cab: data.isReturnCab ?? false,
    distance_km:  data.distanceKm,
    duration_min: data.durationMin,
    stop_count:   fareStopCount,
    trip_hours:   effectiveTripHours,
  }
  if (data.rentalPackageId !== undefined) fareReq.rental_package_id = data.rentalPackageId
  if (originCity           !== null)      fareReq.city_id           = originCity.id
  if (tripMode === 'city')                fareReq.trip_mode         = 'city'
  const fareEstimate = await getFareEstimate(fareReq)
  const offer = await resolveBookingOffer(userId, data, fareReq, originCity?.id ?? null, fareEstimate)

  const rideInput: Parameters<typeof repo.createRide>[0] = {
    userId,
    categoryId:   BigInt(data.categoryId),
    rideType:     data.rideType,
    isReturnCab:  data.isReturnCab ?? false,
    originLat:    data.originLat,
    originLng:    data.originLng,
    destinationLat: data.destinationLat ?? null,
    destinationLng: data.destinationLng ?? null,
  }
  if (data.originAddress      !== undefined) rideInput.originAddress      = data.originAddress
  if (data.destinationAddress !== undefined) rideInput.destinationAddress = data.destinationAddress
  if (originCity              !== null)      rideInput.originCityId       = BigInt(originCity.id)
  if (data.destinationCityId  !== undefined) rideInput.destinationCityId  = BigInt(data.destinationCityId)
  if (data.rentalPackageId    !== undefined) rideInput.rentalPackageId    = BigInt(data.rentalPackageId)
  if (tripMode === 'city')                   rideInput.tripMode           = 'city'
  const storedTripHours = fareEstimate.rental_hours ?? (effectiveTripHours > 0 ? effectiveTripHours : undefined)
  if (storedTripHours !== undefined) rideInput.tripHours = storedTripHours
  if (data.returnAt           !== undefined) rideInput.returnAt           = data.returnAt
  if (data.riderName          !== undefined) rideInput.riderName          = cleanPersonName(data.riderName)
  if (data.riderPhone         !== undefined) rideInput.riderPhone         = data.riderPhone
  rideInput.paymentChannel = data.paymentChannel ?? 'cash'
  if (scheduledForDate && data.scheduledFor !== undefined) {
    rideInput.scheduledFor = data.scheduledFor
    rideInput.status = 'scheduled'
  }
  // One transaction: the ride, its stops, the fare snapshot and the offer reservation are all created or none are
  // (before, a failed snapshot insert left a ride with no fare). Reservation goes last so the shared offer row is
  // locked for the shortest time.
  const chargePerStop = fareEstimate.charge_per_stop
  // Which dispatch rules this ride lives under is decided once, here, and stamped on the ride: a later change to the switch never
  // alters a ride already in flight (dispatch phase 1; 0 = the original behaviour).
  // 2 = variant 1 plus the nearest-drivers head start (needs both switches on).
  const noResend = (await getConfigValue('dispatch_no_resend_enabled', 'false')) === 'true'
  const dispatchVariant = !noResend ? 0 : (await getConfigValue('dispatch_head_start_enabled', 'false')) === 'true' ? 2 : 1
  // Spread (5a) is stamped the same way, and only for the cities the owner listed.
  let dispatchSpread = 0
  if (dispatchVariant > 0 && originCity && (await getConfigValue('dispatch_spread_enabled', 'false')) === 'true') {
    const cities = (await getConfigValue('dispatch_spread_city_ids', '')).split(',').filter(Boolean)
    if (cities.includes(String(originCity.id))) dispatchSpread = 1
  }
  const client = await pool.connect()
  let ride
  try {
    await client.query('BEGIN')
    ride = await repo.createRide(rideInput, client)
    if (dispatchVariant > 0) await client.query('UPDATE rides SET dispatch_variant = $2, dispatch_spread = $3 WHERE id = $1', [ride.id, dispatchVariant, dispatchSpread])
    if (data.stops && data.stops.length > 0) {
      // Same rate card the fare above was quoted on, so each stop row and stop_fare agree.
      await repo.insertRideStops(BigInt(ride.id), data.stops.map(stop => ({ ...stop, chargeApplied: chargePerStop })), client)
    }
    await repo.insertFareSnapshot(client, {
      rideId: ride.id,
      rateCardId: fareEstimate.rate_card_id,
      rentalPackageId: data.rentalPackageId ?? null,
      rideType: data.rideType,
      isReturnCab: data.isReturnCab ?? false,
      surgeEventId: fareEstimate.surge_event_id,
      surgeMultiplier: fareEstimate.surge_multiplier,
      estimatedKm: data.distanceKm,
      estimatedMin: data.durationMin,
      stopCount: fareStopCount,
      tripHours: effectiveTripHours,
      baseFare: fareEstimate.breakdown.base_fare,
      distanceFare: fareEstimate.breakdown.distance_fare,
      timeFare: fareEstimate.breakdown.time_fare,
      stopFare: fareEstimate.breakdown.stop_fare,
      hourSurcharge: fareEstimate.breakdown.hour_surcharge,
      surgeFare: fareEstimate.breakdown.surge_fare,
      total: fareEstimate.breakdown.total,
      pricingVersion: fareEstimate.pricing_version,
      waitingFare: fareEstimate.breakdown.waiting_fare ?? 0,
      discountAmount: offer?.discount ?? 0,
    })
    if (offer) {
      const reserved = await reserveRedemption(client, {
        offerId: BigInt(offer.offerId), versionId: BigInt(offer.versionId), userId, rideId: BigInt(ride.id),
        discount: offer.discount, cashback: offer.cashback, perUserLimit: offer.perUserLimit,
      })
      if (!reserved.ok) {
        // Lost a race for the last of a budget or a per-user use between the preview and now.
        throw data.couponCode?.trim()
          ? offerNotApplicable("This offer isn't available right now", reserved.reason)
          : priceChanged(fareEstimate.breakdown.total, null, 'OFFER_UNAVAILABLE', fareEstimate.breakdown.total)
      }
    }
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    // rides_one_live_per_user_idx: a concurrent double-tap that slipped past the check above.
    if ((err as { code?: string }).code === '23505') {
      throw httpError(409, 'You already have an active ride', 'RIDE_ALREADY_ACTIVE')
    }
    throw err
  } finally {
    client.release()
  }

  if (scheduledForDate) {
    await repo.logStatusHistory({
      rideId:     BigInt(ride.id),
      fromStatus: null,
      toStatus:   'scheduled',
      actor:      'user',
      actorId:    userId,
    })

    const advanceMeta: Parameters<typeof repo.createAdvanceMeta>[0] = {
      rideId:                 BigInt(ride.id),
      dispatchBufferMinutes:  ADVANCE_BOOKING_DISPATCH_BUFFER_MINUTES,
    }
    // A package rental has no rate card to remember.
    if (fareEstimate.rate_card_id !== null) advanceMeta.rateCardIdAtBooking = BigInt(fareEstimate.rate_card_id)
    await repo.createAdvanceMeta(advanceMeta)

    const dispatchAt = scheduledForDate.getTime() - ADVANCE_BOOKING_DISPATCH_BUFFER_MINUTES * 60_000
    const delay = Math.max(dispatchAt - Date.now(), 0)
    const job = await queues[QUEUE_NAMES.SCHEDULER].add(
      'dispatch_scheduled_ride',
      { rideId: ride.id.toString() },
      { delay, attempts: 3, removeOnComplete: true }
    )
    if (job.id) await repo.setAdvanceMetaJobId(BigInt(ride.id), job.id)
    void tellBooked(userId, BigInt(ride.id), scheduledForDate, ADVANCE_BOOKING_DISPATCH_BUFFER_MINUTES)
    const lateCancel = lateCancelSummary(await getAdvancePolicy().catch(() => ({ lateCancelEnabled: false }) as never))

    return {
      rideId:          ride.id.toString(),
      status:          'scheduled',
      lateCancel,
      scheduledFor:    data.scheduledFor,
      estimatedFare:   fareEstimate.breakdown.total,
      surgeMultiplier: fareEstimate.surge_multiplier,
      ...bookingPrice(fareEstimate.breakdown.total, offer),
    }
  }

  await repo.logStatusHistory({
    rideId:     BigInt(ride.id),
    fromStatus: null,
    toStatus:   'requested',
    actor:      'user',
    actorId:    userId,
  })

  const jobData: BroadcastJobData = {
    rideId:         ride.id.toString(),
    categoryId:     data.categoryId.toString(),
    originLat:      data.originLat,
    originLng:      data.originLng,
    rideType:       data.rideType,
    isReturnCab:    data.isReturnCab ?? false,
    broadcastRound: 1,
  }
  if (data.destinationLat !== undefined) jobData.destinationLat = data.destinationLat
  if (data.destinationLng !== undefined) jobData.destinationLng = data.destinationLng
  if (data.returnAt       !== undefined) jobData.returnAt       = data.returnAt
  if (storedTripHours     !== undefined) jobData.tripHours      = storedTripHours

  // All three rounds go through BullMQ so failures are logged consistently and
  // broadcastRound numbering is always correct even if an earlier round fails.
  await Promise.all([
    queues[QUEUE_NAMES.DISPATCH].add(
      'broadcast_ride',
      { ...jobData, broadcastRound: 1 },
      { jobId: `round-${ride.id}-1`, delay: 0, attempts: 2, removeOnComplete: true }
    ),
    queues[QUEUE_NAMES.DISPATCH].add(
      'broadcast_ride',
      { ...jobData, broadcastRound: 2 },
      { jobId: `round-${ride.id}-2`, delay: 25_000, attempts: 1, removeOnComplete: true }
    ),
    queues[QUEUE_NAMES.DISPATCH].add(
      'broadcast_ride',
      { ...jobData, broadcastRound: 3 },
      { jobId: `round-${ride.id}-3`, delay: 50_000, attempts: 1, removeOnComplete: true }
    ),
  ])

  return {
    rideId:          ride.id.toString(),
    status:          'requested',
    estimatedFare:   fareEstimate.breakdown.total,
    surgeMultiplier: fareEstimate.surge_multiplier,
    ...bookingPrice(fareEstimate.breakdown.total, offer),
  }
}

// ── Driver ride actions ───────────────────────────────────────

// Records that the driver dismissed this offer so it's excluded from
// getPendingAssignmentsForDriver — otherwise a reconnect within the offer's
// window replays it and the ringtone starts back up for an offer the driver
// already declined. Fire-and-forget from the client's perspective (best-effort,
// no error surfaced) since the local UI has already dismissed the card.
export async function declineRide(driverId: bigint, rideId: bigint): Promise<void> {
  await repo.declineAssignment(rideId, driverId)
  // The driver has answered: stop the 4 s re-send of this request to them, and silence (or prevent) the loud push ring for it. A push that
  // was already ringing a locked phone is swapped for the silent one; one not yet sent never goes out (sendRideRequestGonePush marks it gone).
  void redis.del(rideAckKey(rideId.toString(), driverId.toString())).catch(() => {})
  void sendRideRequestGonePush(rideId.toString(), [driverId.toString()], 'declined').catch((err: unknown) => log.error({ err, rideId }, 'decline gone push failed'))
  await promoteNextRoundIfIdle(rideId).catch((err: unknown) => log.error({ err, rideId }, 'promote next round failed'))
}

/**
 * Dispatch phase 3: when the last open offer on a flagged ride is declined, the next round runs now instead of waiting out its 25 s timer.
 * The next round is a delayed job with a fixed id (`round-<ride>-<n>`), so promoting it can only ever start that one job: concurrent
 * declines, or a decline racing a round that is already due, cannot produce a second round.
 */
async function promoteNextRoundIfIdle(rideId: bigint): Promise<void> {
  const state = await repo.getDispatchState(rideId)
  if (!state || state.dispatch_variant < 1 || state.live_offers > 0) return
  // A round still sending (its offers are inserted in parallel) can briefly show no live offers: leave the ride to it.
  const jobs = await Promise.all([1, 2, 3].map((n) => queues[QUEUE_NAMES.DISPATCH].getJob(`round-${rideId}-${n}`)))
  if (await Promise.all(jobs.map(async (j) => (j ? j.isActive() : false))).then((a) => a.some(Boolean))) return
  // The earliest round still waiting on its timer (not "last round that wrote rows": a round that found nobody writes none).
  for (const job of jobs) {
    if (job && await job.isDelayed()) { await job.promote(); return }
  }
}

/** Tells the rider a driver is on the ride (push and in-app feed, via the notifications worker). Every way a driver gets a ride must call this. */
function queueRiderAcceptedNotice(rideId: bigint, ride: Awaited<ReturnType<typeof repo.getRideById>>): void {
  if (!ride?.user_phone) return
  void queues[QUEUE_NAMES.NOTIFICATIONS].add('ride_accepted', {
    rideId:      rideId.toString(),
    userId:      ride.user_id.toString(),
    userPhone:   ride.user_phone,
    driverName:  ride.driver_name ?? null,
    driverPhone: ride.driver_phone ?? null,
    bookedCategoryName:   ride.booked_category_name ?? null,
    assignedCategoryName: ride.assigned_category_name ?? null,
  }, { attempts: 3, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: 50, removeOnFail: 20 }).catch(() => {})
}

export async function acceptRide(driverId: bigint, rideId: bigint) {
  // Same driver-city resolution as goOnline above — no GPS fallback. A driver
  // reaching this point already passed the goOnline city gate, so this should
  // always resolve; erroring instead of defaulting surfaces a data problem
  // rather than silently mis-billing the ride. Deliberately independent of
  // rideId — whether the ride still exists/is acceptable is repo.acceptAssignment's
  // job below (its own UPDATE ... WHERE status = 'requested' check), not this one's.
  const cityRes = await pool.query<{ billing_mode: BillingMode }>(
    `SELECT c.billing_mode FROM drivers d
     JOIN cities c ON c.id = d.city_id AND c.status = 'active'
     WHERE d.id = $1`,
    [driverId]
  )
  if (!cityRes.rows[0]) {
    throw httpError(422, 'Driver operating city is not set', 'CITY_NOT_ASSIGNED')
  }
  const billingMode = cityRes.rows[0].billing_mode

  const clash = await reservationClash(driverId, rideId)
  if (clash) {
    throw httpError(409, `This ride would run into your booking at ${fmtClock(clash.at)}. Skip it so you are ready on time.`, 'RESERVATION_CLASH')
  }

  const cancelledDriverIds = await repo.acceptAssignment(rideId, driverId, billingMode)
  if (cancelledDriverIds === false) {
    throw Object.assign(new Error('Ride no longer available'), { httpStatus: 409 })
  }

  expireRideRequests(cancelledDriverIds, rideId, 'accepted')

  const ride = await repo.getRideById(rideId)

  if (ride?.driver_current_lat != null && ride?.driver_current_lng != null) {
    void logEtaSnapshot(
      rideId, 'to_pickup',
      ride.driver_current_lat, ride.driver_current_lng,
      ride.origin_lat, ride.origin_lng,
    )
  }

  await repo.logStatusHistory({
    rideId,
    fromStatus: 'requested',
    toStatus:   'accepted',
    actor:      'driver',
    actorId:    driverId,
  })

  let driverPhoto = ride?.driver_photo ?? null
  if (driverPhoto) {
    try { driverPhoto = await getPresignedUrl(driverPhoto) }
    catch { driverPhoto = null }
  }

  socketEvents.sendDriverAssigned(rideId.toString(), {
    rideId:             rideId.toString(),
    status:             'accepted',
    driverId:           driverId.toString(),
    driverName:         ride?.driver_name ?? null,
    driverRating:       ride?.driver_rating ?? null,
    driverTotalTrips:   ride?.driver_total_trips ?? null,
    driverVerified:     ride?.driver_verified ?? null,
    driverPhoto:        driverPhoto,
    vehicleModel:       ride?.vehicle_model ?? null,
    vehicleBrand:       ride?.vehicle_brand ?? null,
    vehicleColor:       ride?.vehicle_color ?? null,
    vehicleName:        ride?.vehicle_name ?? null,
    vehicleNumberPlate: ride?.vehicle_number_plate ?? null,
    bookedCategoryName:   ride?.booked_category_name ?? null,
    assignedCategoryName: ride?.assigned_category_name ?? null,
  })

  const riderPhoneForMasking = ride?.rider_phone ?? ride?.user_phone
  if (ride?.driver_phone && riderPhoneForMasking) {
    void callMasking.allocateForRide({
      rideId,
      driverPhone: ride.driver_phone,
      riderPhone:  riderPhoneForMasking,
    }).catch((err: unknown) => {
      log.error({ err, rideId }, 'call-masking allocation failed')
    })
  }

  queueRiderAcceptedNotice(rideId, ride)

  // Return the full ride payload (same shape as GET /:id for a driver viewer)
  // so the driver app doesn't need a second round-trip just to render the
  // just-accepted ride -- it already has everything it needs from calling
  // accept alone.
  const stops = ride ? await repo.getRideStops(rideId) : []
  const maskedRide = ride ? withTripWindow(maskRideContacts(ride, 'driver')) : null

  return {
    success: true,
    rideId: rideId.toString(),
    ride: maskedRide ? { ...maskedRide, stops, driver_photo: driverPhoto } : null,
  }
}

// The airport toll for a finished ride: any zone whose rate was pinned at booking that the trip entered (see getTollForRide), recorded
// on the ride and returned so the caller can add it to the final fare. 0 for a ride with no toll terms. The last live pings may still be in
// this instance's write buffer, so flush them first. Never fails a completion: a lookup error charges nothing and is logged.
async function settleToll(rideId: bigint): Promise<number> {
  try {
    await flushBreadcrumbs().catch(() => undefined)
    const { total, detail, trailOnly } = await repo.getTollForRide(rideId)
    if (total > 0) await repo.recordToll(rideId, total, detail)
    // A toll earned by GPS pings alone is the one a faked trail could produce: let ops look. Never drops the toll if flagging fails.
    if (total > 0 && trailOnly) {
      await repo.flagRideForReview(rideId, `Airport toll charged from the GPS trail alone (${detail.map(d => d.zone).join(', ')})`).catch((err) => log.warn({ err, rideId }, 'toll review flag failed'))
    }
    return total
  } catch (err) {
    log.error({ err, rideId }, 'airport toll not settled')
    return 0
  }
}

// The night allowance for a finished ride: the rate on the card the ride was quoted on, once for every night (11 PM to 6 AM IST) the trip was
// really driven in, from when it started to when it ended (not computed for a force-resolved ride, which has no real end time). One-way (which includes Return Cab) and round trip in standard mode only; 0
// everywhere else, and 0 on any ride whose card has no allowance (every ride booked before it existed). Recorded on the ride and returned so
// the caller can add it to the final fare. Not written here: the caller records it in the same UPDATE that adds it to total_final, so the
// two can never disagree. Never fails a completion: an error charges nothing and is logged.
async function computeNightAllowance(rideId: bigint, endedAt: Date = new Date()): Promise<{ amount: number; nights: number }> {
  try {
    const t = await repo.getNightTerms(rideId)
    return t ? nightAllowanceFor(t, endedAt) : { amount: 0, nights: 0 }
  } catch (err) {
    log.error({ err, rideId }, 'night allowance not settled')
    return { amount: 0, nights: 0 }
  }
}

// When the driver marks arrived, line up one check for the moment the free waiting minutes would end (see the processor: the real
// clock starts when the driver's position reaches the pickup, so it re-checks before it sends). No push for a ride booked before
// waiting charges, with no free window, or where waiting costs nothing after it. Never blocks marking arrived.
async function schedulePickupWaitNudge(rideId: bigint): Promise<void> {
  try {
    const terms = await repo.getPickupWaitTerms(rideId)
    if (!terms || terms.freeMin <= 0 || terms.perMin <= 0) return
    await queues[QUEUE_NAMES.SCHEDULER].add(
      'pickup_wait_nudge',
      { rideId: rideId.toString(), attempt: 0 },
      { delay: terms.freeMin * 60_000, jobId: `pickup-wait-${rideId}-0`, removeOnComplete: true, removeOnFail: 100 },
    )
  } catch (err) {
    log.error({ err, rideId }, 'pickup wait nudge scheduling failed')
  }
}

export async function markArrived(driverId: bigint, rideId: bigint) {
  const ride = await repo.getRideCoreForDriverAction(rideId, driverId)
  if (!ride) throw Object.assign(new Error('Ride not found'), { httpStatus: 404 })
  // Defense-in-depth: getRideForDriverAction already scopes its query by driver_id,
  // so a mismatched ride.driver_id can't occur via a real DB call today — this guard
  // is a backstop against that scoping ever being loosened, not a reachable branch now.
  if (!ride.driver_id || BigInt(ride.driver_id) !== driverId) {
    throw Object.assign(new Error('Forbidden'), { httpStatus: 403 })
  }

  let otp  = generateOtp(RIDE_OTP_LENGTH)
  const hash = hashOtp(otp)

  // Compare-and-swap: only an accepted ride can become driver_arrived. An unconditional write here let
  // POST /arrived re-open completed/cancelled rides and mint a fresh start OTP on a trip already under way.
  const arrived = await repo.updateRideStatusCAS(rideId, 'accepted', 'driver_arrived', {
    driver_arrived_at: new Date().toISOString(),
    start_otp_hash:    hash,
  })
  if (arrived) {
    await repo.logStatusHistory({
      rideId,
      fromStatus: 'accepted',
      toStatus:   'driver_arrived',
      actor:      'driver',
      actorId:    driverId,
    })
    // Only the tap that wins the CAS schedules it, so a double tap or retry never queues a second push.
    await schedulePickupWaitNudge(rideId)
  } else {
    // Lost the CAS. If the ride is already driver_arrived this is a RETRY (double tap, or a first attempt whose
    // Redis write / response never landed). A plain 409 would strand a ride whose PIN was never delivered, but
    // blindly minting a new PIN would invalidate the one the rider is already looking at. So: if the PIN is still
    // in Redis, re-send THAT one; only when it is gone mint a fresh one (new hash, attempt counter cleared).
    // Any other state is a real 409.
    const current = await repo.getRideCoreForDriverAction(rideId, driverId)
    if (current?.status !== 'driver_arrived') {
      throw httpError(409, 'Ride is not awaiting the driver', 'RIDE_NOT_ACCEPTED')
    }
    const existingPin = await withTimeout(redis.get(startOtpKey(rideId.toString()))).catch(() => null)
    if (existingPin) {
      otp = existingPin
    } else {
      if (!(await repo.reissueStartOtpHash(rideId, hash))) {
        throw httpError(409, 'Ride is not awaiting the driver', 'RIDE_NOT_ACCEPTED')
      }
      await clearRideOtpAttempts(rideId, 'start').catch(() => undefined)
    }
  }

  await withTimeout(redis.set(startOtpKey(rideId.toString()), otp, 'EX', 7200))

  socketEvents.sendRideStatusUpdate(rideId.toString(), {
    status: 'driver_arrived',
  })
  void notifyRideEvent('driver_arrived', BigInt(ride.user_id), rideId)

  // Rider-only channel: the OTP must never reach the driver's socket.
  socketEvents.sendUserUpdate(ride.user_id.toString(), {
    status:   'driver_arrived',
    startOtp: otp,
  })

  return { success: true }
}

// Driver-triggered transition into the return leg of a round_trip ride. Uses
// the CAS variant (unlike markArrived's plain update) so a double-tap/retry
// of the "start return" control is a clean 409 no-op instead of double-
// logging history or double-emitting the socket event.
export async function startReturn(driverId: bigint, rideId: bigint) {
  const ride = await repo.getRideCoreById(rideId)
  if (!ride) throw Object.assign(new Error('Ride not found'), { httpStatus: 404 })
  if (!ride.driver_id || BigInt(ride.driver_id) !== driverId) {
    throw Object.assign(new Error('Forbidden'), { httpStatus: 403 })
  }
  if (ride.ride_type !== 'round_trip') {
    throw Object.assign(new Error('Only round_trip rides have a return leg'), { httpStatus: 422 })
  }

  const updated = await repo.updateRideStatusCAS(rideId, 'in_progress', 'returning', {
    return_started_at: new Date().toISOString(),
  })
  if (!updated) {
    throw Object.assign(new Error('Ride is not in progress'), { httpStatus: 409 })
  }

  await repo.logStatusHistory({
    rideId,
    fromStatus: 'in_progress',
    toStatus:   'returning',
    actor:      'driver',
    actorId:    driverId,
  })

  socketEvents.sendRideStatusUpdate(rideId.toString(), { status: 'returning' })

  return { success: true }
}

// The start OTP was just accepted, so the rider's wait at the pickup is over. Records the minutes and the charge for the ones past the
// free window (terms pinned at booking; none for a ride booked before waiting charges existed). Never blocks the trip from starting.
async function recordPickupWaitAtStart(
  rideId: bigint,
  ride: { driver_arrived_at: string | null; origin_lat: number; origin_lng: number; scheduled_for?: string | Date | null },
): Promise<void> {
  try {
    const terms = await repo.getPickupWaitTerms(rideId)
    if (!terms || !ride.driver_arrived_at) return
    await flushBreadcrumbs().catch(() => undefined)
    const minutes = await repo.getPickupWaitMinutes(rideId, new Date(ride.driver_arrived_at), ride.origin_lat, ride.origin_lng, PICKUP_WAIT_RADIUS_METRES, ...pickupWaitFloor(ride))
    if (minutes === null) {
      log.warn({ rideId }, 'no position recorded at the pickup: no waiting charge')
      return
    }
    await repo.recordPickupWait(rideId, minutes, pickupWaitCharge(minutes, terms.freeMin, terms.perMin))
  } catch (err) {
    log.error({ err, rideId }, 'pickup wait not recorded')
  }
}

export async function verifyStartOTP(driverId: bigint, rideId: bigint, otp: string) {
  const ride = await repo.getRideCoreForDriverAction(rideId, driverId)
  if (!ride) throw Object.assign(new Error('Ride not found'), { httpStatus: 404 })
  if (!ride.driver_id || BigInt(ride.driver_id) !== driverId) {
    throw Object.assign(new Error('Forbidden'), { httpStatus: 403 })
  }
  if (ride.status !== 'driver_arrived') {
    throw Object.assign(new Error('Ride not in correct state'), { httpStatus: 409 })
  }

  const attemptNumber = await checkRideOtpAttempts(rideId, 'start')

  const valid = ride.start_otp_hash != null && hashOtp(otp) === ride.start_otp_hash

  await pool.query(
    `INSERT INTO ride_otp_events
       (ride_id, otp_type, event, actor_role, attempt_number)
     VALUES ($1,'trip_start',$2,'driver',$3)`,
    [rideId, valid ? 'verified' : 'failed', attemptNumber]
  )

  if (!valid) throw Object.assign(new Error('Invalid OTP'), { httpStatus: 422 })

  await clearRideOtpAttempts(rideId, 'start')

  const endHash = hashOtp(deriveRideEndOtp(rideId))

  const started = await repo.updateRideStatusCAS(rideId, 'driver_arrived', 'in_progress', {
    started_at:   new Date().toISOString(),
    end_otp_hash: endHash,
  })
  if (!started) throw httpError(409, 'Ride is not awaiting start', 'RIDE_NOT_ARRIVED')
  await recordPickupWaitAtStart(rideId, ride)

  if (ride.dest_lat != null && ride.dest_lng != null) {
    void logEtaSnapshot(
      rideId, 'to_destination',
      ride.origin_lat, ride.origin_lng,
      ride.dest_lat, ride.dest_lng,
    )
  }

  await repo.logStatusHistory({
    rideId,
    fromStatus: 'driver_arrived',
    toStatus:   'in_progress',
    actor:      'driver',
    actorId:    driverId,
  })

  await withTimeout(redis.del(startOtpKey(rideId.toString())))

  socketEvents.sendRideStatusUpdate(rideId.toString(), {
    status:    'in_progress',
    startedAt: new Date().toISOString(),
  })
  void notifyRideEvent('ride_started', BigInt(ride.user_id), rideId)

  await scheduleTripWindowNudges(rideId)

  // The end PIN is deliberately not pushed here: the rider only sees it once the driver taps
  // "Arrived at drop" (markArrivedAtDrop), so it is not on screen for the whole trip.
  socketEvents.sendUserUpdate(ride.user_id.toString(), { status: 'in_progress' })

  return { success: true }
}

// The end PIN is derived from the ride id + a server secret, so it is always recomputable and the rider and
// driver can never disagree. Rides started before that change have a random PIN known only to Redis; if Redis
// still has it, use it, otherwise swap the stored hash to the derived PIN (idempotent, so no race).
// ponytail: legacy branch can go once rides started before the derived-PIN deploy have all completed.
export async function getEndOtp(rideId: bigint): Promise<string> {
  const derived = deriveRideEndOtp(rideId)
  const { rows } = await pool.query<{ end_otp_hash: string | null }>('SELECT end_otp_hash FROM rides WHERE id = $1', [rideId])
  const stored = rows[0]?.end_otp_hash ?? null
  if (stored === hashOtp(derived)) return derived
  const legacy = await withTimeout(redis.get(endOtpKey(rideId.toString())))
  if (legacy && stored === hashOtp(legacy)) return legacy
  await pool.query('UPDATE rides SET end_otp_hash = $2, updated_at = now() WHERE id = $1', [rideId, hashOtp(derived)])
  logger.warn({ rideId: rideId.toString() }, 'end OTP unrecoverable, reset to derived PIN')
  return derived
}

// Driver reached the drop (or, for a round trip, the return point). Idempotent. Reveals the end PIN to
// the rider. The end code is entered by the driver as before; this only controls when the rider sees it.
export async function markArrivedAtDrop(driverId: bigint, rideId: bigint) {
  const ride = await repo.getRideCoreById(rideId)
  if (!ride) throw Object.assign(new Error('Ride not found'), { httpStatus: 404 })
  if (!ride.driver_id || BigInt(ride.driver_id) !== driverId) {
    throw Object.assign(new Error('Forbidden'), { httpStatus: 403 })
  }
  // A round trip reaches its drop only on the return leg; everything else on the single in-progress leg.
  const dropStatus = ride.ride_type === 'round_trip' ? 'returning' : 'in_progress'
  if (ride.status !== dropStatus) {
    throw Object.assign(new Error('Ride is not heading to its drop'), { httpStatus: 409, code: 'NOT_AT_DROP_STAGE' })
  }
  // Every stop must be reached or skipped first, same rule the end code enforces.
  const stops = await repo.getRideStops(rideId)
  if (stops.some(s => s.status === 'pending')) {
    throw Object.assign(new Error('Resolve all stops before arriving at the drop'), { httpStatus: 409, code: 'RIDE_HAS_PENDING_STOPS' })
  }
  await pool.query(
    'UPDATE rides SET drop_arrived_at = COALESCE(drop_arrived_at, now()), updated_at = now() WHERE id = $1',
    [rideId],
  )
  const endOtp = await getEndOtp(rideId)
  socketEvents.sendRideStatusUpdate(rideId.toString(), { status: ride.status, dropArrived: true })
  // Rider-only channel: the OTP must never reach the driver's socket.
  socketEvents.sendUserUpdate(ride.user_id.toString(), {
    status: ride.status,
    dropArrived: true,
    ...(endOtp ? { endOtp } : {}),
  })
  return { success: true }
}

// Round trips with a booked window get a push at T-15 min and at the end of it, for the
// backgrounded-app case (the on-screen clock needs no server event). Fixed jobIds make a replayed
// start-code a no-op instead of a double nudge. A queue hiccup must never fail starting the trip.
async function scheduleTripWindowNudges(rideId: bigint): Promise<void> {
  try {
    const row = await repo.getTripWindowInputs(rideId)
    const { bookedUntil } = row ? tripWindowFields(row) : { bookedUntil: null }
    if (!bookedUntil) return
    const endMs = new Date(bookedUntil).getTime()
    const now = Date.now()
    for (const [kind, atMs] of [['t15', endMs - 15 * 60_000], ['end', endMs]] as const) {
      await queues[QUEUE_NAMES.SCHEDULER].add(
        'trip_window_nudge',
        { rideId: rideId.toString(), kind },
        { delay: Math.max(0, atMs - now), jobId: `trip-window-${rideId}-${kind}`, removeOnComplete: true, removeOnFail: 100 },
      )
    }
  } catch (err) {
    log.error({ err, rideId }, 'trip window nudge scheduling failed')
  }
}

// ── Ride stops ───────────────────────────────────────────────

async function assertRideStopAccess(driverId: bigint, rideId: bigint) {
  const ride = await repo.getRideCoreById(rideId)
  if (!ride) throw Object.assign(new Error('Ride not found'), { httpStatus: 404 })
  if (!ride.driver_id || BigInt(ride.driver_id) !== driverId) {
    throw Object.assign(new Error('Forbidden'), { httpStatus: 403 })
  }
  // 'returning' too: a stop still pending when a round trip starts its return leg
  // must stay resolvable, or end-OTP (blocked by pending stops) can never succeed.
  if (ride.status !== 'in_progress' && ride.status !== 'returning') {
    throw Object.assign(new Error('Ride not in progress'), { httpStatus: 409 })
  }
  return ride
}

// Driver reached a stop — starts the server-side wait clock (one-way only).
export async function markStopArrived(
  driverId: bigint,
  rideId: bigint,
  sequence: number
) {
  await assertRideStopAccess(driverId, rideId)

  const stop = await repo.markStopArrived(rideId, sequence)
  if (!stop) {
    throw Object.assign(new Error('Stop not found or already resolved'), { httpStatus: 409 })
  }

  socketEvents.sendStopUpdated(rideId.toString(), {
    rideId: rideId.toString(),
    sequence: stop.sequence,
    status: stop.status,
    reachedAt: stop.reached_at,
  })

  return { success: true, stop }
}

export async function markStopStatus(
  driverId: bigint,
  rideId: bigint,
  sequence: number,
  status: 'reached' | 'skipped'
) {
  const ride = await assertRideStopAccess(driverId, rideId)

  // Only one-way meters wait (round-trip/rental absorb it in the hours package).
  // Wait is billed at the ride's per-minute rate beyond the free window.
  let ratePerMin = 0
  let freeMinutes = 0
  if (status === 'reached' && ride.ride_type === 'one_way') {
    ratePerMin  = await repo.getRideRatePerMin(rideId)
    freeMinutes = STOP_FREE_WAIT_MINUTES
  }

  const stop = await repo.markStopStatus(rideId, sequence, status, ratePerMin, freeMinutes)
  if (!stop) {
    throw Object.assign(new Error('Stop not found or already resolved'), { httpStatus: 409 })
  }

  socketEvents.sendStopUpdated(rideId.toString(), {
    rideId: rideId.toString(),
    sequence: stop.sequence,
    status: stop.status,
    reachedAt: stop.reached_at,
  })

  return { success: true, stop }
}

// Driver can't get to a pending stop (closed road, unsafe spot). They cannot skip it
// themselves, so this asks the rider to — the rider's skipRideStop is the only thing
// that resolves it. Pushes the rider (they may not have the app open) and flags the
// stop over the ride room so both screens update live; the flag also rides on every
// stop read, so a rider who opens the app later still sees the prompt.
export async function reportStopUnreachable(driverId: bigint, rideId: bigint, sequence: number) {
  const ride = await assertRideStopAccess(driverId, rideId)

  const before = (await repo.getRideStops(rideId)).find(s => s.sequence === sequence)
  const stop = await repo.markStopUnreachable(rideId, sequence)
  if (!stop) {
    throw Object.assign(new Error('Stop not found or already resolved'), { httpStatus: 409 })
  }

  socketEvents.sendStopUpdated(rideId.toString(), {
    rideId: rideId.toString(),
    sequence: stop.sequence,
    status: stop.status,
    reachedAt: stop.reached_at,
    unreachableRequestedAt: stop.unreachable_requested_at,
  })

  // Only the first request notifies; a repeat tap is a no-op for the rider.
  if (!before?.unreachable_requested_at) {
    try {
      await notifyOwner({
        ownerType: 'user',
        ownerId: BigInt(ride.user_id),
        type: 'stop_unreachable',
        title: "Your driver can't reach a stop",
        body: `${stop.address ?? `Stop ${stop.sequence}`} — open the trip to skip it or keep it.`,
        rideId,
        tag: `stop-unreachable:${rideId}:${stop.sequence}`,
      })
    } catch (err) {
      log.error({ err, rideId }, 'stop-unreachable notification failed')
    }
  }

  return { success: true, stop }
}

// Stops can be added (and skipped) while the ride is on the way. 'returning' is a round trip's
// return leg: the rider may add a stop on the way back, and a pending one must stay skippable,
// or the end-code's pending-stops block could strand the trip.
const STOP_ADDABLE_STATUSES = new Set(['accepted', 'driver_arrived', 'in_progress', 'returning'])

// The rider decides to drop a pending stop. The driver can no longer skip (see
// markStopStatus callers), so this is the only path to 'skipped' besides forced
// completion. The stop's flat charge is taken back off the fare (see below).
export async function skipRideStop(userId: bigint, rideId: bigint, sequence: number) {
  const ride = await repo.getRideCoreById(rideId)
  if (!ride) throw Object.assign(new Error('Ride not found'), { httpStatus: 404 })
  if (BigInt(ride.user_id) !== userId) {
    throw Object.assign(new Error('Forbidden'), { httpStatus: 403 })
  }
  if (!STOP_ADDABLE_STATUSES.has(ride.status)) {
    throw Object.assign(new Error('Stops can only be skipped while the ride is on the way'), { httpStatus: 409 })
  }
  if (ride.drop_arrived_at) {
    throw Object.assign(new Error('The driver has already reached the drop'), { httpStatus: 409, code: 'DROP_ALREADY_REACHED' })
  }

  const stopsBefore = (await repo.getRideStops(rideId)).filter(s => s.status !== 'skipped')
  const stop = await repo.markStopStatus(rideId, sequence, 'skipped')
  if (!stop) {
    throw Object.assign(new Error('Stop not found or already resolved'), { httpStatus: 409 })
  }
  // One-way: the km to reach this stop are no longer billed.
  await repriceOneWayRoute(ride, rideId, stopsBefore, stopsBefore.filter(s => s.sequence !== sequence))

  // A stop nobody goes to is not billed: take back exactly what it added (the mirror of addRideStop's update).
  // markStopStatus only moves a still-pending stop, so a repeat tap can never refund twice.
  const refund = parseFloat(stop.stop_charge_applied ?? '0')
  if (refund > 0) {
    await pool.query(
      `UPDATE fare_snapshots
       SET stop_fare = GREATEST(stop_fare - $2, 0), stop_count = GREATEST(COALESCE(stop_count, 0) - 1, 0),
           total_estimated = CASE WHEN $3 THEN GREATEST(total_estimated - $2, 0) ELSE total_estimated END
       WHERE ride_id = $1`,
      [rideId, refund, ride.ride_type === 'one_way'],
    )
    await finaliseDiscount(pool, rideId)
  }

  socketEvents.sendStopUpdated(rideId.toString(), {
    rideId: rideId.toString(),
    sequence: stop.sequence,
    status: stop.status,
    reachedAt: stop.reached_at,
  })

  return { success: true, stop }
}

// Visiting order for pending stops: nearest-next, so a stop added late doesn't
// zig-zag the driver. Once the trip is under way the first pending stop is the
// one the driver is acting on (PATCH /stops/:sequence addresses it by sequence),
// so it never moves; before pickup nothing is locked and the walk starts at the
// pickup. Reached/skipped stops keep their sequences. Returns only the moves.
// ponytail: greedy nearest-neighbour (<= MAX_STOPS_PER_RIDE stops, so optimal
// enough); swap for a real TSP/route-matrix call only if the stop cap is raised.
export function planStopOrder(
  stops: Array<{ id: string | bigint; sequence: number; lat: number; lng: number; status: string }>,
  origin: { lat: number; lng: number },
  lockFirstPending: boolean
): Array<{ id: string; sequence: number }> {
  const pending = stops.filter(s => s.status === 'pending').sort((a, b) => a.sequence - b.sequence)
  const locked = lockFirstPending ? pending.slice(0, 1) : []
  const rest = pending.slice(locked.length)
  if (rest.length < 2) return []

  const order = [...locked]
  let cur: { lat: number; lng: number } = locked[0] ?? origin
  while (rest.length) {
    let best = 0
    for (let i = 1; i < rest.length; i++) {
      if (distanceMetres(cur.lat, cur.lng, rest[i]!.lat, rest[i]!.lng)
        < distanceMetres(cur.lat, cur.lng, rest[best]!.lat, rest[best]!.lng)) best = i
    }
    cur = rest[best]!
    order.push(rest.splice(best, 1)[0]!)
  }
  const seqs = pending.map(s => s.sequence)
  return order
    .map((s, i) => ({ id: String(s.id), sequence: seqs[i]!, was: s.sequence }))
    .filter(m => m.sequence !== m.was)
    .map(({ id, sequence }) => ({ id, sequence }))
}

interface OneWaySnapshot {
  estimated_km: string; estimated_min: string; is_return_cab: boolean; surge_multiplier: string
  stop_count: number | null; stop_fare: string; total_estimated: string
  rate_per_km: string; rate_per_min: string; min_fare: string; base_fare: string | null; return_rate_per_km: string | null
}
async function loadOneWaySnapshot(rideId: bigint): Promise<OneWaySnapshot | undefined> {
  return (await pool.query<OneWaySnapshot>(
    `SELECT fs.estimated_km, fs.estimated_min, fs.is_return_cab, fs.surge_multiplier, fs.stop_count, fs.stop_fare, fs.total_estimated,
            rc.rate_per_km, rc.rate_per_min, rc.min_fare, rc.base_fare, rc.return_rate_per_km
     FROM fare_snapshots fs JOIN rate_cards rc ON rc.id = fs.rate_card_id WHERE fs.ride_id = $1`,
    [rideId],
  )).rows[0]
}
// The one-way formula on the ride's own rate card and surge. `withStops` adds the flat per-stop fees already on the snapshot.
function priceOneWay(snap: OneWaySnapshot, km: number, min: number, withStops = false) {
  const stops = withStops ? (snap.stop_count ?? 0) : 0
  return calculateFare({
    rate_card: {
      rate_per_km: parseFloat(snap.rate_per_km), rate_per_min: parseFloat(snap.rate_per_min), min_fare: parseFloat(snap.min_fare),
      base_fare: parseFloat(snap.base_fare ?? '0'),
      return_rate_per_km: snap.return_rate_per_km != null ? parseFloat(snap.return_rate_per_km) : null,
    },
    ride_type: 'one_way', is_return_cab: snap.is_return_cab, estimated_km: km, estimated_min: min,
    stop_count: stops, charge_per_stop: stops > 0 ? parseFloat(snap.stop_fare) / stops : 0,
    trip_hours: 0, surge_multiplier: parseFloat(snap.surge_multiplier),
  })
}

// Km driven from the GPS trail, with the stretches where the phone went quiet while the car moved filled in. Each such gap
// (up to GPS_MAX_ROUTED_GAPS, biggest first) is a route between the two fixes either side of it; the rest, or a route
// that cannot be had, use the straight line x ROAD_FACTOR. Returns km null (and says why) when the trail cannot be trusted:
// fewer than 2 pings, real gaps over GPS_MAX_SILENT_SHARE of the ride, or an implausible total.
async function measureTrailKm(
  rideId: bigint, since: Date, rideMin: number,
): Promise<{ km: number | null; notes: string[]; untrusted?: string }> {
  // The last few seconds of live pings can still be in this instance's write buffer; the fare must see them.
  await flushBreadcrumbs().catch(() => undefined)
  const t = await repo.getGpsTrailForBilling(rideId, since, GPS_GAP_SECONDS, GPS_GAP_MIN_METRES)
  if (t.pings < 2) return { km: null, notes: [] }
  if (rideMin > 0 && t.silentMovedSec / 60 > rideMin * GPS_MAX_SILENT_SHARE) {
    return { km: null, notes: [], untrusted: `GPS trail missing for ${Math.round(t.silentMovedSec / 60)} of ${Math.round(rideMin)} min` }
  }
  let km = t.trackedKm
  const filled = await Promise.all(t.gaps.map(async (g, i) => {
    const straightKm = g.m / 1000
    if (i >= GPS_MAX_ROUTED_GAPS) return straightKm * ROAD_FACTOR
    try {
      return (await getRoute(g.fromLat, g.fromLng, g.toLat, g.toLng, { caller: 'booking_check' })).distanceKm
    } catch {
      return straightKm * ROAD_FACTOR
    }
  }))
  km += filled.reduce((a, b) => a + b, 0)
  if (t.bookedKm != null && t.bookedKm > 0 && km > t.bookedKm * 2.5) {
    return { km: null, notes: [], untrusted: `GPS distance ${km.toFixed(1)} km is implausible against the booked ${t.bookedKm} km` }
  }
  // Only worth ops' time when the missing stretch was a real share of the ride; a short one is routed and billed quietly.
  const notes = t.gaps.length > 0 && rideMin > 0 && t.silentMovedSec / 60 > rideMin * 0.1 ? [`${t.gaps.length} GPS gap(s) (${Math.round(t.silentMovedSec / 60)} min) filled by route`] : []
  return { km, notes }
}

// A one-way ride is billed on what was driven (see the settlement in verifyEndOTP), but the rider sees an estimate all
// along, so keep that estimate honest: when a stop is added or skipped, re-route the path with and without it on the
// server and move the estimate by the difference. The delta is applied to the quoted km (not replaced by the server's),
// so it stays consistent with what the rider was shown at booking. The final-fare band is measured against this
// estimate. Never fails the stop change: a routing hiccup leaves the estimate as it was and is logged.
type LatLng = { lat: number; lng: number }
async function repriceOneWayRoute(
  ride: { ride_type: string; origin_lat: number; origin_lng: number; dest_lat: number | null; dest_lng: number | null },
  rideId: bigint,
  before: LatLng[],
  after: LatLng[],
): Promise<void> {
  if (ride.ride_type !== 'one_way' || ride.dest_lat === null || ride.dest_lng === null) return
  try {
    const origin = { lat: ride.origin_lat, lng: ride.origin_lng }
    const dest = { lat: ride.dest_lat, lng: ride.dest_lng }
    const route = async (stops: LatLng[]) => {
      const path = [origin, ...stops, dest]
      const legs = await Promise.all(path.slice(1).map((to, i) => getRoute(path[i]!.lat, path[i]!.lng, to.lat, to.lng, { caller: 'booking_check' })))
      // A straight-line guess is no basis for moving money either way.
      if (legs.some(l => l.source === 'fallback')) return null
      return { km: legs.reduce((a, l) => a + l.distanceKm, 0), min: legs.reduce((a, l) => a + l.durationMin, 0) }
    }
    const [b, a] = await Promise.all([route(before), route(after)])
    if (!b || !a) { log.warn({ rideId }, 'stop change not re-priced: route unavailable'); return }

    const snap = await loadOneWaySnapshot(rideId)
    if (!snap) return

    const price = (km: number, min: number) => priceOneWay(snap, km, min)
    const oldKm = parseFloat(snap.estimated_km), oldMin = parseFloat(snap.estimated_min)
    const newKm = Math.max(0.1, Math.round((oldKm + a.km - b.km) * 100) / 100)
    const newMin = Math.max(1, Math.round((oldMin + a.min - b.min) * 100) / 100)
    const was = price(oldKm, oldMin), now = price(newKm, newMin)
    const delta = Math.round((now.total - was.total) * 100) / 100
    if (delta === 0) return

    await pool.query(
      `UPDATE fare_snapshots
       SET estimated_km = $2, estimated_min = $3,
           distance_fare = distance_fare + $4, time_fare = time_fare + $5,
           base_fare = base_fare + $6, surge_fare = surge_fare + $7,
           total_estimated = GREATEST(total_estimated + $8, 0)
       WHERE ride_id = $1`,
      [rideId, newKm, newMin, now.distance_fare - was.distance_fare, now.time_fare - was.time_fare,
        now.base_fare - was.base_fare, now.surge_fare - was.surge_fare, delta],
    )
    await finaliseDiscount(pool, rideId)
  } catch (err) {
    log.error({ err, rideId }, 'one-way stop re-pricing failed; fare left as it was')
  }
}

// Lets the rider add a stop to a ride that's already been accepted/is on the
// way. Mirrors createBooking's stop pricing rule: only round_trip levies the
// flat per-stop charge (one_way prices the detour through distance instead;
// rental stops are a free itinerary) — see validateStops/createBooking for
// why. Retries once on a unique-violation (ride_stops has UNIQUE(ride_id,
// sequence)) because two concurrent adds for the same ride can race on the
// server-computed MAX(sequence)+1 — a bounded retry recomputes it fresh
// rather than surfacing a raw DB error to the rider.
export async function addRideStop(
  userId: bigint,
  rideId: bigint,
  stop: StopInput
) {
  const ride = await repo.getRideCoreById(rideId)
  if (!ride) throw Object.assign(new Error('Ride not found'), { httpStatus: 404 })
  if (BigInt(ride.user_id) !== userId) {
    throw Object.assign(new Error('Forbidden'), { httpStatus: 403 })
  }
  if (!STOP_ADDABLE_STATUSES.has(ride.status)) {
    throw Object.assign(new Error('Stops can only be added while the ride is on the way'), { httpStatus: 409 })
  }

  if (ride.drop_arrived_at) {
    throw Object.assign(new Error('The driver has already reached the drop'), { httpStatus: 409, code: 'DROP_ALREADY_REACHED' })
  }
  if (!Number.isFinite(stop?.lat) || !Number.isFinite(stop?.lng) || Math.abs(stop.lat) > 90 || Math.abs(stop.lng) > 180) {
    throw Object.assign(new Error('Stop needs a valid location'), { httpStatus: 400, code: 'INVALID_STOP_LOCATION' })
  }

  if (ride.trip_mode === 'city' || ride.ride_type === 'rental') {
    await assertStopsInPickupCity({ lat: ride.origin_lat, lng: ride.origin_lng }, [stop])
  }
  const existingStops = await repo.getRideStops(rideId)
  if (existingStops.length + 1 > MAX_STOPS_PER_RIDE) {
    throw Object.assign(new Error(`A ride can have at most ${MAX_STOPS_PER_RIDE} stops`), { httpStatus: 422 })
  }
  if (ride.trip_mode === 'city') {
    const limit = await maxStopsFor('city')
    if (existingStops.length + 1 > limit) throw cityStopLimitError(limit)
  }
  const anchors: Array<{ lat: number; lng: number }> = [{ lat: ride.origin_lat, lng: ride.origin_lng }]
  if (ride.dest_lat !== null && ride.dest_lng !== null) {
    anchors.push({ lat: ride.dest_lat, lng: ride.dest_lng })
  }
  // Route sanity: a stop must lie on a plausible detour, not a different city.
  if (anchors.length === 2) {
    const [a, b] = anchors as [typeof anchors[0], typeof anchors[0]]
    const direct = distanceMetres(a.lat, a.lng, b.lat, b.lng)
    const via = distanceMetres(a.lat, a.lng, stop.lat, stop.lng) + distanceMetres(stop.lat, stop.lng, b.lat, b.lng)
    if (via > direct * 1.5 + 20_000) {
      throw Object.assign(new Error('This stop is too far from your route'), { httpStatus: 422, code: 'STOP_TOO_FAR_FROM_ROUTE' })
    }
  }
  const others = [...anchors, ...existingStops.map(s => ({ lat: s.lat, lng: s.lng }))]
  for (const other of others) {
    if (distanceMetres(stop.lat, stop.lng, other.lat, other.lng) < STOP_DUPLICATE_RADIUS_METRES) {
      throw Object.assign(new Error('This stop is too close to another point in this trip'), { httpStatus: 422 })
    }
  }

  // The rate card this ride was quoted on (its fare snapshot), so an admin editing the card mid-trip
  // doesn't make later stops cost differently from the fare the rider accepted. 0 = free.
  const chargeApplied = await repo.getRideStopCharge(rideId)

  let newStop
  const MAX_ATTEMPTS = 3
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      newStop = await repo.appendRideStop(rideId, { ...stop, chargeApplied })
      break
    } catch (err) {
      if ((err as { code?: string }).code === '23505' && attempt < MAX_ATTEMPTS) continue
      throw err
    }
  }

  // Settlement bills snap.stop_fare, so a charged stop added after booking must land there too.
  // A one-way ride settles to total_estimated (no recompute), so the charge has to be added there too or the rider
  // is never billed for a stop added mid-trip. Round trips add snap.stop_fare to their recomputed total instead.
  if (chargeApplied > 0) {
    await pool.query(
      `UPDATE fare_snapshots
       SET stop_fare = stop_fare + $2, stop_count = COALESCE(stop_count, 0) + 1,
           total_estimated = CASE WHEN $3 THEN total_estimated + $2 ELSE total_estimated END
       WHERE ride_id = $1`,
      [rideId, chargeApplied, ride.ride_type === 'one_way'],
    )
    // A sixth writer of the fare total (found by the writers guard test): the discount is re-derived, never grown.
    await finaliseDiscount(pool, rideId)
  }

  // One-way: the detour km this stop adds are billed (the flat fee above is separate, 0 by default).
  const inPath = (s: { status: string }) => s.status !== 'skipped'
  await repriceOneWayRoute(ride, rideId, existingStops.filter(inPath), [...existingStops.filter(inPath), stop])

  // Re-order so the new stop sits where the driver will actually reach it, then
  // send the full ordered list: clients that only append `stop` would show the
  // old order until their next refetch.
  let allStops = await repo.getRideStops(rideId)
  const moves = planStopOrder(
    allStops,
    { lat: ride.origin_lat, lng: ride.origin_lng },
    ride.status === 'in_progress' || ride.status === 'returning'
  )
  if (moves.length > 0) {
    try {
      await repo.resequenceStops(rideId, moves)
      allStops = await repo.getRideStops(rideId)
      newStop = allStops.find(s => String(s.id) === String(newStop!.id)) ?? newStop
    } catch (err) {
      log.error({ err, rideId }, 'stop re-order failed; keeping insertion order')
    }
  }

  socketEvents.sendStopAdded(rideId.toString(), {
    rideId: rideId.toString(),
    stop: newStop,
    stops: allStops,
  })

  if (ride.driver_id != null) {
    try {
      const { subject, body } = await renderTemplate('stop_added', 'push', {
        stopAddress: newStop!.address ? ` at ${newStop!.address}` : '',
      })
      await notifyOwner({
        ownerType: 'driver',
        ownerId: BigInt(ride.driver_id),
        type: 'stop_added',
        title: subject ?? 'New stop added',
        body,
        rideId,
        // Several stops can be added to the same ride in quick succession —
        // collapse repeat pushes into one OS notification instead of stacking.
        tag: `stop:${rideId}`,
      })
    } catch (err) {
      log.error({ err }, 'stop_added notification failed')
    }
  }

  return newStop!
}

// ── Pickup pin edit (post-booking, bounded-radius correction) ──
//
// Uber/Ola/Rapido's own pattern: the rider can nudge the pickup point after
// booking, bounded to a small radius so it reads as a GPS correction, not a
// new pickup choice — no fare recompute needed (the delta never crosses a
// rate bucket). Only before the driver has arrived:
// once the driver has arrived, "where do I pick you up" no longer applies.
const PICKUP_EDITABLE_STATUSES = ['requested', 'accepted']

export async function updateRidePickup(
  userId: bigint,
  rideId: bigint,
  lat: number,
  lng: number,
  address: string | null
) {
  const ride = await repo.getRideCoreById(rideId)
  if (!ride) throw httpError(404, 'Ride not found', 'RIDE_NOT_FOUND')
  if (BigInt(ride.user_id) !== userId) {
    throw httpError(403, 'Not your ride', 'FORBIDDEN')
  }
  if (!PICKUP_EDITABLE_STATUSES.includes(ride.status)) {
    throw httpError(409, 'Pickup can only be adjusted before the driver arrives', 'PICKUP_NOT_EDITABLE')
  }

  const movedMetres = distanceMetres(lat, lng, ride.origin_lat, ride.origin_lng)
  if (movedMetres > PICKUP_EDIT_RADIUS_METRES) {
    throw httpError(422, 'New pickup point is outside the allowed area', 'PICKUP_OUT_OF_RANGE')
  }

  // The status guard above is re-checked atomically inside this single UPDATE
  // (WHERE status = ANY(...)) — a null return means the ride's status moved
  // on between our read and this write (e.g. driver arrived in the interim).
  const updated = await repo.updateRidePickup(rideId, lat, lng, address, PICKUP_EDITABLE_STATUSES)
  if (!updated) {
    throw httpError(409, 'Ride status changed — refresh and try again', 'PICKUP_UPDATE_CONFLICT')
  }

  if (updated.driver_id != null) {
    const driverId = BigInt(updated.driver_id)
    socketEvents.sendPickupUpdated(rideId.toString(), { lat, lng, address })
    try {
      await notifyOwner({
        ownerType: 'driver',
        ownerId: driverId,
        type: 'pickup_updated',
        title: 'Pickup point updated',
        body: 'The rider adjusted their pickup location — check the map.',
        rideId,
        tag: `pickup:${rideId}`,
      })
    } catch (err) {
      log.error({ err }, 'pickup_updated notification failed')
    }
  }

  return updated
}

// ── Ride cancellation ─────────────────────────────────────────

const CANCELLABLE_BY_USER   = new Set(['scheduled', 'requested', 'accepted', 'driver_arrived'])
const CANCELLABLE_BY_DRIVER = new Set(['accepted', 'driver_arrived'])

function cancelStageFor(status: string): string {
  if (status === 'scheduled')       return 'before_dispatch'
  if (status === 'accepted')        return 'after_acceptance'
  if (status === 'driver_arrived')  return 'after_arrival'
  return 'before_acceptance'
}

// Reads the city/category-scoped cancellation fee off rate_cards, same
// NULL-city-fallback lookup as pricing.repository.getCurrentRateCard. Runs on the
// caller's transaction client so the read + charge are one atomic unit. Returns 0
// when no fee is configured (NULL column or no matching row).
async function readCancellationFee(
  client: PoolClient,
  categoryId: bigint,
  rideType: string,
  cityId: bigint | null,
  rideId: bigint,
  tripMode: 'standard' | 'city' = 'standard',
): Promise<number> {
  // A rental is charged the fee saved on its ride from its package at booking (migration 136); the rate card below is only the
  // fallback for a rental booked before that snapshot existed.
  if (rideType === 'rental') {
    const snap = await client.query<{ fee: string | null }>(
      `SELECT rental_cancellation_fee::text AS fee FROM fare_snapshots WHERE ride_id = $1`,
      [rideId]
    )
    const pinned = snap.rows[0]?.fee
    if (pinned != null) return parseFloat(pinned)
  }
  const res = await client.query<{ cancellation_fee: string | null }>(
    `SELECT cancellation_fee FROM rate_cards
      WHERE category_id = $1 AND ride_type = $2 AND effective_to IS NULL
        AND (city_id = $3 OR city_id IS NULL)
        AND trip_mode = $4
      ORDER BY city_id NULLS LAST
      LIMIT 1`,
    [categoryId, rideType, cityId, tripMode]
  )
  const raw = res.rows[0]?.cancellation_fee
  return raw != null ? parseFloat(raw) : 0
}

// Charges the cancellation fee (was computed then discarded as 0). Sourced from
// rate_cards, collected atomically in this same transaction. All-or-nothing:
// user_wallets.balance has a >= 0 CHECK, so if the wallet can't cover the fee we
// record it as owed (fee_amount set, fee_waived false) rather than partial-debit —
// same posture as payFromUserWallet. Driver compensation is only credited from a
// fee we actually collected.
async function chargeCancellationFee(
  client: PoolClient,
  ride: RideCore,
  userId: bigint,
  rideId: bigint,
  /** A fee already worked out (the advance-booking late-cancel fee); without it the rate card's fee is read. */
  amountOverride?: number,
): Promise<number> {
  const feeAmount = amountOverride ?? await readCancellationFee(
    client,
    BigInt(ride.category_id),
    ride.ride_type,
    ride.origin_city_id != null ? BigInt(ride.origin_city_id) : null,
    rideId,
    ride.trip_mode === 'city' ? 'city' : 'standard',
  )
  if (feeAmount > 0) {
    await client.query(
      `INSERT INTO user_wallets (user_id, balance) VALUES ($1, 0)
       ON CONFLICT (user_id) DO NOTHING`,
      [userId]
    )
    const wRes = await client.query<{ id: string; balance: string }>(
      `SELECT id, balance FROM user_wallets WHERE user_id = $1 FOR UPDATE`,
      [userId]
    )
    const wallet = wRes.rows[0]
    const balance = wallet ? parseFloat(wallet.balance) : 0
    if (wallet && balance >= feeAmount) {
      const newBalance = Math.round((balance - feeAmount) * 100) / 100
      await client.query(
        `UPDATE user_wallets SET balance = $2, lifetime_spent = lifetime_spent + $3 WHERE id = $1`,
        [wallet.id, newBalance, feeAmount]
      )
      await client.query(
        `INSERT INTO user_wallet_ledger
           (wallet_id, user_id, entry_type, amount, direction, balance_after, ride_id, note)
         VALUES ($1, $2, 'adjustment_debit', $3, 'debit', $4, $5, $6)`,
        [wallet.id, userId, feeAmount, newBalance, rideId, `Cancellation fee for ride #${rideId}`]
      )

      // Compensate the assigned driver for the wasted approach, from the collected fee.
      if (ride.driver_id) {
        const driverId = BigInt(ride.driver_id)
        const compensation = Math.round(feeAmount * DRIVER_COMPENSATION_SHARE * 100) / 100
        if (compensation > 0) {
          await client.query(
            `INSERT INTO driver_wallets (driver_id, balance) VALUES ($1, 0)
             ON CONFLICT (driver_id) DO NOTHING`,
            [driverId]
          )
          const dRes = await client.query<{ id: string; balance: string; is_frozen: boolean }>(
            `SELECT id, balance, is_frozen FROM driver_wallets WHERE driver_id = $1 FOR UPDATE`,
            [driverId]
          )
          const dWallet = dRes.rows[0]
          if (dWallet && !dWallet.is_frozen) {
            const dNew = Math.round((parseFloat(dWallet.balance) + compensation) * 100) / 100
            await client.query(
              `UPDATE driver_wallets SET balance = $2 WHERE id = $1`,
              [dWallet.id, dNew]
            )
            await client.query(
              `INSERT INTO driver_wallet_ledger
                 (wallet_id, driver_id, entry_type, amount, direction, balance_after, ride_id, note)
               VALUES ($1, $2, 'adjustment_credit', $3, 'credit', $4, $5, $6)`,
              [dWallet.id, driverId, compensation, dNew, rideId, `Cancellation compensation for ride #${rideId}`]
            )
          }
        }
      }
    } else {
      log.warn({ userId, rideId, feeAmount, balance }, 'cancellation fee owed but wallet balance insufficient — recorded, not collected')
    }
  }
  return feeAmount
}

/** What a late cancellation of this advance booking would cost right now under the admin's policy. Zero for anything that is not one. */
async function lateCancelQuote(ride: RideCore): Promise<{ amount: number; freeUntil: Date | null; windowMin: number }> {
  // An ordinary ride has no scheduled time: skip the policy lookup entirely.
  if (!ride.scheduled_for) return { amount: 0, freeUntil: null, windowMin: 0 }
  const policy = await getAdvancePolicy()
  if (!policy.lateCancelEnabled) return { amount: 0, freeUntil: null, windowMin: policy.lateCancelWindowMin }
  const ctx = await repo.getAdvanceFeeContext(BigInt(ride.id))
  if (!ctx.isAdvance) return { amount: 0, freeUntil: null, windowMin: policy.lateCancelWindowMin }
  const r = lateCancelFee(policy, { fare: ctx.fare, scheduledFor: new Date(ride.scheduled_for), now: new Date(), driverAccepted: ride.status === 'accepted' })
  return { amount: r.amount, freeUntil: r.freeUntil, windowMin: policy.lateCancelWindowMin }
}

/** The advance-booking terms shown to a rider before they book (search lead time, change limit, late-cancel fee if on). */
export async function getAdvanceTerms() {
  const policy = await getAdvancePolicy()
  return {
    searchLeadMin: ADVANCE_BOOKING_DISPATCH_BUFFER_MINUTES,
    minAheadMin: MIN_ADVANCE_BOOKING_MINUTES,
    maxAheadDays: MAX_ADVANCE_BOOKING_DAYS,
    rescheduleMax: policy.rescheduleMax,
    lateCancel: lateCancelSummary(policy),
  }
}

/**
 * What cancelling would cost this rider right now, for the confirm sheet: the exact amount (0 = free), when the free period ends, and why.
 * Read-only; the cancel itself recomputes, so a stale preview can never under-charge.
 */
export async function getCancelPreview(userId: bigint, rideId: bigint) {
  const ride = await repo.getRideCoreById(rideId)
  if (!ride) throw Object.assign(new Error('Ride not found'), { httpStatus: 404 })
  if (BigInt(ride.user_id) !== userId) throw Object.assign(new Error('Forbidden'), { httpStatus: 403 })
  const canCancel = CANCELLABLE_BY_USER.has(ride.status)
  const stage = cancelStageFor(ride.status)
  let amount = 0
  let reason: 'none' | 'late_cancel' | 'arrived' = 'none'
  let freeUntil: Date | null = null
  let windowMin: number | null = null
  if (canCancel && stage === 'after_arrival') {
    const client = await pool.connect()
    try {
      amount = await readCancellationFee(client, BigInt(ride.category_id), ride.ride_type, ride.origin_city_id != null ? BigInt(ride.origin_city_id) : null, rideId, ride.trip_mode === 'city' ? 'city' : 'standard')
    } finally { client.release() }
    if (amount > 0) reason = 'arrived'
  } else if (canCancel) {
    const q = await lateCancelQuote(ride)
    amount = q.amount; freeUntil = q.freeUntil; windowMin = q.freeUntil ? q.windowMin : null
    if (amount > 0) reason = 'late_cancel'
  }
  return { canCancel, status: ride.status, fee: amount, reason, freeUntil: freeUntil?.toISOString() ?? null, windowMin }
}

export async function cancelRide(
  userId: bigint,
  rideId: bigint,
  reasonCode?: string,
  reason?: string,
) {
  const ride = await repo.getRideCoreById(rideId)
  if (!ride) throw Object.assign(new Error('Ride not found'), { httpStatus: 404 })
  if (BigInt(ride.user_id) !== userId) throw Object.assign(new Error('Forbidden'), { httpStatus: 403 })
  if (!CANCELLABLE_BY_USER.has(ride.status)) {
    throw Object.assign(new Error('Ride cannot be cancelled at this stage'), { httpStatus: 409 })
  }

  const stage = cancelStageFor(ride.status)
  // After arrival the rate card's cancellation fee applies (as always). Before that, an advance booking cancelled close to pickup after
  // a driver accepted may carry the admin-set late-cancel fee; it is off unless an admin turned it on.
  let lateFee = 0
  if (stage === 'after_acceptance') lateFee = (await lateCancelQuote(ride)).amount
  const feeApplicable = stage === 'after_arrival' || lateFee > 0

  const client = await pool.connect()
  try {
    await client.query('BEGIN')

    const upd = await client.query(
      `UPDATE rides SET status = 'cancelled', cancelled_at = now(), updated_at = now()
       WHERE id = $1 AND status = $2`,
      [rideId, ride.status]
    )
    if ((upd.rowCount ?? 0) === 0) {
      throw Object.assign(new Error('Ride status changed — please refresh'), { httpStatus: 409 })
    }

    let feeAmount = 0
    if (feeApplicable) {
      feeAmount = await chargeCancellationFee(client, ride, userId, rideId, lateFee > 0 ? lateFee : undefined)
      if (lateFee > 0) advanceBookingEventsTotal.inc({ event: 'late_fee_charged' })
    }

    await client.query(
      `INSERT INTO ride_cancellations
         (ride_id, actor, stage, cancelled_by_user_id, reason_code, reason, fee_applicable, fee_amount, fee_waived)
       VALUES ($1, 'user', $2, $3, $4, $5, $6, $7, false)`,
      [rideId, stage, userId, reasonCode ?? null, reason ?? null, feeApplicable, feeAmount]
    )

    await client.query(
      `INSERT INTO ride_status_history (ride_id, from_status, to_status, actor, actor_id)
       VALUES ($1, $2, 'cancelled', 'user', $3)`,
      [rideId, ride.status, userId]
    )

    // With a fee the ride did real work (the offer is used up); without one the offer goes back to the rider.
    await onRideCancelled(client, rideId, feeAmount > 0)

    if (stage === 'before_dispatch') {
      await client.query(
        `UPDATE ride_advance_meta SET status = 'cancelled' WHERE ride_id = $1`,
        [rideId]
      )
    }

    if (ride.driver_id) {
      await client.query(
        `UPDATE driver_sessions SET status = 'online'
         WHERE driver_id = $1 AND status = 'on_trip'`,
        [BigInt(ride.driver_id)]
      )
      await client.query(
        `UPDATE driver_location_snapshots SET is_available = true WHERE driver_id = $1`,
        [BigInt(ride.driver_id)]
      )
    }

    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }

  void callMasking.releaseForRide(rideId).catch((err: unknown) => {
    log.error({ err, rideId }, 'call-masking release failed')
  })

  if (ride.driver_id) void notifyRideEvent('ride_cancelled_by_rider', BigInt(ride.driver_id), rideId)
  socketEvents.sendRideStatusUpdate(rideId.toString(), {
    status: 'cancelled',
    cancelledBy: 'user',
    reasonCode: reasonCode ?? null,
  })

  // Ride was still broadcasting (no driver had accepted yet) — those drivers
  // never joined the ride:{id} room, so the status update above never reached
  // them. Without this, their incoming-request card sits until the broadcast
  // window times out on its own.
  if (stage === 'before_dispatch' || stage === 'before_acceptance') {
    const notifiedDriverIds = await repo.cancelAllAssignments(rideId)
    expireRideRequests(notifiedDriverIds, rideId, 'cancelled')
  }

  // Per-user daily cancellation counter — the §07 fixed-window pattern (INCR + EXPIRE
  // on first increment), same shape as ride-OTP lockout and SOS rate-limiting.
  // Flags excessive cancellers for review; deliberately does NOT block the cancellation
  // (a genuine repeat cancel must always succeed).
  try {
    const key = `cancel:daily:user:${userId}`
    const count = await withTimeout(redis.incr(key))
    if (count === 1) await withTimeout(redis.expire(key, 86400))
    if (count > 5) {
      // ponytail: a structured warn log IS the flag (queryable in Loki). Promote to a
      // dedicated table / higher-fee tier only if ops needs richer reporting.
      log.warn({ userId, count }, 'excessive cancellations in 24h — flagged for review')
    }
  } catch (err) {
    log.warn({ err, userId }, 'cancellation counter update failed')
  }

  return { success: true }
}

export async function cancelRideAsDriver(
  driverId: bigint,
  rideId: bigint,
  reasonCode?: string,
  reason?: string,
) {
  const ride = await repo.getRideCoreById(rideId)
  if (!ride) throw Object.assign(new Error('Ride not found'), { httpStatus: 404 })
  if (!ride.driver_id || BigInt(ride.driver_id) !== driverId) {
    throw Object.assign(new Error('Forbidden'), { httpStatus: 403 })
  }
  if (!CANCELLABLE_BY_DRIVER.has(ride.status)) {
    throw Object.assign(new Error('Ride cannot be cancelled at this stage'), { httpStatus: 409 })
  }

  // An advance booking is a promise of a pickup time: when its driver drops out, it goes back to being searched for instead of being
  // cancelled on the rider (see redispatchAfterDriverCancel). Any other ride, or one whose pickup time is long gone, cancels as before.
  if (await redispatchAfterDriverCancel(ride, driverId, reasonCode, reason)) {
    void callMasking.releaseForRide(rideId).catch((err: unknown) => log.error({ err, rideId }, 'call-masking release failed'))
    return { success: true, redispatched: true }
  }

  const stage = cancelStageFor(ride.status)

  const client = await pool.connect()
  try {
    await client.query('BEGIN')

    const upd = await client.query(
      `UPDATE rides SET status = 'cancelled', cancelled_at = now(), updated_at = now()
       WHERE id = $1 AND status = $2`,
      [rideId, ride.status]
    )
    if ((upd.rowCount ?? 0) === 0) {
      throw Object.assign(new Error('Ride status changed — please refresh'), { httpStatus: 409 })
    }

    await client.query(
      `INSERT INTO ride_cancellations
         (ride_id, actor, stage, cancelled_by_driver_id, reason_code, reason, fee_applicable, fee_amount, fee_waived)
       VALUES ($1, 'driver', $2, $3, $4, $5, false, 0, false)`,
      [rideId, stage, driverId, reasonCode ?? null, reason ?? null]
    )
    // A driver cancel never charges the rider, so their offer is given back.
    await onRideCancelled(client, rideId, false)

    await client.query(
      `INSERT INTO ride_status_history (ride_id, from_status, to_status, actor, actor_id)
       VALUES ($1, $2, 'cancelled', 'driver', $3)`,
      [rideId, ride.status, driverId]
    )

    await client.query(
      `UPDATE driver_sessions SET status = 'online'
       WHERE driver_id = $1 AND status = 'on_trip'`,
      [driverId]
    )
    await client.query(
      `UPDATE driver_location_snapshots SET is_available = true WHERE driver_id = $1`,
      [driverId]
    )

    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }

  void callMasking.releaseForRide(rideId).catch((err: unknown) => {
    log.error({ err, rideId }, 'call-masking release failed')
  })

  void notifyRideEvent('ride_cancelled_by_driver', BigInt(ride.user_id), rideId)
  socketEvents.sendRideStatusUpdate(rideId.toString(), {
    status: 'cancelled',
    cancelledBy: 'driver',
    reasonCode: reasonCode ?? null,
  })
  return { success: true }
}

// ── Mid-trip abort with partial-fare settlement ────────────────
// Distinct from cancelRideAsDriver: that function only ever runs pre-pickup
// (accepted/driver_arrived), where no fare is owed. Once in_progress, real
// distance has been driven and must be billed — so this marks the ride
// `completed` (not `cancelled`) and reuses the exact same partial-fare
// recalculation the round-trip early-termination path already performs,
// then falls through to the normal completion settlement pipeline.
// ponytail: the "why it ended early" reason lives in rides.review_reason
// (existing column) rather than a new ride_cancellations row — if ops needs
// richer reporting on this later (rate, by-reason breakdown), promote it to
// a dedicated table then.
// actualDistanceKm/actualDurationMin are supplied by the driver client (haversine
// pickup→current * 1.3 fudge factor), same trust contract as verifyEndOTP's
// optional params for normal completion — not recomputed server-side.
export async function endRideEarlyAsDriver(
  driverId: bigint,
  rideId: bigint,
  reasonCode: string,
  actualDistanceKm: number,
  actualDurationMin: number,
) {
  const ride = await repo.getRideCoreById(rideId)
  if (!ride) throw Object.assign(new Error('Ride not found'), { httpStatus: 404 })
  if (!ride.driver_id || BigInt(ride.driver_id) !== driverId) {
    throw Object.assign(new Error('Forbidden'), { httpStatus: 403 })
  }
  if (ride.status !== 'in_progress' && ride.status !== 'returning') {
    throw Object.assign(new Error('Ride is not in progress'), { httpStatus: 409 })
  }

  // A rental is a reserved block of time: ended early it is billed the quoted package fare (owner decision D7). It has no rate card
  // to recompute from, and what the driver app reports never changes the bill. One statement, so the fare is exactly the quote.
  let rentalFinal: number | null = null
  if (ride.ride_type === 'rental') {
    const billed = await pool.query<{ total_final: string }>(
      `UPDATE fare_snapshots
       SET actual_km = $2, actual_min = $3, total_final = total_estimated,
           status = 'final', finalised_at = now()
       WHERE ride_id = $1
         AND status = 'estimate'
       RETURNING total_final::text AS total_final`,
      [rideId, actualDistanceKm, actualDurationMin]
    )
    if (billed.rows[0]) {
      rentalFinal = parseFloat(billed.rows[0].total_final)
      await finaliseDiscount(pool, rideId)
    }
  }

  const snapRes = ride.ride_type === 'rental' ? null : await pool.query<{
    surge_multiplier: string
    stop_fare: string
    is_return_cab: boolean
    rate_per_km: string
    rate_per_min: string
    min_fare: string
    base_fare?: string
    return_rate_per_km: string | null
    total_estimated: string
    pricing_version?: number
    trip_hours?: string
    waiting_fare?: string
    hour_rate?: string | null
  }>(
    `SELECT fs.surge_multiplier, fs.stop_fare, fs.is_return_cab,
            rc.rate_per_km, rc.rate_per_min, rc.min_fare, rc.base_fare, rc.return_rate_per_km,
            fs.total_estimated, fs.pricing_version, fs.trip_hours, fs.waiting_fare, rc.hour_rate
     FROM fare_snapshots fs
     JOIN rate_cards rc ON rc.id = fs.rate_card_id
     WHERE fs.ride_id = $1`,
    [rideId]
  )
  const snap = snapRes?.rows[0]

  let finalFare: number | null = rentalFinal
  if (snap) {
    const recalc = calculateFare({
      rate_card: {
        rate_per_km:        parseFloat(snap.rate_per_km),
        rate_per_min:       parseFloat(snap.rate_per_min),
        min_fare:           parseFloat(snap.min_fare),
        base_fare:          parseFloat(snap.base_fare ?? '0'),
        return_rate_per_km: snap.return_rate_per_km != null ? parseFloat(snap.return_rate_per_km) : null,
      },
      ride_type:        'one_way', // no hour_surcharge on an aborted trip
      is_return_cab:    snap.is_return_cab,
      estimated_km:     actualDistanceKm,
      estimated_min:    actualDurationMin,
      stop_count:       0, // stop fares for reached stops are already baked into snap.stop_fare
      charge_per_stop:  0,
      trip_hours:       0,
      surge_multiplier: parseFloat(snap.surge_multiplier),
    })
    const stopFare = parseFloat(snap.stop_fare ?? '0')
    finalFare = Math.round((recalc.total + stopFare) * 100) / 100

    // Hourly window (pricing_version 2): the booked hours were reserved, so they are kept even
    // though the trip ended early. The cap below still holds (the quote already includes them).
    if (isHourlyRoundTrip({
      pricing_version: snap.pricing_version,
      trip_hours:      parseFloat(snap.trip_hours ?? '0'),
      hour_rate:       snap.hour_rate != null ? parseFloat(snap.hour_rate) : null,
    })) {
      finalFare = Math.round((finalFare + parseFloat(snap.waiting_fare ?? '0') * parseFloat(snap.surge_multiplier)) * 100) / 100
    }

    // Never charge more for an early-ended trip than the full originally-quoted
    // trip would have cost — closes the client-supplied-distance overcharge exploit
    // regardless of what actualDistanceKm/actualDurationMin the driver app sends.
    const totalEstimated = parseFloat(snap.total_estimated)
    finalFare = Math.min(finalFare, totalEstimated)

    await pool.query(
      `UPDATE fare_snapshots
       SET actual_km = $2, actual_min = $3, total_final = $4,
           status = 'final', finalised_at = now()
       WHERE ride_id = $1`,
      [rideId, actualDistanceKm, actualDurationMin, finalFare]
    )
    await finaliseDiscount(pool, rideId)
  }

  const completedAt = new Date().toISOString()
  const updated = await repo.updateRideStatusCAS(rideId, ride.status, 'completed', {
    completed_at:      completedAt,
    review_flagged_at: completedAt,
    review_reason:     `Ended early by driver: ${reasonCode}`,
  })
  if (!updated) {
    throw Object.assign(new Error('Ride already ended'), { httpStatus: 409 })
  }
  await repo.logStatusHistory({
    rideId, fromStatus: ride.status, toStatus: 'completed', actor: 'driver',
  })

  void callMasking.releaseForRide(rideId).catch((err: unknown) => {
    log.error({ err, rideId }, 'call-masking release failed')
  })

  await pool.query(
    `UPDATE driver_sessions SET status = 'online', trips_completed = trips_completed + 1
     WHERE driver_id = $1 AND status = 'on_trip'`,
    [driverId]
  )
  await pool.query(
    `UPDATE driver_location_snapshots SET is_available = true WHERE driver_id = $1`,
    [driverId]
  )

  const statusPayload: Record<string, unknown> = { status: 'completed', completedAt, endedEarly: true }
  if (finalFare !== null) statusPayload['finalFare'] = finalFare
  socketEvents.sendRideStatusUpdate(rideId.toString(), statusPayload)

  void settleRideCompletionPayment(rideId, driverId).catch((err: unknown) => {
    log.error({ err, rideId }, 'payment post-processing failed for early-ended ride')
  })
  void runSpotCheckAfterCompletion(driverId, rideId)

  return { success: true, rideId: rideId.toString(), ...(finalFare !== null ? { finalFare } : {}) }
}

// ── Stuck ride resolution (sweeper timeout + admin override) ──

export async function forceResolveRide(
  rideId: bigint,
  outcome: 'completed' | 'cancelled',
  actor: 'admin' | 'timeout',
  note?: string,
  actorId?: bigint,
) {
  const ride = await repo.getRideCoreById(rideId)
  if (!ride) throw Object.assign(new Error('Ride not found'), { httpStatus: 404 })
  if (ride.status !== 'in_progress' && ride.status !== 'returning') {
    throw Object.assign(new Error('Ride is not in progress'), { httpStatus: 409 })
  }

  const timestampField = outcome === 'completed' ? 'completed_at' : 'cancelled_at'

  const client = await pool.connect()
  try {
    await client.query('BEGIN')

    const upd = await client.query(
      `UPDATE rides SET status = $2, ${timestampField} = now(), review_flagged_at = NULL, updated_at = now()
       WHERE id = $1 AND status = $3`,
      [rideId, outcome, ride.status]
    )
    if ((upd.rowCount ?? 0) === 0) {
      throw Object.assign(new Error('Ride status changed — please refresh'), { httpStatus: 409 })
    }

    await client.query(
      `INSERT INTO ride_status_history (ride_id, from_status, to_status, actor, actor_id, note)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [rideId, ride.status, outcome, actor, actorId ?? null, note ?? null]
    )

    // Forced completion skips whatever stops the driver never resolved, so the
    // ride record doesn't claim stops are still pending on a completed trip.
    if (outcome === 'completed') {
      await client.query(
        `UPDATE ride_stops SET status = 'skipped', updated_at = now()
         WHERE ride_id = $1 AND status = 'pending'`,
        [rideId]
      )
    }

    if (outcome === 'cancelled') await releaseForRide(client, rideId, `ride ${actor} cancelled`)

    if (ride.driver_id) {
      const tripsIncrement = outcome === 'completed' ? ', trips_completed = trips_completed + 1' : ''
      await client.query(
        `UPDATE driver_sessions SET status = 'online'${tripsIncrement}
         WHERE driver_id = $1 AND status = 'on_trip'`,
        [BigInt(ride.driver_id)]
      )
      await client.query(
        `UPDATE driver_location_snapshots SET is_available = true WHERE driver_id = $1`,
        [BigInt(ride.driver_id)]
      )
    }

    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }

  void callMasking.releaseForRide(rideId).catch((err: unknown) => {
    log.error({ err, rideId }, 'call-masking release failed')
  })

  socketEvents.sendRideStatusUpdate(rideId.toString(), { status: outcome, resolvedBy: actor })

  // Completed rides need a final fare + payment/commission settlement, same as
  // a normal end-OTP completion. No GPS/actuals exist on this path, so the
  // booked estimate (+ metered one-way stop wait) is the final fare.
  // ponytail: no distance/overage reconciliation — ops can adjust via review if needed.
  if (outcome === 'completed' && ride.driver_id) {
    const driverId = BigInt(ride.driver_id)
    try {
      const wait = ride.ride_type === 'one_way' ? await repo.getStopWaitTotal(rideId) : 0
      // The wait at the pickup (recorded when the trip started) and any airport toll are owed on every ride type, however the trip ends.
      // No night allowance here: this trip has no real end time (a stuck ride can be resolved days later), so billing nights up to the moment
      // an admin clicked resolve would charge for time nobody drove. Ops can add it by hand if the trip really ran through a night.
      const pickupWait = (await repo.getPickupWaitCharge(rideId)) + (await settleToll(rideId))
      await pool.query(
        `UPDATE fare_snapshots
         SET total_final = round(total_estimated + $2::numeric + $3::numeric, 2),
             status = 'final', finalised_at = now()
         WHERE ride_id = $1`,
        [rideId, wait, pickupWait]
      )
      await finaliseDiscount(pool, rideId)
    } catch (err) {
      log.error({ err, rideId }, 'force-complete fare finalisation failed')
    }
    void settleRideCompletionPayment(rideId, driverId).catch((err: unknown) => {
      log.error({ err, rideId }, 'payment post-processing failed for force-completed ride')
    })
  }
  return { success: true }
}

// ── Admin manual driver assignment ──────────────────────────────

export async function getRideAssignCandidates(
  rideId: bigint,
  opts: { search?: string; onlineOnly?: boolean; driverId?: bigint; limit?: number } = {},
) {
  const ride = await repo.getRideCoreById(rideId)
  if (!ride) throw Object.assign(new Error('Ride not found'), { httpStatus: 404 })
  if (!ride.origin_city_id) {
    throw Object.assign(new Error('Ride has no origin city'), { httpStatus: 409 })
  }

  const categoryIds = await repo.getEligibleDriverCategoryIds(ride.category_id)
  const minWalletBalance = await getMinWalletBalance()

  const list = await repo.getAssignCandidates({
    cityId: ride.origin_city_id,
    rideLat: ride.origin_lat,
    rideLng: ride.origin_lng,
    categoryIds,
    minWalletBalance,
    ...opts,
  })
  // How often each driver handed a reserved booking back late in the last 30 days (a warning for ops, not a rule).
  const late = await lateReleaseCounts(list.map((c) => BigInt(c.driver_id))).catch(() => new Map<string, number>())
  return list.map((c) => ({ ...c, late_releases: late.get(c.driver_id) ?? 0 }))
}

/** Same as the dispatch desk's EARLY_ASSIGN_MINUTES: closer than this to the dispatch window, an assignment is not treated as early. */
const EARLY_ASSIGN_MARGIN_MIN = 10

export async function adminAssignDriver(
  rideId: bigint,
  driverId: bigint,
  mode: 'request' | 'force',
  overrideEligibility: boolean,
  adminId: bigint,
): Promise<{ success: true; mode: 'request' | 'force'; reserved?: true }> {
  // Rich (not Core): the manual-offer socket payload below needs total_estimated.
  const ride = await repo.getRideById(rideId)
  if (!ride) throw Object.assign(new Error('Ride not found'), { httpStatus: 404 })
  if (!['scheduled', 'requested', 'no_drivers'].includes(ride.status)) {
    throw Object.assign(new Error('Ride is not open for assignment'), { httpStatus: 409 })
  }

  // A booking whose pickup is still ahead of its dispatch window is not put on the driver now: accepting it would lock them out of every other
  // ride until the pickup and leave the ride "accepted" for days. It becomes a reservation instead (the driver stays free, is reminded, and the
  // ride goes live at the normal time). "Book" counts as the driver's yes; "Ask" waits for them to confirm in the app. They need not be online.
  // (Within the last few minutes before dispatch it stays a normal assignment, as the dispatch desk's early-assign warning also says.)
  if (ride.status === 'scheduled' && await repo.isAdvanceNotYetDue(rideId, EARLY_ASSIGN_MARGIN_MIN)) {
    await reserveDriver(rideId, driverId, adminId, null, overrideEligibility)
    // The reservation stands even if the confirmation cannot be recorded: the driver can still confirm in the app.
    if (mode === 'force') await confirmReservation(driverId, rideId).catch((err: unknown) => log.warn({ err, rideId }, 'reserved, confirmation not recorded'))
    return { success: true, mode, reserved: true }
  }

  // Look the chosen driver up by id. Scanning the picker's capped, distance-ranked list would refuse any driver past the nearest 50.
  const candidates = await getRideAssignCandidates(rideId, { driverId })
  const candidate = candidates.find(c => c.driver_id === driverId.toString())
  if (!candidate) throw Object.assign(new Error('Driver not found in this city'), { httpStatus: 404 })

  // is_online is a hard gate — there is nowhere to route the assignment
  // without an active session — never bypassable by overrideEligibility.
  if (!candidate.is_online) {
    throw Object.assign(new Error('Driver must be online to be assigned'), { httpStatus: 422 })
  }
  if (!candidate.eligible && !overrideEligibility) {
    throw Object.assign(new Error('Driver is not eligible — pass overrideEligibility to force'), { httpStatus: 422 })
  }

  // Putting a driver on a ride that runs into their reserved booking is a decision for ops, so it needs the override.
  if (!overrideEligibility) {
    const clash = await reservationClash(driverId, rideId)
    if (clash) throw httpError(409, `This driver is reserved for a booking at ${fmtClock(clash.at)} that this ride would run into`, 'RESERVATION_CLASH')
  }

  let workingRide = ride
  if (ride.status !== 'requested') {
    const updated = await repo.updateRideStatusCAS(rideId, ride.status, 'requested')
    if (!updated) throw Object.assign(new Error('Ride status changed — please refresh'), { httpStatus: 409 })
    workingRide = updated
    await repo.logStatusHistory({
      rideId, fromStatus: ride.status, toStatus: 'requested',
      actor: 'admin', actorId: adminId, note: 'Opened for manual assignment',
    })
  }

  const cancelledDriverIds = await repo.cancelAllAssignments(rideId)
  expireRideRequests(cancelledDriverIds, rideId, 'assigned')

  const sessionId = BigInt(candidate.session_id!)
  const billingMode = await repo.getCityBillingMode(workingRide.origin_city_id!)

  if (mode === 'force') {
    await repo.createRideAssignment({ rideId, driverId, sessionId, expiresAt: new Date(), broadcastRound: 0 })

    const cancelledOnAccept = await repo.acceptAssignment(rideId, driverId, billingMode)
    if (cancelledOnAccept === false) {
      throw Object.assign(new Error('Ride was accepted by another driver — please refresh'), { httpStatus: 409 })
    }
    expireRideRequests(cancelledOnAccept, rideId, 'assigned')
    await startAssignment(rideId, driverId, 'ops')

    const graceMs = FORCE_ASSIGN_GRACE_MINUTES * 60_000
    const job = await queues[QUEUE_NAMES.DISPATCH].add(
      'force_assign_grace_check',
      { rideId: rideId.toString(), driverId: driverId.toString() },
      { delay: graceMs, attempts: 1, removeOnComplete: true }
    )
    if (job.id) await repo.setForceAssignGraceJob(rideId, job.id)

    await repo.logStatusHistory({
      rideId, fromStatus: 'requested', toStatus: 'accepted',
      actor: 'admin', actorId: adminId, note: `Force-assigned to driver ${driverId}`,
    })

    socketEvents.sendDriverAssigned(rideId.toString(), { rideId: rideId.toString(), driverId: driverId.toString() })
    // Read again: only now does the ride carry the driver's name. A failed read must not fail an assignment that has happened.
    queueRiderAcceptedNotice(rideId, await repo.getRideById(rideId).catch(() => null))
    await notifyOwner({
      ownerType: 'driver', ownerId: driverId, type: 'ride_force_assigned',
      title: 'Ocar assigned you a ride', body: `Pickup: ${workingRide.origin_address ?? 'see the ride'}. Tap to open it.`,
      rideId, tag: `ride-${rideId}`, channelId: await assignedRideChannel(driverId),
    })
    return { success: true, mode: 'force' }
  }

  const timeoutSeconds = MANUAL_ASSIGN_REQUEST_TIMEOUT_SECONDS
  const expiresAt = new Date(Date.now() + timeoutSeconds * 1000)
  await repo.createRideAssignment({ rideId, driverId, sessionId, expiresAt, broadcastRound: 0 })
  await withTimeout(redis.set(rideAckKey(rideId.toString(), driverId.toString()), '1', 'EX', timeoutSeconds + 30))

  socketEvents.sendRideRequest(driverId.toString(), {
    rideId: rideId.toString(),
    pickup: workingRide.origin_address ?? 'Pickup location',
    drop: workingRide.destination_address ?? 'Destination',
    pickupLat: workingRide.origin_lat,
    pickupLng: workingRide.origin_lng,
    distanceToPickup: Math.round(candidate.distance_metres ?? 0),
    estimatedFare: driverFare(workingRide),
    rideType: workingRide.ride_type,
    isReturnCab: workingRide.is_return_cab,
    expiresAt: expiresAt.toISOString(),
    timeoutSeconds,
    assignedByOps: true,
  })

  // Fallback: processBroadcast() already no-ops when the ride is no longer
  // 'requested', so firing this unconditionally is safe — it only actually
  // rebroadcasts if the manual offer above was declined/timed out.
  // Deterministic jobId scoped to the ride: if the admin re-assigns the same
  // ride to a different driver while this offer is still pending, we cancel
  // the stale fallback below instead of leaving two fallback timers in flight
  // (the earlier one could otherwise broadcast over the new manual offer).
  const fallbackJobId = `manual-assign-fallback-${rideId}`
  const existingFallback = await queues[QUEUE_NAMES.DISPATCH].getJob(fallbackJobId)
  if (existingFallback) {
    await existingFallback.remove().catch(() => {})
  }
  // The offer stays 'offered' for its whole window so the driver can accept it. Once the window has passed,
  // processBroadcast (the fallback below) marks it expired through repo.expireLapsedOffers, which keeps the audit
  // trail honest. Expiring it here, straight after creating it, made every manual offer impossible to accept.
  await queues[QUEUE_NAMES.DISPATCH].add(
    'broadcast_ride',
    {
      rideId: rideId.toString(),
      categoryId: workingRide.category_id.toString(),
      originLat: workingRide.origin_lat,
      originLng: workingRide.origin_lng,
      rideType: workingRide.ride_type,
      isReturnCab: workingRide.is_return_cab,
      broadcastRound: 1,
    },
    { delay: (timeoutSeconds + 2) * 1000, attempts: 1, removeOnComplete: true, jobId: fallbackJobId }
  )

  // Only log this when the ride was already 'requested' on entry — otherwise
  // the CAS-transition block above already logged a history row for this
  // same admin action, and this would just be a same-status duplicate.
  if (ride.status === 'requested') {
    await repo.logStatusHistory({
      rideId, fromStatus: workingRide.status, toStatus: workingRide.status,
      actor: 'admin', actorId: adminId, note: `Manually offered to driver ${driverId}, awaiting response`,
    })
  }
  await notifyOwner({
    ownerType: 'driver', ownerId: driverId, type: 'ride_manual_request',
    title: 'Ride assigned to you', body: 'An admin has selected you for a ride — respond within 30s.',
    rideId, tag: `ride-${rideId}`,
  })

  return { success: true, mode: 'request' }
}

export async function forceAssignGraceCheck(rideId: bigint, driverId: bigint): Promise<void> {
  const hasActivity = await repo.hasRideGpsActivity(rideId, driverId)
  if (hasActivity) {
    await repo.clearForceAssignGraceJob(rideId)
    return
  }

  const ride = await repo.getRideCoreById(rideId)
  if (!ride || ride.status !== 'accepted' || !ride.driver_id || BigInt(ride.driver_id) !== driverId) return
  // A booking taken long before its pickup has no reason to show GPS yet; reverting it would also search for a new driver right now.
  if (ride.scheduled_for && await repo.isAdvanceNotYetDue(rideId)) { await repo.clearForceAssignGraceJob(rideId); return }

  const reverted = await repo.revertForceAssign(rideId, driverId)
  if (!reverted) return

  await repo.logStatusHistory({
    rideId, fromStatus: 'accepted', toStatus: 'requested', actor: 'system',
    note: `Force-assigned driver ${driverId} showed no activity within the grace period — reverted to unassigned`,
  })

  socketEvents.sendRideStatusUpdate(rideId.toString(), { status: 'requested', reason: 'force_assign_reverted' })

  // Both people are told. The types are ones installed apps already know how to open: the driver goes Home, the rider to the ride.
  // Best effort: a failed message must not stop the new search below.
  await Promise.allSettled([
    notifyOwner({
      ownerType: 'driver', ownerId: driverId, type: 'ride_cancelled', rideId,
      title: 'Ride taken off you', body: 'We did not see you start the assigned ride, so we are giving it to another driver.',
    }),
    notifyOwner({
      ownerType: 'user', ownerId: BigInt(ride.user_id), type: 'advance_searching', rideId,
      title: 'Finding you another driver', body: 'Your booking is safe. You do not need to do anything.',
    }),
  ])

  await notifyAllAdmins({
    type: 'force_assign_reverted',
    title: 'Force-assigned ride reverted',
    body: `Ride #${rideId} was force-assigned but the driver never responded — it's unassigned again.`,
    rideId,
  }).catch(() => {})

  await queues[QUEUE_NAMES.DISPATCH].add(
    'broadcast_ride',
    {
      rideId: rideId.toString(),
      categoryId: ride.category_id.toString(),
      originLat: ride.origin_lat,
      originLng: ride.origin_lng,
      rideType: ride.ride_type,
      isReturnCab: ride.is_return_cab,
      broadcastRound: 1,
    },
    { delay: 0, attempts: 2, removeOnComplete: true }
  )
}

// ── Orphaned-ride sweep (cleanup worker) ────────────────────────

export async function expireStaleRequestedRide(rideId: bigint, note = 'auto-expired: no broadcast resolution', releaseOffer = false) {
  // The dispatch watchdog (releaseOffer) found an advance booking whose rounds ended with no live offer: search again instead of closing it.
  if (releaseOffer) {
    const live = await repo.getRideCoreById(rideId)
    if (live && live.status === 'requested' && live.scheduled_for && await keepSearchingAdvance(live, broadcastDataFor(live))) return
  }
  // Only a ride that is still 'requested' may expire; one a driver accepted a moment ago must be left alone.
  const expired = await repo.updateRideStatusCAS(rideId, 'requested', 'no_drivers')
  if (!expired) return
  // The watchdog path gives the rider's offer back (best effort; the stale-reservation sweep is the backstop), as the last broadcast round does.
  if (releaseOffer) await releaseForRide(pool, rideId, 'no drivers').catch((err: unknown) => log.error({ err, rideId }, 'offer release failed'))
  await repo.logStatusHistory({
    rideId,
    fromStatus: 'requested',
    toStatus:   'no_drivers',
    actor:      'system',
    note,
  })
  socketEvents.sendRideStatusUpdate(rideId.toString(), { status: 'no_drivers' })
  const noDriversRide = await repo.getRideCoreById(rideId)
  if (noDriversRide) {
    if (noDriversRide.scheduled_for) void tellNoDrivers(BigInt(noDriversRide.user_id), rideId, new Date(noDriversRide.scheduled_for))
    else void notifyRideEvent('ride_no_drivers', BigInt(noDriversRide.user_id), rideId)
  }
}

export async function expireStaleAcceptedOrArrivedRide(
  rideId: bigint,
  status: 'accepted' | 'driver_arrived',
  driverId: bigint,
) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')

    const upd = await client.query(
      `UPDATE rides SET status = 'cancelled', cancelled_at = now(), updated_at = now()
       WHERE id = $1 AND status = $2`,
      [rideId, status]
    )
    if ((upd.rowCount ?? 0) === 0) {
      await client.query('ROLLBACK')
      return // already resolved by someone else — no-op
    }

    await client.query(
      `INSERT INTO ride_cancellations
         (ride_id, actor, stage, reason_code, fee_applicable, fee_amount, fee_waived)
       VALUES ($1, 'system', $2, 'auto_timeout', false, 0, false)`,
      [rideId, cancelStageFor(status)]
    )

    await client.query(
      `INSERT INTO ride_status_history (ride_id, from_status, to_status, actor, note)
       VALUES ($1, $2, 'cancelled', 'timeout', 'auto-cancelled: abandoned before in_progress')`,
      [rideId, status]
    )
    await client.query(`UPDATE ride_advance_meta SET status = 'cancelled', search_until = NULL WHERE ride_id = $1`, [rideId])
    await releaseForRide(client, rideId, 'auto timeout') // the rider's offer goes back to them

    await client.query(
      `UPDATE driver_sessions SET status = 'online'
       WHERE driver_id = $1 AND status = 'on_trip'`,
      [driverId]
    )
    await client.query(
      `UPDATE driver_location_snapshots SET is_available = true WHERE driver_id = $1`,
      [driverId]
    )

    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }

  void callMasking.releaseForRide(rideId).catch((err: unknown) => {
    log.error({ err, rideId }, 'call-masking release failed')
  })

  socketEvents.sendRideStatusUpdate(rideId.toString(), { status: 'cancelled', cancelledBy: 'system' })
  void notifyRideEvent('ride_cancelled_timeout', driverId, rideId)
  const timedOutRide = await repo.getRideCoreById(rideId)
  if (timedOutRide) void notifyRideEvent('ride_cancelled_by_system', BigInt(timedOutRide.user_id), rideId)
}

// Row used to settle a round trip at end-of-trip. Numeric columns arrive as strings from pg.
interface RoundTripSnapshot {
  surge_multiplier:         string
  stop_fare:                string
  stop_count:               number | null
  is_return_cab:            boolean
  estimated_km:             string
  trip_hours:               string
  pricing_version:          number
  waiting_fare:             string
  rate_per_km:              string
  rate_per_min:             string
  min_fare:                 string
  base_fare?:               string
  return_rate_per_km:       string | null
  hour_rate:                string | null
  km_per_day:               string | null
  driver_allowance_per_day: string | null
}

async function loadRoundTripSnapshot(rideId: bigint): Promise<RoundTripSnapshot | undefined> {
  const res = await pool.query<RoundTripSnapshot>(
    `SELECT fs.surge_multiplier, fs.stop_fare, fs.stop_count, fs.is_return_cab,
            fs.estimated_km, fs.trip_hours, fs.pricing_version, fs.waiting_fare,
            rc.rate_per_km, rc.rate_per_min, rc.min_fare, rc.base_fare, rc.return_rate_per_km,
            rc.hour_rate, rc.km_per_day, rc.driver_allowance_per_day
     FROM fare_snapshots fs
     JOIN rate_cards rc ON rc.id = fs.rate_card_id
     WHERE fs.ride_id = $1`,
    [rideId]
  )
  return res.rows[0]
}

export async function verifyEndOTP(
  driverId: bigint,
  rideId: bigint,
  otp: string,
  actualDistanceKm?: number,
  actualDurationMin?: number,
  actualEndLat?: number,
  actualEndLng?: number
) {
  // Rich (not Core): the completion notification below needs user_phone/driver_name.
  const ride = await repo.getRideForDriverAction(rideId, driverId)
  if (!ride) throw httpError(404, 'Ride not found', 'RIDE_NOT_FOUND')
  if (!ride.driver_id || BigInt(ride.driver_id) !== driverId) {
    throw httpError(403, 'Not your ride', 'FORBIDDEN')
  }
  if (ride.status !== 'in_progress' && ride.status !== 'returning') {
    throw httpError(409, 'Ride not in progress', 'RIDE_NOT_IN_PROGRESS')
  }

  const stops = await repo.getRideStops(rideId)
  if (stops.some(s => s.status === 'pending')) {
    throw httpError(409, 'Ride has pending stops', 'RIDE_HAS_PENDING_STOPS')
  }

  const attemptNumber = await checkRideOtpAttempts(rideId, 'end')

  const valid = ride.end_otp_hash != null && hashOtp(otp) === ride.end_otp_hash

  await pool.query(
    `INSERT INTO ride_otp_events
       (ride_id, otp_type, event, actor_role, attempt_number)
     VALUES ($1,'trip_end',$2,'driver',$3)`,
    [rideId, valid ? 'verified' : 'failed', attemptNumber]
  )

  if (!valid) throw httpError(422, 'Invalid OTP', 'INVALID_OTP')

  await clearRideOtpAttempts(rideId, 'end')
  await withTimeout(redis.del(endOtpKey(rideId.toString())))

  const completedAt = new Date().toISOString()

  // GPS-breadcrumb-derived distance/duration for round_trip fare reconciliation
  // (see calculateFare call below) — falls back to the client-reported values
  // when there isn't enough GPS data (see getGpsTrackedDistanceKm).
  const gpsDistanceKm = (ride.ride_type === 'round_trip' || ride.ride_type === 'rental') && ride.started_at != null
    ? await repo.getGpsTrackedDistanceKm(rideId, new Date(ride.started_at), { skipCeiling: ride.ride_type === 'rental' })
    : null
  const gpsDurationMin = ride.started_at != null
    ? (new Date(completedAt).getTime() - new Date(ride.started_at).getTime()) / 60000
    : null

  // Single winner: two concurrent end-OTP submits both pass the status read above, but only one can flip the
  // row out of in_progress/returning. The loser stops here, before any fare, session or settlement work, so a
  // double tap can no longer complete (and settle) the same ride twice.
  const completed = await repo.updateRideStatusCAS(rideId, ['in_progress', 'returning'], 'completed', {
    completed_at:        completedAt,
    actual_distance_km:  actualDistanceKm  ?? null,
    actual_duration_min: actualDurationMin ?? null,
    review_flagged_at:   null,
    review_reason:       null,
  })
  if (!completed) throw httpError(409, 'Ride is not in progress', 'RIDE_NOT_IN_PROGRESS')

  await repo.logStatusHistory({
    rideId,
    fromStatus: ride.status,
    toStatus:   'completed',
    actor:      'ride_completion',
  })

  void callMasking.releaseForRide(rideId).catch((err: unknown) => {
    log.error({ err, rideId }, 'call-masking release failed')
  })

  let finalFare: number | null = null

  // Round trips: one snapshot read drives both the legacy per-day reconcile and the hourly
  // window settlement. `hourly` = quoted under pricing_version 2 (see isHourlyRoundTrip).
  const rtSnap = ride.ride_type === 'round_trip' ? await loadRoundTripSnapshot(rideId) : undefined
  const hourlyRate = rtSnap?.hour_rate != null ? parseFloat(rtSnap.hour_rate) : null
  const bookedHours = rtSnap ? parseFloat(rtSnap.trip_hours) : 0
  const hourly = rtSnap != null && ride.started_at != null &&
    isHourlyRoundTrip({ pricing_version: rtSnap.pricing_version, trip_hours: bookedHours, hour_rate: hourlyRate })

  // Rental: package fare + overage beyond the package's km/hours, measured
  // from GPS breadcrumbs and server timestamps — not the client-reported actuals, which
  // are optional and unreliable. Time is always billable; km only when GPS is trustworthy.
  let rentalSettled = false
  if (ride.ride_type === 'rental' && gpsDurationMin != null) {
    const rental = await repo.getRentalSettlementInputs(rideId)
    if (rental) {
      const s = settleRentalFare({
        pkg: {
          km_limit:         parseFloat(rental.km_limit),
          duration_minutes: rental.duration_minutes,
          extra_per_km:     parseFloat(rental.extra_per_km),
          extra_per_min:    parseFloat(rental.extra_per_min),
        },
        base_fare:        parseFloat(rental.base_fare),
        surge_multiplier: parseFloat(rental.surge_multiplier),
        gps_km:           gpsDistanceKm,
        elapsed_min:      gpsDurationMin,
        max_avg_kmh:      RENTAL_MAX_PLAUSIBLE_AVG_KMH,
      })
      // actual_km is the GPS-measured value only — never the client's straight-line
      // estimate, so a reviewer can trust that a non-null value was actually measured.
      await pool.query(
        `UPDATE fare_snapshots
         SET actual_km      = $2,
             actual_min     = $3,
             overage_km     = $4,
             overage_min    = $5,
             overage_fare   = $6,
             total_final    = $7,
             status         = 'final',
             finalised_at   = now()
         WHERE ride_id = $1`,
        [rideId, s.measured_km, gpsDurationMin, s.overage_km, s.overage_min, s.overage_fare, s.total]
      )
      await finaliseDiscount(pool, rideId)
      finalFare = s.total
      rentalSettled = true
      if (s.review_reason) await repo.flagRideForReview(rideId, s.review_reason)
    }
  }

  // Hourly rides settle even when the driver app reported no actuals (driver-mobile sends only
  // the code): the booked hours and overtime come from server timestamps, not client numbers.
  if (!rentalSettled && ((actualDistanceKm != null && actualDurationMin != null) || hourly)) {
    const reportedKm  = actualDistanceKm  ?? gpsDistanceKm  ?? 0
    const reportedMin = actualDurationMin ?? gpsDurationMin ?? 0
    let totalFinal: number | null = null
    let earlyTermKm:  number | null = null
    let earlyTermMin: number | null = null
    let billedKm  = reportedKm
    let billedMin = reportedMin

    // Round trip: reconcile against ACTUAL km/duration, not just the estimate.
    // Two cases:
    //   - Driver ended >500m from origin → the return leg wasn't actually
    //     driven; treat it as an early termination (existing logic below,
    //     unchanged: bills what was driven + a straight-line estimate of the
    //     remaining return distance, at one_way rates, no driver allowance).
    //   - Otherwise (normal completion, or no end-coordinates supplied) →
    //     recalculate with the real round_trip package formula against
    //     actualDistanceKm/actualDurationMin, so overage km and extra days
    //     actually get billed instead of silently falling back to the estimate.
    if (ride.ride_type === 'round_trip') {
      let metres = 0
      let hasEndCoords = false
      if (actualEndLat != null && actualEndLng != null) {
        hasEndCoords = true
        const distRes = await pool.query<{ metres: string }>(
          `SELECT ST_Distance(
             ST_SetSRID(ST_MakePoint($1::float8, $2::float8), 4326)::geography,
             ST_SetSRID(ST_MakePoint($3::float8, $4::float8), 4326)::geography
           ) AS metres`,
          [actualEndLng, actualEndLat, ride.origin_lng, ride.origin_lat]
        )
        metres = parseFloat(distRes.rows[0]?.metres ?? '0')
      }

      const isEarlyTermination = hasEndCoords && metres > 500

      const snap = rtSnap

      if (snap && isEarlyTermination) {
        const returnKm  = metres / 1000
        const returnMin = returnKm / 0.5  // assume 30 km/h for return leg

        // Use PostGIS distance as the driven km — actualDistanceKm points at the
        // booked destination, not the actual early-stop location, so it would overcharge.
        const drivenKm = metres / 1000
        billedKm  = drivenKm + returnKm
        billedMin = reportedMin + returnMin

        const recalc = calculateFare({
          rate_card: {
            rate_per_km:         parseFloat(snap.rate_per_km),
            rate_per_min:        parseFloat(snap.rate_per_min),
            min_fare:            parseFloat(snap.min_fare),
            base_fare:           parseFloat(snap.base_fare ?? '0'),
            return_rate_per_km:  snap.return_rate_per_km != null ? parseFloat(snap.return_rate_per_km) : null,
          },
          ride_type:        'one_way',  // no driver allowance on early termination
          is_return_cab:    snap.is_return_cab,
          estimated_km:     billedKm,
          estimated_min:    billedMin,
          stop_count:       0,
          charge_per_stop:  0,
          trip_hours:       0,
          surge_multiplier: parseFloat(snap.surge_multiplier),
        })

        // Stops were already driven — add the pre-computed stop_fare unchanged
        const stopFare = parseFloat(snap.stop_fare ?? '0')
        totalFinal     = Math.round((recalc.total + stopFare) * 100) / 100
        // Hourly window: the booked hours were reserved whether or not the rider used them (no refund).
        if (hourly) {
          totalFinal = Math.round((totalFinal + parseFloat(snap.waiting_fare) * parseFloat(snap.surge_multiplier)) * 100) / 100
        }
        earlyTermKm    = Math.round(returnKm  * 100) / 100
        earlyTermMin   = Math.round(returnMin * 100) / 100
      } else if (snap && hourly) {
        // Hourly window: the quote stands (booked hours are not refunded), and only km driven
        // beyond the quoted route add to it, so with no extra km the final equals the quote.
        const stopCount = snap.stop_count ?? 0
        const stopFare  = parseFloat(snap.stop_fare ?? '0')
        billedKm  = Math.max(parseFloat(snap.estimated_km) * 2, gpsDistanceKm ?? reportedKm)
        billedMin = gpsDurationMin ?? reportedMin
        const recalc = calculateFare({
          rate_card: {
            rate_per_km:        parseFloat(snap.rate_per_km),
            rate_per_min:       parseFloat(snap.rate_per_min),
            min_fare:           parseFloat(snap.min_fare),
            base_fare:          parseFloat(snap.base_fare ?? '0'),
            return_rate_per_km: snap.return_rate_per_km != null ? parseFloat(snap.return_rate_per_km) : null,
            hour_rate:          hourlyRate,
          },
          ride_type:        'round_trip',
          pricing_version:  2,
          is_return_cab:    snap.is_return_cab,
          estimated_km:     billedKm,
          estimated_min:    billedMin,
          stop_count:       stopCount,
          charge_per_stop:  stopCount > 0 ? stopFare / stopCount : 0,
          trip_hours:       bookedHours,
          surge_multiplier: parseFloat(snap.surge_multiplier),
        })
        totalFinal = recalc.total
      } else if (snap) {
        // Normal completion: recalculate the real round_trip package fare
        // against what was actually driven, instead of defaulting to the
        // booking-time estimate.
        const recalc = calculateFare({
          rate_card: {
            rate_per_km:  parseFloat(snap.rate_per_km),
            rate_per_min: parseFloat(snap.rate_per_min),
            min_fare:     parseFloat(snap.min_fare),
            base_fare:    parseFloat(snap.base_fare ?? '0'),
            return_rate_per_km:       snap.return_rate_per_km != null ? parseFloat(snap.return_rate_per_km) : null,
            km_per_day:               snap.km_per_day != null ? parseFloat(snap.km_per_day) : null,
            driver_allowance_per_day: snap.driver_allowance_per_day != null ? parseFloat(snap.driver_allowance_per_day) : null,
          },
          ride_type:        'round_trip',
          is_return_cab:    snap.is_return_cab,
          // Prefer GPS-breadcrumb-derived distance/duration over the
          // client-reported values — the driver app currently sends a
          // one-way straight-line estimate to the destination, not the
          // actual round-trip distance driven, so trusting it directly
          // would keep the same under-billing bug this branch exists to fix.
          estimated_km:     gpsDistanceKm ?? reportedKm,
          estimated_min:    gpsDurationMin ?? reportedMin,
          stop_count:       0, // stop fares already baked into snap.stop_fare
          charge_per_stop:  0,
          trip_hours:       (gpsDurationMin ?? reportedMin) / 60,
          surge_multiplier: parseFloat(snap.surge_multiplier),
        })

        const stopFare = parseFloat(snap.stop_fare ?? '0')
        totalFinal = Math.round((recalc.total + stopFare) * 100) / 100
        // Keep the stored actual_km/actual_min consistent with whatever was
        // actually used to compute the fare above.
        billedKm  = gpsDistanceKm  ?? reportedKm
        billedMin = gpsDurationMin ?? reportedMin

        // Flag for ops review: GPS breadcrumb data was insufficient, so this
        // fare had to fall back to the unreliable client-reported distance.
        if (gpsDistanceKm == null) {
          await repo.flagRideForReview(
            rideId,
            'Round-trip fare reconciled against client-reported distance — GPS breadcrumb data unavailable'
          )
        }
      }
    }

    // Hourly window: bill time past booked hours + grace on top of the settled fare.
    let overtimeMin: number | null = null
    let overtimeFare = 0
    if (hourly && totalFinal != null && hourlyRate != null && ride.started_at != null) {
      const ot = settleRoundTripOvertime({
        started_at: ride.started_at, completed_at: completedAt, booked_hours: bookedHours, hour_rate: hourlyRate,
      })
      overtimeMin  = ot.overtime_min
      overtimeFare = ot.overtime_fare
      totalFinal   = Math.round((totalFinal + overtimeFare) * 100) / 100
      if (ot.review_reason) await repo.flagRideForReview(rideId, ot.review_reason)
    }

    await pool.query(
      `UPDATE fare_snapshots
       SET actual_km               = $2,
           actual_min              = $3,
           total_final             = COALESCE($4::numeric, total_estimated),
           early_termination_km    = $5,
           early_termination_min   = $6,
           overtime_min            = $7,
           overtime_fare           = $8,
           status                  = 'final',
           finalised_at            = now()
       WHERE ride_id = $1`,
      [rideId, billedKm, billedMin, totalFinal, earlyTermKm, earlyTermMin, overtimeMin, overtimeFare]
    )
    await finaliseDiscount(pool, rideId)

    finalFare = totalFinal
  }

  // One-way (incl. city rides): the estimate is a guide, the bill is what was driven. Km come from the GPS trail and
  // minutes from the server's own start/end times (never the client's numbers), priced on the ride's rate card and
  // surge, with the stop fees already on the snapshot. The result is held to a band around the estimate (which follows
  // stops added or skipped); outside it the fare stops at the edge and the ride is flagged. With no usable GPS trail
  // the estimate stands, as before. Metered stop wait is billed separately below, so its minutes are left out here.
  let oneWayBase: number | null = null
  let oneWayKm: number | null = null
  let oneWayMin: number | null = null
  let waitTotal = 0
  if (ride.ride_type === 'one_way') {
    waitTotal = await repo.getStopWaitTotal(rideId)
    if (ride.started_at != null && gpsDurationMin != null) {
      try {
        const snap = await loadOneWaySnapshot(rideId)
        const trail = snap ? await measureTrailKm(rideId, new Date(ride.started_at), gpsDurationMin) : null
        const gpsKm = trail?.km ?? null
        if (snap && trail && gpsKm !== null) {
          const waitMin = await repo.getStopWaitMinutes(rideId)
          oneWayKm  = Math.round(gpsKm * 100) / 100
          oneWayMin = Math.round(gpsDurationMin * 100) / 100
          const fare = priceOneWay(snap, oneWayKm, Math.max(1, gpsDurationMin - waitMin), true).total
          const est = parseFloat(snap.total_estimated)
          const lo = est * (1 - ONE_WAY_FARE_BAND_UNDER)
          const hi = est * (1 + ONE_WAY_FARE_BAND_OVER)
          oneWayBase = Math.round(Math.min(hi, Math.max(lo, fare)) * 100) / 100
          const notes = [...trail.notes]
          if (fare > hi || fare < lo) notes.push(`fare from actual km/min (₹${fare}) is outside the band around the estimate (₹${est}); held at ₹${oneWayBase}`)
          if (notes.length > 0) await repo.flagRideForReview(rideId, `One-way: ${notes.join('; ')}`)
        } else {
          log.warn({ rideId, reason: trail?.untrusted ?? 'no trail' }, 'one-way fare left at the estimate')
          if (trail?.untrusted) await repo.flagRideForReview(rideId, `One-way fare left at the estimate: ${trail.untrusted}`)
        }
      } catch (err) {
        log.error({ err, rideId }, 'one-way settlement on actuals failed; fare left at the estimate')
        oneWayBase = null
      }
    }
  }
  // Each stop's wait_charge was computed live from server timestamps at resume time (see markStopStatus). We RECOMPUTE
  // from the base rather than add to total_final, so a replayed or concurrent settlement never double-charges.
  // No-op for round-trip/rental, whose stops never accrue wait_charge (wait is in the hours pkg).
  if (ride.ride_type === 'one_way') {
    if (waitTotal > 0 || oneWayBase !== null) {
      const upd = await pool.query<{ total_final: string }>(
        `UPDATE fare_snapshots
         SET total_final  = round(COALESCE($3::numeric, total_estimated) + $2::numeric, 2),
             actual_km    = COALESCE($4::numeric, actual_km),
             actual_min   = COALESCE($5::numeric, actual_min),
             status       = 'final',
             finalised_at = now()
         WHERE ride_id = $1
         RETURNING total_final`,
        [rideId, waitTotal, oneWayBase, oneWayKm, oneWayMin]
      )
      if (upd.rows[0]) finalFare = parseFloat(upd.rows[0].total_final)
      await finaliseDiscount(pool, rideId)
    }
  }

  // The wait at the pickup (recorded when the trip started) and any airport toll are their own lines on top of whatever was settled above, for every ride
  // type. Single winner: the status CAS above lets only one end-OTP submit reach this point, so it is added exactly once.
  const night = await computeNightAllowance(rideId)
  const pickupWait = (await repo.getPickupWaitCharge(rideId)) + (await settleToll(rideId)) + night.amount
  if (pickupWait > 0) {
    // The night allowance is recorded in this same statement as the total it is added to.
    const upd = await pool.query<{ total_final: string }>(
      `UPDATE fare_snapshots
       SET total_final     = round(COALESCE(total_final, total_estimated) + $2::numeric, 2),
           night_allowance = $3::numeric,
           night_count     = $4::int,
           status          = 'final',
           finalised_at    = COALESCE(finalised_at, now())
       WHERE ride_id = $1
       RETURNING total_final`,
      [rideId, pickupWait, night.amount, night.nights]
    )
    if (upd.rows[0]) finalFare = parseFloat(upd.rows[0].total_final)
    await finaliseDiscount(pool, rideId)
  }

  await pool.query(
    `UPDATE driver_sessions
     SET status = 'online',
         trips_completed = trips_completed + 1
     WHERE driver_id = $1 AND status = 'on_trip'`,
    [driverId]
  )

  await pool.query(
    `UPDATE driver_location_snapshots
     SET is_available = true
     WHERE driver_id = $1`,
    [driverId]
  )

  const statusPayload: Record<string, unknown> = { status: 'completed', completedAt }
  if (finalFare !== null) statusPayload['finalFare'] = finalFare

  socketEvents.sendRideStatusUpdate(rideId.toString(), statusPayload)

  if (ride.user_phone) {
    void queues[QUEUE_NAMES.NOTIFICATIONS].add('ride_completed', {
      rideId:     rideId.toString(),
      userId:     ride.user_id.toString(),
      userPhone:  ride.user_phone,
      driverName: ride.driver_name ?? null,
    }, { attempts: 3, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: 50, removeOnFail: 20 }).catch(() => {})
  }

  // Payment + wallet post-processing (non-blocking — ride is already completed)
  void settleRideCompletionPayment(rideId, driverId).catch((err: unknown) => {
    log.error({ err, rideId }, 'payment post-processing failed for ride')
  })
  void runSpotCheckAfterCompletion(driverId, rideId)

  return {
    success: true,
    rideId: rideId.toString(),
    ...(finalFare !== null ? { finalFare } : {}),
  }
}

// Extracted from verifyEndOTP so the wallet-insufficient failure path is unit
// testable. Behavior-preserving move of the completion payment post-processing,
// plus a proactive notifyRidePaymentFailed when the wallet debit can't cover the
// fare (payment stays 'pending'; the receipt offers retry).
export async function settleRideCompletionPayment(
  rideId: bigint,
  driverId: bigint
): Promise<void> {
  const rideData = await repo.getRideCoreById(rideId)
  const paymentChannel = rideData?.payment_channel ?? 'cash'

  // What the rider pays: the gross fare less the offer discount, re-derived on the final fare. Gateway order, wallet
  // debit and the cash the driver collects all come from this one number.
  const fareAmount = await payableForRide(pool, rideId)

  if (paymentChannel === 'online') {
    await createPaymentRecord(rideId, 'payu_online', { status: 'pending' })
    if (rideData?.user_id == null || fareAmount <= 0) return
    const order = await createRidePaymentOrder(rideId, BigInt(rideData.user_id), fareAmount)
    // order is null in dev (auto-confirmed); with keys, push the signed PayU
    // form so the app opens Checkout. Commission + cashback run only on confirm.
    // Rider-only channel: the form carries the rider's phone/email/name, and
    // the driver is in ride:{id} (see maskRideContacts).
    if (order) {
      socketEvents.sendUserUpdate(String(rideData.user_id), {
        status:          'completed',
        paymentChannel:  'online',
        payu:            order.payu,
        amount:          order.amount,
      })
    }
    return
  }

  if (paymentChannel === 'wallet') {
    await createPaymentRecord(rideId, 'platform_wallet', { status: 'pending' })
    if (rideData?.user_id == null || fareAmount <= 0) return
    const paid = await payFromUserWallet(rideId, BigInt(rideData.user_id), fareAmount)
    if (paid) {
      await confirmRidePayment(rideId)
    } else {
      // Insufficient balance → payment stays pending. Tell the rider now so they
      // can top up + retry from the receipt (no sweep needed for wallet).
      await notifyRidePaymentFailed(BigInt(rideData.user_id), rideId, fareAmount)
    }
    return
  }

  // cash (default) — settlement now happens on explicit driver confirmation
  // (POST /rides/:id/collect-cash). Kill switch reverts to legacy auto-settle.
  const cashCollectionEnabled = (await getConfigValue('cash_collection_enabled', 'true')) === 'true'
  if (cashCollectionEnabled) {
    // Tell the driver app to show the cash-collection screen.
    socketEvents.sendRideStatusUpdate(rideId.toString(), {
      status:              'completed',
      paymentChannel:      'cash',
      needsCashCollection: true,
      amount:              fareAmount,
    })
    return
  }
  await createPaymentRecord(rideId, 'cash_direct')
  if (rideData?.billing_mode_snapshot === 'package') {
    await consumePackageBalance(rideId, driverId, fareAmount)
  } else {
    await deductCommission(rideId, driverId)
  }
  await settleOfferOnPayment(pool, rideId)
  // Stamp the same claim collectCash uses, so a client still on the
  // cash-collection screen (kill switch flipped after it loaded) sees
  // cash_collected_at already set and no-ops instead of double-settling.
  await pool.query(
    `UPDATE rides
       SET cash_collected_amount = $2, cash_collected_at = now(),
           cash_discrepancy = false, cash_collection_note = NULL
     WHERE id = $1 AND cash_collected_at IS NULL`,
    [rideId, fareAmount]
  )
  if (rideData?.user_id == null || fareAmount <= 0) return
  await creditCashback(rideId, BigInt(rideData.user_id), fareAmount)
}

// Safety net for the fire-and-forget settlement kicked off by verifyEndOTP. If the process died (or the
// handler threw) between marking a ride completed and creating its payment row, an online/wallet ride was never
// charged and nothing else would ever notice: the payment reconcile only scans rows that already exist. Cash
// rides are excluded on purpose (their payment row appears when the driver confirms collection).
// settleRideCompletionPayment is safe to re-run: the payment insert is ON CONFLICT DO NOTHING and the wallet
// debit dedupes on its ledger row.
const STRANDED_SETTLE_COOLDOWN_SEC = 30 * 60

// The sweep runs every 5 minutes and the anti-join below probes `payments` once per ride in the window, so the window IS the
// cost: 3 days is ~81k probes on the 10M-ride test data (50-80 ms warm, 0.7 s mean and 9.7 s max cold in production), 6 hours is
// ~0.25 ms. Every tick therefore looks at the last 6 hours only (a ride stranded by a crash is found within minutes); the full
// 3-day window runs once an hour (the tick that falls in minutes 0-4 of the hour) to catch anything older.
const STRANDED_RECENT_WINDOW = '6 hours'
const STRANDED_FULL_WINDOW = '3 days'

export async function settleStrandedRideCompletions(now: Date = new Date()): Promise<number> {
  const window = now.getUTCMinutes() < 5 ? STRANDED_FULL_WINDOW : STRANDED_RECENT_WINDOW
  const res = await pool.query<{ id: string; driver_id: string }>(
    `SELECT r.id::text, r.driver_id::text
       FROM rides r
      WHERE r.status = 'completed'
        AND r.payment_channel IN ('online', 'wallet')
        AND r.driver_id IS NOT NULL
        AND r.completed_at < now() - interval '3 minutes'
        AND r.completed_at > now() - interval '${window}'
        AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.ride_id = r.id)
      ORDER BY random()
      LIMIT 100`
  )
  // Oldest-first with a small LIMIT meant rides that fail for a durable reason (missing fare snapshot...) stayed the
  // 25 oldest matches forever and starved every newer stranded ride. Random order plus a cooldown after a failure
  // lets the sweep reach all of them without hammering the broken ones.
  if (res.rows.length === 0) return 0
  // ONE round trip for all cooldown flags (a per-row EXISTS meant up to 100 serial Redis calls per tick, each able
  // to take its full timeout when Redis is degraded). If Redis is unavailable, nothing is treated as cooling.
  const cooldownKey = (id: string) => `stranded-settle:cooldown:${id}`
  const flags = await withTimeout(redis.mget(...res.rows.map(r => cooldownKey(r.id)))).catch(() => [] as Array<string | null>)
  let settled = 0
  let attempted = 0
  for (const [i, row] of res.rows.entries()) {
    if (attempted >= 25) break
    if (flags[i]) continue
    attempted++
    try {
      await settleRideCompletionPayment(BigInt(row.id), BigInt(row.driver_id))
      settled++
    } catch (err) {
      log.error({ err, rideId: row.id }, 'stranded ride settlement failed')
    }
    // Cool down EVERY attempted ride, not just ones that threw: a ride whose settlement returns without creating
    // a payment row (zero fare, unsupported channel) would otherwise be re-picked and re-run on every tick.
    await withTimeout(redis.set(cooldownKey(row.id), '1', 'EX', STRANDED_SETTLE_COOLDOWN_SEC)).catch(() => undefined)
  }
  if (settled > 0) log.warn({ settled }, 'settled completed rides that had no payment row')
  return settled
}

// Explicit driver confirmation that cash was collected. Idempotent (cash_collected_at
// guard + createPaymentRecord's ON CONFLICT(ride_id)). Commission always accrues on the
// *fare* (driver owes on what they earned) so short/no collection still owes the platform;
// a collected amount off from the fare beyond tolerance flags the ride for ops but never blocks.
export async function collectCash(
  driverId: bigint,
  rideId: bigint,
  input: { collectedAmount?: number; notCollected?: boolean; note?: string }
): Promise<{ collected: number; discrepancy: boolean }> {
  const ride = await repo.getRideCoreById(rideId)
  if (!ride) throw httpError(404, 'Ride not found', 'RIDE_NOT_FOUND')
  if (String(ride.driver_id) !== String(driverId)) throw httpError(403, 'Not your ride', 'FORBIDDEN')
  if (ride.status !== 'completed') throw httpError(409, 'Ride is not completed', 'RIDE_NOT_COMPLETED')
  if ((ride.payment_channel ?? 'cash') !== 'cash') throw httpError(409, 'Ride is not a cash ride', 'NOT_CASH_RIDE')
  if (ride.cash_collected_at) return { collected: parseFloat(ride.cash_collected_amount ?? '0'), discrepancy: ride.cash_discrepancy }

  const fare = await payableForRide(pool, rideId)
  const collected = input.notCollected ? 0 : (input.collectedAmount ?? fare)
  const tolerance = parseFloat(await getConfigValue('cash_collection_tolerance', '1'))
  const discrepancy = input.notCollected === true || Math.abs(collected - fare) > tolerance

  // Atomic claim: only the caller that flips cash_collected_at from NULL wins and
  // settles. Guards the TOCTOU race (driver double-tap / SwipeToConfirm auto-retry /
  // network retry) — the read-time early-exit above is just a fast-path, this is the
  // real guard. deductCommission/creditCashback are NOT idempotent, so a loser must not
  // reach them.
  //
  // The claim and the settlement run in ONE transaction. Previously the claim committed first and the
  // commission/payment/cashback steps ran afterwards, so any failure in between left cash_collected_at set
  // with nothing settled, and every retry then took the early-return above: commission was never taken. Now a
  // failure rolls the claim back too and the driver's retry settles from scratch.
  // Settle: commission on the fare (not the collected amount) so short/no collection still owes the platform.
  const client = await pool.connect()
  let crossedBelowMin: { newBalance: number } | null = null
  try {
    await client.query('BEGIN')
    const claim = await client.query(
      `UPDATE rides
         SET cash_collected_amount = $2, cash_collected_at = now(),
             cash_discrepancy = $3, cash_collection_note = $4
       WHERE id = $1 AND cash_collected_at IS NULL`,
      [rideId, collected, discrepancy, input.note ?? null]
    )
    if (claim.rowCount === 0) {
      await client.query('ROLLBACK')
      const fresh = await repo.getRideCoreById(rideId)
      return {
        collected:   parseFloat(fresh?.cash_collected_amount ?? '0'),
        discrepancy: fresh?.cash_discrepancy ?? false,
      }
    }

    await createPaymentRecord(rideId, 'cash_direct', {}, client)
    if (ride.billing_mode_snapshot === 'package') {
      await consumePackageBalance(rideId, driverId, fare, client)
    } else {
      crossedBelowMin = await deductCommission(rideId, driverId, client)
    }
    if (ride.user_id != null && fare > 0) await creditCashback(rideId, BigInt(ride.user_id), fare, client)
    await settleOfferOnPayment(client, rideId)
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }

  if (crossedBelowMin) {
    try {
      await notifyDriverLowWalletBalance(driverId, crossedBelowMin.newBalance, await getMinWalletBalance())
    } catch (err) {
      log.error({ err, rideId }, 'low-balance notify failed')
    }
  }

  if (discrepancy) {
    // Best-effort ops alert; the cash_discrepancy flag on the ride is the source of truth.
    await notifyAllAdmins({
      type:  'cash_discrepancy',
      title: 'Cash discrepancy',
      body:  `Ride #${rideId}: fare Rs.${fare}, driver logged Rs.${collected}${input.notCollected ? ' (not collected)' : ''}.`,
      payload: { rideId: rideId.toString(), fare, collected },
      rideId,
    }).catch(() => {})
  }

  return { collected, discrepancy }
}
