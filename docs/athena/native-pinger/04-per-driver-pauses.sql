-- Clustering check for 03: pauses per driver, by arm. If a handful of drivers hold most of the pauses, the Poisson interval in 03 is too narrow
-- and a ratio from it must not be trusted on its own. Shows the top 30 drivers by pauses.
-- Arm is decided the same way as in 03: a driver is 'native' from the day a ping token was first minted for them, 'control' before that.
-- Keep the date range identical to the one used in 03. Days are UTC.
WITH first_mint AS (
  SELECT json_extract_scalar(line, '$.driverId') AS driver_id,
         min(date(format('%d-%02d-%02d', year, month, day))) AS first_day
  FROM app_logs
  WHERE year = 2026 AND month = 11 AND day BETWEEN 24 AND 30
    AND json_extract_scalar(line, '$.msg') = 'ping token minted'
  GROUP BY 1
),
brand AS (
  SELECT json_extract_scalar(line, '$.driverId') AS driver_id,
         max_by(lower(json_extract_scalar(line, '$.device.brand')), CAST(json_extract_scalar(line, '$.time') AS bigint)) AS brand
  FROM app_logs
  WHERE year = 2026 AND month = 11 AND day BETWEEN 24 AND 30
    AND json_extract_scalar(line, '$.msg') IN ('driver health event', 'driver process exits')
  GROUP BY 1
)
SELECT json_extract_scalar(l.line, '$.driverId') AS driver_id,
       CASE WHEN f.first_day IS NOT NULL AND date(format('%d-%02d-%02d', l.year, l.month, l.day)) >= f.first_day
            THEN 'native' ELSE 'control' END     AS arm,
       coalesce(b.brand, 'unknown')              AS brand,
       count(*)                                  AS pauses
FROM app_logs l
LEFT JOIN first_mint f ON f.driver_id = json_extract_scalar(l.line, '$.driverId')
LEFT JOIN brand b      ON b.driver_id = json_extract_scalar(l.line, '$.driverId')
WHERE l.year = 2026 AND l.month = 11 AND l.day BETWEEN 24 AND 30
  AND json_extract_scalar(l.line, '$.msg') = 'idle driver paused: no usable location'
GROUP BY 1, 2, 3
ORDER BY pauses DESC
LIMIT 30
