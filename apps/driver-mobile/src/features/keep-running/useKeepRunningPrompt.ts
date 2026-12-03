import { useEffect, useRef } from 'react'
import { AppState } from 'react-native'
import { router, usePathname } from 'expo-router'
import AsyncStorage from '@react-native-async-storage/async-storage'
import Constants from 'expo-constants'
import * as Device from 'expo-device'
import { overlay } from '@/services/overlay'
import { useDriverSessionStore } from '@/store/useDriverSessionStore'
import { lostBatteryExemption, parsePromptState, shouldShowKeepRunning } from './prompt'

const KEY = 'ocar_keep_running_prompt'

// Opens the Keep Ocar running guide when keepRunning/prompt.ts says it is due, at two moments:
//  - the driver goes online (offline to online; not an app start that finds them already online, so it never fires before the navigator is ready):
//    the first time, after an app or Android update, after 30 days, or when the battery switch has been turned off;
//  - the app comes back to the front while the driver is online: only for the battery switch turned off, the one setting Android lets the app
//    read. A driver who stays online for days would otherwise never be told that an update reset it.
// The switch is remembered each time it is seen, so a flip is reported once, not at every return to the app. Best effort: any storage failure
// just skips the prompt, and the guide stays reachable from Profile.
export function useKeepRunningPrompt(): void {
  const isOnline = useDriverSessionStore((s) => s.isOnline)
  const wasOnline = useRef(isOnline)
  // Only ever opened from Home: anywhere else the driver may be on a ride offer, a ride, a form or the guide itself, and a screen pushed over
  // that costs them a request. Not marked as shown elsewhere, so it comes up the next time they are on Home.
  const onHome = useRef(false)
  onHome.current = usePathname() === '/home'
  const checking = useRef(false)

  async function check(trigger: 'online' | 'foreground'): Promise<void> {
    if (checking.current) return // going online and the app returning to the front can land together
    checking.current = true
    try {
      const exempt = overlay.health()?.batteryOptimizationsIgnored ?? null
      const cur = { now: Date.now(), appVersion: Constants.expoConfig?.version ?? '', androidBuild: Device.osBuildId ?? '', exempt }
      const last = parsePromptState(await AsyncStorage.getItem(KEY))
      const lost = lostBatteryExemption(last, cur)
      const due = trigger === 'online' ? shouldShowKeepRunning(last, cur) : lost
      if (!due) {
        // Keep the last seen switch up to date so a later flip is measured against it.
        if (last && exempt !== null && last.exempt !== exempt) await AsyncStorage.setItem(KEY, JSON.stringify({ ...last, exempt }))
        return
      }
      // Never over a trip in progress (an app restart mid-ride resumes online too). Not marked as shown, so it comes up at the next chance.
      if (useDriverSessionStore.getState().activeRide || !onHome.current) return
      await AsyncStorage.setItem(KEY, JSON.stringify({ at: cur.now, appVersion: cur.appVersion, androidBuild: cur.androidBuild, exempt }))
      router.push(lost ? '/keep-running?reason=battery' : '/keep-running')
    } catch {
      // skipped: the guide is still in Profile
    } finally {
      checking.current = false
    }
  }

  useEffect(() => {
    const cameOnline = isOnline && !wasOnline.current
    wasOnline.current = isOnline
    if (cameOnline) void check('online')
    // eslint-disable-next-line react-hooks/exhaustive-deps -- check only reads stable modules and the store
  }, [isOnline])

  useEffect(() => {
    if (!isOnline) return
    const sub = AppState.addEventListener('change', (state) => { if (state === 'active') void check('foreground') })
    return () => sub.remove()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- as above
  }, [isOnline])
}
