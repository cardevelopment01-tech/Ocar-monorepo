import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { shouldSendLivePosition } from './locationPolicy'

// The Kotlin pinger (modules/ocar-tracking) runs the same cases from the same file, so the two copies of the rule cannot drift.
const fixture = JSON.parse(
  readFileSync(join(__dirname, '../../../modules/ocar-tracking/fixtures/acceptance.json'), 'utf8'),
) as { cases: Array<{ name: string; accuracyM: number | null; msSinceLastLive: number; hasActiveRide: boolean; send: boolean }> }

describe('shared acceptance fixture', () => {
  it('has cases', () => { expect(fixture.cases.length).toBeGreaterThan(5) })
  it.each(fixture.cases)('$name', (c) => {
    expect(shouldSendLivePosition(c.accuracyM, c.msSinceLastLive, c.hasActiveRide)).toBe(c.send)
  })
})
