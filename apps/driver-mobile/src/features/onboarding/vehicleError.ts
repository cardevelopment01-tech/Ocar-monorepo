// What the vehicle step tells the driver when the server refuses it with a validation error (422 VALIDATION_ERROR, `fields` = { fieldName: [messages] }).
// It used to say "Please check your vehicle details." for everything except the number plate, so a refused seat count looked like the driver's own mistake.
const FIELD_NAMES: Record<string, string> = {
  category_id: 'vehicle category', brand_id: 'brand', model_id: 'model', vehicle_name: 'vehicle name', model_year: 'model year',
  color: 'colour', fuel_type: 'fuel type', registration_date: 'registration date',
}
const GENERIC = 'Please check your vehicle details.'
// Seats and luggage are fixed by the category, never typed by the driver, so a refusal there is a set-up problem on our side.
const CATEGORY_SETUP = 'This vehicle category could not be saved because its seats or luggage are not set up correctly. Please contact support.'

export function vehicleValidationMessage(fields: Record<string, string[] | undefined> | undefined): string {
  if (!fields) return GENERIC
  const plate = fields['number_plate']?.[0]
  if (plate) return plate
  if (fields['seating_capacity']?.length || fields['luggage_capacity']?.length) return CATEGORY_SETUP
  const bad = Object.keys(fields).find((k) => (fields[k]?.length ?? 0) > 0 && FIELD_NAMES[k])
  return bad ? `Please check your ${FIELD_NAMES[bad]}.` : GENERIC
}
