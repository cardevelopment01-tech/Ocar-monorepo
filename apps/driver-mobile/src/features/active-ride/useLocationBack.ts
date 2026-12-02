import { useEffect, useRef, useState } from 'react'
import { useDriverPositionStore } from '@/services/location/driverPositionStore'
import { shouldAnnounceBack } from './locationBack'

/** Bumps when the driver's location resumes after a real gap, for the ride screen's "Location is live again" toast. Reads the position
 *  store's existing stale flag, so it adds no timer, no request and no extra render of its own. */
export function useLocationBack(active: boolean): number {
  const [key, setKey] = useState(0)
  const staleSince = useRef<number | null>(null)

  useEffect(() => {
    if (!active) return
    staleSince.current = null
    return useDriverPositionStore.subscribe((s, prev) => {
      if (s.isStale && !prev.isStale) staleSince.current = Date.now()
      else if (!s.isStale && prev.isStale) {
        if (shouldAnnounceBack(staleSince.current, Date.now())) setKey((k) => k + 1)
        staleSince.current = null
      }
    })
  }, [active])

  return key
}
