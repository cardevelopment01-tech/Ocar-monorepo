import { useEffect } from 'react'
import { AppState } from 'react-native'
import { useAuthStore } from '@/store/useAuthStore'
import { connectSocket, disconnectSocket } from './index'

// How long the app may sit in the background before its socket is not trusted. Android reports 'background' for
// things that are really a brief detour (share sheet, call UI, permission or payment dialogs, a notification
// pulled down); dropping the socket there made the car freeze and the "Reconnecting" strip flash on return.
export const BACKGROUND_GRACE_MS = 60_000

// The socket only serves the screen in front of the rider. A rider who really leaves gets ride-status changes through
// FCM push, and a link Doze would kill is not worth radio wake-ups, so it is dropped after the grace period.
// Both the drop and the check on return use timestamps as well as a timer: Android can freeze JS timers in a long
// background, and a socket that looks connected after that is half-dead. On return, if the app was away longer than
// the grace, the socket is torn down and opened fresh; that fires 'connect', so ride screens rejoin and refetch
// (useRoomJoin). A short detour keeps the live socket and reconnects only if it dropped.
export function useSocketLifecycle(): void {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    let backgroundAt: number | null = null
    const clear = () => { if (timer) { clearTimeout(timer); timer = null } }
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'background') {
        clear()
        backgroundAt ??= Date.now()
        timer = setTimeout(disconnectSocket, BACKGROUND_GRACE_MS)
      } else if (state === 'active') {
        clear()
        const away = backgroundAt == null ? 0 : Date.now() - backgroundAt
        backgroundAt = null
        if (!useAuthStore.getState().isAuthenticated) return
        if (away >= BACKGROUND_GRACE_MS) disconnectSocket()
        connectSocket() // no-op when still connected
      }
    })
    return () => { clear(); sub.remove() }
  }, [])
}
