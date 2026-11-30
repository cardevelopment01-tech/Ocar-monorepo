import { useEffect, useRef } from 'react'
import { router } from 'expo-router'
import AsyncStorage from '@react-native-async-storage/async-storage'
import Constants from 'expo-constants'
import * as Device from 'expo-device'
import { useDriverSessionStore } from '@/store/useDriverSessionStore'
import { parsePromptState, shouldShowKeepRunning } from './prompt'

const KEY = 'ocar_keep_running_prompt'

// Opens the Keep Ocar running guide the moment the driver goes online, when keepRunning/prompt.ts says it is due. Only a change from offline to online
// counts (not an app start that finds the driver already online), so it never fires before the navigator is ready. Best effort: any storage failure
// just skips the prompt, and the guide stays reachable from Profile.
export function useKeepRunningPrompt(): void {
  const isOnline = useDriverSessionStore((s) => s.isOnline)
  const wasOnline = useRef(isOnline)

  useEffect(() => {
    const cameOnline = isOnline && !wasOnline.current
    wasOnline.current = isOnline
    if (!cameOnline) return
    void (async () => {
      try {
        const cur = { now: Date.now(), appVersion: Constants.expoConfig?.version ?? '', androidBuild: Device.osBuildId ?? '' }
        if (!shouldShowKeepRunning(parsePromptState(await AsyncStorage.getItem(KEY)), cur)) return
        // Never over a trip in progress (an app restart mid-ride resumes online too). Not marked as shown, so it comes up at the next go-online.
        if (useDriverSessionStore.getState().activeRide) return
        await AsyncStorage.setItem(KEY, JSON.stringify({ at: cur.now, appVersion: cur.appVersion, androidBuild: cur.androidBuild }))
        router.push('/keep-running')
      } catch {
        // skipped: the guide is still in Profile
      }
    })()
  }, [isOnline])
}
