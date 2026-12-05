import { useEffect } from 'react'
import { AppState } from 'react-native'
import { socket } from '@/services/socket'
import { useAssignmentStore } from './useAssignmentStore'
import { isAssignmentNews } from './news'

/** Mounted once at the root: keeps the assigned-ride card current. Nothing polls; each way the driver could learn something changed asks again. */
export function useAssignedRide(accountId: string | null | undefined): void {
  useEffect(() => {
    if (!accountId) {
      useAssignmentStore.getState().reset()
      return
    }
    const check = () => { void useAssignmentStore.getState().check() }
    const onNotification = (item: { type?: string } | undefined) => { if (isAssignmentNews(item?.type)) check() }
    check()
    socket.on('connect', check)
    socket.on('notification:new', onNotification)
    const appState = AppState.addEventListener('change', (state) => { if (state === 'active') check() })
    return () => {
      socket.off('connect', check)
      socket.off('notification:new', onNotification)
      appState.remove()
    }
  }, [accountId])
}
