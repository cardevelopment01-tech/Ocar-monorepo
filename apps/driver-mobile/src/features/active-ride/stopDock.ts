// What the stop row in the guided-navigation screen shows. Pure, so the wording and the state rules are tested without React.
// The row is part of the bottom control area (below the map, above the controls), never drawn over the map: see
// docs/superpowers/specs/2026-12-03-driver-stop-navigation-ux-design.md.

export type DockPhase = 'driving' | 'arrived' | 'reached' | 'resuming' | 'error' | 'destination'

export type DockInput = {
  phase: DockPhase
  /** One-way: the wait at a stop is billed from arrival, so arrival is its own step with a slide to continue. */
  meterWait: boolean
  /** 1-based position of the stop in focus among the stops that were reached or are pending (skipped ones excluded). */
  ordinal: number
  total: number
  address: string | null
  hasPendingStop: boolean
  hasNextStop: boolean
  destination: 'pickup' | 'drop'
}

export type DockView = {
  visible: boolean
  chip: { kind: 'count'; n: number } | { kind: 'tick' } | { kind: 'alert' }
  tone: 'neutral' | 'success' | 'error'
  title: string
  subtitle: string
  showDistance: boolean
  showWait: boolean
  slide: { label: string; doneLabel: string } | null
  action: 'retry' | 'exit' | null
}

export function dockView(i: DockInput): DockView {
  const stopTitle = `Stop ${i.ordinal} of ${i.total}`
  switch (i.phase) {
    case 'driving':
      return {
        visible: i.hasPendingStop, chip: { kind: 'count', n: i.ordinal }, tone: 'neutral', title: stopTitle, subtitle: i.address ?? 'Next stop',
        showDistance: true, showWait: false, slide: null, action: null,
      }
    case 'arrived':
      return {
        visible: true, chip: { kind: 'tick' }, tone: 'success', title: `Reached Stop ${i.ordinal}`, subtitle: 'Wait is billed from arrival',
        showDistance: false, showWait: i.meterWait, slide: { label: 'Slide to continue trip', doneLabel: 'Continuing' }, action: null,
      }
    case 'reached':
      return {
        visible: true, chip: { kind: 'tick' }, tone: 'success', title: `Reached Stop ${i.ordinal}${i.hasNextStop ? ' · continuing' : ''}`,
        subtitle: i.address ?? '', showDistance: false, showWait: false, slide: null, action: null,
      }
    case 'resuming':
      return {
        visible: true, chip: { kind: 'tick' }, tone: 'success', title: i.hasNextStop ? `Continuing to Stop ${i.ordinal + 1}` : 'Continuing to the drop',
        subtitle: '', showDistance: false, showWait: false, slide: null, action: null,
      }
    case 'error':
      return {
        visible: true, chip: { kind: 'alert' }, tone: 'error', title: "Couldn't save this stop", subtitle: stopTitle,
        showDistance: false, showWait: false, slide: null, action: 'retry',
      }
    case 'destination':
      return {
        visible: true, chip: { kind: 'tick' }, tone: 'success', title: `Reached the ${i.destination}`, subtitle: 'Your ride steps are next',
        showDistance: false, showWait: false, slide: null, action: 'exit',
      }
  }
}

/** Straight-line distance for the row: under a kilometre in 10 m steps, otherwise one decimal. Empty when unknown. */
export function formatDistance(metres: number | null): string {
  if (metres === null || !Number.isFinite(metres)) return ''
  if (metres < 1000) return `${Math.round(metres / 10) * 10} m`
  return `${(metres / 1000).toFixed(1)} km`
}

export function formatWait(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
