-- The native ping route by hour and status code. Abort rule at 50%: more than 5% of cohort pings failing with 401 or 5xx on any day.
-- live_pings leaves out the answers that are expected and are not failures: 429 (the limiter, on purpose; the native side backs off) and
-- 409/410 (the server telling the pinger to stop after go-offline or a switch change). fail_pct = (401 + 5xx) / live_pings, so a wave of
-- expected stop answers cannot hide a real 401 or 5xx problem. All the counts are still shown. Hours and days are UTC.
SELECT year, month, day, hour,
       count(*)                                                                            AS pings,
       count_if(json_extract_scalar(line, '$.res.statusCode') NOT IN ('429', '409', '410')) AS live_pings,
       count_if(json_extract_scalar(line, '$.res.statusCode') = '200')                     AS ok_200,
       count_if(json_extract_scalar(line, '$.res.statusCode') = '401')                     AS s401,
       count_if(json_extract_scalar(line, '$.res.statusCode') = '429')                     AS s429,
       count_if(json_extract_scalar(line, '$.res.statusCode') IN ('409', '410'))           AS stop_409_410,
       count_if(TRY_CAST(json_extract_scalar(line, '$.res.statusCode') AS integer) >= 500) AS s5xx,
       round(100.0 * count_if(json_extract_scalar(line, '$.res.statusCode') = '401'
                              OR TRY_CAST(json_extract_scalar(line, '$.res.statusCode') AS integer) >= 500)
             / nullif(count_if(json_extract_scalar(line, '$.res.statusCode') NOT IN ('429', '409', '410')), 0), 2) AS fail_pct
FROM app_logs
WHERE year = 2026 AND month = 11 AND day BETWEEN 24 AND 30
  AND json_extract_scalar(line, '$.msg') = 'request completed'
  AND json_extract_scalar(line, '$.req.url') = '/api/v1/rides/sessions/ping'
GROUP BY year, month, day, hour
ORDER BY year, month, day, hour
