import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createTrackingWatchdog, type WatchdogDeps } from './trackingWatchdog'
import { REARM_MIN_GAP_MS, SILENT_AFTER_IDLE_MS, WATCHDOG_TICK_MS } from './trackingWatchPolicy'

// Value: protects=a task that goes quiet while the driver is online and the app is on screen is restarted a bounded number of times, a
// foreground watcher feeds the map meanwhile and stops when the task delivers, and every outcome is reported with the reason; a failing
// restart, a failing watcher or a throwing report never breaks the app; fails_when=the loop restarts without spacing or cap, leaves the watcher
// running after recovery or stop, or lets an error escape; why_new=the 2 Dec ride where nothing noticed 30 minutes of silence; seam=none (every
// effect is a fake); no_claim=that the real library recovers (device test).

function setup(over: Partial<WatchdogDeps> = {}) {
  const state = { now: 1_000_000, online: true, foreground: true, onRide: false, since: 1_000_000, lastFix: null as number | null }
  const stopWatcher = vi.fn()
  const deps: WatchdogDeps = {
    now: () => state.now,
    online: () => state.online,
    foreground: () => state.foreground,
    onRide: () => state.onRide,
    sinceMs: () => state.since,
    lastTaskFixAt: () => state.lastFix,
    rearm: vi.fn(async () => undefined),
    startFallback: vi.fn(async () => stopWatcher),
    lastStartError: () => null,
    report: vi.fn(),
    ...over,
  }
  const dog = createTrackingWatchdog(deps)
  return { state, deps, dog, stopWatcher }
}

describe('createTrackingWatchdog', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('does nothing while the task is within its window', async () => {
    const { state, deps, dog } = setup()
    state.now += SILENT_AFTER_IDLE_MS - 1
    await dog.tick()
    expect(deps.rearm).not.toHaveBeenCalled()
    expect(deps.startFallback).not.toHaveBeenCalled()
  })

  it('re-arms and starts the fallback once the task has been silent past its window, and reports both', async () => {
    const { state, deps, dog } = setup()
    state.now += SILENT_AFTER_IDLE_MS
    await dog.tick()
    expect(deps.rearm).toHaveBeenCalledTimes(1)
    expect(deps.startFallback).toHaveBeenCalledTimes(1)
    expect(deps.report).toHaveBeenCalledWith(expect.objectContaining({ watchdog: 'rearm_ok', attempt: 1 }))
    expect(deps.report).toHaveBeenCalledWith(expect.objectContaining({ watchdog: 'fallback_on' }))
  })

  it('does not start a second watcher on the next tick', async () => {
    const { state, deps, dog } = setup()
    state.now += SILENT_AFTER_IDLE_MS
    await dog.tick()
    state.now += WATCHDOG_TICK_MS
    await dog.tick()
    expect(deps.startFallback).toHaveBeenCalledTimes(1)
  })

  it('spaces re-arms at least a minute apart and stops after three', async () => {
    const { state, deps, dog } = setup()
    state.now += SILENT_AFTER_IDLE_MS
    await dog.tick() // 1
    state.now += REARM_MIN_GAP_MS - 1
    await dog.tick() // too soon
    expect(deps.rearm).toHaveBeenCalledTimes(1)
    state.now += 1
    await dog.tick() // 2
    state.now += REARM_MIN_GAP_MS
    await dog.tick() // 3
    state.now += REARM_MIN_GAP_MS
    await dog.tick() // capped
    expect(deps.rearm).toHaveBeenCalledTimes(3)
  })

  it('stops the watcher and gives the re-arm budget back when the task delivers again', async () => {
    const { state, deps, dog, stopWatcher } = setup()
    state.now += SILENT_AFTER_IDLE_MS
    await dog.tick()
    state.lastFix = state.now // the task is back
    state.now += WATCHDOG_TICK_MS
    await dog.tick()
    expect(stopWatcher).toHaveBeenCalledTimes(1)
    // quiet again: it may re-arm again
    state.now += SILENT_AFTER_IDLE_MS + WATCHDOG_TICK_MS
    await dog.tick()
    expect(deps.rearm).toHaveBeenCalledTimes(2)
    expect(deps.startFallback).toHaveBeenCalledTimes(2)
  })

  it('does nothing while the app is in the background, and stops the watcher when the app leaves the screen', async () => {
    const { state, deps, dog, stopWatcher } = setup()
    state.now += SILENT_AFTER_IDLE_MS
    await dog.tick()
    state.foreground = false
    state.now += WATCHDOG_TICK_MS
    await dog.tick()
    expect(stopWatcher).toHaveBeenCalledTimes(1)
    expect(deps.rearm).toHaveBeenCalledTimes(1)
  })

  it('does nothing when the driver is offline', async () => {
    const { state, deps, dog } = setup()
    state.online = false
    state.now += 10 * SILENT_AFTER_IDLE_MS
    await dog.tick()
    expect(deps.rearm).not.toHaveBeenCalled()
    expect(deps.startFallback).not.toHaveBeenCalled()
  })

  it('reports a failed re-arm with its reason and still starts the fallback', async () => {
    const { state, deps, dog } = setup({ rearm: vi.fn(async () => { throw new Error('refused') }), lastStartError: () => 'ERR_X: Foreground service cannot be started' })
    state.now += SILENT_AFTER_IDLE_MS
    await dog.tick()
    expect(deps.report).toHaveBeenCalledWith(expect.objectContaining({ watchdog: 'rearm_failed', startError: 'ERR_X: Foreground service cannot be started' }))
    expect(deps.startFallback).toHaveBeenCalledTimes(1)
  })

  it('copes with a watcher that cannot start, and tries again on a later tick', async () => {
    const { state, deps, dog } = setup({ startFallback: vi.fn(async () => null) })
    state.now += SILENT_AFTER_IDLE_MS
    await dog.tick()
    expect(deps.report).not.toHaveBeenCalledWith(expect.objectContaining({ watchdog: 'fallback_on' }))
    state.now += WATCHDOG_TICK_MS
    await dog.tick()
    expect(deps.startFallback).toHaveBeenCalledTimes(2)
  })

  it('never lets an error escape a tick', async () => {
    const { state, dog } = setup({ startFallback: vi.fn(async () => { throw new Error('boom') }), report: vi.fn(() => { throw new Error('report broke') }) })
    state.now += SILENT_AFTER_IDLE_MS
    await expect(dog.tick()).resolves.toBeUndefined()
  })

  it('runs on its own timer after start(), and stop() ends the timer and the watcher', async () => {
    const { state, deps, dog, stopWatcher } = setup()
    dog.start()
    state.now += SILENT_AFTER_IDLE_MS
    await vi.advanceTimersByTimeAsync(WATCHDOG_TICK_MS)
    expect(deps.rearm).toHaveBeenCalledTimes(1)
    dog.stop()
    expect(stopWatcher).toHaveBeenCalledTimes(1)
    state.now += 10 * REARM_MIN_GAP_MS
    await vi.advanceTimersByTimeAsync(5 * WATCHDOG_TICK_MS)
    expect(deps.rearm).toHaveBeenCalledTimes(1)
  })
})
