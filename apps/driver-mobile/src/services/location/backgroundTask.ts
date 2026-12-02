import * as Location from 'expo-location'
import * as TaskManager from 'expo-task-manager'
import { emitLocationTick, emitHeartbeat } from './locationSync'
import { useDriverPositionStore } from './driverPositionStore'
import { useDriverSessionStore } from '@/store/useDriverSessionStore'
import { isAccurateEnough, shouldSendLivePosition, trackingProfileForRideState } from './locationPolicy'
import { trail, type TrailFix } from './trailBuffer'
import { nativeIsCovering, pingerTrackingStarted, pingerTrackingStopped } from '@/services/pinger/pingerBridge'

export const LOCATION_TASK_NAME = 'ocar-background-location-spike'

// When a live position last went out, for the rough-fix fallback in locationPolicy.ts (0 = none yet, so a first rough fix may go).
let lastLiveSentAt = 0

// Must be called at module scope (not inside a component or conditionally) --
// Android can invoke this task in a headless JS instance after the app process
// was killed, so the task definition has to already exist when that happens.
TaskManager.defineTask(LOCATION_TASK_NAME, async ({ data, error }) => {
  if (error) return
  // The task ran, so the driver is here: say so before deciding whether the fix is good enough to send as a position.
  void emitHeartbeat().catch(() => {})
  try {
    const { locations } = (data as { locations: Location.LocationObject[] }) ?? { locations: [] }
    // Android can hand over several fixes at once (after Doze or a frozen app). The live position below is the latest, but the trip's trail
    // needs every one of them, so all accepted fixes are saved for upload (a no-op unless a trip is under way).
    const trailFixes: TrailFix[] = locations
      .filter((l) => isAccurateEnough(l.coords.accuracy))
      .map((l) => ({
        lat: l.coords.latitude, lng: l.coords.longitude, recordedAt: new Date(l.timestamp).toISOString(),
        ...(l.coords.heading != null ? { heading: l.coords.heading } : {}),
        ...(l.coords.speed != null ? { speed: l.coords.speed } : {}),
        ...(l.coords.accuracy != null ? { accuracy: l.coords.accuracy } : {}),
      }))
    void trail.add(trailFixes).catch(() => {})
    const latest = locations[locations.length - 1]
    if (!latest) return
    useDriverPositionStore.getState().noteFixSeen()
    // The session store is empty in a headless process, so a trip is also read from the trail on disk before a rough fix may go out.
    const onRide = !!useDriverSessionStore.getState().activeRide || (await trail.hasRide().catch(() => true))
    if (!shouldSendLivePosition(latest.coords.accuracy, Date.now() - lastLiveSentAt, onRide)) return
    lastLiveSentAt = Date.now()

    // Real backend sync (Days 8-10) -- no-ops if the driver isn't online
    // (emitLocationTick reads the current sessionId itself).
    if (!onRide && nativeIsCovering()) {
      // The native pinger is healthy and sending the idle position itself: JS only updates the map marker and the rest of the app.
    } else void emitLocationTick({
      lat: latest.coords.latitude,
      lng: latest.coords.longitude,
      ...(latest.coords.heading != null ? { heading: latest.coords.heading } : {}),
      ...(latest.coords.speed != null ? { speed: latest.coords.speed } : {}),
      recordedAt: new Date(latest.timestamp).toISOString(),
    })
    useDriverPositionStore.getState().setPosition({
      lat: latest.coords.latitude,
      lng: latest.coords.longitude,
      ...(latest.coords.heading != null ? { heading: latest.coords.heading } : {}),
      ...(latest.coords.speed != null ? { speed: latest.coords.speed } : {}),
    })
  } catch {
    // A background task nothing awaits or catches must never throw.
  }
})

let unsubscribeActiveRide: (() => void) | null = null
let currentProfileKey: string | null = null

function taskOptions(hasActiveRide: boolean): Location.LocationTaskOptions {
  const { intervalMs, distanceMeters, highAccuracy } = trackingProfileForRideState(hasActiveRide)
  return {
    accuracy: highAccuracy ? Location.Accuracy.High : Location.Accuracy.Balanced,
    timeInterval: intervalMs,
    distanceInterval: distanceMeters,
    foregroundService: {
      notificationTitle: 'Ocar is tracking your location',
      notificationBody: "Required while you're online to receive ride requests.",
    },
  }
}

// Claim the profile BEFORE the first await so two quick store changes can't both call
// startLocationUpdatesAsync; roll back if the call fails so a later change retries.
async function applyProfile(hasActiveRide: boolean): Promise<void> {
  const key = hasActiveRide ? 'active' : 'idle'
  if (currentProfileKey === key) return
  const previous = currentProfileKey
  currentProfileKey = key
  try {
    if (!(await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK_NAME))) {
      currentProfileKey = previous
      return
    }
    // expo-location updates an already-running task's options in place when
    // startLocationUpdatesAsync is called again with the same task name --
    // no stop/start flicker, no gap in coverage.
    await Location.startLocationUpdatesAsync(LOCATION_TASK_NAME, taskOptions(hasActiveRide))
  } catch {
    currentProfileKey = previous
  }
}

// Idempotent: (re)arms the idle <-> active-ride switch. Needed on its own because a cold
// relaunch restores the running task but not this module-level subscription.
export function ensureRideIntervalSubscription(): void {
  if (unsubscribeActiveRide) return
  let hadRide = !!useDriverSessionStore.getState().activeRide
  unsubscribeActiveRide = useDriverSessionStore.subscribe((state) => {
    const hasRide = !!state.activeRide
    if (hasRide === hadRide) return
    hadRide = hasRide
    void applyProfile(hasRide)
  })
  // Pick up a ride that was already active when tracking (re)started (e.g. app
  // relaunch mid-ride), not just the next status change.
  if (hadRide) void applyProfile(true)
}

// Why the last start of the location service failed (null once one succeeds). Read when the app reports a `not_running` health event,
// so the server log names the cause instead of leaving it only in Sentry.
let lastStartError: string | null = null
export function getLastStartError(): string | null { return lastStartError }

export async function startBackgroundTracking(): Promise<void> {
  const hasRide = !!useDriverSessionStore.getState().activeRide
  currentProfileKey = hasRide ? 'active' : 'idle'
  try {
    await Location.startLocationUpdatesAsync(LOCATION_TASK_NAME, taskOptions(hasRide))
    lastStartError = null
  } catch (err) {
    const e = err as { code?: unknown; message?: unknown }
    lastStartError = `${typeof e?.code === 'string' ? e.code + ': ' : ''}${typeof e?.message === 'string' ? e.message : String(err)}`.slice(0, 60)
    throw err
  }
  // The start takes seconds on a real phone and Go online no longer waits for it, so the driver can go offline meanwhile; stopping now
  // is what stops the foreground service for them (the offline flow already ran its own stop, before this start finished).
  if (!useDriverSessionStore.getState().isOnline) {
    await stopBackgroundTracking()
    return
  }
  ensureRideIntervalSubscription()
  // Tracking is up: the native pinger (when this driver has a ping token) starts under the same foreground service.
  pingerTrackingStarted()
}

// For an online driver after a process restart. Always (re)starts the task rather than trusting
// hasStartedLocationUpdatesAsync: that reads the task registration, which survives a killed process, while the foreground
// service behind it does not. Trusting it left a driver "Online" with no location service after the app was swiped away
// and reopened (the screen said Online, nothing was tracking, and the next swipe killed the app). Starting an already
// running task just updates its options in place, so this is safe on every foreground.
export async function ensureBackgroundTracking(): Promise<void> {
  await startBackgroundTracking()
}

export async function stopBackgroundTracking(): Promise<void> {
  pingerTrackingStopped()
  unsubscribeActiveRide?.()
  unsubscribeActiveRide = null
  currentProfileKey = null
  const isTracking = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK_NAME)
  if (isTracking) await Location.stopLocationUpdatesAsync(LOCATION_TASK_NAME)
}

export async function isCurrentlyTracking(): Promise<boolean> {
  return Location.hasStartedLocationUpdatesAsync(LOCATION_TASK_NAME)
}
