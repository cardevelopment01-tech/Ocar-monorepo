// What the guided map does when Google reports an arrival, kept apart from React and the navigation SDK so it can be tested. The component
// maps the outcome to the stop row and to its own timers. Server calls and guidance calls are injected.
//
// A failed save pauses guidance until the driver taps Retry or "Close guidance" (before, the map kept guiding and the stop stayed pending
// with nothing said). ponytail: revisit if drivers report being held at a stop by a flaky network.

export type ArrivalDeps = {
  markArrived: (seq: number) => Promise<void>
  markReached: (seq: number) => Promise<void>
  /** stopGuidance. Must already swallow its own errors. */
  pauseGuidance: () => Promise<void>
  /** continueToNextDestination, then startGuidance. Must already swallow its own errors. */
  resumeGuidance: () => Promise<void>
  /** True once the screen was closed, unmounted or re-initialised: guidance must not be restarted then. */
  isCancelled: () => boolean
}

export type ArrivalOutcome =
  | { kind: 'destination' }
  | { kind: 'waiting'; seq: number }
  | { kind: 'reached'; seq: number }
  | { kind: 'save-failed'; seq: number; step: 'arrive' | 'reach' }
  | { kind: 'ignored' }

async function attempt(call: () => Promise<void>): Promise<boolean> {
  try {
    await call()
    return true
  } catch {
    return false
  }
}

export async function resolveArrival(
  input: { isFinalDestination: boolean; stopSeq: number | null; meterWait: boolean },
  deps: ArrivalDeps,
): Promise<ArrivalOutcome> {
  // The ride's own steps (arrived slide, then the code) stay on the stage sheet: nothing is sent from the map for the end of the leg.
  if (input.isFinalDestination) return { kind: 'destination' }
  const seq = input.stopSeq
  if (seq === null) {
    await deps.resumeGuidance()
    return { kind: 'ignored' }
  }
  if (input.meterWait) {
    // One-way: the wait is billed from arrival, so stamp it, then hold here until the driver slides to continue.
    const ok = await attempt(() => deps.markArrived(seq))
    await deps.pauseGuidance()
    return ok ? { kind: 'waiting', seq } : { kind: 'save-failed', seq, step: 'arrive' }
  }
  if (!(await attempt(() => deps.markReached(seq)))) {
    await deps.pauseGuidance()
    return { kind: 'save-failed', seq, step: 'reach' }
  }
  if (!deps.isCancelled()) await deps.resumeGuidance()
  return { kind: 'reached', seq }
}

/** The slide at a billed stop: mark it reached, then carry on to the next destination. */
export async function confirmContinue(seq: number, deps: ArrivalDeps): Promise<ArrivalOutcome> {
  if (!(await attempt(() => deps.markReached(seq)))) return { kind: 'save-failed', seq, step: 'reach' }
  if (!deps.isCancelled()) await deps.resumeGuidance()
  return { kind: 'reached', seq }
}

export async function retryStep(step: 'arrive' | 'reach', seq: number, deps: ArrivalDeps): Promise<ArrivalOutcome> {
  if (step === 'reach') return confirmContinue(seq, deps)
  // Guidance is already paused from the first attempt.
  return (await attempt(() => deps.markArrived(seq))) ? { kind: 'waiting', seq } : { kind: 'save-failed', seq, step: 'arrive' }
}
