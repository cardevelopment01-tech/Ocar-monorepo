import { Request, Response, NextFunction } from "express";
import * as service from "./admin.service";
import { createHttpError, httpError } from "@/lib/errors";
import { adminDocUploadSchema, uploadDriverDocumentForDriver } from "./admin-doc-upload.service";
import { AppErrors } from "@/constants/errors";
import { normalizeCategorySlug } from "@/modules/vehicles/category-slug";
import { EXPORT_MAX_ROWS, exportDate, exportPhone, sendCsvExport } from "@/lib/csv-export";
import * as sosService from "@/modules/safety/sos.service";
import * as disputeService from "@/modules/safety/disputes.service";
import * as adminAuditService from "@/modules/admin-audit/admin-audit.service";
import type {
  DriverStatus,
  UpdateDriverProfilePayload,
  UpdateDriverVehiclePayload,
} from "./admin.types";
import type { DisputeOutcome } from "@/modules/safety/safety.types";

export async function getDrivers(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const q: {
      status?: string;
      search?: string;
      city?: string;
      vehicle?: string;
      page?: number;
      limit?: number;
    } = {};
    if (req.query["status"]) q.status = req.query["status"] as string;
    if (req.query["search"]) q.search = req.query["search"] as string;
    if (req.query["city"]) q.city = req.query["city"] as string;
    if (req.query["vehicle"]) q.vehicle = req.query["vehicle"] as string;
    if (req.query["page"]) q.page = parseInt(req.query["page"] as string, 10);
    if (req.query["limit"])
      q.limit = parseInt(req.query["limit"] as string, 10);
    const result = await service.listDrivers(q);
    res.json(result);
  } catch (err) {
    next(err);
  }
}

export async function exportDriversCsv(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const q: { status?: string; search?: string; city?: string; vehicle?: string } = {};
    for (const k of ["status", "search", "city", "vehicle"] as const) {
      const v = req.query[k];
      if (typeof v === "string" && v) q[k] = v;
    }
    const { filters, rows } = await service.exportDrivers(q, EXPORT_MAX_ROWS + 1);
    await sendCsvExport(req, res, {
      entity: "drivers",
      targetTable: "drivers",
      filters: { ...q, resolved: filters },
      rows,
      columns: [
        { header: "Driver code", value: (r) => r.code },
        { header: "Name", value: (r) => r.full_name },
        { header: "Phone", value: (r) => exportPhone(r.phone) },
        { header: "Email", value: (r) => r.email },
        { header: "Status", value: (r) => r.status },
        { header: "Onboarding step", value: (r) => r.onboarding_step },
        { header: "City", value: (r) => r.city_name },
        { header: "Vehicle plate", value: (r) => r.number_plate },
        { header: "Vehicle", value: (r) => r.vehicle_name },
        { header: "Category", value: (r) => r.vehicle_category },
        { header: "Docs submitted", value: (r) => r.docs_submitted },
        { header: "Docs approved", value: (r) => r.docs_approved },
        { header: "Docs pending review", value: (r) => r.docs_pending },
        { header: "Document issues", value: (r) => r.doc_issues },
        { header: "Signed up (UTC)", value: (r) => exportDate(r.created_at) },
        { header: "Waiting for approval since (UTC)", value: (r) => exportDate(r.queued_at) },
      ],
    });
  } catch (err) {
    next(err);
  }
}

export async function getDriver(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const driver = await service.getDriver(BigInt(req.params["id"]!));
    res.json(driver);
  } catch (err) {
    next(err);
  }
}

export async function updateDriverStatus(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const driverId = BigInt(req.params["id"]!);
    const adminId = req.admin!.id;
    const driver = await service.getDriver(driverId);
    const payload: { status: DriverStatus; reason?: string } = {
      status: req.body.status as DriverStatus,
    };
    if (req.body.reason !== undefined) payload.reason = String(req.body.reason);
    await service.updateDriverStatus(
      driverId,
      adminId,
      driver.status as DriverStatus,
      payload,
      req.ip ?? null,
    );
    res.json({ success: true, status: req.body.status });
  } catch (err) {
    next(err);
  }
}

export async function deleteDriver(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const driverId = BigInt(req.params["id"]!);
    await service.deleteDriver(
      driverId,
      req.admin!.id,
      String(req.body.reason ?? ""),
      String(req.body.confirm_phone ?? ""),
      req.ip ?? null,
    );
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

const PROFILE_STRING_FIELDS = [
  "full_name",
  "email",
  "gender",
  "date_of_birth",
  "residential_address",
  "state",
  "city",
  "pincode",
  "emergency_contact",
  "aadhaar_number",
  "license_number",
  "city_id",
] as const;

export async function updateDriverProfile(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const driverId = BigInt(req.params["id"]!);
    const adminId = req.admin!.id;
    const body = req.body as Record<string, unknown>;

    const payload: UpdateDriverProfilePayload = {
      reason: String(body["reason"] ?? ""),
    };
    // A name that is not text (null, a number) must not be turned into the word "null" and saved.
    if (body["full_name"] !== undefined && typeof body["full_name"] !== "string") {
      throw httpError(422, "full_name must be text", "VALIDATION_ERROR");
    }
    for (const field of PROFILE_STRING_FIELDS) {
      if (body[field] !== undefined) payload[field] = String(body[field]);
    }
    if (body["experience_years"] !== undefined) {
      const years = Number(body["experience_years"]);
      if (isNaN(years))
        throw Object.assign(new Error("experience_years must be a number"), {
          httpStatus: 400,
        });
      payload.experience_years = years;
    }
    if (body["languages_known"] !== undefined)
      payload.languages_known = body["languages_known"] as string[];

    await service.updateDriverProfile(
      driverId,
      adminId,
      payload,
      req.ip ?? null,
    );
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

const VEHICLE_STRING_FIELDS = [
  "category_id",
  "brand_id",
  "vehicle_name",
  "number_plate",
  "color",
  "fuel_type",
] as const;
const VEHICLE_NUMBER_FIELDS = [
  "model_year",
  "seating_capacity",
  "luggage_capacity",
] as const;

export async function updateDriverVehicle(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const driverId = BigInt(req.params["id"]!);
    const adminId = req.admin!.id;
    const driver = await service.getDriver(driverId);
    if (!driver.vehicle)
      throw Object.assign(new Error("Driver has no vehicle registered"), {
        httpStatus: 404,
      });

    const body = req.body as Record<string, unknown>;
    const payload: UpdateDriverVehiclePayload = {
      reason: String(body["reason"] ?? ""),
    };

    for (const field of VEHICLE_STRING_FIELDS) {
      if (body[field] !== undefined) payload[field] = String(body[field]);
    }
    for (const field of VEHICLE_NUMBER_FIELDS) {
      if (body[field] !== undefined) {
        const n = Number(body[field]);
        if (isNaN(n))
          throw Object.assign(new Error(`${field} must be a number`), {
            httpStatus: 400,
          });
        payload[field] = n;
      }
    }
    if (body["ac_availability"] !== undefined)
      payload.ac_availability = Boolean(body["ac_availability"]);
    if ("model_id" in body)
      payload.model_id = body["model_id"] ? String(body["model_id"]) : null;

    await service.updateDriverVehicle(
      driverId,
      BigInt(driver.vehicle.id),
      adminId,
      payload,
      req.ip ?? null,
    );
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

function pageQuery(req: Request): { page?: number; limit?: number } {
  const q: { page?: number; limit?: number } = {};
  if (req.query["page"]) q.page = parseInt(req.query["page"] as string, 10);
  if (req.query["limit"]) q.limit = parseInt(req.query["limit"] as string, 10);
  return q;
}

export async function getDriverRides(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const result = await service.listDriverRides(
      BigInt(req.params["id"]!),
      pageQuery(req),
    );
    res.json(result);
  } catch (err) {
    next(err);
  }
}

export async function getDriverPayments(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const result = await service.listDriverPayments(
      BigInt(req.params["id"]!),
      pageQuery(req),
    );
    res.json(result);
  } catch (err) {
    next(err);
  }
}

export async function getDriverAuditLog(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const result = await adminAuditService.listAuditLogForTarget(
      "drivers",
      BigInt(req.params["id"]!),
      pageQuery(req),
    );
    res.json(result);
  } catch (err) {
    next(err);
  }
}

export async function getAdminAccounts(
  _req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const admins = await service.listAdminAccounts();
    res.json({ admins });
  } catch (err) {
    next(err);
  }
}

export async function patchAdminStatus(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const admin = await service.setAdminStatus({
      targetId: BigInt(req.params["id"]!),
      status: req.body.status as "active" | "suspended",
      actingAdminId: req.admin!.id,
      ipAddress: req.ip ?? null,
    });
    res.json({ admin });
  } catch (err) {
    next(err);
  }
}

// ─── Vehicle controllers ──────────────────────────────────────────────────────

export async function getCategories(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(await service.listCategories());
  } catch (err) {
    next(err);
  }
}

export async function postCategory(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const cat = await service.createCategory({
      slug: normalizeCategorySlug(req.body.slug),
      display_name: String(req.body.display_name ?? ""),
      max_passengers: Number(req.body.max_passengers ?? 4),
      luggage_capacity: Number(req.body.luggage_capacity ?? 2),
      is_active: req.body.is_active !== false,
    });
    res.status(201).json(cat);
  } catch (err) {
    next(err);
  }
}

export async function patchCategory(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const catData: {
      slug?: string;
      display_name?: string;
      max_passengers?: number;
      luggage_capacity?: number;
      is_active?: boolean;
    } = {};
    if (req.body.slug !== undefined)
      catData.slug = normalizeCategorySlug(req.body.slug);
    if (req.body.display_name !== undefined)
      catData.display_name = String(req.body.display_name);
    if (req.body.max_passengers != null)
      catData.max_passengers = Number(req.body.max_passengers);
    if (req.body.luggage_capacity != null)
      catData.luggage_capacity = Number(req.body.luggage_capacity);
    if (req.body.is_active !== undefined)
      catData.is_active = Boolean(req.body.is_active);
    const cat = await service.updateCategory(
      BigInt(req.params["id"]!),
      catData,
    );
    res.json(cat);
  } catch (err) {
    next(err);
  }
}

export async function getBrands(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(await service.listBrands());
  } catch (err) {
    next(err);
  }
}

export async function postBrand(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const brand = await service.createBrand({
      name: String(req.body.name ?? ""),
      is_active: req.body.is_active !== false,
    });
    res.status(201).json(brand);
  } catch (err) {
    next(err);
  }
}

export async function patchBrand(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const brandData: { name?: string; is_active?: boolean } = {};
    if (req.body.name !== undefined) brandData.name = String(req.body.name);
    if (req.body.is_active !== undefined)
      brandData.is_active = Boolean(req.body.is_active);
    const brand = await service.updateBrand(
      BigInt(req.params["id"]!),
      brandData,
    );
    res.json(brand);
  } catch (err) {
    next(err);
  }
}

export async function getModels(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(
      await service.listModels(req.query["brand_id"] as string | undefined),
    );
  } catch (err) {
    next(err);
  }
}

export async function postModel(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const model = await service.createModel({
      brand_id: String(req.body.brand_id ?? ""),
      name: String(req.body.name ?? ""),
      typical_category_id: req.body.typical_category_id
        ? String(req.body.typical_category_id)
        : null,
      fuel_types: req.body.fuel_types ?? null,
      is_active: req.body.is_active !== false,
    });
    res.status(201).json(model);
  } catch (err) {
    next(err);
  }
}

export async function patchModel(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const data: {
      name?: string;
      typical_category_id?: string | null;
      fuel_types?: unknown;
      is_active?: boolean;
    } = {};
    if (req.body.name !== undefined) data.name = String(req.body.name);
    if ("fuel_types" in req.body) data.fuel_types = req.body.fuel_types;
    if ("typical_category_id" in req.body)
      data.typical_category_id = req.body.typical_category_id
        ? String(req.body.typical_category_id)
        : null;
    if (req.body.is_active !== undefined)
      data.is_active = Boolean(req.body.is_active);
    res.json(await service.updateModel(BigInt(req.params["id"]!), data));
  } catch (err) {
    next(err);
  }
}

export async function getFleet(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(
      await service.listFleet(req.query["status"] as string | undefined),
    );
  } catch (err) {
    next(err);
  }
}

export async function blacklistVehicle(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const result = await service.blacklistVehicle(
      BigInt(req.params["vehicleId"]!),
      req.admin!.id,
      String(req.body.reason ?? ""),
    );
    res.json({ success: true, vehicle_id: req.params["vehicleId"], ...result });
  } catch (err) {
    next(err);
  }
}

export async function unblacklistVehicle(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    await service.unblacklistVehicle(BigInt(req.params["vehicleId"]!));
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

export async function getPendingVehicleDocs(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(await service.listPendingVehicleDocs());
  } catch (err) {
    next(err);
  }
}

// Non-numeric ids would make BigInt() throw a SyntaxError (-> 500); reject as 400.
function docIdParam(req: Request): bigint {
  const raw = req.params["docId"];
  if (!raw || !/^\d+$/.test(raw)) throw createHttpError(AppErrors.VALIDATION_ERROR);
  return BigInt(raw);
}

function editDocExpiry(kind: "driver" | "vehicle") {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await service.updateDocExpiry(
        kind,
        docIdParam(req),
        req.admin!.id,
        String(req.body.verified_valid_until ?? ""),
        String(req.body.seen_updated_at ?? ""),
        req.ip ?? null,
      );
      res.json({ success: true });
    } catch (err) {
      next(err);
    }
  };
}
export const editDriverDocExpiry = editDocExpiry("driver");
export const editVehicleDocExpiry = editDocExpiry("vehicle");

export async function approveDriverDoc(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    await service.approveDriverDoc(
      docIdParam(req),
      req.admin!.id,
      String(req.body.verified_valid_until ?? ""),
      String(req.body.seen_updated_at ?? ""),
      req.ip ?? null,
    );
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

export async function rejectDriverDoc(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    await service.rejectDriverDoc(
      docIdParam(req),
      req.admin!.id,
      String(req.body.rejection_note ?? ""),
      String(req.body.seen_updated_at ?? ""),
      req.ip ?? null,
    );
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

export async function approveVehicleDoc(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    await service.approveVehicleDoc(
      docIdParam(req),
      req.admin!.id,
      String(req.body.verified_valid_until ?? ""),
      String(req.body.seen_updated_at ?? ""),
      req.ip ?? null,
    );
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

export async function rejectVehicleDoc(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    await service.rejectVehicleDoc(
      docIdParam(req),
      req.admin!.id,
      String(req.body.rejection_note ?? ""),
      String(req.body.seen_updated_at ?? ""),
      req.ip ?? null,
    );
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

export async function getExpiringDocs(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const daysAhead = req.query["days_ahead"]
      ? parseInt(req.query["days_ahead"] as string, 10)
      : 30;
    res.json(await service.listExpiringDocs(daysAhead));
  } catch (err) {
    next(err);
  }
}

// ─── Geo / Cities ────────────────────────────────────────────────────────────

// ─── Pricing ─────────────────────────────────────────────────────────────────

export async function getAdminRateCards(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(await service.listAdminRateCards());
  } catch (err) {
    next(err);
  }
}

export async function getAdminRateCardHistory(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(await service.listAdminRateCardHistory());
  } catch (err) {
    next(err);
  }
}

export async function postAdminRateCard(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const data: {
      returnRatePerKm?: number | null;
      hourRate?: number | null;
      kmPerDay?: number | null;
      driverAllowancePerDay?: number | null;
      stopCharge?: number;
      baseFare?: number;
      pickupFreeWaitMin?: number;
      pickupWaitPerMin?: number;
      nightAllowancePerNight?: number;
      cityId?: number | null;
      notes?: string | null;
      tripMode?: "standard" | "city";
    } = {};
    // Omitted = the standard card (old admin screens). Anything else is passed on for the service to refuse.
    if (req.body.trip_mode !== undefined) data.tripMode = req.body.trip_mode;
    if (req.body.return_rate_per_km !== undefined)
      data.returnRatePerKm =
        req.body.return_rate_per_km != null
          ? Number(req.body.return_rate_per_km)
          : null;
    if (req.body.hour_rate !== undefined)
      data.hourRate =
        req.body.hour_rate != null ? Number(req.body.hour_rate) : null;
    if (req.body.km_per_day !== undefined)
      data.kmPerDay =
        req.body.km_per_day != null ? Number(req.body.km_per_day) : null;
    if (req.body.driver_allowance_per_day !== undefined)
      data.driverAllowancePerDay =
        req.body.driver_allowance_per_day != null
          ? Number(req.body.driver_allowance_per_day)
          : null;
    // Omitted = keep the previous version's per-stop price (the repository carries it forward).
    if (req.body.stop_charge !== undefined && req.body.stop_charge !== null)
      data.stopCharge = Number(req.body.stop_charge);
    if (req.body.base_fare !== undefined && req.body.base_fare !== null)
      // Strict: Number('') / Number(true) / Number([]) would quietly become a real rate. Non-numbers become NaN, which the service rejects.
      data.baseFare = typeof req.body.base_fare === 'number' ? req.body.base_fare : NaN;
    // Pickup waiting terms. Omitted = the repository carries the previous version's values forward. Strict like base_fare.
    if (req.body.pickup_free_wait_min !== undefined && req.body.pickup_free_wait_min !== null)
      data.pickupFreeWaitMin = typeof req.body.pickup_free_wait_min === 'number' ? req.body.pickup_free_wait_min : NaN;
    if (req.body.pickup_wait_per_min !== undefined && req.body.pickup_wait_per_min !== null)
      data.pickupWaitPerMin = typeof req.body.pickup_wait_per_min === 'number' ? req.body.pickup_wait_per_min : NaN;
    // Night allowance per night (11 PM to 6 AM). Omitted = the previous version's value is carried forward. Strict like base_fare.
    if (req.body.night_allowance_per_night !== undefined && req.body.night_allowance_per_night !== null)
      data.nightAllowancePerNight = typeof req.body.night_allowance_per_night === 'number' ? req.body.night_allowance_per_night : NaN;
    if (req.body.city_id !== undefined)
      data.cityId = req.body.city_id != null ? Number(req.body.city_id) : null;
    if (req.body.notes !== undefined) data.notes = String(req.body.notes);
    const card = await service.createAdminRateCard({
      categoryId: Number(req.body.category_id),
      rideType: String(req.body.ride_type),
      ratePerKm: Number(req.body.rate_per_km),
      ratePerMin: Number(req.body.rate_per_min),
      minFare: Number(req.body.min_fare),
      adminId: req.admin!.id,
      ...data,
    });
    res.status(201).json(card);
  } catch (err) {
    next(err);
  }
}

export async function getAdminSurgeEvents(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(await service.listAdminSurgeEvents());
  } catch (err) {
    next(err);
  }
}

export async function postAdminSurgeEvent(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const surge = await service.createAdminSurgeEvent({
      // An explicit null means every city (the default); a missing field must not, so it stays NaN and is rejected.
      cityId: req.body.city_id === null ? null : Number(req.body.city_id),
      categoryId:
        req.body.category_id != null ? Number(req.body.category_id) : null,
      multiplier: Number(req.body.multiplier),
      reason: req.body.reason ? String(req.body.reason) : null,
      startsAt: String(req.body.starts_at),
      endsAt: String(req.body.ends_at),
      adminId: req.admin!.id,
    });
    res.status(201).json(surge);
  } catch (err) {
    next(err);
  }
}

export async function cancelAdminSurgeEvent(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(
      await service.cancelAdminSurgeEvent(
        BigInt(req.params["id"]!),
        req.admin!.id,
      ),
    );
  } catch (err) {
    next(err);
  }
}

export async function getAdminCities(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(await service.listAdminCities());
  } catch (err) {
    next(err);
  }
}

export async function postAdminCity(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const city = await service.createAdminCity({
      name: String(req.body.name ?? ""),
      slug: String(req.body.slug ?? "")
        .toLowerCase()
        .replace(/\s+/g, "-"),
      state: String(req.body.state ?? ""),
      centroid_lat: Number(req.body.centroid_lat),
      centroid_lng: Number(req.body.centroid_lng),
      default_speed_limit_kmph: Number(req.body.default_speed_limit_kmph ?? 50),
      is_rental_enabled: req.body.is_rental_enabled === true,
      is_return_cab_enabled: req.body.is_return_cab_enabled === true,
      created_by: req.admin!.id,
    });
    res.status(201).json(city);
  } catch (err) {
    next(err);
  }
}

export async function patchAdminCity(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const data: {
      name?: string;
      state?: string;
      default_speed_limit_kmph?: number;
      status?: string;
      is_rental_enabled?: boolean;
      is_return_cab_enabled?: boolean;
      billing_mode?: "commission" | "package";
    } = {};
    if (req.body.name !== undefined) data.name = String(req.body.name);
    if (req.body.state !== undefined) data.state = String(req.body.state);
    if (req.body.default_speed_limit_kmph !== undefined)
      data.default_speed_limit_kmph = Number(req.body.default_speed_limit_kmph);
    if (req.body.status !== undefined) data.status = String(req.body.status);
    if (req.body.is_rental_enabled !== undefined)
      data.is_rental_enabled = Boolean(req.body.is_rental_enabled);
    if (req.body.is_return_cab_enabled !== undefined)
      data.is_return_cab_enabled = Boolean(req.body.is_return_cab_enabled);
    if (req.body.billing_mode !== undefined)
      data.billing_mode = String(req.body.billing_mode) as
        | "commission"
        | "package";
    res.json(await service.updateAdminCity(BigInt(req.params["id"]!), data));
  } catch (err) {
    next(err);
  }
}

export async function getAdminCityBoundary(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(await service.getAdminCityBoundary(BigInt(req.params["id"]!)));
  } catch (err) {
    next(err);
  }
}

export async function postAdminCityBoundaryPreview(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(
      await service.previewAdminCityBoundary(BigInt(req.params["id"]!), req.body.geojson),
    );
  } catch (err) {
    next(err);
  }
}

export async function putAdminCityBoundary(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(
      await service.saveAdminCityBoundary(
        BigInt(req.params["id"]!),
        req.body.geojson,
        String(req.body.expectedUpdatedAt ?? ""),
        req.admin!.id,
        req.ip ?? null,
      ),
    );
  } catch (err) {
    next(err);
  }
}

export async function deleteAdminCityBoundary(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(
      await service.deleteAdminCityBoundary(
        BigInt(req.params["id"]!),
        String(req.body.expectedUpdatedAt ?? ""),
        req.admin!.id,
        req.ip ?? null,
      ),
    );
  } catch (err) {
    next(err);
  }
}

// ─── Package tiers / driver package wallet ────────────────────────────────────

export async function getPackageTiers(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(await service.listPackageTiers());
  } catch (err) {
    next(err);
  }
}

export async function postPackageTier(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const tier = await service.createPackageTier({
      label: String(req.body.label ?? ""),
      price: Number(req.body.price),
      thresholdValue: Number(req.body.thresholdValue),
      vehicleGroup: req.body.vehicleGroup === "auto" ? "auto" : "cab",
      validityDays: req.body.validityDays === undefined ? 365 : Number(req.body.validityDays),
      createdBy: req.admin!.id,
    }, req.ip ?? null);
    res.status(201).json(tier);
  } catch (err) {
    next(err);
  }
}

export async function patchPackageTier(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const data: {
      label?: string;
      price?: number;
      thresholdValue?: number;
      isActive?: boolean;
      vehicleGroup?: "cab" | "auto";
      validityDays?: number;
    } = {};
    if (req.body.label !== undefined) data.label = String(req.body.label);
    if (req.body.price !== undefined) data.price = Number(req.body.price);
    if (req.body.thresholdValue !== undefined)
      data.thresholdValue = Number(req.body.thresholdValue);
    // A real boolean only: Boolean("false") is true, which would switch a plan ON when an integration meant OFF.
    if (req.body.isActive !== undefined) {
      if (typeof req.body.isActive !== "boolean") {
        throw httpError(422, "isActive must be true or false", AppErrors.VALIDATION_ERROR.code);
      }
      data.isActive = req.body.isActive;
    }
    if (req.body.vehicleGroup !== undefined)
      data.vehicleGroup = req.body.vehicleGroup === "auto" ? "auto" : "cab";
    if (req.body.validityDays !== undefined)
      data.validityDays = Number(req.body.validityDays);
    const rawId = req.params["id"]!;
    if (!/^\d+$/.test(rawId)) throw createHttpError(AppErrors.NOT_FOUND);
    res.json(await service.updatePackageTier(BigInt(rawId), data, req.admin!.id, req.ip ?? null));
  } catch (err) {
    next(err);
  }
}

export async function getDriverPackageDetail(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(await service.getDriverPackageDetail(BigInt(req.params["id"]!)));
  } catch (err) {
    next(err);
  }
}

export async function patchDriverPackageBalance(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const wallet = await service.adjustDriverPackageBalance(
      BigInt(req.params["id"]!),
      Number(req.body.amount),
      String(req.body.reason ?? ""),
      req.admin!.id,
    );
    res.json(wallet);
  } catch (err) {
    next(err);
  }
}

// ─── Admin Safety — SOS ───────────────────────────────────────────────────────

const SOS_LIST_FILTERS = new Set(["active", "triggered", "acknowledged", "responding", "resolved", "false_alarm"]);

export async function getAdminSosAlerts(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const limit = parseInt(String(req.query["limit"] ?? "20"), 10);
    const offset = parseInt(String(req.query["offset"] ?? "0"), 10);
    const opts: { status?: string; limit: number; offset: number } = {
      limit: Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 100) : 20,
      offset: Number.isFinite(offset) ? Math.max(offset, 0) : 0,
    };
    const status = req.query["status"];
    if (status) {
      // An unknown status used to reach the enum cast and come back as a 500. "active" = every still-open state.
      if (typeof status !== "string" || !SOS_LIST_FILTERS.has(status)) {
        throw httpError(400, "Invalid status filter", AppErrors.VALIDATION_ERROR.code);
      }
      opts.status = status;
    }
    res.json(await sosService.listSosAlerts(opts));
  } catch (err) {
    next(err);
  }
}

export async function getAdminSosOnCall(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(await sosService.getOnCall(req.admin!.id));
  } catch (err) {
    next(err);
  }
}

// An admin sets only their own duty status.
export async function setAdminSosOnCall(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (typeof req.body?.onCall !== "boolean") {
      throw httpError(422, "onCall must be true or false", AppErrors.VALIDATION_ERROR.code);
    }
    res.json(await sosService.setOnCall(req.admin!.id, req.body.onCall, req.ip ?? null));
  } catch (err) {
    next(err);
  }
}

export async function getAdminSosDetail(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const rawId = req.params["id"]!;
    if (!/^\d+$/.test(rawId)) throw createHttpError(AppErrors.NOT_FOUND);
    res.json(await sosService.getSosAlertDetail(BigInt(rawId)));
  } catch (err) {
    next(err);
  }
}

export async function acknowledgeAdminSos(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const rawId = req.params["id"]!;
    if (!/^\d+$/.test(rawId)) throw createHttpError(AppErrors.NOT_FOUND);
    res.json(await sosService.acknowledgeSosAlert(BigInt(rawId), req.admin!.id, req.ip ?? null));
  } catch (err) {
    next(err);
  }
}

export async function resolveAdminSos(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const status =
      req.body.status === "false_alarm"
        ? ("false_alarm" as const)
        : ("resolved" as const);
    const note = typeof req.body.note === "string" ? req.body.note : undefined;
    const rawId = req.params["id"]!;
    if (!/^\d+$/.test(rawId)) throw createHttpError(AppErrors.NOT_FOUND);
    res.json(await sosService.resolveSosAlert(BigInt(rawId), req.admin!.id, status, note, req.ip ?? null));
  } catch (err) {
    next(err);
  }
}

// ─── Admin Safety — Disputes ──────────────────────────────────────────────────

export async function getAdminDisputes(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const opts: {
      status?: string;
      assignedTo?: bigint;
      limit: number;
      offset: number;
    } = {
      limit: parseInt((req.query["limit"] as string) ?? "20", 10),
      offset: parseInt((req.query["offset"] as string) ?? "0", 10),
    };
    if (req.query["status"]) opts.status = req.query["status"] as string;
    if (req.query["assignedToMe"] === "true") opts.assignedTo = req.admin!.id;
    res.json(await disputeService.listDisputes(opts));
  } catch (err) {
    next(err);
  }
}

export async function getAdminDispute(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(await disputeService.getDispute(BigInt(req.params["id"]!)));
  } catch (err) {
    next(err);
  }
}

export async function getAdminDisputeTripReplay(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(await disputeService.getTripReplay(BigInt(req.params["id"]!)));
  } catch (err) {
    next(err);
  }
}

export async function assignAdminDispute(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(
      await disputeService.assignDispute(
        BigInt(req.params["id"]!),
        req.admin!.id,
      ),
    );
  } catch (err) {
    next(err);
  }
}

export async function resolveAdminDispute(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const body = req.body as {
      outcome: string;
      note: string;
      refundAmount?: number;
    };
    if (!body.outcome || !body.note) {
      res
        .status(400)
        .json({
          error: "outcome and note are required",
          code: "VALIDATION_ERROR",
        });
      return;
    }
    const input: Parameters<typeof disputeService.resolveDispute>[1] = {
      outcome: body.outcome as DisputeOutcome,
      note: String(body.note),
      adminId: req.admin!.id,
    };
    if (body.refundAmount !== undefined)
      input.refundAmount = Number(body.refundAmount);
    res.json(
      await disputeService.resolveDispute(BigInt(req.params["id"]!), input),
    );
  } catch (err) {
    next(err);
  }
}

// ─── Admin Rides ──────────────────────────────────────────────────────────────

export async function getAdminRideStats(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(await service.getAdminRideStats());
  } catch (err) {
    next(err);
  }
}

export async function getAdminRides(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const q: {
      status?: string;
      ride_type?: string;
      search?: string;
      cash_discrepancy?: boolean;
      date_from?: string;
      date_to?: string;
      city_id?: number;
      attention?: boolean;
      page?: number;
      limit?: number;
    } = {};
    if (req.query["status"]) q.status = req.query["status"] as string;
    if (req.query["ride_type"]) q.ride_type = req.query["ride_type"] as string;
    if (req.query["search"]) q.search = req.query["search"] as string;
    if (req.query["cashDiscrepancy"])
      q.cash_discrepancy = req.query["cashDiscrepancy"] === "true";
    if (req.query["dateFrom"]) q.date_from = req.query["dateFrom"] as string;
    if (req.query["dateTo"]) q.date_to = req.query["dateTo"] as string;
    if (req.query["cityId"])
      q.city_id = parseInt(req.query["cityId"] as string, 10);
    if (req.query["attention"] === "true") q.attention = true;
    if (req.query["page"]) q.page = parseInt(req.query["page"] as string, 10);
    if (req.query["limit"])
      q.limit = parseInt(req.query["limit"] as string, 10);
    res.json(await service.listAdminRides(q));
  } catch (err) {
    next(err);
  }
}

export async function getUpcomingScheduledRides(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json({ rides: await service.listUpcomingScheduledRides() });
  } catch (err) {
    next(err);
  }
}

export async function getAdminRideById(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(await service.getAdminRideById(BigInt(req.params["id"]!)));
  } catch (err) {
    next(err);
  }
}

export async function addRideAdminNote(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const note = typeof req.body?.note === 'string' ? req.body.note : ''
    res.status(201).json(await service.addRideAdminNote(BigInt(req.params["id"]!), req.admin!.id, note))
  } catch (err) {
    next(err)
  }
}

export async function getAdminRideTrail(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(await service.getAdminRideTrail(BigInt(req.params["id"]!)));
  } catch (err) {
    next(err);
  }
}

export async function forceResolveAdminRide(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { action, note } = req.body as {
      action: "complete" | "cancel";
      note?: string;
    };
    if (action !== "complete" && action !== "cancel") {
      res
        .status(400)
        .json({
          error: "action must be complete or cancel",
          code: "VALIDATION_ERROR",
        });
      return;
    }
    // A forced outcome moves a live trip's money and state: the history row must say why.
    if (typeof note !== "string" || note.trim().length < 10 || note.length > 500) {
      res
        .status(400)
        .json({
          error: "note is required: say why, in 10 to 500 characters",
          code: "VALIDATION_ERROR",
        });
      return;
    }
    const result = await service.forceResolveAdminRide(
      BigInt(req.params["id"]!),
      action,
      req.admin!.id,
      note,
    );
    res.json(result);
  } catch (err) {
    next(err);
  }
}

export async function getRideAssignCandidates(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    // No params keeps the original behaviour (every driver in the city, nearest 50). The dispatch desk asks for
    // online drivers only, or searches by name/phone across all of them.
    const opts: { search?: string; onlineOnly?: boolean; limit?: number } = {};
    const q = req.query["q"];
    if (typeof q === "string" && q.trim() !== "") opts.search = q.trim().slice(0, 60);
    if (req.query["online"] === "1") opts.onlineOnly = true;
    const limit = Number(req.query["limit"]);
    if (Number.isInteger(limit) && limit > 0) opts.limit = limit;
    res.json({
      candidates: await service.getRideAssignCandidates(
        BigInt(req.params["id"]!),
        opts,
      ),
    });
  } catch (err) {
    next(err);
  }
}

export async function assignDriverToRide(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const body = req.body as {
      driverId?: string;
      mode?: string;
      overrideEligibility?: boolean;
    };
    if (!body.driverId || (body.mode !== "request" && body.mode !== "force")) {
      res
        .status(400)
        .json({
          error: "driverId and mode (request|force) are required",
          code: "VALIDATION_ERROR",
        });
      return;
    }
    const result = await service.assignDriverToRide(
      BigInt(req.params["id"]!),
      BigInt(body.driverId),
      body.mode,
      req.admin!.id,
      body.overrideEligibility ?? false,
    );
    res.json(result);
  } catch (err) {
    next(err);
  }
}

// ─── Admin Rental Packages ────────────────────────────────────────────────────

export async function getAdminRentalPackages(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const cityIdRaw = req.query["city_id"];
    let cityId: number | null = null;
    if (typeof cityIdRaw === "string" && cityIdRaw !== "") {
      if (!/^\d+$/.test(cityIdRaw)) {
        res
          .status(400)
          .json({ error: "Invalid city_id", code: "VALIDATION_ERROR" });
        return;
      }
      cityId = parseInt(cityIdRaw, 10);
    }
    res.json(await service.listAdminRentalPackages(cityId));
  } catch (err) {
    next(err);
  }
}

export async function patchAdminRentalPackage(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const {
      package_fare,
      extra_per_km,
      extra_per_min,
      is_active,
      duration_minutes,
      km_limit,
      display_order,
      city_id,
      stop_charge,
      cancellation_fee,
      pickup_free_wait_min,
      pickup_wait_per_min,
    } = req.body as Record<string, unknown>;
    const fields: {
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
      pickup_free_wait_min?: number | null;
      pickup_wait_per_min?: number | null;
    } = {};
    // Waiting terms: not sent = unchanged; null or blank = clear the override (use the rate card's); else a number the service range-checks.
    const waitTerm = (v: unknown): number | null => (v === null || v === '' ? null : service.parseRentalFeeInput(v));
    if (pickup_free_wait_min !== undefined) fields.pickup_free_wait_min = waitTerm(pickup_free_wait_min);
    if (pickup_wait_per_min !== undefined) fields.pickup_wait_per_min = waitTerm(pickup_wait_per_min);
    if (package_fare !== undefined) fields.package_fare = Number(package_fare);
    if (extra_per_km !== undefined) fields.extra_per_km = Number(extra_per_km);
    if (extra_per_min !== undefined)
      fields.extra_per_min = Number(extra_per_min);
    if (is_active !== undefined) fields.is_active = Boolean(is_active);
    if (duration_minutes !== undefined)
      fields.duration_minutes = Number(duration_minutes);
    if (km_limit !== undefined) fields.km_limit = Number(km_limit);
    if (display_order !== undefined)
      fields.display_order = Number(display_order);
    if (city_id !== undefined)
      fields.city_id = city_id === null ? null : Number(city_id);
    if (stop_charge !== undefined) fields.stop_charge = service.parseRentalFeeInput(stop_charge);
    if (cancellation_fee !== undefined)
      fields.cancellation_fee = service.parseRentalFeeInput(cancellation_fee);
    res.json(
      await service.updateAdminRentalPackage(
        BigInt(req.params["id"]!),
        fields,
        req.admin!.id,
      ),
    );
  } catch (err) {
    next(err);
  }
}

export async function deleteAdminRentalPackage(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    await service.deleteAdminRentalPackage(BigInt(req.params["id"]!));
    res.status(204).end();
  } catch (err) {
    next(err);
  }
}

export async function postAdminRentalPackage(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const {
      category_id,
      duration_minutes,
      km_limit,
      package_fare,
      extra_per_km,
      extra_per_min,
      display_order,
      city_id,
      stop_charge,
      cancellation_fee,
      pickup_free_wait_min,
      pickup_wait_per_min,
    } = req.body as Record<string, unknown>;
    const waitTerm = (v: unknown): number | null => (v === null || v === '' ? null : service.parseRentalFeeInput(v));
    const pkg = await service.createAdminRentalPackage(
      {
        category_id: Number(category_id),
        duration_minutes: Number(duration_minutes),
        km_limit: Number(km_limit),
        package_fare: Number(package_fare),
        extra_per_km: Number(extra_per_km),
        extra_per_min: Number(extra_per_min),
        // A missing, null or blank fee is NaN, which the service rejects: both fees are required on create.
        stop_charge: service.parseRentalFeeInput(stop_charge),
        cancellation_fee: service.parseRentalFeeInput(cancellation_fee),
        ...(pickup_free_wait_min !== undefined ? { pickup_free_wait_min: waitTerm(pickup_free_wait_min) } : {}),
        ...(pickup_wait_per_min !== undefined ? { pickup_wait_per_min: waitTerm(pickup_wait_per_min) } : {}),
        ...(display_order !== undefined
          ? { display_order: Number(display_order) }
          : {}),
        ...(city_id !== undefined
          ? { city_id: city_id === null ? null : Number(city_id) }
          : {}),
      },
      req.admin!.id,
    );
    res.status(201).json(pkg);
  } catch (err) {
    next(err);
  }
}

// ─── Admin Users ──────────────────────────────────────────────────────────────

export async function getAdminUsers(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const q: {
      status?: string;
      search?: string;
      page?: number;
      limit?: number;
    } = {};
    if (req.query["status"]) q.status = req.query["status"] as string;
    if (req.query["search"]) q.search = req.query["search"] as string;
    if (req.query["page"]) q.page = parseInt(req.query["page"] as string, 10);
    if (req.query["limit"])
      q.limit = parseInt(req.query["limit"] as string, 10);
    res.json(await service.listAdminUsers(q));
  } catch (err) {
    next(err);
  }
}

export async function patchAdminUserStatus(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const result = await service.updateAdminUserStatus(
      BigInt(req.params["id"]!),
      String(req.body.status ?? ""),
    );
    res.json({ success: true, ...result });
  } catch (err) {
    next(err);
  }
}

// ─── Admin Payments ───────────────────────────────────────────────────────────

export async function getAdminPayments(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const q: {
      channel?: string;
      search?: string;
      page?: number;
      limit?: number;
    } = {};
    if (req.query["channel"]) q.channel = req.query["channel"] as string;
    if (req.query["search"]) q.search = req.query["search"] as string;
    if (req.query["page"]) q.page = parseInt(req.query["page"] as string, 10);
    if (req.query["limit"])
      q.limit = parseInt(req.query["limit"] as string, 10);
    res.json(await service.listAdminPayments(q));
  } catch (err) {
    next(err);
  }
}

export async function getAdminStats(
  _req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const stats = await service.getDashboardStats();
    res.json(stats);
  } catch (err) {
    next(err);
  }
}

export async function getAdminLiveMapAttention(
  _req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(await service.getLiveMapAttention());
  } catch (err) {
    next(err);
  }
}

export async function getAdminActiveSessions(
  _req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const sessions = await service.getActiveSessions();
    res.json({ sessions });
  } catch (err) {
    next(err);
  }
}

export async function uploadDriverDocument(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const parsed = adminDocUploadSchema.safeParse(req.body)
    if (!parsed.success) {
      throw httpError(422, parsed.error.issues[0]?.message ?? 'Invalid upload', 'VALIDATION_ERROR')
    }
    const data = await uploadDriverDocumentForDriver(
      BigInt(req.params['id']!), req.admin!.id, req.file, parsed.data, req.ip ?? null,
    )
    res.status(201).json({ success: true, data })
  } catch (err) {
    next(err)
  }
}
