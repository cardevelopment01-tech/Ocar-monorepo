import { Router, IRouter, RequestHandler } from 'express'
import { AppErrors } from '@/constants/errors'
import { httpError } from '@/lib/errors'
import { authenticate } from '@/middleware/auth.middleware'
import { client as redis } from '@/db/redis'
import { startOtpKey } from '@/constants/redis-keys'
import { getPresignedUrl } from '@/lib/storage'
import { withTripWindow } from '@/lib/trip-window'
import { requireSupportedApp } from '@/modules/app-version/app-version.routes'
import * as service from './rides.service'
import { authorizePing, acceptPing, mintPingToken, PingError } from './ping.service'
import { getAssignment, acknowledgeAssignment } from './assignment.service'
import { pingLimiter } from '@/middleware/rateLimit.middleware'
import { rescheduleAdvanceRide } from './advance.service'
import { listDriverReservations, listStartedBookings, confirmReservation, declineReservation, startReservation } from './reservation.service'
import { processDispatchScheduled } from '@/jobs/processors/dispatch-scheduled.processor'
import * as repo from './rides.repository'
import * as paymentsService from '@/modules/payments/payments.service'
import { returnCabAvailability } from './return-cab-availability'
import { maxPickupRadiusMetres } from '@/constants/limits'
import { buildReceipt } from './receipt/receipt.model'
import { renderReceiptPdf } from './receipt/receipt.pdf'

const HISTORY_LIMIT = 20

// Right token, wrong app (e.g. a rider token on a driver route): 403, not a TypeError on req.driver!.
const onlyDriver: RequestHandler = (req, res, next) => {
  if (req.driver) { next(); return }
  res.status(403).json({ error: AppErrors.AUTH_FORBIDDEN.message, code: AppErrors.AUTH_FORBIDDEN.code })
}
const onlyUser: RequestHandler = (req, res, next) => {
  if (req.user) { next(); return }
  res.status(403).json({ error: AppErrors.AUTH_FORBIDDEN.message, code: AppErrors.AUTH_FORBIDDEN.code })
}

// Actions that START new work. A suspended rider cannot book and a driver who is not 'active' (suspended,
// docs rejected, still pending approval) cannot go online, resume or take an offer. Deliberately NOT applied to
// routes that finish or inspect an existing ride (arrive/start/end/cancel/location/history): suspending someone
// must not strand a passenger mid-trip.
const canBook: RequestHandler = (req, res, next) => {
  if (req.user && req.user.status !== 'suspended' && req.user.status !== 'deleted') { next(); return }
  res.status(403).json({ error: AppErrors.AUTH_FORBIDDEN.message, code: AppErrors.AUTH_FORBIDDEN.code })
}
const canTakeWork: RequestHandler = (req, res, next) => {
  if (req.driver && req.driver.status === 'active') { next(); return }
  const err = req.driver?.status === 'suspended' ? AppErrors.DRIVER_SUSPENDED : AppErrors.DRIVER_NOT_APPROVED
  res.status(403).json({ error: err.message, code: err.code })
}

const router: IRouter = Router()

// ── User ride history ─────────────────────────────────────────

router.get('/me/history', authenticate(), onlyUser, async (req, res, next) => {
  try {
    const userId = req.user!.id
    const page  = Math.max(parseInt((req.query['page'] as string) ?? '1', 10), 1)
    const limit = Math.min(parseInt((req.query['limit'] as string) ?? String(HISTORY_LIMIT), 10), 50)
    const { rows, total } = await repo.getUserRideHistory(userId, limit, (page - 1) * limit)
    res.json({ rides: rows, pagination: { total, page, limit, pages: Math.ceil(total / limit) } })
  } catch (err) { next(err) }
})

// ── User upcoming (scheduled) rides ───────────────────────────

router.get('/me/upcoming', authenticate(), onlyUser, async (req, res, next) => {
  try {
    const userId = req.user!.id
    const rides = await repo.getUpcomingRides(userId)
    res.json({ rides })
  } catch (err) { next(err) }
})

// What the rider is told before booking an advance ride: when driver search starts, how often the time can be changed, and the
// late-cancel fee if an admin has turned it on. Read-only, from the admin's policy.
router.get('/advance-policy', authenticate(), onlyUser, async (_req, res, next) => {
  try { res.json(await service.getAdvanceTerms()) } catch (err) { next(err) }
})

// ── Driver earnings summary ───────────────────────────────────

const VALID_PERIODS = new Set(['today', 'week', 'month'])

router.get('/me/earnings-summary', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const driverId = req.driver!.id
    const period = (req.query['period'] as string) ?? 'today'
    if (!VALID_PERIODS.has(period)) {
      res.status(400).json({ error: 'period must be today, week, or month' }); return
    }
    const summary = await repo.getDriverEarningsSummary(
      driverId,
      period as 'today' | 'week' | 'month'
    )
    res.json(summary)
  } catch (err) { next(err) }
})

// ── Driver trip history ────────────────────────────────────────

router.get('/me/trips', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const driverId = req.driver!.id
    const page  = Math.max(parseInt((req.query['page'] as string) ?? '1', 10), 1)
    const limit = Math.min(parseInt((req.query['limit'] as string) ?? String(HISTORY_LIMIT), 10), 50)
    const { rows, total } = await repo.getDriverTripHistory(driverId, limit, (page - 1) * limit)
    res.json({ trips: rows, pagination: { total, page, limit, pages: Math.ceil(total / limit) } })
  } catch (err) { next(err) }
})

// ── User active ride ──────────────────────────────────────────

router.get('/me/active-user', authenticate(), onlyUser, async (req, res, next) => {
  try {
    const userId = req.user!.id
    const rideId = await repo.getActiveRideIdForUser(userId)
    // 204, not 404: "no active ride" is the normal state, and clients ask on every page load. A 404 shows up as a
    // red console/network error and inflates the 4xx counts for something that is not an error. Every client reads
    // this with a truthiness check, so a missing body behaves exactly like the old 404 did.
    if (!rideId) { res.status(204).end(); return }
    res.json({ rideId })
  } catch (err) { next(err) }
})

// ── Driver active ride ────────────────────────────────────────

router.get('/me/active', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const driverId = req.driver!.id
    // ?include=unsettled_cash: the mobile relaunch check also wants a finished ride whose cash is still unconfirmed.
    const includeUnsettledCash = req.query['include'] === 'unsettled_cash'
    const ride = await repo.getActiveRideForDriver(driverId, includeUnsettledCash)
    if (!ride) { res.status(404).json({ error: 'No active ride' }); return }
    const stops = await repo.getRideStops(BigInt(ride.id))
    const assignment = await getAssignment(BigInt(ride.id), driverId)
    res.json({ ...(await service.withPickupWait(withTripWindow(service.maskRideContacts(ride, 'driver')))), stops, assignment })
  } catch (err) { next(err) }
})

// The driver has seen a ride that was assigned to them (see assignment.service.ts).
router.post('/:id/acknowledge', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    res.json(await acknowledgeAssignment(req.driver!.id, BigInt(req.params['id']!)))
  } catch (err) { next(err) }
})

// ── Driver session ────────────────────────────────────────────

router.post('/sessions/online', authenticate(), onlyDriver, requireSupportedApp, canTakeWork, async (req, res, next) => {
  try {
    const driverId = req.driver!.id
    const session = await service.goOnline(driverId, req.body as Parameters<typeof service.goOnline>[1])
    const pingToken = await mintPingToken(req, driverId, session)
    res.json(pingToken ? { ...session, ping_token: pingToken } : session)
  } catch (err) { next(err) }
})

router.post('/sessions/offline', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const driverId = req.driver!.id
    const session = await service.goOffline(driverId, (req.body as { reason?: string }).reason)
    res.json({ success: true, session })
  } catch (err) { next(err) }
})

router.post('/sessions/location', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const driverId = req.driver!.id
    await service.updateLocation(driverId, req.body as Parameters<typeof service.updateLocation>[1])
    res.json({ success: true })
  } catch (err) { next(err) }
})

router.post('/:id/track', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const rideId = BigInt(req.params['id']!)
    const result = await service.recordTrailBatch(req.driver!.id, rideId, (req.body as { fixes?: unknown } | undefined)?.fixes)
    res.json({ success: true, ...result })
  } catch (err) { next(err) }
})

// Native pinger. Its own token, not authenticate(): the token carries no role and cannot be used anywhere else.
// Errors are RFC 9457 problem+json with a stable `code`, the request id (body and X-Request-Id) and `retry_after` on 429.
function sendPingProblem(req: import('express').Request, res: import('express').Response, e: PingError): void {
  res.status(e.status).type('application/problem+json').set('X-Request-Id', req.requestId)
  if (e.retryAfter !== undefined) res.set('Retry-After', String(e.retryAfter))
  res.json({
    type: 'https://ocar.in/problems/' + e.code.toLowerCase().replace(/_/g, '-'),
    title: e.message, status: e.status, code: e.code, request_id: req.requestId,
    ...(e.retryAfter !== undefined ? { retry_after: e.retryAfter } : {}),
  })
}

router.post('/sessions/ping', pingLimiter, async (req, res, next) => {
  try {
    const { driverId, sessionId } = await authorizePing(req)
    await acceptPing(driverId, sessionId, req.body, 'native')
    res.set('X-Request-Id', req.requestId).json({ success: true })
  } catch (err) {
    if (err instanceof PingError) { sendPingProblem(req, res, err); return }
    next(err)
  }
})

router.post('/sessions/heartbeat', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const raw = (req.body as { sessionId?: unknown } | undefined)?.sessionId
    if (typeof raw !== 'string' && typeof raw !== 'number') throw httpError(422, 'sessionId is required', 'VALIDATION_ERROR')
    let sessionId: bigint
    try { sessionId = BigInt(raw) } catch { throw httpError(422, 'sessionId is invalid', 'VALIDATION_ERROR') }
    const result = await service.driverHeartbeat(req.driver!.id, sessionId)
    res.json({ success: true, sessionActive: result !== 'ended' })
  } catch (err) { next(err) }
})

router.post('/sessions/pause', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    await service.pauseAvailability(req.driver!.id)
    res.json({ success: true })
  } catch (err) { next(err) }
})

router.post('/sessions/resume', authenticate(), onlyDriver, requireSupportedApp, canTakeWork, async (req, res, next) => {
  try {
    await service.resumeAvailability(req.driver!.id)
    res.json({ success: true })
  } catch (err) { next(err) }
})

router.get('/sessions/current', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const driverId = req.driver!.id
    const session = await repo.getActiveSession(driverId)
    const pingToken = await mintPingToken(req, driverId, session)
    res.json(session && pingToken ? { ...session, ping_token: pingToken } : session)
  } catch (err) { next(err) }
})

// ── Ride booking (user) ───────────────────────────────────────

router.post('/', authenticate(), onlyUser, requireSupportedApp, canBook, async (req, res, next) => {
  try {
    const userId = req.user!.id
    const result = await service.createBooking(userId, req.body as import('./rides.types').BookingRequest)
    res.status(201).json(result)
  } catch (err) { next(err) }
})

// Both lookups below used to be public and returned internal driver ids with exact positions, i.e. a free live
// map of the fleet for anyone. They now need a signed-in principal; the response carries only what the apps use.
router.get('/return-cab-available', authenticate(), async (req, res, next) => {
  try {
    const pickupLat = parseFloat(req.query['pickupLat'] as string)
    const pickupLng = parseFloat(req.query['pickupLng'] as string)
    const dropLat   = parseFloat(req.query['dropLat']   as string)
    const dropLng   = parseFloat(req.query['dropLng']   as string)
    const rawCategory = req.query['categoryId']
    if (typeof rawCategory !== 'string' || !/^\d{1,18}$/.test(rawCategory)) {
      res.status(400).json({ error: 'categoryId required' }); return
    }
    const categoryId = BigInt(rawCategory)
    if ([pickupLat, pickupLng, dropLat, dropLng].some(isNaN)) {
      res.status(400).json({ error: 'pickupLat, pickupLng, dropLat, dropLng required' }); return
    }
    const minWalletBalance = await paymentsService.getMinWalletBalance()
    const categoryIds = await repo.getEligibleDriverCategoryIds(categoryId)
    const drivers = await repo.findReturnCabDrivers({ pickupLat, pickupLng, dropLat, dropLng, categoryIds, minWalletBalance })
    // `count` is unchanged for older apps; `nearest_m` lets the rider app show an honest wait next to the saving.
    res.json(returnCabAvailability(drivers, maxPickupRadiusMetres('one_way', null)))
  } catch (err) { next(err) }
})

router.get('/nearby-drivers', authenticate(), async (req, res, next) => {
  try {
    const lat = parseFloat(req.query['lat'] as string)
    const lng = parseFloat(req.query['lng'] as string)
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      res.status(400).json({ error: 'lat and lng required' }); return
    }
    const requested = parseFloat((req.query['radius'] as string) ?? '8000')
    const radius = Number.isFinite(requested) ? Math.min(Math.max(requested, 200), 20000) : 8000
    const drivers = await repo.findAllNearbyDrivers({ lat, lng, radiusMetres: radius })
    // Opaque, stable-per-driver reference (clients key map markers on it) instead of the real driver id.
    res.json({ drivers: drivers.map(d => ({ ...d, driver_id: service.publicDriverRef(d.driver_id) })) })
  } catch (err) { next(err) }
})

// Bookings an admin reserved for this driver. Must sit above GET /:id.
router.get('/reservations', authenticate(), onlyDriver, async (req, res, next) => {
  try { res.json({ reservations: await listDriverReservations(req.driver!.id), started: await listStartedBookings(req.driver!.id) }) } catch (err) { next(err) }
})
router.get('/:id', authenticate(), async (req, res, next) => {
  try {
    const ride = await repo.getRideById(BigInt(req.params['id']!))
    if (!ride) { res.status(404).json({ error: 'Ride not found' }); return }

    const callerId = req.user?.id ?? req.driver?.id ?? req.admin?.id
    const isOwner =
      req.admin ||
      (req.user   && String(ride.user_id)   === String(req.user.id)) ||
      (req.driver && String(ride.driver_id) === String(req.driver.id))
    if (!callerId || !isOwner) {
      res.status(403).json({ error: 'Forbidden', code: 'AUTH_FORBIDDEN' }); return
    }

    const rideIdStr = req.params['id']!
    // Ride OTPs are for the rider to read aloud to the driver — never expose
    // them to the driver's or admin's own view of the ride.
    const isRider = !!req.user
    const [startOtp, endOtp, stops] = await Promise.all([
      isRider ? redis.get(startOtpKey(rideIdStr)) : Promise.resolve(null),
      // The end PIN stays hidden until the driver taps "Arrived at drop".
      isRider && ride.drop_arrived_at && ['in_progress', 'returning'].includes(ride.status)
        ? service.getEndOtp(BigInt(rideIdStr))
        : Promise.resolve(null),
      repo.getRideStops(BigInt(rideIdStr)),
    ])

    let driverPhoto = ride.driver_photo ?? null
    if (driverPhoto) {
      try { driverPhoto = await getPresignedUrl(driverPhoto) }
      catch { driverPhoto = null }
    }

    const viewer = req.admin ? 'admin' : isRider ? 'user' : 'driver'
    const maskedRide = await service.withPickupWait(withTripWindow(service.maskRideContacts(ride, viewer)))
    // max_stops: how many stops this ride may carry (a city ride has its own, lower, limit), so the apps hide "Add stop" when it is full.
    const max_stops = await service.maxStopsFor(ride.trip_mode === 'city' ? 'city' : 'standard')
    res.json({ ...maskedRide, stops, max_stops, driver_photo: driverPhoto, startOtp: startOtp ?? undefined, endOtp: endOtp ?? undefined })
  } catch (err) { next(err) }
})

// ── Trip receipt (PDF) ────────────────────────────────────────
// The rider's own receipt for a finished trip (or a cancellation that carried a fee). Generated on request, never stored or cached
// publicly; the response is private. A trip that is still running, or a free cancellation, has no receipt.
router.get('/:id/receipt.pdf', authenticate(), onlyUser, async (req, res, next) => {
  try {
    const rideId = BigInt(req.params['id']!)
    const ride = await repo.getRideById(rideId)
    if (!ride || String(ride.user_id) !== String(req.user!.id)) { res.status(404).json({ error: 'Ride not found' }); return }
    const cancelled = ride.status === 'cancelled' || ride.status === 'no_drivers'
    const hasFee = Number(ride.cancellation_fee ?? 0) > 0
    if (!(ride.status === 'completed' || (cancelled && hasFee))) {
      res.status(409).json({ error: 'There is no receipt for this trip', code: 'RECEIPT_NOT_AVAILABLE' }); return
    }
    const [stops, trail] = await Promise.all([
      repo.getRideStops(rideId),
      ride.started_at && !cancelled ? repo.getTrailPoints(rideId, new Date(ride.started_at)) : Promise.resolve([] as Array<[number, number]>),
    ])
    const model = buildReceipt(withTripWindow(ride), stops, trail)
    const pdf = await renderReceiptPdf(model)
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename="Ocar-receipt-${rideId}.pdf"`)
    res.setHeader('Cache-Control', 'private, no-store')
    res.send(pdf)
  } catch (err) { next(err) }
})

// ── Ride cancellation ─────────────────────────────────────────

router.post('/:id/cancel', authenticate(), onlyUser, async (req, res, next) => {
  try {
    const userId = req.user!.id
    const { reasonCode, reason } = req.body as { reasonCode?: string; reason?: string }
    const result = await service.cancelRide(userId, BigInt(req.params['id']!), reasonCode, reason)
    res.json(result)
  } catch (err) { next(err) }
})

// What cancelling would cost right now (0 = free), so the app can say so before the rider confirms.
router.get('/:id/cancel-preview', authenticate(), onlyUser, async (req, res, next) => {
  try {
    res.json(await service.getCancelPreview(req.user!.id, BigInt(req.params['id']!)))
  } catch (err) { next(err) }
})

// Change the pickup time of an advance booking that has not started dispatch.
router.patch('/:id/schedule', authenticate(), onlyUser, canBook, async (req, res, next) => {
  try {
    const { scheduledFor } = req.body as { scheduledFor?: unknown }
    if (typeof scheduledFor !== 'string') { res.status(422).json({ error: 'scheduledFor is required', code: 'VALIDATION_ERROR' }); return }
    res.json(await rescheduleAdvanceRide(BigInt(req.params['id']!), scheduledFor, { type: 'user', userId: req.user!.id }))
  } catch (err) { next(err) }
})

router.post('/:id/cancel-driver', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const driverId = req.driver!.id
    const { reasonCode, reason } = req.body as { reasonCode?: string; reason?: string }
    const result = await service.cancelRideAsDriver(driverId, BigInt(req.params['id']!), reasonCode, reason)
    res.json(result)
  } catch (err) { next(err) }
})

router.post('/:id/end-early', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const driverId = req.driver!.id
    const body = req.body as { reasonCode?: string; actualDistanceKm?: number; actualDurationMin?: number }
    if (
      !body.reasonCode ||
      typeof body.actualDistanceKm !== 'number' || !Number.isFinite(body.actualDistanceKm) || body.actualDistanceKm < 0 ||
      typeof body.actualDurationMin !== 'number' || !Number.isFinite(body.actualDurationMin) || body.actualDurationMin < 0
    ) {
      res.status(400).json({ error: 'reasonCode, actualDistanceKm, actualDurationMin (non-negative finite numbers) are required' }); return
    }
    const result = await service.endRideEarlyAsDriver(
      driverId, BigInt(req.params['id']!), body.reasonCode, body.actualDistanceKm, body.actualDurationMin
    )
    res.json(result)
  } catch (err) { next(err) }
})

// ── Driver ride actions ───────────────────────────────────────

// Bookings an admin reserved for this driver (advance rides), and the confirm / hand-back actions on them.
router.post('/:id/reservation/confirm', authenticate(), onlyDriver, async (req, res, next) => {
  try { res.json(await confirmReservation(req.driver!.id, BigInt(req.params['id']!))) } catch (err) { next(err) }
})
router.post('/:id/reservation/start', authenticate(), onlyDriver, async (req, res, next) => {
  try { res.json(await startReservation(req.driver!.id, BigInt(req.params['id']!), (id) => processDispatchScheduled({ rideId: id }))) } catch (err) { next(err) }
})
router.post('/:id/reservation/decline', authenticate(), onlyDriver, async (req, res, next) => {
  try { res.json(await declineReservation(req.driver!.id, BigInt(req.params['id']!))) } catch (err) { next(err) }
})

router.post('/:id/accept', authenticate(), onlyDriver, canTakeWork, async (req, res, next) => {
  try {
    const driverId = req.driver!.id
    const result = await service.acceptRide(driverId, BigInt(req.params['id']!))
    res.json(result)
  } catch (err) { next(err) }
})

router.post('/:id/decline', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const driverId = req.driver!.id
    await service.declineRide(driverId, BigInt(req.params['id']!))
    res.json({ success: true })
  } catch (err) { next(err) }
})

router.post('/:id/arrived', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const driverId = req.driver!.id
    const result = await service.markArrived(driverId, BigInt(req.params['id']!))
    res.json(result)
  } catch (err) { next(err) }
})

router.post('/:id/arrived-at-drop', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const result = await service.markArrivedAtDrop(req.driver!.id, BigInt(req.params['id']!))
    res.json(result)
  } catch (err) { next(err) }
})

router.post('/:id/start-return', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const driverId = req.driver!.id
    const result = await service.startReturn(driverId, BigInt(req.params['id']!))
    res.json(result)
  } catch (err) { next(err) }
})

router.post('/:id/start-otp', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const driverId = req.driver!.id
    const otp = (req.body as { otp?: unknown }).otp
    if (typeof otp !== 'string' || !otp) { res.status(400).json({ error: 'otp is required' }); return }
    const result = await service.verifyStartOTP(driverId, BigInt(req.params['id']!), otp)
    res.json(result)
  } catch (err) { next(err) }
})

router.post('/:id/end-otp', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const driverId = req.driver!.id
    const body = req.body as { otp: string; actual_distance_km?: number; actual_duration_min?: number; actual_end_lat?: number; actual_end_lng?: number }
    if (typeof body.otp !== 'string' || !body.otp) { res.status(400).json({ error: 'otp is required' }); return }
    const result = await service.verifyEndOTP(
      driverId,
      BigInt(req.params['id']!),
      body.otp,
      body.actual_distance_km,
      body.actual_duration_min,
      body.actual_end_lat,
      body.actual_end_lng
    )
    res.json(result)
  } catch (err) { next(err) }
})

router.post('/:id/collect-cash', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const driverId = req.driver!.id
    const rideId = BigInt(req.params['id']!)
    const raw = req.body as { collectedAmount?: unknown; notCollected?: unknown; note?: unknown }
    const body: { collectedAmount?: number; notCollected?: boolean; note?: string } = {}
    if (raw.collectedAmount !== undefined) {
      const n = Number(raw.collectedAmount)
      if (!Number.isFinite(n) || n < 0) {
        res.status(400).json({ error: 'collectedAmount must be a non-negative number' }); return
      }
      body.collectedAmount = n
    }
    if (raw.notCollected !== undefined) {
      if (typeof raw.notCollected !== 'boolean') {
        res.status(400).json({ error: 'notCollected must be a boolean' }); return
      }
      body.notCollected = raw.notCollected
    }
    if (raw.note !== undefined) {
      if (typeof raw.note !== 'string' || raw.note.length > 280) {
        res.status(400).json({ error: 'note must be a string up to 280 characters' }); return
      }
      body.note = raw.note
    }
    const result = await service.collectCash(driverId, rideId, body)
    res.json(result)
  } catch (err) { next(err) }
})

// ── Online ride payment verification (user) ────────────────────

router.post('/:id/payment/verify', authenticate(), onlyUser, async (req, res, next) => {
  try {
    const rideId = BigInt(req.params['id']!)
    const { orderId, paymentId, signature } = req.body as {
      orderId: string; paymentId: string; signature: string
    }
    await paymentsService.verifyRidePayment(rideId, req.user!.id, { orderId, paymentId, signature })
    res.json({ success: true })
  } catch (err) { next(err) }
})

router.post('/:id/payment/retry', authenticate(), onlyUser, async (req, res, next) => {
  try {
    const rideId = BigInt(req.params['id']!)
    const result = await paymentsService.retryRidePayment(rideId, req.user!.id)
    res.json(result)
  } catch (err) { next(err) }
})

router.post('/:id/stops', authenticate(), onlyUser, async (req, res, next) => {
  try {
    const userId = req.user!.id
    const stop = req.body as import('./rides.types').StopInput
    const newStop = await service.addRideStop(userId, BigInt(req.params['id']!), stop)
    res.status(201).json(newStop)
  } catch (err) { next(err) }
})

router.post('/:id/stops/:sequence/unreachable', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const sequence = parseInt(req.params['sequence']!, 10)
    if (isNaN(sequence)) { res.status(400).json({ error: 'sequence required' }); return }
    const result = await service.reportStopUnreachable(req.driver!.id, BigInt(req.params['id']!), sequence)
    res.json(result)
  } catch (err) { next(err) }
})

router.post('/:id/stops/:sequence/skip', authenticate(), onlyUser, async (req, res, next) => {
  try {
    const sequence = parseInt(req.params['sequence']!, 10)
    if (isNaN(sequence)) { res.status(400).json({ error: 'sequence required' }); return }
    const result = await service.skipRideStop(req.user!.id, BigInt(req.params['id']!), sequence)
    res.json(result)
  } catch (err) { next(err) }
})

// ── Pickup pin edit (rider, bounded-radius correction) ────────

router.patch('/:id/pickup', authenticate(), onlyUser, async (req, res, next) => {
  try {
    const userId = req.user!.id
    const { lat, lng, address } = req.body as { lat?: unknown; lng?: unknown; address?: unknown }
    if (typeof lat !== 'number' || !Number.isFinite(lat) || typeof lng !== 'number' || !Number.isFinite(lng)) {
      res.status(400).json({ error: 'lat and lng (finite numbers) are required' }); return
    }
    if (address !== undefined && typeof address !== 'string') {
      res.status(400).json({ error: 'address must be a string' }); return
    }
    const result = await service.updateRidePickup(userId, BigInt(req.params['id']!), lat, lng, address ?? null)
    res.json(result)
  } catch (err) { next(err) }
})

router.patch('/:id/stops/:sequence', authenticate(), onlyDriver, async (req, res, next) => {
  try {
    const driverId = req.driver!.id
    const sequence = parseInt(req.params['sequence']!, 10)
    const { status } = req.body as { status: 'arrived' | 'reached' | 'skipped' }
    if (isNaN(sequence) || (status !== 'arrived' && status !== 'reached' && status !== 'skipped')) {
      res.status(400).json({ error: 'sequence and status (arrived|reached|skipped) required' }); return
    }
    const rideId = BigInt(req.params['id']!)
    // Skipping is rider-only now (POST /:id/stops/:sequence/skip). Driver builds from before that
    // still send 'skipped' from their Skip button, so treat it as the new "can't reach this stop"
    // request, which asks the rider, instead of failing it with a 400 mid-trip.
    // ponytail: remove the 'skipped' branch once those driver builds are retired.
    const result = status === 'arrived'
      ? await service.markStopArrived(driverId, rideId, sequence)
      : status === 'skipped'
        ? await service.reportStopUnreachable(driverId, rideId, sequence)
        : await service.markStopStatus(driverId, rideId, sequence, status)
    res.json(result)
  } catch (err) { next(err) }
})

export default router
