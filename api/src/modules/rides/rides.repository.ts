import { getConfigValue } from '@/lib/system-config'
import type { PoolClient } from 'pg'
import { pool } from '@/db/client'
import { cachedRead } from '@/lib/cache/reference-cache'
import { logger } from '@/lib/logger'
import { categoryFallbackKey } from '@/constants/redis-keys'
import { docIssueExistsSql } from '@/modules/drivers/drivers.repository'
import type { TripWindowRow } from '@/lib/trip-window'
import type { AssignCandidate, BillingMode, DriverSession, NearbyDriver, Ride, RideCore, RideStop, StopInput } from './rides.types'
import {
  STALE_REQUESTED_MINUTES,
  STALE_ACCEPTED_HOURS,
  STALE_DRIVER_ARRIVED_HOURS,
  STALE_IN_PROGRESS_CEILING_HOURS,
  BACKGROUND_MATCH_GRACE_SECONDS,
  STRUCTURAL_CACHE_TTL_SECONDS,
} from '@/constants/limits'

// A package driver's credit that can actually be spent: the wallet balance minus credit whose 365 days are already up but that the
// 5-minute expiry sweep has not lapsed yet. Without this a driver whose plan just ended keeps getting offers until the next sweep.
// Alias `dpw` is driver_package_wallets in every query this is used in.
const PACKAGE_USABLE_CREDIT_SQL = `(COALESCE(dpw.balance, 0) - COALESCE((
  SELECT SUM(l.remaining) FROM package_credit_lots l
   WHERE l.driver_id = dpw.driver_id AND l.expired_at IS NULL AND l.remaining > 0 AND l.expires_at <= now()), 0))`

// ── Driver session queries ────────────────────────────────────

// The driver's most recent session (any status): a trail uploaded late still belongs to a session that has since ended.
export async function getLatestSessionId(driverId: bigint): Promise<bigint | null> {
  const res = await pool.query<{ id: string }>('SELECT id FROM driver_sessions WHERE driver_id = $1 ORDER BY id DESC LIMIT 1', [driverId])
  return res.rows[0] ? BigInt(res.rows[0].id) : null
}

export async function getActiveSession(driverId: bigint): Promise<DriverSession | null> {
  const res = await pool.query<DriverSession>(
    `SELECT ds.*, vc.display_name AS category_name, dc.name AS destination_city_name
     FROM driver_sessions ds
     JOIN vehicle_categories vc ON vc.id = ds.category_id
     LEFT JOIN cities dc ON dc.id = ds.destination_city_id
     WHERE ds.driver_id = $1
       AND ds.status IN ('online', 'on_trip')`,
    [driverId]
  )
  return res.rows[0] ?? null
}

// Which driver categories are eligible to serve a ride booked at rideCategoryId:
// the ride's own category, plus any category that lists it as an accepted
// fallback tier (category_fallback_rules.accepts_category_id = rideCategoryId).
export async function getEligibleDriverCategoryIds(rideCategoryId: bigint): Promise<bigint[]> {
  // Cached value is string[], never bigint[] — JSON.stringify can't serialize
  // a BigInt, so the DB fetch returns plain strings and we BigInt()-convert
  // after the cache round-trip.
  const fallbackIds = await cachedRead(
    'category_fallback_rules',
    categoryFallbackKey(rideCategoryId),
    STRUCTURAL_CACHE_TTL_SECONDS,
    () => fetchCategoryFallbackIdsFromDb(rideCategoryId)
  )
  return [rideCategoryId, ...(fallbackIds ?? []).map(id => BigInt(id))]
}

async function fetchCategoryFallbackIdsFromDb(rideCategoryId: bigint): Promise<string[]> {
  const res = await pool.query<{ category_id: string }>(
    `SELECT category_id FROM category_fallback_rules WHERE accepts_category_id = $1`,
    [rideCategoryId]
  )
  return res.rows.map(r => r.category_id)
}

export async function getCategoryDisplayName(categoryId: bigint): Promise<string | null> {
  const res = await pool.query<{ display_name: string }>(
    `SELECT display_name FROM vehicle_categories WHERE id = $1`,
    [categoryId]
  )
  return res.rows[0]?.display_name ?? null
}

export async function getCategorySlug(categoryId: bigint): Promise<string | null> {
  const res = await pool.query<{ slug: string }>(
    `SELECT slug FROM vehicle_categories WHERE id = $1`,
    [categoryId]
  )
  return res.rows[0]?.slug ?? null
}

export async function createSession(data: {
  driverId: bigint
  vehicleId: bigint
  categoryId: bigint
  mode: string
  destinationCityId?: bigint | null
  originLat?: number
  originLng?: number
}) {
  const res = await pool.query(
    `INSERT INTO driver_sessions
       (driver_id, vehicle_id, category_id, mode,
        destination_city_id, origin_lat, origin_lng)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     RETURNING *`,
    [
      data.driverId, data.vehicleId, data.categoryId, data.mode,
      data.destinationCityId ?? null,
      data.originLat ?? null,
      data.originLng ?? null,
    ]
  )
  return res.rows[0]
}

export async function endSession(sessionId: bigint, reason: string) {
  await pool.query(
    `UPDATE driver_sessions
     SET status = 'offline',
         went_offline_at = now(),
         offline_reason = $2
     WHERE id = $1`,
    [sessionId, reason]
  )
}

export async function upsertDriverLocation(data: {
  driverId: bigint
  sessionId: bigint
  lat: number
  lng: number
  heading?: number
  speed?: number
  recordedAt: string
  isAvailable: boolean
}): Promise<{ owned: boolean; ended: boolean; categoryId: number | null; sessionStatus: string | null; applied: boolean }> {
  // The session id comes from the client, so it is only honoured when that session really belongs to this
  // driver: the INSERT reads from driver_sessions filtered by (id, driver_id). Without that, a driver could point
  // their location snapshot at ANOTHER driver's session (category, wallet join) and be matched as them.
  // owned=false when the session isn't theirs; an out-of-order (stale) ping is not an error and is still owned.
  // ended=true when it is theirs but the server already ended it (e.g. the stale-heartbeat sweep). Nothing is
  // written for an ended session: it would only repoint the driver's snapshot at a dead session, which hides
  // them from matching if they have since gone online again.
  const res = await pool.query<{ owned: string; ended: boolean; category_id: number | null; session_status: string | null; applied: boolean }>(
    `WITH mine AS (
       SELECT id, status::text AS status, category_id FROM driver_sessions WHERE id = $2 AND driver_id = $1
     ), upsert AS (
       INSERT INTO driver_location_snapshots
         (driver_id, session_id, location,
          heading, speed_kmph, recorded_at, is_available)
       SELECT $1, mine.id,
              ST_SetSRID(ST_MakePoint($4::float8, $3::float8), 4326)::geography,
              $5, $6, $7, $8
         FROM mine
        WHERE mine.status <> 'offline'
       ON CONFLICT (driver_id) DO UPDATE SET
         session_id   = EXCLUDED.session_id,
         location     = EXCLUDED.location,
         heading      = EXCLUDED.heading,
         speed_kmph   = EXCLUDED.speed_kmph,
         recorded_at  = EXCLUDED.recorded_at,
         is_available = EXCLUDED.is_available,
         updated_at   = now()
       WHERE driver_location_snapshots.recorded_at < EXCLUDED.recorded_at
       RETURNING 1
     )
     SELECT (SELECT count(*) FROM mine)::text AS owned,
            COALESCE((SELECT bool_or(status = 'offline') FROM mine), false) AS ended,
            (SELECT category_id::int FROM mine) AS category_id,
            (SELECT status FROM mine) AS session_status,
            -- false when the ping was older than the stored position (out of order or replayed): owned, but nothing was written
            (SELECT count(*) FROM upsert) > 0 AS applied`,
    [
      data.driverId, data.sessionId,
      data.lat, data.lng,
      data.heading ?? null,
      data.speed ?? null,
      data.recordedAt,
      data.isAvailable,
    ]
  )
  const row = res.rows[0]
  return {
    owned: Number(row?.owned ?? 0) > 0,
    ended: row?.ended === true,
    categoryId: row?.category_id ?? null,
    sessionStatus: row?.session_status ?? null,
    applied: row?.applied === true,
  }
}

export async function findNearbyDrivers(params: {
  lat: number
  lng: number
  categoryIds: bigint[]
  radiusMetres?: number
  maxDrivers?: number
  minWalletBalance: number
  /** Drivers to leave out (dispatch phase 1: drivers who still hold a live offer for this ride). Omitted or empty = unchanged query. */
  excludeDriverIds?: bigint[]
}): Promise<NearbyDriver[]> {
  const radius = params.radiusMetres ?? 5000
  const max    = params.maxDrivers ?? 5
  const exclude = params.excludeDriverIds ?? []
  const excludeSql = exclude.length > 0 ? 'AND NOT (dls.driver_id = ANY($8::bigint[]))' : ''
  // Admin setting (60-900 s, cached ~30 s); anything unreadable falls back to the old constant.
  const graceRaw = Number(await getConfigValue('driver_match_grace_seconds', String(BACKGROUND_MATCH_GRACE_SECONDS)).catch(() => BACKGROUND_MATCH_GRACE_SECONDS))
  const graceSeconds = Number.isFinite(graceRaw) ? Math.min(900, Math.max(BACKGROUND_MATCH_GRACE_SECONDS, Math.round(graceRaw))) : BACKGROUND_MATCH_GRACE_SECONDS
  const res = await pool.query<NearbyDriver>(
    `SELECT
       dls.driver_id,
       ds.id AS session_id,
       ds.mode,
       dls.is_available,
       ST_Y(dls.location::geometry) AS lat,
       ST_X(dls.location::geometry) AS lng,
       ST_Distance(
         dls.location,
         ST_SetSRID(ST_MakePoint($2::float8, $1::float8), 4326)::geography
       ) AS distance_metres
     FROM driver_location_snapshots dls
     JOIN driver_sessions ds ON ds.id = dls.session_id
     JOIN drivers d ON d.id = ds.driver_id AND d.status = 'active'
     -- INNER join: a driver with no assigned operating city (or an inactive
     -- one) can't have gone online (see goOnline's city gate), so they're
     -- correctly excluded from matching here too — no GPS-based fallback.
     JOIN cities dc ON dc.id = d.city_id AND dc.status = 'active'
     LEFT JOIN driver_wallets dw ON dw.driver_id = ds.driver_id
     LEFT JOIN driver_package_wallets dpw ON dpw.driver_id = ds.driver_id
     WHERE (
       dls.is_available = true
       -- A driver whose tab backgrounded (pauseAvailability) within the grace
       -- window is still matched and gets push-notified instead of a live
       -- socket emit -- see broadcast.processor.ts. ds.status = 'online' below
       -- already excludes on_trip/offline drivers, so this can only ever admit
       -- the tab-paused case (the only is_available=false path that leaves
       -- ds.status at 'online').
       OR (dls.is_available = false AND dls.updated_at > now() - ($7 || ' seconds')::interval)
     )
       AND NOT ${docIssueExistsSql('ds.driver_id')}
       AND ds.status = 'online'
       AND ds.mode = 'standard'
       AND ds.category_id = ANY($3::bigint[])
       AND (
         (dc.billing_mode = 'commission' AND COALESCE(dw.balance, 0) >= $6 AND NOT COALESCE(dw.is_frozen, false))
         OR
         (dc.billing_mode = 'package' AND ${PACKAGE_USABLE_CREDIT_SQL} > 0 AND NOT COALESCE(dpw.is_frozen, false))
       )
       AND ST_DWithin(
         dls.location,
         ST_SetSRID(ST_MakePoint($2::float8, $1::float8), 4326)::geography,
         $4
       )
       ${excludeSql}
     -- Live drivers first: with a longer grace, paused drivers must not crowd live ones out of the LIMIT.
     ORDER BY dls.is_available DESC, distance_metres ASC
     LIMIT $5`,
    exclude.length > 0
      ? [params.lat, params.lng, params.categoryIds, radius, max, params.minWalletBalance, graceSeconds, exclude]
      : [params.lat, params.lng, params.categoryIds, radius, max, params.minWalletBalance, graceSeconds]
  )
  return res.rows
}

export async function findAllNearbyDrivers(params: {
  lat: number
  lng: number
  radiusMetres?: number
}): Promise<Array<{ driver_id: string; lat: number; lng: number; category_id: number }>> {
  const radius = params.radiusMetres ?? 8000
  const res = await pool.query(
    `SELECT
       dls.driver_id::text,
       ST_Y(dls.location::geometry) AS lat,
       ST_X(dls.location::geometry) AS lng,
       ds.category_id::int AS category_id
     FROM driver_location_snapshots dls
     JOIN driver_sessions ds ON ds.id = dls.session_id
     JOIN drivers d ON d.id = dls.driver_id AND d.status = 'active'
     WHERE dls.is_available = true
       AND ds.status = 'online'
       AND ST_DWithin(
         dls.location,
         ST_SetSRID(ST_MakePoint($2::float8, $1::float8), 4326)::geography,
         $3
       )
     -- Nearest first: without ORDER BY the LIMIT returned an arbitrary 20, not the closest 20.
     ORDER BY ST_Distance(dls.location, ST_SetSRID(ST_MakePoint($2::float8, $1::float8), 4326)::geography)
     LIMIT 20`,
    [params.lat, params.lng, radius]
  )
  return res.rows
}

export async function findReturnCabDrivers(params: {
  pickupLat: number
  pickupLng: number
  dropLat: number
  dropLng: number
  categoryIds: bigint[]
  minWalletBalance: number
}): Promise<NearbyDriver[]> {
  const res = await pool.query<NearbyDriver>(
    `SELECT
       rcr.driver_id,
       rcr.session_id,
       ds.mode,
       ST_Y(dls.location::geometry) AS lat,
       ST_X(dls.location::geometry) AS lng,
       ST_Distance(
         dls.location,
         ST_SetSRID(ST_MakePoint($2::float8, $1::float8), 4326)::geography
       ) AS distance_metres
     FROM return_cab_routes rcr
     JOIN driver_sessions ds ON ds.id = rcr.session_id
     JOIN driver_location_snapshots dls ON dls.driver_id = rcr.driver_id
     JOIN drivers d ON d.id = rcr.driver_id AND d.status = 'active'
     -- INNER join: see findNearbyDrivers above — no assigned active city means
     -- the driver couldn't have gone online, so they're excluded here too.
     JOIN cities dc ON dc.id = d.city_id AND dc.status = 'active'
     LEFT JOIN driver_wallets dw ON dw.driver_id = rcr.driver_id
     LEFT JOIN driver_package_wallets dpw ON dpw.driver_id = rcr.driver_id
     -- nearest active city to the DROP-OFF point (unrelated to dc above, which
     -- is the driver's fixed billing-mode city). Standard nearest-centroid
     -- city classification, same pattern used at go-online.
     LEFT JOIN LATERAL (
       SELECT c.id AS city_id
       FROM cities c
       WHERE c.status = 'active'
       ORDER BY ST_Distance(
         c.centroid,
         ST_SetSRID(ST_MakePoint($4::float8, $3::float8), 4326)::geography
       ) ASC
       LIMIT 1
     ) drop_city ON true
     WHERE rcr.is_active = true
       AND NOT ${docIssueExistsSql('rcr.driver_id')}
       AND ds.status = 'online'
       AND ds.category_id = ANY($5::bigint[])
       AND (
         (dc.billing_mode = 'commission' AND COALESCE(dw.balance, 0) >= $6 AND NOT COALESCE(dw.is_frozen, false))
         OR
         (dc.billing_mode = 'package' AND ${PACKAGE_USABLE_CREDIT_SQL} > 0 AND NOT COALESCE(dpw.is_frozen, false))
       )
       -- Pickup: within match_radius_metres (3km) of the driver's return-trip
       -- START point, not the corridor line — a pickup near the destination end
       -- must NOT pass the pickup check. ponytail: no index on origin point;
       -- return_cab_routes is tiny (online return drivers only, partial-indexed
       -- by is_active) so a seq scan is fine — add a functional GiST index only
       -- if this table ever grows.
       AND ST_DWithin(
         ST_SetSRID(ST_MakePoint(rcr.origin_lng::float8, rcr.origin_lat::float8), 4326)::geography,
         ST_SetSRID(ST_MakePoint($2::float8, $1::float8), 4326)::geography,
         rcr.match_radius_metres
       )
       -- Drop-off: anywhere in the destination city — its nearest active city
       -- centroid must be the route's chosen destination city.
       AND drop_city.city_id = rcr.destination_city_id
     ORDER BY distance_metres ASC
     LIMIT 3`,
    [params.pickupLat, params.pickupLng, params.dropLat, params.dropLng, params.categoryIds, params.minWalletBalance]
  )
  return res.rows
}

// ── Ride queries ─────────────────────────────────────────────

export async function createRide(data: {
  userId: bigint
  categoryId: bigint
  rideType: string
  isReturnCab: boolean
  originLat: number
  originLng: number
  originAddress?: string
  destinationLat?: number | null
  destinationLng?: number | null
  destinationAddress?: string
  originCityId?: bigint
  destinationCityId?: bigint
  rentalPackageId?: bigint
  tripHours?: number
  scheduledFor?: string
  returnAt?: string
  status?: string
  paymentChannel?: string
  riderName?: string
  riderPhone?: string
  tripMode?: 'standard' | 'city'
}, client?: PoolClient) {
  const res = await (client ?? pool).query(
    `INSERT INTO rides (
       user_id, category_id, ride_type, is_return_cab,
       origin, destination,
       origin_address, destination_address,
       origin_city_id, destination_city_id,
       rental_package_id, trip_hours, scheduled_for, return_at,
       payment_channel, status, rider_name, rider_phone, trip_mode
     ) VALUES (
       $1, $2, $3, $4,
       ST_SetSRID(ST_MakePoint($6::float8, $5::float8), 4326)::geography,
       CASE WHEN $7::float8 IS NOT NULL AND $8::float8 IS NOT NULL
         THEN ST_SetSRID(ST_MakePoint($8::float8, $7::float8), 4326)::geography
         ELSE NULL END,
       $9, $10, $11, $12, $13, $14, $15, $16, $17, COALESCE($18::ride_status, 'requested'::ride_status), $19, $20, $21
     )
     RETURNING *`,
    [
      data.userId, data.categoryId, data.rideType, data.isReturnCab,
      data.originLat, data.originLng,
      data.destinationLat ?? null, data.destinationLng ?? null,
      data.originAddress ?? null, data.destinationAddress ?? null,
      data.originCityId ?? null, data.destinationCityId ?? null,
      data.rentalPackageId ?? null,
      data.tripHours ?? null,
      data.scheduledFor ?? null,
      data.returnAt ?? null,
      data.paymentChannel ?? 'cash',
      data.status ?? null,
      data.riderName ?? null,
      data.riderPhone ?? null,
      data.tripMode ?? 'standard',
    ]
  )
  return res.rows[0]
}

export type FareSnapshotInput = {
  rideId: bigint | string
  /** Null for a package rental: it is priced from its package, with no rate card (migration 136). */
  rateCardId: number | null
  rentalPackageId: number | null
  rideType: string
  isReturnCab: boolean
  surgeEventId: number | null
  surgeMultiplier: number
  estimatedKm: number
  estimatedMin: number
  stopCount: number
  tripHours: number
  baseFare: number
  distanceFare: number
  timeFare: number
  stopFare: number
  hourSurcharge: number
  surgeFare: number
  total: number
  pricingVersion: number
  waitingFare: number
  /** Rupees a rider offer takes off the gross total; 0 when none. total_* stay gross. */
  discountAmount: number
}

// Waiting terms for a package rental that carries none of its own (migration 148: NULL = use the rate card). A package rental is quoted
// from the package, so its snapshot has no rate_card_id to read them from; take the current rental rate card for the package's vehicle
// category in the ride's city (a city card beats the global one), the same lookup getCurrentRateCard does. NULL when no such card exists.
const rentalWaitFallback = (col: 'pickup_free_wait_min' | 'pickup_wait_per_min') => `(
         SELECT rc.${col} FROM rate_cards rc
          WHERE rc.ride_type = 'rental' AND rc.trip_mode = 'standard' AND rc.effective_to IS NULL
            AND rc.category_id = (SELECT category_id FROM rental_packages WHERE id = $3)
            AND (rc.city_id = (SELECT origin_city_id FROM rides WHERE id = $1) OR rc.city_id IS NULL)
          ORDER BY rc.city_id NULLS LAST LIMIT 1)`

/** The estimate snapshot written at booking, on the booking transaction's client. */
export async function insertFareSnapshot(client: PoolClient, p: FareSnapshotInput): Promise<void> {
  await client.query(
    `INSERT INTO fare_snapshots (
       ride_id, rate_card_id, rental_package_id,
       ride_type, is_return_cab,
       surge_event_id, surge_multiplier,
       estimated_km, estimated_min, stop_count, trip_hours,
       base_fare, distance_fare, time_fare,
       stop_fare, hour_surcharge, surge_fare,
       total_estimated, status,
       pricing_version, waiting_fare, discount_amount,
       rental_km_limit, rental_duration_minutes, rental_extra_per_km, rental_extra_per_min,
       rental_stop_charge, rental_cancellation_fee,
       pickup_free_wait_min, pickup_wait_per_min, toll_terms
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'estimate',$19,$20,$21,
       -- pin the package terms quoted now; admins edit packages in place (migration 099)
       (SELECT km_limit         FROM rental_packages WHERE id = $3),
       (SELECT duration_minutes FROM rental_packages WHERE id = $3),
       (SELECT extra_per_km     FROM rental_packages WHERE id = $3),
       (SELECT extra_per_min    FROM rental_packages WHERE id = $3),
       -- the fees a rental is charged live on the package, not on a rate card (migration 136)
       (SELECT stop_charge      FROM rental_packages WHERE id = $3),
       (SELECT cancellation_fee FROM rental_packages WHERE id = $3),
       -- waiting at the pickup (migration 148): a rental package may override the rate card's free minutes and rate
       COALESCE((SELECT pickup_free_wait_min FROM rental_packages WHERE id = $3), (SELECT pickup_free_wait_min FROM rate_cards WHERE id = $2), ${rentalWaitFallback('pickup_free_wait_min')}),
       COALESCE((SELECT pickup_wait_per_min  FROM rental_packages WHERE id = $3), (SELECT pickup_wait_per_min  FROM rate_cards WHERE id = $2), ${rentalWaitFallback('pickup_wait_per_min')}),
       -- airport toll rates in force for this vehicle category (migration 150); NULL when no zone charges this category
       (SELECT jsonb_agg(jsonb_build_object('zone_id', z.id, 'name', z.name, 'amount', t.amount) ORDER BY z.id)
          FROM airport_zones z
          JOIN airport_toll_rates t ON t.zone_id = z.id AND t.category_id = (SELECT category_id FROM rate_cards WHERE id = $2)
         WHERE z.is_active AND t.amount > 0))`,
    [
      p.rideId, p.rateCardId, p.rentalPackageId, p.rideType, p.isReturnCab, p.surgeEventId, p.surgeMultiplier,
      p.estimatedKm, p.estimatedMin, p.stopCount, p.tripHours,
      p.baseFare, p.distanceFare, p.timeFare, p.stopFare, p.hourSurcharge, p.surgeFare,
      p.total, p.pricingVersion, p.waitingFare, p.discountAmount,
    ]
  )
}

// ── Ride stops (waypoints) ────────────────────────────────────

// One INSERT per stop inside a transaction, not a single multi-row VALUES —
// this repo has no existing bulk-values helper and the stop count is capped
// at MAX_STOPS_PER_RIDE, so the extra round-trips are negligible.
export async function insertRideStops(
  rideId: bigint,
  stops: Array<StopInput & { chargeApplied: number }>,
  shared?: PoolClient
): Promise<RideStop[]> {
  if (stops.length === 0) return []
  // With a shared client the caller owns the transaction (booking is one transaction); otherwise open our own.
  const client = shared ?? await pool.connect()
  try {
    if (!shared) await client.query('BEGIN')
    const rows: RideStop[] = []
    for (let i = 0; i < stops.length; i++) {
      const stop = stops[i]!
      const res = await client.query<RideStop>(
        `INSERT INTO ride_stops (ride_id, sequence, location, address, stop_charge_applied)
         VALUES (
           $1, $2,
           ST_SetSRID(ST_MakePoint($4::float8, $3::float8), 4326)::geography,
           $5, $6
         )
         RETURNING id, ride_id, sequence,
           ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng,
           address, status, arrived_at, reached_at, stop_charge_applied, wait_charge, unreachable_requested_at`,
        [rideId, i + 1, stop.lat, stop.lng, stop.address ?? null, stop.chargeApplied]
      )
      rows.push(res.rows[0]!)
    }
    if (!shared) await client.query('COMMIT')
    return rows
  } catch (err) {
    if (!shared) await client.query('ROLLBACK')
    throw err
  } finally {
    if (!shared) client.release()
  }
}

export async function getRideStops(rideId: bigint): Promise<RideStop[]> {
  const res = await pool.query<RideStop>(
    `SELECT id, ride_id, sequence,
       ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng,
       address, status, arrived_at, reached_at, stop_charge_applied, wait_charge, unreachable_requested_at
     FROM ride_stops
     WHERE ride_id = $1
     ORDER BY sequence ASC`,
    [rideId]
  )
  return res.rows
}

// Inserts one stop onto a ride that already exists (post-booking add), taking
// the next sequence number. Distinct from insertRideStops (pre-booking, bulk,
// caller-supplied sequence via array index) because this must be safe to call
// while other stops already exist and are mid-flight.
export async function appendRideStop(
  rideId: bigint,
  stop: StopInput & { chargeApplied: number }
): Promise<RideStop> {
  const res = await pool.query<RideStop>(
    `INSERT INTO ride_stops (ride_id, sequence, location, address, stop_charge_applied)
     VALUES (
       $1,
       COALESCE((SELECT MAX(sequence) FROM ride_stops WHERE ride_id = $1), 0) + 1,
       ST_SetSRID(ST_MakePoint($3::float8, $2::float8), 4326)::geography,
       $4, $5
     )
     RETURNING id, ride_id, sequence,
       ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng,
       address, status, arrived_at, reached_at, stop_charge_applied, wait_charge, unreachable_requested_at`,
    [rideId, stop.lat, stop.lng, stop.address ?? null, stop.chargeApplied]
  )
  return res.rows[0]!
}

// Rewrites sequences for pending stops (see rides.service planStopOrder). Two-phase
// because UNIQUE(ride_id, sequence) rejects a direct swap; the row lock keeps a
// concurrent add/resolve from interleaving with the rewrite. `sequence` is a
// SMALLINT with CHECK (> 0), so the parking offset must stay under 32767 and
// can't go negative (a +1000000 offset overflowed and silently rolled back).
export async function resequenceStops(
  rideId: bigint,
  moves: Array<{ id: string; sequence: number }>
): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT 1 FROM ride_stops WHERE ride_id = $1 FOR UPDATE`, [rideId])
    await client.query(
      `UPDATE ride_stops SET sequence = sequence + 10000 WHERE ride_id = $1 AND id = ANY($2::bigint[])`,
      [rideId, moves.map(m => m.id)]
    )
    for (const m of moves) {
      await client.query(
        `UPDATE ride_stops SET sequence = $3, updated_at = now() WHERE ride_id = $1 AND id = $2`,
        [rideId, m.id, m.sequence]
      )
    }
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

// Stamp arrival at a stop so wait time can be measured server-side. Idempotent
// (COALESCE) so a re-tap doesn't reset the clock. One-way only in practice —
// the driver app only sends 'arrived' for one-way rides.
// Per-stop price of a ride: the charge saved on a rental's snapshot (from its package) when there is one, else the rate card the ride
// was quoted on (fare_snapshots.rate_card_id). A rental has no rate card after migration 136's detach, hence the LEFT JOIN. 0 when
// neither gives a charge, which is the safe side: never invent a charge.
export async function getRideStopCharge(rideId: bigint): Promise<number> {
  const res = await pool.query<{ stop_charge: string | null }>(
    `SELECT COALESCE(fs.rental_stop_charge, rc.stop_charge)::text AS stop_charge
       FROM fare_snapshots fs
       LEFT JOIN rate_cards rc ON rc.id = fs.rate_card_id
      WHERE fs.ride_id = $1`,
    [rideId]
  )
  const n = parseFloat(res.rows[0]?.stop_charge ?? '0')
  return Number.isFinite(n) && n > 0 ? n : 0
}

export async function markStopArrived(
  rideId: bigint,
  sequence: number
): Promise<RideStop | null> {
  const res = await pool.query<RideStop>(
    `UPDATE ride_stops
     SET arrived_at = COALESCE(arrived_at, now()), updated_at = now()
     WHERE ride_id = $1 AND sequence = $2 AND status = 'pending'
     RETURNING id, ride_id, sequence,
       ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng,
       address, status, arrived_at, reached_at, stop_charge_applied, wait_charge, unreachable_requested_at`,
    [rideId, sequence]
  )
  return res.rows[0] ?? null
}

// Driver can't reach a pending stop. Idempotent (COALESCE) so a re-tap neither
// resets the timestamp nor re-notifies; null = stop not found or already resolved.
export async function markStopUnreachable(
  rideId: bigint,
  sequence: number
): Promise<RideStop | null> {
  const res = await pool.query<RideStop>(
    `UPDATE ride_stops
     SET unreachable_requested_at = COALESCE(unreachable_requested_at, now()), updated_at = now()
     WHERE ride_id = $1 AND sequence = $2 AND status = 'pending'
     RETURNING id, ride_id, sequence,
       ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng,
       address, status, arrived_at, reached_at, stop_charge_applied, wait_charge, unreachable_requested_at`,
    [rideId, sequence]
  )
  return res.rows[0] ?? null
}

export async function markStopStatus(
  rideId: bigint,
  sequence: number,
  status: 'reached' | 'skipped',
  ratePerMin = 0,
  freeMinutes = 0
): Promise<RideStop | null> {
  // wait_charge is derived from server timestamps (now() - arrived_at), never
  // from client-supplied durations. Non-one-way callers pass ratePerMin=0, and
  // their stops never have arrived_at, so wait_charge stays 0 either way.
  const res = await pool.query<RideStop>(
    `UPDATE ride_stops
     SET status = $3::stop_status,
         reached_at = CASE WHEN $3::stop_status = 'reached' THEN now() ELSE reached_at END,
         wait_charge = CASE
           WHEN $3::stop_status = 'reached' AND arrived_at IS NOT NULL
             THEN round(GREATEST(0::numeric, EXTRACT(EPOCH FROM (now() - arrived_at)) / 60.0 - $4::numeric) * $5::numeric, 0)
           ELSE wait_charge END,
         updated_at = now()
     WHERE ride_id = $1 AND sequence = $2 AND status = 'pending'
     RETURNING id, ride_id, sequence,
       ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng,
       address, status, arrived_at, reached_at, stop_charge_applied, wait_charge, unreachable_requested_at`,
    [rideId, sequence, status, freeMinutes, ratePerMin]
  )
  return res.rows[0] ?? null
}

// The ride's per-minute rate from its frozen snapshot's rate card — used as the
// wait rate for metered stop wait (the per-minute value of the driver's time).
export async function getRideRatePerMin(rideId: bigint): Promise<number> {
  const res = await pool.query<{ rate_per_min: string }>(
    `SELECT rc.rate_per_min
     FROM fare_snapshots fs JOIN rate_cards rc ON rc.id = fs.rate_card_id
     WHERE fs.ride_id = $1`,
    [rideId]
  )
  return parseFloat(res.rows[0]?.rate_per_min ?? '0')
}

// Sum of metered wait charges across a ride's stops, folded into the final fare
// at settlement. 0 for round-trip/rental (their stops never accrue wait_charge).
export async function getStopWaitTotal(rideId: bigint): Promise<number> {
  const res = await pool.query<{ total: string }>(
    `SELECT COALESCE(SUM(wait_charge), 0)::text AS total FROM ride_stops WHERE ride_id = $1`,
    [rideId]
  )
  return parseFloat(res.rows[0]?.total ?? '0')
}

// Minutes the driver spent waiting at this ride's stops (arrived -> reached), free window included. A one-way fare billed on
// elapsed trip time leaves these out: the free window is free, and wait beyond it is billed once as wait_charge.
export async function getStopWaitMinutes(rideId: bigint): Promise<number> {
  const res = await pool.query<{ minutes: string }>(
    `SELECT COALESCE(SUM(EXTRACT(EPOCH FROM (reached_at - arrived_at)) / 60.0), 0)::text AS minutes
     FROM ride_stops WHERE ride_id = $1 AND arrived_at IS NOT NULL AND reached_at IS NOT NULL`,
    [rideId]
  )
  return parseFloat(res.rows[0]?.minutes ?? '0')
}

// Per-status staleness cutoffs so an orphaned ride (broadcast job never ran,
// dev/test session interrupted, etc.) can't get treated as "active" forever
// and trap the user's client on reload. Gated on updated_at, NOT requested_at
// — advance-booking rides sit in 'scheduled' with an old requested_at until
// the dispatch buffer flips them to 'requested' (updateRideStatusCAS bumps
// updated_at at that moment), so requested_at would wrongly look stale for a
// ride that just started broadcasting. Windows are generous vs. real timings:
// requested resolves within ~2min (3 broadcast rounds), in_progress already
// has its own dedicated GPS-heartbeat sweep (cleanup.worker.ts) that force-
// cancels after 30min — this is just a last-resort ceiling for it.
export async function getActiveRideIdForUser(userId: bigint): Promise<string | null> {
  const res = await pool.query<{ id: string }>(
    `SELECT id FROM rides
     WHERE user_id = $1
       AND (
         (status = 'requested'      AND updated_at > now() - ($2 || ' minutes')::interval) OR
         (status = 'accepted'       AND updated_at > now() - ($3 || ' hours')::interval)    OR
         (status = 'driver_arrived' AND updated_at > now() - ($4 || ' hours')::interval)    OR
         (status = 'in_progress'    AND updated_at > now() - ($5 || ' hours')::interval)    OR
         (status = 'returning'      AND updated_at > now() - ($5 || ' hours')::interval)
       )
     ORDER BY requested_at DESC
     LIMIT 1`,
    [
      userId,
      STALE_REQUESTED_MINUTES,
      STALE_ACCEPTED_HOURS,
      STALE_DRIVER_ARRIVED_HOURS,
      STALE_IN_PROGRESS_CEILING_HOURS,
    ]
  )
  return res.rows[0]?.id ?? null
}

// includeUnsettledCash: a finished cash ride whose cash was never confirmed counts as active too, so the mobile relaunch
// check can reopen the cash screen. Other callers (the web driver app) treat any result as a ride in progress, so it is
// opt-in.
export async function getActiveRideForDriver(driverId: bigint, includeUnsettledCash = false): Promise<Ride | null> {
  const res = await pool.query<Ride>(
    `SELECT
       r.*,
       ST_Y(r.origin::geometry)      AS origin_lat,
       ST_X(r.origin::geometry)      AS origin_lng,
       ST_Y(r.destination::geometry) AS dest_lat,
       ST_X(r.destination::geometry) AS dest_lng,
       u.phone      AS user_phone,
       u.name       AS user_name,
       u.rating_avg AS user_rating,
       d.full_name  AS driver_name,
       d.phone      AS driver_phone,
       fs.total_estimated,
       ocar_payable(fs.total_estimated, fs.discount_amount)::text AS driver_fare,
       fs.pricing_version, fs.overtime_min, fs.overtime_fare,
       hrc.hour_rate AS round_trip_hour_rate
     FROM rides r
     LEFT JOIN users u           ON u.id = r.user_id
     LEFT JOIN drivers d         ON d.id = r.driver_id
     LEFT JOIN fare_snapshots fs ON fs.ride_id = r.id
     LEFT JOIN rate_cards hrc    ON hrc.id = fs.rate_card_id
     WHERE r.driver_id = $1
       AND (r.status IN ('accepted', 'driver_arrived', 'in_progress', 'returning')
            -- A finished cash ride whose cash was never confirmed: the app was closed between the end PIN and
            -- the cash screen. Surfacing it lets the relaunch check reopen that screen instead of stranding the ride.
            -- (A NULL channel means cash, same as collectCash.)
            OR ($2::boolean AND r.status = 'completed' AND COALESCE(r.payment_channel::text, 'cash') = 'cash'
                AND r.cash_collected_at IS NULL AND r.completed_at > now() - interval '2 days'
                -- Not one that support or the sweeper force-completed: there is no cash screen to reopen, and the
                -- app would show "ended by support" on every launch for two days.
                AND NOT EXISTS (SELECT 1 FROM ride_status_history h
                                WHERE h.ride_id = r.id AND h.to_status = 'completed' AND h.actor IN ('admin', 'timeout'))))
     ORDER BY (r.status = 'completed'), r.accepted_at DESC
     LIMIT 1`,
    [driverId, includeUnsettledCash]
  )
  return res.rows[0] ?? null
}

// Shared SELECT/FROM/JOIN body (no WHERE) used by both getRideById and
// getRideForDriverAction so they return identical computed columns.
const RIDE_SELECT_SQL = `SELECT
       r.*,
       ST_Y(r.origin::geometry)      AS origin_lat,
       ST_X(r.origin::geometry)      AS origin_lng,
       ST_Y(r.destination::geometry) AS dest_lat,
       ST_X(r.destination::geometry) AS dest_lng,
       u.phone      AS user_phone,
       u.name       AS user_name,
       u.rating_avg AS user_rating,
       -- rides.rider_name is only ever set by the "book for someone else"
       -- flow, which is currently disabled (see CLAUDE.md's Known UI
       -- Caveats) -- so on every normal booking it's null, and the driver
       -- app was showing a bare question-mark avatar / "Your rider"
       -- fallback instead of the actual account name. Positioned after the
       -- r.* above so this COALESCE'd value overwrites r.*'s raw
       -- (usually-null) rider_name in the result row -- node-pg builds each
       -- row by assigning fields in select-list order, so a later duplicate
       -- column name wins. Mirrors web driver app's own client-side
       -- fallback (App.tsx: ride.rider_name ?? ride.user_name), just done
       -- once here instead of in every client.
       COALESCE(r.rider_name, u.name) AS rider_name,
       d.full_name  AS driver_name,
       d.phone      AS driver_phone,
       d.rating_avg           AS driver_rating,
       d.total_rides          AS driver_total_trips,
       (d.status = 'active')  AS driver_verified,
       d.reference_selfie_url AS driver_photo,
       fs.total_estimated,
       -- The cash the driver collects (the payable) and the rider-offer discount already taken off the gross fare.
       ocar_payable(COALESCE(fs.total_final, fs.total_estimated), fs.discount_amount) AS cash_due,
       fs.discount_amount,
       fs.total_final, fs.base_fare, fs.distance_fare, fs.time_fare, fs.stop_fare,
       fs.hour_surcharge, fs.overage_fare, fs.surge_fare, fs.surge_multiplier,
       fs.actual_km, fs.actual_min, fs.estimated_km::float8 AS estimated_km, fs.estimated_min::float8 AS estimated_min,
       (SELECT rp.km_limit FROM rental_packages rp WHERE rp.id = r.rental_package_id) AS rental_km_limit,
       -- Rental extras, so a client can show package price / extra km / extra time as their own lines.
       fs.overage_km, fs.overage_min, fs.rental_extra_per_km, fs.rental_extra_per_min, fs.rental_duration_minutes,
       fs.pricing_version, fs.waiting_fare, fs.overtime_min, fs.overtime_fare,
       -- Waiting at the pickup: minutes waited, the free minutes the ride was booked with, and the charge (0 when within the free window).
       fs.pickup_wait_min, fs.pickup_free_wait_min, fs.pickup_wait_per_min, fs.pickup_wait_charge,
       -- Airport toll charged on this ride (0 when none) and the zones it came from.
       fs.toll_charge, fs.toll_detail,
       -- Night allowance charged on this ride (0 when none) and how many nights it was for.
       fs.night_allowance, fs.night_count,
       hrc.hour_rate  AS round_trip_hour_rate,
       rc.reason      AS cancellation_reason,
       rc.reason_code AS cancellation_reason_code,
       -- Who cancelled (user / driver / admin / system), so a rider who missed the live socket event can still tell
       -- "your driver cancelled" from a cancel of their own.
       rc.actor       AS cancellation_actor,
       -- The late-cancel fee charged to the rider (0 when none or waived by an admin), so the receipt can show it.
       (CASE WHEN rc.fee_waived THEN 0 ELSE rc.fee_amount END)::float8 AS cancellation_fee,
       rc.fee_waived         AS cancellation_fee_waived,
       ur.score AS user_rating_given,
       drt.score AS driver_rating_given,
       dv.number_plate  AS vehicle_number_plate,
       dv.color         AS vehicle_color,
       dv.vehicle_name  AS vehicle_name,
       vm.name          AS vehicle_model,
       vb.name          AS vehicle_brand,
       bvc.display_name AS booked_category_name,
       avc.display_name AS assigned_category_name,
       ST_Y(dls.location::geometry) AS driver_current_lat,
       ST_X(dls.location::geometry) AS driver_current_lng,
       -- Age of that snapshot in seconds: server now() minus the fix time the device reported (clamped to the allowed clock skew on
       -- write), floored at 0. Lets a client say "updated 40 s ago" without comparing its own clock to the server's.
       GREATEST(0, EXTRACT(EPOCH FROM (now() - dls.recorded_at)))::int AS driver_location_age_s,
       p.status AS payment_status,
       p.commission_percent, p.commission_amount, p.driver_earning,
       -- Who force-ended the ride (admin override / inactivity sweeper), so a client that
       -- missed the live socket event can still tell it apart from a normal end.
       (SELECT h.actor FROM ride_status_history h
         WHERE h.ride_id = r.id AND h.to_status IN ('completed', 'cancelled') AND h.actor IN ('admin', 'timeout')
         ORDER BY h.created_at DESC LIMIT 1) AS resolved_by
     FROM rides r
     LEFT JOIN users u             ON u.id = r.user_id
     LEFT JOIN drivers d           ON d.id = r.driver_id
     LEFT JOIN fare_snapshots fs   ON fs.ride_id = r.id
     LEFT JOIN rate_cards hrc      ON hrc.id = fs.rate_card_id
     LEFT JOIN ride_cancellations rc ON rc.ride_id = r.id
     LEFT JOIN ratings ur ON ur.ride_id = r.id AND ur.direction = 'user_to_driver'
     LEFT JOIN ratings drt ON drt.ride_id = r.id AND drt.direction = 'driver_to_user'
     LEFT JOIN driver_vehicles dv  ON dv.driver_id = r.driver_id AND dv.is_primary = true AND dv.status != 'blacklisted'
     LEFT JOIN vehicle_models vm   ON vm.id = dv.model_id
     LEFT JOIN vehicle_brands vb   ON vb.id = dv.brand_id
     LEFT JOIN vehicle_categories bvc ON bvc.id = r.category_id
     LEFT JOIN vehicle_categories avc ON avc.id = dv.category_id
     LEFT JOIN driver_location_snapshots dls ON dls.driver_id = r.driver_id
     LEFT JOIN payments p          ON p.ride_id = r.id`

// Just the columns tripWindowFields needs, for callers that have no full ride row (start-of-trip
// nudge scheduling and the socket payload). Same column names as RIDE_SELECT_SQL.
export async function getTripWindowInputs(rideId: bigint): Promise<TripWindowRow | null> {
  const res = await pool.query<TripWindowRow>(
    `SELECT r.ride_type, r.status, r.started_at, r.trip_hours::float8 AS trip_hours,
            fs.pricing_version::int AS pricing_version, fs.overtime_min, fs.overtime_fare,
            hrc.hour_rate::float8 AS round_trip_hour_rate
     FROM rides r
     LEFT JOIN fare_snapshots fs ON fs.ride_id = r.id
     LEFT JOIN rate_cards hrc    ON hrc.id = fs.rate_card_id
     WHERE r.id = $1`,
    [rideId]
  )
  return res.rows[0] ?? null
}

export async function getRideById(rideId: bigint): Promise<Ride | null> {
  const res = await pool.query<Ride>(`${RIDE_SELECT_SQL} WHERE r.id = $1`, [rideId])
  return res.rows[0] ?? null
}

// Fail-closed-by-construction ownership: scoping the fetch by (id, driver_id)
// makes "not your ride" indistinguishable from "no such ride" — a missing
// ownership check becomes a missing row (existing 404 path) instead of a silent
// IDOR. Used by every driver-scoped ride-action service function.
export async function getRideForDriverAction(
  rideId: bigint,
  driverId: bigint
): Promise<Ride | null> {
  const res = await pool.query<Ride>(
    `${RIDE_SELECT_SQL} WHERE r.id = $1 AND r.driver_id = $2`,
    [rideId, driverId]
  )
  return res.rows[0] ?? null
}

// Join-free counterpart to RIDE_SELECT_SQL — most call sites (status guards,
// ownership checks, native-column reads) never touch a joined field, so
// they've been paying for 10 LEFT JOINs for nothing. Use this unless the
// caller actually reads a field only RideCore's Omit excludes (driver_photo,
// total_estimated, vehicle_*, driver_current_lat/lng, etc) — those still need
// getRideById/getRideForDriverAction.
const RIDE_CORE_SELECT_SQL = `SELECT
       r.*,
       ST_Y(r.origin::geometry)      AS origin_lat,
       ST_X(r.origin::geometry)      AS origin_lng,
       ST_Y(r.destination::geometry) AS dest_lat,
       ST_X(r.destination::geometry) AS dest_lng
     FROM rides r`

export async function getRideCoreById(rideId: bigint): Promise<RideCore | null> {
  const res = await pool.query<RideCore>(`${RIDE_CORE_SELECT_SQL} WHERE r.id = $1`, [rideId])
  return res.rows[0] ?? null
}

// Same fail-closed-by-construction ownership scoping as getRideForDriverAction
// (see its comment) — scoping by (id, driver_id) at the query level, not an
// app-level check after a broader fetch.
export async function getRideCoreForDriverAction(
  rideId: bigint,
  driverId: bigint
): Promise<RideCore | null> {
  const res = await pool.query<RideCore>(
    `${RIDE_CORE_SELECT_SQL} WHERE r.id = $1 AND r.driver_id = $2`,
    [rideId, driverId]
  )
  return res.rows[0] ?? null
}

export async function updateRideStatus(
  rideId: bigint,
  status: string,
  // Keys must be trusted internal column names — never from user input
  additionalFields?: Record<string, unknown>
) {
  const fields = additionalFields ?? {}
  const setClauses = ['status = $2', 'updated_at = now()']
  const params: unknown[] = [rideId, status]
  let p = 3
  for (const [key, val] of Object.entries(fields)) {
    setClauses.push(`${key} = $${p++}`)
    params.push(val)
  }
  await pool.query(
    `UPDATE rides SET ${setClauses.join(', ')} WHERE id = $1`,
    params
  )
}

// Post-booking pickup-pin edit. Single atomic UPDATE with the status guard
// in the WHERE clause — no separate SELECT/transaction needed: Postgres
// re-checks the current row's status at write time, so a driver-status
// change racing this edit simply matches zero rows (caller treats null as a
// 409 conflict) rather than needing an app-level FOR UPDATE lock.
export async function updateRidePickup(
  rideId: bigint,
  lat: number,
  lng: number,
  address: string | null,
  allowedStatuses: string[]
): Promise<{
  id: string
  driver_id: string | null
  origin_lat: number
  origin_lng: number
  origin_address: string | null
  status: string
} | null> {
  const res = await pool.query<{
    id: string
    driver_id: string | null
    origin_lat: number
    origin_lng: number
    origin_address: string | null
    status: string
  }>(
    `UPDATE rides
     SET origin = ST_SetSRID(ST_MakePoint($2::float8, $3::float8), 4326)::geography,
         origin_address = $4,
         updated_at = now()
     WHERE id = $1 AND status = ANY($5::ride_status[])
     RETURNING id, driver_id,
       ST_Y(origin::geometry) AS origin_lat, ST_X(origin::geometry) AS origin_lng,
       origin_address, status`,
    [rideId, lng, lat, address, allowedStatuses]
  )
  return res.rows[0] ?? null
}

export async function logStatusHistory(data: {
  rideId: bigint
  fromStatus: string | null
  toStatus: string
  actor: string
  actorId?: bigint
  note?: string
}) {
  await pool.query(
    `INSERT INTO ride_status_history
       (ride_id, from_status, to_status, actor, actor_id, note)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [
      data.rideId,
      data.fromStatus,
      data.toStatus,
      data.actor,
      data.actorId ?? null,
      data.note ?? null,
    ]
  )
}

// ── Advance booking ───────────────────────────────────────────

// Replaces the start-OTP hash of a ride that is already driver_arrived (a retried "arrived" re-issuing the PIN).
// Guarded on the status so it can never touch a ride that has moved on.
export async function reissueStartOtpHash(rideId: bigint, hash: string): Promise<boolean> {
  const res = await pool.query(
    `UPDATE rides SET start_otp_hash = $2, updated_at = now() WHERE id = $1 AND status = 'driver_arrived'`,
    [rideId, hash]
  )
  return (res.rowCount ?? 0) > 0
}

// CAS transition — only succeeds if the row is still in `expectedStatus`.
// Returns null (no rows touched) if another caller already moved it on —
// callers must treat null as "lost the race, no-op" rather than an error.
export async function updateRideStatusCAS(
  rideId: bigint,
  expectedStatus: string | string[],
  newStatus: string,
  // Keys must be trusted internal column names — never from user input
  additionalFields?: Record<string, unknown>
): Promise<Ride | null> {
  const fields = additionalFields ?? {}
  const setClauses = ['status = $3', 'updated_at = now()']
  const params: unknown[] = [rideId, Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus], newStatus]
  let p = 4
  for (const [key, val] of Object.entries(fields)) {
    setClauses.push(`${key} = $${p++}`)
    params.push(val)
  }
  const res = await pool.query<Ride>(
    `UPDATE rides SET ${setClauses.join(', ')}
     WHERE id = $1 AND status::text = ANY($2::text[])
     RETURNING *`,
    params
  )
  return res.rows[0] ?? null
}

export interface AdvanceMeta {
  id: string
  ride_id: string
  status: 'pending_driver' | 'driver_confirmed' | 'dispatched' | 'completed' | 'cancelled'
  dispatch_buffer_minutes: number
  dispatch_job_id: string | null
  claimed_by_driver_id: string | null
  claimed_at: string | null
  reminder_24h_sent_at: string | null
  reminder_1h_sent_at: string | null
  reschedule_count: number
  search_until: string | null
  search_alerted_at: string | null
  rate_card_id_at_booking: string | null
  created_at: string
  updated_at: string
}

export async function createAdvanceMeta(data: {
  rideId: bigint
  dispatchBufferMinutes: number
  rateCardIdAtBooking?: bigint
}) {
  const res = await pool.query<AdvanceMeta>(
    `INSERT INTO ride_advance_meta (ride_id, dispatch_buffer_minutes, rate_card_id_at_booking)
     VALUES ($1, $2, $3)
     RETURNING *`,
    [data.rideId, data.dispatchBufferMinutes, data.rateCardIdAtBooking ?? null]
  )
  return res.rows[0]
}

export async function getAdvanceMeta(rideId: bigint): Promise<AdvanceMeta | null> {
  const res = await pool.query<AdvanceMeta>(
    `SELECT * FROM ride_advance_meta WHERE ride_id = $1`,
    [rideId]
  )
  return res.rows[0] ?? null
}

/** The quoted fare of a ride, and whether it is an advance booking: what the late-cancel fee is worked out from. */
export async function getAdvanceFeeContext(rideId: bigint): Promise<{ fare: number; isAdvance: boolean }> {
  const res = await pool.query<{ fare: string | null; is_advance: boolean }>(
    `SELECT fs.total_estimated::text AS fare, EXISTS (SELECT 1 FROM ride_advance_meta m WHERE m.ride_id = r.id) AS is_advance
       FROM rides r LEFT JOIN fare_snapshots fs ON fs.ride_id = r.id WHERE r.id = $1`,
    [rideId],
  )
  const row = res.rows[0]
  return { fare: row?.fare != null ? parseFloat(row.fare) : 0, isAdvance: row?.is_advance ?? false }
}

export async function setAdvanceMetaJobId(rideId: bigint, jobId: string) {
  await pool.query(
    `UPDATE ride_advance_meta SET dispatch_job_id = $2 WHERE ride_id = $1`,
    [rideId, jobId]
  )
}

export async function updateAdvanceMetaStatus(
  rideId: bigint,
  status: AdvanceMeta['status']
) {
  await pool.query(
    `UPDATE ride_advance_meta SET status = $2 WHERE ride_id = $1`,
    [rideId, status]
  )
}

export interface DueScheduledRide {
  id: string
  user_id: string
  category_id: string
  ride_type: string
  is_return_cab: boolean
  origin_lat: number
  origin_lng: number
  dest_lat: number | null
  dest_lng: number | null
}

// Rows whose scheduled_for has entered their own dispatch buffer window.
// Backs both the delayed BullMQ job (optimization) and the repeatable sweep
// (source of truth) — see docs/ADVANCE_BOOKING_PLAN.md §4.3.
export async function getDueScheduledRides(): Promise<DueScheduledRide[]> {
  const res = await pool.query<DueScheduledRide>(
    `SELECT
       r.id, r.user_id, r.category_id, r.ride_type, r.is_return_cab,
       ST_Y(r.origin::geometry)      AS origin_lat,
       ST_X(r.origin::geometry)      AS origin_lng,
       ST_Y(r.destination::geometry) AS dest_lat,
       ST_X(r.destination::geometry) AS dest_lng
     FROM rides r
     JOIN ride_advance_meta ram ON ram.ride_id = r.id
     WHERE r.status = 'scheduled'
       AND r.scheduled_for IS NOT NULL
       AND r.scheduled_for <= now() + (ram.dispatch_buffer_minutes || ' minutes')::interval`
  )
  return res.rows
}

// ── Stuck ride review (stale driver heartbeat sweeper) ────────

export interface StaleRideRow {
  id: string
  driver_id: string
  review_flagged_at: string | null
}

export async function findStaleInProgressRides(staleSeconds: number): Promise<StaleRideRow[]> {
  const res = await pool.query<StaleRideRow>(
    `SELECT r.id, r.driver_id, r.review_flagged_at
     FROM rides r
     JOIN driver_location_snapshots dls ON dls.driver_id = r.driver_id
     WHERE r.status IN ('in_progress', 'returning')
       AND now() - dls.recorded_at > ($1 || ' seconds')::interval`,
    [staleSeconds]
  )
  return res.rows
}

export interface SilentDriverRow { ride_id: string; driver_id: string; driver_name: string | null; silent_seconds: number; last_fix_epoch: number }

// Drivers on a live ride (heading to pickup, waiting, driving, or on the return leg) whose last GPS fix is older than silentSeconds.
export async function findSilentOnTripDrivers(silentSeconds: number): Promise<SilentDriverRow[]> {
  const res = await pool.query<SilentDriverRow>(
    `SELECT r.id::text AS ride_id, r.driver_id::text AS driver_id, d.full_name AS driver_name,
            EXTRACT(EPOCH FROM now() - dls.recorded_at)::int AS silent_seconds,
            EXTRACT(EPOCH FROM dls.recorded_at)::bigint AS last_fix_epoch
     FROM rides r
     JOIN drivers d ON d.id = r.driver_id
     JOIN driver_location_snapshots dls ON dls.driver_id = r.driver_id
     WHERE r.status IN ('accepted', 'driver_arrived', 'in_progress', 'returning')
       AND now() - dls.recorded_at > ($1 || ' seconds')::interval`,
    [silentSeconds]
  )
  return res.rows
}

export async function setDriverAvailability(driverId: bigint, isAvailable: boolean): Promise<void> {
  await pool.query(
    `UPDATE driver_location_snapshots SET is_available = $2, updated_at = now() WHERE driver_id = $1`,
    [driverId, isAvailable]
  )
}

// Idle (status = 'online', never 'on_trip' — that's the separate in-progress-ride
// sweep above) drivers whose GPS has gone stale. Staleness runs from the later of the
// last GPS fix and the session's last change (ds.updated_at, trigger-maintained): the
// snapshot is not refreshed during a trip, so without the session term a driver coming
// off a >10 min ride was forced offline the moment they became 'online' again.
// Same staleSeconds param is reused
// for both the short pause-from-pool tier and the longer force-offline tier —
// see cleanup.worker.ts.
// Can a driver the idle sweep paused be put back? Only an approved driver with an online session whose position is not older than the cap
// (matching ranks by that position; a fresh fix resumes them on its own).
export async function canResumeAfterSweep(driverId: bigint, maxPositionAgeSeconds: number): Promise<boolean> {
  const res = await pool.query(
    `SELECT 1 FROM drivers d
     JOIN driver_sessions ds ON ds.driver_id = d.id AND ds.status = 'online'
     JOIN driver_location_snapshots dls ON dls.driver_id = d.id
     WHERE d.id = $1 AND d.status = 'active'
       AND GREATEST(dls.recorded_at, ds.updated_at) > now() - ($2 || ' seconds')::interval
       AND NOT EXISTS (SELECT 1 FROM rides r WHERE r.driver_id = d.id AND r.status IN ('accepted','driver_arrived','in_progress','returning'))`,
    [driverId, maxPositionAgeSeconds]
  )
  return (res.rowCount ?? 0) > 0
}

export async function hasActiveRide(driverId: bigint): Promise<boolean> {
  const res = await pool.query(`SELECT 1 FROM rides WHERE driver_id = $1 AND status IN ('accepted','driver_arrived','in_progress','returning') LIMIT 1`, [driverId])
  return (res.rowCount ?? 0) > 0
}

// The idle sweep re-checks a driver right before acting on them: a fix or heartbeat can land between building the list and acting.
export async function isDriverStale(driverId: bigint, staleSeconds: number): Promise<boolean> {
  const res = await pool.query(
    `SELECT 1 FROM driver_sessions ds
     JOIN driver_location_snapshots dls ON dls.driver_id = ds.driver_id
     WHERE ds.driver_id = $1 AND ds.status = 'online'
       AND now() - GREATEST(dls.recorded_at, ds.updated_at) > ($2 || ' seconds')::interval`,
    [driverId, staleSeconds]
  )
  return (res.rowCount ?? 0) > 0
}

// The sweep's pause: flips availability off ONLY for a driver who is currently available, and says which session it was. A driver who had
// already paused on purpose is left alone and gets no marker (a heartbeat must never undo a deliberate pause).
export async function pauseIfAvailable(driverId: bigint): Promise<string | null> {
  const res = await pool.query<{ session_id: string }>(
    `UPDATE driver_location_snapshots dls SET is_available = false, updated_at = now()
     FROM driver_sessions ds
     WHERE dls.driver_id = $1 AND ds.driver_id = dls.driver_id AND ds.status = 'online' AND dls.is_available = true
       AND NOT EXISTS (SELECT 1 FROM rides r WHERE r.driver_id = dls.driver_id AND r.status IN ('accepted','driver_arrived','in_progress','returning'))
     RETURNING ds.id::text AS session_id`,
    [driverId]
  )
  return res.rows[0]?.session_id ?? null
}

export async function findStaleOnlineDrivers(staleSeconds: number): Promise<{ driver_id: string }[]> {
  const res = await pool.query<{ driver_id: string }>(
    `SELECT ds.driver_id::text
     FROM driver_sessions ds
     JOIN driver_location_snapshots dls ON dls.driver_id = ds.driver_id
     WHERE ds.status = 'online'
       AND now() - GREATEST(dls.recorded_at, ds.updated_at) > ($1 || ' seconds')::interval`,
    [staleSeconds]
  )
  return res.rows
}

// Orphaned rides: broadcast job died mid-flight (requested), or the driver
// accepted/arrived and the flow was interrupted before in_progress (crash,
// force-quit, network drop). Neither has a GPS heartbeat to key off, unlike
// the in_progress sweeper above — just how long they've sat in that status.
export async function findStaleRequestedRides(minutes: number): Promise<{ id: string }[]> {
  const res = await pool.query<{ id: string }>(
    `SELECT id FROM rides
     WHERE status = 'requested'
       AND updated_at < now() - ($1 || ' minutes')::interval
       -- an advance booking deliberately still searching (advance.service keepSearchingAdvance) is not stale
       AND NOT EXISTS (SELECT 1 FROM ride_advance_meta m WHERE m.ride_id = rides.id AND m.search_until > now())`,
    [minutes]
  )
  return res.rows
}

// Dispatch watchdog: a flagged (dispatch_variant >= 1) ride still 'requested' well past the end of its rounds, with no offer still open.
// Nothing is running for it (a lost round job, a crashed worker), so it would otherwise sit until the 20-minute stale sweep. Age is measured
// from updated_at, like that sweep, so an advance booking is timed from when it became 'requested', not from when it was booked.
export async function findStuckDispatchRides(seconds: number): Promise<{ id: string }[]> {
  const res = await pool.query<{ id: string }>(
    `SELECT r.id::text FROM rides r
     WHERE r.status = 'requested' AND r.dispatch_variant >= 1
       AND r.updated_at < now() - ($1 || ' seconds')::interval
       AND NOT EXISTS (SELECT 1 FROM ride_assignments ra WHERE ra.ride_id = r.id AND ra.status = 'offered' AND ra.expires_at > now())
       AND NOT EXISTS (SELECT 1 FROM ride_advance_meta m WHERE m.ride_id = r.id AND m.search_until > now())`,
    [seconds]
  )
  return res.rows
}

export interface StaleAcceptedOrArrivedRow {
  id: string
  status: 'accepted' | 'driver_arrived'
  driver_id: string
}

export async function findStaleAcceptedOrArrivedRides(
  acceptedHours: number,
  arrivedHours: number
): Promise<StaleAcceptedOrArrivedRow[]> {
  const res = await pool.query<StaleAcceptedOrArrivedRow>(
    // An advance booking is accepted early (an admin booked a driver days ahead): the driver cannot be "abandoning" a pickup that is still
    // in the future, so the clock starts at the later of the last update and the pickup time.
    `SELECT id, status, driver_id FROM rides
     WHERE (status = 'accepted'       AND GREATEST(updated_at, COALESCE(scheduled_for, updated_at)) < now() - ($1 || ' hours')::interval)
        OR (status = 'driver_arrived' AND GREATEST(updated_at, COALESCE(scheduled_for, updated_at)) < now() - ($2 || ' hours')::interval)`,
    [acceptedHours, arrivedHours]
  )
  return res.rows
}

/** True for an advance booking whose pickup is still outside its dispatch window, i.e. the normal sweep has not opened it for drivers yet. */
export async function isAdvanceNotYetDue(rideId: bigint, marginMin = 0): Promise<boolean> {
  const res = await pool.query<{ far: boolean }>(
    `SELECT r.scheduled_for > now() + ((ram.dispatch_buffer_minutes + $2::int) || ' minutes')::interval AS far
       FROM rides r JOIN ride_advance_meta ram ON ram.ride_id = r.id
      WHERE r.id = $1 AND r.scheduled_for IS NOT NULL`,
    [rideId, marginMin],
  )
  return res.rows[0]?.far === true
}

/**
 * Quoted package + rates for settling a rental ride (null if not a package rental).
 * Reads the terms pinned on the snapshot at booking (migration 099); COALESCE falls back
 * to the live package only for rides booked before that migration.
 */
export async function getRentalSettlementInputs(rideId: bigint) {
  const res = await pool.query<{
    base_fare: string; surge_multiplier: string
    km_limit: string; duration_minutes: number
    extra_per_km: string; extra_per_min: string
  }>(
    `SELECT fs.base_fare, fs.surge_multiplier,
            COALESCE(fs.rental_km_limit,         rp.km_limit)         AS km_limit,
            COALESCE(fs.rental_duration_minutes, rp.duration_minutes) AS duration_minutes,
            COALESCE(fs.rental_extra_per_km,     rp.extra_per_km)     AS extra_per_km,
            COALESCE(fs.rental_extra_per_min,    rp.extra_per_min)    AS extra_per_min
     FROM fare_snapshots fs
     JOIN rental_packages rp ON rp.id = fs.rental_package_id
     WHERE fs.ride_id = $1`,
    [rideId]
  )
  return res.rows[0] ?? null
}

export async function flagRideForReview(rideId: bigint, reason: string) {
  await pool.query(
    `UPDATE rides SET review_flagged_at = now(), review_reason = $2
     WHERE id = $1 AND review_flagged_at IS NULL`,
    [rideId, reason]
  )
}

export async function createRideAssignment(data: {
  rideId: bigint
  driverId: bigint
  sessionId: bigint
  expiresAt: Date
  broadcastRound: number
  driverLat?: number
  driverLng?: number
  /** Dispatch phase 0 record of what the offer looked like (migration 135). All optional: admin assignment and old callers send none. */
  log?: { straightM: number; shownM: number; radiusM: number; rank: number; reach: 'live' | 'background' | 'no_socket'; fastStep: number }
}) {
  const l = data.log
  await pool.query(
    `INSERT INTO ride_assignments
       (ride_id, driver_id, session_id, expires_at,
        broadcast_round, driver_lat, driver_lng,
        straight_m, shown_m, radius_m, rank, reach, fast_step)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (ride_id, driver_id) DO UPDATE
       SET status = 'offered', expires_at = EXCLUDED.expires_at,
           session_id = EXCLUDED.session_id, broadcast_round = EXCLUDED.broadcast_round,
           -- A re-offer that carries no record (switch off, admin assignment) keeps what an earlier offer recorded.
           straight_m = COALESCE(EXCLUDED.straight_m, ride_assignments.straight_m), shown_m = COALESCE(EXCLUDED.shown_m, ride_assignments.shown_m),
           radius_m = COALESCE(EXCLUDED.radius_m, ride_assignments.radius_m), rank = COALESCE(EXCLUDED.rank, ride_assignments.rank),
           reach = COALESCE(EXCLUDED.reach, ride_assignments.reach), fast_step = COALESCE(EXCLUDED.fast_step, ride_assignments.fast_step),
           responded_at = NULL, cancelled_at = NULL, acked_at = NULL, assigned_by = NULL, driver_acknowledged_at = NULL
       -- Re-offer in a later broadcast round: reopen a declined/expired/cancelled row, else
       -- acceptAssignment (needs status = 'offered') rejects the fresh card with
       -- "Ride no longer available". 'cancelled' matters for admin assignment: cancelAllAssignments()
       -- cancels every open offer first, including the chosen driver's own, and the row must come back.
       -- Only an accepted row stays untouched, and nothing is reopened for a ride that is no longer
       -- 'requested': a slow in-flight broadcast job would otherwise resurrect an offer for a ride another
       -- driver has already taken (a "ghost" request card).
       WHERE ride_assignments.status IN ('offered', 'declined', 'expired', 'cancelled')
         AND EXISTS (SELECT 1 FROM rides r WHERE r.id = ride_assignments.ride_id AND r.status = 'requested')`,
    [
      data.rideId, data.driverId, data.sessionId,
      data.expiresAt, data.broadcastRound,
      data.driverLat ?? null, data.driverLng ?? null,
      l?.straightM ?? null, l?.shownM ?? null, l?.radiusM ?? null, l?.rank ?? null, l?.reach ?? null, l?.fastStep ?? null,
    ]
  )
}

/** One row per broadcast round that did work (migration 135). Callers wrap this: a failed write must never stop a dispatch. */
export async function insertDispatchRound(row: {
  rideId: bigint; round: number; radiusM: number; widestRadiusM: number; fastStep: number; categoryIds: number[]
  found: number; offered: number; liveSkipped: number; declinedSkipped: number; otherSkipped: number
  outcome: 'offered' | 'empty' | 'closed'; diag: Record<string, number> | null
}): Promise<void> {
  await pool.query(
    `INSERT INTO dispatch_rounds
       (ride_id, round, radius_m, widest_radius_m, fast_step, category_ids, found, offered,
        live_skipped, declined_skipped, other_skipped, outcome, diag)
     VALUES ($1,$2,$3,$4,$5,$6::int[],$7,$8,$9,$10,$11,$12,$13)`,
    [row.rideId, row.round, row.radiusM, row.widestRadiusM, row.fastStep, row.categoryIds, row.found, row.offered,
     row.liveSkipped, row.declinedSkipped, row.otherSkipped, row.outcome, row.diag ? JSON.stringify(row.diag) : null]
  )
}

/**
 * Why few or nobody was found: of the drivers with an online session inside the radius (any category), how many each rule would
 * have taken out. A driver can count under several reasons. Read-only; one indexed spatial query.
 */
export async function getDispatchDiag(params: { lat: number; lng: number; radiusMetres: number; categoryIds: bigint[] }): Promise<Record<string, number>> {
  const res = await pool.query<Record<string, number>>(
    `SELECT count(*)::int AS online_in_radius,
            count(*) FILTER (WHERE dls.is_available = false)::int AS paused,
            count(*) FILTER (WHERE NOT (ds.category_id = ANY($3::bigint[])))::int AS other_category,
            count(*) FILTER (WHERE now() - dls.recorded_at > interval '10 minutes')::int AS stale_position,
            count(*) FILTER (WHERE ds.mode <> 'standard')::int AS not_standard_mode,
            count(*) FILTER (WHERE d.status <> 'active')::int AS driver_not_active
       FROM driver_location_snapshots dls
       JOIN driver_sessions ds ON ds.id = dls.session_id
       JOIN drivers d ON d.id = ds.driver_id
      WHERE ds.status = 'online'
        AND ST_DWithin(dls.location, ST_SetSRID(ST_MakePoint($2::float8, $1::float8), 4326)::geography, $4)`,
    [params.lat, params.lng, params.categoryIds, params.radiusMetres]
  )
  return res.rows[0] ?? {}
}

export async function acceptAssignment(
  rideId: bigint,
  driverId: bigint,
  billingMode: BillingMode
): Promise<string[] | false> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')

    const rideRes = await client.query(
      `UPDATE rides
       SET status = 'accepted',
           driver_id = $2,
           accepted_at = now(),
           billing_mode_snapshot = $3
       WHERE id = $1 AND status = 'requested'
         AND EXISTS (
           -- Driver must have an outstanding, unexpired offer for this ride. Admin force-assign creates its
           -- own 'offered' row with expiresAt = now() and accepts it immediately, so a few seconds of grace
           -- (which also absorbs client latency) keeps that path working while an offer the driver sat on
           -- for minutes can no longer be accepted.
           SELECT 1 FROM ride_assignments
           WHERE ride_id = $1 AND driver_id = $2 AND status = 'offered'
             AND expires_at > now() - interval '5 seconds'
         )
         -- A driver already on a live ride cannot take another one off an older, still-open offer.
         AND NOT EXISTS (
           SELECT 1 FROM rides live
           WHERE live.driver_id = $2 AND live.id <> $1
             AND live.status IN ('accepted', 'driver_arrived', 'in_progress', 'returning')
         )
       RETURNING id`,
      [rideId, driverId, billingMode]
    )

    if (!rideRes.rows.length) {
      await client.query('ROLLBACK')
      return false
    }

    const sessionRes = await client.query(
      `SELECT id FROM driver_sessions
       WHERE driver_id = $1 AND status = 'online'`,
      [driverId]
    )
    const sessionId: bigint | undefined = sessionRes.rows[0]?.id

    const cancelRes = await client.query<{ driver_id: string }>(
      `UPDATE ride_assignments
       SET status = 'cancelled', cancelled_at = now()
       WHERE ride_id = $1 AND driver_id != $2 AND status = 'offered'
       RETURNING driver_id::text`,
      [rideId, driverId]
    )
    const cancelledDriverIds = cancelRes.rows.map(r => r.driver_id)

    // The accepting driver's own other open offers are dead now: they are busy.
    await client.query(
      `UPDATE ride_assignments
       SET status = 'cancelled', cancelled_at = now()
       WHERE driver_id = $1 AND ride_id <> $2 AND status = 'offered'`,
      [driverId, rideId]
    )

    await client.query(
      `UPDATE ride_assignments
       SET status = 'accepted', responded_at = now()
       WHERE ride_id = $1 AND driver_id = $2`,
      [rideId, driverId]
    )

    if (sessionId) {
      await client.query(
        `UPDATE driver_sessions
         SET status = 'on_trip', went_on_trip_at = now()
         WHERE id = $1`,
        [sessionId]
      )
      await client.query(
        `UPDATE driver_location_snapshots
         SET is_available = false
         WHERE driver_id = $1`,
        [driverId]
      )
    }

    await client.query('COMMIT')
    return cancelledDriverIds
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

// Called when a still-broadcasting ('requested') ride is cancelled — mirrors
// the cleanup acceptAssignment() does for the drivers who lost the accept
// race, so drivers holding an unanswered incoming-request card get told to
// dismiss it instead of waiting out the full broadcast window.
export async function cancelAllAssignments(rideId: bigint): Promise<string[]> {
  const res = await pool.query<{ driver_id: string }>(
    `UPDATE ride_assignments
     SET status = 'cancelled', cancelled_at = now()
     WHERE ride_id = $1 AND status = 'offered'
     RETURNING driver_id::text`,
    [rideId]
  )
  return res.rows.map(r => r.driver_id)
}

// Marks a single manually-offered assignment as expired ahead of the
// fallback broadcast — keeps the audit row honest ('expired', not stuck
// 'offered' forever) once the manual offer's window has passed. Does not
// affect createRideAssignment's ON CONFLICT DO NOTHING behavior.
export async function expireAssignment(rideId: bigint, driverId: bigint): Promise<void> {
  await pool.query(
    `UPDATE ride_assignments
     SET status = 'expired', responded_at = now()
     WHERE ride_id = $1 AND driver_id = $2 AND status = 'offered'`,
    [rideId, driverId]
  )
}

// Offers whose window has passed without an answer: mark them expired so the audit row is honest. Only rows past
// expires_at are touched, so an offer that is still open for its driver is never closed early.
export async function expireLapsedOffers(rideId: bigint): Promise<void> {
  await pool.query(
    `UPDATE ride_assignments
     SET status = 'expired', responded_at = now()
     WHERE ride_id = $1 AND status = 'offered' AND expires_at < now()`,
    [rideId]
  )
}

// Drivers who hold an offer for this ride that is still open (not answered, not past its expiry). Time comes from the database clock only.
export async function getLiveOfferDriverIds(rideId: bigint): Promise<bigint[]> {
  const res = await pool.query<{ driver_id: string }>(
    `SELECT driver_id FROM ride_assignments
     WHERE ride_id = $1 AND status = 'offered' AND expires_at > now()`,
    [rideId]
  )
  return res.rows.map(r => BigInt(r.driver_id))
}

// Open offers and the highest round that wrote assignments, for the decline-promotes-next-round check.
export async function getDispatchState(rideId: bigint): Promise<{ dispatch_variant: number; last_round: number; live_offers: number } | null> {
  const res = await pool.query<{ dispatch_variant: number; last_round: number; live_offers: number }>(
    `SELECT r.dispatch_variant,
            COALESCE(MAX(ra.broadcast_round), 0)::int AS last_round,
            (COUNT(*) FILTER (WHERE ra.status = 'offered' AND ra.expires_at > now()))::int AS live_offers
     FROM rides r LEFT JOIN ride_assignments ra ON ra.ride_id = r.id
     WHERE r.id = $1 AND r.status = 'requested' GROUP BY r.id`, [rideId])
  return res.rows[0] ?? null
}

// Every driver this ride has ever offered to, with the offer's outcome (the wave memory).
export async function getOfferedDrivers(rideId: bigint): Promise<{ driver_id: bigint; status: string }[]> {
  const res = await pool.query<{ driver_id: string; status: string }>(
    `SELECT driver_id::text, status::text AS status FROM ride_assignments WHERE ride_id = $1`, [rideId])
  return res.rows.map((r) => ({ driver_id: BigInt(r.driver_id), status: r.status }))
}

// Drivers who currently hold a live offer for a DIFFERENT ride.
export async function getBusyDriverIds(rideId: bigint): Promise<bigint[]> {
  const res = await pool.query<{ driver_id: string }>(
    `SELECT DISTINCT driver_id::text FROM ride_assignments WHERE ride_id <> $1 AND status = 'offered' AND expires_at > now()`, [rideId])
  return res.rows.map((r) => BigInt(r.driver_id))
}

/** Drivers who took this ride and then dropped out before the trip started (the history row redispatchAfterDriverCancel writes). They must not be offered it again. */
export async function getDriversWhoLeftRide(rideId: bigint): Promise<bigint[]> {
  const res = await pool.query<{ driver_id: string }>(
    `SELECT DISTINCT actor_id::text AS driver_id FROM ride_status_history
      WHERE ride_id = $1 AND actor = 'driver' AND from_status IN ('accepted', 'driver_arrived') AND to_status = 'requested' AND actor_id IS NOT NULL`,
    [rideId])
  return res.rows.map((r) => BigInt(r.driver_id))
}

export async function getDeclinedDriverIds(rideId: bigint): Promise<bigint[]> {
  const res = await pool.query<{ driver_id: string }>(
    `SELECT driver_id::text FROM ride_assignments WHERE ride_id = $1 AND status = 'declined'`, [rideId])
  return res.rows.map((r) => BigInt(r.driver_id))
}

// The driver's live app confirmed it received the offer. First ack wins; best effort, never blocks the socket handler.
// `offerRound` (sent by newer driver apps) ties the ack to the offer it answers, so a late ack for an earlier card cannot mark a
// re-opened offer as delivered. Older apps send none and keep the old behaviour.
export async function markOfferAcked(rideId: bigint, driverId: bigint, offerRound?: number): Promise<void> {
  const params: unknown[] = [rideId, driverId]
  let roundClause = ''
  if (offerRound !== undefined) { params.push(offerRound); roundClause = ' AND broadcast_round = $3' }
  await pool.query(
    `UPDATE ride_assignments SET acked_at = now()
     WHERE ride_id = $1 AND driver_id = $2 AND status = 'offered' AND acked_at IS NULL${roundClause}`,
    params
  )
}

// Driver explicitly declined the offer. Without this, declining was purely a
// client-side dismissal — the row stayed 'offered' and getPendingAssignmentsForDriver
// (below) would resurrect the same request, ringtone and all, on the driver's very
// next socket reconnect within the offer's window (app foreground/background, a
// network blip, even the reconnect right after finishing an unrelated trip).
export async function declineAssignment(rideId: bigint, driverId: bigint): Promise<void> {
  await pool.query(
    `UPDATE ride_assignments
     SET status = 'declined', responded_at = now()
     WHERE ride_id = $1 AND driver_id = $2 AND status = 'offered'`,
    [rideId, driverId]
  )
}

export async function getCityBillingMode(cityId: bigint): Promise<BillingMode> {
  const res = await pool.query<{ billing_mode: BillingMode }>(
    `SELECT billing_mode FROM cities WHERE id = $1`,
    [cityId]
  )
  // Unlike getRideById et al., a missing city here is always a caller bug
  // (the ride's origin_city_id came from the DB), not a normal not-found
  // path a service layer needs to branch on — so throw directly.
  if (!res.rows.length) {
    throw Object.assign(new Error('City not found'), { httpStatus: 404 })
  }
  return res.rows[0]!.billing_mode
}

export async function hasRideGpsActivity(rideId: bigint, driverId: bigint): Promise<boolean> {
  const res = await pool.query<{ exists: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM gps_tracks WHERE ride_id = $1 AND driver_id = $2) AS exists`,
    [rideId, driverId]
  )
  return res.rows[0]?.exists ?? false
}

// Every driver in the ride's city, eligible or not — the admin picker shows
// ineligible drivers greyed out with a reason rather than hiding them.
// Mirrors the same gates findNearbyDrivers() uses for broadcast, minus the
// geo-radius cutoff (admin is intentionally picking outside auto-match range).
export async function getAssignCandidates(params: {
  cityId: bigint
  rideLat: number
  rideLng: number
  categoryIds: bigint[]
  minWalletBalance: number
  /** Name or phone fragment, matched server-side across every driver in the city (the list is capped, so a client-side filter cannot find the rest). */
  search?: string
  /** Only drivers with a live session. Offline drivers cannot be assigned anyway, so the picker skips them unless someone searches for one. */
  onlineOnly?: boolean
  /** Exactly one driver: how assigning finds its target, whatever their rank by distance. */
  driverId?: bigint
  limit?: number
}): Promise<AssignCandidate[]> {
  const values: unknown[] = [params.cityId, params.rideLat, params.rideLng, params.categoryIds, params.minWalletBalance]
  let extra = ''
  if (params.driverId !== undefined) { values.push(params.driverId); extra += ` AND d.id = $${values.length}` }
  if (params.onlineOnly) extra += ` AND ds.id IS NOT NULL`
  if (params.search) { values.push(`%${params.search}%`); extra += ` AND (d.full_name ILIKE $${values.length} OR d.phone ILIKE $${values.length})` }
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 50)
  const res = await pool.query<Omit<AssignCandidate, 'eligible' | 'reservable'>>(
    `SELECT
       d.id::text AS driver_id,
       d.full_name AS driver_name,
       d.phone AS driver_phone,
       ds.id::text AS session_id,
       ds.category_id::text AS category_id,
       vc.display_name AS category_name,
       dc.billing_mode AS city_billing_mode,
       (ds.id IS NOT NULL AND ds.status = 'online' AND ds.mode = 'standard') AS is_online,
       (ds.category_id = ANY($4::bigint[])) AS category_ok,
       dv.category_name AS vehicle_category_name,
       COALESCE(dv.category_id = ANY($4::bigint[]), false) AS vehicle_category_ok,
       COALESCE(
         (dc.billing_mode = 'commission' AND COALESCE(dw.balance, 0) >= $5 AND NOT COALESCE(dw.is_frozen, false))
         OR
         (dc.billing_mode = 'package' AND ${PACKAGE_USABLE_CREDIT_SQL} > 0 AND NOT COALESCE(dpw.is_frozen, false)),
         false
       ) AS wallet_ok,
       CASE WHEN dls.location IS NOT NULL THEN
         ST_Distance(
           dls.location,
           ST_SetSRID(ST_MakePoint($3::float8, $2::float8), 4326)::geography
         )
       ELSE NULL END AS distance_metres
     FROM drivers d
     JOIN cities dc ON dc.id = d.city_id AND dc.status = 'active'
     LEFT JOIN driver_sessions ds ON ds.driver_id = d.id AND ds.status = 'online'
     LEFT JOIN driver_location_snapshots dls ON dls.session_id = ds.id
     LEFT JOIN vehicle_categories vc ON vc.id = ds.category_id
     LEFT JOIN LATERAL (
       SELECT v.category_id, c.display_name AS category_name FROM driver_vehicles v JOIN vehicle_categories c ON c.id = v.category_id
        WHERE v.driver_id = d.id AND v.status = 'active' ORDER BY v.is_primary DESC LIMIT 1
     ) dv ON true
     LEFT JOIN driver_wallets dw ON dw.driver_id = d.id
     LEFT JOIN driver_package_wallets dpw ON dpw.driver_id = d.id
     WHERE d.city_id = $1 AND d.status = 'active'${extra}
     ORDER BY distance_metres ASC NULLS LAST, d.full_name ASC
     -- Capped at 50: this is an admin-only picker list, not a per-call-tunable matching algorithm.
     LIMIT ${limit}`,
    values
  )
  return res.rows.map(r => ({ ...r, eligible: r.is_online && r.category_ok && r.wallet_ok, reservable: r.vehicle_category_ok && r.wallet_ok }))
}

export async function setForceAssignGraceJob(rideId: bigint, jobId: string): Promise<void> {
  await pool.query(`UPDATE rides SET force_assign_grace_job_id = $2 WHERE id = $1`, [rideId, jobId])
}

export async function clearForceAssignGraceJob(rideId: bigint): Promise<void> {
  await pool.query(`UPDATE rides SET force_assign_grace_job_id = NULL WHERE id = $1`, [rideId])
}

// Reverts a force-assigned ride back to unassigned if the driver never showed
// activity within the grace window. CAS on (driver_id, status='accepted') so
// a ride that already progressed (driver_arrived/in_progress/etc.) is left alone.
export async function revertForceAssign(rideId: bigint, driverId: bigint): Promise<boolean> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')

    const res = await client.query(
      `UPDATE rides
       SET status = 'requested', driver_id = NULL, accepted_at = NULL,
           force_assign_grace_job_id = NULL, updated_at = now()
       WHERE id = $1 AND driver_id = $2 AND status = 'accepted'
       RETURNING id`,
      [rideId, driverId]
    )

    if (!res.rows.length) {
      await client.query('ROLLBACK')
      return false
    }

    await client.query(
      `UPDATE driver_sessions SET status = 'online' WHERE driver_id = $1 AND status = 'on_trip'`,
      [driverId]
    )
    await client.query(
      `UPDATE driver_location_snapshots SET is_available = true WHERE driver_id = $1`,
      [driverId]
    )

    await client.query('COMMIT')
    return true
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

export async function getUserRideHistory(
  userId: bigint,
  limit: number,
  offset: number
): Promise<{ rows: unknown[]; total: number }> {
  const [dataRes, countRes] = await Promise.all([
    pool.query(
      `SELECT r.id::text, r.status, r.ride_type, r.origin_address, r.destination_address,
              r.requested_at, r.completed_at,
              d.full_name AS driver_name,
              ocar_payable(COALESCE(fs.total_final, fs.total_estimated), fs.discount_amount)::text AS fare
       FROM rides r
       LEFT JOIN drivers d         ON d.id = r.driver_id
       LEFT JOIN fare_snapshots fs ON fs.ride_id = r.id
       WHERE r.user_id = $1
       ORDER BY r.requested_at DESC
       LIMIT $2 OFFSET $3`,
      [userId, limit, offset]
    ),
    pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM rides WHERE user_id = $1`,
      [userId]
    ),
  ])
  return { rows: dataRes.rows, total: parseInt(countRes.rows[0]!.count, 10) }
}

export interface FareRecomputeInput {
  category_id:      number
  ride_type:        string
  is_return_cab:    boolean
  estimated_km:     number
  estimated_min:    number
  stop_count:       number
  trip_hours:       number
  pricing_version:  1 | 2
  rental_package_id: number | null
  origin_city_id:   number | null
  /** 'city' re-quotes on the city card; absent or 'standard' on the standard one. */
  trip_mode?:       'standard' | 'city'
  total_estimated:  number
  /** The offer discount reserved on this quote; 0 when none. */
  discount_amount?: number
}

export async function getFareRecomputeInput(rideId: bigint): Promise<FareRecomputeInput | null> {
  const res = await pool.query(
    `SELECT r.category_id::int, r.origin_city_id::int, r.trip_mode,
            fs.ride_type, fs.is_return_cab, fs.estimated_km::float8, fs.estimated_min::float8,
            fs.stop_count::int, fs.trip_hours::float8, fs.pricing_version::int, fs.rental_package_id::int,
            fs.total_estimated::float8, fs.discount_amount::float8 AS discount_amount
     FROM fare_snapshots fs
     JOIN rides r ON r.id = fs.ride_id
     WHERE fs.ride_id = $1`,
    [rideId]
  )
  return (res.rows[0] as FareRecomputeInput | undefined) ?? null
}

export async function updateFareSnapshotEstimate(
  rideId: bigint,
  fareEstimate: {
    rate_card_id: number | null
    surge_event_id: number | null
    surge_multiplier: number
    breakdown: {
      base_fare: number; distance_fare: number; time_fare: number
      stop_fare: number; hour_surcharge: number; surge_fare: number; total: number
      waiting_fare?: number
    }
  }
): Promise<void> {
  await pool.query(
    `UPDATE fare_snapshots
     SET rate_card_id     = $2,
         surge_event_id   = $3,
         surge_multiplier = $4,
         base_fare        = $5,
         distance_fare    = $6,
         time_fare        = $7,
         stop_fare        = $8,
         hour_surcharge   = $9,
         surge_fare       = $10,
         total_estimated  = $11,
         waiting_fare     = $12
     WHERE ride_id = $1`,
    [
      rideId,
      fareEstimate.rate_card_id,
      fareEstimate.surge_event_id,
      fareEstimate.surge_multiplier,
      fareEstimate.breakdown.base_fare,
      fareEstimate.breakdown.distance_fare,
      fareEstimate.breakdown.time_fare,
      fareEstimate.breakdown.stop_fare,
      fareEstimate.breakdown.hour_surcharge,
      fareEstimate.breakdown.surge_fare,
      fareEstimate.breakdown.total,
      fareEstimate.breakdown.waiting_fare ?? 0,
    ]
  )
}

export async function getUpcomingRides(userId: bigint): Promise<unknown[]> {
  const res = await pool.query(
    `SELECT r.id::text, r.ride_type, r.origin_address, r.destination_address,
            r.scheduled_for,
            ocar_payable(fs.total_estimated, fs.discount_amount)::text AS fare
     FROM rides r
     LEFT JOIN fare_snapshots fs ON fs.ride_id = r.id
     WHERE r.user_id = $1 AND r.status = 'scheduled'
     ORDER BY r.scheduled_for ASC`,
    [userId]
  )
  return res.rows
}

export async function countScheduledRidesForUser(userId: bigint): Promise<number> {
  const res = await pool.query(
    `SELECT COUNT(*)::int AS count FROM rides WHERE user_id = $1 AND status = 'scheduled'`,
    [userId]
  )
  return (res.rows[0] as { count: number }).count
}

export async function getDriverTripHistory(
  driverId: bigint,
  limit: number,
  offset: number
): Promise<{ rows: unknown[]; total: number }> {
  const [dataRes, countRes] = await Promise.all([
    pool.query(
      `SELECT r.id::text, r.status, r.ride_type, r.origin_address, r.destination_address,
              r.requested_at, r.started_at, r.completed_at,
              u.name AS user_name,
              ocar_payable(COALESCE(fs.total_final, fs.total_estimated), fs.discount_amount)::text AS fare,
              COALESCE(p.driver_earning, 0)::text AS driver_earning
       FROM rides r
       LEFT JOIN users u           ON u.id = r.user_id
       LEFT JOIN fare_snapshots fs ON fs.ride_id = r.id
       LEFT JOIN payments p        ON p.ride_id = r.id
       WHERE r.driver_id = $1
       ORDER BY r.requested_at DESC
       LIMIT $2 OFFSET $3`,
      [driverId, limit, offset]
    ),
    pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM rides WHERE driver_id = $1`,
      [driverId]
    ),
  ])
  return { rows: dataRes.rows, total: parseInt(countRes.rows[0]!.count, 10) }
}

export interface PendingAssignment {
  broadcast_round: number | null
  ride_id: string
  expires_at: string
  origin_address: string | null
  destination_address: string | null
  origin_lat: number
  origin_lng: number
  dest_lat: number | null
  dest_lng: number | null
  total_estimated: string | null
  /** What the driver would earn on this ride (the payable), when a rider offer lowered it. */
  driver_fare?: string | null
  ride_type: string
  is_return_cab: boolean
  distance_to_pickup_metres: number
  return_at: string | null
  trip_hours: number | null
  stop_count: number
  payment_channel: string | null
  estimated_km: number | null
  estimated_min: number | null
  rental_km_limit: number | null
}

export async function getPendingAssignmentsForDriver(
  driverId: bigint
): Promise<PendingAssignment[]> {
  const res = await pool.query<PendingAssignment>(
    `SELECT
       ra.ride_id::text,
       ra.expires_at,
       ra.broadcast_round,
       r.origin_address,
       r.destination_address,
       ST_Y(r.origin::geometry)      AS origin_lat,
       ST_X(r.origin::geometry)      AS origin_lng,
       ST_Y(r.destination::geometry) AS dest_lat,
       ST_X(r.destination::geometry) AS dest_lng,
       r.ride_type,
       r.is_return_cab,
       r.return_at,
       r.trip_hours,
       r.payment_channel,
       fs.estimated_km::float8 AS estimated_km,
       fs.estimated_min::float8 AS estimated_min,
       (SELECT rp.km_limit FROM rental_packages rp WHERE rp.id = r.rental_package_id) AS rental_km_limit,
       (SELECT COUNT(*)::int FROM ride_stops rs WHERE rs.ride_id = r.id) AS stop_count,
       fs.total_estimated,
       ocar_payable(fs.total_estimated, fs.discount_amount)::text AS driver_fare,
       COALESCE(
         CASE
           WHEN ra.driver_lat IS NOT NULL AND ra.driver_lng IS NOT NULL
             THEN ST_Distance(
               ST_SetSRID(ST_MakePoint(ra.driver_lng::float8, ra.driver_lat::float8), 4326)::geography,
               r.origin
             )
         END,
         0
       ) AS distance_to_pickup_metres
     FROM ride_assignments ra
     JOIN rides r ON r.id = ra.ride_id
     LEFT JOIN fare_snapshots fs ON fs.ride_id = r.id
     WHERE ra.driver_id = $1
       AND ra.expires_at > now()
       AND r.status = 'requested'
       AND ra.status NOT IN ('accepted', 'cancelled', 'declined', 'expired')`,
    [driverId]
  )
  return res.rows
}

// ── Driver earnings summary ───────────────────────────────────

export type DriverEarningsSummary = {
  total_earnings: number
  trip_count: number
  online_hours: string
  rating: number | null
  chart: number[]
  chart_labels: string[]
  breakdown: { base_fare: number; tips: number; incentives: number; platform_fee: number }
}

export async function getDriverEarningsSummary(
  driverId: bigint,
  period: 'today' | 'week' | 'month'
): Promise<DriverEarningsSummary> {
  const IST = `'Asia/Kolkata'`
  const rangeFrom = period === 'today'
    ? `DATE_TRUNC('day', NOW() AT TIME ZONE ${IST}) AT TIME ZONE ${IST}`
    : period === 'week'
      ? `DATE_TRUNC('day', (NOW() - INTERVAL '6 days') AT TIME ZONE ${IST}) AT TIME ZONE ${IST}`
      : `DATE_TRUNC('day', (NOW() - INTERVAL '29 days') AT TIME ZONE ${IST}) AT TIME ZONE ${IST}`
  const rangeTo = period === 'today'
    ? `DATE_TRUNC('day', NOW() AT TIME ZONE ${IST}) AT TIME ZONE ${IST} + INTERVAL '1 day'`
    : `NOW()`

  const where = `r.driver_id = $1 AND r.status = 'completed'
                 AND r.completed_at >= ${rangeFrom} AND r.completed_at < ${rangeTo}`

  // ONE pass over the driver's rides: per-bucket rows for the chart plus, from ROLLUP, a grand-total row (is_total = 1) for the
  // headline numbers. This replaces a separate totals query that ran the same rides/payments/fare_snapshots join a second time.
  const bucketExpr = period === 'today'
    ? `EXTRACT(HOUR FROM r.completed_at AT TIME ZONE ${IST})::int`
    : `(DATE_TRUNC('day', r.completed_at AT TIME ZONE ${IST}) AT TIME ZONE ${IST})::date::text`

  const [hoursRes, pointsRes, ratingRes] = await Promise.all([
    pool.query<{ online_hours: string }>(
      `SELECT COALESCE(
         EXTRACT(EPOCH FROM SUM(COALESCE(went_offline_at, NOW()) - went_online_at)) / 3600,
         0
       )::text AS online_hours
       FROM driver_sessions
       WHERE driver_id = $1
         AND went_online_at >= ${rangeFrom} AND went_online_at < ${rangeTo}`,
      [driverId]
    ),
    pool.query<{ bucket: number | string | null; is_total: number; earnings: string; trips: string; fare: string }>(
      `SELECT bucket, GROUPING(bucket)::int AS is_total,
              COALESCE(SUM(earn), 0)::text AS earnings,
              COUNT(*)::text               AS trips,
              COALESCE(SUM(fare), 0)::text AS fare
       FROM (
         SELECT ${bucketExpr} AS bucket,
                p.driver_earning::numeric AS earn,
                ocar_payable(COALESCE(fs.total_final, fs.total_estimated), fs.discount_amount)::numeric AS fare
         FROM rides r
         LEFT JOIN payments p        ON p.ride_id = r.id
         LEFT JOIN fare_snapshots fs ON fs.ride_id = r.id
         WHERE ${where}
       ) t
       GROUP BY ROLLUP (bucket)
       ORDER BY is_total, bucket`,
      [driverId]
    ),
    pool.query<{ rating_avg: string | null }>(
      `SELECT rating_avg::text FROM drivers WHERE id = $1`,
      [driverId]
    ),
  ])

  const totalRow      = pointsRes.rows.find(r => r.is_total === 1)
  const bucketRows    = pointsRes.rows.filter(r => r.is_total !== 1)
  const totalEarnings = parseFloat(totalRow?.earnings ?? '0')
  const tripCount     = parseInt(totalRow?.trips ?? '0', 10)
  const totalFare     = parseFloat(totalRow?.fare ?? '0')
  const rawHours      = parseFloat(hoursRes.rows[0]?.online_hours ?? '0')
  const rating        = ratingRes.rows[0]?.rating_avg != null ? parseFloat(ratingRes.rows[0]!.rating_avg) : null

  const h = Math.floor(rawHours)
  const m = Math.round((rawHours - h) * 60)
  const onlineHours = h > 0 ? `${h}h${m > 0 ? ` ${m}m` : ''}` : `${m}m`

  // Build chart + labels
  let chart: number[]
  let chartLabels: string[]

  if (period === 'today') {
    const map = new Map<number, number>()
    for (const row of bucketRows as { bucket: number; earnings: string }[]) {
      const slot = Math.floor(row.bucket / 3)
      map.set(slot, (map.get(slot) ?? 0) + parseFloat(row.earnings))
    }
    chart = Array.from({ length: 8 }, (_, i) => map.get(i) ?? 0)
    chartLabels = ['12AM', '3AM', '6AM', '9AM', '12PM', '3PM', '6PM', '9PM']
  } else {
    const days = period === 'week' ? 7 : 30
    const map = new Map<string, number>()
    for (const row of bucketRows as { bucket: string; earnings: string }[]) {
      map.set(row.bucket, parseFloat(row.earnings))
    }
    chart = []
    chartLabels = []
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date()
      d.setDate(d.getDate() - i)
      const iso = d.toISOString().split('T')[0]!
      chart.push(map.get(iso) ?? 0)
      if (period === 'week') {
        chartLabels.push(d.toLocaleDateString('en-IN', { weekday: 'short' }))
      } else {
        chartLabels.push(i % 5 === 0 ? String(d.getDate()) : '')
      }
    }
  }

  return {
    total_earnings: totalEarnings,
    trip_count: tripCount,
    online_hours: onlineHours,
    rating,
    chart,
    chart_labels: chartLabels,
    breakdown: {
      base_fare: totalFare,
      tips: 0,
      incentives: 0,
      platform_fee: Math.max(0, Math.round((totalFare - totalEarnings) * 100) / 100),
    },
  }
}

// ── GPS-derived actual distance ─────────────────────────────────

/**
 * Actual distance driven during a ride, computed from GPS breadcrumbs
 * (gps_tracks), not client-reported values. Returns null if fewer than
 * 2 points were recorded (insufficient to form a path — e.g. GPS outage,
 * a very short-lived test ride) so callers can fall back appropriately.
 *
 * `since` (pass the ride's started_at) is not just a filter — gps_tracks is
 * monthly range-partitioned on recorded_at, and without a recorded_at
 * predicate Postgres can't prune partitions, so it'd probe every partition
 * that has ever existed. No upper bound is needed: ride_id already scopes
 * this to one ride.
 */
export async function getGpsTrackedDistanceKm(
  rideId: bigint,
  since: Date,
  // Rentals roam freely — the booked km is only the route to the drop-off, so the
  // 2.5x-of-booked ceiling below would null out exactly the long trips that overrun.
  // Rental callers apply their own speed-based plausibility check instead.
  opts?: { skipCeiling?: boolean },
): Promise<number | null> {
  const res = await pool.query<{ km: string | null; booked_km: string | null }>(
    `SELECT
       CASE WHEN count(*) >= 2
         THEN ST_Length(ST_MakeLine(location::geometry ORDER BY recorded_at)::geography) / 1000
         ELSE NULL
       END AS km,
       (SELECT estimated_km FROM fare_snapshots WHERE ride_id = $1) AS booked_km
     FROM gps_tracks
     WHERE ride_id = $1 AND recorded_at >= $2`,
    [rideId, since]
  )
  const row = res.rows[0]
  const km = row?.km != null ? parseFloat(row.km) : null
  if (km == null) return null

  // Plausibility ceiling: a noisy or jumpy GPS trail can inflate ST_Length far past
  // any real route. Cap at 2.5x the booked distance (generous headroom for legit
  // detours/reroutes); beyond that, return null so verifyEndOTP falls back to the
  // client estimate — the same fallback the <2-points case already triggers.
  const bookedKm = row?.booked_km != null ? parseFloat(row.booked_km) : null
  if (!opts?.skipCeiling && bookedKm != null && bookedKm > 0 && km > bookedKm * 2.5) {
    logger.warn(
      { rideId, gpsKm: km, bookedKm, ceilingKm: bookedKm * 2.5 },
      'GPS-tracked distance implausible, falling back to booked estimate'
    )
    return null
  }
  return km
}

export interface GpsTrailForBilling {
  pings: number
  /** Km between consecutive pings, leaving out stretches where the phone went quiet AND the car moved (see gaps). */
  trackedKm: number
  /** Seconds of those quiet-and-moved stretches. */
  silentMovedSec: number
  /** The quiet-and-moved stretches: the car covered `m` metres in `sec` seconds with no ping in between. */
  gaps: Array<{ fromLat: number; fromLng: number; toLat: number; toLng: number; m: number; sec: number }>
  bookedKm: number | null
}

/**
 * The ride's trail split for billing. A pause with no ping is NOT a lost signal when the car did not move: the driver app only
 * sends a position after 5 m of movement, so a car waiting at a stop is silent. Only silence that came with real movement
 * (`minGapMetres` or more) is a gap; that distance is unknown and the caller fills it with a route.
 */
export async function getGpsTrailForBilling(
  rideId: bigint,
  since: Date,
  gapSeconds: number,
  minGapMetres: number,
): Promise<GpsTrailForBilling> {
  const res = await pool.query<{
    pings: string; tracked_km: string; silent_moved_sec: string; gaps: GpsTrailForBilling['gaps'] | null; booked_km: string | null
  }>(
    `WITH seg AS (
       SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng,
              lag(ST_Y(location::geometry)) OVER w AS plat, lag(ST_X(location::geometry)) OVER w AS plng,
              EXTRACT(EPOCH FROM recorded_at - lag(recorded_at) OVER w) AS sec,
              ST_Distance(location, lag(location) OVER w) AS m
       FROM gps_tracks
       WHERE ride_id = $1 AND recorded_at >= $2
       WINDOW w AS (ORDER BY recorded_at)
     )
     SELECT count(*) AS pings,
            COALESCE(sum(m) FILTER (WHERE sec IS NOT NULL AND (sec <= $3 OR m < $4)), 0) / 1000 AS tracked_km,
            COALESCE(sum(sec) FILTER (WHERE sec > $3 AND m >= $4), 0) AS silent_moved_sec,
            COALESCE(json_agg(json_build_object('fromLat', plat, 'fromLng', plng, 'toLat', lat, 'toLng', lng, 'm', m, 'sec', sec)
                              ORDER BY m DESC) FILTER (WHERE sec > $3 AND m >= $4), '[]'::json) AS gaps,
            (SELECT estimated_km FROM fare_snapshots WHERE ride_id = $1) AS booked_km
     FROM seg`,
    [rideId, since, gapSeconds, minGapMetres],
  )
  const r = res.rows[0]!
  return {
    pings: parseInt(r.pings, 10),
    trackedKm: parseFloat(r.tracked_km),
    silentMovedSec: parseFloat(r.silent_moved_sec),
    gaps: r.gaps ?? [],
    bookedKm: r.booked_km != null ? parseFloat(r.booked_km) : null,
  }
}

// ── ETA accuracy instrumentation ────────────────────────────────
// Logs the routing engine's predicted ETA at the start of a leg, for later
// comparison against the actual elapsed time (already available from
// rides.accepted_at/driver_arrived_at/started_at/completed_at — nothing new
// needed there). Best-effort, never blocks the ride flow — see call sites in
// rides.service.ts's acceptRide/verifyStartOTP.
export async function insertEtaSnapshot(
  rideId: bigint,
  leg: 'to_pickup' | 'to_destination',
  predictedDurationMin: number,
): Promise<void> {
  await pool.query(
    `INSERT INTO ride_eta_snapshots (ride_id, leg, predicted_duration_min)
     VALUES ($1, $2, $3)
     ON CONFLICT (ride_id, leg) DO NOTHING`,
    [rideId, leg, predictedDurationMin]
  )
}

// Shadow ETA samples (migration 136). Callers wrap this: a failed write must never touch a ride or a location ping.
export async function insertEtaShadow(row: {
  rideId: bigint
  leg: 'to_pickup' | 'to_destination'
  kind: 'ours' | 'google'
  etaSec: number
  etaBaseSec?: number | null
  remainingM?: number | null
  offRouteM?: number | null
}): Promise<void> {
  await pool.query(
    `INSERT INTO ride_eta_shadow (ride_id, leg, kind, eta_sec, eta_base_sec, remaining_m, off_route_m)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [row.rideId, row.leg, row.kind, Math.round(row.etaSec), row.etaBaseSec == null ? null : Math.round(row.etaBaseSec),
     row.remainingM == null ? null : Math.round(row.remainingM), row.offRouteM == null ? null : Math.round(row.offRouteM)]
  )
}

// ── Waiting at the pickup ─────────────────────────────────────

/**
 * Minutes the driver has been at the pickup. The clock starts at the later of their "arrived" tap and the first position recorded
 * within `radiusM` of the pickup, so tapping "arrived" from far away cannot start it. Null when no position was ever recorded that
 * close: nobody can say the driver was there, so the caller charges nothing.
 */
export async function getPickupWaitMinutes(
  rideId: bigint, arrivedAt: Date, pickupLat: number, pickupLng: number, radiusM: number,
  /** An advance booking's pickup time: the clock never starts before it (see lib/pickup-wait-floor). */
  notBefore?: Date | null,
): Promise<number | null> {
  const res = await pool.query<{ minutes: string | null }>(
    `SELECT CASE WHEN count(*) = 0 THEN NULL
                 ELSE EXTRACT(EPOCH FROM (now() - GREATEST($2::timestamptz, COALESCE($6::timestamptz, $2::timestamptz), MIN(recorded_at)))) / 60.0 END::text AS minutes
     FROM gps_tracks
     WHERE ride_id = $1
       AND ST_DWithin(location, ST_SetSRID(ST_MakePoint($4::float8, $3::float8), 4326)::geography, $5)`,
    [rideId, arrivedAt, pickupLat, pickupLng, radiusM, notBefore ?? null],
  )
  const m = res.rows[0]?.minutes
  return m != null ? Math.max(0, parseFloat(m)) : null
}

/** The free minutes and rate pinned on the ride at booking; null for a ride booked before waiting charges existed. */
export async function getPickupWaitTerms(rideId: bigint): Promise<{ freeMin: number; perMin: number } | null> {
  const res = await pool.query<{ free: number | null; rate: string | null }>(
    'SELECT pickup_free_wait_min AS free, pickup_wait_per_min AS rate FROM fare_snapshots WHERE ride_id = $1',
    [rideId],
  )
  const r = res.rows[0]
  return r && r.free != null && r.rate != null ? { freeMin: r.free, perMin: parseFloat(r.rate) } : null
}

export async function recordPickupWait(rideId: bigint, minutes: number, charge: number): Promise<void> {
  await pool.query(
    'UPDATE fare_snapshots SET pickup_wait_min = $2, pickup_wait_charge = $3 WHERE ride_id = $1',
    [rideId, Math.round(minutes * 100) / 100, charge],
  )
}

export async function getPickupWaitCharge(rideId: bigint): Promise<number> {
  const res = await pool.query<{ c: string }>('SELECT pickup_wait_charge::text AS c FROM fare_snapshots WHERE ride_id = $1', [rideId])
  return parseFloat(res.rows[0]?.c ?? '0')
}

/**
 * When the wait at the pickup started: the later of the driver's "arrived" tap and the first position recorded within `radiusM` of
 * the pickup (same rule as getPickupWaitMinutes). Null while no position has been recorded that close: the clock has not started.
 */
export async function getPickupWaitStartedAt(
  rideId: bigint, arrivedAt: Date, pickupLat: number, pickupLng: number, radiusM: number,
  /** An advance booking's pickup time: the clock never starts before it (see lib/pickup-wait-floor). */
  notBefore?: Date | null,
): Promise<string | null> {
  const res = await pool.query<{ started_at: Date | null }>(
    `SELECT CASE WHEN count(*) = 0 THEN NULL ELSE GREATEST($2::timestamptz, COALESCE($6::timestamptz, $2::timestamptz), MIN(recorded_at)) END AS started_at
     FROM gps_tracks
     WHERE ride_id = $1
       AND ST_DWithin(location, ST_SetSRID(ST_MakePoint($4::float8, $3::float8), 4326)::geography, $5)`,
    [rideId, arrivedAt, pickupLat, pickupLng, radiusM, notBefore ?? null],
  )
  const at = res.rows[0]?.started_at
  return at ? new Date(at).toISOString() : null
}

// ── Airport toll ──────────────────────────────────────────────

/** Pings inside a zone needed before the trail alone earns a toll: one stray or spoofed position is not a trip through the airport. */
export const TOLL_MIN_TRAIL_PINGS = 3

export interface TollResult { total: number; detail: Array<{ zone: string; amount: number }>; trailOnly: boolean }

/**
 * The airport toll owed on this ride: each zone whose rate was pinned at booking, entered at least once. "Entered" is the pickup or drop
 * sitting inside it, or at least TOLL_MIN_TRAIL_PINGS positions recorded while the trip was under way inside it (a short airport trip may
 * record no ping inside the polygon, hence the endpoints). Positions before the trip started never count. One charge per zone per ride.
 * trailOnly = some charged zone was earned by the trail alone (the only evidence a driver's own phone can fake), so the caller flags it.
 */
export async function getTollForRide(rideId: bigint): Promise<TollResult> {
  const res = await pool.query<{ total: string; detail: Array<{ zone: string; amount: number }>; trail_only: boolean }>(
    `WITH terms AS (
       SELECT (e->>'zone_id')::bigint AS zone_id, e->>'name' AS name, (e->>'amount')::numeric AS amount
         FROM fare_snapshots fs, jsonb_array_elements(fs.toll_terms) e
        WHERE fs.ride_id = $1
     ),
     seen AS (
       SELECT t.name, t.amount,
              (ST_Intersects(z.boundary, r.origin) OR ST_Intersects(z.boundary, r.destination)) AS at_end,
              (SELECT count(*) FROM gps_tracks g
                WHERE g.ride_id = $1 AND r.started_at IS NOT NULL AND g.recorded_at >= r.started_at
                  AND ST_Intersects(z.boundary, g.location)) AS pings
         FROM terms t
         JOIN airport_zones z ON z.id = t.zone_id
         JOIN rides r ON r.id = $1
     ),
     hit AS (SELECT name, amount, at_end FROM seen WHERE at_end OR pings >= $2)
     SELECT COALESCE(sum(amount), 0)::text AS total,
            COALESCE(jsonb_agg(jsonb_build_object('zone', name, 'amount', amount)), '[]'::jsonb) AS detail,
            COALESCE(bool_or(NOT at_end), false) AS trail_only
       FROM hit`,
    [rideId, TOLL_MIN_TRAIL_PINGS],
  )
  const r = res.rows[0]
  return { total: parseFloat(r?.total ?? '0'), detail: r?.detail ?? [], trailOnly: r?.trail_only ?? false }
}

export async function recordToll(rideId: bigint, total: number, detail: Array<{ zone: string; amount: number }>): Promise<void> {
  await pool.query(
    'UPDATE fare_snapshots SET toll_charge = $2, toll_detail = $3::jsonb WHERE ride_id = $1',
    [rideId, total, JSON.stringify(detail)],
  )
}

// ── Night allowance ───────────────────────────────────────────

/** What the night allowance needs from a ride: its type and mode, when the trip started, and the rate on the card it was quoted on. */
export async function getNightTerms(rideId: bigint): Promise<{ ride_type: string; trip_mode: string; started_at: string | null; rate: number } | undefined> {
  const res = await pool.query<{ ride_type: string; trip_mode: string; started_at: string | null; rate: number }>(
    `SELECT r.ride_type, r.trip_mode, r.started_at, rc.night_allowance_per_night::float8 AS rate
       FROM rides r
       JOIN fare_snapshots fs ON fs.ride_id = r.id
       JOIN rate_cards rc ON rc.id = fs.rate_card_id
      WHERE r.id = $1`,
    [rideId],
  )
  return res.rows[0]
}

// ── Receipt ───────────────────────────────────────────────────

/**
 * The recorded route of a trip as [lat, lng] pairs, thinned to at most `max` points, for the receipt's route drawing. `since` (the
 * ride's started_at) lets Postgres prune the monthly gps_tracks partitions. Empty when nothing was recorded.
 */
export async function getTrailPoints(rideId: bigint, since: Date, max = 140): Promise<Array<[number, number]>> {
  const res = await pool.query<{ lat: number; lng: number }>(
    `WITH t AS (
       SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng,
              row_number() OVER (ORDER BY recorded_at) AS rn, count(*) OVER () AS n
         FROM gps_tracks WHERE ride_id = $1 AND recorded_at >= $2
     )
     SELECT lat, lng FROM t WHERE rn = 1 OR rn = n OR rn % GREATEST(CEIL(n::numeric / $3::int)::int, 1) = 0 ORDER BY rn`,
    [rideId, since, max],
  )
  return res.rows.map((r) => [Number(r.lat), Number(r.lng)] as [number, number])
}
