import { describe, it, expect } from 'vitest'
import { vehicleValidationMessage } from './vehicleError'

// Value: protects=a driver is told which part of the vehicle form was refused, and a seat or luggage refusal is not blamed on them; fails_when=the plate
// message is lost, the seats/luggage case falls back to the generic line, or an unknown field crashes; why_new=the app said "Please check your vehicle
// details." for every field but the plate; seam=none (pure); no_claim=what the server accepts.
describe('vehicleValidationMessage', () => {
  it('keeps the number plate message as it is', () => {
    expect(vehicleValidationMessage({ number_plate: ['Invalid Indian number plate format (e.g. MH12AB1234)'] })).toBe('Invalid Indian number plate format (e.g. MH12AB1234)')
  })
  it('does not blame the driver for seats or luggage', () => {
    for (const f of ['seating_capacity', 'luggage_capacity']) {
      expect(vehicleValidationMessage({ [f]: ['Number must be less than or equal to 10'] })).toMatch(/not set up correctly.*contact support/i)
    }
  })
  it('names the field the driver can fix', () => {
    expect(vehicleValidationMessage({ model_year: ['Number must be greater than or equal to 1990'] })).toBe('Please check your model year.')
    expect(vehicleValidationMessage({ fuel_type: ['Invalid enum value'] })).toBe('Please check your fuel type.')
  })
  it('falls back to the generic line for no fields, empty fields or one it does not know', () => {
    for (const f of [undefined, {}, { something_new: ['bad'] }, { color: [] }]) expect(vehicleValidationMessage(f)).toBe('Please check your vehicle details.')
  })
  it('the plate wins when several fields are wrong', () => {
    expect(vehicleValidationMessage({ model_year: ['x'], number_plate: ['bad plate'] })).toBe('bad plate')
  })
})
