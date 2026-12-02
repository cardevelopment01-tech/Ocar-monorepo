import { useEffect } from 'react'
import { AppState } from 'react-native'
import { useAuthStore } from '@/store/useAuthStore'
import { connectSocket, disconnectSocket } from './index'

// How long the app may sit in the background before the socket is dropped. Android reports 'background' for
// things that are really a brief detour (share sheet, call UI, permission or payment dialogs, a notification
// pulled down); dropping the socket there made the car freeze and the "Reconnecting" strip flash on return.
export const BACKGROUND_GRACE_MS = 60_000

// The socket only serves the screen in front of the rider (live driver position, status events). A rider who really
// leaves the app gets ride-status changes through FCM push, and a link Doze would kill anyway is not worth radio
// wake-ups, so it is dropped once they have been away for the grace period and reconnected on return. Screens that
// track a ride re-join their room and refetch on every 'connect' (useRoomJoin), which also covers anything missed.
export function useSocketLifecycle(): void {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const clear = () => { if (timer) { clearTimeout(timer); timer = null } }
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'background') {
        clear()
        timer = setTimeout(disconnectSocket, BACKGROUND_GRACE_MS)
      } else if (state === 'active') {
        clear()
        if (useAuthStore.getState().isAuthenticated) connectSocket() // no-op when still connected
      }
    })
    return () => { clear(); sub.remove() }
  }, [])
}
