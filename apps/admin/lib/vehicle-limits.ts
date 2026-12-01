// The most seats and luggage bags a vehicle category may have. Must equal VEHICLE_SEATS_MAX / VEHICLE_LUGGAGE_MAX in api/src/constants/limits.ts:
// the driver app sends a category's numbers as they are, and a category saved above the server limit left every driver of it stuck on the vehicle step.
// lib/__tests__/vehicle-limits.test.ts fails if the two drift apart.
export const CATEGORY_SEATS_MAX = 60
export const CATEGORY_LUGGAGE_MAX = 50
