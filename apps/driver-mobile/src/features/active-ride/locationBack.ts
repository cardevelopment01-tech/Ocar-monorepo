// A driver whose location had stopped and then resumed is told so on the ride screen. Judged by the gap between two consecutive fixes, so it
// works whether or not the screen was open while the gap happened, and it needs a PREVIOUS fix: a slow first GPS lock is not "live again".
// 45 s: well past a tunnel or a red-light wobble, the same as the rider's "moving" staleness.
export const BACK_AFTER_GAP_MS = 45_000

export function shouldAnnounceBack(prevFixAt: number | null, newFixAt: number | null): boolean {
  return prevFixAt !== null && newFixAt !== null && newFixAt - prevFixAt >= BACK_AFTER_GAP_MS
}
