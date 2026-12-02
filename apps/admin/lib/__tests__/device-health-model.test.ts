import { describe, it, expect } from 'vitest'
import {
  androidLabel, backgroundLabel, batteryLabel, exitReasonLabel, exitStateLabel, issueLabel, phoneLabel, ramLabel, standbyLabel,
} from '../device-health-model'

// Value: protects=ops read the phone and tracking facts in plain words, and a value the phone did not give is shown as not reported rather
// than as a healthy-looking default; fails_when=a null battery flag reads "Exempt", a bucket of -1 reads as a real bucket, or the brand is
// said twice (motorola motorola razr 60); why_new=the labels are new with the driver page panel; seam=none (pure functions);
// no_claim=layout (the card test) or that the app sends the facts (api tests).

describe('device health labels', () => {
  it('names Android versions and keeps unknown ones honest', () => {
    expect(androidLabel(36)).toBe('Android 16')
    expect(androidLabel(32)).toBe('Android 12L')
    expect(androidLabel(99)).toBe('Android (API 99)')
    expect(androidLabel(null)).toBe('—')
  })
  it('shows memory in GB above 1 GB, MB below', () => {
    expect(ramLabel(7286)).toBe('7.1 GB')
    expect(ramLabel(512)).toBe('512 MB')
    expect(ramLabel(null)).toBe('—')
  })
  it('does not repeat the brand when the model already starts with it', () => {
    expect(phoneLabel({ brand: 'motorola', model: 'motorola razr 60' })).toBe('motorola razr 60')
    expect(phoneLabel({ brand: 'vivo', model: 'V2648' })).toBe('Vivo V2648')
    expect(phoneLabel({ brand: null, model: null })).toBe('—')
  })
  it('only calls the battery setting good when the phone said so', () => {
    expect(batteryLabel(true).tone).toBe('ok')
    expect(batteryLabel(false).tone).toBe('warn')
    expect(batteryLabel(null)).toEqual({ text: 'Not reported', tone: 'muted' })
  })
  it('flags rare and restricted standby buckets, and treats -1 and null as not reported', () => {
    expect(standbyLabel(10)).toEqual({ text: 'Active', tone: 'ok' })
    expect(standbyLabel(40).tone).toBe('warn')
    expect(standbyLabel(45).text).toBe('Restricted')
    expect(standbyLabel(-1).tone).toBe('muted')
    expect(standbyLabel(null).tone).toBe('muted')
    expect(standbyLabel(25).text).toBe('Bucket 25')
  })
  it('reads the background restriction three ways', () => {
    expect(backgroundLabel(true).tone).toBe('warn')
    expect(backgroundLabel(false).tone).toBe('ok')
    expect(backgroundLabel(null).tone).toBe('muted')
  })
  it('names tracking issues and falls back to the raw code', () => {
    expect(issueLabel('not_running')).toBe('Location service not running')
    expect(issueLabel('something_new')).toBe('something new')
    expect(issueLabel(null)).toBe('None reported')
  })
  it('names exit reasons and what the app was doing', () => {
    expect(exitReasonLabel('low_memory')).toBe('Low memory')
    expect(exitReasonLabel('weird_reason')).toBe('weird reason')
    expect(exitStateLabel(125)).toBe('while tracking')
    expect(exitStateLabel(100)).toBe('while on screen')
    expect(exitStateLabel(400)).toBe('in the background, not tracking')
    expect(exitStateLabel(300)).toBe('in the background')
    expect(exitStateLabel(-1)).toBe('')
  })
})
