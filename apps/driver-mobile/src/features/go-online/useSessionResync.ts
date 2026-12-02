import { useEffect } from 'react'
import { AppState } from 'react-native'
import { useDriverSessionStore } from '@/store/useDriverSessionStore'
import { useAuthStore } from '@/store/useAuthStore'
import { connectSocket, disconnectSocket } from '@/services/socket'
import { ensureBackgroundTracking, stopBackgroundTracking } from '@/services/location/backgroundTask'
import { isAppInForeground } from '@/services/appForeground'
import { captureError } from '@ocar/mobile-shared'
import { fetchCurrentSession } from './api'
import { decideSessionSync } from './sessionReconcile'

// One Sentry event per 10 minutes at most: this path runs on every foreground, and a phone that cannot start the service would otherwise
// send one per foreground and bury everything else. The start error also reaches the server in the health event.
const RESUME_REPORT_GAP_MS = 10 * 60_000
let lastResumeReportAt = 0
function reportResumeFailure(err: unknown): void {
  const now = Date.now()
  if (now - lastResumeReportAt < RESUME_REPORT_GAP_MS) return
  lastResumeReportAt = now
  captureError(err, { where: 'resume_tracking' })
}

/**
 * Makes the local Online/Offline state match the server's. Safe to call any time; used when the app returns to the
 * foreground and when the screen first checks the session.
 *
 * If the store changed while the request was in flight (e.g. the driver tapped Go Online), that newer local state
 * wins and nothing is applied.
 */
export async function resyncSessionFromServer(): Promise<void> {
  const before = useDriverSessionStore.getState()
  const server = await fetchCurrentSession()
  const now = useDriverSessionStore.getState()
  if (now.sessionId !== before.sessionId || now.isOnline !== before.isOnline) return

  const action = decideSessionSync({ isOnline: now.isOnline, sessionId: now.sessionId }, server)
  if (action === 'go_offline') {
    await stopBackgroundTracking().catch(() => {})
    disconnectSocket()
    now.setOffline()
  } else if (action === 'go_online' && server) {
    now.setOnline({ id: server.id, vehicleId: server.vehicleId, categoryId: server.categoryId, mode: server.mode, destinationCityName: server.destinationCityName ?? null })
    connectSocket()
  }
  // Covers a cold relaunch while online (persisted store or server-restored session): the
  // task may survive but its ride-interval subscription never does.
  if (useDriverSessionStore.getState().isOnline) {
    // The server call above can outlast the driver's time on screen, and Android 14+ will not create the location service from the
    // background. Skip: the next foreground resync starts it. This is not a failure, so the driver is not warned.
    if (!isAppInForeground()) return
    const sid = useDriverSessionStore.getState().sessionId ?? undefined
    await ensureBackgroundTracking()
      .then(() => useDriverSessionStore.getState().setTrackingFailed(false, sid))
      .catch((err: unknown) => {
        // Not when the driver already left: Android refuses that start, which is expected. On screen, a failed start is a real problem, and
        // this path used to swallow it, so Sentry never saw the reason (the start error also goes to the server in the health event).
        if (!isAppInForeground()) return
        reportResumeFailure(err)
        useDriverSessionStore.getState().setTrackingFailed(true, sid)
      })
  }
}

/** Re-syncs whenever the app comes back to the foreground, so a stale "Online" toggle never outlives the session. */
export function useSessionResync(): void {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)

  useEffect(() => {
    if (!isAuthenticated) return
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void resyncSessionFromServer().catch(() => {}) // best effort; next foreground retries
    })
    return () => sub.remove()
  }, [isAuthenticated])
}
