// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { DeviceHealth } from '@/lib/device-health-model'
import { DeviceHealthCard } from '../DeviceHealthCard'

// Value: protects=an admin opening a driver sees the phone, the battery setting, the last tracking warning with its start error and the
// recent app kills in IST, and a driver who has not reported sees a clear empty message instead of a blank or broken panel; fails_when=a
// null health renders rows, the start error or the kills disappear, or a kill time is shown in the browser's zone instead of IST;
// why_new=the panel is new; seam=none (the facts are passed in); no_claim=the wording of each label (the model test) or the API.

const NOW = Date.parse('2026-12-02T10:00:00Z')
const health: DeviceHealth = {
  app_version: '1.5.1', brand: 'vivo', model: 'V2648', sdk: 36, total_mem_mb: 7286,
  battery_ignored: false, standby_bucket: 10, bg_restricted: false, avail_mem_mb: 1617, snapshot_at: '2026-12-02T09:50:00.000Z',
  last_issue: 'not_running', last_issue_at: '2026-12-02T09:58:30.000Z', last_start_error: 'SecurityException: location',
  pinger_stop_reason: null, pinger_stopped_at: null,
  recent_exits: [{ at: Date.parse('2026-12-02T09:40:00Z'), reason: 'low_memory', importance: 125 }],
  updated_at: '2026-12-02T09:59:00.000Z',
}

describe('DeviceHealthCard', () => {
  it('shows the phone, the warning with its start error and the recent kills', () => {
    render(<DeviceHealthCard health={health} nowMs={NOW} />)
    expect(screen.getByText('Vivo V2648')).toBeTruthy()
    expect(screen.getByText('Android 16')).toBeTruthy()
    expect(screen.getByText('Not exempt: the phone may stop Ocar in the background')).toBeTruthy()
    expect(screen.getByText(/Location service not running/)).toBeTruthy()
    expect(screen.getByText('SecurityException: location')).toBeTruthy()
    expect(screen.getByText('Low memory, while tracking')).toBeTruthy()
  })

  it('shows kill times in IST whatever the browser zone is', () => {
    render(<DeviceHealthCard health={health} nowMs={NOW} />)
    // 09:40 UTC is 3:10 pm in India (the app's IST formatter is 12-hour)
    expect(screen.getByText(/03:10 pm/i)).toBeTruthy()
    expect(screen.getByText(/times are IST/)).toBeTruthy()
  })

  it('says nothing was reported for a driver whose app has not reported', () => {
    render(<DeviceHealthCard health={null} nowMs={NOW} />)
    expect(screen.getByText(/Nothing reported yet/)).toBeTruthy()
    expect(screen.queryByText('App version')).toBeNull()
  })

  it('hides the start error and keep-alive rows when there is nothing to say', () => {
    render(<DeviceHealthCard health={{ ...health, last_start_error: null, last_issue: null, last_issue_at: null, recent_exits: [] }} nowMs={NOW} />)
    expect(screen.queryByText('Why tracking did not start')).toBeNull()
    expect(screen.queryByText('Keep-alive last stopped')).toBeNull()
    expect(screen.getAllByText('None reported').length).toBeGreaterThanOrEqual(2)
  })
})
