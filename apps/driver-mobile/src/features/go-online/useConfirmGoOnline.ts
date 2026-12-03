import { useCallback, useRef, useState } from 'react'
import * as Location from 'expo-location'
import { useRouter } from 'expo-router'
import { captureError, getApiErrorMessage, getGoOnlinePosition } from '@ocar/mobile-shared'
import { useDriverSessionStore } from '@/store/useDriverSessionStore'
import { connectSocket } from '@/services/socket'
import { startBackgroundTracking } from '@/services/location/backgroundTask'
import { isAppInForeground } from '@/services/appForeground'
import { promptOverlayPermissionOnce } from '@/features/floating-icon/promptOverlayPermission'
import { goOnline as apiGoOnline } from './api'
import { runGoOnline } from './goOnlineSequence'
import type { VehicleInfo } from './types'

const DEFAULT_LAT = 20.2961
const DEFAULT_LNG = 85.8245

// getGoOnlinePosition (mobile-shared) uses a recent OS fix straight away, else a fresh one for at most 2.5 s, else any last-known one --
// this default only covers the unlikely case where there is nothing at all
// (fresh install, permission just granted, no OS location history at all).
// A location this coarse is only ever used as the driver's initial map
// position; the real live position starts flowing from startBackgroundTracking
// moments later, so there's nothing lost by falling back fast.

export type ConfirmGoOnlineState = {
  goingOnline: boolean
  showDisclosure: boolean
  locationWarning: boolean
  error: string | null
  start: () => void
  handleDisclosureAccept: () => Promise<void>
  handleDisclosureDecline: () => void
}

// Shared by the Standard and Return Cab confirm screens -- the disclosure/
// permission/API-call/tracking sequence is identical between modes, only the
// goOnline() payload (destinationCityId) and the post-online session fields differ.
export function useConfirmGoOnline(
  vehicle: VehicleInfo | null,
  mode: 'standard' | 'return_cab',
  destinationCityId: number | null,
  destinationCityName: string | undefined
): ConfirmGoOnlineState {
  const router = useRouter()
  const setOnline = useDriverSessionStore((s) => s.setOnline)
  const setTrackingFailed = useDriverSessionStore((s) => s.setTrackingFailed)
  // React state is not read until the next render, so a quick second tap could start a second go-online; a ref closes that gap.
  const inFlight = useRef(false)

  const [goingOnline, setGoingOnline] = useState(false)
  const [showDisclosure, setShowDisclosure] = useState(false)
  const [locationWarning, setLocationWarning] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const goOnlineCore = useCallback(async () => {
    if (!vehicle || inFlight.current) return
    inFlight.current = true
    let sessionId: string | undefined
    setGoingOnline(true)
    setError(null)
    setLocationWarning(false)
    try {
      const { locationWarning: noPosition } = await runGoOnline({
        getPosition: getGoOnlinePosition,
        callApi: ({ lat, lng }) => {
          const input: Parameters<typeof apiGoOnline>[0] = { mode, vehicleId: vehicle.id, categoryId: vehicle.categoryId, lat, lng }
          if (destinationCityId != null) input.destinationCityId = destinationCityId
          return apiGoOnline(input)
        },
        markOnline: (id) => { sessionId = id; setOnline({
          id,
          vehicleId: vehicle.id,
          categoryId: vehicle.categoryId,
          mode,
          destinationCityName: mode === 'return_cab' ? (destinationCityName ?? null) : null,
        }) },
        connectSocket,
        goHome: () => router.dismissTo('/(tabs)/home'),
        // Asked once, the first time the driver goes online. A prompt that fails never blocks going online.
        afterOnline: () => { void promptOverlayPermissionOnce().catch(() => {}) },
        startTracking: async () => { await startBackgroundTracking(); setTrackingFailed(false, sessionId) },
        isStillOnline: () => useDriverSessionStore.getState().isOnline,
        reportError: (err, where) => {
          captureError(err, { where: `go_online_${where}` })
          // the driver is online but nothing is tracking them: say so on Home instead of leaving them waiting for requests
          // Only when the app is on screen: a start refused because the driver already left is not the phone's fault, and the next foreground resync retries it.
          if (where === 'tracking' && isAppInForeground()) setTrackingFailed(true, sessionId)
        },
        defaultPosition: { lat: DEFAULT_LAT, lng: DEFAULT_LNG },
        retryDelayMs: 2000,
        wait: (ms) => new Promise((r) => setTimeout(r, ms)),
      })
      if (noPosition) setLocationWarning(true)
    } catch (err) {
      setError(getApiErrorMessage(err, 'Failed to go online. Please try again.'))
    } finally {
      inFlight.current = false
      setGoingOnline(false)
    }
  }, [vehicle, mode, destinationCityId, destinationCityName, setOnline, setTrackingFailed, router])

  // Only shows the Play-Store-required disclosure card (and re-requests OS
  // permissions) when location access isn't already granted -- previously this
  // unconditionally reshowed the card and re-ran both permission requests on
  // every single "Go Online" tap, even for a driver who'd already granted
  // background location in an earlier session.
  const start = useCallback(async () => {
    if (!vehicle) { setError('No active vehicle found. Add one in your profile.'); return }
    if (mode === 'return_cab' && !destinationCityId) { setError('Select a destination city first.'); return }
    setError(null)

    const [foreground, background] = await Promise.all([
      Location.getForegroundPermissionsAsync(),
      Location.getBackgroundPermissionsAsync(),
    ])
    if (foreground.status === 'granted' && background.status === 'granted') {
      void goOnlineCore()
      return
    }
    setShowDisclosure(true)
  }, [vehicle, mode, destinationCityId, goOnlineCore])

  const handleDisclosureDecline = useCallback(() => setShowDisclosure(false), [])

  const handleDisclosureAccept = useCallback(async () => {
    setShowDisclosure(false)
    const foreground = await Location.requestForegroundPermissionsAsync()
    if (foreground.status !== 'granted') {
      setError('Location permission is required to go online.')
      return
    }
    const background = await Location.requestBackgroundPermissionsAsync()
    if (background.status !== 'granted') {
      setError('Background location is required to receive ride requests while online.')
      return
    }
    void goOnlineCore()
  }, [goOnlineCore])

  return { goingOnline, showDisclosure, locationWarning, error, start, handleDisclosureAccept, handleDisclosureDecline }
}
