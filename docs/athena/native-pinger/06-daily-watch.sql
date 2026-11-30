-- The one query to read every morning during rollout: one row per day.
--   pauses            idle drivers the server paused (the thing we are trying to reduce)
--   pausing_drivers   how many different drivers that was
--   missed_matches    rides that ended "no drivers available after max broadcast rounds" (the outcome the drivers care about)
--   tokens_minted     drivers handed a ping token (how big the native cohort was that day)
--   native_pings      pings the ping route accepted (should be near zero until the switch is on)
--   stop_codes        409/410 answers (pinger told to stop)
SELECT year, month, day,
       count_if(json_extract_scalar(line, '$.msg') = 'idle driver paused: no usable location')                 AS pauses,
       count(DISTINCT CASE WHEN json_extract_scalar(line, '$.msg') = 'idle driver paused: no usable location'
                           THEN json_extract_scalar(line, '$.driverId') END)                                    AS pausing_drivers,
       count_if(json_extract_scalar(line, '$.msg') = 'no drivers available after max broadcast rounds')        AS missed_matches,
       count_if(json_extract_scalar(line, '$.msg') = 'ping token minted')                                      AS tokens_minted,
       count_if(json_extract_scalar(line, '$.msg') = 'driver ping accepted')                                   AS native_pings,
       count_if(json_extract_scalar(line, '$.msg') = 'request completed'
                AND json_extract_scalar(line, '$.req.url') = '/api/v1/rides/sessions/ping'
                AND json_extract_scalar(line, '$.res.statusCode') IN ('409', '410'))                           AS stop_codes
FROM app_logs
WHERE year = 2026 AND month = 11 AND day BETWEEN 24 AND 30
GROUP BY year, month, day
ORDER BY year, month, day
