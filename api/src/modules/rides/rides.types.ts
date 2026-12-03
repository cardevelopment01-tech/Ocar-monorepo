export type BillingMode = 'commission' | 'package'

export interface DriverSession {
  id: bigint
  driver_id: bigint
  vehicle_id: bigint
  category_id: bigint
  category_name: string
  mode: 'standard' | 'return_cab'
  status: 'online' | 'on_trip' | 'offline'
  destination_city_id: bigint | null
  /** Name of the return-cab destination city (joined in getActiveSession); absent on a freshly created session row. */
  destination_city_name?: string | null
  origin_lat: string | null
  origin_lng: string | null
  went_online_at: string
  went_on_trip_at: string | null
  went_offline_at: string | null
  offline_reason: string | null
  trips_completed: number
  earnings_this_session: string
  created_at: string
  updated_at: string
}

export interface NearbyDriver {
  driver_id: bigint
  session_id: bigint
  mode: string
  lat: number
  lng: number
  distance_metres: number
  // Absent (undefined) for return-cab matches, which don't select this column.
  is_available?: boolean
}

export interface Ride {
  id: bigint
  /** Dispatch rules this ride was booked under (0 = original behaviour); stamped once at booking. */
  dispatch_variant: number
  dispatch_spread: number
  user_id: bigint
  driver_id: bigint | null
  session_id: bigint | null
  vehicle_id: bigint | null
  category_id: bigint
  ride_type: 'one_way' | 'round_trip' | 'rental'
  is_return_cab: boolean
  status: string
  payment_channel: 'cash' | 'online' | 'wallet'
  origin_address: string | null
  destination_address: string | null
  origin_lat: number
  origin_lng: number
  dest_lat: number | null
  dest_lng: number | null
  origin_city_id: bigint | null
  destination_city_id: bigint | null
  trip_hours: number | null
  rental_package_id: bigint | null
  scheduled_for: string | null
  return_at: string | null
  start_otp_hash: string | null
  end_otp_hash: string | null
  requested_at: string
  accepted_at: string | null
  driver_arrived_at: string | null
  estimated_km?: number | null
  estimated_min?: number | null
  rental_km_limit?: number | null
  drop_arrived_at: string | null
  started_at: string | null
  completed_at: string | null
  cancelled_at: string | null
  actual_distance_km: string | null
  actual_duration_min: string | null
  cash_collected_amount: string | null
  cash_collected_at: string | null
  cash_discrepancy: boolean
  cash_collection_note: string | null
  sos_triggered: boolean
  rider_phone: string | null
  rider_name: string | null
  user_phone: string | null
  user_name: string | null
  user_rating: string | null
  driver_name: string | null
  driver_phone: string | null
  driver_rating: string | null
  driver_total_trips: number | null
  driver_verified: boolean | null
  driver_photo: string | null
  total_estimated: string | null
  vehicle_number_plate: string | null
  vehicle_color: string | null
  vehicle_name: string | null
  vehicle_model: string | null
  vehicle_brand: string | null
  booked_category_name: string | null
  assigned_category_name: string | null
  driver_current_lat: number | null
  driver_current_lng: number | null
  driver_location_age_s: number | null
  payment_status: string | null
  resolved_by?: 'admin' | 'timeout' | null
  /** 'city' for a city ride (migration 137); standard for every other ride. */
  trip_mode?: 'standard' | 'city'
  cancellation_actor?: 'user' | 'driver' | 'admin' | 'system' | null
  cancellation_fee?: number | null
  cancellation_fee_waived?: boolean | null
  /** Cash the driver collects and the rider-offer discount already taken off it (numeric strings). */
  cash_due?: string | null
  discount_amount?: string | null
  billing_mode_snapshot: BillingMode | null
}

// Columns that only exist via RIDE_SELECT_SQL's joins (users/drivers/
// fare_snapshots/driver_vehicles/etc) — everything else is native to `rides`
// itself (or ST_Y/ST_X-derived from rides.origin/destination directly), so a
// join-free query can populate it. Used by getRideCoreById/
// getRideCoreForDriverAction for call sites that never read a joined field.
export type RideCore = Omit<Ride,
  | 'user_phone' | 'user_name' | 'user_rating'
  | 'driver_name' | 'driver_phone' | 'driver_rating' | 'driver_total_trips' | 'driver_verified' | 'driver_photo'
  | 'total_estimated'
  | 'vehicle_number_plate' | 'vehicle_color' | 'vehicle_name' | 'vehicle_model' | 'vehicle_brand'
  | 'booked_category_name' | 'assigned_category_name'
  | 'driver_current_lat' | 'driver_current_lng' | 'driver_location_age_s'
  | 'payment_status' | 'resolved_by' | 'cancellation_actor' | 'cancellation_fee' | 'cancellation_fee_waived' | 'cash_due' | 'discount_amount'
>

export interface StopInput {
  address?: string
  lat: number
  lng: number
}

export interface RideStop {
  id: bigint
  ride_id: bigint
  sequence: number
  lat: number
  lng: number
  address: string | null
  status: 'pending' | 'reached' | 'skipped'
  arrived_at: string | null
  reached_at: string | null
  stop_charge_applied: string
  wait_charge: string
  /** Set when the driver asked the rider to skip this stop; the rider decides. */
  unreachable_requested_at: string | null
}

export interface BookingRequest {
  categoryId: number
  rideType: 'one_way' | 'round_trip' | 'rental'
  /** 'city' = a metered in-city ride (ride_type stays one_way). Absent = standard, exactly as before city rides existed. */
  tripMode?: 'standard' | 'city'
  isReturnCab?: boolean
  originLat: number
  originLng: number
  originAddress?: string
  destinationLat?: number
  destinationLng?: number
  destinationAddress?: string
  originCityId?: number
  destinationCityId?: number
  distanceKm: number
  durationMin: number
  /** @deprecated derive from `stops.length` — accepted-but-ignored for one release */
  stopCount?: number
  stops?: StopInput[]
  tripHours?: number
  rentalPackageId?: number
  returnAt?: string
  scheduledFor?: string
  paymentChannel?: 'cash' | 'online' | 'wallet'
  /** A typed offer code. Ignored while offers are off; an invalid one fails the booking (OFFER_NOT_APPLICABLE). */
  couponCode?: string
  /** The payable the rider saw. A different server price answers 409 PRICE_CHANGED and books nothing. Auto offers need it. */
  expectedPayable?: number
  /** 'none' = the rider removed the automatic offer; an offer id = the one they picked. Absent = the best offer. */
  autoOffer?: string
  /** Booking on behalf of someone else — omitted/undefined means "myself" */
  riderName?: string
  riderPhone?: string
}

// One row per driver in a ride's city, for the admin manual-assignment picker.
// `eligible` mirrors the same gates findNearbyDrivers() encodes for broadcast,
// minus the geo-radius check (admin is intentionally picking outside auto-match range).
export interface AssignCandidate {
  driver_id: string
  driver_name: string
  driver_phone: string
  session_id: string | null
  category_id: string | null
  category_name: string | null
  city_billing_mode: BillingMode
  is_online: boolean
  category_ok: boolean
  wallet_ok: boolean
  distance_metres: number | null
  eligible: boolean
  /** The active vehicle on file (not the live session): what a reservation is checked against, so an offline driver can be reserved. */
  vehicle_category_name: string | null
  vehicle_category_ok: boolean
  /** Can be reserved for a booking later: right vehicle on file and a usable wallet. Online or not. */
  reservable: boolean
}
