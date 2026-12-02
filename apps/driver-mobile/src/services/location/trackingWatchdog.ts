import { decideWatchdog, FALLBACK_SILENT_AFTER_MS, taskSilentMs, WATCHDOG_TICK_MS } from './trackingWatchPolicy'

// The watchdog loop, with every outside effect passed in so it can be tested with fake timers. The hook that wires it to the app is
// features/tracking-health/useTrackingWatchdog.ts.

export type WatchdogEventData = Record<string, string | number | boolean | null>

export interface WatchdogDeps {
  now(): number
  online(): boolean
  foreground(): boolean
  onRide(): boolean
  /** Later of "the driver came online" and "the app came to the front". */
  sinceMs(): number
  lastTaskFixAt(): number | null
  /** When the foreground watcher last delivered an accepted fix (null = never). */
  lastWatchFixAt(): number | null
  /** Ask the library to start the location task again (rejects with the reason it could not). */
  rearm(): Promise<void>
  /** Start the foreground watcher; resolves to a function that stops it, or null if it could not start. `onRide` picks the distance filter. */
  startFallback(onRide: boolean): Promise<(() => void) | null>
  /** The reason the last start failed, for the report. */
  lastStartError(): string | null
  report(data: WatchdogEventData): void
}

export interface TrackingWatchdog {
  start(): void
  stop(): void
  /** One pass, exposed so tests need not advance real time. */
  tick(): Promise<void>
}

export function createTrackingWatchdog(d: WatchdogDeps): TrackingWatchdog {
  let timer: ReturnType<typeof setInterval> | null = null
  let ticking = false
  // Bumped by stop(): a pass that was already awaiting something notices and cleans up after itself instead of acting on a stopped watchdog.
  let generation = 0
  let rearms = 0
  let lastRearmAt: number | null = null
  let stopFallback: (() => void) | null = null
  let startingFallback = false
  let fallbackStartedAt: number | null = null
  let fallbackSilentReported = false

  const endFallback = (): void => {
    if (stopFallback) { try { stopFallback() } catch { /* already gone */ } }
    stopFallback = null
    fallbackStartedAt = null
    fallbackSilentReported = false
  }

  const safeReport = (data: WatchdogEventData): void => {
    try { d.report(data) } catch { /* a report must never break the loop */ }
  }

  async function tick(): Promise<void> {
    if (ticking) return
    ticking = true
    const myGeneration = generation
    try {
      const now = d.now()
      const lastTaskFix = d.lastTaskFixAt()
      const silentMs = taskSilentMs(now, lastTaskFix, d.sinceMs())
      const movement = fallbackStartedAt !== null && (d.lastWatchFixAt() ?? 0) >= fallbackStartedAt
      const action = decideWatchdog({
        online: d.online(), foreground: d.foreground(), onRide: d.onRide(), silentMs, movement,
        rearms, msSinceLastRearm: lastRearmAt === null ? null : now - lastRearmAt,
      })

      if (!action.fallback) {
        // The task delivers again (or the driver went offline / left the app): the watcher is no longer needed.
        if (stopFallback) endFallback()
        // A re-arm budget is given back only when the task has really delivered since the last re-arm. Coming to the front again is not
        // proof of anything, and refunding on it let a phone that cannot start the service be restarted forever.
        if (d.online() && d.foreground() && lastTaskFix !== null && (lastRearmAt === null || lastTaskFix > lastRearmAt)) {
          rearms = 0
          lastRearmAt = null
        }
        if (!d.online()) { rearms = 0; lastRearmAt = null }
        return
      }

      const silentS = Math.round(silentMs / 1000)
      if (action.rearm) {
        rearms += 1
        lastRearmAt = now
        let result: WatchdogEventData
        try {
          await d.rearm()
          result = { issue: 'no_signal', watchdog: 'rearm_ok', silentS, attempt: rearms }
        } catch (err) {
          const reason = d.lastStartError() ?? (err instanceof Error ? err.message : String(err))
          result = { issue: 'no_signal', watchdog: 'rearm_failed', silentS, attempt: rearms, startError: reason.slice(0, 60) }
        }
        if (myGeneration !== generation) return // stopped while the start was in flight
        safeReport(result)
      }

      if (!stopFallback && !startingFallback) {
        startingFallback = true
        try {
          const stopper = await d.startFallback(d.onRide())
          if (myGeneration !== generation) {
            // stop() ran while the watcher was starting: nothing else would ever remove it.
            if (stopper) { try { stopper() } catch { /* already gone */ } }
            return
          }
          stopFallback = stopper
          if (stopper) {
            fallbackStartedAt = d.now()
            safeReport({ issue: 'no_signal', watchdog: 'fallback_on', silentS })
          }
        } finally {
          startingFallback = false
        }
      } else if (stopFallback && fallbackStartedAt !== null && !fallbackSilentReported && !d.onRide()) {
        // Idle, no distance filter: a working watcher delivers every few seconds. None for this long means the phone cannot give a position at
        // all (location switched off), and "fallback_on" alone would read as the fallback working.
        const lastWatch = d.lastWatchFixAt()
        const quietSince = Math.max(fallbackStartedAt, lastWatch ?? 0)
        if (now - quietSince >= FALLBACK_SILENT_AFTER_MS) {
          fallbackSilentReported = true
          safeReport({ issue: 'no_signal', watchdog: 'fallback_silent', silentS })
        }
      }
    } catch {
      // The watchdog is a safety net on the side of tracking: it must never throw into the app.
    } finally {
      ticking = false
    }
  }

  return {
    start() {
      if (timer) return
      timer = setInterval(() => { void tick() }, WATCHDOG_TICK_MS)
    },
    stop() {
      generation += 1
      if (timer) clearInterval(timer)
      timer = null
      endFallback()
      rearms = 0
      lastRearmAt = null
    },
    tick,
  }
}
