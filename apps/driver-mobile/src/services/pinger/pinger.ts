// JS side of the native pinger (modules/ocar-tracking). Pure logic: the native module is passed in, so this file has no React Native imports and
// is unit tested. Every call is safe on a binary without the module (older build, iOS, web) and never throws: the JS path keeps working alone.

export interface NativeStatus {
  running: boolean
  healthy: boolean
  /** Seconds since the last accepted ping; -1 = none yet. */
  lastSuccessAgeS: number
  lastErrorCode: string | null
}

export type StopReason =
  | 'STOPPED_BY_APP' | 'TOKEN_INVALID' | 'SESSION_REPLACED' | 'BANNED' | 'SESSION_ENDED'
  | 'NATIVE_DISABLED' | 'BACKOFF_TIMEOUT' | 'FGS_DEAD' | 'INIT_ERROR'

export interface NativePinger {
  start(baseUrl: string, pingToken: string): boolean
  updateToken(token: string): void
  setRideActive(on: boolean): void
  stop(): void
  status(): NativeStatus
  addListener?(event: 'onPingerStopped', l: (e: { reason: StopReason }) => void): { remove(): void }
  addListener?(event: 'onTokenNeeded', l: () => void): { remove(): void }
}

/** Older than this and JS stops trusting the native pinger and sends its own pings (the server pauses at 300 s; this leaves a wide margin). */
export const NATIVE_FRESH_MAX_AGE_S = 60

/**
 * The handoff rule. JS stays silent only when the pinger's own status, read right now, says the last accepted ping is recent.
 * A missing module, a failed or late poll, a stopped pinger, or an old success all mean "JS sends".
 */
export function shouldJsSendIdlePing(status: NativeStatus | null | undefined): boolean {
  if (!status || !status.running || !status.healthy) return true
  return !(status.lastSuccessAgeS >= 0 && status.lastSuccessAgeS <= NATIVE_FRESH_MAX_AGE_S)
}

export interface PingerClient {
  readonly available: boolean
  /** True when the native pinger started. False on any refusal or error (the JS path simply carries on). */
  start(baseUrl: string, pingToken: string | null | undefined): boolean
  updateToken(token: string): void
  setRideActive(on: boolean): void
  stop(): void
  /** Fresh read of the native status, or null when unavailable or it throws. Call at every poll, never cache it. */
  readStatus(): NativeStatus | null
  /** Should JS send its idle ping now? */
  jsShouldSend(): boolean
  /** Why the pinger last stopped on its own (null while running or never started). */
  lastStopReason(): StopReason | null
}

export function createPingerClient(
  native: NativePinger | null | undefined,
  hooks: { onStopped?: (reason: StopReason) => void; onTokenNeeded?: () => void } = {},
): PingerClient {
  let started = false
  let stopReason: StopReason | null = null
  const subs: Array<{ remove(): void }> = []

  const safe = <T>(fn: () => T, fallback: T): T => { try { return fn() } catch { return fallback } }

  function listen() {
    if (!native?.addListener || subs.length) return
    safe(() => {
      subs.push(native.addListener!('onPingerStopped', (e) => {
        started = false
        stopReason = e.reason
        hooks.onStopped?.(e.reason)
      }))
      subs.push(native.addListener!('onTokenNeeded', () => hooks.onTokenNeeded?.()))
    }, undefined)
  }

  const client: PingerClient = {
    available: !!native,
    start(baseUrl, pingToken) {
      if (!native || !pingToken) return false
      listen()
      stopReason = null
      started = safe(() => native.start(baseUrl, pingToken), false)
      if (!started) stopReason = 'INIT_ERROR'
      return started
    },
    updateToken(token) { if (native && started) safe(() => native.updateToken(token), undefined) },
    setRideActive(on) { if (native && started) safe(() => native.setRideActive(on), undefined) },
    stop() {
      if (!native) return
      started = false
      stopReason = null
      safe(() => native.stop(), undefined)
    },
    readStatus() { return native && started ? safe<NativeStatus | null>(() => native.status(), null) : null },
    jsShouldSend() { return shouldJsSendIdlePing(client.readStatus()) },
    lastStopReason() { return stopReason },
  }
  return client
}
