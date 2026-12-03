import { z } from 'zod'
import jwt from 'jsonwebtoken'
import type { Request } from 'express'
import { client as redis } from '@/db/redis'
import { withTimeout } from '@/lib/with-timeout'
import { logger } from '@/lib/logger'
import { pingOnlineSessionKey } from '@/constants/redis-keys'
import { verifyAccessToken, verifyPingToken, signPingToken } from '@/lib/jwt'
import { loadPingerSettings, isInPingCohort } from '@/lib/native-pinger'
import { isDriverSessionReplaced } from '@/middleware/auth.middleware'
import { getJSON } from '@/db/redis'
import { findDriverById } from '@/modules/auth/auth.repository'
import * as repo from './rides.repository'
import * as service from './rides.service'

/** Stable error codes of POST /sessions/ping. The native client and the runbook key on these, so never rename one. */
export const PING_ERROR_CODES = [
  'AUTH_TOKEN_EXPIRED', 'AUTH_TOKEN_INVALID', 'AUTH_SESSION_REPLACED', 'DRIVER_BANNED', 'SESSION_ENDED',
  'NATIVE_DISABLED', 'VALIDATION_ERROR', 'RATE_LIMIT_EXCEEDED', 'INTERNAL_ERROR',
] as const
export type PingErrorCode = (typeof PING_ERROR_CODES)[number]

export class PingError extends Error {
  constructor(readonly status: number, readonly code: PingErrorCode, message: string, readonly retryAfter?: number) {
    super(message)
  }
}

/** A 30 s Redis copy of "which session is this driver online in", so a ping costs a cache read, not a database read. */
const ONLINE_CACHE_TTL_SEC = 30
const onlineKey = pingOnlineSessionKey
const PRINCIPAL_KEY = (id: string) => `auth:driver:${id}`

async function currentOnlineSessionId(driverId: bigint): Promise<string | null> {
  const key = onlineKey(driverId.toString())
  const cached = await withTimeout(redis.get(key)).catch(() => null)
  if (cached !== null) return cached === '' ? null : cached
  const session = await repo.getActiveSession(driverId)
  const id = session ? String(session.id) : ''
  await withTimeout(redis.set(key, id, 'EX', ONLINE_CACHE_TTL_SEC)).catch(() => undefined)
  return id === '' ? null : id
}

async function driverStatus(driverId: string): Promise<string | null> {
  const cached = await getJSON<{ status: string }>(PRINCIPAL_KEY(driverId)).catch(() => null)
  if (cached) return cached.status
  const row = await findDriverById(BigInt(driverId))
  return row ? row.status : null
}

function headerString(req: Pick<Request, 'headers'>, name: string): string | undefined {
  const v = req.headers[name]
  return typeof v === 'string' && v.length > 0 && v.length <= 64 ? v : undefined
}

/** Verifies the ping token and everything the route must check before accepting a ping. Throws PingError. */
export async function authorizePing(req: Pick<Request, 'headers'>): Promise<{ driverId: bigint; sessionId: bigint }> {
  const header = req.headers['authorization']
  if (!header?.startsWith('Bearer ')) throw new PingError(401, 'AUTH_TOKEN_INVALID', 'Missing ping token')
  let claims
  try {
    claims = verifyPingToken(header.slice(7))
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) throw new PingError(401, 'AUTH_TOKEN_EXPIRED', 'Ping token expired; ask the app for a new one')
    throw new PingError(401, 'AUTH_TOKEN_INVALID', 'Ping token is not valid')
  }
  if (!/^\d+$/.test(claims.driverId) || !/^\d+$/.test(claims.onl)) throw new PingError(401, 'AUTH_TOKEN_INVALID', 'Ping token is not valid')
  const driverId = BigInt(claims.driverId)

  if (claims.dsid && await isDriverSessionReplaced(claims.driverId, claims.dsid)) {
    throw new PingError(401, 'AUTH_SESSION_REPLACED', 'This account is signed in on another device')
  }
  const status = await driverStatus(claims.driverId)
  if (status === null || status === 'deleted') throw new PingError(401, 'AUTH_TOKEN_INVALID', 'Ping token is not valid')
  if (status === 'banned') throw new PingError(403, 'DRIVER_BANNED', 'This driver account is banned')

  const settings = await loadPingerSettings()
  if (!isInPingCohort(settings, driverId, headerString(req, 'x-app-version'), headerString(req, 'x-device-brand'))) {
    throw new PingError(410, 'NATIVE_DISABLED', 'The native pinger is switched off for this driver; use the normal path')
  }
  const onlineId = await currentOnlineSessionId(driverId)
  if (onlineId === null || onlineId !== claims.onl) throw new PingError(409, 'SESSION_ENDED', 'The online session this token belongs to has ended')
  return { driverId, sessionId: BigInt(claims.onl) }
}

const pingBodySchema = z.object({
  kind: z.enum(['location', 'heartbeat']),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  heading: z.number().optional(),
  speed: z.number().optional(),
  recordedAt: z.string().max(40).optional(),
})

/**
 * Accepts one ping. A location goes through the normal position path, but marked live-only: during a ride it updates the
 * driver's live position (rider map, admin map, silent-driver clock) and nothing else. The ride trail and the fare
 * breadcrumbs stay on the app's own path, so a stretch of road is never recorded twice. A stale location is ignored by
 * the position store itself.
 */
export async function acceptPing(driverId: bigint, sessionId: bigint, rawBody: unknown, writer: 'native'): Promise<void> {
  const parsed = pingBodySchema.safeParse(rawBody)
  if (!parsed.success) throw new PingError(422, 'VALIDATION_ERROR', 'Ping body is not valid')
  const b = parsed.data
  const wantsLocation = b.kind === 'location'
  if (wantsLocation && (b.lat === undefined || b.lng === undefined)) throw new PingError(422, 'VALIDATION_ERROR', 'A location ping needs lat and lng')

  const asHeartbeat = !wantsLocation
  if (asHeartbeat) {
    const r = await service.driverHeartbeat(driverId, sessionId)
    if (r === 'ended') throw new PingError(409, 'SESSION_ENDED', 'The online session has ended')
  } else {
    const loc: Parameters<typeof service.updateLocation>[1] = {
      sessionId, lat: b.lat!, lng: b.lng!, recordedAt: b.recordedAt ?? new Date().toISOString(),
    }
    if (b.heading !== undefined) loc.heading = b.heading
    if (b.speed !== undefined) loc.speed = b.speed
    try {
      await service.updateLocation(driverId, loc, { liveOnly: true })
    } catch (err) {
      const e = err as { appCode?: string; httpStatus?: number }
      if (e.appCode === 'SESSION_ENDED') throw new PingError(409, 'SESSION_ENDED', 'The online session has ended')
      // The token names a session that is not this driver's (a new session was issued): a stale token, not a ban. A 403 would stop the pinger as BANNED.
      if (e.appCode === 'SESSION_MISMATCH') throw new PingError(401, 'AUTH_TOKEN_INVALID', 'This ping token does not match the current session')
      if (e.httpStatus === 422) throw new PingError(422, 'VALIDATION_ERROR', 'Ping coordinates are not valid')
      throw err
    }
  }
  logger.info({ driverId: driverId.toString(), sessionId: sessionId.toString(), kind: asHeartbeat ? 'heartbeat' : 'location', writer }, 'driver ping accepted')
}

/**
 * The ping token for the /sessions/online and /sessions/current responses: only for a driver in the cohort, else undefined
 * (the app stays on its normal path). Never throws: a failure here must not break going online.
 */
export async function mintPingToken(req: Pick<Request, 'headers'>, driverId: bigint, session: { id: unknown } | null): Promise<string | undefined> {
  try {
    if (!session) return undefined
    const settings = await loadPingerSettings()
    if (!isInPingCohort(settings, driverId, headerString(req, 'x-app-version'), headerString(req, 'x-device-brand'))) return undefined
    let dsid: string | null = null
    const h = req.headers['authorization']
    if (h?.startsWith('Bearer ')) dsid = verifyAccessToken(h.slice(7)).sid ?? null
    const onl = String(session.id)
    // The new online session is the truth now: do not leave the previous session's id in the 30 s cache for the first ping to trip over.
    await withTimeout(redis.set(onlineKey(driverId.toString()), onl, 'EX', ONLINE_CACHE_TTL_SEC)).catch(() => undefined)
    logger.info({ driverId: driverId.toString(), onl }, 'ping token minted')
    return signPingToken({ driverId: driverId.toString(), onl, dsid })
  } catch (err) {
    logger.warn({ err, driverId: driverId.toString() }, 'could not mint ping token')
    return undefined
  }
}
