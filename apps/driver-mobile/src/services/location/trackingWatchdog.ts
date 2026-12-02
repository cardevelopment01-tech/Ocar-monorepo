import { decideWatchdog, taskSilentMs, WATCHDOG_TICK_MS } from './trackingWatchPolicy'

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
  /** Ask the library to start the location task again (rejects with the reason it could not). */
  rearm(): Promise<void>
  /** Start the foreground watcher; resolves to a function that stops it, or null if it could not start. */
  startFallback(): Promise<(() => void) | null>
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
  let rearms = 0
  let lastRearmAt: number | null = null
  let stopFallback: (() => void) | null = null
  let startingFallback = false
  let fallbackReported = false

  const endFallback = (): void => {
    if (stopFallback) { try { stopFallback() } catch { /* already gone */ } }
    stopFallback = null
    fallbackReported = false
  }

  async function tick(): Promise<void> {
    if (ticking) return
    ticking = true
    try {
      const now = d.now()
      const silentMs = taskSilentMs(now, d.lastTaskFixAt(), d.sinceMs())
      const action = decideWatchdog({
        online: d.online(), foreground: d.foreground(), onRide: d.onRide(), silentMs,
        rearms, msSinceLastRearm: lastRearmAt === null ? null : now - lastRearmAt,
      })

      if (!action.fallback) {
        // The task delivers again (or the driver went offline / left the app): the watcher is no longer needed, and a recovered task earns a fresh budget.
        if (stopFallback) endFallback()
        // On screen and not silent: the task is delivering, or the app has just come to the front and is giving it a window. Either way the
        // re-arm budget starts over. Offline clears everything.
        if (d.online() && d.foreground()) rearms = 0
        if (!d.online()) { rearms = 0; lastRearmAt = null }
        return
      }

      const silentS = Math.round(silentMs / 1000)
      if (action.rearm) {
        rearms += 1
        lastRearmAt = now
        try {
          await d.rearm()
          d.report({ issue: 'no_signal', watchdog: 'rearm_ok', silentS, attempt: rearms })
        } catch (err) {
          const reason = d.lastStartError() ?? (err instanceof Error ? err.message : String(err))
          d.report({ issue: 'no_signal', watchdog: 'rearm_failed', silentS, attempt: rearms, startError: reason.slice(0, 60) })
        }
      }

      if (!stopFallback && !startingFallback) {
        startingFallback = true
        try {
          stopFallback = await d.startFallback()
          if (stopFallback && !fallbackReported) {
            fallbackReported = true
            d.report({ issue: 'no_signal', watchdog: 'fallback_on', silentS })
          }
        } finally {
          startingFallback = false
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
      if (timer) clearInterval(timer)
      timer = null
      endFallback()
      rearms = 0
      lastRearmAt = null
    },
    tick,
  }
}
