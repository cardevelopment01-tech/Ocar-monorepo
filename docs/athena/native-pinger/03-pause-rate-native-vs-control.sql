-- PRIMARY rollout metric: total pauses per online driver-hour, native arm vs control, with a 95% interval on the rate ratio.
-- Arm = intent to treat: a driver-day is 'native' if a ping token was minted for that driver that day (they were in the cohort), else 'control'.
-- Online driver-hours = distinct (driver, hour) that made a heartbeat, location or ping request. An hour with any request counts as one hour.
-- The interval is a Poisson one on log(rate ratio): se = sqrt(1/pauses_native + 1/pauses_control). It IGNORES that pauses cluster in a few
-- drivers, so it is too narrow. Treat "interval excludes 1" as necessary, not sufficient: check 04-per-driver-pauses.sql for one driver dominating.
-- Promotion to 100% needs: ratio <= 0.70 (at least 30% lower), upper bound < 1, each arm >= 30 drivers, no abort rule fired.
WITH req AS (
  SELECT json_extract_scalar(line, '$.actor_id') AS driver_id, year, month, day, hour
  FROM app_logs
  WHERE year = 2026 AND month = 11 AND day BETWEEN 24 AND 30
    AND json_extract_scalar(line, '$.msg') = 'request completed'
    AND json_extract_scalar(line, '$.actor_role') = 'driver'
    AND regexp_like(json_extract_scalar(line, '$.req.url'), '^/api/v1/rides/sessions/(heartbeat|location|ping)$')
  GROUP BY 1, 2, 3, 4, 5
),
cohort AS (
  SELECT DISTINCT json_extract_scalar(line, '$.driverId') AS driver_id, year, month, day
  FROM app_logs
  WHERE year = 2026 AND month = 11 AND day BETWEEN 24 AND 30
    AND json_extract_scalar(line, '$.msg') = 'ping token minted'
),
hours AS (
  SELECT CASE WHEN c.driver_id IS NULL THEN 'control' ELSE 'native' END AS arm,
         r.driver_id, count(*) AS online_hours
  FROM req r
  LEFT JOIN cohort c ON c.driver_id = r.driver_id AND c.year = r.year AND c.month = r.month AND c.day = r.day
  GROUP BY 1, 2
),
pauses AS (
  SELECT json_extract_scalar(line, '$.driverId') AS driver_id, year, month, day
  FROM app_logs
  WHERE year = 2026 AND month = 11 AND day BETWEEN 24 AND 30
    AND json_extract_scalar(line, '$.msg') = 'idle driver paused: no usable location'
),
per_arm AS (
  SELECT h.arm,
         count(DISTINCT h.driver_id)                       AS drivers,
         sum(h.online_hours)                               AS online_hours,
         (SELECT count(*) FROM pauses p
            LEFT JOIN cohort c ON c.driver_id = p.driver_id AND c.year = p.year AND c.month = p.month AND c.day = p.day
           WHERE (CASE WHEN c.driver_id IS NULL THEN 'control' ELSE 'native' END) = h.arm) AS pauses
  FROM hours h
  GROUP BY h.arm
)
SELECT n.drivers AS native_drivers, c.drivers AS control_drivers,
       n.pauses AS native_pauses, c.pauses AS control_pauses,
       round(CAST(n.pauses AS double) / n.online_hours, 4) AS native_rate_per_hr,
       round(CAST(c.pauses AS double) / c.online_hours, 4) AS control_rate_per_hr,
       round((CAST(n.pauses AS double) / n.online_hours) / (CAST(c.pauses AS double) / c.online_hours), 3) AS rate_ratio,
       round(exp(ln((CAST(n.pauses AS double) / n.online_hours) / (CAST(c.pauses AS double) / c.online_hours)) - 1.96 * sqrt(1.0 / n.pauses + 1.0 / c.pauses)), 3) AS ci_low,
       round(exp(ln((CAST(n.pauses AS double) / n.online_hours) / (CAST(c.pauses AS double) / c.online_hours)) + 1.96 * sqrt(1.0 / n.pauses + 1.0 / c.pauses)), 3) AS ci_high
FROM per_arm n, per_arm c
WHERE n.arm = 'native' AND c.arm = 'control' AND n.pauses > 0 AND c.pauses > 0
