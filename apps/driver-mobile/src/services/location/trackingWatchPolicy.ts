// When the app should stop trusting its background location task, and which source's fix to accept. Pure: the caller passes the clock and the
// state, so every rule is unit tested. Why this exists: the driver app has ONE position source (the expo-location task). On 2 Dec a test ride
// (#1321) went 30 minutes with the task delivering nothing while the driver's own map, the rider's map and the admin map all froze, and
// 31 of 63 drivers on 1.5.1 reported a tracking problem. Nothing in the app noticed or recovered.

export const WATCHDOG_TICK_MS = 5_000

/** Idle fixes are asked for every 30 s, so 75 s of silence is 2.5 missed fixes. */
export const SILENT_AFTER_IDLE_MS = 75_000
/** A ride asks for a fix every 3 s but only after 5 m of movement, so a car stopped at a light is quiet; 30 s is longer than a normal stop. */
export const SILENT_AFTER_RIDE_MS = 30_000

/** In a ride a stopped car is silent too (fixes need 5 m of movement), so a ride's silence alone is not proof the task is dead: it is re-armed only
 *  once the foreground watcher, which uses the same 5 m filter, has seen the phone move while the task stayed quiet, or after this long. */
export const RIDE_REARM_WITHOUT_MOVEMENT_MS = 180_000

/** A re-arm restarts the location request, so it is spaced and capped: a phone that cannot deliver must not be restarted in a loop. */
export const REARM_MIN_GAP_MS = 60_000
export const MAX_REARMS_PER_SESSION = 3

/** While the task delivered a fix this recently, a fix from the foreground fallback is dropped, so a ride never records two GPS clients
 *  interleaved (design note, section 5: that zig-zags the trail and inflates billed distance). */
export const TASK_TAKEOVER_MS = 10_000

export type FixSource = 'task' | 'watch'

export const silentAfterMs = (onRide: boolean): number => (onRide ? SILENT_AFTER_RIDE_MS : SILENT_AFTER_IDLE_MS)

/**
 * How long the task has been silent. The clock starts at the task's last fix, or at the later of "the driver came online" and "the app came
 * to the front": background time does not count (a background timer is not reliable, and the task may deliver in batches), so the app gives
 * the task one full window on screen before it acts.
 */
export function taskSilentMs(now: number, lastTaskFixAt: number | null, sinceMs: number): number {
  return now - Math.max(lastTaskFixAt ?? 0, sinceMs)
}

export interface WatchdogInput {
  online: boolean
  foreground: boolean
  onRide: boolean
  silentMs: number
  /** The foreground watcher has delivered a fix since it started: the phone is moving even though the task is quiet. */
  movement: boolean
  rearms: number
  msSinceLastRearm: number | null
}

export interface WatchdogAction {
  /** Feed the map and the server from a foreground watcher until the task delivers again. */
  fallback: boolean
  /** Ask the library to start the task again. */
  rearm: boolean
}

/** Acts only while the driver is online and the app is on screen (Android 14+ refuses to start the location service from the background). */
export function decideWatchdog(i: WatchdogInput): WatchdogAction {
  if (!i.online || !i.foreground) return { fallback: false, rearm: false }
  const silent = i.silentMs >= silentAfterMs(i.onRide)
  const spaced = i.msSinceLastRearm === null || i.msSinceLastRearm >= REARM_MIN_GAP_MS
  const provenDead = !i.onRide || i.movement || i.silentMs >= RIDE_REARM_WITHOUT_MOVEMENT_MS
  return { fallback: silent, rearm: silent && provenDead && i.rearms < MAX_REARMS_PER_SESSION && spaced }
}

/** A task fix always counts. A watcher fix counts only when the task has been silent for TASK_TAKEOVER_MS. */
export function acceptFix(source: FixSource, now: number, lastTaskFixAt: number | null): boolean {
  return source === 'task' || lastTaskFixAt === null || now - lastTaskFixAt >= TASK_TAKEOVER_MS
}

/** A fix this fresh means the service is alive right now, so a start, which stops and restarts the location request, can be skipped. Deliberately
 *  short: the service can die while this JS context lives on, and a resume must then re-register it rather than trust an old fix. */
export const FRESH_FIX_MS = 15_000
export function taskJustDelivered(now: number, lastTaskFixAt: number | null): boolean {
  return lastTaskFixAt !== null && now - lastTaskFixAt < FRESH_FIX_MS
}

/** The foreground watcher found nothing for this long while idle (no distance filter): the phone's location is off, or it cannot deliver at all. */
export const FALLBACK_SILENT_AFTER_MS = 45_000
