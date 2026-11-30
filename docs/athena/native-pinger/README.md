# Native pinger: Athena query pack

Six queries to read while the native pinger rolls out. Run them in Athena, workgroup `ocar-prd-logs`, database `ocar_prd_logs`
(region ap-south-1). The workgroup cancels any query that would scan more than 10 GB. A week of logs is about 40 to 150 MB per query, so a run
costs well under a cent.

Every file filters on `year`, `month`, `day` (the partition columns). **Change the date range in every `WHERE` before you run it** (in `03` and
`04` it appears in several CTEs; `02` also reads exits one day before the range). The files default to 24 to 30 November 2026, the week the pause
telemetry was first in the logs. **All days and hours are UTC**: a day ends at 05:30 IST, so a night shift can be split across two days.

| File | Question it answers | When |
|---|---|---|
| `06-daily-watch.sql` | One row per day: pauses, missed matches, tokens minted, native pings, stop codes | Every morning during rollout |
| `05-ping-status-by-hour.sql` | Is the ping route healthy? `fail_pct` is (401 + 5xx) over live pings, not counting 429 and 409/410 (abort rule: above 5% on any day at 50%) | Every morning once the switch is on |
| `01-pauses-by-cause-and-brand.sql` | Which causes and which phone brands pause | Weekly |
| `02-pauses-classified-from-exit-data.sql` | **The go/no-go gate.** Only `exit_classified` rows count. `late_exit_unconfirmed` and `proxy_only` are reported, never counted | At each rollout step |
| `03-pause-rate-native-vs-control.sql` | **The primary metric.** Pauses per online driver-hour, native vs control, rate ratio and 95% interval | From the day each arm has 30 drivers |
| `04-per-driver-pauses.sql` | Does one driver dominate the pauses? Run it with 03, same date range | With every 03 |

## Reading 03

- Promote to 100% only if `rate_ratio` is 0.70 or lower, `ci_high` is below 1, each arm has at least 30 drivers, and no abort rule fired.
- Arm is intent to treat: a driver is `native` from the day a ping token was first minted for them, whether or not the pinger then stayed up.
  Start the date range on the first day the switch was on.
- Pauses are counted only on driver-days that have an online hour, so numerator and denominator cover the same driver-days.
- A native arm with zero pauses still returns a row: 0.5 is added to each arm's pause count in the ratio and interval. The raw counts and raw
  rates are in the same row.
- The interval treats every pause as independent. Pauses cluster in a few drivers, so the real interval is wider. If `04` shows a few drivers
  holding most of the pauses, do not promote on `03` alone.

## What is not in the logs yet

- `brand` shows `unknown` until the telemetry build (PR 424) is out and drivers have reported. `02` shows only `proxy_only` until then.
- `driver ping accepted` and `ping token minted` appear only after the server with the ping route is deployed and `native_pinger_enabled` is on.
- A `native pinger stopped` (reason) log line is in the plan but not built yet: the app does not report the pinger's stop reason. When it does, add a
  query that groups by reason.
- `02` assumes the exit record is reported at the next app start and that `exits[].at` is when Android ended the process. It counts an exit up to
  60 minutes before the pause and shows exits 60 minutes to 6 hours before as `late_exit_unconfirmed`. Check `median_gap_s` and that row on the
  first real data.

## How these were checked (2026-11-30)

- All six run on prd logs with no error. On real data `01`, `04` and `06` return rows; `02` returns only `proxy_only`; `03` and `05` return no rows
  because nothing is switched on.
- `02`, `03`, `04` and `05` were also run through Athena against made-up log rows (a `WITH app_logs AS (VALUES ...)` in place of the table), so
  the exit, token and ping paths were exercised: arm carry-over after the first token, a pause with no online hour left out of `03`, a native arm
  with zero pauses still returning a row, exits at 5, 45 and 75 minutes before a pause landing in the right class, an importance-400 exit ignored,
  and `fail_pct` computed over live pings only. The made-up rows are not in the repo; the first real exit and token rows are still the real test.
