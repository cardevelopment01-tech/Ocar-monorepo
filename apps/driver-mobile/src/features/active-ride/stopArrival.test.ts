import { beforeEach, describe, expect, it, vi } from 'vitest'
import { confirmContinue, resolveArrival, retryStep, type ArrivalDeps } from './stopArrival'

// Value: protects=what happens when the driver reaches a stop or the end: the right server call, guidance paused or resumed at the right time, a failed
// save reported instead of swallowed, and no restart of guidance on a screen that is gone; fails_when=a one-way arrival skips the wait stamp, a round
// trip stamps a wait, guidance resumes after a failed save or on a dead screen, or the final destination touches the ride;
// seam=fake deps for the two server calls and the two guidance calls; no_claim=the real navigation SDK or the network (device test).
let deps: ArrivalDeps
let calls: string[]
beforeEach(() => {
  calls = []
  deps = {
    markArrived: vi.fn(async (s: number) => { calls.push(`arrived:${s}`) }),
    markReached: vi.fn(async (s: number) => { calls.push(`reached:${s}`) }),
    pauseGuidance: vi.fn(async () => { calls.push('pause') }),
    resumeGuidance: vi.fn(async () => { calls.push('resume') }),
    isCancelled: vi.fn(() => false),
  }
})
const input = (over: Partial<{ isFinalDestination: boolean; stopSeq: number | null; meterWait: boolean }> = {}) =>
  ({ isFinalDestination: false, stopSeq: 3 as number | null, meterWait: true, ...over })

describe('resolveArrival', () => {
  it('the final destination touches nothing: the dock acknowledges and the ride steps stay on the stage sheet', async () => {
    expect(await resolveArrival(input({ isFinalDestination: true }), deps)).toEqual({ kind: 'destination' })
    expect(calls).toEqual([])
  })
  it('an arrival with no stop in hand resumes guidance and is ignored', async () => {
    expect(await resolveArrival(input({ stopSeq: null }), deps)).toEqual({ kind: 'ignored' })
    expect(calls).toEqual(['resume'])
  })
  it('one-way: stamps the arrival, then pauses guidance, and waits for the slide', async () => {
    expect(await resolveArrival(input(), deps)).toEqual({ kind: 'waiting', seq: 3 })
    expect(calls).toEqual(['arrived:3', 'pause'])
  })
  it('one-way, arrival not saved: still pauses guidance and reports the failed step', async () => {
    deps.markArrived = vi.fn(async () => { calls.push('arrived:fail'); throw new Error('net') })
    expect(await resolveArrival(input(), deps)).toEqual({ kind: 'save-failed', seq: 3, step: 'arrive' })
    expect(calls).toEqual(['arrived:fail', 'pause'])
  })
  it('a ride with no wait: marks the stop reached, then resumes guidance, never stamping a wait', async () => {
    expect(await resolveArrival(input({ meterWait: false }), deps)).toEqual({ kind: 'reached', seq: 3 })
    expect(calls).toEqual(['reached:3', 'resume'])
  })
  it('a ride with no wait, save fails: pauses instead of driving on, and reports it', async () => {
    deps.markReached = vi.fn(async () => { calls.push('reached:fail'); throw new Error('net') })
    expect(await resolveArrival(input({ meterWait: false }), deps)).toEqual({ kind: 'save-failed', seq: 3, step: 'reach' })
    expect(calls).toEqual(['reached:fail', 'pause'])
  })
  it('does not resume guidance when the screen is gone by the time the save returns', async () => {
    deps.isCancelled = vi.fn(() => true)
    expect(await resolveArrival(input({ meterWait: false }), deps)).toEqual({ kind: 'reached', seq: 3 })
    expect(calls).toEqual(['reached:3'])
  })
})

describe('confirmContinue (the slide)', () => {
  it('marks the stop reached, then resumes guidance', async () => {
    expect(await confirmContinue(3, deps)).toEqual({ kind: 'reached', seq: 3 })
    expect(calls).toEqual(['reached:3', 'resume'])
  })
  it('a failed save is reported and guidance stays paused', async () => {
    deps.markReached = vi.fn(async () => { throw new Error('net') })
    expect(await confirmContinue(3, deps)).toEqual({ kind: 'save-failed', seq: 3, step: 'reach' })
    expect(calls).toEqual([])
  })
  it('does not resume on a screen that is gone', async () => {
    deps.isCancelled = vi.fn(() => true)
    await confirmContinue(3, deps)
    expect(calls).toEqual(['reached:3'])
  })
})

describe('retryStep', () => {
  it('retrying the arrival stamps it again and does not pause a second time', async () => {
    expect(await retryStep('arrive', 3, deps)).toEqual({ kind: 'waiting', seq: 3 })
    expect(calls).toEqual(['arrived:3'])
  })
  it('a failed retry of the arrival is reported again', async () => {
    deps.markArrived = vi.fn(async () => { throw new Error('net') })
    expect(await retryStep('arrive', 3, deps)).toEqual({ kind: 'save-failed', seq: 3, step: 'arrive' })
  })
  it('retrying the reach is the same as the slide', async () => {
    expect(await retryStep('reach', 3, deps)).toEqual({ kind: 'reached', seq: 3 })
    expect(calls).toEqual(['reached:3', 'resume'])
  })
})
