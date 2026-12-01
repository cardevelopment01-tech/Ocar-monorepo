import { z } from 'zod'
import { personNameSchema } from '@/lib/person-name'
import { VEHICLE_LUGGAGE_MAX, VEHICLE_SEATS_MAX } from '@/constants/limits'

const ALLOWED_COLORS = [
  'White', 'Black', 'Silver', 'Grey', 'Red', 'Blue',
  'Brown', 'Green', 'Yellow', 'Orange', 'Other',
] as const

export const updateProfileSchema = z.object({
  full_name: personNameSchema({ min: 2, max: 120 }),
  email: z.string().email('Invalid email address').nullable().optional(),
})

export const personalInfoSchema = z.object({
  full_name: personNameSchema({ min: 2, max: 120 }),
  email: z.string().email().optional(),
  gender: z.enum(['male', 'female', 'other']),
  date_of_birth: z
    .string()
    .refine((val) => !isNaN(new Date(val).getTime()), 'Invalid date format')
    .refine((val) => {
      const ageMs = Date.now() - new Date(val).getTime()
      return ageMs / (1000 * 60 * 60 * 24 * 365.25) >= 18
    }, 'Driver must be at least 18 years old')
    .refine((val) => {
      const ageMs = Date.now() - new Date(val).getTime()
      return ageMs / (1000 * 60 * 60 * 24 * 365.25) <= 70
    }, 'Driver cannot be older than 70 years'),
  residential_address: z.string().min(10).max(300),
  state: z.string().min(2).max(80),
  city: z.string().min(2).max(80),
  city_id: z.number().int().positive().optional(),
  pincode: z.string().regex(/^\d{6}$/, 'Pincode must be exactly 6 digits'),
  experience_years: z.number().int().min(0).max(50),
  emergency_contact: z.string().regex(/^\+[1-9]\d{1,14}$/, 'Emergency contact must be E.164 format'),
  languages_known: z.array(z.string().max(50)).min(1, 'At least one language is required'),
})

export const vehicleInfoSchema = z.object({
  category_id: z.number().int().positive(),
  brand_id: z.number().int().positive(),
  model_id: z.number().int().positive().optional(),
  vehicle_name: z.string().min(2).max(100),
  model_year: z
    .number()
    .int()
    .min(1990)
    .max(new Date().getFullYear() + 1),
  number_plate: z
    .string()
    .transform((s) => s.toUpperCase().trim())
    .pipe(
      z.string().regex(
        /^[A-Z]{2}\d{2}[A-Z]{1,2}\d{4}$/,
        'Invalid Indian number plate format (e.g. MH12AB1234)'
      )
    ),
  color: z.enum(ALLOWED_COLORS),
  fuel_type: z.enum(['petrol', 'diesel', 'cng', 'electric']),
  seating_capacity: z.number().int().min(1).max(VEHICLE_SEATS_MAX),
  luggage_capacity: z.number().int().min(0).max(VEHICLE_LUGGAGE_MAX),
  ac_availability: z.boolean(),
  registration_date: z.string().optional(),
})

export const identityDocumentSchema = z.object({
  license_number: z
    .string()
    .transform((s) => s.replace(/[^A-Za-z0-9]/g, '').toUpperCase().trim())
    .pipe(
      z.string().regex(
        /^[A-Z]{2}[A-Z0-9]{13,14}$/,
        'Invalid driving licence number format'
      )
    ),
  aadhaar_number: z
    .string()
    .regex(/^\d{12}$/, 'Aadhaar number must be exactly 12 digits'),
})

export const ALLOWED_UPLOAD_MIME = ['image/jpeg', 'image/png', 'application/pdf'] as const

export const IDENTITY_DOC_TYPES = ['profile_photo', 'driving_license', 'driving_license_front', 'driving_license_back', 'aadhaar_front', 'aadhaar_back'] as const
export const VEHICLE_DOC_TYPES  = ['vehicle_rc_front', 'vehicle_rc_back', 'insurance', 'permit', 'pollution_cert', 'fitness_cert'] as const

export const identityUploadInitSchema = z.object({
  doc_type: z.enum(IDENTITY_DOC_TYPES),
  content_type: z.enum(ALLOWED_UPLOAD_MIME),
  content_length: z.number().int().positive(),
})

export const identityUploadCompleteSchema = z.object({
  doc_type: z.enum(IDENTITY_DOC_TYPES),
  key: z.string().min(1),
  valid_from: z.string().optional(),
  valid_until: z.string().optional(),
})

export const vehicleUploadInitSchema = z.object({
  doc_type: z.enum(VEHICLE_DOC_TYPES),
  content_type: z.enum(ALLOWED_UPLOAD_MIME),
  content_length: z.number().int().positive(),
})

export const vehicleUploadCompleteSchema = z.object({
  doc_type: z.enum(VEHICLE_DOC_TYPES),
  key: z.string().min(1),
  doc_number: z.string().max(80).optional(),
  valid_until: z.string().optional(),
})

export const verificationUploadInitSchema = z.object({
  kind: z.enum(['selfie', 'plate']),
  content_type: z.enum(ALLOWED_UPLOAD_MIME),
  content_length: z.number().int().positive(),
})

export const verificationSubmitSchema = z.object({
  selfie_key: z.string().min(1),
  plate_key: z.string().min(1),
})

export const verificationConsentSchema = z.object({
  app_version: z.string().max(32).optional(),
})

// What the driver app tells us about why it went quiet (see apps/driver-mobile src/features/diagnostics): why Android last ended it, and small
// health events. Bounded so a bad client cannot write large log lines.
const eventData = z.record(z.string().max(30), z.union([z.string().max(60), z.number(), z.boolean(), z.null()]))
  .refine((o) => Object.keys(o).length <= 20, 'too many fields')

export const diagnosticsSchema = z.object({
  device: z.object({
    brand: z.string().max(40),
    model: z.string().max(60),
    sdk: z.number().int().min(1).max(99),
    totalMemMb: z.number().int().min(0).max(100_000),
    lowRam: z.boolean(),
    appVersion: z.string().max(20),
  }),
  exits: z.array(z.object({
    at: z.number().int().min(0),
    reason: z.string().max(40),
    importance: z.number().int().min(0).max(1000),
    pssMb: z.number().int().min(0).max(100_000),
    rssMb: z.number().int().min(0).max(100_000),
    description: z.string().max(120).nullable(),
  })).max(20).default([]),
  events: z.array(z.object({
    at: z.number().int().min(0),
    type: z.enum(['start_snapshot', 'resume_gap', 'tracking_issue', 'pinger_stopped']),
    data: eventData,
  })).max(10).default([]),
}).refine((b) => b.exits.length + b.events.length > 0, 'nothing to report')
