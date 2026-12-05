import type { SystemConfig } from './system-config-api'

// Presentation + validation model for the System Config page. The database only knows
// key / value / valueType / description; everything an admin actually needs to act safely
// (a human name, which group it belongs to, its unit, whether it hits live money) lives
// here. Keys missing from META still appear, under "Other" and humanised, so adding a key
// in a migration never makes it disappear from the admin UI.
//
// Numeric ranges are NOT duplicated here: the API owns them (api/src/lib/system-config-bounds.ts)
// and returns min/max on each row.

export type GroupId = 'payments' | 'payouts' | 'cash' | 'masking' | 'drivers' | 'onboarding' | 'rewards' | 'app' | 'other' | 'legacy'
export type Kind = 'switch' | 'number' | 'text' | 'json'

export interface Group { id: GroupId; title: string; blurb: string }

export const GROUPS: readonly Group[] = [
  { id: 'payments', title: 'Payments & fees',         blurb: 'Commission, the payment gateway and tax withholding.' },
  { id: 'payouts',  title: 'Driver payouts & wallet', blurb: 'How and when drivers get paid.' },
  { id: 'cash',     title: 'Cash collection',         blurb: 'Rules for rides paid in cash.' },
  { id: 'masking',  title: 'Call masking',            blurb: 'Private calls between riders and drivers.' },
  { id: 'drivers',  title: 'Driver conduct',          blurb: 'Warnings and automatic suspension.' },
  { id: 'onboarding', title: 'Driver onboarding',    blurb: 'Reminders for drivers who stop partway through verification. See who was reached under Drivers > Onboarding follow-up.' },
  { id: 'rewards',  title: 'Rewards & referrals',     blurb: 'Cashback and sign-up bonuses.' },
  { id: 'app',      title: 'App updates',            blurb: 'Ask or require riders and drivers to update their app.' },
  { id: 'other',    title: 'Other',                   blurb: 'Settings without a dedicated group yet.' },
  { id: 'legacy',   title: 'Unused (legacy)',         blurb: 'Kept in the database but no longer read by the platform.' },
]

interface Meta {
  title: string
  help: string
  group: GroupId
  /** Override when the DB valueType is misleading (e.g. a boolean stored as `string`). */
  kind?: Kind
  prefix?: string
  suffix?: string
  /** Changes take effect on live rides / payments, so review asks for an extra acknowledgement. */
  critical?: boolean
}

const LEGACY_HELP = 'Not read by the platform since call masking moved to bulksmsplans.'

// Order of definition = display order inside a group.
const META: Record<string, Meta> = {
  commission_percent:       { group: 'payments', title: 'Platform commission', help: 'Share of each fare that Ocar keeps.', suffix: '%', critical: true },
  instant_payout_fee:       { group: 'payments', title: 'Instant cash-out fee', help: 'Flat fee charged when a driver cashes out instantly.', prefix: '₹' },
  mobile_payments_enabled:  { group: 'payments', kind: 'switch', title: 'Driver app payments (PayU)', help: 'Lets drivers top up their wallet and buy packages inside the app. Off refuses new payments straight away; payments already in flight still finish. Keep off until the PayU keys on the server are the ones you intend.', critical: true },
  razorpay_enabled:         { group: 'payments', title: 'Razorpay payments', help: 'Lets riders pay online through Razorpay.', critical: true },
  tds_rate_with_pan_pct:    { group: 'payments', title: 'TDS rate (PAN verified)', help: 'Section 194-O tax withheld when the driver’s PAN is verified.', suffix: '%', critical: true },
  tds_rate_without_pan_pct: { group: 'payments', title: 'TDS rate (no PAN)', help: 'Section 194-O tax withheld when PAN isn’t verified or on file.', suffix: '%', critical: true },

  driver_payouts_enabled:        { group: 'payouts', title: 'Instant cash-out', help: 'Shows “Cash Out Now” in the driver app and accepts payout requests. Keep off until RazorpayX payouts are verified.', critical: true },
  payout_hold_hours:             { group: 'payouts', title: 'Earnings hold period', help: 'Hours before cleared earnings become payable.', suffix: ' hours' },
  settlement_auto_approve_limit: { group: 'payouts', title: 'Auto-approve settlement limit', help: 'Scheduled settlement batches below this total advance without manual approval.', prefix: '₹', critical: true },
  driver_minimum_balance:        { group: 'payouts', title: 'Minimum wallet balance to go online', help: 'A driver below this balance can’t go online. A large negative number turns the check off.', prefix: '₹', critical: true },

  cash_collection_enabled:   { group: 'cash', kind: 'switch', title: 'Confirm cash collection', help: 'Cash rides need the driver to confirm the amount collected before settling. Off settles automatically at trip end.', critical: true },
  cash_collection_tolerance: { group: 'cash', kind: 'number', title: 'Cash discrepancy tolerance', help: 'A difference between collected cash and the fare above this many rupees is flagged for review.', prefix: '₹' },

  call_masking_enabled:            { group: 'masking', title: 'Masked calling', help: 'Kill switch. Keep off until bulksmsplans IVR credit is loaded and verified end to end.', critical: true },
  call_masking_max_calls_per_ride: { group: 'masking', title: 'Calls per ride', help: 'Maximum masked-call attempts for one ride, to blunt repeat-dial abuse.', suffix: ' calls' },
  call_masking_credit_floor:       { group: 'masking', title: 'Credit floor', help: 'If IVR credit drops below this, masking switches itself off until re-enabled.', prefix: '₹' },

  kyc_reminders_enabled: { group: 'onboarding', kind: 'switch', title: 'Onboarding reminders', help: 'Sends up to three reminders, between 10:00 and 21:00 India time, to drivers who stopped partway through verification. Off until switched on.' },
  kyc_catchup_enabled:   { group: 'onboarding', kind: 'switch', title: 'Also remind earlier drivers', help: 'Drivers who stopped before reminders started, and are already past the pause day, get the same three reminders, counted from the first one. Needs “Onboarding reminders” on. Off until switched on.' },
  kyc_reminder_day_1:    { group: 'onboarding', title: 'First reminder', help: 'Days after the driver’s last step. Must be before the second.', suffix: ' days' },
  kyc_reminder_day_2:    { group: 'onboarding', title: 'Second reminder', help: 'Days after the driver’s last step. Must be before the third.', suffix: ' days' },
  kyc_reminder_day_3:    { group: 'onboarding', title: 'Last reminder', help: 'Days after the driver’s last step. Must be before the pause day.', suffix: ' days' },
  kyc_banner_base_url:   { group: 'onboarding', kind: 'text', title: 'Reminder picture folder', help: 'Public https folder holding kyc-step-0.png to kyc-step-3.png (no trailing slash). Leave empty to send reminders without a picture.' },
  kyc_pause_day:         { group: 'onboarding', title: 'Pause the application', help: 'Days after the driver’s last step when reminders stop. Nothing is deleted; they can resume any time.', suffix: ' days' },

  driver_warning_suspend_threshold: { group: 'drivers', title: 'Warnings before auto-suspension', help: 'Warnings inside the window that automatically suspend a driver.', suffix: ' warnings' },
  driver_warning_window_days:       { group: 'drivers', title: 'Warning window', help: 'How far back warnings are counted.', suffix: ' days' },
  driver_idle_pause_seconds:        { group: 'drivers', title: 'Pause a silent driver after', help: 'A driver whose app has gone quiet stops getting ride offers after this long. They resume on their own when the app is heard from again.', suffix: ' seconds' },
  driver_idle_offline_minutes:      { group: 'drivers', title: 'End a silent driver’s session after', help: 'A driver silent for this long is taken offline and told so. Must be longer than the pause period (it is raised to pause + 1 minute if not).', suffix: ' minutes' },

  assignment_unseen_alert_enabled: { group: 'drivers', kind: 'switch', title: 'Alert when an assigned ride is not seen', help: 'Tells ops if a driver has not answered a ride given to them within 2 minutes. Switch on only after the driver app that can answer has rolled out.' },
  native_pinger_enabled:   { group: 'drivers', kind: 'switch', title: 'Native pinger', help: 'Master switch for the native keep-alive in the driver app. Off: no driver is put on it and any already on it falls back to the normal path on its next ping. Off until switched on.', critical: true },
  native_pinger_percent:   { group: 'drivers', kind: 'number', title: 'Native pinger share of drivers', help: 'Share of drivers put on the native pinger, always the same drivers. Needs the master switch on. 0 = nobody.', suffix: '%', critical: true },
  native_pinger_min_version: { group: 'drivers', kind: 'text', title: 'Native pinger minimum app version', help: 'Lowest driver app version that may use it, like 1.6.0.' },
  native_pinger_brands_off: { group: 'drivers', kind: 'text', title: 'Phone brands kept off it', help: 'Lowercase brands separated by commas, e.g. xiaomi,vivo. Empty keeps none off.' },
  native_pinger_force_driver_ids: { group: 'drivers', kind: 'text', title: 'Drivers always on it (test phones)', help: 'Driver ids separated by commas. Still needs the master switch on.' },
  native_pinger_deny_driver_ids:  { group: 'drivers', kind: 'text', title: 'Drivers never on it', help: 'Driver ids separated by commas. Wins over everything else.' },
  driver_match_grace_seconds: { group: 'drivers', kind: 'number', title: 'Keep matching a silent driver for', help: 'After a driver is paused for silence they can still be sent ride offers for this long. Raise it only while watching accept times.', suffix: ' seconds' },

  cashback_ride_percent:   { group: 'rewards', title: 'Cashback per ride', help: 'Cashback credited to riders on each completed ride.', suffix: '%' },
  cashback_expiry_days:    { group: 'rewards', title: 'Cashback expiry', help: 'Days before unused cashback credits expire.', suffix: ' days' },
  referral_referrer_bonus: { group: 'rewards', title: 'Referrer bonus', help: 'Credited to the existing user when their referral takes a first ride.', prefix: '₹' },
  referral_referee_bonus:  { group: 'rewards', title: 'New-user bonus', help: 'Credited to the new user on their first ride.', prefix: '₹' },

  app_update_enabled: { group: 'app', kind: 'switch', title: 'App update prompts', help: 'Master switch. Off stops every update prompt and the forced-update block within about 30 minutes (right away for anyone already blocked). Use it if a wrong version was typed.', critical: true },
  app_update_rider_android_recommended:  { group: 'app', kind: 'text', title: 'Rider (Android): suggest update below', help: 'Riders on an older version are asked to update and can dismiss it. 0.0.0 = never ask. Cannot go below the require-update version.' },
  app_update_rider_android_min:          { group: 'app', kind: 'text', title: 'Rider (Android): require update below', help: 'Anyone below this version must update before booking. Only raise it to a version that is 100% rolled out on the store. Cannot be above the suggest-update version, so raise that first.', critical: true },
  app_update_driver_android_recommended: { group: 'app', kind: 'text', title: 'Driver (Android): suggest update below', help: 'Drivers on an older version are asked to update and can dismiss it. 0.0.0 = never ask. Cannot go below the require-update version.' },
  app_update_driver_android_min:         { group: 'app', kind: 'text', title: 'Driver (Android): require update below', help: 'Anyone below this version must update before going online. Only raise it to a version that is 100% rolled out on the store. Cannot be above the suggest-update version, so raise that first.', critical: true },
  app_update_rider_ios_recommended:  { group: 'app', kind: 'text', title: 'Rider (iOS): suggest update below', help: 'Riders on an older version are asked to update and can dismiss it. 0.0.0 = never ask. Cannot go below the require-update version.' },
  app_update_rider_ios_min:          { group: 'app', kind: 'text', title: 'Rider (iOS): require update below', help: 'Anyone below this version must update before booking. Only raise it to a version that is live on the App Store. Cannot be above the suggest-update version, so raise that first.', critical: true },
  app_update_driver_ios_recommended: { group: 'app', kind: 'text', title: 'Driver (iOS): suggest update below', help: 'Drivers on an older version are asked to update and can dismiss it. 0.0.0 = never ask. Cannot go below the require-update version.' },
  app_update_driver_ios_min:         { group: 'app', kind: 'text', title: 'Driver (iOS): require update below', help: 'Anyone below this version must update before going online. Only raise it to a version that is live on the App Store. Cannot be above the suggest-update version, so raise that first.', critical: true },

  exotel_masking_enabled:         { group: 'legacy', title: 'Exotel masked calling', help: LEGACY_HELP },
  exotel_max_calls_per_ride:      { group: 'legacy', title: 'Exotel calls per ride', help: LEGACY_HELP, suffix: ' calls' },
  exotel_call_time_limit_seconds: { group: 'legacy', title: 'Exotel call time limit', help: LEGACY_HELP, suffix: ' seconds' },
  exotel_daily_budget_inr:        { group: 'legacy', title: 'Exotel daily budget', help: LEGACY_HELP, prefix: '₹' },
}

const META_ORDER = new Map(Object.keys(META).map((k, i) => [k, i]))

export interface Resolved {
  config: SystemConfig
  title: string
  help: string
  group: GroupId
  kind: Kind
  prefix: string
  suffix: string
  critical: boolean
}

function humanise(key: string): string {
  const s = key.replace(/_/g, ' ').trim()
  return s.charAt(0).toUpperCase() + s.slice(1)
}

export function resolve(config: SystemConfig): Resolved {
  const meta = META[config.key]
  const inferred: Kind =
    config.valueType === 'boolean' ? 'switch'
    : config.valueType === 'integer' || config.valueType === 'decimal' ? 'number'
    : config.valueType === 'json' ? 'json'
    : 'text'
  return {
    config,
    title: meta?.title ?? humanise(config.key),
    help: meta?.help ?? config.description ?? '',
    group: meta?.group ?? 'other',
    kind: meta?.kind ?? inferred,
    prefix: meta?.prefix ?? '',
    suffix: meta?.suffix ?? '',
    critical: meta?.critical ?? false,
  }
}

/** Grouped, ordered, optionally search-filtered. Empty groups are dropped. */
export function buildSections(configs: SystemConfig[], query: string): Array<{ group: Group; items: Resolved[] }> {
  const q = query.trim().toLowerCase()
  const resolved = configs.map(resolve)
  return GROUPS.map(group => {
    const items = resolved
      .filter(r => r.group === group.id)
      .filter(r => q === '' || [r.title, r.help, r.config.key, group.title].some(s => s.toLowerCase().includes(q)))
      .sort((a, b) =>
        (META_ORDER.get(a.config.key) ?? 1e6) - (META_ORDER.get(b.config.key) ?? 1e6) ||
        a.config.key.localeCompare(b.config.key))
    return { group, items }
  }).filter(s => s.items.length > 0)
}

/** Inline validation for a draft value; null = OK. Mirrors (never replaces) the API's checks. */
export function validateDraft(r: Resolved, draft: string): string | null {
  const { config } = r
  switch (r.kind) {
    case 'switch':
      return draft === 'true' || draft === 'false' ? null : 'Choose on or off'
    case 'number': {
      const t = draft.trim()
      if (t === '') return 'Enter a value'
      const whole = config.valueType === 'integer'
      if (!(whole ? /^-?\d+$/.test(t) : /^-?\d+(\.\d+)?$/.test(t))) return whole ? 'Whole numbers only' : 'Enter a number'
      const n = Number(t)
      if (config.min !== null && config.max !== null && (n < config.min || n > config.max)) {
        return `Must be between ${config.min.toLocaleString('en-IN')} and ${config.max.toLocaleString('en-IN')}`
      }
      return null
    }
    case 'json':
      try { JSON.parse(draft); return null } catch { return 'Must be valid JSON' }
    default:
      return draft.trim() === '' ? 'Enter a value' : null
  }
}

/** Human display of a stored value, with its unit. */
export function formatValue(r: Resolved, value: string): string {
  if (r.kind === 'switch') return value === 'true' ? 'On' : 'Off'
  if (r.kind === 'number') {
    const n = Number(value)
    const shown = Number.isFinite(n) ? n.toLocaleString('en-IN') : value
    return `${r.prefix}${shown}${r.suffix}`
  }
  return value.length > 48 ? `${value.slice(0, 47)}…` : value
}

export function relativeTime(iso: string, now: number = Date.now()): string {
  const diff = now - new Date(iso).getTime()
  if (!Number.isFinite(diff)) return ''
  const min = Math.floor(diff / 60_000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min} min ago`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} h ago`
  const d = Math.floor(h / 24)
  if (d < 30) return `${d} d ago`
  return new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
}
