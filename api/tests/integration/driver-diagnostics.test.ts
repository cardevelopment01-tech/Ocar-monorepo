import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '@/app'
import { pool } from '@/db/client'
import { client as redis } from '@/db/redis'
import { logger } from '@/lib/logger'
import { makeDriverToken } from '../helpers/auth.helper'

// The driver app's "why did I go quiet" report: signed-in drivers only, bounded, answered with 204, one log line per exit / event.

const app = createApp()
let driverId = ''
let token = ''
const device = { brand: 'realme', model: 'RMX3381', sdk: 33, totalMemMb: 5625, lowRam: false, appVersion: '1.5.0' }
const recent = Date.now() - 5 * 60_000 // relative: the stored row ignores events older than 30 days
const exit = { at: recent, reason: 'other', importance: 125, pssMb: 300, rssMb: 400, description: 'killed while online' }
const event = { at: recent, type: 'tracking_issue', data: { issue: 'no_signal', probe: 'ok', probeTookS: 3 } }

beforeAll(async () => {
  driverId = (await pool.query<{ id: string }>(
    `INSERT INTO drivers (phone, full_name, status) VALUES ('+919800007801', 'ZZDG Driver', 'active') RETURNING id`)).rows[0]!.id
  token = makeDriverToken(driverId)
})

afterAll(async () => {
  await pool.query('DELETE FROM drivers WHERE id = $1', [driverId])
  await pool.end()
  redis.disconnect()
})

describe('POST /api/v1/drivers/me/diagnostics', () => {
  const post = (body: unknown, t: string | null = token) => {
    const r = request(app).post('/api/v1/drivers/me/diagnostics')
    return (t ? r.set('Authorization', `Bearer ${t}`) : r).send(body as object)
  }

  it('takes a report from a signed-in driver and logs one line per exit and per event', async () => {
    const info = vi.spyOn(logger, 'info')
    const res = await post({ device, exits: [exit], events: [event, { ...event, type: 'resume_gap' }] })
    expect(res.status, res.text).toBe(204)
    const lines = info.mock.calls.map((c) => c[1])
    expect(lines.filter((m) => m === 'driver process exits')).toHaveLength(1)
    expect(lines.filter((m) => m === 'driver health event')).toHaveLength(2)
    expect(info.mock.calls.find((c) => c[1] === 'driver process exits')![0]).toMatchObject({ driverId, device })
    info.mockRestore()
  })

  it('keeps the latest device health in one row for the driver', async () => {
    const row = (await pool.query('SELECT * FROM driver_device_health WHERE driver_id = $1', [driverId])).rows[0]
    expect(row).toMatchObject({ brand: 'realme', model: 'RMX3381', sdk: 33, total_mem_mb: 5625, app_version: '1.5.0', last_issue: 'no_signal' })
    expect(row.recent_exits).toEqual([{ at: exit.at, reason: 'other', importance: 125 }])
    expect((await pool.query('SELECT count(*)::int AS n FROM driver_device_health WHERE driver_id = $1', [driverId])).rows[0].n).toBe(1)
  })

  it('accepts a report with only events (the exits list left out)', async () => {
    expect((await post({ device, events: [event] })).status).toBe(204)
  })

  it('refuses a missing sign-in, an empty report and a malformed one', async () => {
    expect((await post({ device, exits: [exit] }, null)).status).toBe(401)
    expect((await post({ device })).status).toBe(422)
    expect((await post({ device, events: [{ ...event, type: 'nope' }] })).status).toBe(422)
  })
})
