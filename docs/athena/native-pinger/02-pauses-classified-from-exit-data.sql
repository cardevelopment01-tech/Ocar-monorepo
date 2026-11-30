-- The GO gate. A pause counts here ONLY when the driver's own phone reported an Android exit record (ApplicationExitInfo) shortly before it.
-- Classes:
--   exit_classified (counts)            an exit with importance <= 125 reported 0 to 60 minutes before the pause
--   late_exit_unconfirmed (not counted) such an exit 60 minutes to 6 hours before: shown so a window that is too short is visible, never counted
--   proxy_only (not counted)            no matching exit record; report it, never count it toward the gate (plan, "Classifier and metric")
-- Assumption to check on the first real data: the app reports its exits when it next starts and exits[].at (epoch ms) is the time Android ended
-- the process, so the exit sits before the pause. Look at median_gap_s and the late_exit row before trusting the gate.
-- importance <= 125 means Android ended the app while it was visible or running its location service (see drivers.controller.ts).
-- The exits are read from one day BEFORE and one day AFTER the pause range, because the report arrives at the next app start, which can be the
-- next day. Edit all three day ranges together; at a month end change the month too.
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
         json_extract_scalar(e, '$.reason')                                     AS reason
  FROM app_logs
  CROSS JOIN UNNEST(CAST(json_extract(line, '$.exits') AS array(json))) AS x(e)
  WHERE year = 2026 AND month = 11 AND day BETWEEN 23 AND 30
    AND json_extract_scalar(line, '$.msg') = 'driver process exits'
    AND CAST(json_extract_scalar(e, '$.importance') AS integer) <= 125
),
matched AS (
  SELECT p.driver_id, p.t, max_by(x.reason, x.exit_at) AS reason, max_by(x.brand, x.exit_at) AS brand,
         min(p.t - x.exit_at) AS gap_ms
  FROM pauses p
  JOIN exits x ON x.driver_id = p.driver_id AND x.exit_at BETWEEN p.t - 21600000 AND p.t
  GROUP BY p.driver_id, p.t
)
SELECT CASE WHEN m.driver_id IS NULL    THEN 'proxy_only (not counted)'
            WHEN m.gap_ms <= 3600000    THEN 'exit_classified (counts)'
            ELSE 'late_exit_unconfirmed (not counted)' END AS class,
       coalesce(m.reason, '-')   AS exit_reason,
       coalesce(m.brand, '-')    AS brand,
       count(*)                  AS pauses,
       approx_percentile(m.gap_ms / 1000.0, 0.5) AS median_gap_s
FROM pauses p
LEFT JOIN matched m ON m.driver_id = p.driver_id AND m.t = p.t
GROUP BY 1, 2, 3
ORDER BY pauses DESC
