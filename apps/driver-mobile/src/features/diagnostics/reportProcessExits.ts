import AsyncStorage from '@react-native-async-storage/async-storage'
import Constants from 'expo-constants'
import { overlay } from '@/services/overlay'
import { api } from '@/services/api'
import { buildExitPayload, newestExitAt } from './exitReport'

const KEY = 'ocar_exit_reported_at'
let done = false

/** Once per app start: tell the server why Android last ended the app (see exitReport.ts). Best effort; a failure is retried at the next start. */
export async function reportProcessExits(): Promise<void> {
  if (done) return
  done = true
  try {
    const last = Number((await AsyncStorage.getItem(KEY)) ?? 0) || 0
    const payload = buildExitPayload(overlay.exitReport(10), last, Constants.expoConfig?.version ?? '')
    if (!payload) return
    await api.post('/api/v1/drivers/me/diagnostics/exits', payload)
    await AsyncStorage.setItem(KEY, String(newestExitAt(payload)))
  } catch {
    // Diagnostics must never disturb the driver.
  }
}
