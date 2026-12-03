import { describe, it, expect } from 'vitest'
import { BACK_AFTER_GAP_MS, MOVING_MPS, shouldAnnounceBack } from './locationBack'

describe('shouldAnnounceBack', () => {
  const moving = MOVING_MPS + 1
  it('announces after a real gap when the driver was moving', () => expect(shouldAnnounceBack(1_000, 1_000 + BACK_AFTER_GAP_MS, moving)).toBe(true))
  it('stays quiet when the driver was standing still (no fixes is normal on a ride)', () => expect(shouldAnnounceBack(1_000, 1_000 + BACK_AFTER_GAP_MS, 0)).toBe(false))
  it('stays quiet when the speed was unknown', () => expect(shouldAnnounceBack(1_000, 1_000 + BACK_AFTER_GAP_MS, undefined)).toBe(false))
  it('stays quiet for a short wobble', () => expect(shouldAnnounceBack(1_000, 1_000 + BACK_AFTER_GAP_MS - 1, moving)).toBe(false))
  it('stays quiet for the very first fix (a slow first lock is not "live again")', () => expect(shouldAnnounceBack(null, 99_999, moving)).toBe(false))
  it('stays quiet when either time is unknown', () => expect(shouldAnnounceBack(5, null, moving)).toBe(false))
})
