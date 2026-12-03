import { Request, Response, NextFunction } from 'express'
import * as service from './drivers.service'
import { logger } from '@/lib/logger'
import { recordDeviceHealth } from './device-health.service'
import type { DiagnosticsReport } from './device-health'

export async function getMe(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await service.getMe(req.driver!.id)
    res.status(200).json(result)
  } catch (err) {
    next(err)
  }
}

export async function updateMe(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const body = req.body as { full_name: string; email?: string | null }
    const updated = await service.updateProfile(req.driver!.id, body)
    res.status(200).json({ driver: updated })
  } catch (err) {
    next(err)
  }
}

/**
 * What the driver app reports about why it went quiet. One log line per exit (`driver process exits`: importance <= 125 means Android ended the
 * app while it was visible or running its location service) and one per event (`driver health event`), all queryable in Athena. The latest value
 * of each field is also kept in one row per driver (driver_device_health) for the admin driver page; the log stays the history.
 */
export async function reportDiagnostics(req: Request, res: Response): Promise<void> {
  // The validator checks the body but does not apply schema defaults, so a missing list is read as empty here.
  const body = req.body as { device: object; exits?: object[]; events?: object[] }
  const { device } = body
  const exits = body.exits ?? []
  const events = body.events ?? []
  const driverId = req.driver!.id.toString()
  if (exits.length) logger.info({ driverId, device, exits }, 'driver process exits')
  for (const event of events) logger.info({ driverId, device, event }, 'driver health event')
  await recordDeviceHealth(req.driver!.id, body as unknown as DiagnosticsReport) // never throws
  res.status(204).end()
}

export async function getPersonalInfo(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await service.getPersonalInfo(req.driver!.id)
    res.status(200).json(data)
  } catch (err) {
    next(err)
  }
}

export async function savePersonalInfo(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await service.savePersonalInfo(req.driver!.id, req.body as Parameters<typeof service.savePersonalInfo>[1])
    res.status(200).json({ success: true, ...result })
  } catch (err) {
    next(err)
  }
}

export async function getVehicleInfo(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await service.getVehicleInfo(req.driver!.id)
    res.status(200).json(result)
  } catch (err) {
    next(err)
  }
}

export async function saveVehicleInfo(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await service.saveVehicleInfo(req.driver!.id, req.body as Parameters<typeof service.saveVehicleInfo>[1])
    res.status(200).json({ success: true, ...result })
  } catch (err) {
    next(err)
  }
}

export async function saveIdentityDocuments(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { license_number, aadhaar_number } = req.body as { license_number: string; aadhaar_number: string }
    await service.saveIdentityDocuments(req.driver!.id, license_number, aadhaar_number)
    res.status(200).json({ success: true })
  } catch (err) {
    next(err)
  }
}

export async function uploadDocumentInit(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { doc_type, content_type, content_length } = req.body as { doc_type: string; content_type: string; content_length: number }
    const result = await service.initDriverDocumentUpload(req.driver!.id, doc_type, content_type, content_length)
    res.status(200).json(result)
  } catch (err) {
    next(err)
  }
}

export async function uploadDocumentComplete(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { doc_type, key, valid_from, valid_until } = req.body as {
      doc_type: string; key: string; valid_from?: string; valid_until?: string
    }
    const result = await service.completeDriverDocumentUpload(req.driver!.id, key, doc_type, valid_from, valid_until)
    res.status(201).json(result)
  } catch (err) {
    next(err)
  }
}

export async function uploadVehicleDocumentInit(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { doc_type, content_type, content_length } = req.body as { doc_type: string; content_type: string; content_length: number }
    const result = await service.initVehicleDocumentUpload(req.driver!.id, doc_type, content_type, content_length)
    res.status(200).json(result)
  } catch (err) {
    next(err)
  }
}

export async function uploadVehicleDocumentComplete(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { doc_type, key, doc_number, valid_until } = req.body as {
      doc_type: string; key: string; doc_number?: string; valid_until?: string
    }
    const result = await service.completeVehicleDocumentUpload(req.driver!.id, key, doc_type, doc_number, valid_until)
    res.status(201).json(result)
  } catch (err) {
    next(err)
  }
}

export async function getDocumentStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await service.getDocumentStatus(req.driver!.id)
    res.status(200).json(result)
  } catch (err) {
    next(err)
  }
}

export async function submitApplication(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await service.submitApplication(req.driver!.id)
    res.status(200).json(result)
  } catch (err) {
    next(err)
  }
}
