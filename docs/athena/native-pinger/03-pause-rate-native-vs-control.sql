-- PRIMARY rollout metric: total pauses per online driver-hour, native arm vs control, with a 95% interval on the rate ratio.
-- Start the date range on the first day the switch was on, so no cohort driver's first token falls before it.
-- Arm (intent to treat): a driver is 'native' on every day from the day a ping token was first minted for them, and 'control' before that and for
--   drivers who never got one. (A token is minted at go-online and on foreground resync, not once a day, so "minted that day" would drop drivers.)
-- Online driver-hours: distinct (driver, hour) with a heartbeat, location or ping request. Pauses are counted only on driver-days that have at
--   least one such hour, so numerator and denominator cover the same driver-days.
-- Zero pauses in an arm: a 0.5 is added to each arm's pause count in the ratio and the interval (continuity correction), so the best result, a native
--   arm with no pauses, still returns a row. The raw counts and raw rates are shown next to it. If an arm has no drivers at all, its columns are NULL.
-- The interval is Poisson on log(rate ratio): se = sqrt(1/(pauses_native+0.5) + 1/(pauses_control+0.5)). It IGNORES that pauses cluster in a few
--   drivers, so it is too narrow. "ci_high < 1" is necessary, not sufficient: run 04-per-driver-pauses.sql and look for one driver dominating.
-- Days are UTC (the partition columns), so a day ends at 05:30 IST.
-- Promotion to 100% needs: rate_ratio <= 0.70 (at least 30% lower), ci_high < 1, each arm >= 30 drivers, no abort rule fired.
WITH first_mint AS (
  SELECT json_extract_scalar(line, '$.driverId') AS driver_id,
         min(date(format('%d-%02d-%02d', year, month, day))) AS first_day
  FROM app_logs
  WHERE year = 2026 AND month = 11 AND day BETWEEN 24 AND 30
    AND json_extract_scalar(line, '$.msg') = 'ping token minted'
  GROUP BY 1
),
req AS (
  SELECT json_extract_scalar(line, '$.actor_id') AS driver_id, year, month, day, hour
  FROM app_logs
  WHERE year = 2026 AND month = 11 AND day BETWEEN 24 AND 30
    AND json_extract_scalar(line, '$.msg') = 'request completed'
    AND json_extract_scalar(line, '$.actor_role') = 'driver'
    AND regexp_like(json_extract_scalar(line, '$.req.url'), '^/api/v1/rides/sessions/(heartbeat|location|ping)$')
  GROUP BY 1, 2, 3, 4, 5
),
driver_days AS (
  SELECT r.driver_id, r.year, r.month, r.day,
         CASE WHEN f.first_day IS NOT NULL AND date(format('%d-%02d-%02d', r.year, r.month, r.day)) >= f.first_day
              THEN 'native' ELSE 'control' END AS arm,
         count(*) AS online_hours
  FROM req r
  LEFT JOIN first_mint f ON f.driver_id = r.driver_id
  GROUP BY 1, 2, 3, 4, 5
),
pauses AS (
  SELECT json_extract_scalar(line, '$.driverId') AS driver_id, year, month, day, count(*) AS n
  FROM app_logs
  WHERE year = 2026 AND month = 11 AND day BETWEEN 24 AND 30
    AND json_extract_scalar(line, '$.msg') = 'idle driver paused: no usable location'
  GROUP BY 1, 2, 3, 4
),
arms AS (SELECT arm FROM (VALUES ('native'), ('control')) AS t(arm)),
per_arm AS (
  SELECT a.arm,
         count(DISTINCT dd.driver_id)           AS drivers,
         coalesce(sum(dd.online_hours), 0)      AS online_hours,
         coalesce(sum(p.n), 0)                  AS pauses
  FROM arms a
  LEFT JOIN driver_days dd ON dd.arm = a.arm
  LEFT JOIN pauses p ON p.driver_id = dd.driver_id AND p.year = dd.year AND p.month = dd.month AND p.day = dd.day
  GROUP BY a.arm
)
SELECT n.drivers AS native_drivers, c.drivers AS control_drivers,
       n.online_hours AS native_hours, c.online_hours AS control_hours,
       n.pauses AS native_pauses, c.pauses AS control_pauses,
       round(CAST(n.pauses AS double) / nullif(n.online_hours, 0), 4) AS native_rate_per_hr,
       round(CAST(c.pauses AS double) / nullif(c.online_hours, 0), 4) AS control_rate_per_hr,
       round(((n.pauses + 0.5) / nullif(n.online_hours, 0)) / ((c.pauses + 0.5) / nullif(c.online_hours, 0)), 3) AS rate_ratio,
       round(exp(ln(((n.pauses + 0.5) / nullif(n.online_hours, 0)) / ((c.pauses + 0.5) / nullif(c.online_hours, 0))) - 1.96 * sqrt(1.0 / (n.pauses + 0.5) + 1.0 / (c.pauses + 0.5))), 3) AS ci_low,
       round(exp(ln(((n.pauses + 0.5) / nullif(n.online_hours, 0)) / ((c.pauses + 0.5) / nullif(c.online_hours, 0))) + 1.96 * sqrt(1.0 / (n.pauses + 0.5) + 1.0 / (c.pauses + 0.5))), 3) AS ci_high
FROM (SELECT * FROM per_arm WHERE arm = 'native') n
CROSS JOIN (SELECT * FROM per_arm WHERE arm = 'control') c
