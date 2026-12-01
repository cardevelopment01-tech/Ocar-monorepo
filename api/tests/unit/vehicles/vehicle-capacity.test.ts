import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/modules/admin/admin.repository', () => ({
  createCategory: vi.fn(async (d: unknown) => ({ id: '9', ...(d as object) })),
  updateCategory: vi.fn(async (_id: bigint, d: unknown) => ({ id: '9', ...(d as object) })),
}))

import { vehicleInfoSchema } from '@/modules/drivers/drivers.validator'
import { checkCategoryCapacity } from '@/modules/vehicles/category-capacity'
import { VEHICLE_LUGGAGE_MAX, VEHICLE_SEATS_MAX } from '@/constants/limits'
import * as adminService from '@/modules/admin/admin.service'
import * as repo from '@/modules/admin/admin.repository'

const vehicle = (seats: number, luggage: number) => ({
  category_id: 9, brand_id: 3, model_id: 94, vehicle_name: 'Urbania', model_year: 2024, number_plate: 'OD02AB1234',
  color: 'White', fuel_type: 'diesel', seating_capacity: seats, luggage_capacity: luggage, ac_availability: true,
})

// Value: protects=a category an admin can save is always one a driver can then register a vehicle in (a 17-seat Luxury Van category left every driver
// of it stuck on "Please check your vehicle details" because the driver step stopped at 10 seats); fails_when=the driver step limit and the admin limit drift
// apart again, or the admin form stops checking; why_new=the limits were two separate hard-coded numbers; seam=the admin repository is mocked, so the real
// insert is not run; no_claim=that the driver app shows the right message.
describe('vehicle category capacity', () => {
  it('lets a driver register a large van: 17 seats and 20 bags', () => {
    expect(vehicleInfoSchema.safeParse(vehicle(17, 20)).success).toBe(true)
  })

  it('still refuses seats and bags that make no sense', () => {
    for (const [s, l] of [[0, 2], [VEHICLE_SEATS_MAX + 1, 2], [4, VEHICLE_LUGGAGE_MAX + 1], [4.5, 2], [4, -1]] as const) {
      expect(vehicleInfoSchema.safeParse(vehicle(s, l)).success).toBe(false)
    }
  })

  it('anything the admin check accepts also passes the driver step (the original bug)', () => {
    for (const seats of [1, 8, 13, 17, VEHICLE_SEATS_MAX]) {
      for (const luggage of [0, 2, 20, VEHICLE_LUGGAGE_MAX]) {
        expect(() => checkCategoryCapacity({ max_passengers: seats, luggage_capacity: luggage })).not.toThrow()
        expect(vehicleInfoSchema.safeParse(vehicle(seats, luggage)).success).toBe(true)
      }
    }
  })

  it('the admin check refuses what the driver step would refuse, with a message that names the field and the range', () => {
    expect(() => checkCategoryCapacity({ max_passengers: VEHICLE_SEATS_MAX + 1 })).toThrow(/Seats must be a whole number from 1 to 60/)
    expect(() => checkCategoryCapacity({ max_passengers: 0 })).toThrow(/Seats/)
    expect(() => checkCategoryCapacity({ max_passengers: Number.NaN })).toThrow(/Seats/)
    expect(() => checkCategoryCapacity({ luggage_capacity: VEHICLE_LUGGAGE_MAX + 1 })).toThrow(/Luggage bags must be a whole number from 0 to 50/)
    expect(() => checkCategoryCapacity({ luggage_capacity: 1.5 })).toThrow(/Luggage/)
    try { checkCategoryCapacity({ max_passengers: 99 }) } catch (e) { expect(e).toMatchObject({ httpStatus: 422, appCode: 'VALIDATION_ERROR' }) }
  })

  it('a partial update that leaves seats or bags out is not judged on them', () => {
    expect(() => checkCategoryCapacity({})).not.toThrow()
    expect(() => checkCategoryCapacity({ luggage_capacity: 3 })).not.toThrow()
  })
})

describe('admin create and update category', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('saves a 17-seat category with its real numbers untouched', async () => {
    const c = await adminService.createCategory({ slug: 'luxury_van', display_name: 'Luxury Van', max_passengers: 17, luggage_capacity: 12, is_active: true })
    expect(repo.createCategory).toHaveBeenCalledWith(expect.objectContaining({ max_passengers: 17, luggage_capacity: 12 }))
    expect(c).toMatchObject({ max_passengers: 17, luggage_capacity: 12 })
  })

  it('refuses a category the driver step could not register, and never reaches the database', async () => {
    await expect(adminService.createCategory({ slug: 'bus', display_name: 'Bus', max_passengers: 80, luggage_capacity: 2, is_active: true })).rejects.toMatchObject({ httpStatus: 422 })
    await expect(adminService.updateCategory(9n, { max_passengers: 0 })).rejects.toMatchObject({ httpStatus: 422 })
    expect(repo.createCategory).not.toHaveBeenCalled()
    expect(repo.updateCategory).not.toHaveBeenCalled()
  })

  it('a rename that does not touch seats or bags goes through', async () => {
    await expect(adminService.updateCategory(9n, { display_name: 'Luxury Traveller' })).resolves.toBeDefined()
  })
})
