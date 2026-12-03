import { useEffect } from 'react'
import { AppState } from 'react-native'
import { useAlertPrefsStore } from '@/store/useAlertPrefsStore'
import { warmUpSpeech } from './speech'

// At app start, as soon as the driver's settings are loaded and the voice is on, and again each time the app comes to the front: the phone's speech
// engine unloads itself after a quiet spell, so one warm-up at launch is long gone by the time a driver who waited an hour gets a request.
export function useWarmSpeech(): void {
  const ready = useAlertPrefsStore((s) => s.hasHydrated)
  const voiceEnabled = useAlertPrefsStore((s) => s.voiceEnabled)
  useEffect(() => {
    if (!ready || !voiceEnabled) return
    warmUpSpeech()
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') warmUpSpeech()
    })
    return () => sub.remove()
  }, [ready, voiceEnabled])
}
