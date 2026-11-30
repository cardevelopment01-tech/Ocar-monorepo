// When to show the "Keep Ocar running" guide on its own. Android cannot tell an app whether autostart or the maker's battery limits are on, so the app
// cannot know if the guide was followed: it shows it once at the first go-online, again when the app version or the Android build changes (an update
// often resets those switches), and again after 30 days. Pure, so the rule is unit tested; the storage and the screen are in useKeepRunningPrompt.ts.
export const PROMPT_AGAIN_AFTER_MS = 30 * 24 * 60 * 60 * 1000

export type PromptState = { at: number; appVersion: string; androidBuild: string }
export type PromptNow = { now: number; appVersion: string; androidBuild: string }

export function shouldShowKeepRunning(last: PromptState | null, cur: PromptNow): boolean {
  if (!last) return true
  if (last.appVersion !== cur.appVersion || last.androidBuild !== cur.androidBuild) return true
  // A phone clock set back gives a negative age: not due.
  return cur.now - last.at >= PROMPT_AGAIN_AFTER_MS
}

/** Reads what was saved; anything missing, malformed or the wrong shape counts as "never shown". */
export function parsePromptState(raw: string | null): PromptState | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<PromptState>
    return typeof v.at === 'number' && typeof v.appVersion === 'string' && typeof v.androidBuild === 'string'
      ? { at: v.at, appVersion: v.appVersion, androidBuild: v.androidBuild }
      : null
  } catch {
    return null
  }
}
