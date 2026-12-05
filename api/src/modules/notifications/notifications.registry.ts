// Every notification type that reaches a driver or rider, and how it is delivered. notifyOwner()
// fills in channel / TTL / collapse tag from here, so callers say WHAT happened and this file
// says HOW it is delivered. `type` on notifyOwner is typed as NotificationType, so an unregistered
// type fails to compile.
//
// channelId must match a channel the app creates at startup (apps/*-mobile/src/services/notifications).
// Android locks a channel's importance at creation, so changing one means a new id (…_v2).
// A type with no channelId lands on the app's `default_v2` channel.
//
// collapse: what a repeat push replaces on the device.
//   'ride_status' one slot per ride for status changes (arrived -> started -> completed...)
//   'ride_type'   one slot per ride + type (a second stop-added replaces the first)
//   'type'        one slot per type (wallet_low_balance never needs to stack)
//   'none'        every push is its own notification
export type Collapse = 'ride_status' | 'ride_type' | 'type' | 'none'

export interface NotificationTypeConfig {
  channelId?: string
  ttlSeconds: number
  collapse: Collapse
}

const HOUR = 3600
const DAY = 86_400

export const NOTIFICATION_TYPES = {
  // ── Ride lifecycle (rider) ──
  ride_accepted:     { channelId: 'ride_updates_v1', ttlSeconds: HOUR, collapse: 'ride_status' },
  driver_arrived:    { channelId: 'ride_updates_v1', ttlSeconds: 600, collapse: 'ride_status' },
  ride_started:      { channelId: 'ride_updates_v1', ttlSeconds: 600, collapse: 'ride_status' },
  ride_completed:    { channelId: 'ride_updates_v1', ttlSeconds: DAY, collapse: 'ride_status' },
  ride_no_drivers:   { channelId: 'ride_updates_v1', ttlSeconds: 1800, collapse: 'ride_status' },
  payment_failed:    { channelId: 'ride_updates_v1', ttlSeconds: DAY, collapse: 'ride_type' },
  // The free minutes at the pickup ran out: stale after 10 minutes (the driver has either been met or left by then).
  pickup_wait_started: { channelId: 'ride_updates_v1', ttlSeconds: 600, collapse: 'ride_type' },
  stop_unreachable:  { channelId: 'ride_updates_v1', ttlSeconds: 1800, collapse: 'ride_type' },
  // ── Advance bookings (rider) ──
  advance_booked:      { channelId: 'ride_updates_v1', ttlSeconds: DAY, collapse: 'ride_type' },
  // 24 h and 1 h reminders share a slot, so the later one replaces the earlier on the device.
  advance_reminder:    { channelId: 'ride_updates_v1', ttlSeconds: 2 * HOUR, collapse: 'ride_type' },
  advance_rescheduled: { channelId: 'ride_updates_v1', ttlSeconds: DAY, collapse: 'ride_type' },
  advance_searching:   { channelId: 'ride_updates_v1', ttlSeconds: HOUR, collapse: 'ride_status' },
  // The driver who took an advance ride dropped out before the trip started: another one is being looked for.
  advance_driver_cancelled: { channelId: 'ride_updates_v1', ttlSeconds: HOUR, collapse: 'ride_status' },
  // Admin reserved a driver for an advance ride: the driver's booking reminders and the ops alerts around it.
  advance_reserved:         { channelId: 'ride_updates_v1', ttlSeconds: HOUR, collapse: 'ride_type' },
  advance_reserve_reminder: { channelId: 'ride_updates_v1', ttlSeconds: HOUR, collapse: 'ride_type' },
  advance_reserve_released: { channelId: 'ride_updates_v1', ttlSeconds: HOUR, collapse: 'ride_type' },
  advance_reserve_alert:    { channelId: 'ride_updates_v1', ttlSeconds: HOUR, collapse: 'ride_type' },
  advance_no_drivers:  { channelId: 'ride_updates_v1', ttlSeconds: DAY, collapse: 'ride_status' },
  advance_cancelled:   { channelId: 'ride_updates_v1', ttlSeconds: DAY, collapse: 'ride_status' },
  // ── Ride lifecycle (rider and driver) ──
  ride_cancelled:    { channelId: 'ride_updates_v1', ttlSeconds: HOUR, collapse: 'ride_status' },
  trip_window_ending: { channelId: 'ride_updates_v1', ttlSeconds: 1800, collapse: 'ride_type' },
  trip_window_ended:  { channelId: 'ride_updates_v1', ttlSeconds: 1800, collapse: 'ride_type' },
  // ── Ride lifecycle (driver) ──
  ride_manual_request: { channelId: 'ride_requests_v2', ttlSeconds: 30, collapse: 'ride_type' },
  // A ride the driver did not ask for: the ride request channel (every app creates it; assignedRideChannel() picks the loud one for phones
  // that registered it), deliverable for the whole 4 minute safety window.
  ride_force_assigned: { channelId: 'ride_requests_v2', ttlSeconds: 300, collapse: 'ride_type' },
  // Visible nudge when the driver's GPS goes silent mid-trip. Short life on purpose: a phone with no signal would get it late, after
  // tracking is already back, and "location stopped" would then be wrong.
  location_paused:   { channelId: 'ride_updates_v1', ttlSeconds: 180, collapse: 'type' },
  // Visible nudge when an idle (no ride) driver is pulled out of matching because their phone went quiet. Short life (3 min) for the same
  // reason as location_paused: a phone in a dead zone gets it late, after tracking is back, and "you are paused" would then be wrong.
  idle_paused:       { channelId: 'ride_updates_v1', ttlSeconds: 180, collapse: 'type' },
  stop_added:        { channelId: 'ride_updates_v1', ttlSeconds: 1800, collapse: 'ride_type' },
  pickup_updated:    { channelId: 'ride_updates_v1', ttlSeconds: 1800, collapse: 'ride_type' },
  // ── Safety ──
  sos_acknowledged:  { channelId: 'ride_updates_v1', ttlSeconds: HOUR, collapse: 'type' },
  // ── Driver account ──
  document_rejected: { channelId: 'account_alerts_v1', ttlSeconds: 7 * DAY, collapse: 'none' },
  document_expiring: { channelId: 'account_alerts_v1', ttlSeconds: 7 * DAY, collapse: 'none' },
  document_expired:  { channelId: 'account_alerts_v1', ttlSeconds: 7 * DAY, collapse: 'none' },
  document_uploaded_by_admin: { channelId: 'account_alerts_v1', ttlSeconds: 7 * DAY, collapse: 'none' },
  profile_corrected: { channelId: 'account_alerts_v1', ttlSeconds: 7 * DAY, collapse: 'type' },
  vehicle_corrected: { channelId: 'account_alerts_v1', ttlSeconds: 7 * DAY, collapse: 'type' },
  account_suspended: { channelId: 'account_alerts_v1', ttlSeconds: 7 * DAY, collapse: 'type' },
  driver_warning:    { channelId: 'account_alerts_v1', ttlSeconds: 7 * DAY, collapse: 'none' },
  wallet_low_balance: { channelId: 'account_alerts_v1', ttlSeconds: DAY, collapse: 'type' },
  session_ended_stale: { ttlSeconds: HOUR, collapse: 'type' },
  verification_required: { channelId: 'account_alerts_v1', ttlSeconds: DAY, collapse: 'type' },
  // Onboarding follow-up: a newer reminder replaces an older one still sitting on the phone.
  kyc_reminder:      { channelId: 'announcements_v1', ttlSeconds: 2 * DAY, collapse: 'type' },
  // ── Admin broadcasts (optional categories; see notification_preferences) ──
  announcement:      { channelId: 'announcements_v1', ttlSeconds: DAY, collapse: 'none' },
  offer:             { channelId: 'offers_v1', ttlSeconds: DAY, collapse: 'none' },
} as const satisfies Record<string, NotificationTypeConfig>

export type NotificationType = keyof typeof NOTIFICATION_TYPES

// Chat bypasses notifyOwner (no feed row) but still gets its own channel and a short life.
export const CHAT_PUSH = { channelId: 'chat_v1', ttlSeconds: HOUR } as const

export function pushDefaults(type: NotificationType, rideId?: bigint): { channelId?: string; ttlSeconds: number; tag?: string } {
  // Compile-time typing covers our own callers; a stale or hand-cast type still must not crash the
  // push (the feed row is already written). Unregistered = default channel, 1 day, no collapse.
  const cfg: NotificationTypeConfig = (NOTIFICATION_TYPES as Record<string, NotificationTypeConfig>)[type] ?? { ttlSeconds: DAY, collapse: 'none' }
  let tag: string | undefined
  if (cfg.collapse === 'ride_status' && rideId !== undefined) tag = `ride-${rideId}-status`
  else if (cfg.collapse === 'ride_type' && rideId !== undefined) tag = `ride-${rideId}-${type}`
  else if (cfg.collapse === 'type') tag = type
  return { ...(cfg.channelId !== undefined ? { channelId: cfg.channelId } : {}), ttlSeconds: cfg.ttlSeconds, ...(tag !== undefined ? { tag } : {}) }
}
