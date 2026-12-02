import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createTrackingWatchdog, type WatchdogDeps } from './trackingWatchdog'
import { FALLBACK_SILENT_AFTER_MS, REARM_MIN_GAP_MS, RIDE_REARM_WITHOUT_MOVEMENT_MS, SILENT_AFTER_IDLE_MS, SILENT_AFTER_RIDE_MS, WATCHDOG_TICK_MS } from './trackingWatchPolicy'

// Value: protects=a task that goes quiet while the driver is online and the app is on screen is restarted a bounded number of times, a
// foreground watcher feeds the map meanwhile and stops when the task delivers, and every outcome is reported with the reason; a failing
// restart, a failing watcher or a throwing report never breaks the app; fails_when=the loop restarts without spacing or cap, leaves the watcher
// running after recovery or stop, or lets an error escape; why_new=the 2 Dec ride where nothing noticed 30 minutes of silence; seam=none (every
// effect is a fake); no_claim=that the real library recovers (device test).

function setup(over: Partial<WatchdogDeps> = {}) {
  const state = { now: 1_000_000, online: true, foreground: true, onRide: false, since: 1_000_000, lastFix: null as number | null, lastWatch: null as number | null }
  const stopWatcher = vi.fn()
  const deps: WatchdogDeps = {
    now: () => state.now,
    online: () => state.online,
    foreground: () => state.foreground,
    onRide: () => state.onRide,
    sinceMs: () => state.since,
    lastTaskFixAt: () => state.lastFix,
    lastWatchFixAt: () => state.lastWatch,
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
    expect(deps.startFallback).toHaveBeenCalledWith(false)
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

  it('stop() while the watcher is still starting removes it as soon as it resolves, and reports nothing', async () => {
    let resolveStart: (stop: (() => void) | null) => void = () => undefined
    let startInFlight: () => void = () => undefined
    const startedCalled = new Promise<void>((r) => { startInFlight = r })
    const stopWatcher = vi.fn()
    const { state, deps, dog } = setup({
      startFallback: vi.fn(() => { startInFlight(); return new Promise<(() => void) | null>((r) => { resolveStart = r }) }),
    })
    state.now += SILENT_AFTER_IDLE_MS
    const pass = dog.tick()
    await startedCalled // the watcher is now starting
    dog.stop() // the driver went offline or the hook re-ran while the watcher was starting
    resolveStart(stopWatcher)
    await pass
    expect(stopWatcher).toHaveBeenCalledTimes(1)
    expect(deps.report).not.toHaveBeenCalledWith(expect.objectContaining({ watchdog: 'fallback_on' }))
  })

  it('stop() while a re-arm is in flight reports nothing afterwards', async () => {
    let finishRearm: () => void = () => undefined
    const { state, deps, dog } = setup({ rearm: vi.fn(() => new Promise<void>((r) => { finishRearm = r })) })
    state.now += SILENT_AFTER_IDLE_MS
    const pass = dog.tick()
    await Promise.resolve()
    dog.stop()
    finishRearm()
    await pass
    expect(deps.report).not.toHaveBeenCalled()
    expect(deps.startFallback).not.toHaveBeenCalled()
  })

  it('does not refund the re-arm budget just because the app came to the front again', async () => {
    const { state, deps, dog } = setup()
    for (let i = 0; i < 3; i++) { state.now += i === 0 ? SILENT_AFTER_IDLE_MS : REARM_MIN_GAP_MS; await dog.tick() }
    expect(deps.rearm).toHaveBeenCalledTimes(3)
    state.since = state.now // the driver switches away and back: the clock restarts, the task is still dead
    await dog.tick()
    state.now += SILENT_AFTER_IDLE_MS + REARM_MIN_GAP_MS
    await dog.tick()
    expect(deps.rearm).toHaveBeenCalledTimes(3) // still capped
  })

  it('in a ride, a quiet task alone starts the fallback but does not restart the task; movement does', async () => {
    const { state, deps, dog } = setup()
    state.onRide = true
    state.now += SILENT_AFTER_RIDE_MS
    await dog.tick() // maybe a car stopped at a light
    expect(deps.startFallback).toHaveBeenCalledWith(true) // with the ride's distance filter
    expect(deps.rearm).not.toHaveBeenCalled()
    state.lastWatch = state.now + 1_000 // the watcher saw the phone move while the task stayed quiet
    state.now += 2_000
    await dog.tick()
    expect(deps.rearm).toHaveBeenCalledTimes(1)
  })

  it('in a ride, a very long silence restarts the task even without movement', async () => {
    const { state, deps, dog } = setup()
    state.onRide = true
    state.now += RIDE_REARM_WITHOUT_MOVEMENT_MS
    await dog.tick()
    expect(deps.rearm).toHaveBeenCalledTimes(1)
  })

  it('reports a silent fallback once when an idle watcher delivers nothing', async () => {
    const { state, deps, dog } = setup()
    state.now += SILENT_AFTER_IDLE_MS
    await dog.tick() // fallback_on
    state.now += FALLBACK_SILENT_AFTER_MS
    await dog.tick()
    state.now += WATCHDOG_TICK_MS
    await dog.tick()
    const silent = vi.mocked(deps.report).mock.calls.filter((c) => c[0]['watchdog'] === 'fallback_silent')
    expect(silent).toHaveLength(1)
  })

  it('does not report a silent fallback while the watcher delivers', async () => {
    const { state, deps, dog } = setup()
    state.now += SILENT_AFTER_IDLE_MS
    await dog.tick()
    state.now += FALLBACK_SILENT_AFTER_MS
    state.lastWatch = state.now - 3_000
    await dog.tick()
    expect(deps.report).not.toHaveBeenCalledWith(expect.objectContaining({ watchdog: 'fallback_silent' }))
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
