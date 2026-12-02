import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import { createApp } from '@/app'
import { pool } from '@/db/client'
import { client as redis } from '@/db/redis'
import { seedAdmin, loginAdmin, cleanupAdmins } from '../helpers/fixtures/safety.fixture'

// Value: protects=the admin driver page gets the latest phone and tracking facts for a driver, and null (not an error) for a driver whose
// app has not reported yet; fails_when=the field is dropped from the detail response or the join breaks the page for drivers with no row;
// why_new=driver_device_health is read by the admin driver detail for the first time here; seam=none (real database, real SQL);
// no_claim=how the facts are shown (the admin component test) or that the app sends them (the diagnostics test).

const app = createApp()
const ADMIN_EMAIL = 'device-health-admin@test.ocar'
let withRow = ''
let withoutRow = ''
let token = ''

beforeAll(async () => {
  withRow = (await pool.query<{ id: string }>(`INSERT INTO drivers (phone, full_name, status) VALUES ('+919800007811', 'ZZDH With', 'active') RETURNING id`)).rows[0]!.id
  withoutRow = (await pool.query<{ id: string }>(`INSERT INTO drivers (phone, full_name, status) VALUES ('+919800007812', 'ZZDH Without', 'active') RETURNING id`)).rows[0]!.id
  await pool.query(
    `INSERT INTO driver_device_health (driver_id, app_version, brand, model, sdk, total_mem_mb, battery_ignored, last_issue, last_start_error, recent_exits)
     VALUES ($1, '1.5.1', 'vivo', 'V2648', 36, 7286, false, 'not_running', 'SecurityException', $2::jsonb)`,
    [withRow, JSON.stringify([{ at: 1_796_000_000_000, reason: 'low_memory', importance: 125 }])],
  )
  await seedAdmin(pool, ADMIN_EMAIL)
  token = (await loginAdmin(app, ADMIN_EMAIL)).accessToken
})

afterAll(async () => {
  await pool.query('DELETE FROM drivers WHERE id = ANY($1)', [[withRow, withoutRow]])
  await cleanupAdmins(pool, [ADMIN_EMAIL])
  await pool.end()
  redis.disconnect()
})

describe('GET /api/v1/admin/drivers/:id device_health', () => {
  const get = (id: string) => request(app).get(`/api/v1/admin/drivers/${id}`).set('Authorization', `Bearer ${token}`)

  it('carries the stored phone and tracking facts', async () => {
    const res = await get(withRow)
    expect(res.status, res.text).toBe(200)
    const health = (res.body.data ?? res.body).device_health
    expect(health).toMatchObject({ app_version: '1.5.1', brand: 'vivo', model: 'V2648', sdk: 36, battery_ignored: false, last_issue: 'not_running', last_start_error: 'SecurityException' })
    expect(health.recent_exits).toEqual([{ at: 1_796_000_000_000, reason: 'low_memory', importance: 125 }])
  })

  it('is null for a driver whose app has not reported', async () => {
    const res = await get(withoutRow)
    expect(res.status, res.text).toBe(200)
    expect((res.body.data ?? res.body).device_health).toBeNull()
  })
})
