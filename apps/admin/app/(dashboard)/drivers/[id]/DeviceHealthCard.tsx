import { fmtIst } from '@/lib/ist'
import { ago } from '@/lib/ride-situation'
import {
  androidLabel, backgroundLabel, batteryLabel, exitReasonLabel, exitStateLabel, issueLabel, phoneLabel, ramLabel, standbyLabel,
  type DeviceHealth, type Labelled, type Tone,
} from '@/lib/device-health-model'

const TONE: Record<Tone, string> = { ok: 'text-text-primary', warn: 'text-amber-700 font-semibold', muted: 'text-text-muted' }

function Row({ label, value, tone = 'ok' }: { label: string; value: string; tone?: Tone }) {
  return (
    <div className="flex items-start justify-between gap-4 py-1.5 border-b border-border-light last:border-0">
      <span className="text-xs text-text-secondary shrink-0">{label}</span>
      <span className={`text-xs text-right ${TONE[tone]}`}>{value}</span>
    </div>
  )
}

const RowOf = ({ label, v }: { label: string; v: Labelled }) => <Row label={label} value={v.text} tone={v.tone} />

/**
 * "Phone and tracking" on the driver page: the facts the driver's app last reported, in plain words, so ops can tell a phone that kills the app
 * from one that has no signal without asking a developer. One row of facts and the last few times Android ended the app; the full history is
 * in the logs. Nothing here is guessed: a value the phone did not give reads "Not reported".
 */
export function DeviceHealthCard({ health, nowMs }: { health: DeviceHealth | null; nowMs: number }) {
  return (
    <div>
      <p className="text-xs font-semibold text-text-secondary mb-2">Phone and tracking</p>
      {health === null ? (
        <p className="text-sm text-text-muted text-center py-6">
          Nothing reported yet. Phone details appear once the driver opens Ocar Driver 1.5.0 or newer.
        </p>
      ) : (
        <div className="bg-surface-2 rounded-xl px-4 py-3 border border-border-light">
          <Row label="App version" value={health.app_version ?? '—'} />
          <Row label="Phone" value={phoneLabel(health)} />
          <Row label="Android" value={androidLabel(health.sdk)} />
          <Row label="Memory (RAM)" value={ramLabel(health.total_mem_mb)} />
          <RowOf label="Battery optimisation" v={batteryLabel(health.battery_ignored)} />
          <RowOf label="App standby" v={standbyLabel(health.standby_bucket)} />
          <RowOf label="Background use" v={backgroundLabel(health.bg_restricted)} />
          <Row
            label="Last tracking warning"
            value={health.last_issue ? `${issueLabel(health.last_issue)} · ${fmtIst(health.last_issue_at)}` : 'None reported'}
            tone={health.last_issue ? 'warn' : 'muted'}
          />
          {health.last_start_error && <Row label="Why tracking did not start" value={health.last_start_error} tone="warn" />}
          {health.pinger_stop_reason && (
            <Row label="Keep-alive last stopped" value={`${health.pinger_stop_reason} · ${fmtIst(health.pinger_stopped_at)}`} tone="warn" />
          )}

          <p className="text-xs font-semibold text-text-secondary mt-3 mb-1">Last times Android ended the app</p>
          {health.recent_exits.length === 0 ? (
            <p className="text-xs text-text-muted py-1">None reported</p>
          ) : health.recent_exits.map((e) => (
            <div key={`${e.at}:${e.reason}`} className="flex items-start justify-between gap-4 py-1 text-xs">
              <span className="text-text-secondary shrink-0">{fmtIst(new Date(e.at).toISOString())}</span>
              <span className="text-text-primary text-right">
                {exitReasonLabel(e.reason)}{exitStateLabel(e.importance) ? `, ${exitStateLabel(e.importance)}` : ''}
              </span>
            </div>
          ))}

          <p className="text-[11px] text-text-muted mt-2">Updated {ago(health.updated_at, nowMs) || 'just now'} · times are IST</p>
        </div>
      )}
    </div>
  )
}
