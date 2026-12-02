import { createHttpError, httpError } from '@/lib/errors'
import { resolvePersonName } from '@/lib/person-name'
import { AppErrors } from '@/constants/errors'
import { validateTierFields } from '@/modules/packages/package-tier-rules'
import { getPresignedUrl } from '@/lib/storage'
import * as repo from './admin.repository'
import { forgetAdminPrincipal } from './admin-lifecycle.service'
import type { DriverStatus, UpdateDriverStatusPayload, UpdateDriverProfilePayload, UpdateDriverVehiclePayload, CityBoundaryGeoJson, CityBoundaryAnalysis, CityBoundaryWrite } from './admin.types'
import { cityBoundaryGeoJsonSchema } from './admin.types'
import { CITY_BOUNDARY_MIN_AREA_KM2, CITY_BOUNDARY_MAX_AREA_KM2 } from '@/constants/limits'
import { forceResolveRide as resolveStuckRide, getRideAssignCandidates as getAssignCandidatesForRide, adminAssignDriver, goOffline } from '@/modules/rides/rides.service'
import { getActiveSession } from '@/modules/rides/rides.repository'
import { getRideStops } from '@/modules/rides/rides.repository'
import { listMessages as listRideMessages } from '@/modules/ride-chat/ride-chat.repository'
import { notifyOwner } from '@/modules/notifications/notifications.service'
import { renderTemplate } from '@/modules/notifications/templates.service'
import { notificationsQueue } from '@/jobs/queues'
import { recordAuditLog } from '@/lib/audit-log'
import { logger } from '@/lib/logger'
import { withTripWindow } from '@/lib/trip-window'
import { packagePricing } from '@/modules/packages/package-money'
import { getPackageGstPercent } from '@/modules/packages/packages.service'
import { hasAllRequiredDocsApproved, findDriverById } from '@/modules/drivers/drivers.repository'
import { getDeviceHealth } from '@/modules/drivers/device-health.repository'
import { checkCategoryCapacity } from '@/modules/vehicles/category-capacity'
import { checkCategorySlug, checkCategorySlugChange } from '@/modules/vehicles/category-slug'

export function docLabel(docType: string): string {
  return docType.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

// Shared by rejectDriverDoc/rejectVehicleDoc — one place for the tiered
// copy/escalation logic so both routes stay in sync (see 097_document_
// rejection_escalation.sql for why follow_up_note is composed here rather
// than as separate template rows: the template system only substitutes
// flat {{var}}s, no conditionals).
async function notifyDocumentRejected(driverId: bigint, docType: string, note: string, rejectionCount: number) {
  const followUpNote =
    rejectionCount <= 1 ? '' :
    rejectionCount === 2 ? ' This is the 2nd time. Check the requirements carefully before resubmitting.' :
    ` This document has been rejected ${rejectionCount} times. Our support team has been notified and will reach out. You can also contact support directly.`

  // Strip trailing punctuation from the admin's note -- the template already
  // supplies the period after {{reason}}, and an admin note ending in its
  // own "." produced a visible ".." in every rejection notification.
  const reason = note.trim().replace(/[.!?]+$/, '')

  const { subject, body } = await renderTemplate('document_rejected', 'push', {
    doc_name: docLabel(docType), reason, follow_up_note: followUpNote,
  })
  await notifyOwner({
    ownerType: 'driver', ownerId: driverId, type: 'document_rejected',
    title: subject ?? 'Document Rejected', body, payload: { path: '/profile/documents' },
  })

  if (rejectionCount >= 3) {
    const driver = await findDriverById(driverId)
    if (driver) {
      await notificationsQueue.add('document_rejection_escalated', {
        driverId: driverId.toString(), driverName: driver.full_name ?? driver.phone, driverPhone: driver.phone,
        docName: docLabel(docType), rejectionCount: String(rejectionCount),
      })
    }
  }
}

const VALID_STATUSES = new Set<DriverStatus>(['pending_docs', 'pending_approval', 'active', 'suspended', 'banned', 'docs_rejected'])

const MAX_FILTER_IDS = 50

// "1,2,none" -> ids + noCity flag. Anything else is a 400, never silently dropped.
function parseIdList(raw: string | undefined, allowNone: boolean): { ids: number[]; none: boolean } {
  const out = { ids: [] as number[], none: false }
  if (raw === undefined || raw === '') return out
  const parts = raw.split(',')
  if (parts.length > MAX_FILTER_IDS) throw createHttpError(AppErrors.VALIDATION_ERROR)
  for (const part of parts) {
    if (allowNone && part === 'none') out.none = true
    else if (/^[1-9]\d{0,14}$/.test(part)) out.ids.push(Number(part))
    else throw createHttpError(AppErrors.VALIDATION_ERROR)
  }
  return out
}

type DriverListQuery = { status?: string; search?: string; city?: string; vehicle?: string }

// The list and the CSV export read the same filters, so the file always matches what is on screen.
function driverFilters(query: DriverListQuery): Parameters<typeof repo.exportDrivers>[0] {
  const city = parseIdList(query.city, true)
  const vehicle = parseIdList(query.vehicle, false)
  const f: Parameters<typeof repo.exportDrivers>[0] = {}
  // 'docs_review' is a tab, not a driver status: active/suspended drivers with a required doc waiting for review.
  if (query.status === 'docs_review') f.docsToReview = true
  // 'doc_issues' is a tab too: active drivers a document keeps offline (expired / rejected / waiting for review / missing).
  else if (query.status === 'doc_issues') f.docIssues = true
  else if (query.status !== undefined) f.status = query.status
  if (query.search !== undefined) f.search = query.search
  if (city.ids.length) f.cityIds = city.ids
  if (city.none) f.includeNoCity = true
  if (vehicle.ids.length) f.categoryIds = vehicle.ids
  return f
}

export async function listDrivers(query: DriverListQuery & { page?: number; limit?: number }) {
  const limit = Math.min(query.limit ?? 20, 100)
  const page  = Math.max(query.page ?? 1, 1)
  const offset = (page - 1) * limit

  const { rows, total, summary, facets } = await repo.listDrivers({ ...driverFilters(query), limit, offset })

  return {
    drivers: rows,
    pagination: { total, page, limit, pages: Math.ceil(total / limit) },
    summary,
    facets,
  }
}

export async function exportDrivers(query: DriverListQuery, max: number) {
  const filters = driverFilters(query)
  return { filters, rows: await repo.exportDrivers(filters, max) }
}

export async function getDriver(id: bigint) {
  const driver = await repo.getDriverById(id)
  if (!driver) throw createHttpError(AppErrors.NOT_FOUND)

  const [signedDocs, signedVehicleDocs, deviceHealth] = await Promise.all([
    Promise.all(driver.documents.map(async (doc) => ({
      ...doc,
      file_url: await getPresignedUrl(doc.file_url),
    }))),
    Promise.all(driver.vehicle_documents.map(async (doc) => ({
      ...doc,
      file_url: await getPresignedUrl(doc.file_url),
    }))),
    // The phone and tracking panel is a diagnostic: if it cannot be read the driver page still opens, without it.
    getDeviceHealth(id).catch((err: unknown) => { logger.warn({ err, driverId: id.toString() }, 'driver device health not read'); return null }),
  ])

  return { ...driver, documents: signedDocs, vehicle_documents: signedVehicleDocs, device_health: deviceHealth }
}

export async function listDriverRides(driverId: bigint, query: { page?: number; limit?: number }) {
  const limit = Math.min(query.limit ?? 20, 100)
  const page = Math.max(query.page ?? 1, 1)
  const { rows, total } = await repo.listDriverRides(driverId, limit, (page - 1) * limit)
  return { rides: rows, pagination: { total, page, limit, pages: Math.ceil(total / limit) } }
}

export async function listDriverPayments(driverId: bigint, query: { page?: number; limit?: number }) {
  const limit = Math.min(query.limit ?? 20, 100)
  const page = Math.max(query.page ?? 1, 1)
  const { rows, total, totalCapped } = await repo.listDriverPayments(driverId, limit, (page - 1) * limit)
  return { payments: rows, pagination: { total, total_capped: totalCapped, page, limit, pages: Math.ceil(total / limit) } }
}

export async function updateDriverStatus(
  driverId: bigint,
  adminId: bigint,
  currentStatus: DriverStatus,
  payload: UpdateDriverStatusPayload,
  ipAddress?: string | null
) {
  if (!VALID_STATUSES.has(payload.status)) {
    throw createHttpError(AppErrors.VALIDATION_ERROR)
  }

  // Cannot move an active driver backward into pre-approval states
  const backwardTransitions = new Set(['pending_docs', 'pending_approval', 'docs_rejected'])
  if (currentStatus === 'active' && backwardTransitions.has(payload.status)) {
    throw createHttpError(AppErrors.VALIDATION_ERROR)
  }

  // Activation must go through document review — cannot flip a driver to
  // 'active' with required documents missing or unapproved. This is the one
  // choke point every "Activate" UI (doc modal, driver detail, drivers list)
  // routes through, so the check lives here rather than being duplicated
  // (and inevitably drifting) across three frontend surfaces.
  if (payload.status === 'active' && currentStatus !== 'active') {
    if (!(await hasAllRequiredDocsApproved(driverId))) {
      throw httpError(422, 'Cannot activate driver. Required documents are not all approved yet.', 'DOCS_INCOMPLETE')
    }
  }

  // When rejecting docs, reset onboarding_step so driver lands on the documents page
  const onboardingStep = payload.status === 'docs_rejected' ? 'documents' : undefined
  await repo.updateDriverStatus(driverId, adminId, currentStatus, payload.status, payload.reason, onboardingStep, ipAddress)

  // A suspended or banned driver must not stay on the map as online. A session on a trip is left alone so the
  // passenger is not stranded; the status check already blocks new offers.
  if (payload.status === 'suspended' || payload.status === 'banned') {
    try {
      const active = await getActiveSession(driverId)
      if (active?.status === 'online') await goOffline(driverId, `admin_${payload.status}`)
    } catch (err) {
      logger.warn({ err, driverId: driverId.toString() }, 'could not end driver session after status change')
    }
  }
}

// Hard delete — irreversible, cascades to every ride/payment/rating/session
// row the driver ever touched (see repo.deleteDriver for the full table
// list). Requires the admin to retype the driver's own phone number as a
// deliberate speed bump against fat-fingering the wrong row in the list.
export async function deleteDriver(
  driverId: bigint,
  adminId: bigint,
  reason: string,
  confirmPhone: string,
  ipAddress: string | null
): Promise<void> {
  if (!reason || reason.trim().length < 10) {
    throw httpError(422, 'A reason (at least 10 characters) is required to delete a driver', AppErrors.VALIDATION_ERROR.code)
  }
  const driver = await repo.getDriverById(driverId)
  if (!driver) throw createHttpError(AppErrors.NOT_FOUND)
  if (confirmPhone !== driver.phone) {
    throw httpError(422, "Confirmation phone number doesn't match this driver.", AppErrors.VALIDATION_ERROR.code)
  }
  await repo.deleteDriver(driverId, adminId, reason.trim(), ipAddress)
}

export async function updateDriverProfile(
  driverId: bigint,
  adminId: bigint,
  payload: UpdateDriverProfilePayload,
  ipAddress: string | null
) {
  if (!payload.reason || payload.reason.trim().length < 10) {
    throw httpError(422, 'A reason (at least 10 characters) is required to correct driver details', AppErrors.VALIDATION_ERROR.code)
  }
  const { reason, ...fields } = payload
  if (Object.keys(fields).length === 0) {
    throw createHttpError(AppErrors.VALIDATION_ERROR)
  }

  // getDriverById masks aadhaar_number as 'XXXX-XXXX-1234' before it ever
  // reaches an admin — reject that shape outright so a client that echoes
  // the masked value back (e.g. saving an edit form without touching the
  // field) can never overwrite the real Aadhaar number with the mask.
  if (fields.aadhaar_number !== undefined && /^X{4}-X{4}-\d{4}$/.test(fields.aadhaar_number)) {
    throw httpError(422, 'Enter the full Aadhaar number, not the masked value', AppErrors.VALIDATION_ERROR.code)
  }

  if (fields.full_name !== undefined) {
    fields.full_name = await resolvePersonName(fields.full_name, { min: 2, max: 120 }, async () => (await findDriverById(driverId))?.full_name)
  }

  await repo.updateDriverProfile(driverId, adminId, fields, reason, ipAddress)

  await notifyOwner({
    ownerType: 'driver',
    ownerId: driverId,
    type: 'profile_corrected',
    title: 'Profile updated',
    body: 'Your profile details were updated by Ocar support to match your documents.',
    payload: { route: 'profile' },
  })
}

export async function updateDriverVehicle(
  driverId: bigint,
  vehicleId: bigint,
  adminId: bigint,
  payload: UpdateDriverVehiclePayload,
  ipAddress: string | null
) {
  if (!payload.reason || payload.reason.trim().length < 10) {
    throw httpError(422, 'A reason (at least 10 characters) is required to correct vehicle details', AppErrors.VALIDATION_ERROR.code)
  }
  const { reason, category_id, brand_id, model_id, ...rest } = payload

  const fields: Parameters<typeof repo.updateDriverVehicle>[2] = { ...rest }
  if (category_id !== undefined) {
    if (!/^\d+$/.test(category_id)) throw httpError(422, 'category_id must be a valid id', AppErrors.VALIDATION_ERROR.code)
    fields.category_id = BigInt(category_id)
  }
  if (brand_id !== undefined) {
    if (!/^\d+$/.test(brand_id)) throw httpError(422, 'brand_id must be a valid id', AppErrors.VALIDATION_ERROR.code)
    fields.brand_id = BigInt(brand_id)
  }
  if (model_id !== undefined) {
    if (model_id && !/^\d+$/.test(model_id)) throw httpError(422, 'model_id must be a valid id', AppErrors.VALIDATION_ERROR.code)
    fields.model_id = model_id ? BigInt(model_id) : null
  }

  if (Object.keys(fields).length === 0) {
    throw createHttpError(AppErrors.VALIDATION_ERROR)
  }

  await repo.updateDriverVehicle(vehicleId, adminId, fields, reason, ipAddress)

  await notifyOwner({
    ownerType: 'driver',
    ownerId: driverId,
    type: 'vehicle_corrected',
    title: 'Vehicle details updated',
    body: 'Your vehicle details were updated by Ocar support to match your registration.',
    payload: { route: 'vehicle' },
  })
}

// ─── Admin accounts ───────────────────────────────────────────────────────────

export async function listAdminAccounts() { return repo.listAdminAccounts() }

export async function setAdminStatus(params: {
  targetId: bigint
  status: 'active' | 'suspended'
  actingAdminId: bigint
  ipAddress: string | null
}) {
  if (params.status !== 'active' && params.status !== 'suspended') {
    throw createHttpError(AppErrors.VALIDATION_ERROR)
  }
  if (params.targetId === params.actingAdminId) {
    throw httpError(422, 'You cannot change your own admin status', AppErrors.VALIDATION_ERROR.code)
  }

  const updated = await repo.setAdminStatus(params)
  if (!updated) throw createHttpError(AppErrors.NOT_FOUND)
  await forgetAdminPrincipal(params.targetId) // suspended or reactivated from their next request, not up to 20 seconds later
  return updated
}

// ─── Vehicle management ───────────────────────────────────────────────────────

export async function listCategories() { return repo.listAdminCategories() }

export async function createCategory(data: {
  slug: string; display_name: string; max_passengers: number; luggage_capacity: number; is_active: boolean
}) {
  if (!data.slug || !data.display_name) throw createHttpError(AppErrors.VALIDATION_ERROR)
  checkCategorySlug(data.slug)
  checkCategorySlugChange(null, data.slug)
  checkCategoryCapacity(data)
  return repo.createCategory(data)
}

export async function updateCategory(id: bigint, data: {
  slug?: string; display_name?: string; max_passengers?: number; luggage_capacity?: number; is_active?: boolean
}) {
  // A slug may be corrected (e.g. luxury-van -> luxury_van). Rides, rates, vehicles and drivers all point at the category's id, so they do not move; but a few
  // built-in slugs are read by code as identifiers, so those cannot be renamed (see PROTECTED_CATEGORY_SLUGS). A clash with another category's slug is the
  // database's unique check (409).
  if (data.slug !== undefined) {
    checkCategorySlug(data.slug)
    const current = await repo.getCategorySlug(id)
    if (current === null) throw createHttpError(AppErrors.NOT_FOUND)
    checkCategorySlugChange(current, data.slug)
  }
  checkCategoryCapacity(data)
  const updated = await repo.updateCategory(id, data)
  if (!updated) throw createHttpError(AppErrors.NOT_FOUND)
  return updated
}

export async function listBrands() { return repo.listAdminBrands() }

export async function createBrand(data: { name: string; is_active: boolean }) {
  if (!data.name) throw createHttpError(AppErrors.VALIDATION_ERROR)
  return repo.createBrand(data)
}

export async function updateBrand(id: bigint, data: { name?: string; is_active?: boolean }) {
  const updated = await repo.updateBrand(id, data)
  if (!updated) throw createHttpError(AppErrors.NOT_FOUND)
  return updated
}

export async function listModels(brandId?: string) {
  return repo.listAdminModels(brandId ? BigInt(brandId) : undefined)
}

const MODEL_FUELS = ['petrol', 'diesel', 'cng', 'electric']

// null / empty = the model is not restricted. Anything else must be a set of known fuel types.
function parseModelFuels(raw: unknown): string[] | null {
  if (raw === null || raw === undefined) return null
  if (!Array.isArray(raw) || raw.some((f) => typeof f !== 'string' || !MODEL_FUELS.includes(f))) {
    throw httpError(422, 'Fuel types must be petrol, diesel, cng or electric.', AppErrors.VALIDATION_ERROR.code)
  }
  return raw.length === 0 ? null : [...new Set(raw as string[])]
}

export async function createModel(data: {
  brand_id: string; name: string; typical_category_id?: string | null; fuel_types?: unknown; is_active: boolean
}) {
  if (!data.brand_id || !data.name) throw createHttpError(AppErrors.VALIDATION_ERROR)
  // The category is what a driver of this model is registered under, so a model cannot exist without one.
  if (!data.typical_category_id) throw httpError(422, 'Choose the category for this model.', AppErrors.VALIDATION_ERROR.code)
  return repo.createModel({
    brand_id: BigInt(data.brand_id),
    name: data.name,
    typical_category_id: BigInt(data.typical_category_id),
    fuel_types: parseModelFuels(data.fuel_types),
    is_active: data.is_active,
  })
}

export async function updateModel(id: bigint, data: {
  name?: string; typical_category_id?: string | null; fuel_types?: unknown; is_active?: boolean
}) {
  const payload: Parameters<typeof repo.updateModel>[1] = {}
  if (data.name !== undefined) payload.name = data.name
  if ('typical_category_id' in data) {
    if (!data.typical_category_id) throw httpError(422, 'A model needs a category.', AppErrors.VALIDATION_ERROR.code)
    payload.typical_category_id = BigInt(data.typical_category_id)
  }
  if ('fuel_types' in data) payload.fuel_types = parseModelFuels(data.fuel_types)
  if (data.is_active !== undefined) payload.is_active = data.is_active
  const updated = await repo.updateModel(id, payload)
  if (!updated) throw createHttpError(AppErrors.NOT_FOUND)
  return updated
}

export async function listFleet(status?: string) { return repo.listFleet(status) }

export async function blacklistVehicle(vehicleId: bigint, adminId: bigint, reason: string) {
  if (!reason || reason.length < 10) throw createHttpError(AppErrors.VALIDATION_ERROR)
  return repo.blacklistVehicle(vehicleId, adminId, reason)
}

export async function unblacklistVehicle(vehicleId: bigint) {
  return repo.unblacklistVehicle(vehicleId)
}

export async function listPendingVehicleDocs() { return repo.listPendingVehicleDocs() }

// Doc types with no validity period — no expiry is asked for or stored (NULL reads
// as "never expires" in the goOnline gate). Any date sent for these is ignored.
const NO_EXPIRY_DOC_TYPES = new Set(['profile_photo', 'aadhaar_front', 'aadhaar_back', 'driving_license_back', 'vehicle_rc_front', 'vehicle_rc_back'])

export function validateVerifiedExpiry(docType: string, verifiedValidUntil: string): string | null {
  if (NO_EXPIRY_DOC_TYPES.has(docType)) return null
  if (!verifiedValidUntil) {
    throw httpError(422, 'Verified expiry date is required to approve a document.', 'VALIDATION_ERROR')
  }
  // Strictly after today (IST), not >= — a doc "valid until today" is already
  // stale by tomorrow's goOnline check. UTC date would lag IST by a day until 05:30.
  const todayIst = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10)
  if (verifiedValidUntil <= todayIst) {
    throw httpError(422, 'Verified expiry date must be in the future.', 'VALIDATION_ERROR')
  }
  return verifiedValidUntil
}

// The doc row is already committed when this runs. A notify/status-sync failure must not
// surface as a 500 — the admin UI would keep the old updated_at and every retry would 409.
export async function afterDocChange(driverId: bigint, adminId: bigint, notify?: () => Promise<unknown>) {
  try {
    await notify?.()
  } catch (err) {
    logger.error({ err, driverId: String(driverId) }, 'doc review: notification failed after commit')
  }
  try {
    await repo.syncDriverStatusAfterDocChange(driverId, adminId)
  } catch (err) {
    logger.error({ err, driverId: String(driverId) }, 'doc review: driver status sync failed after commit')
  }
}

export async function approveDriverDoc(
  docId: bigint,
  adminId: bigint,
  verifiedValidUntil: string,
  seenUpdatedAt: string,
  ipAddress: string | null
) {
  const docType = await repo.getDocType('driver', docId)
  if (!docType) throw createHttpError(AppErrors.NOT_FOUND)
  const expiry = validateVerifiedExpiry(docType, verifiedValidUntil)
  if (!seenUpdatedAt) {
    throw httpError(400, 'Missing document version. Refresh and try again.', 'VALIDATION_ERROR')
  }
  const approved = await repo.approveDriverDoc(docId, adminId, expiry, seenUpdatedAt)
  if (!approved) {
    throw httpError(409, 'This document was modified since you last viewed it. Refresh and try again.', 'DOC_CHANGED')
  }
  await recordAuditLog({
    adminId, action: 'driver_documents.approve', targetTable: 'driver_documents', targetId: docId,
    afterState: { status: 'approved', verified_valid_until: expiry }, ipAddress,
  })
  await afterDocChange(BigInt(approved.driver_id), adminId)
}

// Fix a wrong verified expiry on an already-approved document without rejecting it (see
// repo.updateDriverDocExpiry). Same date rules as approval: required and in the future for
// expiring types; cleared for the no-expiry types (which is how a stale date on e.g. an Aadhaar is removed).
export async function updateDocExpiry(
  kind: 'driver' | 'vehicle',
  docId: bigint,
  adminId: bigint,
  verifiedValidUntil: string,
  seenUpdatedAt: string,
  ipAddress: string | null
) {
  const docType = await repo.getDocType(kind, docId)
  if (!docType) throw createHttpError(AppErrors.NOT_FOUND)
  const expiry = validateVerifiedExpiry(docType, verifiedValidUntil)
  if (!seenUpdatedAt) {
    throw httpError(400, 'Missing document version. Refresh and try again.', 'VALIDATION_ERROR')
  }
  const updated = kind === 'driver'
    ? await repo.updateDriverDocExpiry(docId, adminId, expiry, seenUpdatedAt)
    : await repo.updateVehicleDocExpiry(docId, adminId, expiry, seenUpdatedAt)
  if (!updated) {
    throw httpError(409, 'This document was modified since you last viewed it, or is not approved. Refresh and try again.', 'DOC_CHANGED')
  }
  await recordAuditLog({
    adminId, action: `${kind === 'driver' ? 'driver_documents' : 'vehicle_documents'}.edit_expiry`,
    targetTable: kind === 'driver' ? 'driver_documents' : 'driver_vehicle_documents', targetId: docId,
    beforeState: { verified_valid_until: updated.old_expiry }, afterState: { verified_valid_until: expiry }, ipAddress,
  })
  await afterDocChange(BigInt(updated.driver_id), adminId)
}

export async function rejectDriverDoc(docId: bigint, adminId: bigint, note: string, seenUpdatedAt: string, ipAddress: string | null) {
  if (!note || note.length < 10) throw createHttpError(AppErrors.VALIDATION_ERROR)
  if (!seenUpdatedAt) {
    throw httpError(400, 'Missing document version. Refresh and try again.', 'VALIDATION_ERROR')
  }
  if (!(await repo.getDocType('driver', docId))) throw createHttpError(AppErrors.NOT_FOUND)
  const rejected = await repo.rejectDriverDoc(docId, adminId, note, seenUpdatedAt)
  if (!rejected) {
    throw httpError(409, 'This document was modified since you last viewed it. Refresh and try again.', 'DOC_CHANGED')
  }
  await recordAuditLog({
    adminId, action: 'driver_documents.reject', targetTable: 'driver_documents', targetId: docId,
    afterState: { status: 'rejected', doc_type: rejected.doc_type, note }, ipAddress,
  })
  await afterDocChange(BigInt(rejected.driver_id), adminId, () => notifyDocumentRejected(BigInt(rejected.driver_id), rejected.doc_type, note, rejected.rejection_count))
  return rejected
}

export async function approveVehicleDoc(
  docId: bigint,
  adminId: bigint,
  verifiedValidUntil: string,
  seenUpdatedAt: string,
  ipAddress: string | null
) {
  const docType = await repo.getDocType('vehicle', docId)
  if (!docType) throw createHttpError(AppErrors.NOT_FOUND)
  const expiry = validateVerifiedExpiry(docType, verifiedValidUntil)
  if (!seenUpdatedAt) {
    throw httpError(400, 'Missing document version. Refresh and try again.', 'VALIDATION_ERROR')
  }
  const approved = await repo.approveVehicleDoc(docId, adminId, expiry, seenUpdatedAt)
  if (!approved) {
    throw httpError(409, 'This document was modified since you last viewed it. Refresh and try again.', 'DOC_CHANGED')
  }
  await recordAuditLog({
    adminId, action: 'vehicle_documents.approve', targetTable: 'driver_vehicle_documents', targetId: docId,
    afterState: { status: 'approved', verified_valid_until: expiry }, ipAddress,
  })
  await afterDocChange(BigInt(approved.driver_id), adminId)
}

export async function rejectVehicleDoc(docId: bigint, adminId: bigint, note: string, seenUpdatedAt: string, ipAddress: string | null) {
  if (!note || note.length < 10) throw createHttpError(AppErrors.VALIDATION_ERROR)
  if (!seenUpdatedAt) {
    throw httpError(400, 'Missing document version. Refresh and try again.', 'VALIDATION_ERROR')
  }
  if (!(await repo.getDocType('vehicle', docId))) throw createHttpError(AppErrors.NOT_FOUND)
  const rejected = await repo.rejectVehicleDoc(docId, adminId, note, seenUpdatedAt)
  if (!rejected) {
    throw httpError(409, 'This document was modified since you last viewed it. Refresh and try again.', 'DOC_CHANGED')
  }
  await recordAuditLog({
    adminId, action: 'vehicle_documents.reject', targetTable: 'driver_vehicle_documents', targetId: docId,
    afterState: { status: 'rejected', doc_type: rejected.doc_type, note }, ipAddress,
  })
  await afterDocChange(BigInt(rejected.driver_id), adminId, () => notifyDocumentRejected(BigInt(rejected.driver_id), rejected.doc_type, note, rejected.rejection_count))
  return rejected
}

export async function listExpiringDocs(daysAhead = 30) {
  return repo.listExpiringDocs(Math.min(Math.max(daysAhead, 1), 90))
}

// ─── Geo / Cities ─────────────────────────────────────────────────────────────

export async function listAdminCities() {
  return repo.listAdminCities()
}

export async function createAdminCity(data: {
  name: string
  slug: string
  state: string
  centroid_lat: number
  centroid_lng: number
  default_speed_limit_kmph: number
  is_rental_enabled: boolean
  is_return_cab_enabled: boolean
  created_by: bigint
}) {
  if (!data.name || !data.slug || !data.state) throw createHttpError(AppErrors.VALIDATION_ERROR)
  if (isNaN(data.centroid_lat) || isNaN(data.centroid_lng)) throw createHttpError(AppErrors.VALIDATION_ERROR)
  if (data.centroid_lat < -90 || data.centroid_lat > 90) throw createHttpError(AppErrors.VALIDATION_ERROR)
  if (data.centroid_lng < -180 || data.centroid_lng > 180) throw createHttpError(AppErrors.VALIDATION_ERROR)
  return repo.createAdminCity(data)
}

// ─── Pricing ──────────────────────────────────────────────────────────────────

export async function listAdminRateCards() { return repo.listAdminRateCards() }
export async function listAdminRateCardHistory() { return repo.listAdminRateCardHistory() }
export async function listAdminSurgeEvents() { return repo.listAdminSurgeEvents() }

export async function createAdminRateCard(data: Parameters<typeof repo.createAdminRateCard>[0]) {
  if (!data.categoryId || !data.rideType) throw createHttpError(AppErrors.VALIDATION_ERROR)
  if (data.ratePerKm <= 0 || data.minFare <= 0) throw createHttpError(AppErrors.VALIDATION_ERROR)
  // Per-stop price: 0 (free) or a positive amount. The column CHECK (>= 0) is the last line; this keeps a bad value a 4xx, not a 500.
  if (data.stopCharge !== undefined && (!Number.isFinite(data.stopCharge) || data.stopCharge < 0 || data.stopCharge > 99999)) {
    throw createHttpError(AppErrors.VALIDATION_ERROR)
  }
  // Pickup waiting: whole free minutes (0 = none) and a per-minute rate (0 = waiting is free after the window).
  if (data.pickupFreeWaitMin !== undefined && (!Number.isInteger(data.pickupFreeWaitMin) || data.pickupFreeWaitMin < 0 || data.pickupFreeWaitMin > 120)) {
    throw createHttpError(AppErrors.VALIDATION_ERROR)
  }
  if (data.pickupWaitPerMin !== undefined && (!Number.isFinite(data.pickupWaitPerMin) || data.pickupWaitPerMin < 0 || data.pickupWaitPerMin > 999)) {
    throw createHttpError(AppErrors.VALIDATION_ERROR)
  }
  if (data.nightAllowancePerNight !== undefined && (!Number.isFinite(data.nightAllowancePerNight) || data.nightAllowancePerNight < 0 || data.nightAllowancePerNight > 99999)) {
    throw createHttpError(AppErrors.VALIDATION_ERROR)
  }
  if (data.baseFare !== undefined && (!Number.isFinite(data.baseFare) || data.baseFare < 0 || data.baseFare > 99999)) {
    throw createHttpError(AppErrors.VALIDATION_ERROR)
  }
  // Rentals are priced from the package fare, so a base fare would be stored and shown but never charged.
  if (data.rideType === 'rental' && (data.baseFare ?? 0) > 0) throw createHttpError(AppErrors.VALIDATION_ERROR)
  // A city card is a one-way card with trip mode 'city': it is its own current row, so an edit must say which card it is a version of.
  if (data.tripMode !== undefined && data.tripMode !== 'standard' && data.tripMode !== 'city') throw createHttpError(AppErrors.VALIDATION_ERROR)
  if (data.tripMode === 'city' && data.rideType !== 'one_way') throw createHttpError(AppErrors.VALIDATION_ERROR)
  return repo.createAdminRateCard(data)
}

export async function createAdminSurgeEvent(data: Parameters<typeof repo.createAdminSurgeEvent>[0]) {
  if (data.multiplier < 1 || data.multiplier > 5) throw createHttpError(AppErrors.VALIDATION_ERROR)
  const posInt = (n: number) => Number.isInteger(n) && n > 0
  if (data.cityId !== null && !posInt(data.cityId)) throw createHttpError(AppErrors.VALIDATION_ERROR)
  if (data.categoryId !== null && !posInt(data.categoryId)) throw createHttpError(AppErrors.VALIDATION_ERROR)
  if (!data.startsAt || !data.endsAt) throw createHttpError(AppErrors.VALIDATION_ERROR)
  // A time with no zone ("2026-11-19T07:26") is read as UTC by the database, which silently shifts an IST entry by 5h30:
  // require an explicit zone, then store the normalised instant.
  const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/
  const startMs = Date.parse(data.startsAt)
  const endMs = Date.parse(data.endsAt)
  if (!ISO_WITH_ZONE.test(data.startsAt) || !ISO_WITH_ZONE.test(data.endsAt) || Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs || endMs <= Date.now()) {
    throw createHttpError(AppErrors.VALIDATION_ERROR)
  }
  data = { ...data, startsAt: new Date(startMs).toISOString(), endsAt: new Date(endMs).toISOString() }
  return repo.createAdminSurgeEvent(data)
}

export async function cancelAdminSurgeEvent(id: bigint, adminId: bigint) {
  const result = await repo.cancelAdminSurgeEvent(id, adminId)
  if (!result) throw createHttpError(AppErrors.NOT_FOUND)
  return result
}

// ─── Rides / Users / Payments ─────────────────────────────────────────────────

export async function getAdminRideStats() {
  return repo.getAdminRideStats()
}

export async function listAdminRides(query: {
  status?: string; ride_type?: string; search?: string; cash_discrepancy?: boolean
  date_from?: string; date_to?: string; city_id?: number; attention?: boolean; page?: number; limit?: number
}) {
  const limit = Math.min(query.limit ?? 20, 100)
  const page  = Math.max(query.page ?? 1, 1)
  const q: {
    status?: string; ride_type?: string; search?: string; cash_discrepancy?: boolean
    date_from?: string; date_to?: string; city_id?: number; attention?: boolean; limit: number; offset: number
  } = { limit, offset: (page - 1) * limit }
  if (query.status          !== undefined) q.status           = query.status
  if (query.ride_type       !== undefined) q.ride_type        = query.ride_type
  if (query.search          !== undefined) q.search           = query.search
  if (query.cash_discrepancy !== undefined) q.cash_discrepancy = query.cash_discrepancy
  if (query.date_from       !== undefined) q.date_from        = query.date_from
  if (query.date_to         !== undefined) q.date_to          = query.date_to
  if (query.city_id         !== undefined) q.city_id          = query.city_id
  if (query.attention) q.attention = true
  const { rows, total, totalCapped } = await repo.listAdminRides(q)
  return { rides: rows, pagination: { total, total_capped: totalCapped, page, limit, pages: Math.ceil(total / limit) } }
}

export async function listUpcomingScheduledRides() {
  return repo.listUpcomingScheduledRides()
}

export async function getAdminRideById(rideId: bigint) {
  const ride = await repo.getAdminRideById(rideId)
  if (!ride) throw Object.assign(new Error('Ride not found'), { httpStatus: 404 })
  const lastFrom = new Date((ride.started_at ?? ride.accepted_at ?? ride.requested_at).valueOf() - TRAIL_SLACK_MS)
  const [stops, offers, [statusHistory, linkedSafety, messages], otp, lastPosition, notes] = await Promise.all([
    getRideStops(rideId),
    repo.getRideOffers(rideId).catch(() => []),
    // Enrichment queries: degrade to empty rather than failing the whole ride detail.
    Promise.allSettled([
      repo.getRideStatusHistory(rideId),
      repo.getRideLinkedSafety(rideId),
      listRideMessages(rideId, undefined),
    ]).then(([h, s, m]) => [
      h.status === 'fulfilled' ? h.value : [],
      s.status === 'fulfilled' ? s.value : { disputes: [], sos_alerts: [], ratings: [] },
      m.status === 'fulfilled' ? m.value : [],
    ] as const),
    repo.getRideOtpSummary(rideId).catch(() => null),
    // Only meaningful once a driver is on the ride; the time window keeps the GPS query to the right partitions.
    ride.driver_id ? repo.getRideLastPosition(rideId, lastFrom, new Date()).catch(() => null) : Promise.resolve(null),
    repo.listRideAdminNotes(rideId).catch(() => []),
  ])
  // bookedUntil / overtimeGraceMin / overtimeRate / overtimeMin / overtimeFare: the same facts the driver and
  // rider clocks use, null for rides with no hourly window.
  return { ...withTripWindow(ride), stops, offers, status_history: statusHistory, ...linkedSafety, messages, otp, last_position: lastPosition, notes }
}

export async function addRideAdminNote(rideId: bigint, adminId: bigint, note: string) {
  const text = note.trim()
  if (text.length < 1 || text.length > 2000) throw Object.assign(new Error('Note must be 1 to 2000 characters'), { httpStatus: 400 })
  if (!(await repo.getRideTimes(rideId))) throw Object.assign(new Error('Ride not found'), { httpStatus: 404 })
  return repo.addRideAdminNote(rideId, adminId, text)
}

const TRAIL_MAX_POINTS = 300
const TRAIL_SLACK_MS = 15 * 60_000

/** The driver's route for the ride map. Empty before a driver is assigned; the time window keeps the GPS query on the few partitions that can hold it. */
export async function getAdminRideTrail(rideId: bigint) {
  const t = await repo.getRideTimes(rideId)
  if (!t) throw Object.assign(new Error('Ride not found'), { httpStatus: 404 })
  const start = t.started_at ?? t.accepted_at
  if (!start) return { points: [] }
  const end = t.completed_at ?? t.cancelled_at ?? new Date()
  const points = await repo.getRideTrail(rideId, new Date(start.getTime() - TRAIL_SLACK_MS), new Date(end.getTime() + TRAIL_SLACK_MS), TRAIL_MAX_POINTS)
  return { points }
}

export async function forceResolveAdminRide(
  rideId: bigint,
  action: 'complete' | 'cancel',
  adminId: bigint,
  note?: string,
) {
  const outcome = action === 'complete' ? 'completed' as const : 'cancelled' as const
  return resolveStuckRide(rideId, outcome, 'admin', note, adminId)
}

export async function getRideAssignCandidates(
  rideId: bigint,
  opts: { search?: string; onlineOnly?: boolean; limit?: number } = {},
) {
  return getAssignCandidatesForRide(rideId, opts)
}

export async function assignDriverToRide(
  rideId: bigint,
  driverId: bigint,
  mode: 'request' | 'force',
  adminId: bigint,
  overrideEligibility: boolean,
) {
  return adminAssignDriver(rideId, driverId, mode, overrideEligibility, adminId)
}

// ─── Rental Packages ──────────────────────────────────────────────────────────

function rethrowIfDuplicatePackage(err: unknown): never {
  if ((err as { code?: string }).code === '23505') {
    throw Object.assign(
      new Error('A package with this duration and km limit already exists for this category'),
      { httpStatus: 409 },
    )
  }
  throw err
}

const MAX_RENTAL_FEE = 5000

/** A fee from a request body as a number: null, undefined, blank and non-numeric are NaN (rejected), never silently 0. */
export function parseRentalFeeInput(v: unknown): number {
  if (typeof v === 'number') return v
  if (typeof v === 'string' && v.trim() !== '') return Number(v)
  return NaN
}

/** A rental fee is 0 (free, chosen on purpose) up to MAX_RENTAL_FEE rupees. `required`: undefined is also rejected. */
function assertRentalFee(name: 'stop_charge' | 'cancellation_fee', v: number | undefined, required: boolean): void {
  if (v === undefined && !required) return
  if (v === undefined || typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > MAX_RENTAL_FEE)
    throw Object.assign(new Error(`${name} must be between 0 and ${MAX_RENTAL_FEE}`), { httpStatus: 400 })
}

/** A package's waiting terms: whole free minutes and a rupee rate, each null (= use the rate card's) or in range. undefined = not sent. */
function assertPickupWaitTerms(freeMin: number | null | undefined, perMin: number | null | undefined): void {
  if (freeMin !== undefined && freeMin !== null && (!Number.isInteger(freeMin) || freeMin < 0 || freeMin > 120))
    throw Object.assign(new Error('pickup_free_wait_min must be a whole number between 0 and 120'), { httpStatus: 400 })
  if (perMin !== undefined && perMin !== null && (!Number.isFinite(perMin) || perMin < 0 || perMin > 999))
    throw Object.assign(new Error('pickup_wait_per_min must be between 0 and 999'), { httpStatus: 400 })
}

export async function listAdminRentalPackages(cityId: number | null) {
  return repo.listAdminRentalPackages(cityId)
}

export async function updateAdminRentalPackage(
  id: bigint,
  body: {
    package_fare?: number; extra_per_km?: number; extra_per_min?: number; is_active?: boolean
    duration_minutes?: number; km_limit?: number; display_order?: number; city_id?: number | null
    stop_charge?: number; cancellation_fee?: number
    pickup_free_wait_min?: number | null; pickup_wait_per_min?: number | null
  },
  adminId: bigint,
) {
  assertRentalFee('stop_charge', body.stop_charge, false)
  assertRentalFee('cancellation_fee', body.cancellation_fee, false)
  assertPickupWaitTerms(body.pickup_free_wait_min, body.pickup_wait_per_min)
  if (body.package_fare     !== undefined && (isNaN(body.package_fare)     || body.package_fare     <= 0))
    throw Object.assign(new Error('package_fare must be > 0'), { httpStatus: 400 })
  if (body.extra_per_km     !== undefined && (isNaN(body.extra_per_km)     || body.extra_per_km     <= 0))
    throw Object.assign(new Error('extra_per_km must be > 0'), { httpStatus: 400 })
  if (body.extra_per_min    !== undefined && (isNaN(body.extra_per_min)    || body.extra_per_min    < 0))
    throw Object.assign(new Error('extra_per_min must be >= 0'), { httpStatus: 400 })
  if (body.duration_minutes !== undefined && (isNaN(body.duration_minutes) || body.duration_minutes <= 0 || body.duration_minutes > 1440))
    throw Object.assign(new Error('duration_minutes must be between 1 and 1440'), { httpStatus: 400 })
  if (body.km_limit         !== undefined && (isNaN(body.km_limit)         || body.km_limit         <= 0 || body.km_limit         > 1000))
    throw Object.assign(new Error('km_limit must be between 1 and 1000'), { httpStatus: 400 })
  if (body.city_id !== undefined && body.city_id !== null && (isNaN(body.city_id) || body.city_id <= 0))
    throw Object.assign(new Error('city_id must be a positive integer'), { httpStatus: 400 })

  try {
    const pkg = await repo.updateAdminRentalPackage(id, body, adminId)
    if (!pkg) throw Object.assign(new Error('Rental package not found'), { httpStatus: 404 })
    return pkg
  } catch (err) {
    if ((err as { httpStatus?: number }).httpStatus) throw err
    rethrowIfDuplicatePackage(err)
  }
}

export async function deleteAdminRentalPackage(id: bigint) {
  try {
    const deleted = await repo.deleteAdminRentalPackage(id)
    if (!deleted) throw Object.assign(new Error('Rental package not found'), { httpStatus: 404 })
  } catch (err) {
    if ((err as { httpStatus?: number }).httpStatus) throw err
    if ((err as { code?: string }).code === '23503') {
      throw Object.assign(
        new Error('This package has been used in past rides and cannot be deleted. Deactivate it instead.'),
        { httpStatus: 409 },
      )
    }
    throw err
  }
}

export async function createAdminRentalPackage(
  body: {
    category_id: number; duration_minutes: number; km_limit: number
    package_fare: number; extra_per_km: number; extra_per_min: number
    stop_charge: number; cancellation_fee: number
    display_order?: number; city_id?: number | null
    pickup_free_wait_min?: number | null; pickup_wait_per_min?: number | null
  },
  adminId: bigint,
) {
  if (isNaN(body.category_id) || body.category_id <= 0)
    throw Object.assign(new Error('category_id is required'), { httpStatus: 400 })
  if (isNaN(body.duration_minutes) || body.duration_minutes <= 0 || body.duration_minutes > 1440)
    throw Object.assign(new Error('duration_minutes must be between 1 and 1440'), { httpStatus: 400 })
  if (isNaN(body.km_limit)      || body.km_limit      <= 0 || body.km_limit      > 1000)
    throw Object.assign(new Error('km_limit must be between 1 and 1000'), { httpStatus: 400 })
  if (isNaN(body.package_fare)  || body.package_fare  <= 0)
    throw Object.assign(new Error('package_fare must be > 0'), { httpStatus: 400 })
  if (isNaN(body.extra_per_km)  || body.extra_per_km  <= 0)
    throw Object.assign(new Error('extra_per_km must be > 0'), { httpStatus: 400 })
  if (isNaN(body.extra_per_min) || body.extra_per_min < 0)
    throw Object.assign(new Error('extra_per_min must be >= 0'), { httpStatus: 400 })
  if (body.city_id !== undefined && body.city_id !== null && (isNaN(body.city_id) || body.city_id <= 0))
    throw Object.assign(new Error('city_id must be a positive integer'), { httpStatus: 400 })
  // Both fees are required on create: a forgotten field must not silently become a free cancellation or free stops.
  assertRentalFee('stop_charge', body.stop_charge, true)
  assertRentalFee('cancellation_fee', body.cancellation_fee, true)
  assertPickupWaitTerms(body.pickup_free_wait_min, body.pickup_wait_per_min)

  try {
    return await repo.createAdminRentalPackage(body, adminId)
  } catch (err) {
    rethrowIfDuplicatePackage(err)
  }
}

export async function listAdminUsers(query: {
  status?: string; search?: string; page?: number; limit?: number
}) {
  const limit = Math.min(query.limit ?? 20, 100)
  const page  = Math.max(query.page ?? 1, 1)
  const q: { status?: string; search?: string; limit: number; offset: number } = { limit, offset: (page - 1) * limit }
  if (query.status !== undefined) q.status = query.status
  if (query.search !== undefined) q.search = query.search
  const { rows, total } = await repo.listAdminUsers(q)
  return { users: rows, pagination: { total, page, limit, pages: Math.ceil(total / limit) } }
}

export async function updateAdminUserStatus(userId: bigint, status: string) {
  const VALID = new Set(['active', 'suspended'])
  if (!VALID.has(status)) throw createHttpError(AppErrors.VALIDATION_ERROR)
  const updated = await repo.updateAdminUserStatus(userId, status)
  if (!updated) throw createHttpError(AppErrors.NOT_FOUND)
  return updated
}

export async function listAdminPayments(query: {
  channel?: string; search?: string; page?: number; limit?: number
}) {
  const limit = Math.min(query.limit ?? 20, 100)
  const page  = Math.max(query.page ?? 1, 1)
  const q: { channel?: string; search?: string; limit: number; offset: number } = { limit, offset: (page - 1) * limit }
  if (query.channel !== undefined) q.channel = query.channel
  if (query.search  !== undefined) q.search  = query.search
  const { rows, total, totalCapped } = await repo.listAdminPayments(q)
  return { payments: rows, pagination: { total, total_capped: totalCapped, page, limit, pages: Math.ceil(total / limit) } }
}

export async function updateAdminCity(
  id: bigint,
  data: {
    name?: string
    state?: string
    default_speed_limit_kmph?: number
    status?: string
    is_rental_enabled?: boolean
    is_return_cab_enabled?: boolean
    billing_mode?: 'commission' | 'package'
  }
) {
  const updated = await repo.updateAdminCity(id, data)
  if (!updated) throw createHttpError(AppErrors.NOT_FOUND)
  return updated
}

// ─── City boundary editor ──────────────────────────────────────────────────────
// See docs/superpowers/specs/2026-09-25-admin-city-boundary-editor-plan.md.

// GeoJSON polygon rings must be closed (first position === last), but an
// editor UI naturally produces an unclosed ring — close it server-side
// (plan §3) rather than rejecting an otherwise-valid shape.
function closeBoundaryRing(geo: CityBoundaryGeoJson): CityBoundaryGeoJson {
  const ring = geo.coordinates[0]!
  const [first] = ring
  const last = ring[ring.length - 1]!
  if (!first || (first[0] === last[0] && first[1] === last[1])) return geo
  return { type: 'Polygon', coordinates: [[...ring, first]] }
}

function parseBoundaryInput(geojson: unknown): CityBoundaryGeoJson {
  const result = cityBoundaryGeoJsonSchema.safeParse(geojson)
  if (!result.success) {
    throw httpError(422, result.error.issues[0]?.message ?? 'Invalid boundary shape', 'VALIDATION_ERROR')
  }
  return closeBoundaryRing(result.data)
}

export async function getAdminCityBoundary(cityId: bigint) {
  const city = await repo.getCityBoundary(cityId)
  if (!city) throw createHttpError(AppErrors.NOT_FOUND)
  return city
}

export async function previewAdminCityBoundary(cityId: bigint, geojsonInput: unknown): Promise<CityBoundaryAnalysis> {
  const city = await repo.getCityBoundary(cityId)
  if (!city) throw createHttpError(AppErrors.NOT_FOUND)
  const geojson = parseBoundaryInput(geojsonInput)
  return repo.analyzeCityBoundary(cityId, geojson)
}

export async function saveAdminCityBoundary(
  cityId: bigint,
  geojsonInput: unknown,
  expectedUpdatedAt: string,
  adminId: bigint,
  ipAddress: string | null,
): Promise<CityBoundaryWrite> {
  if (!expectedUpdatedAt) throw httpError(400, 'Missing boundary version. Refresh and try again.', 'VALIDATION_ERROR')
  const geojson = parseBoundaryInput(geojsonInput)

  // Save always re-runs the same check Preview does (decision 9) — a client
  // that skipped Preview cannot skip validation too.
  const analysis = await repo.analyzeCityBoundary(cityId, geojson)
  if (!analysis.isValid) {
    throw httpError(422, analysis.invalidReason ?? 'This shape is not a valid polygon', 'VALIDATION_ERROR')
  }
  if (analysis.areaKm2 < CITY_BOUNDARY_MIN_AREA_KM2 || analysis.areaKm2 > CITY_BOUNDARY_MAX_AREA_KM2) {
    throw httpError(
      422,
      `Boundary area (${analysis.areaKm2.toFixed(1)} km²) must be between ${CITY_BOUNDARY_MIN_AREA_KM2} and ${CITY_BOUNDARY_MAX_AREA_KM2} km²`,
      'VALIDATION_ERROR',
    )
  }

  const result = await repo.putCityBoundary(cityId, geojson, expectedUpdatedAt)
  if (result === 'not_found') throw createHttpError(AppErrors.NOT_FOUND)
  if (result === 'conflict') throw httpError(409, 'Someone else saved a newer boundary for this city. Refresh and try again.', 'BOUNDARY_CHANGED')

  await recordAuditLog({
    adminId, action: 'cities.boundary.save', targetTable: 'cities', targetId: cityId,
    beforeState: { boundary: result.previousBoundary }, afterState: { boundary: result.boundary }, ipAddress,
  })
  return result
}

export async function deleteAdminCityBoundary(
  cityId: bigint,
  expectedUpdatedAt: string,
  adminId: bigint,
  ipAddress: string | null,
) {
  if (!expectedUpdatedAt) throw httpError(400, 'Missing boundary version. Refresh and try again.', 'VALIDATION_ERROR')
  const result = await repo.deleteCityBoundary(cityId, expectedUpdatedAt)
  if (result === 'not_found') throw createHttpError(AppErrors.NOT_FOUND)
  if (result === 'conflict') throw httpError(409, 'Someone else saved a newer boundary for this city. Refresh and try again.', 'BOUNDARY_CHANGED')

  await recordAuditLog({
    adminId, action: 'cities.boundary.delete', targetTable: 'cities', targetId: cityId,
    beforeState: { boundary: result.previousBoundary }, afterState: { boundary: null }, ipAddress,
  })
  return result
}

// ─── Package tiers / driver package wallet ────────────────────────────────────

/** Each plan with the GST that is added on top at purchase and the total the driver is charged. */
export async function listPackageTiers() {
  const [tiers, gstPercent] = await Promise.all([repo.listPackageTiers(), getPackageGstPercent()])
  return tiers.map((t) => {
    const p = packagePricing(parseFloat(t.price), gstPercent)
    return { ...t, gst_percent: p.gstPercent, gst_amount: p.gstAmount.toFixed(2), total_amount: p.total.toFixed(2) }
  })
}

// A plan is money-affecting: what is saved here is what every driver in a package city is offered and charged. Both paths below refuse a plan
// that breaks the rules in package-tier-rules.ts with a message the admin page shows as is, and write who changed what to the audit log.
const DUPLICATE_PLAN_MESSAGE = 'An active plan with the same price and ride value already exists for these drivers.'
const tierAudit = (t: { label: string; price: string | number; threshold_value?: string | number; is_active?: boolean; vehicle_group?: string; validity_days?: number }) => ({
  label: t.label, price: t.price, threshold_value: t.threshold_value, is_active: t.is_active, vehicle_group: t.vehicle_group, validity_days: t.validity_days,
})

export async function createPackageTier(
  data: { label: string; price: number; thresholdValue: number; vehicleGroup: 'cab' | 'auto'; validityDays: number; createdBy: bigint },
  ipAddress: string | null = null,
) {
  const label = data.label.trim()
  const problem = validateTierFields({ label, price: data.price, thresholdValue: data.thresholdValue, validityDays: data.validityDays })
  if (problem) throw httpError(422, problem, AppErrors.VALIDATION_ERROR.code)
  if (await repo.packageTierDuplicateExists(data.vehicleGroup, data.price, data.thresholdValue)) {
    throw httpError(409, DUPLICATE_PLAN_MESSAGE, AppErrors.VALIDATION_ERROR.code)
  }
  const tier = await repo.createPackageTier({ ...data, label })
  await recordAuditLog({
    adminId: data.createdBy, action: 'package_tier.create', targetTable: 'package_tiers', targetId: BigInt(tier.id),
    afterState: tierAudit(tier), ipAddress,
  })
  return tier
}

export async function updatePackageTier(
  id: bigint,
  data: { label?: string; price?: number; thresholdValue?: number; isActive?: boolean; vehicleGroup?: 'cab' | 'auto'; validityDays?: number },
  adminId: bigint | null = null,
  ipAddress: string | null = null,
) {
  const before = await repo.getPackageTierById(id)
  if (!before) throw createHttpError(AppErrors.NOT_FOUND)
  // Judge the plan as it would be after the change, so editing only the price cannot leave a ride value below it.
  const next = {
    label: (data.label ?? before.label).trim(),
    price: data.price ?? parseFloat(before.price),
    thresholdValue: data.thresholdValue ?? parseFloat(before.threshold_value),
    validityDays: data.validityDays ?? before.validity_days,
    vehicleGroup: data.vehicleGroup ?? before.vehicle_group,
    isActive: data.isActive ?? before.is_active,
  }
  const problem = validateTierFields(next)
  if (problem) throw httpError(422, problem, AppErrors.VALIDATION_ERROR.code)
  if (next.isActive && (await repo.packageTierDuplicateExists(next.vehicleGroup, next.price, next.thresholdValue, id))) {
    throw httpError(409, DUPLICATE_PLAN_MESSAGE, AppErrors.VALIDATION_ERROR.code)
  }
  const updated = await repo.updatePackageTier(id, { ...data, ...(data.label !== undefined ? { label: next.label } : {}) })
  if (!updated) throw createHttpError(AppErrors.NOT_FOUND)
  await recordAuditLog({
    adminId, action: 'package_tier.update', targetTable: 'package_tiers', targetId: id,
    beforeState: tierAudit(before), afterState: tierAudit(updated), ipAddress,
  })
  return updated
}

export async function getDriverPackageDetail(driverId: bigint) {
  const [wallet, ledger] = await Promise.all([
    repo.getDriverPackageWallet(driverId),
    repo.getDriverPackageLedger(driverId),
  ])
  return { wallet, ledger }
}

export async function adjustDriverPackageBalance(driverId: bigint, amount: number, reason: string, adminId: bigint) {
  if (!reason || !reason.trim()) throw createHttpError(AppErrors.VALIDATION_ERROR)
  if (isNaN(amount) || amount === 0) throw createHttpError(AppErrors.VALIDATION_ERROR)
  const { adjustPackageBalance } = await import('@/modules/packages/packages.service')
  const before = await repo.getDriverPackageWallet(driverId)
  await adjustPackageBalance(driverId, amount, reason, adminId)
  const after = await repo.getDriverPackageWallet(driverId)
  // Money moved by hand: keep the wallet before and after, the amount and the admin's stated reason.
  await recordAuditLog({
    adminId, action: 'drivers.package.balance', targetTable: 'drivers', targetId: driverId,
    beforeState: before as unknown as Record<string, unknown> | null,
    afterState: { ...(after as unknown as Record<string, unknown> | null), adjustment: amount },
    reason,
  })
  return after
}

export async function getDashboardStats() {
  return repo.getAdminDashboardStats()
}

export async function getActiveSessions() {
  return repo.getActiveDriverSessions()
}

export async function getLiveMapAttention() {
  return repo.getLiveMapAttention()
}
