-- Grace guard verdict: compares a window AFTER a grace change with the 14-day baseline BEFORE it (plan, "Grace (0a)").
-- Read-only, psql only (see 01-daily.sql for how to run; win_end values are exclusive):
--   psql "$DATABASE_URL" -v base_start=2026-11-17 -v base_end=2026-12-01 -v new_start=2026-12-01 -v new_end=2026-12-08 -f 02-compare-windows.sql
-- A window QUALIFIES only with at least 20 rides (demand is 3 to 28 rides a day, so a short window often will not).
-- verdict: ROLL BACK        both windows qualify and median accept time is more than 20% worse, or the offer-timeout rate is more than 10 points higher
--          OK               both qualify and neither limit is crossed
--          NOT ENOUGH RIDES a window has fewer than 20 rides: keep waiting, and use 03-proxy-offers-to-silent-drivers.sql for the driver-side proxy
-- Same definitions as 01-daily.sql (first accept, offer timeout; advance bookings left out).
WITH win(w, s, e) AS (
  VALUES ('base', :'base_start'::date, :'base_end'::date), ('new', :'new_start'::date, :'new_end'::date)
),
first_accept AS (
  SELECT ride_id, min(responded_at) AS at
  FROM ride_assignments
  WHERE responded_at IS NOT NULL AND status IN ('accepted', 'cancelled')
  GROUP BY ride_id
),
rides_in AS (
  SELECT win.w, r.id, extract(epoch FROM fa.at - r.requested_at) AS accept_s
  FROM win
  JOIN rides r ON r.scheduled_for IS NULL AND r.requested_at >= win.s AND r.requested_at < win.e
  LEFT JOIN first_accept fa ON fa.ride_id = r.id
),
offer_counts AS (
  SELECT ri.w,
         count(*) FILTER (WHERE a.status = 'expired') AS expired,
         count(*) FILTER (WHERE a.status = 'declined' OR (a.responded_at IS NOT NULL AND a.status IN ('accepted', 'cancelled'))) AS answered
  FROM rides_in ri JOIN ride_assignments a ON a.ride_id = ri.id
  GROUP BY ri.w
),
per_win AS (
  SELECT win.w, count(ri.id) AS rides,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY ri.accept_s) AS median_accept_s,
         100.0 * max(oc.expired) / nullif(max(oc.expired) + max(oc.answered), 0) AS timeout_pct
  FROM win
  LEFT JOIN rides_in ri ON ri.w = win.w
  LEFT JOIN offer_counts oc ON oc.w = win.w
  GROUP BY win.w
)
SELECT b.rides AS base_rides, n.rides AS new_rides,
       round(b.median_accept_s::numeric, 1) AS base_median_s, round(n.median_accept_s::numeric, 1) AS new_median_s,
       round((100.0 * (n.median_accept_s / nullif(b.median_accept_s, 0) - 1))::numeric, 1) AS median_change_pct,
       round(b.timeout_pct::numeric, 1) AS base_timeout_pct, round(n.timeout_pct::numeric, 1) AS new_timeout_pct,
       round((n.timeout_pct - b.timeout_pct)::numeric, 1) AS timeout_change_points,
       CASE WHEN b.rides < 20 OR n.rides < 20 THEN 'NOT ENOUGH RIDES'
            WHEN n.median_accept_s > 1.2 * b.median_accept_s OR n.timeout_pct - b.timeout_pct > 10 THEN 'ROLL BACK'
            ELSE 'OK' END AS verdict
FROM per_win b JOIN per_win n ON b.w = 'base' AND n.w = 'new';
