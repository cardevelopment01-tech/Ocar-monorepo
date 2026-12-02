import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AppState } from 'react-native'
import { haversineMetres, simplifyPolyline, useRoomJoin } from '@ocar/mobile-shared'
import { ageEta, driverAtPickup, statusShowsEta } from '@ocar/shared'
import { socket } from '@/services/socket'
import { fetchRide, fetchRouteLeg, fetchUnreadChatCount } from './api'
import type { DriverCancelInfo, RideDetailExtra } from './types'
import { useFocusEffect } from 'expo-router'
import { ON_ROUTE_M, POLL_MAX_MS, POLL_MS, LIVE_STALE_MS, shouldPoll, snapshotIsNewer, staleAfterMsFor, trimRoute, type LatLng } from './liveTracking'

type DriverLocationTick = { lat: number; lng: number; heading?: number; speed_kmph?: number }
type StatusUpdatePayload = {
  status?: string; cancelledBy?: string; reasonCode?: string | null
  fareDrift?: { previousFare: number; currentFare: number }
  finalFare?: number
}
type DriverAssignedPayload = {
  bookedCategoryName?: string | null
  assignedCategoryName?: string | null
}
type StopUpdatedPayload = {
  sequence: number
  status: 'pending' | 'reached' | 'skipped'
  reachedAt: string | null
  // Present only when the driver asked the rider to skip this stop.
  unreachableRequestedAt?: string | null
}
// `stops` = the server's full re-ordered list (nearest-next); absent on older servers.
type StopAddedPayload = { stop: RideDetailExtra['stops'][number]; stops?: RideDetailExtra['stops'] }
type ChatMessagePayload = { senderType: 'user' | 'driver' }

const ROUTE_REFRESH_MS = 60_000
const ROUTE_REFRESH_MOVED_M = 400

type RouteMode = 'pickup-dest' | 'driver-pickup' | 'driver-dest' | 'returning' | 'recap'

function routeModeFor(status: string): RouteMode {
  if (status === 'accepted' || status === 'driver_arrived') return 'driver-pickup'
  if (status === 'returning') return 'returning'
  if (status === 'in_progress') return 'driver-dest'
  if (status === 'completed' || status === 'cancelled') return 'recap'
  return 'pickup-dest'
}

export function useRideTracking(rideId: string) {
  const [ride, setRide] = useState<RideDetailExtra | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [socketConnected, setSocketConnected] = useState(socket.connected)
  const [driverCancelled, setDriverCancelled] = useState<DriverCancelInfo | null>(null)
  const [lastLocationAt, setLastLocationAt] = useState<number | null>(null)
  // How long without a fix before the screen says the position is old (a stopped driver sends no fixes).
  const [staleAfterMs, setStaleAfterMs] = useState(staleAfterMsFor(null))
  const [driverPos, setDriverPos] = useState<[number, number] | null>(null)
  // True only once we have a REAL driver fix (API snapshot or a live tick). driverPos alone can be the pickup
  // point used as a stand-in so the marker isn't at 0,0 -- routing/ETA from that would read "0 min · 0.0 km".
  const [driverLocated, setDriverLocated] = useState(false)
  const [driverHeading, setDriverHeading] = useState(0)
  const [driverHeadingKnown, setDriverHeadingKnown] = useState(false)
  const [routeRaw, setRouteRaw] = useState<LatLng[]>([])
  const routeIdx = useRef({ raw: null as LatLng[] | null, mode: '' as string, idx: 0 })
  const [eta, setEta] = useState<{ etaMin: number; distanceKm: number } | null>(null)
  const [unreadChatCount, setUnreadChatCount] = useState(0)
  const [fareDrift, setFareDrift] = useState<{ previousFare: number; currentFare: number } | null>(null)
  const [upgradeCategory, setUpgradeCategory] = useState<string | null>(null)

  const hasMarkerFix = useRef(false)
  // Rider-clock time of the newest driver fix we hold, from a live tick or a server snapshot.
  const newestFixAt = useRef<number | null>(null)
  const lastPollAt = useRef(0)
  const pollGapMs = useRef(POLL_MS)
  const quietMs = useRef(LIVE_STALE_MS)
  const rerouteTries = useRef(0)
  const lastDetailKey = useRef<string | null>(null)
  const routeFetchSeq = useRef(0)
  const lastRouteFetch = useRef<{ mode: RouteMode; stopsKey: string; at: number; tried: number; origin: [number, number] } | null>(null)

  const loadRide = useCallback(async () => {
    try {
      const detail = await fetchRide(rideId)
      // A degraded-mode poll re-reads the whole ride every few seconds; replacing state with an identical copy would
      // re-render the screen and re-run the route effect for nothing. The age changes every call, so leave it out.
      const { driverLocationAgeS: _age, ...stable } = detail
      const key = JSON.stringify(stable)
      if (key !== lastDetailKey.current) { lastDetailKey.current = key; setRide(detail) }
      setLoadError(false)
      if (detail.driverCurrentLat != null && detail.driverCurrentLng != null) {
        // The snapshot is applied whenever it is newer than what we hold, not only before the first live tick:
        // after a socket gap (or a reload) the live feed is the thing that is missing, and this is the recovery.
        const now = Date.now()
        if (snapshotIsNewer(detail.driverLocationAgeS, now, newestFixAt.current)) {
          const age = detail.driverLocationAgeS
          // Unknown age (an API build without the field): show the position but do not call it fresh.
          if (age != null) {
            newestFixAt.current = now - age * 1000
            setLastLocationAt(newestFixAt.current)
            setStaleAfterMs(staleAfterMsFor(null))
            quietMs.current = 45_000
          }
          setDriverPos([detail.driverCurrentLat, detail.driverCurrentLng])
          hasMarkerFix.current = true
        }
        setDriverLocated(true)
      } else if (!hasMarkerFix.current) {
        // No driver fix at all yet: park the marker on the pickup so it is not at 0,0 (not a real fix, see driverLocated).
        setDriverPos([detail.originLat, detail.originLng])
      }
    } catch {
      setLoadError(true)
    } finally {
      setLoading(false)
    }
  }, [rideId])

  useEffect(() => {
    setLoading(true)
    loadRide()
  }, [loadRide])

  // Refetch whenever this screen regains focus, not just on mount: the count is zeroed on the server while the rider
  // is inside the chat screen, so without this the badge came back for messages that had already been read.
  useFocusEffect(
    useCallback(() => {
      fetchUnreadChatCount(rideId).then(setUnreadChatCount).catch(() => {})
    }, [rideId])
  )

  useRoomJoin(socket, rideId, loadRide)

  useEffect(() => {
    function onStatusUpdate(payload: StatusUpdatePayload) {
      if (payload.status === 'cancelled' && payload.cancelledBy === 'driver') {
        setDriverCancelled({ reasonCode: payload.reasonCode ?? null })
      }
      if (payload.fareDrift) {
        setFareDrift(payload.fareDrift)
        setRide((prev) => (prev ? { ...prev, totalEstimated: String(payload.fareDrift!.currentFare) } : prev))
      }
      if (typeof payload.finalFare === 'number') {
        setRide((prev) => (prev ? { ...prev, totalFinal: String(payload.finalFare) } : prev))
      }
      loadRide()
    }

    function onDriverLocation(payload: DriverLocationTick) {
      hasMarkerFix.current = true
      newestFixAt.current = Date.now()
      pollGapMs.current = POLL_MS
      // Moving: silence for 15 s is a problem. Stopped (or speed unknown): a quiet phone is normal, wait longer.
      quietMs.current = payload.speed_kmph != null && payload.speed_kmph >= 3 ? LIVE_STALE_MS : 45_000
      setStaleAfterMs(staleAfterMsFor(payload.speed_kmph))
      setDriverLocated(true)
      setDriverPos([payload.lat, payload.lng])
      setLastLocationAt(newestFixAt.current)
      if (payload.heading != null) {
        setDriverHeading(payload.heading)
        setDriverHeadingKnown(true)
      }
    }

    function onDriverAssigned(payload: DriverAssignedPayload) {
      if (payload.bookedCategoryName && payload.assignedCategoryName && payload.bookedCategoryName !== payload.assignedCategoryName) {
        setUpgradeCategory(payload.assignedCategoryName)
        setTimeout(() => setUpgradeCategory(null), 4000)
      }
      loadRide()
    }

    function onStopUpdated(payload: StopUpdatedPayload) {
      setRide((prev) =>
        prev
          ? {
              ...prev,
              stops: prev.stops.map((s) => (s.sequence === payload.sequence
                ? {
                    ...s,
                    status: payload.status,
                    reachedAt: payload.reachedAt,
                    ...(payload.unreachableRequestedAt !== undefined ? { unreachableRequestedAt: payload.unreachableRequestedAt } : {}),
                  }
                : s)),
            }
          : prev
      )
    }

    function onStopAdded(payload: StopAddedPayload) {
      if (payload.stops) { setRide((prev) => (prev ? { ...prev, stops: payload.stops! } : prev)); return }
      setRide((prev) => (prev && !prev.stops.some((s) => s.sequence === payload.stop.sequence) ? { ...prev, stops: [...prev.stops, payload.stop] } : prev))
    }

    function onChatMessage(payload: ChatMessagePayload) {
      if (payload.senderType === 'driver') setUnreadChatCount((c) => c + 1)
    }

    function onConnect() { setSocketConnected(true) }
    function onDisconnect() { setSocketConnected(false) }

    socket.on('ride:status_update', onStatusUpdate)
    socket.on('driver:location', onDriverLocation)
    socket.on('ride:driver_assigned', onDriverAssigned)
    socket.on('stop:updated', onStopUpdated)
    socket.on('stop:added', onStopAdded)
    socket.on('chat:message', onChatMessage)
    socket.on('connect', onConnect)
    socket.on('disconnect', onDisconnect)
    setSocketConnected(socket.connected)

    return () => {
      socket.off('ride:status_update', onStatusUpdate)
      socket.off('driver:location', onDriverLocation)
      socket.off('ride:driver_assigned', onDriverAssigned)
      socket.off('stop:updated', onStopUpdated)
      socket.off('stop:added', onStopAdded)
      socket.off('chat:message', onChatMessage)
      socket.off('connect', onConnect)
      socket.off('disconnect', onDisconnect)
    }
  }, [loadRide])

  // Fallback when the live feed is not delivering (socket down after a network change/background, or up but silent
  // because the driver's app is struggling): ask the server for the last known position every few seconds. One
  // ride fetch, only while degraded, so a healthy trip costs nothing extra. Resumes the moment the app is active.
  const liveStatus = ride?.status
  const rideLive = liveStatus === 'accepted' || liveStatus === 'driver_arrived' || liveStatus === 'in_progress' || liveStatus === 'returning'
  useEffect(() => {
    if (!rideLive) return
    const id = setInterval(() => {
      const now = Date.now()
      if (!shouldPoll({ active: true, appActive: AppState.currentState === 'active', socketUp: socket.connected, newestFixAt: newestFixAt.current, lastPollAt: lastPollAt.current, now, pollMs: pollGapMs.current, quietMs: quietMs.current })) return
      lastPollAt.current = now
      const before = newestFixAt.current
      // An answer with nothing newer (a driver waiting at the pickup) backs the gap off, so a long wait is not one call per 8 s.
      void loadRide().then(() => { pollGapMs.current = newestFixAt.current !== before ? POLL_MS : Math.min(pollGapMs.current * 2, POLL_MAX_MS) })
    }, 4_000)
    // Coming back to the app: refresh at once instead of waiting for the poll. A socket kept alive through a short
    // background can look connected while its network died; no 'connect' event fires then, so nothing else would refetch.
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return
      lastPollAt.current = Date.now()
      pollGapMs.current = POLL_MS
      void loadRide()
    })
    return () => { clearInterval(id); sub.remove() }
  }, [rideLive, loadRide])

  // Route + live ETA -- same leg selection AND waypoint-detour behavior as
  // the web tracking page's effect (previously scoped down to skip waypoint
  // legs here, which meant the drawn line never bent through a stop the
  // rider had just added -- reported as "the UI isn't updating" after
  // add-stop, since the one visible thing that should have changed, didn't).
  const routeMode = ride ? routeModeFor(ride.status) : 'pickup-dest'
  const hasDest = ride?.destLat != null && ride?.destLng != null
  // Pending-stop identity: a stop leaving this set (marked reached) must
  // retrigger the fetch so the line stops bending toward it, same as web.
  const stopsKey = ride ? ride.stops.filter((s) => s.status === 'pending').map((s) => `${s.lat},${s.lng}`).join('|') : ''

  // The line is the route as fetched, trimmed to what is still ahead of the car on every tick (so it starts at the
  // car, not where the car was up to a minute ago), and it flags when the car has left the line (re-route).
  const followsDriver = routeMode === 'driver-pickup' || routeMode === 'returning' || routeMode === 'driver-dest'
  const { routePoints, offRouteM } = useMemo(() => {
    if (!followsDriver || !driverPos || !driverLocated || routeRaw.length < 2) return { routePoints: routeRaw, offRouteM: 0 }
    const memo = routeIdx.current
    if (memo.raw !== routeRaw || memo.mode !== routeMode) { memo.raw = routeRaw; memo.mode = routeMode; memo.idx = 0 }
    const t = trimRoute(routeRaw, driverPos, memo.idx)
    memo.idx = t.segIdx
    return { routePoints: t.points, offRouteM: t.offRouteM }
  }, [followsDriver, driverPos, driverLocated, routeRaw, routeMode])
  const offRoute = offRouteM > ON_ROUTE_M

  useEffect(() => {
    if (!ride) return
    const pickup: [number, number] = [ride.originLat, ride.originLng]
    const drop: [number, number] | null = hasDest ? [ride.destLat!, ride.destLng!] : null

    let origin: [number, number] | undefined
    let dest: [number, number] | undefined
    if (routeMode === 'driver-pickup' || routeMode === 'returning') {
      if (!driverPos || !driverLocated) return
      origin = driverPos
      dest = pickup
    } else if (routeMode === 'driver-dest') {
      if (!driverPos || !driverLocated || !drop) return
      origin = driverPos
      dest = drop
    } else if (routeMode === 'pickup-dest') {
      if (!drop) return
      origin = pickup
      dest = drop
    } else {
      setRouteRaw([])
      setEta(null)
      return
    }

    const prev = lastRouteFetch.current
    const modeChanged = !prev || prev.mode !== routeMode || prev.stopsKey !== stopsKey
    // Each fetch is a paid, traffic-aware Directions call (one per leg with stops). Refresh the line
    // and ETA once a minute, or sooner only if the driver has actually moved a good way since the
    // last one (was every 20s: up to 12 calls/min with stops, plus a radio wake-up each).
    const stale = prev ? Date.now() - prev.at > ROUTE_REFRESH_MS : true
    const movedFar = prev ? haversineMetres(prev.origin, origin) > ROUTE_REFRESH_MOVED_M : false
    // Left the drawn road (wrong turn, a shortcut): re-route soon, but not more than every 10 s.
    // Backs off 10, 20, 40 ... 120 s while the fresh line still reads off-route (a parallel carriageway, a service lane,
    // a provider line offset from the real road), so it cannot become a routing call every 10 s for the whole trip.
    if (!offRoute) rerouteTries.current = 0
    const rerouteNow = offRoute && prev != null && Date.now() - prev.tried > Math.min(10_000 * 2 ** rerouteTries.current, 120_000)
    if (!modeChanged && !stale && !movedFar && !rerouteNow) return
    if (rerouteNow) rerouteTries.current += 1

    const seq = ++routeFetchSeq.current
    lastRouteFetch.current = { mode: routeMode, stopsKey, at: Date.now(), tried: Date.now(), origin }
    // A failed fetch must not blank the map: keep the last good line (and ETA, which keeps counting down) when it is
    // the same leg, wipe it only if it belongs to a different leg, and retry in ~10 s instead of waiting a full minute.
    const onRouteFailed = (s: number) => {
      if (routeFetchSeq.current !== s) return
      if (modeChanged) { setRouteRaw([]); setEta(null) }
      if (lastRouteFetch.current) lastRouteFetch.current.at = Date.now() - ROUTE_REFRESH_MS + 10_000
    }
    const wantsEta = (routeMode === 'driver-pickup' || routeMode === 'driver-dest' || routeMode === 'returning') && statusShowsEta(ride.status)

    // Stops sit between pickup and drop -- never bend the pickup leg or the
    // return-to-origin leg through them, only the pickup->dest leg (matches
    // web's exact rule).
    const waypoints: [number, number][] = (routeMode === 'driver-pickup' || routeMode === 'returning')
      ? []
      : ride.stops.filter((s) => s.status === 'pending').map((s): [number, number] => [s.lat, s.lng])

    if (waypoints.length > 0) {
      const pts = [origin, ...waypoints, dest]
      Promise.all(pts.slice(0, -1).map((p, i) => fetchRouteLeg(p[0], p[1], pts[i + 1]![0], pts[i + 1]![1], wantsEta)))
        .then((legs) => {
          if (routeFetchSeq.current !== seq) return
          setRouteRaw(simplifyPolyline(legs.flatMap((l) => l.polyline)))
          setEta(wantsEta ? {
            etaMin: Math.round(legs.reduce((s, l) => s + l.etaMin, 0)),
            distanceKm: Math.round(legs.reduce((s, l) => s + l.distanceKm, 0) * 10) / 10,
          } : null)
        })
        .catch(() => onRouteFailed(seq))
      return
    }

    fetchRouteLeg(origin[0], origin[1], dest[0], dest[1], wantsEta)
      .then((leg) => {
        if (routeFetchSeq.current !== seq) return
        setRouteRaw(simplifyPolyline(leg.polyline))
        setEta(wantsEta ? { etaMin: leg.etaMin, distanceKm: leg.distanceKm } : null)
      })
      .catch(() => onRouteFailed(seq))
  }, [routeMode, driverPos, driverLocated, ride, hasDest, stopsKey, offRoute])

  const pickup = useMemo<[number, number]>(() => (ride ? [ride.originLat, ride.originLng] : [0, 0]), [ride])

  // The route ETA is a snapshot fetched at most once a minute and never reads below 1 min, so it can't say
  // "your driver is here". Count it down locally between fetches, and read the live distance to the pickup.
  // The fetch time is taken during the render that first sees the new ETA (not in an effect, which runs after it), so the
  // first paint of every ETA ages by zero rather than by the time since the previous one.
  const etaAt = useMemo(() => Date.now(), [eta]) // eslint-disable-line react-hooks/exhaustive-deps -- re-stamp only when a new ETA arrives
  const [etaTick, setEtaTick] = useState(0)
  useEffect(() => {
    if (!eta) return
    const id = setInterval(() => setEtaTick((n) => n + 1), 15_000)
    return () => clearInterval(id)
  }, [eta])
  const agedEta = useMemo(() => (eta ? ageEta(eta, Date.now() - etaAt) : null), [eta, etaAt, etaTick]) // eslint-disable-line react-hooks/exhaustive-deps -- etaTick only forces a re-age
  const [wasAtPickup, setWasAtPickup] = useState(false)
  const atPickup = !!ride && driverLocated && driverPos != null && driverAtPickup(ride.status, haversineMetres(driverPos, pickup), wasAtPickup)
  useEffect(() => { setWasAtPickup(atPickup) }, [atPickup])
  const drop = useMemo<[number, number] | null>(() => (hasDest ? [ride!.destLat!, ride!.destLng!] : null), [ride, hasDest])

  return {
    ride,
    loading,
    loadError,
    socketConnected,
    driverCancelled,
    lastLocationAt,
    staleAfterMs,
    driverPos,
    driverHeading,
    driverHeadingKnown,
    pickup,
    drop,
    routePoints,
    // stale value from the previous leg must not linger once the driver has arrived
    eta: ride && statusShowsEta(ride.status) && !atPickup ? agedEta : null,
    atPickup,
    driverLocated,
    unreadChatCount,
    fareDrift,
    dismissFareDrift: () => setFareDrift(null),
    upgradeCategory,
    retry: loadRide,
  }
}
