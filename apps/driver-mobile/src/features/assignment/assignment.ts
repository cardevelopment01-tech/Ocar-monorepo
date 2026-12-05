import type { RideDetail } from '@ocar/mobile-shared'

// Which ride, if any, needs the "Ocar assigned you a ride" card. Pure, so it can be tested.

export type AssignedBy = 'ops' | 'reservation'

/** The active ride as `/rides/me/active` sends it to the driver. `assignment` is absent from an older server. */
export type ActiveRide = Pick<RideDetail, 'id' | 'status' | 'originAddress' | 'destinationAddress' | 'originLat' | 'originLng' | 'scheduledFor' | 'cashDue' | 'totalEstimated'> & {
  paymentChannel?: string | null
  assignment?: { assignedBy: AssignedBy; acknowledged: boolean } | null
}

export type AssignedRide = {
  rideId: string
  assignedBy: AssignedBy
  pickup: string
  drop: string | null
  pickupLat: number
  pickupLng: number
  scheduledFor: string | null
  fare: number | null
  payLabel: 'Cash' | 'Online' | 'Wallet' | null
}

const PAY: Record<string, AssignedRide['payLabel']> = { cash: 'Cash', online: 'Online', wallet: 'Wallet' }

export function cardFor(ride: ActiveRide, answered: ReadonlySet<string>): AssignedRide | null {
  const id = String(ride.id)
  if (!ride.assignment || ride.assignment.acknowledged || ride.status !== 'accepted' || answered.has(id)) return null
  const fare = Number(ride.cashDue ?? ride.totalEstimated)
  return {
    rideId: id,
    assignedBy: ride.assignment.assignedBy,
    pickup: ride.originAddress ?? 'Pickup',
    drop: ride.destinationAddress,
    pickupLat: Number(ride.originLat),
    pickupLng: Number(ride.originLng),
    scheduledFor: ride.scheduledFor,
    fare: Number.isFinite(fare) && fare > 0 ? fare : null,
    payLabel: PAY[ride.paymentChannel ?? ''] ?? null,
  }
}
