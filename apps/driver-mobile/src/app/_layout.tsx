import { useEffect, useState } from 'react'
import { Stack, usePathname } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { KeyboardProvider } from 'react-native-keyboard-controller'
import * as SplashScreen from 'expo-splash-screen'
import {
  SplashOverlay,
  UpdateGate,
  identifyUser,
  initTelemetry,
  resetUser,
  trackScreen,
  useAppFonts,
  wrapRoot,
} from '@ocar/mobile-shared'
import { useAuthStore } from '@/store/useAuthStore'
import { useDriverSessionStore } from '@/store/useDriverSessionStore'
import { useRideRequestStore } from '@/store/useRideRequestStore'
import { useRideRequestListener } from '@/features/ride-requests/useRideRequestListener'
import { useWarmSpeech } from '@/features/ride-requests/useWarmSpeech'
import { useFloatingIcon } from '@/features/floating-icon/useFloatingIcon'
import { OverlayPermissionGuide } from '@/features/floating-icon/OverlayPermissionGuide'
import { RideRequestOverlay } from '@/features/ride-requests/RideRequestOverlay'
import { AssignedRideCard } from '@/features/assignment/AssignedRideCard'
import { useAssignedRide } from '@/features/assignment/useAssignedRide'
import { ConnectionBanner } from '@/features/connection/ConnectionBanner'
import { useSessionSyncListener } from '@/features/go-online/useSessionSyncListener'
import { useSessionResync } from '@/features/go-online/useSessionResync'
import { useTrackingWatchdog } from '@/features/tracking-health/useTrackingWatchdog'
import { useKeepRunningPrompt } from '@/features/keep-running/useKeepRunningPrompt'
import { usePushNotificationRouting } from '@/features/notifications/usePushNotificationRouting'
import { usePushRegistration } from '@/features/notifications/usePushSetup'
import { useStandingSync } from '@/features/account/useStandingSync'
import { sendStartReport } from '@/features/diagnostics/diagnostics'
import { useResumeGapTelemetry } from '@/features/diagnostics/useResumeGapTelemetry'
// Registers the background-location TaskManager task at module scope -- must run
// unconditionally at app startup, since Android can invoke the task in a headless
// JS instance after the app process was killed (see backgroundTask.ts).
import '@/services/location/backgroundTask'
import { wirePinger } from '@/features/go-online/pingerWiring'
import { API_URL } from '@/services/api'
import logoMarkImage from '../../assets/brand/logo-mark.png'

SplashScreen.preventAutoHideAsync().catch(() => {})

// Crash, error and usage reporting. Each part is off when its EXPO_PUBLIC_* key is blank and in dev builds.
initTelemetry({
  app: 'driver',
  sentryDsn: process.env['EXPO_PUBLIC_SENTRY_DSN'],
  posthogKey: process.env['EXPO_PUBLIC_POSTHOG_KEY'],
  posthogHost: process.env['EXPO_PUBLIC_POSTHOG_HOST'],
})

function RootLayout() {
  const hasHydrated = useAuthStore((s) => s.hasHydrated)
  const fontsLoaded = useAppFonts()
  const [showSplashOverlay, setShowSplashOverlay] = useState(true)

  // Never interrupt a driver with a session (online or paused), a ride, or an incoming request.
  const hasPendingRequest = useRideRequestStore((s) => s.pending != null)
  const updateBusy = useDriverSessionStore((s) => s.isOnline || s.sessionId != null || s.activeRide != null) || hasPendingRequest

  // Root-level ride-request listener, per the plan's binding architecture
  // decision -- mounted once, same place the socket connect lifecycle lives,
  // never per-screen.
  useRideRequestListener()
  useFloatingIcon()
  useWarmSpeech()
  useSessionSyncListener()
  useSessionResync()
  useTrackingWatchdog()
  useKeepRunningPrompt()
  useEffect(() => { wirePinger() }, [])
  usePushNotificationRouting()
  usePushRegistration()
  useStandingSync()
  useResumeGapTelemetry()

  // Reports are keyed by role and id only (never phone or name), and follow login/logout.
  const accountId = useAuthStore((s) => s.driver?.id)
  useAssignedRide(accountId)
  useEffect(() => {
    if (accountId) identifyUser('driver', accountId)
    else resetUser()
  }, [accountId])

  // Why did Android last end this app? Sent once per start, a little after launch so it never competes with the first screen.
  useEffect(() => {
    if (!accountId) return
    const t = setTimeout(() => { void sendStartReport() }, 20_000)
    return () => clearTimeout(t)
  }, [accountId])
  const pathname = usePathname()
  useEffect(() => {
    trackScreen(pathname)
  }, [pathname])

  useEffect(() => {
    if (hasHydrated && fontsLoaded) SplashScreen.hideAsync().catch(() => {})
  }, [hasHydrated, fontsLoaded])

  // Splash stays visible until zustand-persist finishes rehydrating (success or
  // failure -- see useAuthStore's onRehydrateStorage) and the brand fonts are
  // loaded, so no screen flashes in the OS default font before Space Grotesk /
  // Plus Jakarta Sans are ready.
  if (!hasHydrated || !fontsLoaded) return null

  return (
    <SafeAreaProvider>
      <GestureHandlerRootView style={{ flex: 1 }}>
        {/* Required for any keyboard-aware animation (useReanimatedKeyboardAnimation
            etc.) to get real keyboard height/progress -- RN's legacy Keyboard module
            detects show/hide by comparing root-view resize, which edgeToEdgeEnabled
            breaks entirely on Android (confirmed on a real device: no resize, no
            event). KeyboardProvider uses the platform's native insets-animation
            callback instead, which works regardless of window-resize behavior. */}
        <KeyboardProvider>
          <StatusBar style="dark" />
          <Stack screenOptions={{ headerShown: false, freezeOnBlur: true }} />
          <RideRequestOverlay />
          <AssignedRideCard />
          <OverlayPermissionGuide />
          <ConnectionBanner />
          <UpdateGate app="driver" baseURL={API_URL} isBusy={updateBusy} logoSource={logoMarkImage} supportMailto="mailto:grievance@ocarindia.com?subject=Ocar%20driver%20support" />
          {showSplashOverlay ? (
            <SplashOverlay
              logoSource={logoMarkImage}
              onDone={() => setShowSplashOverlay(false)}
            />
          ) : null}
        </KeyboardProvider>
      </GestureHandlerRootView>
    </SafeAreaProvider>
  )
}

export default wrapRoot(RootLayout)
