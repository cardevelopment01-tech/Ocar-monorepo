// Why Android ended the driver app. The native OcarOverlay module reads the system's own record (API 30+); this turns it into the one report the
// server logs, and keeps only exits that are newer than the last report. Pure, so it is unit tested.

export type NativeExit = { at: number; reason: string; importance: number; pssMb: number; rssMb: number; description: string | null }
export type ExitReport = { brand: string; model: string; sdk: number; totalMemMb: number; lowRam: boolean; exits: NativeExit[] }
export type ExitPayload = { device: { brand: string; model: string; sdk: number; totalMemMb: number; lowRam: boolean; appVersion: string }; exits: NativeExit[] }

/** null when there is nothing new to say (no exits, or all already reported). */
export function buildExitPayload(report: ExitReport | null | undefined, lastReportedAt: number, appVersion: string): ExitPayload | null {
  if (!report || !Array.isArray(report.exits)) return null
  const fresh = report.exits.filter((e) => e.at > lastReportedAt).slice(0, 20)
  if (fresh.length === 0) return null
  const { brand, model, sdk, totalMemMb, lowRam } = report
  return { device: { brand, model, sdk, totalMemMb, lowRam, appVersion: appVersion.slice(0, 20) }, exits: fresh }
}

/** The newest exit time in a payload: what to remember so the same exits are not sent again. */
export const newestExitAt = (p: ExitPayload): number => Math.max(...p.exits.map((e) => e.at))
