export type LatLng = [number, number]

const M_PER_DEG = 111_320

// Metres from p to segment a-b, plus the segment's clamped parameter. Flat-earth maths: exact enough over a
// few hundred metres, and this runs on every driver tick so it must stay allocation-light.
function distToSegmentM(p: LatLng, a: LatLng, b: LatLng): number {
  const kx = Math.cos((p[0] * Math.PI) / 180) * M_PER_DEG
  const ax = (a[1] - p[1]) * kx, ay = (a[0] - p[0]) * M_PER_DEG
  const bx = (b[1] - p[1]) * kx, by = (b[0] - p[0]) * M_PER_DEG
  const dx = bx - ax, dy = by - ay
  const len2 = dx * dx + dy * dy
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2))
  return Math.hypot(ax + t * dx, ay + t * dy)
}

const SEARCH_WINDOW = 40 // segments ahead of the last match; keeps a looping route from snapping to its far side
export const ON_ROUTE_M = 150

export type TrimmedRoute = { points: LatLng[]; segIdx: number; offRouteM: number }

// The part of the route still ahead of the car: starts at the car, drops what it has driven. Never moves
// backwards (fromIdx), so GPS jitter cannot make the line grow back. offRouteM says how far the car is from
// the line; beyond ON_ROUTE_M the line is left starting at the next vertex rather than joined to the car.
export function trimRoute(points: LatLng[], pos: LatLng, fromIdx = 0): TrimmedRoute {
  if (points.length < 2) return { points, segIdx: 0, offRouteM: 0 }
  const start = Math.min(Math.max(fromIdx, 0), points.length - 2)
  const end = Math.min(points.length - 2, start + SEARCH_WINDOW)
  let best = start
  let bestD = Infinity
  const scan = (from: number, to: number) => {
    for (let i = from; i <= to; i++) {
      const d = distToSegmentM(pos, points[i]!, points[i + 1]!)
      if (d < bestD) { bestD = d; best = i }
    }
  }
  scan(start, end)
  // Nothing close inside the window: the car may have jumped far ahead (app was away, poll gap). Look at the rest
  // before calling it off-route.
  if (bestD > ON_ROUTE_M && end < points.length - 2) scan(end + 1, points.length - 2)
  const ahead = points.slice(best + 1)
  return { points: bestD <= ON_ROUTE_M ? [pos, ...ahead] : ahead, segIdx: best, offRouteM: bestD }
}

// A ride-detail snapshot of the driver's position is applied only if it is newer than the newest fix we
// already hold. Both times are on the rider's clock (snapshot time = now - server-reported age), so clock
// skew between phone and server never decides it. Age unknown = apply only when we have nothing yet.
// The margin covers network latency (not in the server's age) and the age being rounded down to whole seconds:
// without it a snapshot a second or two older than a live tick can look newer and pull the car backwards.
export const SNAPSHOT_MARGIN_MS = 3_000
export function snapshotIsNewer(ageS: number | null | undefined, now: number, newestFixAt: number | null): boolean {
  if (newestFixAt == null) return true
  if (ageS == null) return false
  return now - ageS * 1000 > newestFixAt + SNAPSHOT_MARGIN_MS
}

export const LIVE_STALE_MS = 15_000 // no fix for this long on a connected socket: start polling the server too
export const POLL_MS = 8_000
export const POLL_MAX_MS = 30_000 // an unchanged answer doubles the gap up to this (a driver waiting at the pickup)

// How long without a fix before the rider is told the position is old: short for a driver known to be moving,
// long for one stopped (a stationary phone sends no fixes), in between when unknown (a server snapshot has no speed).
export function staleAfterMsFor(speedKmph: number | null | undefined): number {
  if (speedKmph == null) return 120_000
  return speedKmph >= 3 ? 45_000 : 180_000
}

// Poll the ride (which carries the driver snapshot) only while it is on and live updates are not arriving.
export function shouldPoll(opts: { active: boolean; appActive: boolean; socketUp: boolean; newestFixAt: number | null; lastPollAt: number; now: number; pollMs?: number; quietMs?: number }): boolean {
  if (!opts.active || !opts.appActive) return false
  if (opts.now - opts.lastPollAt < (opts.pollMs ?? POLL_MS)) return false
  const quiet = opts.newestFixAt == null || opts.now - opts.newestFixAt > (opts.quietMs ?? LIVE_STALE_MS)
  return !opts.socketUp || quiet
}
