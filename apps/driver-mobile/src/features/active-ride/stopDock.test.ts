import { describe, expect, it } from 'vitest'
import { dockView, formatDistance, formatWait, type DockInput } from './stopDock'

// Value: protects=the wording and the state of the stop row a driver reads at a glance (which stop, reached, wait, failed, arrived at the end);
// fails_when=a state shows the wrong title, offers the wrong action (slide, retry, exit) or the row appears with nothing to show;
// seam=none (pure); no_claim=how the row looks or moves (checked on the phone).
const base: DockInput = {
  phase: 'driving', meterWait: true, ordinal: 1, total: 2, address: 'Cuttack bus stand',
  hasPendingStop: true, hasNextStop: true, destination: 'drop',
}
const view = (over: Partial<DockInput> = {}) => dockView({ ...base, ...over })

describe('dockView', () => {
  it('driving to a stop: which stop, where, and the distance', () => {
    expect(view()).toEqual({
      visible: true, chip: { kind: 'count', n: 1 }, tone: 'neutral', title: 'Stop 1 of 2', subtitle: 'Cuttack bus stand',
      showDistance: true, showWait: false, slide: null, action: null,
    })
  })
  it('is hidden while driving when no stop is pending', () => {
    expect(view({ hasPendingStop: false }).visible).toBe(false)
  })
  it('falls back to "Next stop" when the stop has no address', () => {
    expect(view({ address: null }).subtitle).toBe('Next stop')
  })
  it('arrived on a one-way ride: the wait is running and the slide continues the trip', () => {
    expect(view({ phase: 'arrived' })).toMatchObject({
      title: 'Reached Stop 1', subtitle: 'Wait is billed from arrival', showWait: true, showDistance: false, tone: 'success',
      chip: { kind: 'tick' }, slide: { label: 'Slide to continue trip', doneLabel: 'Continuing' }, action: null,
    })
  })
  it('reached on a ride with no wait: confirms and says it is continuing, with no slide', () => {
    expect(view({ phase: 'reached', meterWait: false })).toMatchObject({ title: 'Reached Stop 1 · continuing', showWait: false, slide: null, chip: { kind: 'tick' } })
    expect(view({ phase: 'reached', meterWait: false, hasNextStop: false }).title).toBe('Reached Stop 1')
  })
  it('resuming names where it is heading', () => {
    expect(view({ phase: 'resuming' }).title).toBe('Continuing to Stop 2')
    expect(view({ phase: 'resuming', hasNextStop: false }).title).toBe('Continuing to the drop')
  })
  it('a failed save says so and offers Retry only', () => {
    expect(view({ phase: 'error' })).toMatchObject({
      title: "Couldn't save this stop", subtitle: 'Stop 1 of 2', action: 'retry', chip: { kind: 'alert' }, tone: 'error',
      slide: null, showWait: false, showDistance: false,
    })
  })
  it('reaching the final destination acknowledges and offers Exit', () => {
    expect(view({ phase: 'destination' })).toMatchObject({ title: 'Reached the drop', subtitle: 'Your ride steps are next', action: 'exit', chip: { kind: 'tick' }, slide: null })
    expect(view({ phase: 'destination', destination: 'pickup' }).title).toBe('Reached the pickup')
  })
  it('stays visible at the destination even with no pending stop', () => {
    expect(view({ phase: 'destination', hasPendingStop: false }).visible).toBe(true)
  })
})

describe('formatDistance', () => {
  it('formats metres and kilometres', () => {
    expect(formatDistance(null)).toBe('')
    expect(formatDistance(450)).toBe('450 m')
    expect(formatDistance(444)).toBe('440 m')
    expect(formatDistance(3200)).toBe('3.2 km')
    expect(formatDistance(999)).toBe('1000 m')
  })
})

describe('formatWait', () => {
  it('formats minutes and seconds and clamps a negative', () => {
    expect(formatWait(0)).toBe('0:00')
    expect(formatWait(75)).toBe('1:15')
    expect(formatWait(-5)).toBe('0:00')
  })
})
