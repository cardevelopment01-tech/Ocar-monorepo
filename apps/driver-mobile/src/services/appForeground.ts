import { AppState } from 'react-native'

// Android 14+ refuses to create a location foreground service while the app is in the background, and a start attempt there fails at once
// (https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start). Callers check this before starting tracking
// after a wait (a network call can outlast the driver's time on screen) and before blaming the phone for a failed start.
export function isAppInForeground(): boolean {
  return AppState.currentState === 'active'
}
