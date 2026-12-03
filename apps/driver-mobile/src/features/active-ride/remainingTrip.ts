// Under this the driver is effectively there; "0 m" or a flickering "12 m" reads as noise.
const ARRIVING_M = 30

// The route ETA is fetched rarely, so between fetches it is scaled by how much of the route is left. Never below 1 min
// while any distance remains, so it cannot read "0 min" short of the stop.
export function scaledEtaMin(fetchedMin: number, remainingM: number, totalM: number): number {
  if (totalM <= 0) return Math.max(1, Math.round(fetchedMin))
  return Math.max(1, Math.round(fetchedMin * Math.min(1, remainingM / totalM)))
}

export function formatRemaining(remainingM: number, etaMin: number | null, approx: boolean): string {
  if (remainingM < ARRIVING_M) return 'Arriving'
  const dist = remainingM < 1000 ? `${Math.round(remainingM / 10) * 10} m` : `${(remainingM / 1000).toFixed(1)} km`
  const text = approx ? `~${dist}` : dist
  return etaMin != null ? `${text} · ${etaMin} min` : text
}
