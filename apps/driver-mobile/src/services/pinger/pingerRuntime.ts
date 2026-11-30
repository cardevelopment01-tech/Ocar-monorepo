// The app's one pinger: the in-memory ping token, start/stop tied to background tracking, and the "should JS send its own idle ping" answer.
// The native module is optional (an older binary, iOS, web): everything here is then a no-op and JS keeps sending as it always did.
// This file must not import services/api or the stores at module scope (backgroundTask imports it, and the api imports the auth store which
// imports backgroundTask); the pieces it needs are passed in with the setters below.

import { Platform } from 'react-native'
import { requireOptionalNativeModule } from 'expo'
import { createPingerClient, type NativePinger, type PingerClient, type StopReason } from './pinger'

const BASE_URL = process.env['EXPO_PUBLIC_API_URL'] ?? 'http://10.0.2.2:4000'
/** The token lives 24 h; ask for a fresh one every 6 h while the app is alive (and at once if the native side reports it expired). */
const REFRESH_EVERY_MS = 6 * 60 * 60 * 1000

let token: string | null = null
let refresher: (() => Promise<void>) | null = null
let refreshTimer: ReturnType<typeof setInterval> | null = null
let unsubscribeRide: (() => void) | null = null
let tracking = false
let lastStop: StopReason | null = null

const native: NativePinger | null = Platform.OS === 'android' ? requireOptionalNativeModule<NativePinger>('OcarTracking') : null

const client: PingerClient = createPingerClient(native, {
  onStopped: (reason) => { lastStop = reason; if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null } },
  // Asked once per expiry by the native side; a failed refresh just leaves JS sending its own pings.
  onTokenNeeded: () => { void refresher?.().catch(() => {}) },
})

/** Called by the code that reads /sessions/online and /sessions/current: the response's ping_token, or undefined when the driver is not in the cohort. */
export function setPingToken(next: string | null | undefined): void {
  if (!next) {
    // Out of the cohort now (switch turned off, version too old): stop using it.
    if (token && tracking) stopPinger()
    token = null
    return
  }
  token = next
  if (tracking) client.updateToken(next)
}

/** The foreground resync (and the 6 h timer) re-reads /sessions/current to get a fresh token. */
export function setPingTokenRefresher(fn: () => Promise<void>): void { refresher = fn }

/** Pass the zustand-style subscription for "driver has a ride in progress"; it tells native to send heartbeats only during a ride. */
let rideSubscribe: ((cb: (onRide: boolean) => void) => () => void) | null = null
export function setRideSource(subscribe: (cb: (onRide: boolean) => void) => () => void): void { rideSubscribe = subscribe }

/** Background tracking is running (called after it started, and again on every foreground; safe to repeat). Starts the pinger when there is a token. */
export function onTrackingStarted(): void {
  tracking = true
  if (!token || !client.available) return
  const ok = client.start(BASE_URL, token)
  if (!ok) return
  lastStop = null
  if (!unsubscribeRide && rideSubscribe) unsubscribeRide = rideSubscribe((onRide) => client.setRideActive(onRide))
  if (!refreshTimer) refreshTimer = setInterval(() => { void refresher?.().catch(() => {}) }, REFRESH_EVERY_MS)
}

/** Background tracking stopped (went offline, logged out, closed the app): stop the pinger and forget the token. */
export function onTrackingStopped(): void {
  tracking = false
  token = null
  stopPinger()
}

function stopPinger(): void {
  client.stop()
  unsubscribeRide?.(); unsubscribeRide = null
  if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null }
}

/**
 * Should JS send its own idle heartbeat or position now? True unless the native pinger's status, read right now, is healthy with a
 * recent accepted ping. Every failure mode (no module, not started, a throw) answers true.
 */
export function jsShouldSendIdlePing(): boolean { return client.jsShouldSend() }

/** Why the native pinger last stopped by itself, for the health event. */
export function pingerStopReason(): StopReason | null { return lastStop }
