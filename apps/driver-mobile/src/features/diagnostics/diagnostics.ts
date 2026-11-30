import AsyncStorage from '@react-native-async-storage/async-storage'
import Constants from 'expo-constants'
import * as Location from 'expo-location'
import { track } from '@ocar/mobile-shared'
import { overlay } from '@/services/overlay'
import { api } from '@/services/api'
import { buildStartPayload, newestExitAt } from './exitReport'
import { allowEvent, deviceOf, healthEvent, type EventData, type GpsProbe, type HealthEventType } from './healthEvent'

// Everything here is best effort and silent: diagnostics must never disturb the driver or slow the app.
const KEY = 'ocar_exit_reported_at'
const PATH = '/api/v1/drivers/me/diagnostics'
const version = () => Constants.expoConfig?.version ?? ''
let startDone = false
const lastSent = new Map<string, number>()

/** Once per app start: why Android last ended the app, and what it is doing to the app now. A failure is retried at the next start. */
export async function sendStartReport(): Promise<void> {
  if (startDone) return
  startDone = true
  try {
    const last = Number((await AsyncStorage.getItem(KEY)) ?? 0) || 0
    const payload = buildStartPayload({ report: overlay.exitReport(10), health: overlay.health(), lastReportedAt: last, appVersion: version(), now: Date.now() })
    if (!payload) return
    await api.post(PATH, payload)
    const newest = newestExitAt(payload)
    if (newest !== null) await AsyncStorage.setItem(KEY, String(newest))
    const snapshot = payload.events[0]
    if (snapshot) track('driver_start_snapshot', snapshot.data)
  } catch {
    // retried at the next start
  }
}

/** One event (rate limited per kind, or per `key`): sent to the server log and to PostHog. */
export async function reportHealthEvent(type: HealthEventType, extra: EventData, opts: { key?: string; minGapMs?: number } = {}): Promise<void> {
  try {
    if (!allowEvent(lastSent, opts.key ?? type, Date.now(), opts.minGapMs ?? 5 * 60_000)) return
    const health = overlay.health()
    if (!health) return
    const event = healthEvent(type, Date.now(), health, extra)
    await api.post(PATH, { device: deviceOf(health, version()), exits: [], events: [event] })
    track(`driver_${type}`, event.data)
  } catch {
    // dropped: the next event of this kind tells the same story
  }
}

/** One GPS test, only when the app already thinks it has no signal: does the phone give a fix right now? Never throws. */
export async function probeGps(timeoutMs = 15_000): Promise<GpsProbe> {
  const started = Date.now()
  try {
    const fix = await Promise.race([
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ])
    const tookS = Math.round((Date.now() - started) / 1000)
    if (!fix) return { probe: 'timeout', tookS, accuracyM: null }
    return { probe: 'ok', tookS, accuracyM: fix.coords.accuracy != null ? Math.round(fix.coords.accuracy) : null }
  } catch {
    return { probe: 'error', tookS: Math.round((Date.now() - started) / 1000), accuracyM: null }
  }
}
