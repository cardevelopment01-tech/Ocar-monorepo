import { formatRupees } from '@ocar/mobile-shared/src/utils/tripFacts'   // the pure file, so this stays unit-testable without React Native

/**
 * The package's overage rates as riders read them: "₹9.50/km · ₹1.80/min". Rates keep their paise; the fare formatter in
 * features/offers rounds to whole rupees, which turned an admin's ₹9.50 into ₹10 on screen while the server still charged ₹9.50.
 */
export function extraRateLabel(p: { extraPerKm: string | number; extraPerMin: string | number }): string {
  return `${formatRupees(p.extraPerKm)}/km · ${formatRupees(p.extraPerMin)}/min`
}
