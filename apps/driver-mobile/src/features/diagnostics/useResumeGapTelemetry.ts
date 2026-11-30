import { useEffect } from 'react'
import { AppState } from 'react-native'
import { useDriverSessionStore } from '@/store/useDriverSessionStore'
import { useDriverPositionStore } from '@/services/location/driverPositionStore'
import { reportHealthEvent } from './diagnostics'
import { resumeGapData } from './healthEvent'

/** While online, notes how long the app was off the screen and whether location kept arriving meanwhile (see resumeGapData). Report only. */
export function useResumeGapTelemetry(): void {
  useEffect(() => {
    let leftAt: number | null = null
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') { if (leftAt === null) leftAt = Date.now(); return }
      const away = leftAt === null ? 0 : Date.now() - leftAt
      leftAt = null
      if (!useDriverSessionStore.getState().isOnline) return
      const lastFix = useDriverPositionStore.getState().lastFixSeenAt
      const data = resumeGapData(away, lastFix == null ? null : Date.now() - lastFix)
      if (data) void reportHealthEvent('resume_gap', data)
    })
    return () => sub.remove()
  }, [])
}
