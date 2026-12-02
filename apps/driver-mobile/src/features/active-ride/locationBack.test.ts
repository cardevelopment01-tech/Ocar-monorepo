import { describe, it, expect } from 'vitest'
import { BACK_AFTER_STALE_MS, shouldAnnounceBack } from './locationBack'

describe('shouldAnnounceBack', () => {
  it('announces after a real gap', () => expect(shouldAnnounceBack(1_000, 1_000 + BACK_AFTER_STALE_MS)).toBe(true))
  it('stays quiet for a short wobble', () => expect(shouldAnnounceBack(1_000, 1_000 + BACK_AFTER_STALE_MS - 1)).toBe(false))
  it('stays quiet when it was never stale', () => expect(shouldAnnounceBack(null, 99_999)).toBe(false))
})
