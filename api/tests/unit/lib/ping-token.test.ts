import { describe, it, expect } from 'vitest'
import jwt from 'jsonwebtoken'
import { config } from '@/config'
import { signAccessToken, verifyAccessToken, signPingToken, verifyPingToken, signPendingTotpToken } from '@/lib/jwt'

const claims = { driverId: '42', onl: '900', dsid: 'fam-1' }

describe('ping token', () => {
  it('round-trips driver, online session and device session', () => {
    expect(verifyPingToken(signPingToken(claims))).toEqual(claims)
    expect(verifyPingToken(signPingToken({ ...claims, dsid: null })).dsid).toBeNull()
  })
  it('is refused as an access token (socket handshake, rate-limit key and authenticate all use this check)', () => {
    expect(() => verifyAccessToken(signPingToken(claims))).toThrow()
    expect(() => verifyAccessToken(signPendingTotpToken('7'))).toThrow()
  })
  it('refuses an access token, a pending-TOTP token and a wrong-audience token as a ping token', () => {
    expect(() => verifyPingToken(signAccessToken({ sub: '42', code: 'x', role: 'driver' } as never))).toThrow()
    expect(() => verifyPingToken(signPendingTotpToken('7'))).toThrow()
    const noAud = jwt.sign({ purpose: 'ping', onl: '1' }, config.JWT_ACCESS_SECRET, { subject: '42' })
    expect(() => verifyPingToken(noAud)).toThrow()
  })
  it('refuses a ping token that smuggles a role claim', () => {
    const t = jwt.sign({ purpose: 'ping', onl: '1', role: 'driver' }, config.JWT_ACCESS_SECRET, { subject: '42', audience: 'ocar-ping' })
    expect(() => verifyPingToken(t)).toThrow()
  })
  it('reports expiry as TokenExpiredError and a bad signature as something else', () => {
    const expired = jwt.sign({ purpose: 'ping', onl: '1' }, config.JWT_ACCESS_SECRET, { subject: '42', audience: 'ocar-ping', expiresIn: -10 })
    expect(() => verifyPingToken(expired)).toThrow(jwt.TokenExpiredError)
    const forged = jwt.sign({ purpose: 'ping', onl: '1' }, 'not-the-secret', { subject: '42', audience: 'ocar-ping' })
    expect(() => verifyPingToken(forged)).toThrow(jwt.JsonWebTokenError)
  })
})
