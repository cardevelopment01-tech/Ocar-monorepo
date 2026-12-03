// A driver whose location had stopped and then resumed is told so on the ride screen. Judged by the gap between two consecutive fixes, so it
// works whether or not the screen was open while the gap happened, and it needs a PREVIOUS fix: a slow first GPS lock is not "live again".
// 45 s: well past a tunnel or a red-light wobble, the same as the rider's "moving" staleness.
//
// Only when the driver was MOVING before the gap. During a ride the phone reports a fix only after 5 m of movement, so a driver who is simply
// standing still (waiting at the pickup, a long red light, a break) goes quiet for minutes while everything is fine; telling them "location is
// live again" when they move off would be wrong. A moving driver who goes silent is the case worth announcing.
export const BACK_AFTER_GAP_MS = 45_000
/** About 5.4 km/h, a brisk walk: below this the driver counts as standing still. */
export const MOVING_MPS = 1.5

export function shouldAnnounceBack(prevFixAt: number | null, newFixAt: number | null, prevSpeedMps?: number | null): boolean {
  return prevFixAt !== null && newFixAt !== null && newFixAt - prevFixAt >= BACK_AFTER_GAP_MS && (prevSpeedMps ?? 0) >= MOVING_MPS
}
