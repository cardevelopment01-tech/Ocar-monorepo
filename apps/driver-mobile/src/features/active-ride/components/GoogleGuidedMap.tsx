import { useCallback, useEffect, useRef, useState } from 'react'
import { Pressable, StyleSheet, Vibration, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Feather } from '@expo/vector-icons'
import { useKeepAwake } from 'expo-keep-awake'
import {
  NavigationProvider,
  NavigationView,
  useNavigation,
  NavigationSessionStatus,
  TaskRemovedBehavior,
  TravelMode,
  type ArrivalEvent,
  type AudioGuidance,
} from '@googlemaps/react-native-navigation-sdk'
import { colors, radii, spacing, typography, fonts, Text } from '@ocar/mobile-shared'
import { markStopArrived, markStopStatus } from '../api'
import { useAlertPrefsStore } from '@/store/useAlertPrefsStore'
import { guidanceAudioFlags } from '../guidanceAudio'
import { curbWaypoint } from '../guidanceWaypoint'
import { openExternalNav } from '../openExternalNav'
import { serverNow } from '@/services/api'
import { useDriverPositionStore } from '@/services/location/driverPositionStore'
import { haversineMetres } from '../geo'
import { dockView, formatDistance, type DockPhase } from '../stopDock'
import { confirmContinue, resolveArrival, retryStep, type ArrivalDeps, type ArrivalOutcome } from '../stopArrival'
import { StopDock } from './StopDock'

export type GuidedStop = { sequence: number; lat: number; lng: number; address?: string | null; arrivedAt?: string | null }

// What the stop row remembers about the stop it is showing. Frozen at arrival: the ride refetches right after a save, and the stop in focus
// (its number, its address, whether another follows) must not change under the words "Reached Stop 2".
type Dock = { phase: DockPhase; seq: number | null; step: 'arrive' | 'reach' | null; arrivedAt: string | null; ordinal: number; address: string | null; hasNext: boolean }
const IDLE_DOCK: Dock = { phase: 'driving', seq: null, step: null, arrivedAt: null, ordinal: 1, address: null, hasNext: false }
const REACHED_HOLD_MS = 2500
const DESTINATION_HOLD_MS = 2000

// Height of the control strip under the nav view (excluding the bottom safe-area inset).
// Exported so the screen can dock its SOS button inside it.
export const GUIDED_CONTROLS_HEIGHT = 76
const CONTROLS_HEIGHT = GUIDED_CONTROLS_HEIGHT

export type GoogleGuidedMapProps = {
  rideId: string
  destination: [number, number] | null
  /** Pending stops, in sequence order -- routed through before the destination waypoint. */
  stops?: GuidedStop[]
  /** One-way: arrival at a stop starts the wait clock and returns to the stop card. */
  meterWait?: boolean
  /** The destination is the rider's pickup: ask Google for the rider's side of the road and a legal stop. */
  curbPickup?: boolean
  /** Stops reached and stops reached-or-pending (skipped excluded), for "Stop 2 of 3". Falls back to the pending list when absent. */
  stopCounts?: { done: number; total: number }
  /** Fires once guidance reaches the final destination, or the driver taps "Close guidance".
      The caller reverts to the DIY map view -- this component never decides what's next. */
  onClose: () => void
  /** Fires after a non-final stop is auto-marked reached server-side, so the caller can
      refetch ride.stops (same contract as StopCard's onResolved). */
  onStopResolved?: () => void
}

// Inner component so useNavigation() has a NavigationProvider ancestor -- the provider
// itself can't also be the thing calling the hook.
function GuidedMapInner({ rideId, destination, stops = [], meterWait = false, curbPickup = false, stopCounts, onClose, onStopResolved }: GoogleGuidedMapProps) {
  useKeepAwake() // screen stays on for as long as guidance is mounted
  const { navigationController, setOnArrival, removeAllListeners } = useNavigation()
  const [status, setStatus] = useState<'initializing' | 'ready' | 'failed'>('initializing')
  const resolvingStop = useRef(false)
  const insets = useSafeAreaInsets()
  // The arrival handler and init effect below only re-run on destination change,
  // so they would otherwise close over the stops from first mount: after the
  // first stop resolved, arrival at stop 2 re-marked stop 1 (409, swallowed) and
  // stop 2 stayed pending. Read through a ref instead.
  const stopsRef = useRef(stops)
  stopsRef.current = stops
  const navReady = useRef(false)
  const muted = useAlertPrefsStore((s) => s.guidanceMuted)
  const setMuted = useAlertPrefsStore((s) => s.setGuidanceMuted)
  const knownSeqs = useRef(new Set(stops.map((s) => s.sequence)))

  const handleClose = useCallback(() => {
    navigationController.stopGuidance().catch(() => {})
    onClose()
  }, [navigationController, onClose])

  // ── The stop row (see StopDock) ──
  const [dock, setDock] = useState<Dock>(IDLE_DOCK)
  const cancelledRef = useRef(false) // set once the screen is closed, unmounted or re-initialised: guidance must not be restarted then
  const timers = useRef<{ destination: ReturnType<typeof setTimeout> | null; reached: ReturnType<typeof setTimeout> | null }>({ destination: null, reached: null })
  // The arrival handler is registered once per destination, so it reads what changes through a ref (same reason as stopsRef).
  const live = useRef({ meterWait, stopCounts, onStopResolved })
  live.current = { meterWait, stopCounts, onStopResolved }
  const position = useDriverPositionStore((s) => s.position)

  useEffect(() => () => {
    if (timers.current.destination) clearTimeout(timers.current.destination)
    if (timers.current.reached) clearTimeout(timers.current.reached)
  }, [])

  function makeDeps(): ArrivalDeps {
    return {
      markArrived: (seq) => markStopArrived(rideId, seq),
      markReached: (seq) => markStopStatus(rideId, seq, 'reached'),
      pauseGuidance: async () => { await navigationController.stopGuidance().catch(() => {}) },
      // The awaits before this can outlive the screen -- don't resurrect guidance with no UI attached.
      resumeGuidance: async () => {
        await navigationController.continueToNextDestination().catch(() => {})
        if (cancelledRef.current) return
        await navigationController.startGuidance().catch(() => {})
      },
      isCancelled: () => cancelledRef.current,
    }
  }

  // The stop in focus at the moment of arrival, before the ride refetches and moves on.
  function snapshotNow(): Pick<Dock, 'ordinal' | 'address' | 'hasNext'> {
    return { ordinal: (live.current.stopCounts?.done ?? 0) + 1, address: stopsRef.current[0]?.address ?? null, hasNext: stopsRef.current.length > 1 }
  }

  // `fromArrival`: the outcome of Google's arrival event (hold the "Reached" row briefly). Otherwise it came from the slide or Retry (carry on at once).
  function applyOutcome(o: ArrivalOutcome, snap: Pick<Dock, 'ordinal' | 'address' | 'hasNext'>, fromArrival: boolean) {
    switch (o.kind) {
      case 'destination':
        // A repeated arrival event while the row is already showing: nothing to do. resolvingStop stays set until the screen closes.
        if (timers.current.destination) return
        Vibration.vibrate(15)
        setDock({ ...IDLE_DOCK, phase: 'destination' })
        // The ride's own steps (arrived slide, then the code) stay on the stage sheet: acknowledge, then leave the map.
        timers.current.destination = setTimeout(handleClose, DESTINATION_HOLD_MS)
        return
      case 'waiting':
        Vibration.vibrate(15)
        setDock((d) => ({ ...d, ...snap, phase: 'arrived', seq: o.seq, step: null, arrivedAt: d.arrivedAt ?? new Date(serverNow()).toISOString() }))
        live.current.onStopResolved?.() // resolvingStop stays set until the driver slides to continue
        return
      case 'reached':
        live.current.onStopResolved?.()
        if (fromArrival) {
          Vibration.vibrate(15)
          setDock({ ...IDLE_DOCK, ...snap, phase: 'reached', seq: o.seq })
          timers.current.reached = setTimeout(() => {
            setDock(IDLE_DOCK)
            resolvingStop.current = false
          }, REACHED_HOLD_MS)
        } else {
          setDock(IDLE_DOCK)
          resolvingStop.current = false
        }
        return
      case 'save-failed':
        setDock((d) => ({ ...d, ...snap, phase: 'error', seq: o.seq, step: o.step }))
        resolvingStop.current = false
        return
      case 'ignored':
        resolvingStop.current = false
    }
  }

  // The slide at a billed stop. Resolves false when the save failed, so the slide springs back.
  async function onSlideConfirm(): Promise<boolean> {
    if (dock.seq === null) return false
    const outcome = await confirmContinue(dock.seq, makeDeps())
    applyOutcome(outcome, dock, false)
    return outcome.kind !== 'save-failed'
  }

  function onDockAction() {
    if (dock.phase === 'destination') {
      if (timers.current.destination) clearTimeout(timers.current.destination)
      handleClose()
      return
    }
    if (dock.phase === 'error' && dock.seq !== null && dock.step) {
      void retryStep(dock.step, dock.seq, makeDeps()).then((outcome) => applyOutcome(outcome, dock, false))
    }
  }

  useEffect(() => {
    let cancelled = false
    cancelledRef.current = false

    setOnArrival(async (event: ArrivalEvent) => {
      if (event.isFinalDestination) {
        applyOutcome(await resolveArrival({ isFinalDestination: true, stopSeq: null, meterWait: live.current.meterWait }, makeDeps()), snapshotNow(), true)
        return
      }
      // GPS jitter can re-fire onArrival for a stop already resolved -- same
      // idempotency guard as web's handleStopArrived (TripInProgress.tsx).
      if (resolvingStop.current) return
      resolvingStop.current = true
      const snap = snapshotNow()
      const outcome = await resolveArrival(
        { isFinalDestination: false, stopSeq: stopsRef.current[0]?.sequence ?? null, meterWait: live.current.meterWait },
        makeDeps(),
      )
      applyOutcome(outcome, snap, true)
    })

    async function init() {
      if (!destination) return
      const accepted = await navigationController.showTermsAndConditionsDialog().catch(() => false)
      if (cancelled) return
      if (!accepted) {
        // Declined (or the dialog errored): previously left the screen blank on "initializing" forever.
        setStatus('failed')
        return
      }
      const sessionStatus = await navigationController.init().catch(() => null)
      if (cancelled) return
      if (sessionStatus !== NavigationSessionStatus.OK) {
        setStatus('failed')
        return
      }
      // Side-of-road hints only for the pickup leg: on the drop and stops they can add a detour the fare didn't price.
      const waypoints = [
        ...stopsRef.current.map((s) => ({ position: { lat: s.lat, lng: s.lng } })),
        curbPickup ? curbWaypoint(destination[0], destination[1]) : { position: { lat: destination[0], lng: destination[1] } },
      ]
      try {
        await navigationController.setDestinations(waypoints, {
          routingOptions: { travelMode: TravelMode.DRIVING, avoidFerries: false, avoidTolls: false },
        })
        await navigationController.startGuidance()
        navReady.current = true
        if (!cancelled) setStatus('ready')
      } catch {
        if (!cancelled) setStatus('failed')
      }
    }
    void init()

    return () => {
      cancelled = true
      cancelledRef.current = true
      removeAllListeners()
      // removeAllListeners only drops JS callbacks. Without cleanup() the native navigator
      // keeps guiding and its foreground notification (which has no stop action) stays up
      // after the ride ends, the screen unmounts, or init half-fails. Rejects if init never
      // succeeded -- nothing to tear down then.
      navigationController.cleanup().catch(() => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-init only on ride/destination identity, not stops array reference
  }, [rideId, destination?.[0], destination?.[1]])

  // The driver's mute choice, applied once guidance is running and again whenever it changes.
  useEffect(() => {
    if (status !== 'ready') return
    navigationController.setAudioGuidanceType(guidanceAudioFlags(muted) as AudioGuidance)
  }, [status, muted, navigationController])

  // A stop the rider adds while guidance is running: re-route through it. Only a
  // never-seen sequence triggers this -- a stop resolving (removed from `stops`)
  // is already handled by the arrival handler's continueToNextDestination.
  useEffect(() => {
    const added = stops.some((s) => !knownSeqs.current.has(s.sequence))
    stops.forEach((s) => knownSeqs.current.add(s.sequence))
    if (!added || !navReady.current || !destination) return
    const waypoints = [
      ...stops.map((s) => curbWaypoint(s.lat, s.lng)),
      curbWaypoint(destination[0], destination[1]),
    ]
    void navigationController
      .setDestinations(waypoints, {
        routingOptions: { travelMode: TravelMode.DRIVING, avoidFerries: false, avoidTolls: false },
      })
      .then(() => navigationController.startGuidance())
      .catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the stops list only
  }, [stops])

  // Init failure (no network, quota exhausted, region unsupported, terms declined) -- the
  // driver tapped Navigate and expects a map, so hand off to the external Maps app (best
  // effort) before returning to the DIY view, instead of silently doing nothing.
  useEffect(() => {
    if (status !== 'failed') return
    // One leg at a time: the next pending stop, else the destination. External Maps links can't
    // carry our stop list (the native scheme has no waypoints, web links cap at 3 on mobile),
    // and each stop is marked arrived in this app anyway, so the driver re-taps Navigate per leg.
    const next = stopsRef.current[0]
    const target: [number, number] | null = next ? [next.lat, next.lng] : destination
    if (target) void openExternalNav(target[0], target[1])
    onClose()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fire once on the failed transition
  }, [status])

  // The stop row. While driving it shows the next pending stop and the straight-line distance to it; in every other phase it shows the stop
  // frozen at arrival (the ride refetches and moves on underneath).
  const nextStop = stops[0]
  const driving = dock.phase === 'driving'
  const total = stopCounts?.total ?? stops.length
  const view = dockView({
    phase: dock.phase,
    meterWait,
    ordinal: driving ? (stopCounts?.done ?? 0) + 1 : dock.ordinal,
    total,
    address: driving ? (nextStop?.address ?? null) : dock.address,
    hasPendingStop: stops.length > 0,
    hasNextStop: driving ? stops.length > 1 : dock.hasNext,
    destination: curbPickup ? 'pickup' : 'drop',
  })
  const distanceText = driving && position && nextStop ? formatDistance(haversineMetres([position.lat, position.lng], [nextStop.lat, nextStop.lng])) : ''

  return (
    // Native nav UI (turn banner, ETA card) ignores mapPadding and draws edge-to-edge, so the
    // view itself is inset: below the status bar/notch, above a dedicated control strip that
    // sits clear of the system nav bar. The strip holds Close (left) and leaves room for the
    // screen's SOS button (right) -- nothing floats over the SDK's own UI. The stop row sits
    // between the two: the map is simply shorter while it shows, and nothing is covered.
    <View style={[StyleSheet.absoluteFill, styles.root, { paddingTop: insets.top }]}>
      <NavigationView style={styles.nav} />
      <StopDock
        view={view}
        distanceText={distanceText}
        waitSince={nextStop?.arrivedAt ?? dock.arrivedAt}
        total={total}
        onSlideConfirm={onSlideConfirm}
        onAction={onDockAction}
      />
      <View style={[styles.controls, { height: CONTROLS_HEIGHT + insets.bottom, paddingBottom: insets.bottom }]}>
        <Pressable
          onPress={handleClose}
          style={styles.closeButton}
          accessibilityRole="button"
          accessibilityLabel="Close guidance"
        >
          <Feather name="x" size={16} color={colors.inkInverse} />
          <Text style={styles.closeLabel}>Close guidance</Text>
        </Pressable>
        <Pressable
          onPress={() => setMuted(!muted)}
          style={styles.muteButton}
          accessibilityRole="button"
          accessibilityState={{ selected: muted }}
          accessibilityLabel={muted ? 'Unmute voice directions' : 'Mute voice directions'}
        >
          <Feather name={muted ? 'volume-x' : 'volume-2'} size={20} color={colors.inkInverse} />
        </Pressable>
      </View>
    </View>
  )
}

export function GoogleGuidedMap(props: GoogleGuidedMapProps) {
  return (
    <NavigationProvider
      termsAndConditionsDialogOptions={{
        title: 'Navigation Terms',
        companyName: 'Ocar',
        showOnlyDisclaimer: true,
      }}
      // QUIT_SERVICE: swiping the app away must kill guidance + its notification. CONTINUE_SERVICE
      // is for consumer nav; here the ride (and our own tracking service) owns the lifecycle.
      taskRemovedBehavior={TaskRemovedBehavior.QUIT_SERVICE}
    >
      <GuidedMapInner {...props} />
    </NavigationProvider>
  )
}

const styles = StyleSheet.create({
  root: { backgroundColor: colors.surface ?? '#fff' },
  nav: { flex: 1 },
  controls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    backgroundColor: colors.surface ?? '#fff',
  },
  muteButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.full,
    backgroundColor: 'rgba(20,23,26,0.85)',
  },
  closeButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    minHeight: 44,
    paddingHorizontal: spacing.md,
    borderRadius: radii.full,
    backgroundColor: 'rgba(20,23,26,0.85)',
  },
  closeLabel: { ...typography.label, color: colors.inkInverse, fontFamily: fonts.bold },
})
