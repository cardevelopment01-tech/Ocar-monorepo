import { describe, expect, it, vi } from 'vitest'
import { startRing, type RingPlayer } from './ring'

// Value: protects=a ride request that ends while the driver is in another app never rings again when they come back; fails_when=the ring
// is only paused (not released) when the request ends, which leaves expo-audio free to resume the looping player on its own;
// why_new=drivers reported the ring playing non-stop with no request on screen (reproduced on an emulator: Home while ringing, rider
// cancels, reopen the app); seam=the ring's start/stop; no_claim=expo-audio's own lifecycle (verified on the emulator, not here).
function fakePlayer(): RingPlayer & { calls: string[] } {
  const calls: string[] = []
  return {
    calls, loop: false, volume: 0,
    play: vi.fn(() => { calls.push('play') }),
    pause: vi.fn(() => { calls.push('pause') }),
    remove: vi.fn(() => { calls.push('remove') }),
  }
}

describe('ride request ring', () => {
  it('starts a new looping player at full gain', () => {
    const p = fakePlayer()
    startRing(() => p)
    expect(p.loop).toBe(true)
    expect(p.volume).toBe(1)
    expect(p.calls).toEqual(['play'])
  })

  it('releases the player when the request ends, so nothing can resume it later', () => {
    const p = fakePlayer()
    startRing(() => p).stop()
    expect(p.calls).toEqual(['play', 'pause', 'remove'])
  })

  it('ends only once, and a player already released natively does not throw', () => {
    const p = fakePlayer()
    p.pause = () => { throw new Error('Cannot use shared object that was already released') }
    p.remove = vi.fn(() => { throw new Error('Cannot use shared object that was already released') })
    const ring = startRing(() => p)
    expect(() => { ring.stop(); ring.stop() }).not.toThrow()
    expect(p.remove).toHaveBeenCalledTimes(1)
  })

  it('gives every request its own player', () => {
    const create = vi.fn(fakePlayer)
    startRing(create).stop()
    startRing(create)
    expect(create).toHaveBeenCalledTimes(2)
  })
})
