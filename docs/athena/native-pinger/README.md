# Native pinger: Athena query pack

Six queries to read while the native pinger rolls out. Run them in Athena, workgroup `ocar-prd-logs`, database `ocar_prd_logs`
(region ap-south-1). The workgroup cancels any query that would scan more than 10 GB. A week of logs is about 40 to 150 MB per query, so a run
costs well under a cent.

Every file filters on `year`, `month`, `day` (the partition columns). **Change the date range in every `WHERE` before you run it.** The files
default to 24 to 30 November 2026, the week the pause telemetry was first in the logs.

| File | Question it answers | When |
|---|---|---|
| `06-daily-watch.sql` | One row per day: pauses, missed matches, tokens minted, native pings, stop codes | Every morning during rollout |
| `05-ping-status-by-hour.sql` | Is the ping route healthy? `fail_pct` is the 401/5xx share (abort rule: above 5% on any day at 50%) | Every morning once the switch is on |
| `01-pauses-by-cause-and-brand.sql` | Which causes and which phone brands pause | Weekly |
| `02-pauses-classified-from-exit-data.sql` | **The go/no-go gate.** Only `exit_classified` rows count; `proxy_only` is reported but never counted | At each rollout step |
| `03-pause-rate-native-vs-control.sql` | **The primary metric.** Pauses per online driver-hour, native vs control, rate ratio and 95% interval | From the day each arm has 30 drivers |
| `04-per-driver-pauses.sql` | Does one driver dominate the pauses? Run it with 03 | With every 03 |

## Reading 03

- Promote to 100% only if `rate_ratio` is 0.70 or lower, `ci_high` is below 1, each arm has at least 30 drivers, and no abort rule fired.
- The interval treats every pause as independent. Pauses cluster in a few drivers, so the real interval is wider. If `04` shows a few drivers
  holding most of the pauses, do not promote on `03` alone.
- Arm is intent to treat: a driver-day is `native` if a ping token was minted for that driver that day, whether or not the pinger then stayed up.

## What is not in the logs yet

- `brand` shows `unknown` until the telemetry build (PR 424) is out and drivers have reported. `02` shows only `proxy_only` until then.
- `driver ping accepted` and `ping token minted` appear only after the server with the ping route is deployed and `native_pinger_enabled` is on.
- A `native pinger stopped` (reason) log line is in the plan but not built yet: the app does not report the pinger's stop reason. When it does, add a
  query that groups by reason.
- `02` assumes the exit record is reported at the next app start and lands within 15 minutes before the pause. Check the `median_gap_s` column on
  the first real rows and adjust the window if the gap is larger.

Checked against prd logs on 2026-11-30: all six run, no query returns an error. 03 and 05 return no rows today because nothing is switched on.
