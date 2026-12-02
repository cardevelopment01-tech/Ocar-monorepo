import { TransientToast } from './TransientToast'

export type SpeedAlertToastProps = {
  /** Bumps on every new alert -- re-triggers the show/auto-dismiss cycle even
   *  while a previous toast is still fading out. */
  alertKey: number
  limitKmph: number
}

// Stage 4 stacking priority (locked during /plan-design-review): "3. Transient toast (speed alert -- auto-dismissing)".
// colors.warning, not colors.error -- the token table reserves error strictly for failure states, and speeding is a
// caution, not a failure.
export function SpeedAlertToast({ alertKey, limitKmph }: SpeedAlertToastProps) {
  return <TransientToast alertKey={alertKey} tone="warning" icon="alert-triangle" message={`Slow down. Limit ${limitKmph} km/h`} />
}
