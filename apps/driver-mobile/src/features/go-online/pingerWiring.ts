import { useDriverSessionStore } from '@/store/useDriverSessionStore'
import { setPingTokenRefresher, setRideSource } from '@/services/pinger/pingerRuntime'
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
}
