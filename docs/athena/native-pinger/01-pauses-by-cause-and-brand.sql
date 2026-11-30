-- Pauses (a driver the server paused for having no usable location) by cause and phone brand.
-- Change the date range in BOTH places. Always filter year/month/day: they are the partition columns, and without them the query scans every day.
-- Brand comes from the driver's own diagnostics lines (device.brand); a driver with none shows as 'unknown'.
WITH brand AS (
  SELECT json_extract_scalar(line, '$.driverId') AS driver_id,
         max_by(lower(json_extract_scalar(line, '$.device.brand')), CAST(json_extract_scalar(line, '$.time') AS bigint)) AS brand
  FROM app_logs
  WHERE year = 2026 AND month = 11 AND day BETWEEN 24 AND 30
    AND json_extract_scalar(line, '$.msg') IN ('driver health event', 'driver process exits')
  GROUP BY 1
)
SELECT coalesce(b.brand, 'unknown')                                AS brand,
       json_extract_scalar(l.line, '$.cause')                      AS cause,
       count(*)                                                    AS pauses,
       count(DISTINCT json_extract_scalar(l.line, '$.driverId'))   AS drivers
FROM app_logs l
LEFT JOIN brand b ON b.driver_id = json_extract_scalar(l.line, '$.driverId')
WHERE l.year = 2026 AND l.month = 11 AND l.day BETWEEN 24 AND 30
  AND json_extract_scalar(l.line, '$.msg') = 'idle driver paused: no usable location'
GROUP BY 1, 2
ORDER BY pauses DESC
