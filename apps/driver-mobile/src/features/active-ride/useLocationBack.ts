import { useEffect, useState } from 'react'
import { useDriverPositionStore } from '@/services/location/driverPositionStore'
import { shouldAnnounceBack } from './locationBack'

/** Bumps when the driver's location resumes after a real gap, for the ride screen's "Location is live again" toast. Compares the times of two
 *  consecutive fixes in the position store, so it adds no timer and no request, and it also fires when the screen was opened after the gap began. */
export function useLocationBack(active: boolean): number {
  const [key, setKey] = useState(0)

  useEffect(() => {
    if (!active) return
    return useDriverPositionStore.subscribe((s, prev) => {
      if (s.lastUpdatedAt !== prev.lastUpdatedAt && shouldAnnounceBack(prev.lastUpdatedAt, s.lastUpdatedAt, prev.position?.speed)) setKey((k) => k + 1)
    })
  }, [active])

  return key
}
