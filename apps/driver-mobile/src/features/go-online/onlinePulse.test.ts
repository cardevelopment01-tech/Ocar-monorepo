import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// Home is where a driver sits while waiting for a ride. An animation that never ends there redraws the screen (map included)
// on every frame for the whole wait, which heated drivers' phones. Components are not rendered in these tests, so this reads
// the source: the Online ring must repeat a fixed number of times, never forever (-1).
const source = readFileSync(path.join(__dirname, 'components/OnlineToggle.tsx'), 'utf8')

describe('the Online button pulse', () => {
  it('never repeats forever', () => {
    expect(source).not.toMatch(/\),\s*-1\s*[,)]/)
  })
  it('repeats a small fixed number of times', () => {
    const count = Number(source.match(/const PULSE_COUNT = (\d+)/)?.[1])
    expect(count).toBeGreaterThan(0)
    expect(count).toBeLessThanOrEqual(5)
    expect(source).toMatch(/withRepeat\([\s\S]*?PULSE_COUNT/)
  })
})
