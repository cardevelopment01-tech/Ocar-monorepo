import jwt from 'jsonwebtoken'
import crypto from 'crypto'
import { config } from '@/config'
import type { PrincipalRole, AdminRole } from '@/constants/enums'

export interface AccessTokenPayload {
  sub: string
  code: string
  role: PrincipalRole
  adminRole?: AdminRole
  status?: string
  /** driver session id (refresh family) — lets authenticate() reject a replaced device */
  sid?: string
}

export interface DecodedAccessToken extends AccessTokenPayload {
  iat: number
  exp: number
}

export function signAccessToken(payload: AccessTokenPayload): string {
  const { sub, ...rest } = payload
  const options: jwt.SignOptions = {
    subject: sub,
    expiresIn: config.JWT_ACCESS_EXPIRY as NonNullable<jwt.SignOptions['expiresIn']>,
  }
  return jwt.sign(rest, config.JWT_ACCESS_SECRET, options)
}

export function verifyAccessToken(token: string): DecodedAccessToken {
  const decoded = jwt.verify(token, config.JWT_ACCESS_SECRET, { algorithms: ['HS256'] }) as DecodedAccessToken & { sub: string }
  // Single-purpose tokens signed with the same secret (ping, pending-TOTP) carry no role. Without this check the socket
  // handshake would let a role-less token through as a non-driver principal.
  if (typeof decoded.role !== 'string') throw new jwt.JsonWebTokenError('not an access token')
  return decoded
}

export function generateRefreshToken(): string {
  return crypto.randomBytes(32).toString('hex')
}

// Short-lived, single-purpose token issued after password succeeds for an
// admin with TOTP enabled â€” deliberately shaped nothing like AccessTokenPayload
// (no `role`) so it can never pass authenticate()'s role check even if
// someone tried to use it as a real access token.
const PENDING_TOTP_PURPOSE = 'totp_verify'

export function signPendingTotpToken(adminId: string): string {
  return jwt.sign({ purpose: PENDING_TOTP_PURPOSE }, config.JWT_ACCESS_SECRET, {
    subject: adminId,
    expiresIn: '10m',
  })
}

export function verifyPendingTotpToken(token: string): { adminId: string } {
  const decoded = jwt.verify(token, config.JWT_ACCESS_SECRET, { algorithms: ['HS256'] }) as { sub?: string; purpose?: string }
  if (decoded.purpose !== PENDING_TOTP_PURPOSE || !decoded.sub) {
    throw new Error('Not a valid pending TOTP token')
  }
  return { adminId: decoded.sub }
}

export function hashRefreshToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex')
}

// Native pinger token: lets the in-process Kotlin pinger send location and heartbeat pings only. No role claim, a distinct
// audience, and only verifyPingToken accepts it, so it can never act as a login token (see verifyAccessToken).
export const PING_TOKEN_AUDIENCE = 'ocar-ping'
const PING_TOKEN_PURPOSE = 'ping'
const PING_TOKEN_EXPIRY = '24h'

export interface PingTokenClaims {
  /** driver id */
  driverId: string
  /** the online session id the pings belong to */
  onl: string
  /** the device session id (refresh family), so a replaced device is refused */
  dsid: string | null
}

export function signPingToken(c: PingTokenClaims): string {
  const payload: Record<string, unknown> = { purpose: PING_TOKEN_PURPOSE, onl: c.onl }
  if (c.dsid) payload['dsid'] = c.dsid
  return jwt.sign(payload, config.JWT_ACCESS_SECRET, { subject: c.driverId, audience: PING_TOKEN_AUDIENCE, expiresIn: PING_TOKEN_EXPIRY })
}

/** An expired token throws jsonwebtoken's TokenExpiredError (the route answers AUTH_TOKEN_EXPIRED); anything else wrong throws another error. */
export function verifyPingToken(token: string): PingTokenClaims {
  const d = jwt.verify(token, config.JWT_ACCESS_SECRET, { algorithms: ['HS256'], audience: PING_TOKEN_AUDIENCE }) as {
    sub?: string; purpose?: string; onl?: string; dsid?: string; role?: unknown
  }
  if (d.purpose !== PING_TOKEN_PURPOSE || !d.sub || !d.onl || d.role !== undefined) throw new jwt.JsonWebTokenError('not a ping token')
  return { driverId: d.sub, onl: d.onl, dsid: d.dsid ?? null }
}
