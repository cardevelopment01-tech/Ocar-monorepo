import { httpError } from '@/lib/errors'
import { VEHICLE_LUGGAGE_MAX, VEHICLE_SEATS_MAX } from '@/constants/limits'

/**
 * The seats and luggage an admin may give a vehicle category. A driver's vehicle step sends the category's numbers as they are, so any number
 * saved here must also pass that step (drivers.validator.ts uses the same limits): a category saved with 17 seats while the driver step stopped at
 * 10 left every driver of that category stuck on "Please check your vehicle details".
 */
export function checkCategoryCapacity(c: { max_passengers?: unknown; luggage_capacity?: unknown }): void {
  if (c.max_passengers !== undefined && !(Number.isInteger(c.max_passengers) && (c.max_passengers as number) >= 1 && (c.max_passengers as number) <= VEHICLE_SEATS_MAX)) {
    throw httpError(422, `Seats must be a whole number from 1 to ${VEHICLE_SEATS_MAX}.`, 'VALIDATION_ERROR')
  }
  if (c.luggage_capacity !== undefined && !(Number.isInteger(c.luggage_capacity) && (c.luggage_capacity as number) >= 0 && (c.luggage_capacity as number) <= VEHICLE_LUGGAGE_MAX)) {
    throw httpError(422, `Luggage bags must be a whole number from 0 to ${VEHICLE_LUGGAGE_MAX}.`, 'VALIDATION_ERROR')
  }
}
