// A driver whose location had stopped (the live position went stale) and then resumed is told so on the ride screen. Only after a real gap: a
// tunnel or a red-light GPS wobble is stale for a few seconds and must not toast. The store flags a position stale after 15 s without a fix, so a
// 30 s stale period means at least 45 s of silence.
export const BACK_AFTER_STALE_MS = 30_000

export function shouldAnnounceBack(staleSince: number | null, now: number): boolean {
  return staleSince !== null && now - staleSince >= BACK_AFTER_STALE_MS
}
