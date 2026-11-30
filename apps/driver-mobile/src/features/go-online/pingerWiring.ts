import { useDriverSessionStore } from '@/store/useDriverSessionStore'
import { setPingerObserver, setPingTokenRefresher, setRideSource } from '@/services/pinger/pingerRuntime'
import { setCrashKeys } from '@ocar/mobile-shared'
import { reportHealthEvent } from '@/features/diagnostics/diagnostics'
import { fetchCurrentSession } from './api'

// Called once at app start: tells the pinger how to learn about rides and how to get a fresh token (re-reading /sessions/current,
// whose response carries it and hands it to the pinger through ./api).
export function wirePinger(): void {
  setRideSource((cb) => {
    cb(!!useDriverSessionStore.getState().activeRide)
    let was = !!useDriverSessionStore.getState().activeRide
    return useDriverSessionStore.subscribe((s) => {
      const now = !!s.activeRide
      if (now !== was) { was = now; cb(now) }
    })
  })
  setPingTokenRefresher(async () => { await fetchCurrentSession() })
  // Why the pinger stopped goes to the server log (Athena groups by reason); cohort and writer ride on every crash report to split crash rates by arm.
  setPingerObserver({
    stopped: (reason) => { void reportHealthEvent('pinger_stopped', { reason }, { key: `pinger_stopped:${reason}`, minGapMs: 10 * 60_000 }) },
    keys: (k) => setCrashKeys({ native_pinger_cohort: String(k.cohort), ping_writer: k.writer }),
  })
}
