import { describe, it, expect, vi, beforeEach } from 'vitest'
import jwt from 'jsonwebtoken'
import { config } from '@/config'

const m = vi.hoisted(() => ({
  redisGet: vi.fn(), redisSet: vi.fn(),
  getJSON: vi.fn(), findDriverById: vi.fn(), replaced: vi.fn(), getActiveSession: vi.fn(),
  settings: vi.fn(), hasRide: vi.fn(), heartbeat: vi.fn(), updateLocation: vi.fn(),
}))
vi.mock('@/db/redis', () => ({ client: { get: m.redisGet, set: m.redisSet }, getJSON: m.getJSON }))
vi.mock('@/lib/system-config', () => ({ getConfigValue: vi.fn() }))
vi.mock('@/lib/with-timeout', () => ({ withTimeout: (p: unknown) => p }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn() } }))
vi.mock('@/middleware/auth.middleware', () => ({ isDriverSessionReplaced: m.replaced }))
vi.mock('@/modules/auth/auth.repository', () => ({ findDriverById: m.findDriverById }))
vi.mock('@/modules/rides/rides.repository', () => ({ getActiveSession: m.getActiveSession }))
vi.mock('@/lib/native-pinger', async (orig) => ({ ...(await orig<typeof import('@/lib/native-pinger')>()), loadPingerSettings: m.settings }))
vi.mock('@/modules/rides/rides.service', () => ({ driverHasActiveRide: m.hasRide, driverHeartbeat: m.heartbeat, updateLocation: m.updateLocation }))

import { authorizePing, acceptPing, mintPingToken, PingError } from '@/modules/rides/ping.service'
import { signPingToken } from '@/lib/jwt'

const ON = { enabled: true, minVersion: '1.0.0', percent: 100, brandsOff: [], forceIds: [], denyIds: [] }
const req = (token: string | null, extra: Record<string, string> = {}) =>
  ({ headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'x-app-version': '1.6.0', ...extra } }) as never
const good = () => signPingToken({ driverId: '42', onl: '900', dsid: 'fam' })
const code = async (p: Promise<unknown>) => { try { await p } catch (e) { return e instanceof PingError ? `${e.status} ${e.code}` : String(e) } return 'ok' }

beforeEach(() => {
  vi.resetAllMocks()
  m.settings.mockResolvedValue(ON)
  m.replaced.mockResolvedValue(false)
  m.getJSON.mockResolvedValue({ status: 'active' })
  m.redisGet.mockResolvedValue('900')
  m.redisSet.mockResolvedValue('OK')
  m.hasRide.mockResolvedValue(false)
  m.heartbeat.mockResolvedValue('ok')
})

describe('authorizePing status map', () => {
  it('accepts a good ping and returns the driver and online session', async () => {
    expect(await authorizePing(req(good()))).toEqual({ driverId: 42n, sessionId: 900n })
  })
  it('401 AUTH_TOKEN_INVALID: no token, bad signature, an access token', async () => {
    expect(await code(authorizePing(req(null)))).toBe('401 AUTH_TOKEN_INVALID')
    const forged = jwt.sign({ purpose: 'ping', onl: '900' }, 'nope', { subject: '42', audience: 'ocar-ping' })
    expect(await code(authorizePing(req(forged)))).toBe('401 AUTH_TOKEN_INVALID')
    const access = jwt.sign({ role: 'driver' }, config.JWT_ACCESS_SECRET, { subject: '42' })
    expect(await code(authorizePing(req(access)))).toBe('401 AUTH_TOKEN_INVALID')
  })
  it('401 AUTH_TOKEN_EXPIRED is distinct so the app can ask for a new token', async () => {
    const expired = jwt.sign({ purpose: 'ping', onl: '900' }, config.JWT_ACCESS_SECRET, { subject: '42', audience: 'ocar-ping', expiresIn: -5 })
    expect(await code(authorizePing(req(expired)))).toBe('401 AUTH_TOKEN_EXPIRED')
  })
  it('401 AUTH_SESSION_REPLACED, 403 DRIVER_BANNED, 401 for a deleted driver', async () => {
    m.replaced.mockResolvedValue(true)
    expect(await code(authorizePing(req(good())))).toBe('401 AUTH_SESSION_REPLACED')
    m.replaced.mockResolvedValue(false)
    m.getJSON.mockResolvedValue({ status: 'banned' })
    expect(await code(authorizePing(req(good())))).toBe('403 DRIVER_BANNED')
    m.getJSON.mockResolvedValue({ status: 'deleted' })
    expect(await code(authorizePing(req(good())))).toBe('401 AUTH_TOKEN_INVALID')
  })
  it('410 NATIVE_DISABLED when the switch is off, the driver is denied, or the version is too old', async () => {
    m.settings.mockResolvedValue({ ...ON, enabled: false })
    expect(await code(authorizePing(req(good())))).toBe('410 NATIVE_DISABLED')
    m.settings.mockResolvedValue({ ...ON, denyIds: ['42'] })
    expect(await code(authorizePing(req(good())))).toBe('410 NATIVE_DISABLED')
    m.settings.mockResolvedValue({ ...ON, minVersion: '2.0.0' })
    expect(await code(authorizePing(req(good())))).toBe('410 NATIVE_DISABLED')
  })
  it('409 SESSION_ENDED when the token session is not the driver online session (cache and database)', async () => {
    m.redisGet.mockResolvedValue('901')
    expect(await code(authorizePing(req(good())))).toBe('409 SESSION_ENDED')
    m.redisGet.mockResolvedValue(null)
    m.getActiveSession.mockResolvedValue(null)
    expect(await code(authorizePing(req(good())))).toBe('409 SESSION_ENDED')
    m.getActiveSession.mockResolvedValue({ id: '900' })
    expect(await authorizePing(req(good()))).toEqual({ driverId: 42n, sessionId: 900n })
    expect(m.redisSet).toHaveBeenCalledWith('ping:onl:42', '900', 'EX', 30)
  })
})

describe('acceptPing', () => {
  it('sends a location through the normal position path', async () => {
    await acceptPing(42n, 900n, { kind: 'location', lat: 20.3, lng: 85.8, recordedAt: '2026-11-30T10:00:00.000Z' }, 'native')
    expect(m.updateLocation).toHaveBeenCalledWith(42n, expect.objectContaining({ sessionId: 900n, lat: 20.3, lng: 85.8 }), { liveOnly: true })
    expect(m.heartbeat).not.toHaveBeenCalled()
  })
  it('sends a location during a ride through the position path as live-only, not as a heartbeat', async () => {
    m.hasRide.mockResolvedValue(true)
    await acceptPing(42n, 900n, { kind: 'location', lat: 20.3, lng: 85.8 }, 'native')
    expect(m.updateLocation).toHaveBeenCalledWith(42n, expect.objectContaining({ lat: 20.3, lng: 85.8 }), { liveOnly: true })
    expect(m.heartbeat).not.toHaveBeenCalled()
  })
  it('422 for a bad body or a location without coordinates', async () => {
    expect(await code(acceptPing(42n, 900n, { kind: 'nope' }, 'native'))).toBe('422 VALIDATION_ERROR')
    expect(await code(acceptPing(42n, 900n, { kind: 'location' }, 'native'))).toBe('422 VALIDATION_ERROR')
    expect(await code(acceptPing(42n, 900n, { kind: 'location', lat: 999, lng: 1 }, 'native'))).toBe('422 VALIDATION_ERROR')
  })
  it('401 AUTH_TOKEN_INVALID (not 403 BANNED) when the position path says the session is not the driver\'s', async () => {
    m.updateLocation.mockRejectedValue(Object.assign(new Error('x'), { appCode: 'SESSION_MISMATCH', httpStatus: 403 }))
    expect(await code(acceptPing(42n, 900n, { kind: 'location', lat: 1, lng: 1 }, 'native'))).toBe('401 AUTH_TOKEN_INVALID')
  })
  it('409 SESSION_ENDED from a heartbeat or from the position path', async () => {
    m.heartbeat.mockResolvedValue('ended')
    expect(await code(acceptPing(42n, 900n, { kind: 'heartbeat' }, 'native'))).toBe('409 SESSION_ENDED')
    m.updateLocation.mockRejectedValue(Object.assign(new Error('x'), { appCode: 'SESSION_ENDED', httpStatus: 409 }))
    expect(await code(acceptPing(42n, 900n, { kind: 'location', lat: 1, lng: 1 }, 'native'))).toBe('409 SESSION_ENDED')
  })
})

describe('mintPingToken', () => {
  const access = jwt.sign({ role: 'driver', sid: 'fam-9' }, config.JWT_ACCESS_SECRET, { subject: '42' })
  it('mints for a cohort driver, carrying the online session and device session', async () => {
    const t = await mintPingToken(req(access), 42n, { id: 900 })
    expect(jwt.decode(t!)).toMatchObject({ sub: '42', onl: '900', dsid: 'fam-9', aud: 'ocar-ping' })
    // the cached online session is refreshed so a quick offline-then-online does not make the first ping see the old id
    expect(m.redisSet).toHaveBeenCalledWith('ping:onl:42', '900', 'EX', 30)
  })
  it('returns nothing when the pinger is off, there is no session, or minting fails', async () => {
    m.settings.mockResolvedValue({ ...ON, enabled: false })
    expect(await mintPingToken(req(access), 42n, { id: 900 })).toBeUndefined()
    m.settings.mockResolvedValue(ON)
    expect(await mintPingToken(req(access), 42n, null)).toBeUndefined()
    m.settings.mockRejectedValue(new Error('redis down'))
    expect(await mintPingToken(req(access), 42n, { id: 900 })).toBeUndefined()
  })
})
