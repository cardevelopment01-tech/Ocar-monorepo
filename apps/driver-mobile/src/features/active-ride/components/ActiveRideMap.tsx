import { useEffect, useMemo, useRef, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import MapView, { Polyline } from 'react-native-maps'
import * as Location from 'expo-location'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { OCAR_MAP_PROPS, colors, distanceToPolylineMetres, fonts, haversineMetres, radii, ROUTE_ON_ROUTE_M, routeLengthM, simplifyPolyline, spacing, trimRoute, typography, Text } from '@ocar/mobile-shared'
import CarMarker from '@/features/map/components/CarMarker'
import { useVehicleKind } from '@/features/map/useVehicleKind'
import { useDriverSessionStore } from '@/store/useDriverSessionStore'
import LocationPin from '@/features/map/components/LocationPin'
import { useDriverLivePosition } from '../useDriverLivePosition'
import { fetchRouteLeg } from '../api'
import { formatRemaining, scaledEtaMin } from '../remainingTrip'

export type ActiveRideLeg = 'to-pickup' | 'to-destination'

export type ActiveRideMapProps = {
  pickup: [number, number]
  destination: [number, number] | null
  leg: ActiveRideLeg
  // Pending stops, routed through whenever any exist -- gated on `stops`
  // itself, not on `leg`, so a stop that's still pending during the
  // round-trip return leg (leg='to-pickup') still gets a pin and a routed
  // waypoint instead of silently vanishing from the map while the RideSheet's
  // StopCard/StopTimeline still show it as blocking (code-review finding,
  // 2026-09-22). Previously gated on leg === 'to-destination' only, from
  // back when 'to-pickup' meant "before pickup, no stops possible yet" --
  // 'returning' didn't exist yet when that was written.
  stops?: [number, number][]
}

const DEFAULT_REGION = { latitude: 20.2961, longitude: 85.8245, latitudeDelta: 0.05, longitudeDelta: 0.05 }
// A good route is only refetched on leg/stop change or when the driver is genuinely off it;
// the long timer is just a safety net. (Measuring "deviation" from the last fetch ORIGIN made
// ordinary driving along the route count as deviating every ~20s, ~360 Directions calls/hour.)
const ROUTE_STALE_MS = 5 * 60_000
// A failed fetch falls back to a straight line, so retry that soon.
const ROUTE_RETRY_MS = 20_000
const ROUTE_OFF_ROUTE_METRES = 75
// After the driver pans/zooms, don't yank the camera back for this long.
const USER_PAN_HOLD_MS = 10_000

// Brief "here's the whole picture" beat whenever the leg changes (pickup ->
// destination), then settles into following the driver -- same beat/duration
// as web's RideMapScene.tsx (OVERVIEW_BEAT_MS), ported to react-native-maps'
// camera API instead of the web map library's FitBounds/RecenterMap components.
const OVERVIEW_BEAT_MS = 1200
const NAVIGATION_ZOOM = 17

// Matches DriverMapView.tsx's (driver web) two-camera-mode convention: OVERVIEW
// (fit-bounds, north-up) for a leg-change preview, NAVIGATION (heading = driver
// bearing, flat pitch, follow) once settled. One map style everywhere in this
// app -- no per-screen camera invention.
export function ActiveRideMap({ pickup, destination, leg, stops = [] }: ActiveRideMapProps) {
  const mapRef = useRef<MapView>(null)
  const [permissionDenied, setPermissionDenied] = useState(false)
  const live = useDriverLivePosition(!permissionDenied)
  const vehicleKind = useVehicleKind(useDriverSessionStore((s) => s.categoryId))
  const [overview, setOverview] = useState(true)
  const userPannedAt = useRef(0)
  const [routePoints, setRoutePoints] = useState<[number, number][]>([])
  const routePointsRef = useRef<[number, number][]>([])
  // Fetched ETA and length of the whole route; the remaining part is worked out locally from the trimmed line.
  const [legMeta, setLegMeta] = useState<{ etaMin: number; totalM: number } | null>(null)
  const trimMemo = useRef<{ raw: [number, number][] | null; idx: number }>({ raw: null, idx: 0 })
  const insets = useSafeAreaInsets()
  const routeFetchSeq = useRef(0)
  const lastRouteFetch = useRef<{ leg: ActiveRideLeg; stopsKey: string; at: number; ok: boolean } | null>(null)
  const stopsKey = stops.map(([lat, lng]) => `${lat},${lng}`).join('|')

  useEffect(() => {
    Location.getForegroundPermissionsAsync().then(({ status }) => {
      if (status !== 'granted') setPermissionDenied(true)
    })
  }, [])

  const legTarget = leg === 'to-pickup' ? pickup : destination

  // Also runs on mount: `overview` starts true, and without a timer started here the first
  // leg (and any relaunch mid-ride) stayed in overview forever, re-fitting on every GPS tick.
  useEffect(() => {
    setOverview(true)
    const t = setTimeout(() => setOverview(false), OVERVIEW_BEAT_MS)
    return () => clearTimeout(t)
  }, [leg])

  useEffect(() => {
    if (!live || !legTarget || !mapRef.current) return
    if (Date.now() - userPannedAt.current < USER_PAN_HOLD_MS) return
    if (overview) {
      mapRef.current.fitToCoordinates(
        [
          { latitude: live.position[0], longitude: live.position[1] },
          { latitude: legTarget[0], longitude: legTarget[1] },
        ],
        { edgePadding: { top: 80, right: 60, bottom: 80, left: 60 }, animated: true }
      )
    } else {
      mapRef.current.animateCamera(
        { center: { latitude: live.position[0], longitude: live.position[1] }, heading: live.heading, pitch: 0, zoom: NAVIGATION_ZOOM },
        { duration: 500 }
      )
    }
  }, [live, legTarget, overview])

  // Real road-following route (was a bare two-point straight line between the
  // driver and the leg target -- never actually called the routing API).
  // Throttled like rider-mobile's tracking screen: refetch on leg change, on a
  // pending-stop change, once the driver has moved meaningfully off the last
  // fetched route, or after 20s -- not on every ~3s GPS tick.
  useEffect(() => {
    if (!live || !legTarget) return
    const prev = lastRouteFetch.current
    const legChanged = !prev || prev.leg !== leg || prev.stopsKey !== stopsKey
    const stale = prev ? Date.now() - prev.at > (prev.ok ? ROUTE_STALE_MS : ROUTE_RETRY_MS) : true
    const route = routePointsRef.current
    const offRoute = !!prev?.ok && route.length >= 2 && distanceToPolylineMetres(live.position, route) > ROUTE_OFF_ROUTE_METRES
    if (!legChanged && !offRoute && !stale) return

    const seq = ++routeFetchSeq.current
    lastRouteFetch.current = { leg, stopsKey, at: Date.now(), ok: false }
    if (!prev || prev.leg !== leg) setLegMeta(null) // the previous leg's ETA must not show against the new one (a stop change keeps it until the new route lands)

    const waypoints = stops
    const pts: [number, number][] = [live.position, ...waypoints, legTarget]
    Promise.all(pts.slice(0, -1).map((p, i) => fetchRouteLeg(p[0], p[1], pts[i + 1]![0], pts[i + 1]![1], false)))
      .then((legs) => {
        if (routeFetchSeq.current !== seq) return
        const points = simplifyPolyline(legs.flatMap((l) => l.polyline))
        routePointsRef.current = points.length >= 2 ? points : [live.position, legTarget]
        setRoutePoints(routePointsRef.current)
        if (lastRouteFetch.current && points.length >= 2) {
          lastRouteFetch.current.ok = true
          setLegMeta({ etaMin: legs.reduce((sum, l) => sum + l.etaMin, 0), totalM: routeLengthM(points) })
        } else {
          setLegMeta(null) // unusable route: the straight-line fallback must not be paired with an old ETA
        }
      })
      .catch(() => {
        if (routeFetchSeq.current !== seq) return
        routePointsRef.current = [live.position, legTarget]
        setRoutePoints(routePointsRef.current)
        setLegMeta(null)
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stops re-fetch keyed by stopsKey, not the array reference
  }, [live, legTarget, leg, stopsKey])

  // One coordinate array per route, not two fresh ones per GPS-tick render -- react-native-maps
  // re-sends the whole polyline to the native map whenever the prop identity changes.
  // Draw only what is still ahead of the car: the line starts at the car and shrinks as it drives (the full line used
  // to stay on the map, including the road already behind). The remaining distance below is measured on this same line.
  const { ahead, offRoute } = useMemo(() => {
    if (!live || routePoints.length < 2) return { ahead: routePoints, offRoute: false }
    const memo = trimMemo.current
    if (memo.raw !== routePoints) { memo.raw = routePoints; memo.idx = 0 }
    // Start a few segments back so a jittery fix or a U-turn can recover instead of staying trimmed ahead of the car.
    const t = trimRoute(routePoints, live.position, Math.max(0, memo.idx - 3))
    memo.idx = t.segIdx
    return { ahead: t.points, offRoute: t.offRouteM > ROUTE_ON_ROUTE_M }
  }, [live, routePoints])
  const routeCoords = useMemo(
    () => ahead.map(([latitude, longitude]) => ({ latitude, longitude })),
    [ahead],
  )

  // Road distance left on the current leg, updated on every fix with no request. Before a route has loaded (or when the
  // fetch failed and the line is a straight fallback) it is the straight-line distance, shown with a "~".
  const remaining = useMemo(() => {
    if (!live || !legTarget) return null
    if (legMeta) {
      // Far from the drawn road the trimmed line starts at the next vertex, so measure from the car to keep the figure honest.
      const m = routeLengthM(offRoute && live ? [live.position, ...ahead] : ahead)
      return { m, approx: false, etaMin: scaledEtaMin(legMeta.etaMin, m, legMeta.totalM) }
    }
    return { m: haversineMetres(live.position, legTarget), approx: true, etaMin: null }
  }, [live, legTarget, legMeta, ahead, offRoute])

  if (permissionDenied) {
    return (
      <View style={[StyleSheet.absoluteFill, styles.fallback]}>
        <Text style={styles.fallbackText}>Enable location to see the live map</Text>
      </View>
    )
  }

  return (
    <View style={StyleSheet.absoluteFill}>
      <MapView
        ref={mapRef}
        style={StyleSheet.absoluteFill}
        initialRegion={
          live
            ? { latitude: live.position[0], longitude: live.position[1], latitudeDelta: 0.02, longitudeDelta: 0.02 }
            : DEFAULT_REGION
        }
        loadingEnabled
        onPanDrag={() => { userPannedAt.current = Date.now() }}
        {...OCAR_MAP_PROPS}
      >
        <LocationPin position={pickup} variant="pickup" />
        {stops.map(([lat, lng], i) => (
          <LocationPin key={`stop-${i}-${lat}-${lng}`} position={[lat, lng]} variant="stop" />
        ))}
        {destination ? <LocationPin position={destination} variant="drop" /> : null}
        {live ? <CarMarker position={live.position} heading={live.heading} headingKnown={live.headingKnown} kind={vehicleKind} /> : null}
        {routePoints.length >= 2 ? (
          <>
            {/* White halo under the color line, matching web's RoutePolyline.tsx layering. */}
            <Polyline
              coordinates={routeCoords}
              strokeColor="#ffffff"
              strokeWidth={leg === 'to-pickup' ? 6 : 11}
            />
            <Polyline
              coordinates={routeCoords}
              strokeColor={leg === 'to-pickup' ? colors.ink600 : colors.primary}
              strokeWidth={leg === 'to-pickup' ? 3 : 7}
              {...(leg === 'to-pickup' ? { lineDashPattern: [8, 8] } : {})}
            />
          </>
        ) : null}
      </MapView>
      {remaining ? (
        <View pointerEvents="none" style={[styles.chip, { top: insets.top + spacing.sm }]} accessibilityLiveRegion="polite">
          <Text style={styles.chipText}>{formatRemaining(remaining.m, remaining.etaMin, remaining.approx)}</Text>
        </View>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  fallback: { backgroundColor: colors.surface3, alignItems: 'center', justifyContent: 'center', padding: spacing.md },
  fallbackText: { ...typography.label, color: colors.ink600, textAlign: 'center' },
  chip: {
    position: 'absolute',
    left: spacing.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    borderRadius: radii.full,
    backgroundColor: colors.surface ?? '#fff',
    elevation: 3,
    shadowColor: '#000',
    shadowOpacity: 0.15,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
  },
  chipText: { ...typography.label, color: colors.ink900, fontFamily: fonts.bold },
})
