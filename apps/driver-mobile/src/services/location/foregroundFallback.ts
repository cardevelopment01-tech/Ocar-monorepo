import * as Location from 'expo-location'
import { ingestFixes } from './backgroundTask'
import { trackingProfileForRideState } from './locationPolicy'

/**
 * A second, foreground-only source of position, used only while the background task has gone silent (see trackingWatchdog.ts). It asks the
 * phone for a fix directly, which works whenever the app is on screen even if the background service could not start: on 2 Dec the phone's own
 * GPS check succeeded within seconds of every one of 71 tracking problems. Its fixes go through the same ingest path as the task's, which drops
 * them while the task is delivering. In a ride it keeps the task's own distance filter (5 m): without it a stopped car would keep adding GPS
 * jitter to the trail the fare is billed from. Resolves to a function that stops it, or null when it could not start (no permission, the phone refused).
 */
export async function startForegroundFallback(onRide: boolean): Promise<(() => void) | null> {
  try {
    const permission = await Location.getForegroundPermissionsAsync()
    if (!permission.granted) return null
    const subscription = await Location.watchPositionAsync(
      { accuracy: Location.Accuracy.High, timeInterval: 3_000, distanceInterval: trackingProfileForRideState(onRide).distanceMeters },
      (location) => { void ingestFixes([location], 'watch') },
    )
    return () => subscription.remove()
  } catch {
    return null
  }
}
