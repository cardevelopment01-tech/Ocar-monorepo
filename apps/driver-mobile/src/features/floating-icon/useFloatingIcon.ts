import { useEffect } from 'react'
import { AppState } from 'react-native'
import { useDriverPositionStore } from '@/services/location/driverPositionStore'
import { overlay } from '@/services/overlay'
import { useAlertPrefsStore } from '@/store/useAlertPrefsStore'
import { useAuthStore } from '@/store/useAuthStore'
import { useDriverSessionStore } from '@/store/useDriverSessionStore'
import { useRideRequestStore } from '@/store/useRideRequestStore'
import { stopBackgroundTracking } from '@/services/location/backgroundTask'
import { closeOcar } from './closeOcar'
import { shouldShowIcon, shouldAutoOpen, speedKmhFromMps, onPendingChange, type AppStateName } from './policy'

// Mounted once at the root layout, next to useRideRequestListener. Android only; a build without the native module does nothing.
//  - the floating icon shows while the driver is online and Ocar is not in front, and hides otherwise
//  - a request that arrives while Ocar is in the background pulses the icon and, when the driver allowed it and the gates pass,
//    brings Ocar to the front (the request card, ring and voice are the same ones the app already shows)
// The notification path is unchanged: if anything here declines to act, the loud notification still rings as it does today.

// The speed of the latest fix from the location task that already runs while online (the same source the speed alert uses).
// No fix yet, or a fix without a speed, is unknown, and an unknown speed keeps auto-open closed.
function lastKnownSpeed(): { kmh: number | null; ageMs: number | null } {
  const { position, lastUpdatedAt } = useDriverPositionStore.getState()
  if (!position || lastUpdatedAt === null) return { kmh: null, ageMs: null }
  return { kmh: speedKmhFromMps(position.speed), ageMs: Date.now() - lastUpdatedAt }
}

// RN 0.88 types AppState.currentState as string | null | undefined. Only the known names pass through; anything else is 'unknown', which counts as
// NOT in front (the policy shows the icon and raises the alert whenever the state is not 'active'), so a ride request is never silenced by a glitch.
function currentAppState(): AppStateName {
  const s = AppState.currentState
  return s === 'active' || s === 'background' || s === 'inactive' || s === 'extension' ? s : 'unknown'
}

function inputs(appState: AppStateName) {
  const prefs = useAlertPrefsStore.getState()
  const session = useDriverSessionStore.getState()
  return {
    iconEnabled: prefs.hasHydrated && prefs.floatingIconEnabled,
    autoOpenEnabled: prefs.hasHydrated && prefs.autoOpenEnabled,
    hasPermission: overlay.hasPermission(),
    // Signing out does not clear the in-memory online flag (the server takes the driver offline), so "online" also needs a signed-in driver.
    isOnline: session.isOnline && useAuthStore.getState().isAuthenticated,
    hasActiveRide: session.activeRide !== null,
    appState,
  }
}

export function useFloatingIcon(): void {
  const iconEnabled = useAlertPrefsStore((s) => s.floatingIconEnabled)
  const hydrated = useAlertPrefsStore((s) => s.hasHydrated)
  const isOnline = useDriverSessionStore((s) => s.isOnline)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)

  // Keep the icon in step with: the opt-in, being online, and whether Ocar is in front.
  useEffect(() => {
    if (!overlay.available) return
    // A cold start (for example from the Recents card after the icon was dragged to the X) begins while Android still reports the app as
    // not in front, which showed the icon for a blink before "active" arrived. The icon only makes sense once Ocar has been in front
    // in this process and then left, so until the first "active" the app is treated as being in front.
    let seenActive = false
    const sync = (appState: AppStateName) => {
      if (appState === 'active') seenActive = true
      const i = inputs(seenActive ? appState : 'active')
      if (shouldShowIcon(i)) overlay.showIcon()
      else overlay.hideIcon()
      // The dot has done its job when the driver is back in Ocar (the request card itself is showing), and it must not outlive the
      // icon's reason to exist (offline, signed out, switched off): otherwise the next appearance would wear a stale dot.
      // Ocar is in front with a request open (auto-open, or the driver tapped the icon): Ocar's own card and ring take over, so the push
      // notification that is already ringing must go or the driver hears both.
      if (appState === 'active') {
        const pending = useRideRequestStore.getState().pending
        if (pending) overlay.dismissRideNotification(String(pending.rideId))
      }
      if (appState === 'active' || !i.isOnline || !i.iconEnabled) overlay.setAlert(false)
      // The driver left Ocar with a request still open (it arrived while Ocar was in front): the icon should say so too.
      else if (useRideRequestStore.getState().pending) overlay.setAlert(true)
    }
    sync(currentAppState())
    const sub = AppState.addEventListener('change', sync)
    // No hideIcon here on purpose. A swipe from Recents tears the screen down, and the icon must keep floating (the process and the
    // location service keep running, and the icon's own tap reopens Ocar). A dependency change re-runs sync above straight away,
    // which hides or shows the icon as needed; going offline or switching the icon off do exactly that.
    return () => { sub.remove() }
  }, [iconEnabled, hydrated, isOnline, isAuthenticated])

  // Drag-to-close: the X is offered only while there is no ride (closing the app mid-ride would stop its tracking). Dropping the
  // icon on it closes Ocar and the location service; the driver is not taken offline (the server ends the session after its period).
  useEffect(() => {
    if (!overlay.available) return
    let last: boolean | null = null
    const apply = () => {
      const on = useDriverSessionStore.getState().activeRide === null
      if (on === last) return // the session store changes often; cross the native bridge only when the answer changes
      last = on
      overlay.setDismissEnabled(on)
    }
    apply()
    const unsubscribe = useDriverSessionStore.subscribe(apply)
    const stopListening = overlay.onDismissed(() => { void closeOcar({ stopTracking: stopBackgroundTracking, exitApp: () => overlay.exitApp() }) })
    return () => { unsubscribe(); stopListening() }
  }, [])

  // A new request while Ocar is in the background.
  useEffect(() => {
    if (!overlay.available) return
    let lastRideId: string | null = null
    return useRideRequestStore.subscribe((state) => {
      const change = onPendingChange(lastRideId, state.pending?.rideId ?? null, currentAppState())
      lastRideId = change.last
      if (change.clearAlert) overlay.setAlert(false) // answered, expired or taken: no request is waiting any more
      if (!change.notify) return
      const appState = currentAppState()
      overlay.setAlert(true) // a pulsing red dot until the request is answered or the driver is back in Ocar
      const speed = lastKnownSpeed()
      const i = { ...inputs(appState), speedKmh: speed.kmh, speedAgeMs: speed.ageMs }
      if (shouldAutoOpen(i)) overlay.bringToFront()
    })
  }, [])
}
