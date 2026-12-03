import type { RideDetail } from '@ocar/mobile-shared'

// GET /rides/:id returns the full `rides` row (via RIDE_SELECT_SQL, see
// api/src/modules/rides/rides.repository.ts) plus joins -- a superset of the curated
// RideDetail shape in mobile-shared/src/api/types.ts. These extra fields are only
// needed by this screen (cash collection, live driver position fallback), so they're
// kept local rather than growing the shared type for one consumer.
export type RideDetailExtra = RideDetail & {
  paymentChannel: string | null
  cashCollectedAt: string | null
  cashCollectedAmount: string | null
  driverCurrentLat: number | null
  driverCurrentLng: number | null
  // Seconds since that snapshot was recorded (server clock); null when unknown.
  driverLocationAgeS?: number | null
  userRatingGiven: number | null
  // The booked vehicle category. The API sends bigint columns as strings, so it may arrive as a numeric string.
  categoryId?: number | string | null
  // The booked route distance in km (fare_snapshots.estimated_km, sent as a number); the trip progress bar's total.
  estimatedKm?: number | null
  // The booked route's duration in minutes (fare_snapshots.estimated_min), the booked city, and whether this was a return-cab booking.
  estimatedMin?: number | null
  originCityId?: number | string | null
  isReturnCab?: boolean
  // 'city' for a city ride (a one-way ride booked as City ride); absent on an older server.
  tripMode?: 'standard' | 'city'
  // How many stops this ride may carry (a city ride has its own, lower, limit); absent on an older server.
  maxStops?: number
  // Who ended a cancelled ride (the API reads it from ride_cancellations). Absent on older servers and on rides that were never cancelled.
  cancellationActor?: 'user' | 'driver' | 'admin' | 'system' | null
  // The late-cancel fee charged to the rider and whether an admin waived it (0 / false when there was none).
  cancellationFee?: number | null
  cancellationFeeWaived?: boolean | null
}

export const SEARCHING_STATUSES = new Set(['requested', 'scheduled'])
export const ASSIGNED_STATUSES = new Set(['accepted', 'driver_arrived'])
export const IN_PROGRESS_STATUSES = new Set(['in_progress', 'returning'])

export type DriverCancelInfo = {
  reasonCode: string | null
}
