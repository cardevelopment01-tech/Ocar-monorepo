import api from './api'
import type { DeviceHealth } from './device-health-model'

export type DriverStatus = 'pending_docs' | 'pending_approval' | 'active' | 'suspended' | 'banned' | 'docs_rejected'

export interface DriverListItem {
  id: string
  code: string
  phone: string
  full_name: string | null
  email: string | null
  status: DriverStatus
  onboarding_step: string
  created_at: string
  /** When a pending_approval driver last entered the queue (null for any other status). */
  queued_at?: string | null
  city: { id: string; name: string } | null
  vehicle: {
    number_plate: string
    vehicle_name: string
    category: string
  } | null
  docs_submitted: number
  docs_approved: number
  /** Required documents waiting for review on an active/suspended driver (0 otherwise). */
  docs_pending?: number
  /** Why this driver cannot go online (expired / rejected / waiting for review / missing); empty when nothing blocks. */
  doc_issues?: DocIssue[]
}

export interface DriverListSummary {
  total: number
  active: number
  pending_approval: number
  suspended: number
  /** Active/suspended drivers with a required document waiting for review. */
  docs_to_review?: number
  /** Active drivers a document keeps offline (expired, rejected, waiting for review, missing). */
  doc_issues?: number
}

// city keys: city id or "none" (no city assigned); categories keys: vehicle category id
export interface DriverListFacets {
  cities: Record<string, number>
  categories: Record<string, number>
}

/** One document that keeps a driver from going online, and why. The server decides (api: drivers/doc-issues.ts); the driver sees the same list. */
export interface DocIssue {
  scope: 'identity' | 'vehicle'
  doc_type: string
  label: string
  reason: 'rejected' | 'expired' | 'pending_review' | 'missing_back'
  /** YYYY-MM-DD, set when the document has expired. */
  valid_until: string | null
  note: string | null
  /** "Insurance expired on 30 Oct 2026" */
  short: string
  message: string
}

export interface DriverDetail {
  id: string
  code: string
  phone: string
  full_name: string | null
  email: string | null
  gender: string | null
  date_of_birth: string | null
  residential_address: string | null
  state: string | null
  city: string | null
  pincode: string | null
  experience_years: number | null
  emergency_contact: string | null
  languages_known: string[]
  aadhaar_number: string | null
  license_number: string | null
  city_id: string | null
  assigned_city_name: string | null
  assigned_city_billing_mode: 'commission' | 'package' | null
  status: DriverStatus
  onboarding_step: string
  created_at: string
  updated_at: string
  vehicle: {
    id: string
    number_plate: string
    vehicle_name: string
    model_year: number
    color: string
    fuel_type: string
    seating_capacity: number
    luggage_capacity: number
    ac_availability: boolean
    /** The driver could not find their model in the catalogue: an admin confirms the model and category. */
    needs_model_review: boolean
    category: string
    brand: string
    category_id: string | null
    brand_id: string | null
    model_id: string | null
  } | null
  /** Documents blocking this driver from going online, and why. Empty when nothing blocks. */
  doc_issues: DocIssue[]
  documents: { id: string; doc_type: string; file_url: string; status: string; rejection_note: string | null; claimed_valid_until: string | null; verified_valid_until: string | null; updated_at: string; uploaded_by_admin_id: string | null; uploaded_by_admin_email: string | null }[]
  vehicle_documents: { id: string; doc_type: string; file_url: string; status: string; rejection_note: string | null; claimed_valid_until: string | null; verified_valid_until: string | null; updated_at: string; uploaded_by_admin_id: string | null; uploaded_by_admin_email: string | null }[]
  status_history: { from_status: string | null; to_status: string; reason: string | null; created_at: string }[]
  wallet: { balance: string; is_frozen: boolean } | null
  rating_avg: string
  total_ratings: number
  ratings: { id: string; score: number; comment: string | null; created_at: string; ride_id: string; tags: string[] }[]
  warnings: { id: string; category: string; severity: string; description: string; acknowledged_at: string | null; expires_at: string | null; created_at: string; issued_by_email: string | null }[]
  recent_rides: { id: string; status: string; ride_type: string; requested_at: string; completed_at: string | null; fare: string | null; user_name: string }[]
  /** What the driver's app last reported about the phone and tracking; null until it reports (app 1.5.0 or newer). */
  device_health: DeviceHealth | null
}

export interface DriversResponse {
  drivers: DriverListItem[]
  pagination: { total: number; total_capped?: boolean; page: number; limit: number; pages: number }
  summary: DriverListSummary
  facets: DriverListFacets
}

export interface DriverPaymentRow {
  id: string
  status: string
  channel: string
  created_at: string
  amount: string
  commission_amount: string
  driver_earning: string
  ride_id: string
  user_name: string
}

export interface DriverAuditLogEntry {
  id: string
  admin_id: string | null
  admin_email: string | null
  admin_role: string | null
  action: string
  target_table: string
  target_id: string
  before_state: Record<string, unknown> | null
  after_state: Record<string, unknown> | null
  ip_address: string | null
  reason: string | null
  outcome?: 'success' | 'failure' | 'denied'
  summary?: string | null
  occurred_at?: string
  created_at: string
}

export const adminDriverApi = {
  list: async (params: {
    status?: string
    search?: string
    city?: string     // comma list of city ids, or "none"
    vehicle?: string  // comma list of vehicle category ids
    page?: number
    limit?: number
  }): Promise<DriversResponse> => {
    const res = await api.get('/api/v1/admin/drivers', { params })
    return res.data as DriversResponse
  },

  getById: async (id: string): Promise<DriverDetail> => {
    const res = await api.get(`/api/v1/admin/drivers/${id}`)
    return res.data as DriverDetail
  },

  approve: async (id: string): Promise<void> => {
    await api.patch(`/api/v1/admin/drivers/${id}/status`, { status: 'active' })
  },

  rejectDocs: async (id: string, reason: string): Promise<void> => {
    await api.patch(`/api/v1/admin/drivers/${id}/status`, { status: 'docs_rejected', reason })
  },

  ban: async (id: string, reason: string): Promise<void> => {
    await api.patch(`/api/v1/admin/drivers/${id}/status`, { status: 'banned', reason })
  },

  suspend: async (id: string, reason: string): Promise<void> => {
    await api.patch(`/api/v1/admin/drivers/${id}/status`, { status: 'suspended', reason })
  },

  reinstate: async (id: string): Promise<void> => {
    await api.patch(`/api/v1/admin/drivers/${id}/status`, { status: 'active' })
  },

  /** Upload a document for the driver (multipart; the API checks the real file type). */
  uploadDocument: async (
    driverId: string,
    fields: { kind: 'driver' | 'vehicle'; doc_type: string; reason: string; ticket_ref?: string; valid_until?: string; doc_number?: string; approve: boolean; verified_valid_until?: string; seen_updated_at?: string; confirm_reference_selfie?: boolean },
    file: File,
  ): Promise<{ kind: string; doc_type: string; status: string; driver_status: string; submitted: boolean }> => {
    const form = new FormData()
    for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== '') form.append(k, String(v))
    form.append('file', file)
    const res = await api.post(`/api/v1/admin/drivers/${driverId}/documents/upload`, form, {
      headers: { 'Content-Type': 'multipart/form-data' }, timeout: 60000,
    })
    return res.data.data
  },

  approveDriverDoc: async (docId: string, verifiedValidUntil: string, seenUpdatedAt: string): Promise<void> => {
    await api.patch(`/api/v1/admin/drivers/documents/${docId}/approve`, {
      verified_valid_until: verifiedValidUntil,
      seen_updated_at: seenUpdatedAt,
    })
  },

  editDriverDocExpiry: async (docId: string, verifiedValidUntil: string, seenUpdatedAt: string): Promise<void> => {
    await api.patch(`/api/v1/admin/drivers/documents/${docId}/expiry`, {
      verified_valid_until: verifiedValidUntil,
      seen_updated_at: seenUpdatedAt,
    })
  },

  rejectDriverDoc: async (docId: string, rejectionNote: string, seenUpdatedAt: string): Promise<void> => {
    await api.patch(`/api/v1/admin/drivers/documents/${docId}/reject`, { rejection_note: rejectionNote, seen_updated_at: seenUpdatedAt })
  },

  updateProfile: async (
    id: string,
    fields: Partial<{
      full_name: string; email: string; gender: string; date_of_birth: string
      residential_address: string; state: string; city: string; pincode: string
      experience_years: number; emergency_contact: string; languages_known: string[]
      aadhaar_number: string; license_number: string; city_id: string
    }>,
    reason: string
  ): Promise<void> => {
    await api.patch(`/api/v1/admin/drivers/${id}/profile`, { ...fields, reason })
  },

  updateVehicle: async (
    id: string,
    fields: Partial<{
      category_id: string; brand_id: string; model_id: string | null
      vehicle_name: string; number_plate: string; model_year: number
      color: string; fuel_type: string; seating_capacity: number
      luggage_capacity: number; ac_availability: boolean
    }>,
    reason: string
  ): Promise<void> => {
    await api.patch(`/api/v1/admin/drivers/${id}/vehicle`, { ...fields, reason })
  },

  rides: async (id: string, page = 1, limit = 20): Promise<{ rides: DriverDetail['recent_rides']; pagination: { total: number; total_capped?: boolean; page: number; limit: number; pages: number } }> => {
    const res = await api.get(`/api/v1/admin/drivers/${id}/rides`, { params: { page, limit } })
    return res.data as { rides: DriverDetail['recent_rides']; pagination: { total: number; total_capped?: boolean; page: number; limit: number; pages: number } }
  },

  payments: async (id: string, page = 1, limit = 20): Promise<{ payments: DriverPaymentRow[]; pagination: { total: number; total_capped?: boolean; page: number; limit: number; pages: number } }> => {
    const res = await api.get(`/api/v1/admin/drivers/${id}/payments`, { params: { page, limit } })
    return res.data as { payments: DriverPaymentRow[]; pagination: { total: number; total_capped?: boolean; page: number; limit: number; pages: number } }
  },

  auditLog: async (id: string, page = 1, limit = 20): Promise<{ entries: DriverAuditLogEntry[]; pagination: { total: number; total_capped?: boolean; page: number; limit: number; pages: number } }> => {
    const res = await api.get(`/api/v1/admin/drivers/${id}/audit-log`, { params: { page, limit } })
    return res.data as { entries: DriverAuditLogEntry[]; pagination: { total: number; total_capped?: boolean; page: number; limit: number; pages: number } }
  },

  // Irreversible — deletes the driver and every ride/payment/rating/session
  // row tied to them. confirmPhone must match the driver's own phone number.
  remove: async (id: string, reason: string, confirmPhone: string): Promise<void> => {
    await api.delete(`/api/v1/admin/drivers/${id}`, { data: { reason, confirm_phone: confirmPhone } })
  },

  approveVehicleDoc: async (docId: string, verifiedValidUntil: string, seenUpdatedAt: string): Promise<void> => {
    await api.patch(`/api/v1/admin/vehicles/documents/${docId}/approve`, {
      verified_valid_until: verifiedValidUntil,
      seen_updated_at: seenUpdatedAt,
    })
  },

  editVehicleDocExpiry: async (docId: string, verifiedValidUntil: string, seenUpdatedAt: string): Promise<void> => {
    await api.patch(`/api/v1/admin/vehicles/documents/${docId}/expiry`, {
      verified_valid_until: verifiedValidUntil,
      seen_updated_at: seenUpdatedAt,
    })
  },

  rejectVehicleDoc: async (docId: string, rejectionNote: string, seenUpdatedAt: string): Promise<void> => {
    await api.patch(`/api/v1/admin/vehicles/documents/${docId}/reject`, { rejection_note: rejectionNote, seen_updated_at: seenUpdatedAt })
  },
}

// ─── Rides ────────────────────────────────────────────────────────────────────

export interface AdminRideItem {
  id: string
  status: string
  ride_type: string
  /** 'city' for a city ride (a one-way ride booked as City Ride); older APIs send none. */
  trip_mode?: 'standard' | 'city'
  is_return_cab: boolean
  origin_address: string | null
  destination_address: string | null
  requested_at: string
  accepted_at: string | null
  driver_arrived_at: string | null
  started_at: string | null
  completed_at: string | null
  review_flagged_at: string | null
  review_reason: string | null
  cash_discrepancy: boolean
  cash_collected_amount: string | null
  user_name: string
  user_phone: string
  driver_name: string | null
  driver_phone: string | null
  fare: string | null
  payment_status: string | null
  payment_channel: string | null
  cancellation_reason_code: string | null
  cancellation_reason: string | null
  cancellation_actor: string | null
}

export interface AdminRideStop {
  id: string
  sequence: number
  address: string | null
  status: 'pending' | 'reached' | 'skipped'
  arrived_at: string | null
  reached_at: string | null
  wait_charge: string
}

export interface AdminRideFareBreakdown {
  base_fare: string | null
  // Hourly round trips: the booked-hours charge (pre-surge); overtime is added after surge.
  waiting_fare?: string | null
  // Booked window (api lib/trip-window.ts): null for rides with no hourly window.
  trip_hours?: number | null
  bookedUntil?: string | null
  overtimeRate?: number | null
  overtimeGraceMin?: number | null
  overtimeMin?: number | null
  overtimeFare?: number | null
  distance_fare: string | null
  time_fare: string | null
  stop_fare: string | null
  hour_surcharge: string | null
  overage_fare: string | null
  surge_fare: string | null
  surge_multiplier: string | null
  estimated_km: string | null
  estimated_min: string | null
  actual_km: string | null
  actual_min: string | null
  overage_km: string | null
  overage_min: string | null
  /** Waiting at the pickup: minutes waited, the free minutes booked with, and the charge. */
  pickup_wait_min?: string | null
  pickup_free_wait_min?: number | null
  pickup_wait_charge?: string | null
  toll_charge?: string | null
  toll_detail?: Array<{ zone: string; amount: number }> | null
  /** Night allowance charged (11 PM to 6 AM, per night) and how many nights it was for. */
  night_allowance?: string | null
  night_count?: number | null
  refund_amount: string | null
}

export interface AdminRideStatusEvent {
  from_status: string | null
  to_status: string
  actor: string
  note: string | null
  created_at: string
}

export interface AdminRideLinkedDispute { id: string; status: string; type: string }
export interface AdminRideLinkedSos { id: string; status: string; severity: string }
export interface AdminRideLinkedRating { direction: string; score: number; comment: string | null }

export interface AdminRideMessage {
  id: string
  senderType: 'user' | 'driver'
  senderId: string
  body: string
  readAt: string | null
  createdAt: string
}

export interface AdminRideOffer {
  id: string
  driver_id: string
  driver_name: string | null
  driver_phone: string
  status: 'offered' | 'accepted' | 'declined' | 'expired' | 'cancelled'
  broadcast_round: number
  offered_at: string
  acked_at: string | null
  responded_at: string | null
  expires_at: string
  /** Straight-line km from where the driver was when offered to the pickup; null when unknown. */
  distance_km: number | null
}

export interface AdminRideTrailPoint { lat: number; lng: number; recorded_at: string }

export type AdminRideDetail = AdminRideItem & AdminRideFareBreakdown & {
  /** Pickup time of an advance booking; null for an immediate ride. */
  scheduled_for: string | null
  /** When the ride is (or was) handed to drivers: pickup minus the dispatch buffer for an advance booking, booking time otherwise. */
  dispatch_at: string
  /** The driver an admin reserved for this advance booking, if any. The ride stays scheduled until it dispatches. */
  reserved_driver_id?: string | null
  reserved_driver_name?: string | null
  reserved_driver_phone?: string | null
  reservation_confirmed_at?: string | null
  reservation_risk_alerted_at?: string | null
  reserved_driver_late_releases?: number
  user_id: string
  driver_id: string | null
  category_name: string | null
  origin_city: string | null
  destination_city: string | null
  origin_lat: number | null
  origin_lng: number | null
  destination_lat: number | null
  destination_lng: number | null
  offers: AdminRideOffer[]
  stops: AdminRideStop[]
  sos_triggered: boolean
  sos_triggered_at: string | null
  vehicle_number_plate: string | null
  vehicle_name: string | null
  vehicle_color: string | null
  cancellation_fee_applicable: boolean | null
  cancellation_fee_amount: string | null
  cancellation_fee_waived: boolean | null
  cancellation_fee_waived_reason: string | null
  status_history: AdminRideStatusEvent[]
  disputes: AdminRideLinkedDispute[]
  sos_alerts: AdminRideLinkedSos[]
  ratings: AdminRideLinkedRating[]
  messages: AdminRideMessage[]
  payment_amount: string | null
  payment_txn_id: string | null
  payment_captured_at: string | null
  payment_failed_at: string | null
  payment_failure_reason: string | null
  commission_percent: string | null
  commission_amount: string | null
  driver_earning: string | null
  /** Start and end codes: when each was verified and how many wrong tries came first. null if it could not be read. */
  otp: { trip_start: AdminRideOtp; trip_end: AdminRideOtp } | null
  /** The driver's last recorded point on this ride; null before a driver is on it. */
  last_position: AdminRideTrailPoint | null
  notes: AdminRideNote[]
}

export interface AdminRideOtp { verified_at: string | null; failed_attempts: number }
export interface AdminRideNote { id: string; note: string; created_at: string; admin_id: string; admin_name: string | null }

export interface AdminRidesResponse {
  rides: AdminRideItem[]
  pagination: { total: number; total_capped?: boolean; page: number; limit: number; pages: number }
}

export interface AdminUpcomingRideItem {
  id: string
  ride_type: string
  scheduled_for: string
  origin_address: string | null
  destination_address: string | null
  user_name: string
  user_phone: string
  advance_status: string
  is_stuck: boolean
}

export interface AdminRideStats {
  today_count: string
  active_count: string
  cancelled_today_count: string
  cash_flagged_count: string
  /** Flagged-stuck trips + recent cash mismatches + no-driver rides from the last 24 h. */
  needs_attention_count: string
}


export interface AssignCandidate {
  driver_id: string
  driver_name: string
  driver_phone: string
  category_name: string | null
  city_billing_mode: 'commission' | 'package'
  is_online: boolean
  category_ok: boolean
  wallet_ok: boolean
  distance_metres: number | null
  eligible: boolean
  /** Reserved bookings this driver handed back late (or could not be ready for) in the last 30 days. */
  late_releases?: number
  /** Active vehicle on file, and whether a booking made ahead can be reserved on it (right vehicle, usable wallet; online or not). */
  vehicle_category_name?: string | null
  reservable?: boolean
}

export const adminRideApi = {
  stats: async (): Promise<AdminRideStats> => {
    const res = await api.get('/api/v1/admin/rides/stats')
    return res.data as AdminRideStats
  },
  list: async (params: { status?: string; ride_type?: string; search?: string; cashDiscrepancy?: boolean; attention?: boolean; dateFrom?: string; dateTo?: string; cityId?: number; page?: number; limit?: number }): Promise<AdminRidesResponse> => {
    const res = await api.get('/api/v1/admin/rides', { params })
    return res.data as AdminRidesResponse
  },
  upcoming: async (): Promise<AdminUpcomingRideItem[]> => {
    const res = await api.get('/api/v1/admin/rides/upcoming')
    return (res.data as { rides: AdminUpcomingRideItem[] }).rides
  },
  getById: async (rideId: string): Promise<AdminRideDetail> => {
    const res = await api.get(`/api/v1/admin/rides/${rideId}`)
    return res.data as AdminRideDetail
  },
  trail: async (rideId: string): Promise<AdminRideTrailPoint[]> => {
    const res = await api.get(`/api/v1/admin/rides/${rideId}/trail`)
    return (res.data as { points: AdminRideTrailPoint[] }).points
  },
  /** Internal note (1 to 2000 characters), visible to admins only and never edited or deleted. */
  addNote: async (rideId: string, note: string): Promise<{ id: string; note: string; created_at: string; admin_id: string }> => {
    const res = await api.post(`/api/v1/admin/rides/${rideId}/notes`, { note })
    return res.data as { id: string; note: string; created_at: string; admin_id: string }
  },
  /** note is required by the API (10 to 500 characters): it goes into the ride's status history. */
  forceResolve: async (rideId: string, action: 'complete' | 'cancel', note: string): Promise<void> => {
    await api.post(`/api/v1/admin/rides/${rideId}/force-resolve`, { action, note })
  },
  /** `q` searches every driver in the city by name or phone; `online` limits the list to drivers with a live session (the only ones that can be assigned). */
  getAssignCandidates: async (rideId: string, opts: { q?: string; online?: boolean } = {}): Promise<AssignCandidate[]> => {
    const params: Record<string, string> = {}
    if (opts.q) params['q'] = opts.q
    if (opts.online) params['online'] = '1'
    const res = await api.get(`/api/v1/admin/rides/${rideId}/assign-candidates`, { params })
    return (res.data as { candidates: AssignCandidate[] }).candidates
  },
  assignDriver: async (rideId: string, driverId: string, mode: 'request' | 'force', overrideEligibility?: boolean): Promise<{ reserved: boolean }> => {
    const res = await api.post<{ reserved?: boolean }>(`/api/v1/admin/rides/${rideId}/assign`, { driverId, mode, overrideEligibility })
    return { reserved: res.data?.reserved === true }
  },
}

// ─── Users ────────────────────────────────────────────────────────────────────

export interface AdminUserItem {
  id: string
  code: string
  name: string
  phone: string
  email: string | null
  status: string
  rating_avg: string | null
  total_rides: number
  wallet_balance: string
  created_at: string
}

export interface AdminUsersResponse {
  users: AdminUserItem[]
  pagination: { total: number; total_capped?: boolean; page: number; limit: number; pages: number }
}

export const adminUserApi = {
  list: async (params: { status?: string; search?: string; page?: number; limit?: number }): Promise<AdminUsersResponse> => {
    const res = await api.get('/api/v1/admin/users', { params })
    return res.data as AdminUsersResponse
  },
  updateStatus: async (id: string, status: 'active' | 'suspended'): Promise<void> => {
    await api.patch(`/api/v1/admin/users/${id}/status`, { status })
  },
}

// ─── Payments ─────────────────────────────────────────────────────────────────

export interface AdminPaymentItem {
  id: string
  status: string
  channel: string
  /** What the rider paid (the payable). Gross fare = amount + discount_amount. */
  amount: string
  /** Offer discount taken off the gross fare; '0.00' when none. */
  discount_amount?: string
  commission_amount: string
  driver_earning: string
  ride_id: string
  user_name: string
  driver_name: string | null
  created_at: string
}

export interface AdminPaymentsResponse {
  payments: AdminPaymentItem[]
  pagination: { total: number; total_capped?: boolean; page: number; limit: number; pages: number }
}

export const adminPaymentApi = {
  list: async (params: { channel?: string; search?: string; page?: number; limit?: number }): Promise<AdminPaymentsResponse> => {
    const res = await api.get('/api/v1/admin/payments', { params })
    return res.data as AdminPaymentsResponse
  },
}

// ─── Dashboard stats ──────────────────────────────────────────────────────────

export interface AdminDashboardStats {
  total_rides_today: number
  active_drivers_online: number
  revenue_today: number
  open_disputes: number
  completed_rides: number
  cancelled_rides: number
  new_driver_signups: number
  active_trips: number
  rides_last_12h: number[]
}

export const adminStatsApi = {
  get: async (): Promise<AdminDashboardStats> => {
    const res = await api.get('/api/v1/admin/stats')
    return res.data as AdminDashboardStats
  },
}

// ─── Live map ─────────────────────────────────────────────────────────────────

export interface ActiveDriverSession {
  session_id: string
  driver_id: string
  driver_name: string | null
  driver_phone: string
  driver_code: string
  session_status: 'online' | 'on_trip'
  lat: number | null
  lng: number | null
  heading: number | null
  speed_kmph: number | null
  location_updated_at: string | null
  ride_id: string | null
  /** accepted (heading to pickup), driver_arrived (waiting), in_progress, returning; null when the driver has no live ride. */
  ride_status: string | null
  rider_name: string | null
  origin_address: string | null
  destination_address: string | null
  origin_lat: number | null
  origin_lng: number | null
  dest_lat: number | null
  dest_lng: number | null
  vehicle_category: string | null
  category_id: number | null
  city_id: number | null
  city_name: string | null
  vehicle_name: string | null
  number_plate: string | null
}

export interface LiveMapSos {
  id: string; ride_id: string; severity: string; status: 'triggered' | 'acknowledged' | 'responding'
  lat: number | null; lng: number | null; created_at: string; driver_name: string | null; rider_name: string | null
}
export interface LiveMapFlaggedRide {
  ride_id: string; ride_status: string; reason: string | null; flagged_at: string; driver_name: string | null; lat: number | null; lng: number | null
}
/** A pickup nobody has taken: still searching, or ended with no driver in the last 30 minutes. */
export interface LiveMapRequest {
  ride_id: string; kind: 'searching' | 'no_drivers'; address: string | null; created_at: string; lat: number | null; lng: number | null
}
export interface LiveMapAttention { sos: LiveMapSos[]; flagged: LiveMapFlaggedRide[]; requests: LiveMapRequest[] }

export const adminLiveMapApi = {
  getAttention: async (): Promise<LiveMapAttention> => (await api.get('/api/v1/admin/live-map/attention')).data as LiveMapAttention,
}

export const adminSessionsApi = {
  getActive: async (): Promise<ActiveDriverSession[]> => {
    const res = await api.get('/api/v1/admin/sessions/active')
    return (res.data as { sessions: ActiveDriverSession[] }).sessions
  },
}

// ─── Analytics ────────────────────────────────────────────────────────────────

export interface DailyRevenue   { day: string; revenue: number; ride_count: number }
export interface RideFunnel     { requested: number; accepted: number; completed: number; cancelled: number }
export interface TopDriver      { driver_id: string; driver_name: string | null; driver_code: string; trip_count: number; total_earnings: number; rating_avg: string | null }
export interface CityBreakdown  {
  city_name: string; ride_count: number; revenue: number
  cancelled_count: number
  cancellation_rate: number // 0-1
  active_drivers: number
}
export interface CategoryBreakdown { category_name: string; ride_count: number; revenue: number }

export interface AnalyticsSummary {
  period_days: number
  daily_revenue: DailyRevenue[]
  funnel: RideFunnel
  top_drivers: TopDriver[]
  city_breakdown: CityBreakdown[]
  category_breakdown: CategoryBreakdown[]
}

export interface DriverOnboardingFunnel {
  city_name: string
  signed_up: number
  docs_submitted: number
  activated: number
  rejected_or_banned: number
  avg_hours_to_active: number | null
  conversion_pct: number
}

export interface DriverAvailability {
  city_name: string
  total_active: number
  online_now: number
  available_now: number
  availability_pct: number
}

export const adminAnalyticsApi = {
  getSummary: async (period: '7d' | '30d' | '90d'): Promise<AnalyticsSummary> => {
    const res = await api.get('/api/v1/admin/analytics/summary', { params: { period } })
    return res.data as AnalyticsSummary
  },
  getDriverOnboarding: async (period: '7d' | '30d' | '90d'): Promise<DriverOnboardingFunnel[]> => {
    const res = await api.get('/api/v1/admin/analytics/drivers/onboarding', { params: { period } })
    return res.data as DriverOnboardingFunnel[]
  },
  getDriverAvailability: async (): Promise<DriverAvailability[]> => {
    const res = await api.get('/api/v1/admin/analytics/drivers/availability')
    return res.data as DriverAvailability[]
  },
}
