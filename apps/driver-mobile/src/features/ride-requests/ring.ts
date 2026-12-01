/** The part of an expo-audio player the ride request ring uses. */
export type RingPlayer = {
  loop: boolean
  volume: number
  play: () => void
  pause: () => void
  remove: () => void
}

/**
 * Starts the looping ride request ring on a NEW player and returns the function that ends it for good.
 *
 * Ending it releases the player instead of only pausing it. expo-audio pauses every playing player itself when the app goes to the
 * background (or loses audio focus to a call) and plays it again when the app comes back, and a plain pause() from us does not cancel
 * that. A request that ended while the driver was away (taken by another driver, cancelled, timed out) therefore started ringing again,
 * looping, with no request on screen, the moment the driver came back. A released player is no longer one expo-audio can resume.
 */
export function startRing(create: () => RingPlayer): { player: RingPlayer; stop: () => void } {
  const player = create()
  player.loop = true
  player.volume = 1 // the player's own gain at full; the phone's volume is the driver's
  player.play()
  let stopped = false
  return {
    player,
    stop: () => {
      if (stopped) return
      stopped = true
      try { player.pause() } catch { /* already released natively */ }
      try { player.remove() } catch { /* already released natively */ }
    },
  }
}
