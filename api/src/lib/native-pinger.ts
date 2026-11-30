import { getConfigValue } from '@/lib/system-config'

export interface PingerSettings {
  enabled: boolean
  minVersion: string
  percent: number
  brandsOff: string[]
  forceIds: string[]
  denyIds: string[]
}

const list = (v: string): string[] => v.split(',').map((s) => s.trim()).filter(Boolean)

/** Cached ~30 s by getConfigValue; defaults mean "off for everyone". */
export async function loadPingerSettings(): Promise<PingerSettings> {
  const [enabled, minVersion, percent, brandsOff, forceIds, denyIds] = await Promise.all([
    getConfigValue('native_pinger_enabled', 'false'),
    getConfigValue('native_pinger_min_version', '0.0.0'),
    getConfigValue('native_pinger_percent', '0'),
    getConfigValue('native_pinger_brands_off', ''),
    getConfigValue('native_pinger_force_driver_ids', ''),
    getConfigValue('native_pinger_deny_driver_ids', ''),
  ])
  const pct = Number(percent)
  return {
    enabled: enabled === 'true',
    minVersion,
    percent: Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : 0,
    brandsOff: list(brandsOff.toLowerCase()),
    forceIds: list(forceIds),
    denyIds: list(denyIds),
  }
}

function versionAtLeast(version: string, min: string): boolean {
  const a = version.split('.').map(Number), b = min.split('.').map(Number)
  if (a.length !== 3 || a.some((n) => !Number.isFinite(n))) return false
  for (let i = 0; i < 3; i++) if (a[i] !== (b[i] ?? 0)) return a[i]! > (b[i] ?? 0)
  return true
}

/**
 * Order: master switch off = nobody; deny list = never; force list = always (test phones);
 * otherwise app version, brand and `driverId mod 100 < percent`. An unknown version is out; an unknown brand is not excluded.
 */
export function isInPingCohort(
  s: PingerSettings,
  driverId: bigint | string,
  appVersion: string | null | undefined,
  brand: string | null | undefined,
): boolean {
  if (!s.enabled) return false
  const id = String(driverId)
  if (s.denyIds.includes(id)) return false
  if (s.forceIds.includes(id)) return true
  if (!appVersion || !versionAtLeast(appVersion, s.minVersion)) return false
  if (brand && s.brandsOff.includes(brand.trim().toLowerCase())) return false
  return Number(BigInt(id) % 100n) < s.percent
}
