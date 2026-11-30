// Why Android ended the driver app. The native OcarOverlay module reads the system's own record (API 30+); this turns it, with the phone's health
// snapshot, into the one report the server logs at each app start, keeping only exits newer than the last report. Pure, so it is unit tested.
import { deviceOf, healthEvent, type Device, type HealthEvent, type NativeHealth } from './healthEvent'

export type NativeExit = { at: number; reason: string; importance: number; pssMb: number; rssMb: number; description: string | null }
export type ExitReport = { brand: string; model: string; sdk: number; totalMemMb: number; lowRam: boolean; exits: NativeExit[] }
export type DiagnosticsPayload = { device: Device; exits: NativeExit[]; events: HealthEvent[] }

/** The report for this app start: new exits (if any) and a snapshot of what Android is doing to the app. null when the native module gave nothing. */
export function buildStartPayload(args: { report: ExitReport | null | undefined; health: NativeHealth | null | undefined; lastReportedAt: number; appVersion: string; now: number }): DiagnosticsPayload | null {
  const { report, health, lastReportedAt, appVersion, now } = args
  const base = health ?? report
  if (!base) return null
  const exits = Array.isArray(report?.exits) ? report.exits.filter((e) => e.at > lastReportedAt).slice(0, 20) : []
  return { device: deviceOf(base, appVersion), exits, events: [healthEvent('start_snapshot', now, health ?? null)] }
}

/** The newest exit time in a payload: what to remember so the same exits are not sent again; null when it carried none. */
export const newestExitAt = (p: DiagnosticsPayload): number | null => (p.exits.length ? Math.max(...p.exits.map((e) => e.at)) : null)
