import { useEffect, useRef } from 'react'
import { Vibration } from 'react-native'
import { createAudioPlayer, setAudioModeAsync, type AudioPlayer } from 'expo-audio'
import { getSpeech, hasVoiceFor } from './speech'
import { startRing, type RingPlayer } from './ring'
import rideAlertSoundAsset from '../../../assets/sounds/ride-request.wav'
import { useAlertPrefsStore } from '@/store/useAlertPrefsStore'
import { buildAnnouncementSegments, SPEECH_LOCALE, SPEECH_RATE } from './buildAnnouncement'
import { runAnnouncement } from './runAnnouncement'
import { useAnnouncementStore } from '@/store/useAnnouncementStore'
import { stopTestAlert } from './testAlert'
import type { RideRequestPayload } from './types'

function safePause(player: RingPlayer) {
  try {
    player.pause()
  } catch {
    // Player already released natively -- nothing left to pause.
  }
}

// The ring from the top again (after the voice has finished, or was stopped because it was not helping).
function restartRing(player: AudioPlayer) {
  player.seekTo(0).catch(() => {})
  player.play()
}

// Same asset + same repeating-loop behavior as the web driver app's
// lib/rideSound.ts (playRideSound/stopRideSound) -- ported to expo-audio
// instead of reimplemented, per the plan's reuse-ladder correction.
const RIDE_ALERT_SOUND = rideAlertSoundAsset

// Uber-style pattern: buzz, pause, buzz, repeat -- not a single blip.
const VIBRATION_PATTERN = [0, 400, 200, 400]

let audioModeSet = false

// Must run once before the first play() -- without it, iOS silences the alert
// entirely when the phone's hardware silent switch is on, which defeats the
// entire point of a "must not miss it" ride-request alarm (outside review's
// highest-impact flagged risk).
// shouldPlayInBackground stays false: background playback needs Android's media-playback foreground service,
// which we no longer ship (Play makes every foreground service type a declared, reviewed item). A request that
// arrives while the app is backgrounded is announced by the push notification's own channel sound instead.
function ensureAudioMode() {
  if (audioModeSet) return
  audioModeSet = true
  setAudioModeAsync({ playsInSilentMode: true, interruptionMode: 'duckOthers', shouldPlayInBackground: false }).catch(() => {})
}

/** Plays a repeating alert tone + vibration while `active` is true, and reads `request` aloud once after the first ring
 *  (when the driver has voice on). Stops immediately when `active` flips to false. The ring and the voice are separate
 *  effects: a late change to the voice settings restarts only the voice, never the ring. */
export function useRideAlertSound(active: boolean, request?: RideRequestPayload | null): void {
  // The ring of the request on screen, if any. A new player per request, released when it ends: see startRing for why.
  const ringRef = useRef<AudioPlayer | null>(null)
  const voiceEnabled = useAlertPrefsStore((s) => s.voiceEnabled)
  const language = useAlertPrefsStore((s) => s.language)
  const prefsReady = useAlertPrefsStore((s) => s.hasHydrated)
  const rideId = request?.rideId
  const activeNow = useRef(active)
  activeNow.current = active

  // The ring and vibration: started on a new player when a request shows, released (not just paused) when it ends or the overlay
  // unmounts, so neither the alarm nor the vibration can outlive the request.
  useEffect(() => {
    if (!active) return
    ensureAudioMode()
    stopTestAlert() // a real request always wins over the Settings test
    const ring = startRing(() => createAudioPlayer(RIDE_ALERT_SOUND))
    const player = ring.player as AudioPlayer
    ringRef.current = player
    Vibration.vibrate(VIBRATION_PATTERN, true)
    return () => {
      if (ringRef.current === player) ringRef.current = null
      ring.stop()
      Vibration.cancel()
    }
  }, [active, rideId])

  // The voice: once per request, after the first ring (see runAnnouncement for the order of events and its timers).
  useEffect(() => {
    if (!active || !prefsReady || !voiceEnabled || !request) return
    const Speech = getSpeech() // null: no voice on this build; the ring carries on alone
    if (!Speech) return
    // A phone without a Hindi voice would read Devanagari with its English one. Find out now (the voice is only asked to speak after
    // the first ring), and read the request in English if there is none; an answer that has not come back by then changes nothing.
    let useEnglish = false
    if (language === 'hi') void hasVoiceFor('hi', Speech).then((ok) => { if (!ok) useEnglish = true })
    return runAnnouncement({
      speech: Speech,
      build: () => {
        const lang = useEnglish ? 'en' : language
        return { segments: buildAnnouncementSegments(request, lang), locale: SPEECH_LOCALE[lang], rate: SPEECH_RATE }
      },
      ring: {
        pause: () => { if (ringRef.current) safePause(ringRef.current) },
        resume: () => { if (ringRef.current) restartRing(ringRef.current) },
      },
      announcement: useAnnouncementStore.getState(),
      isActive: () => activeNow.current,
    })
    // `request` is intentionally keyed by rideId: a new request re-announces, a re-render of the same one does not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, rideId, voiceEnabled, language, prefsReady])
}
