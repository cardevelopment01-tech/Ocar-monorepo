import { driverFare } from '@/modules/offers/driver-fare'
import { Server } from 'socket.io'
import type { Server as HttpServer } from 'http'
import { createAdapter } from '@socket.io/redis-streams-adapter'
import { verifyAccessToken } from '@/lib/jwt'
import { config } from '@/config'
import { pool } from '@/db/client'
import { client as redis } from '@/db/redis'
import { rideAckKey } from '@/constants/redis-keys'
import { getPendingAssignmentsForDriver, markOfferAcked } from '@/modules/rides/rides.repository'
import { updateLocation, driverHeartbeat } from '@/modules/rides/rides.service'
import { logger } from '@/lib/logger'
import { isDriverSessionReplaced } from '@/middleware/auth.middleware'
import { initNearbyBus } from './nearby-bus'
import { roomsAround } from './nearby-cells'

// Room naming conventions:
//   ride:{rideId}   user + driver tracking a ride
//   driver:{id}     private channel for one driver
//   admin:ops       admin live map

let io: Server

// Socket.IO does not wrap listeners: a synchronous throw (e.g. BigInt('x'), destructuring undefined) from a
// client-supplied payload becomes an uncaught exception and kills the whole API process. Every client event
// goes through this wrapper, and ids are parsed with parseId() rather than raw BigInt().
// A live ping is acked with the result of its write, but never later than this: a slow database must not make every app time out (4 s) and
// resend its ping over HTTP, doubling the load exactly when the server is struggling.
const LOCATION_ACK_AT_MOST_MS = 2000

function safeHandler<A extends unknown[]>(
  log: { warn: (o: object, m: string) => void },
  event: string,
  fn: (...args: A) => void | Promise<void>,
): (...args: A) => void {
  return (...args: A) => {
    try {
      const out = fn(...args)
      if (out && typeof (out as Promise<void>).catch === 'function') {
        ;(out as Promise<void>).catch((err: unknown) => log.warn({ err, event }, 'socket handler rejected'))
      }
    } catch (err) {
      log.warn({ err, event }, 'socket handler threw on bad payload')
    }
  }
}

// A rider's app subscribes once per searching ride (and again after a reconnect); more than this per window is a loop or abuse.
const NEARBY_ASK_WINDOW_MS = 60_000
const NEARBY_ASKS_MAX = 12
// While a rider is subscribed, how often the server re-checks that the ride is still theirs and still searching.
const NEARBY_RECHECK_MS = 20_000

const ID_RE = /^\d{1,18}$/
function parseId(v: unknown): bigint | null {
  const str = typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : v
  return typeof str === 'string' && ID_RE.test(str) ? BigInt(str) : null
}
function finiteNum(v: unknown, min: number, max: number): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null
}

export function initSocketServer(httpServer: HttpServer): Server {
  io = new Server(httpServer, {
    cors: {
      origin: config.ALLOWED_ORIGINS.split(',').map(o => o.trim()),
      methods: ['GET', 'POST'],
    },
    // websocket-only: the ALB has no sticky sessions configured, and HTTP
    // long-polling requires every request from a client to land on the same
    // instance to read/write its Engine.IO session -- a plain WebSocket
    // upgrade pins the whole connection to one instance for its lifetime
    // instead, so no session affinity is needed at the load balancer.
    transports: ['websocket'],
    pingTimeout: 60000,
    pingInterval: 25000,
    // Buffers packets emitted to a room during a short disconnect (phone
    // backgrounded, OS suspends idle WebSocket, tab freeze) and replays them
    // + restores room membership automatically on reconnect within the window.
    // Built-in Socket.io v4 feature — no custom replay logic needed.
    // https://socket.io/docs/v4/connection-state-recovery
    connectionStateRecovery: {
      maxDisconnectionDuration: 2 * 60 * 1000,
      skipMiddlewares: true,
    },
  })

  // Without this, io.to(room).emit(...) only reaches sockets connected to THIS
  // process — a client connected to a different API instance would silently
  // never receive the event the moment this runs as more than one instance.
  //
  // The Redis STREAMS adapter, not the classic pub/sub one: connectionStateRecovery
  // (above) is documented as unsupported by the pub/sub adapter ("persisting the
  // packets is not compatible with the Redis PUB/SUB mechanism"), so after a deploy
  // or an instance loss a client that reconnected to a DIFFERENT instance got a
  // fresh session and silently lost the packets emitted while it was away. With
  // streams, the session and missed packets live in Redis, so any instance can
  // restore them. https://socket.io/docs/v4/redis-streams-adapter (Valkey is supported)
  // It reads with a blocking XREAD, so it needs its own connection: never the shared
  // `redis` client (BullMQ's), hence duplicate(). Measured in production (3 servers,
  // 2026-10-17): ElastiCache connections went from 46-47 to 49-50, i.e. about ONE MORE
  // per server than the pub/sub adapter's two (the adapter opens an extra internal
  // connection); Redis memory 4.10% -> 4.2-4.3%, CPU unchanged.
  io.adapter(createAdapter(redis.duplicate()))
  // Live positions of available drivers for searching riders: own Redis channels, not the adapter's stream (nearby-bus.ts).
  initNearbyBus(io)

  io.use((socket, next) => {
    const token =
      (socket.handshake.auth as Record<string, string> | undefined)?.token ??
      socket.handshake.headers?.authorization?.replace('Bearer ', '')

    if (!token) {
      return next(new Error('Authentication required'))
    }

    try {
      const decoded = verifyAccessToken(token)
      socket.data.user = decoded
      if (decoded.role !== 'driver') return next()
      // Fail open like the helper itself: a throw here must not leave the handshake hanging.
      void isDriverSessionReplaced(decoded.sub, decoded.sid)
        .catch(() => false)
        .then((replaced) => next(replaced ? new Error('AUTH_SESSION_REPLACED') : undefined))
    } catch {
      next(new Error('Invalid token'))
    }
  })

  io.on('connection', (socket) => {
    const user = socket.data.user as { sub: string; role: string } | undefined
    const log = logger.child({ socketId: socket.id, userId: user?.sub, role: user?.role })
    log.info('socket connected')

    if (user?.role === 'driver') {
      void socket.join(`driver:${user.sub}`)

      // On reconnect, re-join the active ride room so cancellation / status
      // updates still reach the driver. Socket.io does not persist room
      // membership across reconnects, so we re-assert it here.
      void pool.query<{ id: string }>(
        `SELECT id::text FROM rides
         WHERE driver_id = $1
           AND status IN ('accepted', 'driver_arrived', 'in_progress', 'returning')
         ORDER BY accepted_at DESC NULLS LAST LIMIT 1`,
        [BigInt(user.sub)]
      ).then((res) => {
        const rideId = res.rows[0]?.id
        if (rideId) void socket.join(`ride:${rideId}`)
      }).catch(() => {})

      // Clear ACK key when driver confirms receipt of a ride request
      socket.on('ride:request:ack', safeHandler(log, 'ride:request:ack', (payload?: { rideId?: unknown; offerRound?: unknown }) => {
        const rideId = parseId(payload?.rideId)
        if (rideId === null) return
        void redis.del(rideAckKey(rideId.toString(), user.sub)).catch(() => {})
        // Persist the ack (dispatch phase 1): delivery used to exist only as this Redis key and a log line. Best effort.
        const round = Number.isInteger(payload?.offerRound) ? (payload!.offerRound as number) : undefined
        void markOfferAcked(rideId, BigInt(user.sub), round).catch(() => {})
        // Delivery tracking (see broadcast.processor.ts): the live app saw this request.
        log.info({ event: 'ride_offer_acked', rideId: rideId.toString(), driverId: user.sub }, 'ride request acked')
      }))

      // GPS ping over the already-open connection instead of a fresh HTTP
      // request every ~3s — same handler the POST /sessions/location route uses.
      socket.on('location:update', safeHandler(log, 'location:update', (data?: {
        sessionId?: unknown
        lat?: unknown
        lng?: unknown
        heading?: unknown
        speed?: unknown
        recordedAt?: unknown
      }, ack?: unknown) => {
        // Optional ack (older apps pass none): lets the app tell a ping the server took from one lost on a half-dead connection or a failed
        // write, and resend it over HTTP. Sent once. An ended session counts as received (updateLocation tells the app separately).
        let acked = false
        const reply = (ok: boolean) => {
          if (acked) return
          acked = true
          if (typeof ack === 'function') (ack as (r: { ok: boolean }) => void)({ ok })
        }
        const sessionId = parseId(data?.sessionId)
        const lat = finiteNum(data?.lat, -90, 90)
        const lng = finiteNum(data?.lng, -180, 180)
        if (sessionId === null || lat === null || lng === null) { reply(false); return }
        // The device clock is not trusted, but a wrong one must not silence the driver either: updateLocation
        // replaces an implausible recordedAt with server time (this used to drop the ping, so a phone with a
        // bad clock never updated its location and was swept offline). Anything that isn't a string is stamped now.
        const input: Parameters<typeof updateLocation>[1] = {
          sessionId,
          lat,
          lng,
          // Length-capped: it is only ever parsed, but an oversized string has no business reaching the service.
          recordedAt: typeof data?.recordedAt === 'string' && data.recordedAt.length <= 40
            ? data.recordedAt
            : new Date().toISOString(),
        }
        const ackTimer = setTimeout(() => reply(true), LOCATION_ACK_AT_MOST_MS)
        const heading = finiteNum(data?.heading, 0, 360)
        const speed   = finiteNum(data?.speed, 0, 400)
        if (heading !== null) input.heading = heading
        if (speed   !== null) input.speed   = speed
        updateLocation(BigInt(user.sub), input).then(() => { clearTimeout(ackTimer); reply(true) }).catch((err: unknown) => {
          clearTimeout(ackTimer)
          // Expected: the driver's session was ended server-side and updateLocation has just told them so.
          if ((err as { appCode?: string } | null)?.appCode === 'SESSION_ENDED') { reply(true); return }
          reply(false)
          log.error({ err, sessionId: String(sessionId) }, 'location:update failed')
        })
      }))

      // Liveness only (no position): see driverHeartbeat in rides.service.ts.
      // The app passes an ack callback so it can tell a delivered heartbeat from one lost on a half-dead connection (and then use HTTP).
      socket.on('driver:heartbeat', safeHandler(log, 'driver:heartbeat', (data?: { sessionId?: unknown }, ack?: unknown) => {
        const reply = (ok: boolean, sessionActive = true) => { if (typeof ack === 'function') (ack as (r: { ok: boolean; sessionActive: boolean }) => void)({ ok, sessionActive }) }
        const sessionId = parseId(data?.sessionId)
        if (sessionId === null) { reply(false); return }
        driverHeartbeat(BigInt(user.sub), sessionId).then((r) => reply(true, r !== 'ended')).catch((err: unknown) => { log.error({ err }, 'driver:heartbeat failed'); reply(false) })
      }))

      // On reconnect, immediately re-deliver any assignments the driver may have
      // missed while their socket was down (messages are not buffered by Socket.io).
      void getPendingAssignmentsForDriver(BigInt(user.sub))
        .then((assignments) => {
          for (const a of assignments) {
            const expiresMs = new Date(a.expires_at).getTime()
            if (Date.now() >= expiresMs) continue
            const timeoutSeconds = Math.max(1, Math.floor((expiresMs - Date.now()) / 1000))
            const payload: Record<string, unknown> = {
              rideId:           a.ride_id,
              pickup:           a.origin_address    ?? 'Pickup location',
              drop:             a.destination_address ?? 'Destination',
              pickupLat:        a.origin_lat,
              pickupLng:        a.origin_lng,
              distanceToPickup: Math.round(a.distance_to_pickup_metres),
              estimatedFare:    driverFare(a),
              rideType:         a.ride_type,
              isReturnCab:      a.is_return_cab,
              expiresAt:        a.expires_at,
              timeoutSeconds,
            }
            if (a.broadcast_round != null) payload['offerRound'] = a.broadcast_round
            if (a.dest_lat != null)   payload['destinationLat'] = a.dest_lat
            if (a.dest_lng != null)   payload['destinationLng'] = a.dest_lng
            if (a.return_at != null)  payload['returnAt']  = a.return_at
            if (a.trip_hours != null) payload['tripHours'] = Number(a.trip_hours)
            payload['stopCount'] = a.stop_count
            if (a.payment_channel) payload['paymentChannel'] = a.payment_channel
            if (a.estimated_km != null) payload['tripKm'] = Number(a.estimated_km)
            if (a.estimated_min != null) payload['tripMin'] = Math.round(Number(a.estimated_min))
            if (a.rental_km_limit != null) payload['kmLimit'] = Number(a.rental_km_limit)
            // Emit directly to this socket so the driver sees remaining time, not original
            socket.emit('ride:request', payload)
          }
        })
        .catch((err: unknown) => {
          log.error({ err }, 'reconnect sync failed')
        })
    }

    if (user?.role === 'user') {
      void socket.join(`user:${user.sub}`)
    }

    if (user?.role === 'admin') {
      void socket.join('admin:ops')
    }

    // A searching rider listens to the map cells around THEIR pickup and gets the moving cars of available drivers there
    // (`nearby:car`). The rider never names coordinates: the server reads the pickup from the rider's own ride and only while it
    // is still searching, so this cannot be used to watch drivers anywhere else. Rooms vanish with the socket on disconnect, and
    // while subscribed the ride is re-checked every NEARBY_RECHECK_MS: a client that crashed, lost the network or is modified and
    // never unsubscribes stops hearing cars once its ride is no longer searching.
    if (user?.role === 'user') {
      let nearbyRooms: string[] = []
      let nearbyRideId: bigint | null = null
      let nearbyTimer: ReturnType<typeof setInterval> | undefined
      // Bumped by every subscribe and by leaving: a subscribe whose database lookup is still in flight must not join rooms
      // after the rider has unsubscribed (or asked again), or the socket would listen to cells nobody asked for.
      let nearbyGen = 0
      const nearbyAsks: number[] = []
      const searchingPickup = async (rideId: bigint) => {
        const res = await pool.query<{ lat: number; lng: number }>(
          `SELECT ST_Y(origin::geometry)::float8 AS lat, ST_X(origin::geometry)::float8 AS lng
             FROM rides WHERE id = $1 AND user_id = $2 AND status = 'requested'`,
          [rideId, BigInt(user.sub)]
        )
        return res.rows[0]
      }
      const leaveNearby = () => {
        nearbyGen++
        clearInterval(nearbyTimer)
        nearbyTimer = undefined
        nearbyRideId = null
        for (const room of nearbyRooms) void socket.leave(room)
        nearbyRooms = []
      }
      const recheckNearby = () => {
        clearInterval(nearbyTimer)
        nearbyTimer = setInterval(() => {
          const rideId = nearbyRideId
          if (rideId === null) return
          const gen = nearbyGen
          searchingPickup(rideId)
            .then((row) => { if (gen === nearbyGen && !row) leaveNearby() })
            .catch((err: unknown) => log.warn({ err }, 'nearby recheck failed'))
        }, NEARBY_RECHECK_MS)
      }
      socket.on('nearby:subscribe', safeHandler(log, 'nearby:subscribe', async (payload?: { rideId?: unknown }) => {
        const rideId = parseId(payload?.rideId)
        if (rideId === null) return
        const now = Date.now()
        while (nearbyAsks.length > 0 && now - nearbyAsks[0]! > NEARBY_ASK_WINDOW_MS) nearbyAsks.shift()
        if (nearbyAsks.length >= NEARBY_ASKS_MAX) return
        nearbyAsks.push(now)
        const gen = ++nearbyGen
        const row = await searchingPickup(rideId)
        if (gen !== nearbyGen) return // unsubscribed, or asked again, while the lookup was in flight
        if (!row) { leaveNearby(); return } // not theirs, or no longer searching
        const next = roomsAround(row.lat, row.lng)
        const keep = new Set(next)
        for (const room of nearbyRooms) if (!keep.has(room)) void socket.leave(room)
        for (const room of next) void socket.join(room)
        nearbyRooms = next
        nearbyRideId = rideId
        recheckNearby()
      }))
      socket.on('nearby:unsubscribe', safeHandler(log, 'nearby:unsubscribe', () => { leaveNearby() }))
      socket.on('disconnect', () => { clearInterval(nearbyTimer) })
    }

    socket.on('join:ride', safeHandler(log, 'join:ride', (rawRideId?: unknown) => {
      const callerSub = user?.sub
      const rideBig = parseId(rawRideId)
      if (!callerSub || rideBig === null) return
      const rideId = rideBig.toString()
      // Join immediately so an event fired the instant this arrives isn't missed
      // while the authorization check below is still in flight (Socket.io doesn't
      // buffer per-room events for late joiners); revoke membership if the check fails.
      void socket.join(`ride:${rideId}`)
      void pool.query<{ user_id: string; driver_id: string | null }>(
        `SELECT user_id::text, driver_id::text FROM rides WHERE id = $1`,
        [rideBig]
      ).then((result) => {
        const ride = result.rows[0]
        const isParticipant = !!ride && (
          ride.user_id === callerSub ||
          ride.driver_id === callerSub ||
          user?.role === 'admin'
        )
        if (!isParticipant) void socket.leave(`ride:${rideId}`)
      }).catch(() => { void socket.leave(`ride:${rideId}`) })
    }))

    socket.on('leave:ride', safeHandler(log, 'leave:ride', (rawRideId?: unknown) => {
      const rideId = parseId(rawRideId)
      if (rideId !== null) void socket.leave(`ride:${rideId}`)
    }))

    // Chat-screen presence: the chat page emits open/close as it mounts/unmounts.
    // sendMessage() checks this before pushing/feeding a notification for a new
    // message — no point notifying someone already watching the message arrive
    // live over the socket. Stored on socket.data so it's per-connection and
    // vanishes automatically on disconnect (no explicit cleanup needed).
    socket.on('chat:open', safeHandler(log, 'chat:open', (payload?: { rideId?: unknown }) => {
      const rideId = parseId(payload?.rideId)
      if (rideId !== null) socket.data.openChatRideId = rideId.toString()
    }))
    socket.on('chat:close', safeHandler(log, 'chat:close', () => {
      socket.data.openChatRideId = undefined
    }))

    socket.on('disconnect', (reason) => {
      log.info({ reason }, 'socket disconnected')
    })
  })

  return io
}

// True if any of the owner's connected sockets currently has this ride's chat
// screen open (see 'chat:open'/'chat:close' above). Checks the owner's private
// room (driver:{id} / user:{id}) rather than ride:{rideId} because both parties
// share that room for tracking — this needs the CHAT screen specifically open,
// not just the ride being tracked.
export async function isChatOpen(
  ownerType: 'user' | 'driver',
  ownerId: string,
  rideId: string,
): Promise<boolean> {
  const sockets = await getIO().in(`${ownerType}:${ownerId}`).fetchSockets()
  return sockets.some((s) => s.data['openChatRideId'] === rideId)
}

// Does this driver have a live socket right now, on any API instance? Used by dispatch to decide between waiting for the socket and
// pushing at once. Unknown counts as "yes" (a lookup that fails or takes longer than the cap must never turn into a push storm):
// the caller then falls back to the shorter socket-ack wait.
const SOCKET_PRESENCE_TIMEOUT_MS = 500
// How many live sockets the driver has anywhere in the cluster, or null when that could not be learned in time.
async function driverSocketCount(driverId: string): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const sockets = await Promise.race([
      getIO().in(`driver:${driverId}`).fetchSockets(),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), SOCKET_PRESENCE_TIMEOUT_MS) }),
    ])
    return sockets === null ? null : sockets.length
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

// Dispatch: an unknown answer counts as connected (a push storm is worse than one redundant card).
export async function hasLiveDriverSocket(driverId: string): Promise<boolean> {
  const n = await driverSocketCount(driverId)
  return n === null ? true : n > 0
}

// Idle sweep: an unknown answer counts as NOT connected (the sweep keeps its old behaviour rather than sparing a driver on a guess).
export async function isDriverSocketConnected(driverId: string): Promise<boolean> {
  const n = await driverSocketCount(driverId)
  return n !== null && n > 0
}

// Real-time emits are best-effort side effects of whatever DB action triggered them
// (see goOnline in rides.service.ts, which persists the session/location rows before
// emitting) — they must never be able to fail the primary action. `initSocketServer`
// always runs before `httpServer.listen()` in server.ts, so `io` is unset only in
// contexts that never call listen() at all, i.e. integration tests driving `createApp()`
// directly through supertest. Throwing here turned that test gap into 500s with rows
// left committed behind a "failed" response — return a no-op stub instead.
const NOOP_IO = {
  to: () => ({ emit: () => {} }),
  in:  () => ({ emit: () => {}, fetchSockets: async () => [] }),
} as unknown as Server

export function getIO(): Server {
  if (!io) {
    logger.warn('socket.io not initialised — dropping real-time emit')
    return NOOP_IO
  }
  return io
}

export const socketEvents = {
  sendRideRequest: (driverId: string, data: object) => {
    getIO().to(`driver:${driverId}`).emit('ride:request', data)
  },

  sendRequestExpired: (driverId: string, rideId: string) => {
    getIO().to(`driver:${driverId}`).emit('ride:request_expired', { rideId })
  },

  sendRideStatusUpdate: (rideId: string, data: object) => {
    getIO().to(`ride:${rideId}`).emit('ride:status_update', data)
  },

  // Rider-only channel — for payloads (e.g. ride OTPs) that must never reach
  // the driver's socket, even though driver and rider share the ride:{id} room.
  sendUserUpdate: (userId: string, data: object) => {
    getIO().to(`user:${userId}`).emit('ride:status_update', data)
  },

  sendDriverLocation: (rideId: string, data: { rideId?: string; lat: number; lng: number; heading: number; speed_kmph: number }) => {
    getIO().to(`ride:${rideId}`).emit('driver:location', data)
  },

  // Road-snapped segment of the rental "flexible route" trail — see
  // rides.service.ts updateLocation's TRAIL_SNAP_BATCH_SIZE buffering.
  sendTrailSegment: (rideId: string, points: Array<{ lat: number; lng: number }>) => {
    getIO().to(`ride:${rideId}`).emit('driver:trail_segment', { points })
  },

  sendDriverAssigned: (rideId: string, data: object) => {
    getIO().to(`ride:${rideId}`).emit('ride:driver_assigned', data)
  },

  sendStopUpdated: (rideId: string, data: object) => {
    getIO().to(`ride:${rideId}`).emit('stop:updated', data)
  },

  sendStopAdded: (rideId: string, data: object) => {
    getIO().to(`ride:${rideId}`).emit('stop:added', data)
  },

  sendPickupUpdated: (rideId: string, data: object) => {
    getIO().to(`ride:${rideId}`).emit('ride:pickup_updated', data)
  },

  sendAdminDriverUpdate: (data: object) => {
    getIO().to('admin:ops').emit('driver:location_update', data)
  },

  sendStuckRideFlagged: (rideId: string, data: object) => {
    getIO().to(`ride:${rideId}`).emit('ride:stuck_flagged', data)
    getIO().to('admin:ops').emit('ride:stuck_flagged', { rideId, ...data })
  },

  // In-app notification feed — delivers a fresh item straight into an open
  // app so the bell/feed updates live, without waiting for a manual refetch.
  sendNotification: (ownerType: 'user' | 'driver' | 'admin', ownerId: string, data: object) => {
    const room = ownerType === 'admin' ? 'admin:ops' : `${ownerType}:${ownerId}`
    getIO().to(room).emit('notification:new', data)
  },

  emitChatMessage: (rideId: string, data: object) => {
    getIO().to(`ride:${rideId}`).emit('chat:message', data)
  },
  emitChatRead: (rideId: string, data: object) => {
    getIO().to(`ride:${rideId}`).emit('chat:read', data)
  },
}
