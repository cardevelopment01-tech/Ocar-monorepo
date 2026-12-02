import { describe, it, expect } from 'vitest'
import { trimRoute, snapshotIsNewer, shouldPoll, ON_ROUTE_M } from './liveTracking'

// A straight road heading north, a vertex every ~111 m.
const road: [number, number][] = [0, 1, 2, 3, 4, 5].map((i) => [20 + i * 0.001, 85])

describe('trimRoute', () => {
  it('starts the line at the car and drops what was driven', () => {
    const r = trimRoute(road, [20.0025, 85])
    expect(r.segIdx).toBe(2)
    expect(r.points[0]).toEqual([20.0025, 85])
    expect(r.points.slice(1)).toEqual(road.slice(3))
    expect(r.offRouteM).toBeLessThan(1)
  })

  it('never moves backwards even if a jittery fix lands behind', () => {
    const r = trimRoute(road, [20.0005, 85], 3)
    expect(r.segIdx).toBeGreaterThanOrEqual(3)
  })

  it('reports how far off the line the car is and does not join a far-off car to it', () => {
    const r = trimRoute(road, [20.0025, 85.01]) // ~1 km east
    expect(r.offRouteM).toBeGreaterThan(ON_ROUTE_M)
    expect(r.points[0]).not.toEqual([20.0025, 85.01])
  })

  it('leaves a too-short line alone', () => {
    expect(trimRoute([[1, 1]], [1, 1]).points).toEqual([[1, 1]])
  })

  it('collapses to car-to-end near the end of the route', () => {
    const r = trimRoute(road, [20.0049, 85])
    expect(r.points).toEqual([[20.0049, 85], road[5]])
  })
})

describe('snapshotIsNewer', () => {
  it('applies a snapshot when nothing is held yet', () => {
    expect(snapshotIsNewer(100, 1_000_000, null)).toBe(true)
  })
  it('ignores a snapshot older than the live tick we hold', () => {
    expect(snapshotIsNewer(30, 1_000_000, 990_000)).toBe(false) // snapshot is 30 s old, tick 10 s old
  })
  it('applies a snapshot newer than the held fix', () => {
    expect(snapshotIsNewer(2, 1_000_000, 900_000)).toBe(true)
  })
  it('ignores a snapshot of unknown age once a fix is held', () => {
    expect(snapshotIsNewer(null, 1_000_000, 900_000)).toBe(false)
  })
})

describe('shouldPoll', () => {
  const base = { active: true, appActive: true, socketUp: true, newestFixAt: 1_000_000, lastPollAt: 0, now: 1_005_000 }
  it('does not poll while live ticks are flowing', () => expect(shouldPoll(base)).toBe(false))
  it('polls when the socket is down', () => expect(shouldPoll({ ...base, socketUp: false })).toBe(true))
  it('polls when the socket is up but silent', () => expect(shouldPoll({ ...base, now: 1_020_000 })).toBe(true))
  it('polls when no fix was ever received', () => expect(shouldPoll({ ...base, newestFixAt: null })).toBe(true))
  it('throttles to one poll per interval', () => expect(shouldPoll({ ...base, socketUp: false, lastPollAt: 1_000_000 })).toBe(false))
  it('does not poll when the ride is not live or the app is backgrounded', () => {
    expect(shouldPoll({ ...base, socketUp: false, active: false })).toBe(false)
    expect(shouldPoll({ ...base, socketUp: false, appActive: false })).toBe(false)
  })
})
