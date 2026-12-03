import { useEffect } from 'react'
import { AppState } from 'react-native'
import { captureError } from '@ocar/mobile-shared'
import { useDriverSessionStore } from '@/store/useDriverSessionStore'
import { getLastStartError, getLastTaskFixAt, getLastWatchFixAt, startBackgroundTracking } from '@/services/location/backgroundTask'
import { startForegroundFallback } from '@/services/location/foregroundFallback'
import { createTrackingWatchdog } from '@/services/location/trackingWatchdog'
import { isAppInForeground } from '@/services/appForeground'
import { reportHealthEvent } from '../diagnostics/diagnostics'

/**
 * While the driver is online, notices when the background location task has gone quiet and recovers without anyone tapping anything: it asks
 * the library to start the task again (a few times, spaced) and, meanwhile, feeds the map and the server from a foreground watcher. Runs only
 * while the app is on screen (a background timer is not reliable, and Android 14+ refuses to start the location service from the background).
 * Mounted once at the root, so it runs on every screen, including a ride in progress.
 */
export function useTrackingWatchdog(): void {
  const isOnline = useDriverSessionStore((s) => s.isOnline)

  useEffect(() => {
    if (!isOnline) return
    const onlineSince = Date.now()
    let foregroundSince = Date.now() // a background start is corrected by the 'active' event below; the watchdog never acts in the background anyway
    const appState = AppState.addEventListener('change', (state) => { if (state === 'active') foregroundSince = Date.now() })

    const dog = createTrackingWatchdog({
      now: Date.now,
      online: () => useDriverSessionStore.getState().isOnline,
      foreground: isAppInForeground,
      onRide: () => !!useDriverSessionStore.getState().activeRide,
      sinceMs: () => Math.max(onlineSince, foregroundSince),
      lastTaskFixAt: getLastTaskFixAt,
      lastWatchFixAt: getLastWatchFixAt,
      rearm: async () => {
        try {
          await startBackgroundTracking()
        } catch (err) {
          captureError(err, { where: 'tracking_watchdog_rearm' })
          throw err
        }
      },
      startFallback: startForegroundFallback,
      lastStartError: getLastStartError,
      report: (data) => { void reportHealthEvent('tracking_issue', data, { key: `watchdog:${String(data['watchdog'])}`, minGapMs: 120_000 }) },
    })
    dog.start()
    return () => {
      appState.remove()
      dog.stop()
    }
  }, [isOnline])
}
