-- The native ping route by hour and status code. Abort rule at 50%: more than 5% of cohort pings failing with 401 or 5xx on any day.
-- 429 is not a failure (the limiter answers it on purpose; the native side backs off). 409 and 410 are the server telling the pinger to stop
-- (session ended, pinger switched off): expected after go-offline or a switch change, so they are shown but not in fail_pct.
SELECT year, month, day, hour,
       count(*)                                                                            AS pings,
       count_if(json_extract_scalar(line, '$.res.statusCode') = '200')                     AS ok_200,
       count_if(json_extract_scalar(line, '$.res.statusCode') = '401')                     AS s401,
       count_if(json_extract_scalar(line, '$.res.statusCode') = '429')                     AS s429,
       count_if(json_extract_scalar(line, '$.res.statusCode') IN ('409', '410'))           AS stop_409_410,
       count_if(TRY_CAST(json_extract_scalar(line, '$.res.statusCode') AS integer) >= 500) AS s5xx,
       round(100.0 * count_if(json_extract_scalar(line, '$.res.statusCode') = '401'
                              OR TRY_CAST(json_extract_scalar(line, '$.res.statusCode') AS integer) >= 500) / count(*), 2) AS fail_pct
FROM app_logs
WHERE year = 2026 AND month = 11 AND day BETWEEN 29 AND 30
  AND json_extract_scalar(line, '$.msg') = 'request completed'
  AND json_extract_scalar(line, '$.req.url') = '/api/v1/rides/sessions/ping'
GROUP BY year, month, day, hour
ORDER BY year, month, day, hour
