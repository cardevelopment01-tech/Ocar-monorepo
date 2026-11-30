import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PING_ERROR_CODES } from '@/modules/rides/ping.service'

// The driver app's Kotlin pinger maps these codes (modules/ocar-tracking/fixtures/ping-codes.json). Renaming or adding one here without
// updating that file, and the Kotlin OutcomeMapper, would make the native client misread an error, so the lists must match exactly.
describe('ping error codes', () => {
  it('match the shared fixture the native client is tested against', () => {
    const fixture = JSON.parse(
      readFileSync(join(__dirname, '../../../../apps/driver-mobile/modules/ocar-tracking/fixtures/ping-codes.json'), 'utf8'),
    ) as { codes: string[] }
    expect([...PING_ERROR_CODES].sort()).toEqual([...fixture.codes].sort())
  })
})
