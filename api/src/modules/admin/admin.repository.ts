import { pool, withTransaction } from "@/db/client";
import { ACCOUNT_COLUMNS, assertAnotherSuperRemains, lockActiveSuperAdmins } from "./admin-lifecycle.repository";
import { client as redisClient, withTimeout } from "@/db/redis";
import {
  RATE_CARD_VERSION_KEY,
  CITIES_ALL_KEY,
  cityByIdKey,
  VEHICLE_CATEGORIES_ALL_KEY,
  rentalPackageKey,
  PACKAGE_TIERS_ALL_KEY,
} from "@/constants/redis-keys";
import { invalidate, cachedRead } from "@/lib/cache/reference-cache";
import { RATE_CARD_CACHE_TTL_SECONDS } from "@/constants/limits";
import { logger } from "@/lib/logger";
import { RESERVED_DISPATCH_AT } from "./dispatch.repository";
import { DRIVER_POSITION_FRESH_MIN } from "@/constants/limits";
import { hasApprovedRequiredDocs, docIssueExistsSql } from "@/modules/drivers/drivers.repository";
import { REQUIRED_IDENTITY_DOCS, REQUIRED_VEHICLE_DOCS, sqlList, sqlVehicleDocApplies } from "@/modules/drivers/required-docs";
import { invalidateSurgeCache } from "@/modules/pricing/pricing.repository";
import { deleteFile } from "@/lib/storage";
import type { PoolClient, QueryResult, QueryResultRow } from "pg";
import { recordAuditLog } from "@/lib/audit-log";
import { kpiTotalsSql, parseKpiTotals, type KpiTotals } from "@/modules/analytics/kpi-definitions";
import type {
  AdminDriverListRow,
  AdminDriverListSummary,
  AdminDriverListFacets,
  AdminDriverDetail,
  DriverStatus,
  AdminVehicleCategory,
  AdminVehicleBrand,
  AdminVehicleModel,
  FleetVehicle,
  PendingVehicleDoc,
  ExpiringVehicleDoc,
  AdminCity,
  AdminDashboardStats,
  ActiveDriverSession,
  LiveMapAttention,
  AdminRentalPackage,
  AdminAccountListItem,
  UpdateDriverProfilePayload,
  CityBoundaryGeoJson,
  CityBoundaryAnalysis,
  CityBoundaryWrite,
} from "./admin.types";
import type {
  PackageTier,
  DriverPackageWallet,
  DriverPackageLedgerEntry,
} from "@/modules/packages/packages.types";
import { findDocIssues } from "@/modules/drivers/doc-issues";

// Hardcoded whitelist, never built from request keys — this is the only thing
// standing between an admin body and a dynamic UPDATE (see CLAUDE.md SQL rules)
const PROFILE_EDITABLE_COLUMNS = [
  "full_name",
  "email",
  "gender",
  "date_of_birth",
  "residential_address",
  "state",
  "city",
  "pincode",
  "experience_years",
  "emergency_contact",
  "languages_known",
  "aadhaar_number",
  "license_number",
  "city_id",
] as const;

// Hardcoded whitelist, never built from request keys — same rationale as
// PROFILE_EDITABLE_COLUMNS above.
const VEHICLE_EDITABLE_COLUMNS = [
  "category_id",
  "brand_id",
  "model_id",
  "vehicle_name",
  "number_plate",
  "model_year",
  "color",
  "fuel_type",
  "seating_capacity",
  "luggage_capacity",
  "ac_availability",
] as const;

export async function listAdminAccounts(): Promise<AdminAccountListItem[]> {
  return pool
    .query<AdminAccountListItem>(
      `SELECT ${ACCOUNT_COLUMNS}
     FROM admins
     WHERE deleted_at IS NULL
     ORDER BY created_at DESC`,
    )
    .then((res) => res.rows);
}

// admin_status and is_active are kept in lockstep — is_active is what
// login/authenticate() actually check, admin_status is the richer lifecycle
// label surfaced in the UI. Suspending/reactivating always updates both.
// Suspending a super admin goes through the same "never zero super admins" lock as removal and demotion.
export async function setAdminStatus(params: {
  targetId: bigint;
  status: "active" | "suspended";
  actingAdminId: bigint;
  ipAddress: string | null;
}): Promise<AdminAccountListItem | null> {
  const changed = await withTransaction(async (client) => {
    const supers = params.status === "suspended" ? await lockActiveSuperAdmins(client) : [];
    const before = (
      await client.query<AdminAccountListItem>(
        `SELECT ${ACCOUNT_COLUMNS} FROM admins WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [params.targetId],
      )
    ).rows[0];
    if (!before) return null;
    if (params.status === "suspended" && before.role === "super_admin") assertAnotherSuperRemains(supers, before.id);
    const after = (
      await client.query<AdminAccountListItem>(
        `UPDATE admins
         SET admin_status = $1, is_active = $2, updated_at = now()
         WHERE id = $3
         RETURNING ${ACCOUNT_COLUMNS}`,
        [params.status, params.status === "active", params.targetId],
      )
    ).rows[0]!;
    return { before, after };
  });
  if (!changed) return null;

  await recordAuditLog({
    adminId: params.actingAdminId,
    action: "admins.status_change",
    targetTable: "admins",
    targetId: params.targetId,
    // Only the columns the list shows: the whole row would include the password hash and the 2FA secret, in a log that can never be edited.
    beforeState: changed.before as unknown as Record<string, unknown>,
    afterState: changed.after as unknown as Record<string, unknown>,
    ipAddress: params.ipAddress,
  });

  return changed.after;
}

export interface DriverListFilters {
  status?: string;
  search?: string;
  cityIds?: number[];
  includeNoCity?: boolean;
  categoryIds?: number[];
  /** Active/suspended/docs_rejected drivers with a required document waiting for review (a newly required RC back, or a rejected document re-uploaded). */
  docsToReview?: boolean;
  /** Active drivers with a document that keeps them from going online (expired, rejected, waiting for review, RC back missing). */
  docIssues?: boolean;
}

// A required document (identity, or any vehicle of the driver) waiting for an admin. Drivers who were approved
// before a document became required (RC back) stay `active`, so they never enter the pending_approval queue;
// likewise a `docs_rejected` driver who re-uploads stays `docs_rejected` (re-upload only resets the document to
// pending; the driver never passes through the submit step). This is what surfaces them. Constants only, safe to inline.
const PENDING_REQUIRED_DOCS_SQL = `(
  EXISTS (SELECT 1 FROM driver_documents dd WHERE dd.driver_id = d.id AND dd.status = 'pending'
          AND dd.doc_type::text IN (${sqlList(REQUIRED_IDENTITY_DOCS)}))
  OR EXISTS (SELECT 1 FROM driver_vehicle_documents dvd JOIN driver_vehicles dv ON dv.id = dvd.vehicle_id
             WHERE dv.driver_id = d.id AND dvd.status = 'pending' AND ${sqlVehicleDocApplies('dv', 'dvd')}
             AND dvd.doc_type::text IN (${sqlList(REQUIRED_VEHICLE_DOCS)}))
)`;
// The one list of statuses the review queue covers: used by the filter, the card count and the per-row badge.
const DOCS_REVIEW_STATUSES_SQL = `('active', 'suspended', 'docs_rejected')`;
const DOCS_TO_REVIEW_SQL = `(d.status IN ${DOCS_REVIEW_STATUSES_SQL} AND ${PENDING_REQUIRED_DOCS_SQL})`;
// An ACTIVE driver who cannot go online because of a document: the case the status alone hides (an approved document whose validity ran
// out still reads "approved", and the driver stays "active"). The same SQL rule goOnline and dispatch use, so the list never disagrees.
// A function, not a constant: it is built when a list is requested, not when this module loads.
const docIssuesSql = () => `(d.status = 'active' AND ${docIssueExistsSql("d.id")})`;

// A driver's current vehicle = the primary, non-blacklisted one (same predicate as
// driver_vehicles_one_primary_idx), so a driver never appears twice.
const DRIVER_LIST_FROM = `FROM drivers d
     LEFT JOIN driver_vehicles v ON v.driver_id = d.id AND v.is_primary = true AND v.status != 'blacklisted'
     LEFT JOIN vehicle_categories vc ON vc.id = v.category_id
     LEFT JOIN cities c ON c.id = d.city_id`;

// omit: a facet must ignore its own dimension so the other options keep their counts.
function buildDriverWhere(
  f: DriverListFilters,
  omit?: "city" | "vehicle" | "status",
): { where: string; params: unknown[] } {
  const conditions: string[] = [];
  const params: unknown[] = [];
  let p = 1;

  if (omit !== "status" && f.status) {
    conditions.push(`d.status = $${p++}`);
    params.push(f.status);
  }
  if (omit !== "status" && f.docsToReview) conditions.push(DOCS_TO_REVIEW_SQL);
  if (omit !== "status" && f.docIssues) conditions.push(docIssuesSql());
  if (f.search) {
    // Plates are stored as typed ("OD 02 AB 1234", "od02ab1234"), so match with spaces/dashes
    // stripped on both sides, across all of the driver's vehicles (not just the primary one).
    conditions.push(
      `(d.phone ILIKE $${p} OR d.full_name ILIKE $${p} OR d.code ILIKE $${p}
        OR EXISTS (SELECT 1 FROM driver_vehicles sv WHERE sv.driver_id = d.id
                   AND regexp_replace(sv.number_plate, '[^A-Za-z0-9]', '', 'g') ILIKE $${p + 1}))`,
    );
    params.push(
      `%${f.search}%`,
      `%${f.search.replace(/[^A-Za-z0-9]/g, "") || f.search}%`,
    );
    p += 2;
  }
  if (omit !== "city" && (f.cityIds?.length || f.includeNoCity)) {
    const parts: string[] = [];
    if (f.cityIds?.length) {
      parts.push(`d.city_id = ANY($${p++}::bigint[])`);
      params.push(f.cityIds);
    }
    if (f.includeNoCity) parts.push("d.city_id IS NULL");
    conditions.push(`(${parts.join(" OR ")})`);
  }
  if (omit !== "vehicle" && f.categoryIds?.length) {
    conditions.push(`v.category_id = ANY($${p++}::bigint[])`);
    params.push(f.categoryIds);
  }

  return {
    where: conditions.length ? `WHERE ${conditions.join(" AND ")}` : "",
    params,
  };
}

export async function listDrivers(
  filters: DriverListFilters & { limit: number; offset: number },
): Promise<{
  rows: AdminDriverListRow[];
  total: number;
  summary: AdminDriverListSummary;
  facets: AdminDriverListFacets;
}> {
  const main = buildDriverWhere(filters);
  // cards break the view down by status, so they ignore the status filter (else other statuses read 0)
  const cards = buildDriverWhere(filters, "status");
  const cityFacet = buildDriverWhere(filters, "city");
  const vehicleFacet = buildDriverWhere(filters, "vehicle");
  const n = main.params.length;

  const [dataRes, totalRes, summaryRes, cityRes, catRes] = await Promise.all([
    pool.query(
      `SELECT
         d.id, d.code, d.phone, d.full_name, d.email,
         d.status, d.onboarding_step, d.created_at,
         CASE WHEN d.status = 'pending_approval' THEN COALESCE(
           (SELECT MAX(h.created_at) FROM driver_status_history h WHERE h.driver_id = d.id AND h.to_status = 'pending_approval'),
           d.created_at) END AS queued_at,
         d.city_id, c.name AS city_name,
         v.number_plate, v.vehicle_name,
         vc.display_name AS vehicle_category,
         (SELECT COUNT(*) FROM driver_documents dd WHERE dd.driver_id = d.id) AS docs_submitted,
         (SELECT COUNT(*) FROM driver_documents dd WHERE dd.driver_id = d.id AND dd.status = 'approved') AS docs_approved,
         ${docIssuesSql()} AS has_doc_issue,
         CASE WHEN d.status IN ${DOCS_REVIEW_STATUSES_SQL} THEN
           (SELECT COUNT(*) FROM driver_documents dd WHERE dd.driver_id = d.id AND dd.status = 'pending'
              AND dd.doc_type::text IN (${sqlList(REQUIRED_IDENTITY_DOCS)}))
           + (SELECT COUNT(*) FROM driver_vehicle_documents dvd JOIN driver_vehicles dv ON dv.id = dvd.vehicle_id
              WHERE dv.driver_id = d.id AND dvd.status = 'pending' AND ${sqlVehicleDocApplies('dv', 'dvd')} AND dvd.doc_type::text IN (${sqlList(REQUIRED_VEHICLE_DOCS)}))
         ELSE 0 END AS docs_pending
       ${DRIVER_LIST_FROM}
       ${main.where}
       ORDER BY ${filters.status === "pending_approval" ? "queued_at ASC, d.id ASC" : "d.created_at DESC"}
       LIMIT $${n + 1} OFFSET $${n + 2}`,
      [...main.params, filters.limit, filters.offset],
    ),
    pool.query(`SELECT COUNT(*) AS total ${DRIVER_LIST_FROM} ${main.where}`, main.params),
    pool.query(
      `SELECT COUNT(*) AS total,
              COUNT(*) FILTER (WHERE d.status = 'active') AS active,
              COUNT(*) FILTER (WHERE d.status = 'pending_approval') AS pending_approval,
              COUNT(*) FILTER (WHERE d.status = 'suspended') AS suspended,
              COUNT(*) FILTER (WHERE ${DOCS_TO_REVIEW_SQL}) AS docs_to_review,
              COUNT(*) FILTER (WHERE ${docIssuesSql()}) AS doc_issues
       ${DRIVER_LIST_FROM} ${cards.where}`,
      cards.params,
    ),
    pool.query(
      `SELECT d.city_id, COUNT(*) AS n ${DRIVER_LIST_FROM} ${cityFacet.where} GROUP BY d.city_id`,
      cityFacet.params,
    ),
    pool.query(
      `SELECT v.category_id, COUNT(*) AS n ${DRIVER_LIST_FROM} ${vehicleFacet.where} GROUP BY v.category_id`,
      vehicleFacet.params,
    ),
  ]);

  const s = summaryRes.rows[0];
  const summary: AdminDriverListSummary = {
    total: parseInt(s.total as string, 10),
    active: parseInt(s.active as string, 10),
    pending_approval: parseInt(s.pending_approval as string, 10),
    suspended: parseInt(s.suspended as string, 10),
    docs_to_review: parseInt(s.docs_to_review as string, 10),
    doc_issues: parseInt(s.doc_issues as string, 10),
  };

  const facets: AdminDriverListFacets = { cities: {}, categories: {} };
  for (const r of cityRes.rows)
    facets.cities[r.city_id === null ? "none" : String(r.city_id)] = parseInt(r.n as string, 10);
  for (const r of catRes.rows)
    if (r.category_id !== null)
      facets.categories[String(r.category_id)] = parseInt(r.n as string, 10);

  const rows: AdminDriverListRow[] = dataRes.rows.map((r) => ({
    id: String(r.id),
    code: r.code as string,
    phone: r.phone as string,
    full_name: r.full_name as string | null,
    email: r.email as string | null,
    status: r.status as DriverStatus,
    onboarding_step: r.onboarding_step as string,
    created_at: r.created_at as string,
    queued_at: (r.queued_at as string | null) ?? null,
    city: r.city_id
      ? { id: String(r.city_id), name: r.city_name as string }
      : null,
    vehicle: r.number_plate
      ? {
          number_plate: r.number_plate as string,
          vehicle_name: r.vehicle_name as string,
          category: r.vehicle_category as string,
        }
      : null,
    docs_submitted: parseInt(r.docs_submitted as string, 10),
    docs_approved: parseInt(r.docs_approved as string, 10),
    docs_pending: parseInt(r.docs_pending as string, 10),
    doc_issues: [],
  }));

  // The reasons, only for the rows on this page that the rule flags (a handful), so the list can say why without a click.
  await Promise.all(
    dataRes.rows.map(async (r, i) => {
      if (r.has_doc_issue) rows[i]!.doc_issues = await findDocIssues(BigInt(r.id as string));
    }),
  );

  return { rows, total: parseInt(totalRes.rows[0].total as string, 10), summary, facets };
}

export interface DriverExportRow {
  code: string;
  full_name: string | null;
  phone: string;
  email: string | null;
  status: string;
  onboarding_step: string;
  city_name: string | null;
  number_plate: string | null;
  vehicle_name: string | null;
  vehicle_category: string | null;
  docs_submitted: number;
  docs_approved: number;
  docs_pending: number;
  doc_issues: string;
  created_at: string;
  queued_at: string | null;
}

// Same WHERE as the list (so the file matches the screen), no paging. `max` is the caller's cap + 1.
export async function exportDrivers(
  filters: DriverListFilters,
  max: number,
): Promise<DriverExportRow[]> {
  const main = buildDriverWhere(filters);
  const res = await pool.query(
    `SELECT d.id, d.code, d.phone, d.full_name, d.email, d.status, d.onboarding_step, d.created_at,
            CASE WHEN d.status = 'pending_approval' THEN COALESCE(
              (SELECT MAX(h.created_at) FROM driver_status_history h WHERE h.driver_id = d.id AND h.to_status = 'pending_approval'),
              d.created_at) END AS queued_at,
            c.name AS city_name, v.number_plate, v.vehicle_name, vc.display_name AS vehicle_category,
            (SELECT COUNT(*) FROM driver_documents dd WHERE dd.driver_id = d.id) AS docs_submitted,
            (SELECT COUNT(*) FROM driver_documents dd WHERE dd.driver_id = d.id AND dd.status = 'approved') AS docs_approved,
            ${docIssuesSql()} AS has_doc_issue,
            CASE WHEN d.status IN ${DOCS_REVIEW_STATUSES_SQL} THEN
              (SELECT COUNT(*) FROM driver_documents dd WHERE dd.driver_id = d.id AND dd.status = 'pending'
                 AND dd.doc_type::text IN (${sqlList(REQUIRED_IDENTITY_DOCS)}))
              + (SELECT COUNT(*) FROM driver_vehicle_documents dvd JOIN driver_vehicles dv ON dv.id = dvd.vehicle_id
                 WHERE dv.driver_id = d.id AND dvd.status = 'pending' AND ${sqlVehicleDocApplies('dv', 'dvd')} AND dvd.doc_type::text IN (${sqlList(REQUIRED_VEHICLE_DOCS)}))
            ELSE 0 END AS docs_pending
       ${DRIVER_LIST_FROM}
       ${main.where}
       ORDER BY ${filters.status === "pending_approval" ? "queued_at ASC, d.id ASC" : "d.created_at DESC"}
       LIMIT $${main.params.length + 1}`,
    [...main.params, max],
  );

  // Reasons only for the flagged rows. Chunks of 10, not all at once: "Blocked by docs" can flag thousands and the pool is small.
  const reasons = new Map<number, string>();
  const flagged = res.rows.flatMap((r, i) => (r.has_doc_issue ? [i] : []));
  for (let k = 0; k < flagged.length; k += 10) {
    await Promise.all(
      flagged.slice(k, k + 10).map(async (i) => {
        reasons.set(i, (await findDocIssues(BigInt(res.rows[i].id as string))).map((x) => x.short).join("; "));
      }),
    );
  }

  return res.rows.map((r, i) => ({
    code: r.code as string,
    full_name: r.full_name as string | null,
    phone: r.phone as string,
    email: r.email as string | null,
    status: r.status as string,
    onboarding_step: r.onboarding_step as string,
    city_name: r.city_name as string | null,
    number_plate: r.number_plate as string | null,
    vehicle_name: r.vehicle_name as string | null,
    vehicle_category: r.vehicle_category as string | null,
    docs_submitted: parseInt(r.docs_submitted as string, 10),
    docs_approved: parseInt(r.docs_approved as string, 10),
    docs_pending: parseInt(r.docs_pending as string, 10),
    doc_issues: reasons.get(i) ?? "",
    created_at: r.created_at as string,
    queued_at: (r.queued_at as string | null) ?? null,
  }));
}

export async function getDriverById(
  id: bigint,
): Promise<AdminDriverDetail | null> {
  const driverRes = await pool.query(
    `SELECT
       d.*,
       v.id AS vehicle_id, v.number_plate, v.vehicle_name, v.model_year,
       v.color, v.fuel_type, v.seating_capacity, v.luggage_capacity, v.ac_availability,
       v.category_id, v.brand_id, v.model_id, v.needs_model_review,
       vc.display_name AS vehicle_category,
       vb.name AS vehicle_brand,
       dw.balance AS wallet_balance, dw.is_frozen AS wallet_is_frozen,
       ac.name AS assigned_city_name, ac.billing_mode AS assigned_city_billing_mode
     FROM drivers d
     LEFT JOIN driver_vehicles v ON v.driver_id = d.id
     LEFT JOIN vehicle_categories vc ON vc.id = v.category_id
     LEFT JOIN vehicle_brands vb ON vb.id = v.brand_id
     LEFT JOIN driver_wallets dw ON dw.driver_id = d.id
     LEFT JOIN cities ac ON ac.id = d.city_id
     WHERE d.id = $1`,
    [id],
  );

  if (!driverRes.rows.length) return null;
  const r = driverRes.rows[0];

  const [
    docsRes,
    vehicleDocsRes,
    historyRes,
    ratingsRes,
    warningsRes,
    recentRidesRes,
  ] = await Promise.all([
    pool.query(
      `SELECT dd.id::text, dd.doc_type, dd.file_url, dd.status, dd.rejection_note, dd.claimed_valid_until, dd.verified_valid_until, dd.updated_at,
              dd.uploaded_by_admin_id::text, ua.email AS uploaded_by_admin_email
       FROM driver_documents dd
       LEFT JOIN admins ua ON ua.id = dd.uploaded_by_admin_id
       WHERE dd.driver_id = $1 ORDER BY dd.doc_type`,
      [id],
    ),
    pool.query(
      `SELECT dvd.id::text, dvd.doc_type, dvd.file_url, dvd.status, dvd.rejection_note,
              dvd.claimed_valid_until, dvd.verified_valid_until, dvd.updated_at,
              dvd.uploaded_by_admin_id::text, ua.email AS uploaded_by_admin_email
       FROM driver_vehicle_documents dvd
       JOIN driver_vehicles dv ON dv.id = dvd.vehicle_id
       LEFT JOIN admins ua ON ua.id = dvd.uploaded_by_admin_id
       WHERE dv.driver_id = $1
       ORDER BY dvd.doc_type`,
      [id],
    ),
    pool.query(
      `SELECT from_status, to_status, reason, created_at
       FROM driver_status_history
       WHERE driver_id = $1
       ORDER BY created_at DESC`,
      [id],
    ),
    pool.query(
      `SELECT rt.id::text, rt.score, rt.comment, rt.created_at, rt.ride_id::text,
              COALESCE(array_agg(rtd.label) FILTER (WHERE rtd.label IS NOT NULL), '{}') AS tags
       FROM ratings rt
       LEFT JOIN rating_tags rtg ON rtg.rating_id = rt.id
       LEFT JOIN rating_tag_definitions rtd ON rtd.id = rtg.tag_id
       WHERE rt.to_driver_id = $1
       GROUP BY rt.id
       ORDER BY rt.created_at DESC
       LIMIT 20`,
      [id],
    ),
    pool.query(
      `SELECT dw.id::text, dw.category, dw.severity, dw.description,
              dw.acknowledged_at, dw.expires_at, dw.created_at,
              a.email AS issued_by_email
       FROM driver_warnings dw
       LEFT JOIN admins a ON a.id = dw.issued_by
       WHERE dw.driver_id = $1
       ORDER BY dw.created_at DESC`,
      [id],
    ),
    pool.query(
      `SELECT r.id::text, r.status, r.ride_type, r.requested_at, r.completed_at,
              COALESCE(fs.total_final, fs.total_estimated)::text AS fare,
              u.name AS user_name
       FROM rides r
       JOIN users u ON u.id = r.user_id
       LEFT JOIN fare_snapshots fs ON fs.ride_id = r.id
       WHERE r.driver_id = $1
       ORDER BY r.requested_at DESC
       LIMIT 10`,
      [id],
    ),
  ]);

  // Which documents keep this driver off the road and why (expired, rejected, waiting for review, missing): the same list the
  // driver sees when going online, so an admin can tell them what to fix without asking a developer.
  const docIssues = await findDocIssues(id);

  return {
    id: String(r.id),
    code: r.code as string,
    phone: r.phone as string,
    full_name: r.full_name as string | null,
    email: r.email as string | null,
    gender: r.gender as string | null,
    date_of_birth: r.date_of_birth as string | null,
    residential_address: r.residential_address as string | null,
    state: r.state as string | null,
    city: r.city as string | null,
    pincode: r.pincode as string | null,
    experience_years: r.experience_years as number | null,
    emergency_contact: r.emergency_contact as string | null,
    languages_known: (r.languages_known as string[]) ?? [],
    aadhaar_number: r.aadhaar_number
      ? "XXXX-XXXX-" + (r.aadhaar_number as string).slice(-4)
      : null,
    license_number: r.license_number as string | null,
    city_id: r.city_id ? String(r.city_id) : null,
    assigned_city_name: r.assigned_city_name as string | null,
    assigned_city_billing_mode: r.assigned_city_billing_mode as
      | "commission"
      | "package"
      | null,
    status: r.status as DriverStatus,
    onboarding_step: r.onboarding_step as string,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
    vehicle: r.vehicle_id
      ? {
          id: String(r.vehicle_id),
          number_plate: r.number_plate as string,
          vehicle_name: r.vehicle_name as string,
          model_year: r.model_year as number,
          color: r.color as string,
          fuel_type: r.fuel_type as string,
          seating_capacity: r.seating_capacity as number,
          luggage_capacity: r.luggage_capacity as number,
          ac_availability: r.ac_availability as boolean,
          needs_model_review: r.needs_model_review as boolean,
          category_id: r.category_id ? String(r.category_id) : null,
          brand_id: r.brand_id ? String(r.brand_id) : null,
          model_id: r.model_id ? String(r.model_id) : null,
          category: r.vehicle_category as string,
          brand: r.vehicle_brand as string,
        }
      : null,
    doc_issues: docIssues,
    documents: docsRes.rows as AdminDriverDetail["documents"],
    vehicle_documents:
      vehicleDocsRes.rows as AdminDriverDetail["vehicle_documents"],
    status_history: historyRes.rows as AdminDriverDetail["status_history"],
    wallet:
      r.wallet_balance !== null
        ? {
            balance: r.wallet_balance as string,
            is_frozen: r.wallet_is_frozen as boolean,
          }
        : null,
    rating_avg: r.rating_avg as string,
    total_ratings: r.total_ratings as number,
    ratings: ratingsRes.rows as AdminDriverDetail["ratings"],
    warnings: warningsRes.rows as AdminDriverDetail["warnings"],
    recent_rides: recentRidesRes.rows as AdminDriverDetail["recent_rides"],
  };
}

// Making a driver 'active' is the admin's sign-off on their vehicle too: go-online requires the vehicle to be
// 'active' (DEF-24) and nothing else moves a new vehicle off 'pending'. EVERY path that sets a driver active must
// call this (updateDriverStatus, and syncDriverStatusAfterDocChange's docs_rejected -> active re-approval, which
// used to skip it and left re-approved drivers unable to go online). Never touches blacklisted/inactive vehicles.
async function activatePendingPrimaryVehicle(client: PoolClient, driverId: bigint): Promise<void> {
  await client.query(
    `UPDATE driver_vehicles SET status = 'active', updated_at = now()
     WHERE driver_id = $1 AND is_primary = true AND status = 'pending'`,
    [driverId],
  );
}

export async function updateDriverStatus(
  driverId: bigint,
  adminId: bigint,
  fromStatus: DriverStatus,
  toStatus: DriverStatus,
  reason?: string,
  onboardingStep?: string,
  ipAddress?: string | null,
): Promise<void> {
  const client = await pool.connect();
  let beforeState: Record<string, unknown> | null = null;
  let afterState: Record<string, unknown> | null = null;
  try {
    await client.query("BEGIN");

    const beforeRes = await client.query(
      "SELECT * FROM drivers WHERE id = $1 FOR UPDATE",
      [driverId],
    );
    beforeState = beforeRes.rows[0] ?? null;

    if (toStatus === "active") {
      await client.query(
        `UPDATE drivers
         SET status = $1,
             onboarding_step = COALESCE($3, onboarding_step),
             approved_by  = $4,
             approved_at  = now(),
             updated_at   = now()
         WHERE id = $2`,
        [toStatus, driverId, onboardingStep ?? null, adminId],
      );
      await activatePendingPrimaryVehicle(client, driverId);
    } else {
      await client.query(
        `UPDATE drivers
         SET status = $1,
             onboarding_step = COALESCE($3, onboarding_step),
             updated_at   = now()
         WHERE id = $2`,
        [toStatus, driverId, onboardingStep ?? null],
      );
    }
    await client.query(
      `INSERT INTO driver_status_history (driver_id, from_status, to_status, reason, changed_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [driverId, fromStatus, toStatus, reason ?? null, adminId],
    );

    const afterRes = await client.query("SELECT * FROM drivers WHERE id = $1", [
      driverId,
    ]);
    afterState = afterRes.rows[0] ?? null;

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  // Enqueued only after COMMIT succeeds — a rolled-back status change never
  // gets an audit entry.
  await recordAuditLog({
    adminId,
    action: "drivers.status_change",
    targetTable: "drivers",
    targetId: driverId,
    beforeState,
    afterState,
    ipAddress: ipAddress ?? null,
  });
}

// Hard-deletes a driver and every row that references it. Most of these FKs
// are NO ACTION (only driver_documents/driver_vehicles/driver_status_history
// CASCADE, driver_audit_logs SET NULL — see CLAUDE.md pending-ops history),
// so this walks the dependency graph bottom-up by hand inside one
// transaction rather than relying on the DB to do it. Order matters: each
// DELETE below must run after every table that still holds a NO ACTION FK
// into it. Deliberately sequential (not a multi-CTE statement) — Postgres
// does not guarantee execution order between independent data-modifying
// CTEs in the same WITH, which would silently reintroduce the exact FK
// ordering bug this function exists to avoid.
export async function deleteDriver(
  driverId: bigint,
  adminId: bigint,
  reason: string,
  ipAddress: string | null,
): Promise<void> {
  const client = await pool.connect();
  let beforeState: Record<string, unknown> | null = null;
  let docUrls: string[] = [];
  try {
    await client.query("BEGIN");

    const driverRes = await client.query(
      "SELECT * FROM drivers WHERE id = $1 FOR UPDATE",
      [driverId],
    );
    beforeState = driverRes.rows[0] ?? null;
    if (!beforeState) {
      await client.query("ROLLBACK");
      return;
    }

    const docsRes = await client.query(
      `SELECT file_url FROM driver_documents WHERE driver_id = $1
       UNION ALL
       SELECT dvd.file_url FROM driver_vehicle_documents dvd
       JOIN driver_vehicles dv ON dv.id = dvd.vehicle_id
       WHERE dv.driver_id = $1`,
      [driverId],
    );
    docUrls = docsRes.rows.map((r) => r["file_url"] as string);

    // dispute-scoped children (disputes deleted further down)
    await client.query(
      `DELETE FROM dispute_actions WHERE dispute_id IN
       (SELECT id FROM disputes WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1) OR initiated_by_driver = $1)`,
      [driverId],
    );
    await client.query(
      `DELETE FROM dispute_evidence WHERE dispute_id IN
       (SELECT id FROM disputes WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1) OR initiated_by_driver = $1)
       OR uploaded_by_driver = $1`,
      [driverId],
    );
    await client.query("DELETE FROM driver_warnings WHERE driver_id = $1", [
      driverId,
    ]);
    await client.query(
      `DELETE FROM refunds WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1)
       OR payment_id IN (SELECT id FROM payments WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1) OR driver_id = $1)
       OR dispute_id IN (SELECT id FROM disputes WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1) OR initiated_by_driver = $1)`,
      [driverId],
    );
    await client.query(
      `DELETE FROM payment_gateway_events WHERE payment_id IN
       (SELECT id FROM payments WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1) OR driver_id = $1)`,
      [driverId],
    );
    await client.query("DELETE FROM driver_earnings WHERE driver_id = $1", [
      driverId,
    ]);
    await client.query(
      `DELETE FROM disputes WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1) OR initiated_by_driver = $1`,
      [driverId],
    );

    // ride-scoped children
    await client.query(
      `DELETE FROM exotel_call_events WHERE ride_call_mask_id IN
       (SELECT id FROM ride_call_masks WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1))`,
      [driverId],
    );
    for (const table of [
      "ride_messages",
      "ride_otp_events",
      "ride_stops",
      "ride_call_masks",
      "ride_eta_snapshots",
      "ride_status_history",
    ]) {
      await client.query(
        `DELETE FROM ${table} WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1)`,
        [driverId],
      );
    }
    await client.query(
      "DELETE FROM sos_alerts WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1) OR triggered_by_driver = $1",
      [driverId],
    );
    // rating_tags is a child of ratings — must clear before the ratings delete below
    await client.query(
      `DELETE FROM rating_tags WHERE rating_id IN
       (SELECT id FROM ratings WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1) OR from_driver_id = $1 OR to_driver_id = $1)`,
      [driverId],
    );
    await client.query(
      "DELETE FROM ratings WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1) OR from_driver_id = $1 OR to_driver_id = $1",
      [driverId],
    );
    await client.query(
      "DELETE FROM ride_cancellations WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1) OR cancelled_by_driver_id = $1",
      [driverId],
    );
    await client.query(
      "DELETE FROM ride_advance_meta WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1) OR claimed_by_driver_id = $1",
      [driverId],
    );
    await client.query(
      "DELETE FROM ride_assignments WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1) OR driver_id = $1",
      [driverId],
    );
    await client.query(
      "DELETE FROM tax_deductions WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1) OR driver_id = $1",
      [driverId],
    );
    // speed_alert_log.ride_id is a NO ACTION FK into rides — must clear before the rides delete below
    await client.query(
      "DELETE FROM speed_alert_log WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1) OR driver_id = $1",
      [driverId],
    );
    await client.query(
      "DELETE FROM user_wallet_ledger WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1)",
      [driverId],
    );
    // wallet ledgers hold ride_id FKs too — must clear before the rides delete below
    await client.query(
      "DELETE FROM driver_wallet_ledger WHERE wallet_id IN (SELECT id FROM driver_wallets WHERE driver_id = $1) OR driver_id = $1",
      [driverId],
    );
    // GST tax invoices must be kept for 72 months (CGST Act s.36): a driver who has been issued one is not purged. Checked first, so the
    // whole purge rolls back instead of leaving a half-deleted driver.
    const invoiced = await client.query("SELECT 1 FROM driver_invoices WHERE driver_id = $1 LIMIT 1", [driverId]);
    if ((invoiced.rowCount ?? 0) > 0) {
      throw Object.assign(new Error("This driver has GST tax invoices, which must be kept for 72 months, so the account cannot be purged. Suspend it instead."), { httpStatus: 409 });
    }
    await client.query(
      "DELETE FROM driver_package_ledger WHERE wallet_id IN (SELECT id FROM driver_package_wallets WHERE driver_id = $1) OR driver_id = $1",
      [driverId],
    );
    // credit lots reference the wallet and the purchase order: they go before both
    await client.query("DELETE FROM package_credit_lots WHERE driver_id = $1", [driverId]);
    await client.query("DELETE FROM settlements WHERE driver_id = $1", [
      driverId,
    ]);
    // payments must go before fare_snapshots — payments.fare_snapshot_id is a NO ACTION FK into it
    await client.query(
      "DELETE FROM payments WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1) OR driver_id = $1",
      [driverId],
    );
    await client.query(
      "DELETE FROM fare_snapshots WHERE ride_id IN (SELECT id FROM rides WHERE driver_id = $1)",
      [driverId],
    );
    await client.query("DELETE FROM rides WHERE driver_id = $1", [driverId]);

    // session/vehicle-scoped
    await client.query(
      "DELETE FROM return_cab_routes WHERE session_id IN (SELECT id FROM driver_sessions WHERE driver_id = $1) OR driver_id = $1",
      [driverId],
    );
    await client.query(
      "DELETE FROM driver_location_snapshots WHERE session_id IN (SELECT id FROM driver_sessions WHERE driver_id = $1) OR driver_id = $1",
      [driverId],
    );
    await client.query(
      "DELETE FROM driver_session_history WHERE session_id IN (SELECT id FROM driver_sessions WHERE driver_id = $1) OR driver_id = $1",
      [driverId],
    );
    await client.query("DELETE FROM driver_sessions WHERE driver_id = $1", [
      driverId,
    ]);
    await client.query(
      "DELETE FROM driver_verifications WHERE driver_id = $1",
      [driverId],
    );
    await client.query("DELETE FROM gps_tracks WHERE driver_id = $1", [
      driverId,
    ]); // partitioned parent — PG routes to the right monthly partition

    // wallets (ledgers already cleared above, before the rides delete)
    await client.query("DELETE FROM driver_wallets WHERE driver_id = $1", [
      driverId,
    ]);
    await client.query(
      "DELETE FROM driver_package_wallets WHERE driver_id = $1",
      [driverId],
    );
    await client.query(
      "DELETE FROM package_purchase_orders WHERE driver_id = $1",
      [driverId],
    );
    await client.query(
      "DELETE FROM wallet_topup_orders WHERE driver_id = $1",
      [driverId],
    );
    await client.query("DELETE FROM driver_payout_holds WHERE driver_id = $1", [
      driverId,
    ]);
    await client.query(
      "DELETE FROM driver_bank_accounts WHERE driver_id = $1",
      [driverId],
    );
    await client.query("DELETE FROM driver_tax_profile WHERE driver_id = $1", [
      driverId,
    ]);

    // Finally the driver row — cascades to driver_documents, driver_vehicles
    // (which cascades to driver_vehicle_documents), driver_status_history;
    // driver_audit_logs.driver_id is SET NULL, keeping the audit trail intact.
    await client.query("DELETE FROM drivers WHERE id = $1", [driverId]);

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  // Only after COMMIT succeeds: best-effort S3 cleanup (DB is the source of
  // truth; a stray orphaned object is a cost issue, not a correctness one)
  // and the audit log entry.
  await Promise.all(
    docUrls.map((url) =>
      deleteFile(url).catch((err) =>
        logger.warn(
          { err, url, driverId: driverId.toString() },
          "driver delete: failed to remove S3 object",
        ),
      ),
    ),
  );

  await recordAuditLog({
    adminId,
    action: "drivers.delete",
    targetTable: "drivers",
    targetId: driverId,
    beforeState,
    afterState: null,
    ipAddress: ipAddress ?? null,
    reason,
  });
}

// Keeps drivers.status in sync with per-document approval state after a doc
// approve/reject. The row lock has to cover the eligibility recheck, not just
// the write -- two concurrent doc mutations on the same driver must serialize
// on the DECISION, not just the write -- so this can't be built by calling
// updateDriverStatus() above (it takes a pre-decided toStatus and opens its
// own separate transaction, which would leave the same TOCTOU race).
export async function syncDriverStatusAfterDocChange(
  driverId: bigint,
  adminId: bigint,
): Promise<void> {
  let beforeStatus: string | null = null;
  let afterStatus: string | null = null;

  await withTransaction(async (client) => {
    const { rows } = await client.query<{ status: string }>(
      "SELECT status FROM drivers WHERE id = $1 FOR UPDATE",
      [driverId],
    );
    const currentStatus = rows[0]?.status;
    if (!currentStatus) return;

    const eligible = await hasApprovedRequiredDocs(driverId, client);
    if (!eligible && currentStatus === "active") {
      beforeStatus = currentStatus;
      afterStatus = "docs_rejected";
      await client.query(
        `UPDATE drivers SET status = 'docs_rejected', onboarding_step = 'documents', updated_at = now() WHERE id = $1`,
        [driverId],
      );
      await client.query(
        `INSERT INTO driver_status_history (driver_id, from_status, to_status, reason, changed_by)
         VALUES ($1, $2, 'docs_rejected', 'Document rejected or expired', $3)`,
        [driverId, currentStatus, adminId],
      );
      // Revocation must also revoke presence: ending the session inside this same
      // FOR UPDATE transaction closes the window where a now-ineligible driver keeps
      // a live 'online' session (misleading ops dashboards + a re-check race). The
      // broadcast candidate query already excludes them from matching (see
      // docIssueExistsSql), so this is the second half of "eligibility is an
      // invariant of being online", not just a gate at go-online.
      await client.query(
        `UPDATE driver_sessions
         SET status = 'offline', went_offline_at = now(), offline_reason = 'docs_revoked'
         WHERE driver_id = $1 AND status = 'online'`,
        [driverId],
      );
    } else if (eligible && currentStatus === "docs_rejected") {
      beforeStatus = currentStatus;
      afterStatus = "active";
      await client.query(
        `UPDATE drivers SET status = 'active', approved_by = $2, approved_at = now(), updated_at = now() WHERE id = $1`,
        [driverId, adminId],
      );
      await activatePendingPrimaryVehicle(client, driverId);
      await client.query(
        `INSERT INTO driver_status_history (driver_id, from_status, to_status, reason, changed_by)
         VALUES ($1, 'docs_rejected', 'active', 'All documents re-approved', $2)`,
        [driverId, adminId],
      );
    }
  });

  if (beforeStatus && afterStatus) {
    await recordAuditLog({
      adminId,
      action: "drivers.status_change",
      targetTable: "drivers",
      targetId: driverId,
      beforeState: { status: beforeStatus },
      afterState: { status: afterStatus },
      ipAddress: null,
    });
  }
}

// Full paginated ride history for the driver detail page's Rides tab — the
// same query the detail payload's `recent_rides` snapshot uses, minus the
// LIMIT 10, plus a count for pagination.
export async function listDriverRides(
  driverId: bigint,
  limit: number,
  offset: number,
): Promise<{ rows: AdminDriverDetail["recent_rides"]; total: number }> {
  const countRes = await pool.query(
    "SELECT COUNT(*) FROM rides WHERE driver_id = $1",
    [driverId],
  );
  const total = parseInt(countRes.rows[0].count as string, 10);

  const dataRes = await pool.query(
    `SELECT r.id::text, r.status, r.ride_type, r.requested_at, r.completed_at,
            COALESCE(fs.total_final, fs.total_estimated)::text AS fare,
            u.name AS user_name
     FROM rides r
     JOIN users u ON u.id = r.user_id
     LEFT JOIN fare_snapshots fs ON fs.ride_id = r.id
     WHERE r.driver_id = $1
     ORDER BY r.requested_at DESC
     LIMIT $2 OFFSET $3`,
    [driverId, limit, offset],
  );

  return { rows: dataRes.rows as AdminDriverDetail["recent_rides"], total };
}

// Driver-scoped transaction list for the Earnings tab — mirrors
// listAdminPayments but pre-filtered to one driver and reachable by
// ops_admin (the global /payments list is finance_admin-gated).
export async function listDriverPayments(
  driverId: bigint,
  limit: number,
  offset: number,
): Promise<{ rows: unknown[]; total: number; totalCapped: boolean }> {
  // payments.driver_id is written once, from the ride's driver, when the payment row is created (payments.service.ts),
  // so it always equals rides.driver_id (0 mismatches over 770,547 payments on production) and payments_driver_idx
  // (driver_id, created_at DESC) serves this list directly. Filtering through rides instead let the planner walk
  // every payment by created_at and probe rides one by one (1.2 s for a driver with 32 payments).
  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM payments p WHERE p.driver_id = $1 LIMIT ${COUNT_CAP + 1}) t`,
    [driverId],
  );
  const { total, totalCapped } = capTotal(countRes.rows[0].n as number);

  // Page the bare payment ids first (single-table query, so the driver index is the obvious plan), then join.
  const dataRes = await pool.query(
    `SELECT p.id::text, p.status, p.channel, p.created_at,
            p.amount::text, p.discount_amount::text, p.commission_amount::text, p.driver_earning::text,
            r.id::text AS ride_id,
            u.name AS user_name
     FROM (
       SELECT id FROM payments WHERE driver_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2 OFFSET $3
     ) pg
     JOIN payments p ON p.id = pg.id
     JOIN rides r ON r.id = p.ride_id
     JOIN users u ON u.id = r.user_id
     ORDER BY p.created_at DESC, p.id DESC`,
    [driverId, limit, offset],
  );

  return { rows: dataRes.rows, total, totalCapped };
}

// Corrects driver personal/identity fields to match their real documents — a
// trusted admin override, not a re-verification (see docs/... admin driver
// correction plan). No status/onboarding_step change.
export async function updateDriverProfile(
  driverId: bigint,
  adminId: bigint,
  fields: Omit<UpdateDriverProfilePayload, "reason">,
  reason: string,
  ipAddress: string | null,
): Promise<void> {
  const setClauses: string[] = [];
  const values: unknown[] = [];
  for (const col of PROFILE_EDITABLE_COLUMNS) {
    if (fields[col] !== undefined) {
      values.push(fields[col]);
      setClauses.push(`${col} = $${values.length}`);
    }
  }

  const client = await pool.connect();
  let beforeState: Record<string, unknown> | null = null;
  let afterState: Record<string, unknown> | null = null;
  try {
    await client.query("BEGIN");

    const beforeRes = await client.query(
      "SELECT * FROM drivers WHERE id = $1 FOR UPDATE",
      [driverId],
    );
    beforeState = beforeRes.rows[0] ?? null;

    if (setClauses.length > 0) {
      values.push(driverId);
      await client.query(
        `UPDATE drivers SET ${setClauses.join(", ")}, updated_at = now() WHERE id = $${values.length}`,
        values,
      );
    }

    const afterRes = await client.query("SELECT * FROM drivers WHERE id = $1", [
      driverId,
    ]);
    afterState = afterRes.rows[0] ?? null;

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  await recordAuditLog({
    adminId,
    action: "drivers.profile_correction",
    targetTable: "drivers",
    targetId: driverId,
    beforeState,
    afterState,
    reason,
    ipAddress,
  });
}

// Corrects vehicle spec fields to match the real vehicle (wrong category
// picked at onboarding, plate typo, etc) — a trusted admin override, same
// shape as updateDriverProfile above. category_id/brand_id/model_id and
// number_plate are DB-constrained (FK / UNIQUE) — invalid values surface as
// a clean 409 via the existing global 23503/23505 handling in
// error.middleware.ts, so no extra existence/uniqueness checks needed here.
export async function updateDriverVehicle(
  vehicleId: bigint,
  adminId: bigint,
  fields: {
    category_id?: bigint;
    brand_id?: bigint;
    model_id?: bigint | null;
    vehicle_name?: string;
    number_plate?: string;
    model_year?: number;
    color?: string;
    fuel_type?: string;
    seating_capacity?: number;
    luggage_capacity?: number;
    ac_availability?: boolean;
  },
  reason: string,
  ipAddress: string | null,
): Promise<void> {
  const setClauses: string[] = [];
  const values: unknown[] = [];
  for (const col of VEHICLE_EDITABLE_COLUMNS) {
    if (fields[col] !== undefined) {
      values.push(fields[col]);
      setClauses.push(`${col} = $${values.length}`);
    }
  }

  const client = await pool.connect();
  let beforeState: Record<string, unknown> | null = null;
  let afterState: Record<string, unknown> | null = null;
  try {
    await client.query("BEGIN");

    const beforeRes = await client.query(
      "SELECT * FROM driver_vehicles WHERE id = $1 FOR UPDATE",
      [vehicleId],
    );
    beforeState = beforeRes.rows[0] ?? null;

    if (setClauses.length > 0) {
      values.push(vehicleId);
      await client.query(
        `UPDATE driver_vehicles SET ${setClauses.join(", ")}${fields.model_id != null ? ", needs_model_review = false" : ""}, updated_at = now() WHERE id = $${values.length}`,
        values,
      );
    }

    const afterRes = await client.query(
      "SELECT * FROM driver_vehicles WHERE id = $1",
      [vehicleId],
    );
    afterState = afterRes.rows[0] ?? null;

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  await recordAuditLog({
    adminId,
    action: "vehicles.profile_correction",
    targetTable: "driver_vehicles",
    targetId: vehicleId,
    beforeState,
    afterState,
    reason,
    ipAddress,
  });
}

// ─── Vehicle categories ───────────────────────────────────────────────────────

export async function listAdminCategories(): Promise<AdminVehicleCategory[]> {
  const res = await pool.query(
    `SELECT vc.id, vc.slug, vc.display_name, vc.max_passengers, vc.luggage_capacity, vc.is_active, vc.created_at,
            COUNT(dv.id)::int AS driver_count
     FROM vehicle_categories vc
     LEFT JOIN driver_vehicles dv ON dv.category_id = vc.id
     GROUP BY vc.id
     ORDER BY vc.display_name`,
  );
  return res.rows.map((r) => ({
    id: String(r.id),
    slug: r.slug as string,
    display_name: r.display_name as string,
    max_passengers: r.max_passengers as number,
    luggage_capacity: r.luggage_capacity as number,
    is_active: r.is_active as boolean,
    created_at: r.created_at as string,
    driver_count: r.driver_count as number,
  }));
}

export async function createCategory(data: {
  slug: string;
  display_name: string;
  max_passengers: number;
  luggage_capacity: number;
  is_active: boolean;
}): Promise<AdminVehicleCategory> {
  const res = await pool.query(
    `INSERT INTO vehicle_categories (slug, display_name, max_passengers, luggage_capacity, is_active)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, slug, display_name, max_passengers, luggage_capacity, is_active, created_at`,
    [data.slug, data.display_name, data.max_passengers, data.luggage_capacity, data.is_active],
  );
  const r = res.rows[0];
  await invalidate(VEHICLE_CATEGORIES_ALL_KEY);
  return {
    id: String(r.id),
    slug: r.slug,
    display_name: r.display_name,
    max_passengers: r.max_passengers,
    luggage_capacity: r.luggage_capacity,
    is_active: r.is_active,
    created_at: r.created_at,
    driver_count: 0,
  };
}

/** The category's current slug, or null when there is no such category. */
export async function getCategorySlug(id: bigint): Promise<string | null> {
  const res = await pool.query('SELECT slug FROM vehicle_categories WHERE id = $1', [id]);
  return res.rows[0] ? String(res.rows[0].slug) : null;
}

export async function updateCategory(
  id: bigint,
  data: { slug?: string; display_name?: string; max_passengers?: number; luggage_capacity?: number; is_active?: boolean },
): Promise<AdminVehicleCategory | null> {
  const sets: string[] = [];
  const params: unknown[] = [];
  let p = 1;
  if (data.slug !== undefined) {
    sets.push(`slug = $${p++}`);
    params.push(data.slug);
  }
  if (data.display_name !== undefined) {
    sets.push(`display_name = $${p++}`);
    params.push(data.display_name);
  }
  if (data.max_passengers !== undefined) {
    sets.push(`max_passengers = $${p++}`);
    params.push(data.max_passengers);
  }
  if (data.luggage_capacity !== undefined) {
    sets.push(`luggage_capacity = $${p++}`);
    params.push(data.luggage_capacity);
  }
  if (data.is_active !== undefined) {
    sets.push(`is_active = $${p++}`);
    params.push(data.is_active);
  }
  if (!sets.length) return null;
  params.push(id);
  const res = await pool.query(
    `UPDATE vehicle_categories SET ${sets.join(", ")} WHERE id = $${p}
     RETURNING id, slug, display_name, max_passengers, luggage_capacity, is_active, created_at`,
    params,
  );
  if (!res.rows.length) return null;
  const r = res.rows[0];
  await invalidate(VEHICLE_CATEGORIES_ALL_KEY);
  return {
    id: String(r.id),
    slug: r.slug,
    display_name: r.display_name,
    max_passengers: r.max_passengers,
    luggage_capacity: r.luggage_capacity,
    is_active: r.is_active,
    created_at: r.created_at,
    driver_count: 0,
  };
}

// ─── Vehicle brands ───────────────────────────────────────────────────────────

export async function listAdminBrands(): Promise<AdminVehicleBrand[]> {
  const res = await pool.query(
    `SELECT vb.id, vb.name, vb.logo_url, vb.is_active, vb.created_at,
            COUNT(vm.id)::int AS model_count
     FROM vehicle_brands vb
     LEFT JOIN vehicle_models vm ON vm.brand_id = vb.id
     GROUP BY vb.id
     ORDER BY vb.name`,
  );
  return res.rows.map((r) => ({
    id: String(r.id),
    name: r.name as string,
    logo_url: r.logo_url as string | null,
    is_active: r.is_active as boolean,
    created_at: r.created_at as string,
    model_count: r.model_count as number,
  }));
}

export async function createBrand(data: {
  name: string;
  is_active: boolean;
}): Promise<AdminVehicleBrand> {
  const res = await pool.query(
    `INSERT INTO vehicle_brands (name, is_active) VALUES ($1, $2)
     RETURNING id, name, logo_url, is_active, created_at`,
    [data.name, data.is_active],
  );
  const r = res.rows[0];
  return {
    id: String(r.id),
    name: r.name,
    logo_url: r.logo_url,
    is_active: r.is_active,
    created_at: r.created_at,
    model_count: 0,
  };
}

export async function updateBrand(
  id: bigint,
  data: { name?: string; is_active?: boolean },
): Promise<AdminVehicleBrand | null> {
  const sets: string[] = [];
  const params: unknown[] = [];
  let p = 1;
  if (data.name !== undefined) {
    sets.push(`name = $${p++}`);
    params.push(data.name);
  }
  if (data.is_active !== undefined) {
    sets.push(`is_active = $${p++}`);
    params.push(data.is_active);
  }
  if (!sets.length) return null;
  params.push(id);
  const res = await pool.query(
    `UPDATE vehicle_brands SET ${sets.join(", ")} WHERE id = $${p}
     RETURNING id, name, logo_url, is_active, created_at`,
    params,
  );
  if (!res.rows.length) return null;
  const r = res.rows[0];
  return {
    id: String(r.id),
    name: r.name,
    logo_url: r.logo_url,
    is_active: r.is_active,
    created_at: r.created_at,
    model_count: 0,
  };
}

// ─── Vehicle models ───────────────────────────────────────────────────────────

export async function listAdminModels(
  brandId?: bigint,
): Promise<AdminVehicleModel[]> {
  const params: unknown[] = [];
  const where = brandId ? (params.push(brandId), "WHERE vm.brand_id = $1") : "";
  const res = await pool.query(
    `SELECT vm.id, vm.brand_id, vm.name, vm.typical_category_id, vm.fuel_types, vm.is_active, vm.created_at,
            vb.name AS brand_name,
            vc.display_name AS typical_category_name
     FROM vehicle_models vm
     JOIN vehicle_brands vb ON vb.id = vm.brand_id
     LEFT JOIN vehicle_categories vc ON vc.id = vm.typical_category_id
     ${where}
     ORDER BY vb.name, vm.name`,
    params,
  );
  return res.rows.map((r) => ({
    id: String(r.id),
    brand_id: String(r.brand_id),
    name: r.name as string,
    typical_category_id: r.typical_category_id
      ? String(r.typical_category_id)
      : null,
    fuel_types: (r.fuel_types as string[] | null) ?? null,
    is_active: r.is_active as boolean,
    created_at: r.created_at as string,
    brand_name: r.brand_name as string,
    typical_category_name: r.typical_category_name as string | null,
  }));
}

export async function createModel(data: {
  brand_id: bigint;
  name: string;
  typical_category_id?: bigint | null;
  fuel_types?: string[] | null;
  is_active: boolean;
}): Promise<AdminVehicleModel> {
  const res = await pool.query(
    `INSERT INTO vehicle_models (brand_id, name, typical_category_id, fuel_types, is_active)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, brand_id, name, typical_category_id, fuel_types, is_active, created_at`,
    [
      data.brand_id,
      data.name,
      data.typical_category_id ?? null,
      data.fuel_types ?? null,
      data.is_active,
    ],
  );
  const r = res.rows[0];
  return {
    id: String(r.id),
    brand_id: String(r.brand_id),
    name: r.name,
    typical_category_id: r.typical_category_id
      ? String(r.typical_category_id)
      : null,
    fuel_types: r.fuel_types ?? null,
    is_active: r.is_active,
    created_at: r.created_at,
    brand_name: "",
    typical_category_name: null,
  };
}

export async function updateModel(
  id: bigint,
  data: {
    name?: string;
    typical_category_id?: bigint | null;
    fuel_types?: string[] | null;
    is_active?: boolean;
  },
): Promise<AdminVehicleModel | null> {
  const sets: string[] = [];
  const params: unknown[] = [];
  let p = 1;
  if (data.name !== undefined) {
    sets.push(`name = $${p++}`);
    params.push(data.name);
  }
  if ("typical_category_id" in data) {
    sets.push(`typical_category_id = $${p++}`);
    params.push(data.typical_category_id ?? null);
  }
  if ("fuel_types" in data) {
    sets.push(`fuel_types = $${p++}`);
    params.push(data.fuel_types ?? null);
  }
  if (data.is_active !== undefined) {
    sets.push(`is_active = $${p++}`);
    params.push(data.is_active);
  }
  if (!sets.length) return null;
  params.push(id);
  const res = await pool.query(
    `UPDATE vehicle_models SET ${sets.join(", ")} WHERE id = $${p}
     RETURNING id, brand_id, name, typical_category_id, fuel_types, is_active, created_at`,
    params,
  );
  if (!res.rows.length) return null;
  const r = res.rows[0];
  return {
    id: String(r.id),
    brand_id: String(r.brand_id),
    name: r.name,
    typical_category_id: r.typical_category_id
      ? String(r.typical_category_id)
      : null,
    fuel_types: r.fuel_types ?? null,
    is_active: r.is_active,
    created_at: r.created_at,
    brand_name: "",
    typical_category_name: null,
  };
}

// ─── Fleet ────────────────────────────────────────────────────────────────────

export interface FleetReportFilters {
  status?: string;
  categoryId?: number;
  cityId?: number;
  /** Part of a cab number or of the driver's phone. */
  search?: string;
  /** YYYY-MM-DD: only cabs with at least one document running out on or before this day (already expired included). */
  expiringBy?: string;
}

/**
 * The fleet report download: one row per cab with its city and the dates the office tracks. Expiry dates are the
 * admin-verified ones (verified_valid_until) of approved or expired documents; a pending upload's claimed date is not a fact yet.
 */
export async function listFleetReport(f: FleetReportFilters, limit: number): Promise<Record<string, unknown>[]> {
  const params: unknown[] = [];
  const where: string[] = [];
  const add = (sql: (p: string) => string, v: unknown) => { params.push(v); where.push(sql(`$${params.length}`)); };
  if (f.status) add((p) => `dv.status = ${p}::vehicle_state`, f.status);
  if (f.categoryId !== undefined) add((p) => `dv.category_id = ${p}`, f.categoryId);
  if (f.cityId !== undefined) add((p) => `d.city_id = ${p}`, f.cityId);
  if (f.search) {
    const plate = f.search.toUpperCase().replace(/[^A-Z0-9]/g, "");
    const digits = f.search.replace(/\D/g, "");
    const parts: string[] = [];
    if (plate) { params.push(`%${plate}%`); parts.push(`regexp_replace(upper(dv.number_plate), '[^A-Z0-9]', '', 'g') LIKE $${params.length}`); }
    if (digits.length >= 4) { params.push(`%${digits}%`); parts.push(`d.phone LIKE $${params.length}`); }
    if (parts.length) where.push(`(${parts.join(" OR ")})`);
  }
  if (f.expiringBy) {
    add((p) => `LEAST(dl.until, vd.rc_until, vd.insurance_until, vd.permit_until, vd.fitness_until, vd.puc_until) <= ${p}::date`, f.expiringBy);
  }
  params.push(limit);
  const res = await pool.query(
    `SELECT dv.number_plate, dv.vehicle_name, vb.name AS brand, vc.display_name AS category, dv.status, dv.is_primary,
            c.name AS city_name, d.code AS driver_code, d.full_name AS driver_name, d.phone AS driver_phone, d.status AS driver_status,
            vd.rc_until, vd.insurance_until, vd.permit_until, vd.fitness_until, vd.puc_until, dl.until AS licence_until,
            dv.created_at, d.created_at AS driver_joined_at, d.approved_at AS driver_approved_at, lr.at AS last_ride_at
     FROM driver_vehicles dv
     JOIN drivers d ON d.id = dv.driver_id
     LEFT JOIN cities c ON c.id = d.city_id
     LEFT JOIN vehicle_categories vc ON vc.id = dv.category_id
     LEFT JOIN vehicle_brands vb ON vb.id = dv.brand_id
     LEFT JOIN LATERAL (
       SELECT max(verified_valid_until) FILTER (WHERE doc_type LIKE 'vehicle_rc%') AS rc_until,
              max(verified_valid_until) FILTER (WHERE doc_type = 'insurance') AS insurance_until,
              max(verified_valid_until) FILTER (WHERE doc_type = 'permit') AS permit_until,
              max(verified_valid_until) FILTER (WHERE doc_type = 'fitness_cert') AS fitness_until,
              max(verified_valid_until) FILTER (WHERE doc_type = 'pollution_cert') AS puc_until
       FROM driver_vehicle_documents WHERE vehicle_id = dv.id AND status IN ('approved', 'expired')
     ) vd ON true
     LEFT JOIN LATERAL (
       SELECT max(verified_valid_until) AS until FROM driver_documents
       WHERE driver_id = d.id AND doc_type::text LIKE 'driving_license%' AND status IN ('approved', 'expired')
     ) dl ON true
     LEFT JOIN LATERAL (
       SELECT max(completed_at) AS at FROM rides WHERE driver_id = d.id AND status = 'completed'
     ) lr ON true
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY dv.created_at DESC
     LIMIT $${params.length}`,
    params,
  );
  return res.rows;
}

export async function listFleet(status?: string): Promise<FleetVehicle[]> {
  const params: unknown[] = [];
  const where = status ? (params.push(status), "WHERE dv.status = $1") : "";
  const res = await pool.query(
    `SELECT dv.id, dv.driver_id, dv.vehicle_name, dv.number_plate,
            dv.status, dv.is_primary, dv.created_at,
            d.full_name AS driver_name, d.code AS driver_code, d.phone AS driver_phone,
            vc.display_name AS category,
            vb.name AS brand
     FROM driver_vehicles dv
     JOIN drivers d ON d.id = dv.driver_id
     LEFT JOIN vehicle_categories vc ON vc.id = dv.category_id
     LEFT JOIN vehicle_brands vb ON vb.id = dv.brand_id
     ${where}
     ORDER BY dv.created_at DESC`,
    params,
  );
  return res.rows.map((r) => ({
    id: String(r.id),
    driver_id: String(r.driver_id),
    driver_name: r.driver_name as string | null,
    driver_code: r.driver_code as string,
    driver_phone: r.driver_phone as string,
    vehicle_name: r.vehicle_name as string | null,
    number_plate: r.number_plate as string | null,
    category: r.category as string | null,
    brand: r.brand as string | null,
    status: r.status as FleetVehicle["status"],
    is_primary: r.is_primary as boolean,
    created_at: r.created_at as string,
  }));
}

export async function blacklistVehicle(
  vehicleId: bigint,
  adminId: bigint,
  reason: string,
): Promise<{ driver_suspended: boolean }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const vehicleRes = await client.query(
      `SELECT driver_id, is_primary FROM driver_vehicles WHERE id = $1`,
      [vehicleId],
    );
    if (!vehicleRes.rows.length) throw new Error("Vehicle not found");
    const { driver_id, is_primary } = vehicleRes.rows[0] as {
      driver_id: bigint;
      is_primary: boolean;
    };

    await client.query(
      `UPDATE driver_vehicles SET status = 'blacklisted', updated_at = now() WHERE id = $1`,
      [vehicleId],
    );

    let driver_suspended = false;
    if (is_primary) {
      const driverRes = await client.query(
        `SELECT status FROM drivers WHERE id = $1`,
        [driver_id],
      );
      const fromStatus = (driverRes.rows[0]?.status as string) ?? "active";
      await client.query(
        `UPDATE drivers SET status = 'suspended', updated_at = now() WHERE id = $1`,
        [driver_id],
      );
      await client.query(
        `INSERT INTO driver_status_history (driver_id, from_status, to_status, reason, changed_by)
         VALUES ($1, $2, 'suspended', $3, $4)`,
        [driver_id, fromStatus, `Vehicle blacklisted: ${reason}`, adminId],
      );
      driver_suspended = true;
    }

    await client.query("COMMIT");
    return { driver_suspended };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function unblacklistVehicle(vehicleId: bigint): Promise<void> {
  await pool.query(
    `UPDATE driver_vehicles SET status = 'active', updated_at = now() WHERE id = $1`,
    [vehicleId],
  );
}

// ─── Vehicle documents ────────────────────────────────────────────────────────

// Only drivers an admin can act on: submitted (pending_approval) or already reviewed (active, suspended, docs_rejected with a
// re-upload). A driver still in pending_docs has not submitted yet, so their half-finished uploads are not review work; counting
// them showed 613 of 643 "pending" documents on prd while no driver was waiting for approval. Banned/deleted drivers are not reviewable.
const VEHICLE_DOC_QUEUE_STATUSES_SQL = `('pending_approval', 'active', 'suspended', 'docs_rejected')`;

export async function listPendingVehicleDocs(): Promise<PendingVehicleDoc[]> {
  const res = await pool.query(
    `SELECT dvd.id, dvd.vehicle_id, dvd.doc_type, dvd.file_url, dvd.doc_number,
            dvd.status, dvd.created_at, dvd.updated_at,
            dv.number_plate, dv.vehicle_name,
            d.full_name AS driver_name, d.code AS driver_code
     FROM driver_vehicle_documents dvd
     JOIN driver_vehicles dv ON dv.id = dvd.vehicle_id
     JOIN drivers d ON d.id = dv.driver_id
     WHERE dvd.status = 'pending'
       AND ${sqlVehicleDocApplies('dv', 'dvd')}
       AND d.status IN ${VEHICLE_DOC_QUEUE_STATUSES_SQL}
     ORDER BY dvd.created_at ASC`,
  );
  return res.rows.map((r) => ({
    id: String(r.id),
    vehicle_id: String(r.vehicle_id),
    doc_type: r.doc_type as string,
    file_url: r.file_url as string,
    doc_number: r.doc_number as string | null,
    status: r.status as string,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
    number_plate: r.number_plate as string | null,
    vehicle_name: r.vehicle_name as string | null,
    driver_name: r.driver_name as string | null,
    driver_code: r.driver_code as string,
  }));
}

export async function getDocType(kind: 'driver' | 'vehicle', docId: bigint): Promise<string | null> {
  const sql = kind === 'driver'
    ? 'SELECT doc_type FROM driver_documents WHERE id = $1'
    : 'SELECT doc_type FROM driver_vehicle_documents WHERE id = $1'
  const res = await pool.query(sql, [docId])
  return (res.rows[0]?.doc_type as string | undefined) ?? null
}

export async function approveDriverDoc(
  docId: bigint,
  adminId: bigint,
  verifiedValidUntil: string | null,
  seenUpdatedAt: string,
): Promise<{ driver_id: string } | null> {
  // Compared at millisecond precision on both sides: Postgres stores updated_at
  // with microsecond precision, but node-postgres deserializes timestamptz into
  // a JS Date (millisecond precision only), so any seenUpdatedAt a real client
  // round-trips through JSON has already lost its sub-millisecond digits before
  // this query ever runs — an exact-equality compare would reject almost every
  // real request with a false optimistic-lock conflict.
  const res = await pool.query(
    `UPDATE driver_documents
     SET status = 'approved',
         verified_valid_until = $1::date,
         reviewed_by = $2, reviewed_at = now(), updated_at = now(),
         rejection_count = 0, rejection_note = NULL
     WHERE id = $3 AND date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $4::timestamptz)
     RETURNING driver_id`,
    [verifiedValidUntil, adminId, docId, seenUpdatedAt],
  );
  const row = res.rows[0];
  return row ? { driver_id: String(row.driver_id) } : null;
}

// Corrects the verified expiry of an ALREADY-APPROVED document in place (no reject/re-approve round trip,
// so no driver notification and no docs_rejected flip). Approved rows only; same ms-precision version guard as
// approve. The CTE locks the row and hands back the previous date for the audit log.
export async function updateDriverDocExpiry(
  docId: bigint,
  adminId: bigint,
  verifiedValidUntil: string | null,
  seenUpdatedAt: string,
): Promise<{ driver_id: string; old_expiry: string | null } | null> {
  const res = await pool.query(
    `WITH old AS (
       SELECT id, verified_valid_until::text AS old_expiry FROM driver_documents
       WHERE id = $3 AND status = 'approved'
         AND date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $4::timestamptz)
       FOR UPDATE
     )
     UPDATE driver_documents d
     SET verified_valid_until = $1::date, reviewed_by = $2, reviewed_at = now(), updated_at = now()
     FROM old WHERE d.id = old.id
     RETURNING d.driver_id, old.old_expiry`,
    [verifiedValidUntil, adminId, docId, seenUpdatedAt],
  );
  const row = res.rows[0];
  return row ? { driver_id: String(row.driver_id), old_expiry: (row.old_expiry as string | null) ?? null } : null;
}

export async function updateVehicleDocExpiry(
  docId: bigint,
  adminId: bigint,
  verifiedValidUntil: string | null,
  seenUpdatedAt: string,
): Promise<{ driver_id: string; old_expiry: string | null } | null> {
  const res = await pool.query(
    `WITH old AS (
       SELECT id, verified_valid_until::text AS old_expiry FROM driver_vehicle_documents
       WHERE id = $3 AND status = 'approved'
         AND date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $4::timestamptz)
       FOR UPDATE
     )
     UPDATE driver_vehicle_documents dvd
     SET verified_valid_until = $1::date, reviewed_by = $2, reviewed_at = now(), updated_at = now()
     FROM old, driver_vehicles dv
     WHERE dvd.id = old.id AND dv.id = dvd.vehicle_id
     RETURNING dv.driver_id, old.old_expiry`,
    [verifiedValidUntil, adminId, docId, seenUpdatedAt],
  );
  const row = res.rows[0];
  return row ? { driver_id: String(row.driver_id), old_expiry: (row.old_expiry as string | null) ?? null } : null;
}

export async function rejectDriverDoc(
  docId: bigint,
  adminId: bigint,
  rejectionNote: string,
  seenUpdatedAt: string,
): Promise<{ driver_id: string; doc_type: string; rejection_count: number } | null> {
  // Same millisecond-precision version guard as approveDriverDoc — a driver
  // re-upload between load and click must not get the old file's rejection.
  const res = await pool.query(
    `UPDATE driver_documents
     SET status = 'rejected', rejection_note = $1, reviewed_by = $2, reviewed_at = now(), updated_at = now(),
         rejection_count = rejection_count + 1
     WHERE id = $3 AND date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $4::timestamptz)
     RETURNING driver_id, doc_type, rejection_count`,
    [rejectionNote, adminId, docId, seenUpdatedAt],
  );
  const row = res.rows[0];
  return row
    ? { driver_id: String(row.driver_id), doc_type: row.doc_type as string, rejection_count: row.rejection_count as number }
    : null;
}

export async function approveVehicleDoc(
  docId: bigint,
  adminId: bigint,
  verifiedValidUntil: string | null,
  seenUpdatedAt: string,
): Promise<{ driver_id: string } | null> {
  // See the matching comment on approveDriverDoc above — same millisecond-
  // vs-microsecond precision mismatch between JS Date and Postgres timestamptz.
  const res = await pool.query(
    `UPDATE driver_vehicle_documents dvd
     SET status = 'approved', verified_valid_until = $1::date, reviewed_by = $2, reviewed_at = now(), updated_at = now(),
         rejection_count = 0, rejection_note = NULL
     FROM driver_vehicles dv
     WHERE dvd.id = $3 AND date_trunc('milliseconds', dvd.updated_at) = date_trunc('milliseconds', $4::timestamptz) AND dv.id = dvd.vehicle_id
     RETURNING dv.driver_id`,
    [verifiedValidUntil, adminId, docId, seenUpdatedAt],
  );
  const row = res.rows[0];
  return row ? { driver_id: String(row.driver_id) } : null;
}

export async function rejectVehicleDoc(
  docId: bigint,
  adminId: bigint,
  rejectionNote: string,
  seenUpdatedAt: string,
): Promise<{ driver_id: string; doc_type: string; rejection_count: number } | null> {
  const res = await pool.query(
    `UPDATE driver_vehicle_documents dvd
     SET status = 'rejected', rejection_note = $1, reviewed_by = $2, reviewed_at = now(), updated_at = now(),
         rejection_count = rejection_count + 1
     FROM driver_vehicles dv
     WHERE dvd.id = $3 AND dv.id = dvd.vehicle_id
       AND date_trunc('milliseconds', dvd.updated_at) = date_trunc('milliseconds', $4::timestamptz)
     RETURNING dvd.doc_type, dvd.rejection_count, dv.driver_id`,
    [rejectionNote, adminId, docId, seenUpdatedAt],
  );
  const row = res.rows[0];
  return row
    ? { driver_id: String(row.driver_id), doc_type: row.doc_type as string, rejection_count: row.rejection_count as number }
    : null;
}

export async function listExpiringDocs(
  daysAhead: number,
): Promise<ExpiringVehicleDoc[]> {
  const res = await pool.query(
    `SELECT dvd.id, dvd.vehicle_id, dvd.doc_type, dvd.file_url, dvd.verified_valid_until AS valid_until,
            dv.number_plate, dv.vehicle_name,
            d.full_name AS driver_name, d.phone AS driver_phone, d.code AS driver_code
     FROM driver_vehicle_documents dvd
     JOIN driver_vehicles dv ON dv.id = dvd.vehicle_id
     JOIN drivers d ON d.id = dv.driver_id
     WHERE dvd.status = 'approved'
       AND dvd.verified_valid_until IS NOT NULL
       AND dvd.verified_valid_until <= CURRENT_DATE + $1::int
       AND dvd.verified_valid_until >= CURRENT_DATE
     ORDER BY dvd.verified_valid_until ASC`,
    [daysAhead],
  );
  return res.rows.map((r) => ({
    id: String(r.id),
    vehicle_id: String(r.vehicle_id),
    doc_type: r.doc_type as string,
    file_url: r.file_url as string,
    valid_until: r.valid_until as string,
    number_plate: r.number_plate as string | null,
    vehicle_name: r.vehicle_name as string | null,
    driver_name: r.driver_name as string | null,
    driver_phone: r.driver_phone as string,
    driver_code: r.driver_code as string,
  }));
}

// ─── Geo / Cities ─────────────────────────────────────────────────────────────

const ADMIN_CITY_COLS = `
  id::int, name, slug, state,
  ST_Y(centroid::geometry) AS centroid_lat,
  ST_X(centroid::geometry) AS centroid_lng,
  default_speed_limit_kmph,
  status,
  is_rental_enabled,
  is_return_cab_enabled,
  billing_mode,
  created_at
`;

export async function listAdminCities(): Promise<AdminCity[]> {
  const res = await pool.query(
    `SELECT ${ADMIN_CITY_COLS} FROM cities ORDER BY name`,
  );
  return res.rows as AdminCity[];
}

export async function createAdminCity(data: {
  name: string;
  slug: string;
  state: string;
  centroid_lat: number;
  centroid_lng: number;
  default_speed_limit_kmph: number;
  is_rental_enabled: boolean;
  is_return_cab_enabled: boolean;
  created_by: bigint;
}): Promise<AdminCity> {
  const res = await pool.query(
    `INSERT INTO cities
       (name, slug, state, centroid,
        default_speed_limit_kmph,
        is_rental_enabled, is_return_cab_enabled,
        created_by)
     VALUES (
       $1, $2, $3,
       ST_SetSRID(ST_MakePoint($5::float8, $4::float8), 4326)::geography,
       $6, $7, $8, $9
     )
     RETURNING ${ADMIN_CITY_COLS}`,
    [
      data.name,
      data.slug,
      data.state,
      data.centroid_lat,
      data.centroid_lng,
      data.default_speed_limit_kmph,
      data.is_rental_enabled,
      data.is_return_cab_enabled,
      data.created_by,
    ],
  );
  const row = res.rows[0] as AdminCity;
  await invalidate(CITIES_ALL_KEY, cityByIdKey(row.id));
  return row;
}

export async function updateAdminCity(
  id: bigint,
  data: {
    name?: string;
    state?: string;
    default_speed_limit_kmph?: number;
    status?: string;
    is_rental_enabled?: boolean;
    is_return_cab_enabled?: boolean;
    billing_mode?: "commission" | "package";
  },
): Promise<AdminCity | null> {
  const sets: string[] = [];
  const values: unknown[] = [];
  let p = 1;

  if (data.name !== undefined) {
    sets.push(`name = $${p++}`);
    values.push(data.name);
  }
  if (data.state !== undefined) {
    sets.push(`state = $${p++}`);
    values.push(data.state);
  }
  if (data.default_speed_limit_kmph !== undefined) {
    sets.push(`default_speed_limit_kmph = $${p++}`);
    values.push(data.default_speed_limit_kmph);
  }
  if (data.status !== undefined) {
    sets.push(`status = $${p++}`);
    values.push(data.status);
  }
  if (data.is_rental_enabled !== undefined) {
    sets.push(`is_rental_enabled = $${p++}`);
    values.push(data.is_rental_enabled);
  }
  if (data.is_return_cab_enabled !== undefined) {
    sets.push(`is_return_cab_enabled = $${p++}`);
    values.push(data.is_return_cab_enabled);
  }
  if (data.billing_mode !== undefined) {
    sets.push(`billing_mode = $${p++}`);
    values.push(data.billing_mode);
  }

  if (!sets.length) {
    const res = await pool.query(
      `SELECT ${ADMIN_CITY_COLS} FROM cities WHERE id = $1`,
      [id],
    );
    return res.rows[0] ?? null;
  }

  values.push(id);
  const res = await pool.query(
    `UPDATE cities SET ${sets.join(", ")} WHERE id = $${p} RETURNING ${ADMIN_CITY_COLS}`,
    values,
  );
  await invalidate(CITIES_ALL_KEY, cityByIdKey(id));
  return res.rows[0] ?? null;
}

// ─── City boundary editor ──────────────────────────────────────────────────────
// See docs/superpowers/specs/2026-09-25-admin-city-boundary-editor-plan.md.
// boundary is not in ADMIN_CITY_COLS / CITY_COLS and is never cached, so none
// of these functions touch the cities reference cache.

export async function getCityBoundary(
  cityId: bigint,
): Promise<{ name: string; boundary: CityBoundaryGeoJson | null; updatedAt: string } | null> {
  const res = await pool.query(
    `SELECT name, ST_AsGeoJSON(boundary)::json AS boundary, updated_at
     FROM cities WHERE id = $1`,
    [cityId],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    name: row.name as string,
    boundary: (row.boundary as CityBoundaryGeoJson | null) ?? null,
    updatedAt: row.updated_at as string,
  };
}

export async function analyzeCityBoundary(
  cityId: bigint,
  geojson: CityBoundaryGeoJson,
): Promise<CityBoundaryAnalysis> {
  const geojsonText = JSON.stringify(geojson);
  try {
    const res = await pool.query(
      `WITH candidate AS (
         SELECT ST_SetSRID(ST_GeomFromGeoJSON($2::text), 4326) AS geom
       ),
       city AS (
         SELECT centroid::geometry AS centroid_geom, boundary AS saved_geom FROM cities WHERE id = $1
       )
       SELECT
         CASE WHEN NOT ST_IsValid(candidate.geom) OR city.saved_geom IS NULL THEN NULL
              ELSE ST_Area(ST_Difference(candidate.geom, city.saved_geom)::geography) / 1000000.0 END AS added_km2,
         CASE WHEN NOT ST_IsValid(candidate.geom) OR city.saved_geom IS NULL THEN NULL
              ELSE ST_Area(ST_Difference(city.saved_geom, candidate.geom)::geography) / 1000000.0 END AS removed_km2,
         ST_IsValid(candidate.geom) AS is_valid,
         CASE WHEN ST_IsValid(candidate.geom) THEN NULL ELSE ST_IsValidReason(candidate.geom) END AS invalid_reason,
         ST_NPoints(candidate.geom) AS vertex_count,
         ST_Area(candidate.geom::geography) / 1000000.0 AS area_km2,
         ST_Distance(
           ST_SetSRID(ST_MakePoint(ST_XMin(candidate.geom), ST_YMin(candidate.geom)), 4326)::geography,
           ST_SetSRID(ST_MakePoint(ST_XMax(candidate.geom), ST_YMin(candidate.geom)), 4326)::geography
         ) / 1000.0 AS bbox_width_km,
         ST_Distance(
           ST_SetSRID(ST_MakePoint(ST_XMin(candidate.geom), ST_YMin(candidate.geom)), 4326)::geography,
           ST_SetSRID(ST_MakePoint(ST_XMin(candidate.geom), ST_YMax(candidate.geom)), 4326)::geography
         ) / 1000.0 AS bbox_height_km,
         CASE
           WHEN NOT ST_IsValid(candidate.geom) THEN NULL
           WHEN city.centroid_geom IS NULL THEN NULL
           ELSE ST_Contains(candidate.geom, city.centroid_geom)
         END AS centroid_inside,
         -- CASE guarantees short-circuit (unlike a WHERE clause's AND, whose
         -- evaluation order Postgres does not promise) — ST_Intersects/
         -- ST_Intersection never run against an invalid candidate geometry.
         CASE WHEN NOT ST_IsValid(candidate.geom) THEN '[]'::jsonb ELSE COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'cityId', c.id::int,
             'name', c.name,
             'pctOfNew', ROUND((ST_Area(ST_Intersection(candidate.geom, c.boundary)::geography) / NULLIF(ST_Area(candidate.geom::geography), 0) * 100)::numeric, 1)
           ))
           FROM cities c
           WHERE c.id != $1
             AND c.boundary IS NOT NULL
             AND ST_Intersects(candidate.geom, c.boundary)
         ), '[]'::jsonb) END AS overlaps
       FROM candidate
       LEFT JOIN city ON true`,
      [cityId, geojsonText],
    );
    const row = res.rows[0];
    let change: CityBoundaryAnalysis['change'] = null;
    if (row.added_km2 != null && row.removed_km2 != null) {
      const addedKm2 = Number(row.added_km2);
      const removedKm2 = Number(row.removed_km2);
      let pickupsAdded: number | null = null;
      let pickupsRemoved: number | null = null;
      // Only worth a scan of recent rides when the shape really moved; a failure here must not hide the rest of the preview.
      if (addedKm2 > 0.01 || removedKm2 > 0.01) {
        try {
          const cnt = await pool.query(
            `WITH candidate AS (SELECT ST_SetSRID(ST_GeomFromGeoJSON($2::text), 4326) AS geom),
                  saved AS (SELECT boundary AS geom FROM cities WHERE id = $1),
                  zones AS (SELECT ST_Difference(candidate.geom, saved.geom) AS added, ST_Difference(saved.geom, candidate.geom) AS removed FROM candidate, saved)
             SELECT
               COUNT(*) FILTER (WHERE ST_Intersects(r.origin::geometry, zones.added))::int AS pickups_added,
               COUNT(*) FILTER (WHERE ST_Intersects(r.origin::geometry, zones.removed))::int AS pickups_removed
             FROM rides r, zones
             WHERE r.requested_at > now() - interval '30 days'
               AND (ST_Intersects(r.origin::geometry, zones.added) OR ST_Intersects(r.origin::geometry, zones.removed))`,
            [cityId, geojsonText],
          );
          pickupsAdded = Number(cnt.rows[0]?.pickups_added ?? 0);
          pickupsRemoved = Number(cnt.rows[0]?.pickups_removed ?? 0);
        } catch (err) {
          logger.warn({ err, cityId: cityId.toString() }, 'city boundary pickup-impact count failed');
        }
      }
      change = { addedKm2, removedKm2, pickupsAdded, pickupsRemoved, windowDays: 30 };
    }
    return {
      isValid: row.is_valid as boolean,
      invalidReason: (row.invalid_reason as string | null) ?? null,
      vertexCount: Number(row.vertex_count),
      areaKm2: Number(row.area_km2),
      bboxKm: { widthKm: Number(row.bbox_width_km), heightKm: Number(row.bbox_height_km) },
      centroidInside: (row.centroid_inside as boolean | null) ?? null,
      overlaps: row.overlaps as Array<{ cityId: number; name: string; pctOfNew: number }>,
      change,
    };
  } catch (err) {
    // ST_GeomFromGeoJSON raises SQLSTATE XX000 for GeoJSON it cannot parse (probed
    // against PostGIS: non-JSON, wrong type, missing/badly nested coordinates).
    // That is the ONLY error that means "bad input" — surface it as an ordinary
    // invalid-boundary result, and never leak the raw Postgres text (security rule).
    // Anything else (ECONNREFUSED, 57014 timeout, 08xxx/53xxx, no code) is an
    // infrastructure fault: rethrow so it is a 500 with an error-level log, not a
    // misleading "your shape is invalid".
    if ((err as { code?: string }).code !== 'XX000') throw err;
    logger.warn({ err, cityId: cityId.toString() }, 'city boundary GeoJSON failed to parse in PostGIS');
    return {
      isValid: false,
      invalidReason: 'Could not parse this shape as a valid polygon',
      vertexCount: 0,
      areaKm2: 0,
      bboxKm: { widthKm: 0, heightKm: 0 },
      centroidInside: null,
      overlaps: [],
      change: null,
    };
  }
}

export async function putCityBoundary(
  cityId: bigint,
  geojson: CityBoundaryGeoJson,
  expectedUpdatedAt: string,
): Promise<CityBoundaryWrite | 'conflict' | 'not_found'> {
  return withTransaction(async (client) => {
    const current = await client.query(
      `SELECT ST_AsGeoJSON(boundary)::json AS boundary FROM cities WHERE id = $1 FOR UPDATE`,
      [cityId],
    );
    if (current.rowCount === 0) return 'not_found' as const;
    const previousBoundary = (current.rows[0]!.boundary as CityBoundaryGeoJson | null) ?? null;

    // Same millisecond-precision optimistic-concurrency pattern as
    // approveDriverDoc/approveVehicleDoc above.
    const updated = await client.query(
      `UPDATE cities
       SET boundary = ST_SetSRID(ST_GeomFromGeoJSON($2::text), 4326), updated_at = now()
       WHERE id = $1 AND date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $3::timestamptz)
       RETURNING ST_AsGeoJSON(boundary)::json AS boundary, updated_at`,
      [cityId, JSON.stringify(geojson), expectedUpdatedAt],
    );
    if (updated.rowCount === 0) return 'conflict' as const;
    const row = updated.rows[0]!;
    return {
      boundary: row.boundary as CityBoundaryGeoJson,
      previousBoundary,
      updatedAt: row.updated_at as string,
    };
  });
}

export async function deleteCityBoundary(
  cityId: bigint,
  expectedUpdatedAt: string,
): Promise<{ previousBoundary: CityBoundaryGeoJson | null; updatedAt: string } | 'conflict' | 'not_found'> {
  return withTransaction(async (client) => {
    const current = await client.query(
      `SELECT ST_AsGeoJSON(boundary)::json AS boundary FROM cities WHERE id = $1 FOR UPDATE`,
      [cityId],
    );
    if (current.rowCount === 0) return 'not_found' as const;
    const previousBoundary = (current.rows[0]!.boundary as CityBoundaryGeoJson | null) ?? null;

    const updated = await client.query(
      `UPDATE cities
       SET boundary = NULL, updated_at = now()
       WHERE id = $1 AND date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $2::timestamptz)
       RETURNING updated_at`,
      [cityId, expectedUpdatedAt],
    );
    if (updated.rowCount === 0) return 'conflict' as const;
    return { previousBoundary, updatedAt: updated.rows[0]!.updated_at as string };
  });
}

// ─── Pricing ──────────────────────────────────────────────────────────────────

export async function listAdminRateCards() {
  const res = await pool.query(
    `SELECT rc.id::int AS id, rc.category_id::int AS category_id, rc.ride_type, rc.trip_mode,
            rc.city_id::int AS city_id, rc.rate_per_km, rc.rate_per_min, rc.min_fare,
            rc.return_rate_per_km, rc.hour_rate, rc.km_per_day, rc.driver_allowance_per_day,
            rc.cancellation_fee, rc.stop_charge, rc.base_fare, rc.night_allowance_per_night, rc.pickup_free_wait_min, rc.pickup_wait_per_min,
            rc.effective_from, rc.effective_to, rc.notes,
            rc.created_by::int AS created_by, rc.created_at,
            vc.display_name AS category_name,
            vc.slug AS category_slug,
            c.name AS city_name
     FROM rate_cards rc
     JOIN vehicle_categories vc ON vc.id = rc.category_id
     LEFT JOIN cities c ON c.id = rc.city_id
     WHERE rc.effective_to IS NULL
     ORDER BY c.name NULLS FIRST, vc.display_name, rc.ride_type, rc.trip_mode`,
  );
  return res.rows;
}

export async function listAdminRateCardHistory() {
  const res = await pool.query(
    `SELECT rch.id::int AS id, rch.rate_card_id::int AS rate_card_id,
            rch.rate_per_km, rch.rate_per_min, rch.min_fare, rch.return_rate_per_km, rch.hour_rate,
            rch.stop_charge, rch.base_fare,
            rch.changed_by::int AS changed_by, rch.change_reason, rch.created_at,
            rch.city_id::int AS city_id,
            vc.display_name AS category_name,
            rc.ride_type, rc.trip_mode,
            rc.category_id::int AS category_id,
            c.name AS city_name
     FROM rate_card_history rch
     JOIN rate_cards rc ON rc.id = rch.rate_card_id
     JOIN vehicle_categories vc ON vc.id = rc.category_id
     LEFT JOIN cities c ON c.id = rch.city_id
     ORDER BY rch.created_at DESC
     LIMIT 100`,
  );
  return res.rows;
}

export async function listAdminSurgeEvents() {
  const res = await pool.query(
    `SELECT se.*,
            COALESCE(c.name, 'All cities') AS city_name,
            vc.display_name AS category_name
     FROM surge_events se
     LEFT JOIN cities c ON c.id = se.city_id
     LEFT JOIN vehicle_categories vc ON vc.id = se.category_id
     ORDER BY se.created_at DESC`,
  );
  return res.rows;
}

// Same dual-write trap as rate_cards/cities/system_config: this is a second,
// independent write path to surge_events (pricing.repository.ts has its own
// createSurgeEvent/cancelSurgeEvent), so it needs its own invalidation too --
// reuses pricing.repository.ts's invalidateSurgeCache rather than duplicating
// its branching (null-category enumeration) logic here.
export async function createAdminSurgeEvent(data: {
  cityId: number | null;
  categoryId: number | null;
  multiplier: number;
  reason: string | null;
  startsAt: string;
  endsAt: string;
  adminId: bigint;
}) {
  const res = await pool.query(
    `INSERT INTO surge_events
       (city_id, category_id, multiplier, reason,
        status, starts_at, ends_at, created_by)
     VALUES ($1,$2,$3,$4,'scheduled',$5,$6,$7)
     RETURNING *`,
    [
      data.cityId,
      data.categoryId,
      data.multiplier,
      data.reason,
      data.startsAt,
      data.endsAt,
      data.adminId,
    ],
  );
  const row = res.rows[0];
  await invalidateSurgeCache(data.cityId, data.categoryId);
  return row;
}

export async function cancelAdminSurgeEvent(id: bigint, adminId: bigint) {
  const res = await pool.query(
    `UPDATE surge_events
     SET status = 'cancelled',
         cancelled_by = $2,
         cancelled_at = now()
     WHERE id = $1 AND status IN ('scheduled', 'active')
     RETURNING *`,
    [id, adminId],
  );
  const row = res.rows[0] ?? null;
  if (row)
    await invalidateSurgeCache(
      row.city_id === null ? null : Number(row.city_id),
      row.category_id === null ? null : Number(row.category_id),
    );
  return row;
}

// ─── Rides (admin listing) ─────────────────────────────────────────────────────

// Totals shown next to admin lists are capped: counting every matching row is a full scan that grows with the table
// (0.25-0.7 s per page view at 1M rides). Counting stops at COUNT_CAP + 1 rows; the UI shows "10,000+" when capped.
export const COUNT_CAP = 10_000;
export const capTotal = (counted: number) => ({
  total: Math.min(counted, COUNT_CAP),
  totalCapped: counted > COUNT_CAP,
});

// Search strategy switch. Reaching rides through the matched users/drivers is fastest when few rides qualify;
// when most rides qualify, walking the time index and filtering wins (a one-letter search matches nearly everyone).
// The decision uses the real number of qualifying rides, counted through the existing user/driver indexes and stopped
// at NARROW_SEARCH_MAX_RIDES + 1 (so it is cheap whichever side of the line it lands). An average-based estimate was
// tried first and picked the slow strategy on skewed data (a few drivers hold most rides).
const NARROW_SEARCH_MAX_RIDES = 60_000;
async function searchIsNarrow(like: string, includePhones: boolean): Promise<boolean> {
  const res = await pool.query(
    `WITH mu AS (SELECT array_agg(id) AS a FROM users WHERE name ILIKE $1${includePhones ? " OR phone ILIKE $1" : ""}),
          md AS (SELECT array_agg(id) AS a FROM drivers WHERE full_name ILIKE $1${includePhones ? " OR phone ILIKE $1" : ""})
     SELECT
       (SELECT COUNT(*)::int FROM (SELECT 1 FROM rides WHERE user_id = ANY(COALESCE((SELECT a FROM mu), '{}')) LIMIT ${NARROW_SEARCH_MAX_RIDES + 1}) x) +
       (SELECT COUNT(*)::int FROM (SELECT 1 FROM rides WHERE driver_id = ANY(COALESCE((SELECT a FROM md), '{}')) LIMIT ${NARROW_SEARCH_MAX_RIDES + 1}) y) AS matching_rides`,
    [like],
  );
  return (res.rows[0].matching_rides as number) <= NARROW_SEARCH_MAX_RIDES;
}

export async function getAdminRideStats() {
  // Half-open timestamp ranges (not `requested_at::date = CURRENT_DATE`) so the requested_at index can be used.
  // "Active" is split in two so each half is covered by a partial index (rides_active_idx: accepted/driver_arrived;
  // rides_in_progress_idx: in_progress/returning). One combined IN (...) matches neither predicate and walks the table.
  // "Needs attention" is the same three index-backed sets the list's attention filter uses (see attentionCandidates).
  const res = await pool.query(
    `SELECT
       (SELECT COUNT(*) FROM rides WHERE requested_at >= CURRENT_DATE AND requested_at < CURRENT_DATE + 1)::text AS today_count,
       ((SELECT COUNT(*) FROM rides WHERE status IN ('accepted','driver_arrived'))
        + (SELECT COUNT(*) FROM rides WHERE status IN ('in_progress','returning')))::text AS active_count,
       (SELECT COUNT(*) FROM rides WHERE status = 'cancelled' AND requested_at >= CURRENT_DATE AND requested_at < CURRENT_DATE + 1)::text AS cancelled_today_count,
       (SELECT COUNT(*) FROM rides WHERE cash_discrepancy AND requested_at >= CURRENT_DATE AND requested_at < CURRENT_DATE + 1)::text AS cash_flagged_count,
       (SELECT COUNT(*) FROM (${attentionCandidates("")}) a)::text AS needs_attention_count`,
  );
  return res.rows[0];
}

// Rides an operator should look at, as three small index-backed sets (never a scan of every ride):
//   flagged as possibly stuck while on a trip (rides_in_progress_idx), cash collected differs from the fare
//   (rides_cash_discrepancy_idx), and no driver found in the last 24 h (requested_at index).
// `extra` is an already-built " AND ..." tail of the list's other filters, applied to each set.
function attentionCandidates(extra: string): string {
  return `SELECT r.id, r.requested_at FROM rides r WHERE r.status IN ('in_progress','returning') AND r.review_flagged_at IS NOT NULL${extra}
     UNION SELECT r.id, r.requested_at FROM rides r WHERE r.cash_discrepancy AND r.requested_at >= now() - interval '7 days'${extra}
     UNION SELECT r.id, r.requested_at FROM rides r WHERE r.status = 'no_drivers' AND r.requested_at >= now() - interval '24 hours'${extra}`;
}

export async function listAdminRides(filters: {
  status?: string;
  ride_type?: string;
  search?: string;
  cash_discrepancy?: boolean;
  date_from?: string;
  date_to?: string;
  city_id?: number;
  attention?: boolean;
  limit: number;
  offset: number;
}) {
  const conditions: string[] = [];
  const params: unknown[] = [];
  let p = 1;

  if (filters.status) {
    conditions.push(`r.status = $${p++}`);
    params.push(filters.status);
  }
  if (filters.ride_type === "city") {
    // City ride: a one-way ride booked with trip mode city.
    conditions.push(`r.ride_type = 'one_way' AND r.trip_mode = 'city'`);
  } else if (filters.ride_type === "one_way") {
    // One Way is the intercity one-way, so city rides do not hide inside it.
    conditions.push(`r.ride_type = 'one_way' AND r.trip_mode = 'standard'`);
  } else if (filters.ride_type) {
    conditions.push(`r.ride_type = $${p++}`);
    params.push(filters.ride_type);
  }
  if (filters.cash_discrepancy) {
    conditions.push(`r.cash_discrepancy = $${p++}`);
    params.push(true);
  }
  // Same calendar-day meaning as the old `requested_at::date >= / <=` casts (same session time zone), but sargable.
  if (filters.date_from) {
    conditions.push(`r.requested_at >= $${p++}::date`);
    params.push(filters.date_from);
  }
  if (filters.date_to) {
    conditions.push(`r.requested_at < ($${p++}::date + 1)`);
    params.push(filters.date_to);
  }
  if (filters.city_id !== undefined) {
    conditions.push(
      `(r.origin_city_id = $${p} OR r.destination_city_id = $${p})`,
    );
    params.push(filters.city_id);
    p++;
  }

  // With a search the attention sets are applied as one more filter (the search paths already page by index);
  // without one they ARE the candidate list (see below).
  if (filters.attention && filters.search) {
    conditions.push(`r.id IN (SELECT id FROM (${attentionCandidates("")}) att)`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const and = conditions.length ? ` AND ${conditions.join(" AND ")}` : "";

  // Candidate rides (id + sort key) before any join. Search resolves the matching users/drivers first (small tables,
  // trigram-indexed) and then reaches their rides through rides_user_idx / rides_driver_idx, instead of ILIKE-ing
  // four columns after joining every ride.
  let candidates: string;
  let withMatches = "";
  if (filters.search) {
    const likeP = p++;
    params.push(`%${filters.search}%`);
    // exact ride-id match, only for canonical positive integers (same as the old `r.id::text = $search`)
    const idMatch = /^[1-9]\d{0,17}$/.test(filters.search);
    let idParam = 0;
    if (idMatch) {
      idParam = p++;
      params.push(filters.search);
    }
    if (await searchIsNarrow(`%${filters.search}%`, true)) {
      // Few people match: reach their rides through rides_user_idx / rides_driver_idx.
      withMatches = `WITH mu AS (SELECT array_agg(id) AS a FROM users WHERE name ILIKE $${likeP} OR phone ILIKE $${likeP}),
       md AS (SELECT array_agg(id) AS a FROM drivers WHERE full_name ILIKE $${likeP} OR phone ILIKE $${likeP}) `;
      const branches = [
        `SELECT r.id, r.requested_at FROM rides r WHERE r.user_id = ANY(COALESCE((SELECT a FROM mu), '{}'))${and}`,
        `SELECT r.id, r.requested_at FROM rides r WHERE r.driver_id = ANY(COALESCE((SELECT a FROM md), '{}'))${and}`,
      ];
      if (idMatch) branches.push(`SELECT r.id, r.requested_at FROM rides r WHERE r.id = $${idParam}::bigint${and}`);
      // UNION (not UNION ALL): a ride whose rider and driver both match must appear once.
      candidates = branches.join(" UNION ");
    } else {
      // Many people match (e.g. a one-letter search): most rides qualify, so walking the requested_at index and
      // filtering finds a page almost immediately, while collecting every candidate id first would be slower.
      const idOr = idMatch ? ` OR r.id = $${idParam}::bigint` : "";
      candidates = `SELECT r.id, r.requested_at FROM rides r JOIN users u ON u.id = r.user_id LEFT JOIN drivers d ON d.id = r.driver_id
         WHERE (u.name ILIKE $${likeP} OR u.phone ILIKE $${likeP} OR d.full_name ILIKE $${likeP} OR d.phone ILIKE $${likeP}${idOr})${and}`;
    }
  } else if (filters.attention) {
    candidates = attentionCandidates(and);
  } else {
    candidates = `SELECT r.id, r.requested_at FROM rides r ${where}`;
  }

  const countRes = await pool.query(
    `${withMatches}SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM (${candidates}) c LIMIT ${COUNT_CAP + 1}) t`,
    params,
  );
  const { total, totalCapped } = capTotal(countRes.rows[0].n as number);

  // Page the bare candidates first (deferred join), then join the five detail tables for just the rows kept.
  // `id DESC` is the unique tie-break: without it rides with equal timestamps can repeat or vanish between pages.
  const dataRes = await pool.query(
    `${withMatches}SELECT
       r.id::text, r.status, r.ride_type, r.trip_mode, r.is_return_cab,
       r.origin_address, r.destination_address,
       r.requested_at, r.accepted_at, r.driver_arrived_at, r.started_at, r.completed_at,
       r.review_flagged_at, r.review_reason,
       r.cash_discrepancy, r.cash_collected_amount::text AS cash_collected_amount,
       u.name AS user_name, u.phone AS user_phone,
       d.full_name AS driver_name, d.phone AS driver_phone,
       COALESCE(fs.total_final, fs.total_estimated)::text AS fare,
       pay.status AS payment_status, pay.channel AS payment_channel,
       pay.amount::text AS payment_amount, pay.gateway_txn_id AS payment_txn_id, pay.captured_at AS payment_captured_at,
       pay.failed_at AS payment_failed_at, pay.failure_reason AS payment_failure_reason,
       pay.commission_percent::text AS commission_percent, pay.commission_amount::text AS commission_amount, pay.driver_earning::text AS driver_earning,
       rc.reason_code AS cancellation_reason_code, rc.reason AS cancellation_reason, rc.actor AS cancellation_actor
     FROM (
       SELECT id, requested_at FROM (${candidates}) c
       ORDER BY requested_at DESC, id DESC
       LIMIT $${p} OFFSET $${p + 1}
     ) pg
     JOIN rides r ON r.id = pg.id
     JOIN users u ON u.id = r.user_id
     LEFT JOIN drivers d ON d.id = r.driver_id
     LEFT JOIN fare_snapshots fs ON fs.ride_id = r.id
     LEFT JOIN payments pay ON pay.ride_id = r.id
     LEFT JOIN ride_cancellations rc ON rc.ride_id = r.id
     ORDER BY pg.requested_at DESC, pg.id DESC`,
    [...params, filters.limit, filters.offset],
  );

  return { rows: dataRes.rows, total, totalCapped };
}

export async function listUpcomingScheduledRides() {
  const res = await pool.query(
    `SELECT
       r.id::text, r.ride_type, r.scheduled_for,
       r.origin_address, r.destination_address,
       u.name AS user_name, u.phone AS user_phone,
       ram.status AS advance_status,
       (ram.status = 'pending_driver' AND r.scheduled_for < now()) AS is_stuck
     FROM rides r
     JOIN users u ON u.id = r.user_id
     JOIN ride_advance_meta ram ON ram.ride_id = r.id
     WHERE r.status = 'scheduled'
     ORDER BY r.scheduled_for ASC
     LIMIT 50`,
  );
  return res.rows;
}

export async function getAdminRideById(rideId: bigint) {
  const res = await pool.query(
    `SELECT
       r.id::text, r.status, r.ride_type, r.is_return_cab,
       r.origin_address, r.destination_address,
       r.requested_at, r.accepted_at, r.driver_arrived_at, r.started_at, r.completed_at,
       r.review_flagged_at, r.review_reason,
       r.cash_discrepancy, r.cash_collected_amount::text AS cash_collected_amount,
       r.sos_triggered, r.sos_triggered_at,
       r.user_id::text AS user_id, r.driver_id::text AS driver_id,
       r.scheduled_for,
       ${RESERVED_DISPATCH_AT} AS dispatch_at,
       ram.claimed_by_driver_id::text AS reserved_driver_id, rdrv.full_name AS reserved_driver_name, rdrv.phone AS reserved_driver_phone,
       ram.reservation_confirmed_at, ram.reservation_risk_alerted_at,
       (SELECT count(*)::int FROM driver_reservation_events e WHERE e.driver_id = ram.claimed_by_driver_id
          AND e.event IN ('released_late', 'dropped_busy', 'no_confirm') AND e.created_at > now() - interval '30 days') AS reserved_driver_late_releases,
       vc.display_name AS category_name, oc.name AS origin_city, dc.name AS destination_city,
       ST_Y(r.origin::geometry) AS origin_lat, ST_X(r.origin::geometry) AS origin_lng,
       ST_Y(r.destination::geometry) AS destination_lat, ST_X(r.destination::geometry) AS destination_lng,
       u.name AS user_name, u.phone AS user_phone,
       d.full_name AS driver_name, d.phone AS driver_phone,
       dv.number_plate AS vehicle_number_plate, dv.vehicle_name AS vehicle_name, dv.color AS vehicle_color,
       COALESCE(fs.total_final, fs.total_estimated)::text AS fare,
       fs.base_fare::text, fs.distance_fare::text, fs.time_fare::text, fs.stop_fare::text,
       fs.hour_surcharge::text, fs.overage_fare::text, fs.surge_fare::text, fs.surge_multiplier::text,
       fs.estimated_km::text, fs.estimated_min::text, fs.actual_km::text, fs.actual_min::text,
       fs.overage_km::text, fs.overage_min::text, fs.refund_amount::text,
       r.trip_hours::float8 AS trip_hours, fs.pricing_version::int AS pricing_version, fs.waiting_fare::text AS waiting_fare,
       fs.overtime_min, fs.overtime_fare::text AS overtime_fare, hrc.hour_rate::float8 AS round_trip_hour_rate,
       fs.pickup_wait_min::text AS pickup_wait_min, fs.pickup_free_wait_min, fs.pickup_wait_charge::text AS pickup_wait_charge, fs.toll_charge::text AS toll_charge, fs.toll_detail, fs.night_allowance::text AS night_allowance, fs.night_count,
       pay.status AS payment_status, pay.channel AS payment_channel,
       rc.reason_code AS cancellation_reason_code, rc.reason AS cancellation_reason, rc.actor AS cancellation_actor,
       rc.fee_applicable AS cancellation_fee_applicable, rc.fee_amount::text AS cancellation_fee_amount,
       rc.fee_waived AS cancellation_fee_waived, rc.fee_waived_reason AS cancellation_fee_waived_reason
     FROM rides r
     JOIN users u ON u.id = r.user_id
     LEFT JOIN drivers d ON d.id = r.driver_id
     LEFT JOIN driver_vehicles dv ON dv.id = r.vehicle_id
     LEFT JOIN ride_advance_meta ram ON ram.ride_id = r.id
     LEFT JOIN drivers rdrv ON rdrv.id = ram.claimed_by_driver_id
     LEFT JOIN driver_location_snapshots rsnap ON rsnap.driver_id = ram.claimed_by_driver_id AND rsnap.recorded_at > now() - make_interval(mins => ${DRIVER_POSITION_FRESH_MIN})
     LEFT JOIN vehicle_categories vc ON vc.id = r.category_id
     LEFT JOIN cities oc ON oc.id = r.origin_city_id
     LEFT JOIN cities dc ON dc.id = r.destination_city_id
     LEFT JOIN fare_snapshots fs ON fs.ride_id = r.id
     LEFT JOIN rate_cards hrc ON hrc.id = fs.rate_card_id
     LEFT JOIN payments pay ON pay.ride_id = r.id
     LEFT JOIN ride_cancellations rc ON rc.ride_id = r.id
     WHERE r.id = $1`,
    [rideId],
  );
  return res.rows[0] ?? null;
}

// Who the ride was offered to, round by round: answers "why did nobody take it?". ride_assignments_ride_driver_unique
// (ride_id, driver_id) makes this an index lookup. distance_km is the driver's position when offered, to the pickup.
export async function getRideOffers(rideId: bigint) {
  const res = await pool.query(
    `SELECT a.id::text, a.driver_id::text, d.full_name AS driver_name, d.phone AS driver_phone, a.status, a.broadcast_round,
            a.offered_at, a.acked_at, a.responded_at, a.expires_at,
            CASE WHEN a.driver_lat IS NULL OR a.driver_lng IS NULL THEN NULL
                 ELSE ST_Distance(r.origin, ST_SetSRID(ST_MakePoint(a.driver_lng::float8, a.driver_lat::float8), 4326)::geography) / 1000.0 END AS distance_km
     FROM ride_assignments a
     JOIN rides r ON r.id = a.ride_id
     JOIN drivers d ON d.id = a.driver_id
     WHERE a.ride_id = $1
     ORDER BY a.offered_at ASC, a.id ASC
     LIMIT 200`,
    [rideId],
  );
  return res.rows;
}

// The driver's recorded route for one ride, thinned to at most `maxPoints` so a long trip does not ship thousands of
// points to the browser. gps_tracks is partitioned by recorded_at, so the time window (ride start/accept -> end, with
// slack) is what lets Postgres touch only the partitions that can hold the ride; ride_id alone would scan them all.
export async function getRideTrail(rideId: bigint, from: Date, to: Date, maxPoints: number) {
  const res = await pool.query(
    `WITH pts AS (
       SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng, recorded_at,
              ROW_NUMBER() OVER (ORDER BY recorded_at) AS rn, COUNT(*) OVER () AS n
       FROM gps_tracks
       WHERE ride_id = $1 AND recorded_at >= $2 AND recorded_at <= $3
     )
     SELECT lat, lng, recorded_at FROM pts
     WHERE n <= $4 OR rn % CEIL(n::numeric / $4)::int = 1 OR rn = n
     ORDER BY recorded_at`,
    [rideId, from, to, maxPoints],
  );
  return res.rows as Array<{ lat: number; lng: number; recorded_at: string }>;
}

// Start/end OTP at a glance: did the code get verified, and how many wrong tries came first. Raw hashes never leave the DB.
export async function getRideOtpSummary(rideId: bigint) {
  const res = await pool.query(
    `SELECT otp_type, COUNT(*) FILTER (WHERE event = 'failed')::int AS failed,
            MAX(created_at) FILTER (WHERE event = 'verified') AS verified_at
     FROM ride_otp_events WHERE ride_id = $1 GROUP BY otp_type`,
    [rideId],
  );
  const pick = (t: string) => {
    const r = res.rows.find((x: { otp_type: string }) => x.otp_type === t) as { failed: number; verified_at: Date | null } | undefined
    return { verified_at: r?.verified_at ?? null, failed_attempts: r?.failed ?? 0 }
  }
  return { trip_start: pick('trip_start'), trip_end: pick('trip_end') }
}

/** The driver's last recorded point for this ride (inside the time window so only the relevant partitions are read). */
export async function getRideLastPosition(rideId: bigint, from: Date, to: Date) {
  const res = await pool.query(
    `SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng, recorded_at
     FROM gps_tracks WHERE ride_id = $1 AND recorded_at >= $2 AND recorded_at <= $3
     ORDER BY recorded_at DESC LIMIT 1`,
    [rideId, from, to],
  );
  return (res.rows[0] ?? null) as { lat: number; lng: number; recorded_at: string } | null
}

export async function listRideAdminNotes(rideId: bigint) {
  const res = await pool.query(
    `SELECT n.id::text, n.note, n.created_at, n.admin_id::text, COALESCE(a.full_name, a.email::text) AS admin_name
     FROM ride_admin_notes n JOIN admins a ON a.id = n.admin_id
     WHERE n.ride_id = $1 ORDER BY n.created_at ASC, n.id ASC LIMIT 200`,
    [rideId],
  );
  return res.rows;
}

export async function addRideAdminNote(rideId: bigint, adminId: bigint, note: string) {
  const res = await pool.query(
    `INSERT INTO ride_admin_notes (ride_id, admin_id, note) VALUES ($1, $2, btrim($3))
     RETURNING id::text, note, created_at, admin_id::text`,
    [rideId, adminId, note],
  );
  return res.rows[0];
}

export async function getRideTimes(rideId: bigint) {
  const res = await pool.query(
    `SELECT requested_at, accepted_at, started_at, completed_at, cancelled_at FROM rides WHERE id = $1`,
    [rideId],
  );
  return res.rows[0] as { requested_at: Date; accepted_at: Date | null; started_at: Date | null; completed_at: Date | null; cancelled_at: Date | null } | undefined;
}

export async function getRideStatusHistory(rideId: bigint) {
  const res = await pool.query(
    `SELECT from_status, to_status, actor, note, created_at
     FROM ride_status_history WHERE ride_id = $1 ORDER BY created_at ASC`,
    [rideId],
  );
  return res.rows;
}

export async function getRideLinkedSafety(rideId: bigint) {
  const [disputes, sos, ratings] = await Promise.all([
    pool.query(
      `SELECT id::text, status, type FROM disputes WHERE ride_id = $1`,
      [rideId],
    ),
    pool.query(
      `SELECT id::text, status, severity FROM sos_alerts WHERE ride_id = $1`,
      [rideId],
    ),
    pool.query(
      `SELECT direction, score, comment FROM ratings WHERE ride_id = $1`,
      [rideId],
    ),
  ]);
  return {
    disputes: disputes.rows,
    sos_alerts: sos.rows,
    ratings: ratings.rows,
  };
}

// ─── Rental Packages (admin CRUD) ────────────────────────────────────────────

export async function listAdminRentalPackages(cityId: number | null) {
  if (cityId === null) {
    const res = await pool.query(
      `SELECT rp.id::int AS id, rp.category_id::int AS category_id, vc.display_name AS category_name, vc.slug AS category_slug,
              rp.duration_minutes, rp.km_limit, rp.display_order,
              rp.package_fare::text, rp.extra_per_km::text, rp.extra_per_min::text,
              rp.stop_charge::text, rp.cancellation_fee::text, rp.pickup_free_wait_min, rp.pickup_wait_per_min::text,
              rp.is_active, rp.city_id::int AS city_id, c.name AS city_name,
              rp.updated_by::int AS updated_by, rp.created_at, rp.updated_at
       FROM rental_packages rp
       JOIN vehicle_categories vc ON vc.id = rp.category_id
       LEFT JOIN cities c ON c.id = rp.city_id
       WHERE rp.city_id IS NULL
       ORDER BY vc.display_name, rp.display_order, rp.duration_minutes`,
    );
    return res.rows as AdminRentalPackage[];
  }

  const res = await pool.query(
    `SELECT * FROM (
       SELECT DISTINCT ON (rp.category_id, rp.duration_minutes, rp.km_limit)
              rp.id::int AS id, rp.category_id::int AS category_id, vc.display_name AS category_name, vc.slug AS category_slug,
              rp.duration_minutes, rp.km_limit, rp.display_order,
              rp.package_fare::text, rp.extra_per_km::text, rp.extra_per_min::text,
              rp.stop_charge::text, rp.cancellation_fee::text, rp.pickup_free_wait_min, rp.pickup_wait_per_min::text,
              rp.is_active, rp.city_id::int AS city_id, c.name AS city_name,
              rp.updated_by::int AS updated_by, rp.created_at, rp.updated_at
       FROM rental_packages rp
       JOIN vehicle_categories vc ON vc.id = rp.category_id
       LEFT JOIN cities c ON c.id = rp.city_id
       WHERE (rp.city_id = $1 OR rp.city_id IS NULL)
       ORDER BY rp.category_id, rp.duration_minutes, rp.km_limit, rp.city_id NULLS LAST
     ) t
     ORDER BY t.category_name, t.display_order, t.duration_minutes`,
    [cityId],
  );
  return res.rows as AdminRentalPackage[];
}

export async function updateAdminRentalPackage(
  id: bigint,
  fields: {
    package_fare?: number;
    extra_per_km?: number;
    extra_per_min?: number;
    is_active?: boolean;
    duration_minutes?: number;
    km_limit?: number;
    display_order?: number;
    city_id?: number | null;
    stop_charge?: number;
    cancellation_fee?: number;
    /** Waiting at the pickup. null = use the rate card's value (clears an override). */
    pickup_free_wait_min?: number | null;
    pickup_wait_per_min?: number | null;
  },
  adminId: bigint,
) {
  const sets: string[] = [];
  const params: unknown[] = [];
  let p = 1;

  if (fields.package_fare !== undefined) {
    sets.push(`package_fare     = $${p++}`);
    params.push(fields.package_fare);
  }
  if (fields.extra_per_km !== undefined) {
    sets.push(`extra_per_km     = $${p++}`);
    params.push(fields.extra_per_km);
  }
  if (fields.extra_per_min !== undefined) {
    sets.push(`extra_per_min    = $${p++}`);
    params.push(fields.extra_per_min);
  }
  if (fields.is_active !== undefined) {
    sets.push(`is_active        = $${p++}`);
    params.push(fields.is_active);
  }
  if (fields.duration_minutes !== undefined) {
    sets.push(`duration_minutes = $${p++}`);
    params.push(fields.duration_minutes);
  }
  if (fields.km_limit !== undefined) {
    sets.push(`km_limit         = $${p++}`);
    params.push(fields.km_limit);
  }
  if (fields.display_order !== undefined) {
    sets.push(`display_order    = $${p++}`);
    params.push(fields.display_order);
  }
  if (fields.city_id !== undefined) {
    sets.push(`city_id          = $${p++}`);
    params.push(fields.city_id);
  }
  if (fields.stop_charge !== undefined) {
    sets.push(`stop_charge      = $${p++}`);
    params.push(fields.stop_charge);
  }
  if (fields.cancellation_fee !== undefined) {
    sets.push(`cancellation_fee = $${p++}`);
    params.push(fields.cancellation_fee);
  }
  if (fields.pickup_free_wait_min !== undefined) {
    sets.push(`pickup_free_wait_min = $${p++}`);
    params.push(fields.pickup_free_wait_min);
  }
  if (fields.pickup_wait_per_min !== undefined) {
    sets.push(`pickup_wait_per_min = $${p++}`);
    params.push(fields.pickup_wait_per_min);
  }

  sets.push(`updated_by = $${p++}`);
  params.push(adminId);
  params.push(id);

  const res = await pool.query(
    `UPDATE rental_packages SET ${sets.join(", ")} WHERE id = $${p} RETURNING
       id::int AS id, category_id::int AS category_id, duration_minutes, km_limit, display_order,
       package_fare::text, extra_per_km::text, extra_per_min::text, stop_charge::text, cancellation_fee::text,
       pickup_free_wait_min, pickup_wait_per_min::text,
       is_active, city_id::int AS city_id, updated_by::int AS updated_by, created_at, updated_at`,
    params,
  );
  const row = res.rows[0] as AdminRentalPackage | undefined;
  if (row) await invalidate(rentalPackageKey(Number(row.id)));
  return row;
}

export async function deleteAdminRentalPackage(id: bigint) {
  const res = await pool.query(
    `DELETE FROM rental_packages WHERE id = $1 RETURNING id`,
    [id],
  );
  const row = res.rows[0] as { id: bigint } | undefined;
  if (row) await invalidate(rentalPackageKey(Number(row.id)));
  return row;
}

export async function createAdminRentalPackage(
  fields: {
    category_id: number;
    duration_minutes: number;
    km_limit: number;
    package_fare: number;
    extra_per_km: number;
    extra_per_min: number;
    stop_charge: number;
    cancellation_fee: number;
    display_order?: number;
    city_id?: number | null;
    /** Waiting at the pickup. Omitted/null = use the rate card's value. */
    pickup_free_wait_min?: number | null;
    pickup_wait_per_min?: number | null;
  },
  adminId: bigint,
) {
  const res = await pool.query(
    `INSERT INTO rental_packages
       (category_id, duration_minutes, km_limit, package_fare, extra_per_km, extra_per_min, display_order, city_id, updated_by,
        stop_charge, cancellation_fee, pickup_free_wait_min, pickup_wait_per_min)
     VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, 100), $8, $9, $10, $11, $12, $13)
     RETURNING
       id::int AS id, category_id::int AS category_id, duration_minutes, km_limit, display_order,
       package_fare::text, extra_per_km::text, extra_per_min::text, stop_charge::text, cancellation_fee::text,
       pickup_free_wait_min, pickup_wait_per_min::text,
       is_active, city_id::int AS city_id, updated_by::int AS updated_by, created_at, updated_at`,
    [
      fields.category_id,
      fields.duration_minutes,
      fields.km_limit,
      fields.package_fare,
      fields.extra_per_km,
      fields.extra_per_min,
      fields.display_order ?? null,
      fields.city_id ?? null,
      adminId,
      fields.stop_charge,
      fields.cancellation_fee,
      fields.pickup_free_wait_min ?? null,
      fields.pickup_wait_per_min ?? null,
    ],
  );
  const row = res.rows[0] as AdminRentalPackage;
  await invalidate(rentalPackageKey(Number(row.id)));
  return row;
}

// ─── Users (admin listing + status update) ────────────────────────────────────

export async function listAdminUsers(filters: {
  status?: string;
  search?: string;
  limit: number;
  offset: number;
}) {
  const conditions: string[] = [];
  const params: unknown[] = [];
  let p = 1;

  if (filters.status) {
    conditions.push(`u.status = $${p++}`);
    params.push(filters.status);
  }
  if (filters.search) {
    conditions.push(
      `(u.name ILIKE $${p} OR u.phone ILIKE $${p} OR u.email ILIKE $${p})`,
    );
    params.push(`%${filters.search}%`);
    p++;
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const countRes = await pool.query(
    `SELECT COUNT(*) FROM users u ${where}`,
    params,
  );
  const total = parseInt(countRes.rows[0].count as string, 10);

  // Page the users first, then count each kept user's completed rides. The old query joined and grouped every
  // user's rides before LIMIT (0.8 s at 50k users / 770k completed rides).
  const dataRes = await pool.query(
    `SELECT
       u.id::text, u.code, u.name, u.phone, u.email::text, u.status, u.created_at,
       u.rating_avg::text,
       (SELECT COUNT(*) FROM rides r WHERE r.user_id = u.id AND r.status = 'completed')::int AS total_rides,
       COALESCE(w.balance::text, '0.00') AS wallet_balance
     FROM (
       SELECT * FROM users u ${where}
       ORDER BY u.created_at DESC, u.id DESC
       LIMIT $${p} OFFSET $${p + 1}
     ) u
     LEFT JOIN user_wallets w ON w.user_id = u.id
     ORDER BY u.created_at DESC, u.id DESC`,
    [...params, filters.limit, filters.offset],
  );

  return { rows: dataRes.rows, total };
}

export async function updateAdminUserStatus(
  userId: bigint,
  status: string,
): Promise<{ id: string; status: string } | null> {
  const res = await pool.query(
    `UPDATE users SET status = $2, updated_at = NOW() WHERE id = $1 RETURNING id::text, status`,
    [userId, status],
  );
  return res.rows[0] ?? null;
}

// ─── Payments (admin listing) ─────────────────────────────────────────────────

export async function listAdminPayments(filters: {
  channel?: string;
  search?: string;
  limit: number;
  offset: number;
}) {
  const conditions: string[] = [];
  const params: unknown[] = [];
  let p = 1;

  if (filters.channel) {
    conditions.push(`p.channel = $${p++}`);
    params.push(filters.channel);
  }
  let withMatches = "";
  if (filters.search) {
    // Same meaning as before (rider name or driver name contains the text), matched in the small tables inside the same statement.
    const likeP = p++;
    params.push(`%${filters.search}%`);
    if (await searchIsNarrow(`%${filters.search}%`, false)) {
      withMatches = `WITH mu AS (SELECT array_agg(id) AS a FROM users WHERE name ILIKE $${likeP}),
       md AS (SELECT array_agg(id) AS a FROM drivers WHERE full_name ILIKE $${likeP}) `;
      conditions.push(
        `p.ride_id IN (SELECT id FROM rides WHERE user_id = ANY(COALESCE((SELECT a FROM mu), '{}')) UNION SELECT id FROM rides WHERE driver_id = ANY(COALESCE((SELECT a FROM md), '{}')))`,
      );
    } else {
      // Many people match: most payments qualify, so probe each payment in created_at order instead.
      conditions.push(
        `EXISTS (SELECT 1 FROM rides r JOIN users u ON u.id = r.user_id LEFT JOIN drivers d ON d.id = r.driver_id
                  WHERE r.id = p.ride_id AND (u.name ILIKE $${likeP} OR COALESCE(d.full_name, '') ILIKE $${likeP}))`,
      );
    }
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  // payments.ride_id is NOT NULL REFERENCES rides and rides.user_id is NOT NULL, so the old inner joins never removed
  // a row: the count needs no joins, and it stops at COUNT_CAP + 1.
  const countRes = await pool.query(
    `${withMatches}SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM payments p ${where} LIMIT ${COUNT_CAP + 1}) t`,
    params,
  );
  const { total, totalCapped } = capTotal(countRes.rows[0].n as number);

  const dataRes = await pool.query(
    `${withMatches}SELECT
       p.id::text, p.status, p.channel, p.created_at,
       p.amount::text, p.discount_amount::text, p.commission_amount::text, p.driver_earning::text,
       r.id::text AS ride_id,
       u.name AS user_name,
       d.full_name AS driver_name
     FROM (
       SELECT p.id, p.created_at FROM payments p ${where}
       ORDER BY p.created_at DESC, p.id DESC
       LIMIT $${p} OFFSET $${p + 1}
     ) pg
     JOIN payments p ON p.id = pg.id
     JOIN rides r ON r.id = p.ride_id
     JOIN users u ON u.id = r.user_id
     LEFT JOIN drivers d ON d.id = r.driver_id
     ORDER BY pg.created_at DESC, pg.id DESC`,
    [...params, filters.limit, filters.offset],
  );

  return { rows: dataRes.rows, total, totalCapped };
}

// ─── Rate cards ───────────────────────────────────────────────────────────────

export async function createAdminRateCard(data: {
  categoryId: number;
  rideType: string;
  ratePerKm: number;
  ratePerMin: number;
  minFare: number;
  returnRatePerKm?: number | null;
  hourRate?: number | null;
  kmPerDay?: number | null;
  driverAllowancePerDay?: number | null;
  /** Flat fee per added stop. Omitted = carry the previous version's value forward (0 for a brand-new card). */
  stopCharge?: number;
  /** Flat base fare added to every fare. Omitted = carry the previous version's value forward (0 for a brand-new card). */
  baseFare?: number;
  /** Free minutes and rupees per minute for waiting at the pickup. Omitted = carry the previous version's value forward (3 and 3 for a brand-new card). */
  pickupFreeWaitMin?: number;
  pickupWaitPerMin?: number;
  /** Rupees per night driven between 11 PM and 6 AM. Omitted = carry the previous version's value forward (0 for a brand-new card); send 0 to switch it off. */
  nightAllowancePerNight?: number;
  cityId?: number | null;
  notes?: string | null;
  adminId: bigint;
  /** Which card this is a new version of. Omitted = the standard (intercity) card; a city card is a separate current row. */
  tripMode?: "standard" | "city";
}) {
  const tripMode = data.tripMode ?? "standard";
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const expired = await client.query(
      `UPDATE rate_cards
       SET effective_to = now()
       WHERE category_id = $1 AND ride_type = $2
         AND COALESCE(city_id, 0) = COALESCE($3::bigint, 0)
         AND trip_mode = $4
         AND effective_to IS NULL
       RETURNING *`,
      [data.categoryId, data.rideType, data.cityId ?? null, tripMode],
    );

    if (expired.rows.length > 0) {
      const old = expired.rows[0];
      await client.query(
        `INSERT INTO rate_card_history
           (rate_card_id, rate_per_km, rate_per_min, min_fare,
            return_rate_per_km, hour_rate, km_per_day, driver_allowance_per_day,
            city_id, changed_by, change_reason, stop_charge, base_fare)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          old.id,
          old.rate_per_km,
          old.rate_per_min,
          old.min_fare,
          old.return_rate_per_km,
          old.hour_rate,
          old.km_per_day,
          old.driver_allowance_per_day,
          old.city_id,
          data.adminId,
          data.notes ?? null,
          old.stop_charge,
          old.base_fare,
        ],
      );
    }

    const res = await client.query(
      `INSERT INTO rate_cards
         (category_id, ride_type, rate_per_km, rate_per_min,
          min_fare, return_rate_per_km, hour_rate, km_per_day, driver_allowance_per_day,
          city_id, notes, created_by, night_allowance_per_night, stop_charge, cancellation_fee, base_fare, trip_mode,
          pickup_free_wait_min, pickup_wait_per_min)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       RETURNING *`,
      [
        data.categoryId,
        data.rideType,
        data.ratePerKm,
        data.ratePerMin,
        data.minFare,
        data.returnRatePerKm ?? null,
        data.hourRate ?? null,
        data.kmPerDay ?? null,
        data.driverAllowancePerDay ?? null,
        data.cityId ?? null,
        data.notes ?? null,
        data.adminId,
        // Carry-forward for the night allowance (0 = off for a brand-new card). Placed before stop_charge so the parameters counted from the
        // end (see the stop-charge tests) do not move.
        data.nightAllowancePerNight ?? Number(expired.rows[0]?.night_allowance_per_night ?? 0),
        // A new version must not silently reset the stop price an admin set earlier.
        data.stopCharge ?? Number(expired.rows[0]?.stop_charge ?? 0),
        // Not editable in the admin form yet: carry the previous version's cancellation fee forward
        // (NULL = no fee) instead of dropping it to NULL on every rate edit.
        expired.rows[0]?.cancellation_fee ?? null,
        // Same carry-forward for the flat base fare.
        data.baseFare ?? Number(expired.rows[0]?.base_fare ?? 0),
        tripMode,
        // Same carry-forward for the pickup waiting terms (3 free minutes, 3 rupees a minute for a brand-new card).
        data.pickupFreeWaitMin ?? Number(expired.rows[0]?.pickup_free_wait_min ?? 3),
        data.pickupWaitPerMin ?? Number(expired.rows[0]?.pickup_wait_per_min ?? 3),
      ],
    );

    await client.query("COMMIT");
    try {
      await withTimeout(redisClient.incr(RATE_CARD_VERSION_KEY));
    } catch (err) {
      logger.warn(
        { err },
        "reference-cache: failed to bump rate_card version, will serve stale until TTL",
      );
    }
    return res.rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// ─── Dashboard stats ──────────────────────────────────────────────────────────

// Runs a query with a per-query statement_timeout (SET LOCAL inside the
// caller's transaction — reverts on COMMIT, never leaks onto other pool
// users). Smaller ceiling than analytics since this is polled frequently.
async function dashboardQuery<T extends QueryResultRow>(
  client: PoolClient,
  text: string,
  params: unknown[] = [],
  timeoutMs = 30_000,
): Promise<QueryResult<T>> {
  await client.query(`SET LOCAL statement_timeout = ${Number(timeoutMs)}`); // Number()-coerced — never user input
  return client.query<T>(text, params);
}

export async function getAdminDashboardStats(): Promise<AdminDashboardStats> {
  // IST is UTC+5:30, no DST. Compute today's [start, end) once in JS as UTC
  // timestamptz bounds so the predicates below stay sargable (half-open
  // range on the raw column, no function wrapping it — see getDriverEarningsSummary).
  const nowIst = new Date(Date.now() + 5.5 * 3600_000);
  const istMidnightUtc = new Date(
    Date.UTC(
      nowIst.getUTCFullYear(),
      nowIst.getUTCMonth(),
      nowIst.getUTCDate(),
    ) -
      5.5 * 3600_000,
  );
  const dayStart = istMidnightUtc.toISOString();
  const dayEnd = new Date(istMidnightUtc.getTime() + 86_400_000).toISOString();

  const client = await pool.connect();
  let statsRes: QueryResult, chartRes: QueryResult;
  let kpi: KpiTotals;
  try {
    await client.query("BEGIN");
    let kpiRes: QueryResult;
    [statsRes, chartRes, kpiRes] = await Promise.all([
      dashboardQuery(
        client,
        `
      SELECT
        (SELECT COUNT(*) FROM rides
         WHERE requested_at >= $1 AND requested_at < $2
        )::int                                                              AS total_rides_today,
        (SELECT COUNT(*) FROM driver_sessions
         WHERE status IN ('online', 'on_trip')
        )::int                                                              AS active_drivers_online,
        (SELECT COUNT(*) FROM disputes
         WHERE status IN ('open', 'under_review', 'pending_info', 'escalated')
        )::int                                                              AS open_disputes,
        (SELECT COUNT(*) FROM rides
         WHERE status = 'cancelled'
           AND requested_at >= $1 AND requested_at < $2
        )::int                                                              AS cancelled_rides,
        (SELECT COUNT(*) FROM drivers
         WHERE created_at >= $1 AND created_at < $2
        )::int                                                              AS new_driver_signups,
        (SELECT COUNT(*) FROM rides
         WHERE status IN ('accepted', 'driver_arrived', 'in_progress', 'returning')
        )::int                                                              AS active_trips
      `,
        [dayStart, dayEnd],
      ),
      dashboardQuery(
        client,
        `
      SELECT
        (11 - FLOOR(EXTRACT(EPOCH FROM (NOW() - requested_at)) / 3600)::int) AS bucket,
        COUNT(*)::int AS count
      FROM rides
      WHERE requested_at >= NOW() - INTERVAL '12 hours'
      GROUP BY bucket
      ORDER BY bucket
      `,
      ),
      // E1: revenue and completed rides come from the shared definitions (completed_at clock),
      // identical to Reports. Bounds stay the sargable IST [dayStart, dayEnd) pair above.
      dashboardQuery(client, kpiTotalsSql("$1", "$2"), [dayStart, dayEnd]),
    ]);
    await client.query("COMMIT");
    kpi = parseKpiTotals(kpiRes.rows[0]);
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }

  const s = statsRes.rows[0];
  const chart = Array(12).fill(0) as number[];
  for (const row of chartRes.rows) {
    const b = parseInt(String(row.bucket), 10);
    if (b >= 0 && b < 12) chart[b] = parseInt(String(row.count), 10);
  }

  return {
    total_rides_today: s.total_rides_today as number,
    active_drivers_online: s.active_drivers_online as number,
    revenue_today: kpi.gross_bookings,
    open_disputes: s.open_disputes as number,
    completed_rides: kpi.completed_rides,
    cancelled_rides: s.cancelled_rides as number,
    new_driver_signups: s.new_driver_signups as number,
    active_trips: s.active_trips as number,
    rides_last_12h: chart,
  };
}

// ─── Active driver sessions (live map) ────────────────────────────────────────

export async function getActiveDriverSessions(): Promise<
  ActiveDriverSession[]
> {
  const res = await pool.query(`
    SELECT
      ds.id::text                          AS session_id,
      ds.driver_id::text,
      ds.status                            AS session_status,
      d.full_name                          AS driver_name,
      d.phone                              AS driver_phone,
      d.code                               AS driver_code,
      ST_Y(dls.location::geometry)         AS lat,
      ST_X(dls.location::geometry)         AS lng,
      dls.heading,
      dls.speed_kmph,
      dls.updated_at                       AS location_updated_at,
      r.id::text                           AS ride_id,
      r.status::text                       AS ride_status,
      u.name                               AS rider_name,
      r.origin_address,
      r.destination_address,
      ST_Y(r.origin::geometry)             AS origin_lat,
      ST_X(r.origin::geometry)             AS origin_lng,
      ST_Y(r.destination::geometry)        AS dest_lat,
      ST_X(r.destination::geometry)        AS dest_lng,
      vc.display_name                      AS vehicle_category,
      vc.id                                AS category_id,
      d.city_id                            AS city_id,
      ci.name                              AS city_name,
      dv.vehicle_name,
      dv.number_plate
    FROM driver_sessions ds
    JOIN drivers d ON d.id = ds.driver_id
    LEFT JOIN driver_location_snapshots dls ON dls.driver_id = ds.driver_id
    LEFT JOIN rides r ON r.driver_id = ds.driver_id
      AND r.status IN ('accepted', 'driver_arrived', 'in_progress', 'returning')
    LEFT JOIN users u ON u.id = r.user_id
    LEFT JOIN driver_vehicles dv ON dv.driver_id = ds.driver_id
      AND dv.is_primary = true AND dv.status != 'blacklisted'
    LEFT JOIN vehicle_categories vc ON vc.id = dv.category_id
    LEFT JOIN cities ci ON ci.id = d.city_id
    WHERE ds.status IN ('online', 'on_trip')
    ORDER BY ds.went_online_at DESC
  `);

  return res.rows.map((r) => ({
    session_id: r.session_id as string,
    driver_id: r.driver_id as string,
    driver_name: r.driver_name as string | null,
    driver_phone: r.driver_phone as string,
    driver_code: r.driver_code as string,
    session_status: r.session_status as "online" | "on_trip",
    lat: r.lat != null ? parseFloat(r.lat as string) : null,
    lng: r.lng != null ? parseFloat(r.lng as string) : null,
    heading: r.heading != null ? parseFloat(r.heading as string) : null,
    speed_kmph:
      r.speed_kmph != null ? parseFloat(r.speed_kmph as string) : null,
    location_updated_at: r.location_updated_at as string | null,
    ride_id: r.ride_id as string | null,
    ride_status: r.ride_status as string | null,
    rider_name: r.rider_name as string | null,
    origin_address: r.origin_address as string | null,
    destination_address: r.destination_address as string | null,
    origin_lat:
      r.origin_lat != null ? parseFloat(r.origin_lat as string) : null,
    origin_lng:
      r.origin_lng != null ? parseFloat(r.origin_lng as string) : null,
    dest_lat: r.dest_lat != null ? parseFloat(r.dest_lat as string) : null,
    dest_lng: r.dest_lng != null ? parseFloat(r.dest_lng as string) : null,
    vehicle_category: r.vehicle_category as string | null,
    category_id: r.category_id != null ? Number(r.category_id) : null,
    city_id: r.city_id != null ? Number(r.city_id) : null,
    city_name: r.city_name as string | null,
    vehicle_name: r.vehicle_name as string | null,
    number_plate: r.number_plate as string | null,
  }));
}

// ─── Live map: things that need attention ────────────────────────────────────

// Open SOS alerts, live rides a sweep flagged for review, and pickups nobody has taken. Each list is capped: the map is for what needs a
// person now, not for history. The no-driver window filters on requested_at because that is what rides_no_drivers_idx covers. A position falls back from the alert's own fix to the driver's last position to the pickup point.
const ATTENTION_LIMIT = 200
const NO_DRIVERS_WINDOW_MINUTES = 30

export async function getLiveMapAttention(): Promise<LiveMapAttention> {
  const [sos, flagged, requests] = await Promise.all([
    pool.query(
      `SELECT a.id::text, a.ride_id::text, a.severity::text, a.status::text, a.created_at,
              COALESCE(a.location_lat::float8, ST_Y(dls.location::geometry), ST_Y(r.origin::geometry)) AS lat,
              COALESCE(a.location_lng::float8, ST_X(dls.location::geometry), ST_X(r.origin::geometry)) AS lng,
              d.full_name AS driver_name, u.name AS rider_name
         FROM sos_alerts a
         JOIN rides r ON r.id = a.ride_id
         LEFT JOIN drivers d ON d.id = r.driver_id
         LEFT JOIN users u ON u.id = r.user_id
         LEFT JOIN driver_location_snapshots dls ON dls.driver_id = r.driver_id
        WHERE a.status IN ('triggered', 'acknowledged', 'responding')
        ORDER BY a.created_at DESC LIMIT ${ATTENTION_LIMIT}`),
    pool.query(
      `SELECT r.id::text AS ride_id, r.status::text AS ride_status, r.review_reason AS reason, r.review_flagged_at AS flagged_at,
              d.full_name AS driver_name,
              COALESCE(ST_Y(dls.location::geometry), ST_Y(r.origin::geometry)) AS lat,
              COALESCE(ST_X(dls.location::geometry), ST_X(r.origin::geometry)) AS lng
         FROM rides r
         LEFT JOIN drivers d ON d.id = r.driver_id
         LEFT JOIN driver_location_snapshots dls ON dls.driver_id = r.driver_id
        -- Two arms on purpose: the live-ride partial indexes are split (accepted/arrived/in_progress vs in_progress/returning), and only this form lets the planner use both.
        WHERE r.review_flagged_at IS NOT NULL AND (r.status IN ('accepted', 'driver_arrived') OR r.status IN ('in_progress', 'returning'))
        ORDER BY r.review_flagged_at DESC LIMIT ${ATTENTION_LIMIT}`),
    pool.query(
      `SELECT r.id::text AS ride_id,
              CASE WHEN r.status = 'requested' THEN 'searching' ELSE 'no_drivers' END AS kind,
              r.origin_address AS address, r.requested_at AS created_at,
              ST_Y(r.origin::geometry) AS lat, ST_X(r.origin::geometry) AS lng
         FROM rides r
        WHERE r.status = 'requested'
           OR (r.status = 'no_drivers' AND r.requested_at > now() - interval '${NO_DRIVERS_WINDOW_MINUTES} minutes')
        ORDER BY r.requested_at DESC LIMIT ${ATTENTION_LIMIT}`),
  ])
  const num = (v: unknown) => (v == null ? null : Number(v))
  return {
    sos: sos.rows.map((r) => ({ ...r, lat: num(r.lat), lng: num(r.lng) })) as LiveMapAttention['sos'],
    flagged: flagged.rows.map((r) => ({ ...r, lat: num(r.lat), lng: num(r.lng) })) as LiveMapAttention['flagged'],
    requests: requests.rows.map((r) => ({ ...r, lat: num(r.lat), lng: num(r.lng) })) as LiveMapAttention['requests'],
  }
}

// ─── Package tiers (city billing_mode = 'package') ────────────────────────────

export async function listPackageTiers(): Promise<PackageTier[]> {
  return cachedRead(
    "package_tiers",
    PACKAGE_TIERS_ALL_KEY,
    RATE_CARD_CACHE_TTL_SECONDS,
    fetchPackageTiersFromDb,
  ) as Promise<PackageTier[]>;
}

async function fetchPackageTiersFromDb(): Promise<PackageTier[]> {
  const res = await pool.query<PackageTier>(
    `SELECT id, label, price::text, threshold_value::text, is_active, vehicle_group, validity_days, created_at, updated_at
     FROM package_tiers ORDER BY package_tiers.vehicle_group ASC, package_tiers.price ASC`, // qualified: a bare "price" would sort by the price::text output column ('250.00' before '40.00')
  );
  return res.rows;
}

/** One plan straight from the database (not the cached list), for checking an edit against what is saved. */
export async function getPackageTierById(id: bigint): Promise<PackageTier | null> {
  const res = await pool.query<PackageTier>(
    `SELECT id, label, price::text, threshold_value::text, is_active, vehicle_group, validity_days, created_at, updated_at
     FROM package_tiers WHERE id = $1`,
    [id],
  );
  return res.rows[0] ?? null;
}

/** Whether an ACTIVE plan with the same drivers, price and ride value already exists (other than `excludeId`): two of them would look identical to a driver. */
export async function packageTierDuplicateExists(
  vehicleGroup: "cab" | "auto",
  price: number,
  thresholdValue: number,
  excludeId?: bigint,
): Promise<boolean> {
  const res = await pool.query(
    `SELECT 1 FROM package_tiers
      WHERE is_active = true AND vehicle_group = $1 AND price = $2 AND threshold_value = $3 AND ($4::bigint IS NULL OR id <> $4)
      LIMIT 1`,
    [vehicleGroup, price, thresholdValue, excludeId ?? null],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function createPackageTier(data: {
  label: string;
  price: number;
  thresholdValue: number;
  vehicleGroup: "cab" | "auto";
  validityDays: number;
  createdBy: bigint;
}): Promise<PackageTier> {
  const res = await pool.query<PackageTier>(
    `INSERT INTO package_tiers (label, price, threshold_value, vehicle_group, validity_days, created_by)
     VALUES ($1,$2,$3,$4,$5,$6)
     RETURNING id, label, price::text, threshold_value::text, is_active, vehicle_group, validity_days, created_at, updated_at`,
    [data.label, data.price, data.thresholdValue, data.vehicleGroup, data.validityDays, data.createdBy],
  );
  await invalidate(PACKAGE_TIERS_ALL_KEY);
  return res.rows[0]!;
}

export async function updatePackageTier(
  id: bigint,
  data: {
    label?: string;
    price?: number;
    thresholdValue?: number;
    isActive?: boolean;
    vehicleGroup?: "cab" | "auto";
    validityDays?: number;
  },
): Promise<PackageTier | null> {
  const sets: string[] = [];
  const values: unknown[] = [];
  let p = 1;
  if (data.label !== undefined) {
    sets.push(`label = $${p++}`);
    values.push(data.label);
  }
  if (data.price !== undefined) {
    sets.push(`price = $${p++}`);
    values.push(data.price);
  }
  if (data.thresholdValue !== undefined) {
    sets.push(`threshold_value = $${p++}`);
    values.push(data.thresholdValue);
  }
  if (data.isActive !== undefined) {
    sets.push(`is_active = $${p++}`);
    values.push(data.isActive);
  }
  if (data.vehicleGroup !== undefined) {
    sets.push(`vehicle_group = $${p++}`);
    values.push(data.vehicleGroup);
  }
  if (data.validityDays !== undefined) {
    sets.push(`validity_days = $${p++}`);
    values.push(data.validityDays);
  }
  if (!sets.length) return null;
  values.push(id);
  const res = await pool.query<PackageTier>(
    `UPDATE package_tiers SET ${sets.join(", ")} WHERE id = $${p}
     RETURNING id, label, price::text, threshold_value::text, is_active, vehicle_group, validity_days, created_at, updated_at`,
    values,
  );
  const row = res.rows[0] ?? null;
  if (row) await invalidate(PACKAGE_TIERS_ALL_KEY);
  return row;
}

// ─── Driver package wallet / ledger (admin view) ──────────────────────────────

export async function getDriverPackageWallet(
  driverId: bigint,
): Promise<DriverPackageWallet | null> {
  const res = await pool.query<DriverPackageWallet>(
    `SELECT id, driver_id, balance::text, is_frozen, frozen_reason,
            lifetime_topup::text, lifetime_consumed::text
     FROM driver_package_wallets WHERE driver_id = $1`,
    [driverId],
  );
  return res.rows[0] ?? null;
}

export async function getDriverPackageLedger(
  driverId: bigint,
  limit = 50,
): Promise<DriverPackageLedgerEntry[]> {
  const res = await pool.query<DriverPackageLedgerEntry>(
    `SELECT id, entry_type, amount::text, direction, balance_after::text,
            ride_id, reference_id, note, created_at
     FROM driver_package_ledger WHERE driver_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [driverId, limit],
  );
  return res.rows;
}
