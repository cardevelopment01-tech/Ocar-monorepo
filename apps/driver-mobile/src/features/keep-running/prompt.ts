// When to show the "Keep Ocar running" guide on its own. Android cannot tell an app whether autostart or the maker's battery limits are on, so the app
// cannot know if the guide was followed: it shows it once at the first go-online, again when the app version or the Android build changes (an update
// often resets those switches), and again after 30 days. Pure, so the rule is unit tested; the storage and the screen are in useKeepRunningPrompt.ts.
export const PROMPT_AGAIN_AFTER_MS = 30 * 24 * 60 * 60 * 1000

// exempt = Android's battery-optimisation switch for Ocar as last seen (true = Ocar is allowed to run unrestricted); null/absent = unknown.
export type PromptState = { at: number; appVersion: string; androidBuild: string; exempt?: boolean | null }
export type PromptNow = { now: number; appVersion: string; androidBuild: string; exempt?: boolean | null }

/** The one setting the app CAN read went from on to off since it was last seen (an update, a phone reset or the driver turned it off). */
export function lostBatteryExemption(last: PromptState | null, cur: PromptNow): boolean {
  return last?.exempt === true && cur.exempt === false
}

export function shouldShowKeepRunning(last: PromptState | null, cur: PromptNow): boolean {
  if (!last) return true
  if (lostBatteryExemption(last, cur)) return true
  if (last.appVersion !== cur.appVersion || last.androidBuild !== cur.androidBuild) return true
  // A phone clock set back gives a negative age: not due.
  return cur.now - last.at >= PROMPT_AGAIN_AFTER_MS
}

/** Reads what was saved; anything missing, malformed or the wrong shape counts as "never shown". */
export function parsePromptState(raw: string | null): PromptState | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<PromptState>
    if (typeof v.at !== 'number' || typeof v.appVersion !== 'string' || typeof v.androidBuild !== 'string') return null
    const state: PromptState = { at: v.at, appVersion: v.appVersion, androidBuild: v.androidBuild }
    if (typeof v.exempt === 'boolean') state.exempt = v.exempt
    return state
  } catch {
    return null
  }
}
