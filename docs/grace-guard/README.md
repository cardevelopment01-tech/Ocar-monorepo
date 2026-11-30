# Grace guard queries

The guard for raising `driver_match_grace_seconds` (the plan's "Grace (0a)"): after a driver is paused for silence they can still be offered rides for this
long. These queries say whether a raise made matching worse. The rule and the steps are in `docs/OPS_RUNBOOK.md`, "Native pinger" → "Grace guard".

| File | Where it runs | What it answers |
|---|---|---|
| `01-daily.sql` | psql, read-only, on a replica or snapshot | One row per day (India time): rides, median seconds from request to first accept, offer-timeout share. Run it over the 14 days before any change for the BASELINE |
| `02-compare-windows.sql` | psql, read-only | The verdict: baseline window vs the window after the change. `ROLL BACK` if both have 20 or more rides and median accept time is more than 20% worse, or the offer-timeout share is more than 10 points higher |
| `03-proxy-offers-to-silent-drivers.sql` | Athena (`ocar-prd-logs`) | The fallback when no window has 20 rides: of the offers that went to a driver inside the grace window, the share the driver's app confirmed receiving. Below 20% after 14 days: set grace back to 60 |

How to run `01` and `02` (the variables are dates, the end date is not included):
```
psql "$DATABASE_URL" -v win_start=2026-11-17 -v win_end=2026-12-01 -f docs/grace-guard/01-daily.sql
psql "$DATABASE_URL" -v base_start=2026-11-17 -v base_end=2026-12-01 -v new_start=2026-12-01 -v new_end=2026-12-08 -f docs/grace-guard/02-compare-windows.sql
```
Advance bookings (`scheduled_for` set) are left out: their request-to-accept time is the booking lead time, not dispatch.
In `03`, set the `300000` (the grace in milliseconds) to the current `driver_match_grace_seconds` x 1000, and the day ranges to your window.

## What was checked (2026-12-01 session)
- `01` and `02` run on the local dev database (one day of 7 rides there). `02` returns `NOT ENOUGH RIDES` for an empty or under-20-ride window and 0.0 changes when both
  windows are the same. The `ROLL BACK` and `OK` branches were not run, because no database here has 20 or more rides in a window. They are one `CASE` over the numbers above it.
- `03` ran on prd logs (read-only, 100 MB scanned): for 24 to 30 Nov it found 4 offers to drivers paused within the previous 5 minutes, 2 acked, 4 pushed. That
  is too few to say anything; it shows the query works and how thin the data is.
- Nothing here has run against the production database. Run `01` and `02` there only with your approval, on a replica or snapshot.
