-- The GO gate. A pause counts here ONLY when the driver's own phone reported an Android exit record (ApplicationExitInfo) shortly before it.
-- Pauses with no matching exit record are listed as 'proxy_only': report them, but never count them toward the gate (plan, "Classifier and metric").
-- Assumption to check on the first real data: the app reports its exits when it next starts, so the exit time (exits[].at, epoch ms) sits just BEFORE
-- the pause time. The window below is 15 minutes; widen or narrow it only after looking at the gap column.
-- importance <= 125 means Android ended the app while it was visible or running its location service (see drivers.controller.ts).
WITH pauses AS (
  SELECT json_extract_scalar(line, '$.driverId')                    AS driver_id,
         CAST(json_extract_scalar(line, '$.time') AS bigint)        AS t
  FROM app_logs
  WHERE year = 2026 AND month = 11 AND day BETWEEN 24 AND 30
    AND json_extract_scalar(line, '$.msg') = 'idle driver paused: no usable location'
),
exits AS (
  SELECT json_extract_scalar(line, '$.driverId')                                AS driver_id,
         lower(json_extract_scalar(line, '$.device.brand'))                     AS brand,
         CAST(json_extract_scalar(e, '$.at') AS bigint)                         AS exit_at,
         json_extract_scalar(e, '$.reason')                                     AS reason,
         CAST(json_extract_scalar(e, '$.importance') AS integer)                AS importance
  FROM app_logs
  CROSS JOIN UNNEST(CAST(json_extract(line, '$.exits') AS array(json))) AS x(e)
  WHERE year = 2026 AND month = 11 AND day BETWEEN 24 AND 30
    AND json_extract_scalar(line, '$.msg') = 'driver process exits'
),
matched AS (
  SELECT p.driver_id, p.t, max_by(x.reason, x.exit_at) AS reason, max_by(x.brand, x.exit_at) AS brand,
         min(p.t - x.exit_at) AS gap_ms
  FROM pauses p
  JOIN exits x ON x.driver_id = p.driver_id AND x.exit_at BETWEEN p.t - 900000 AND p.t AND x.importance <= 125
  GROUP BY p.driver_id, p.t
)
SELECT CASE WHEN m.driver_id IS NULL THEN 'proxy_only (not counted)' ELSE 'exit_classified (counts)' END AS class,
       coalesce(m.reason, '-')   AS exit_reason,
       coalesce(m.brand, '-')    AS brand,
       count(*)                  AS pauses,
       approx_percentile(m.gap_ms / 1000.0, 0.5) AS median_gap_s
FROM pauses p
LEFT JOIN matched m ON m.driver_id = p.driver_id AND m.t = p.t
GROUP BY 1, 2, 3
ORDER BY pauses DESC
