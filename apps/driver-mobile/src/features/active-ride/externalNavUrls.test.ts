import { describe, it, expect, vi } from 'vitest'
import { externalNavUrls, openFirst } from './externalNavUrls'

describe('external navigation', () => {
  it('uses the android native scheme first, then the web link', () => {
    const [native, web] = externalNavUrls(20.3, 85.8, 'android')
    expect(native).toBe('google.navigation:q=20.3,85.8&mode=d')
    expect(web).toContain('destination=20.3,85.8')
  })

  it('stops at the first url that opens', async () => {
    const open = vi.fn().mockResolvedValue(undefined)
    expect(await openFirst(['a', 'b'], open)).toBe(true)
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('falls back to the next url when the first throws', async () => {
    const open = vi.fn().mockRejectedValueOnce(new Error('no handler')).mockResolvedValueOnce(undefined)
    expect(await openFirst(['a', 'b'], open)).toBe(true)
    expect(open).toHaveBeenLastCalledWith('b')
  })

  it('resolves false instead of throwing when nothing opens', async () => {
    expect(await openFirst(['a', 'b'], vi.fn().mockRejectedValue(new Error('x')))).toBe(false)
  })
})
