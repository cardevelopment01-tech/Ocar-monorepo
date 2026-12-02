import { describe, it, expect } from 'vitest'
import { BACK_AFTER_GAP_MS, shouldAnnounceBack } from './locationBack'

describe('shouldAnnounceBack', () => {
  it('announces after a real gap between fixes', () => expect(shouldAnnounceBack(1_000, 1_000 + BACK_AFTER_GAP_MS)).toBe(true))
  it('stays quiet for a short wobble', () => expect(shouldAnnounceBack(1_000, 1_000 + BACK_AFTER_GAP_MS - 1)).toBe(false))
  it('stays quiet for the very first fix (a slow first lock is not "live again")', () => expect(shouldAnnounceBack(null, 99_999)).toBe(false))
  it('stays quiet when either time is unknown', () => expect(shouldAnnounceBack(5, null)).toBe(false))
})
