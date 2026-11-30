-- Driver-side proxy for the grace guard (Athena, workgroup ocar-prd-logs, database ocar_prd_logs; see docs/athena/native-pinger/README.md).
-- Question: of the ride offers that went to a driver the server had already paused for silence (a driver inside the grace window), how many did the
-- driver's app confirm receiving (`ride_offer_acked`: the app was open and its socket alive) and how many were pushed?
-- If after 14 days at the new grace value there is no window of 20 rides to judge by 01/02, and this acked share is below 20%, grace goes back to 60 s
-- (plan, "Grace (0a)"). A low share means the offers to silent drivers are going nowhere and the grace only delays the next driver.
-- A "silent-driver offer" = a `ride offer created` line for a driver whose latest `idle driver paused` line is at most grace_ms older, with no heartbeat,
-- location or ping request from that driver between the pause and the offer. Set grace_ms below to the current driver_match_grace_seconds x 1000.
-- Change the date range in all CTEs (pauses are read one day earlier than offers). Days are UTC.
WITH offers AS (
  SELECT json_extract_scalar(line, '$.driverId') AS driver_id, json_extract_scalar(line, '$.rideId') AS ride_id,
         CAST(json_extract_scalar(line, '$.time') AS bigint) AS t
  FROM app_logs
  WHERE year = 2026 AND month = 11 AND day BETWEEN 24 AND 30
    AND json_extract_scalar(line, '$.event') = 'ride_offer'
),
pauses AS (
  SELECT json_extract_scalar(line, '$.driverId') AS driver_id, CAST(json_extract_scalar(line, '$.time') AS bigint) AS t
  FROM app_logs
  WHERE year = 2026 AND month = 11 AND day BETWEEN 23 AND 30
    AND json_extract_scalar(line, '$.msg') = 'idle driver paused: no usable location'
),
reqs AS (
  SELECT json_extract_scalar(line, '$.actor_id') AS driver_id, CAST(json_extract_scalar(line, '$.time') AS bigint) AS t
  FROM app_logs
  WHERE year = 2026 AND month = 11 AND day BETWEEN 23 AND 30
    AND json_extract_scalar(line, '$.msg') = 'request completed'
    AND json_extract_scalar(line, '$.actor_role') = 'driver'
    AND regexp_like(json_extract_scalar(line, '$.req.url'), '^/api/v1/rides/sessions/(heartbeat|location|ping)$')
),
latest_pause AS (
  SELECT o.driver_id, o.ride_id, o.t AS offer_t, max(p.t) AS pause_t
  FROM offers o
  JOIN pauses p ON p.driver_id = o.driver_id AND p.t <= o.t AND p.t >= o.t - 300000  -- grace_ms: 300 s
  GROUP BY o.driver_id, o.ride_id, o.t
),
silent_offers AS (
  SELECT lp.driver_id, lp.ride_id, lp.offer_t
  FROM latest_pause lp
  LEFT JOIN reqs r ON r.driver_id = lp.driver_id AND r.t > lp.pause_t AND r.t < lp.offer_t
  GROUP BY lp.driver_id, lp.ride_id, lp.offer_t
  HAVING count(r.t) = 0
),
acked AS (
  SELECT DISTINCT json_extract_scalar(line, '$.driverId') AS driver_id, json_extract_scalar(line, '$.rideId') AS ride_id
  FROM app_logs
  WHERE year = 2026 AND month = 11 AND day BETWEEN 24 AND 30
    AND json_extract_scalar(line, '$.event') = 'ride_offer_acked'
),
pushed AS (
  SELECT DISTINCT json_extract_scalar(line, '$.driverId') AS driver_id, json_extract_scalar(line, '$.rideId') AS ride_id
  FROM app_logs
  WHERE year = 2026 AND month = 11 AND day BETWEEN 24 AND 30
    AND json_extract_scalar(line, '$.event') = 'ride_offer_pushed'
)
SELECT count(*)                                              AS silent_driver_offers,
       count_if(a.driver_id IS NOT NULL)                     AS acked,
       count_if(p.driver_id IS NOT NULL)                     AS pushed,
       round(100.0 * count_if(a.driver_id IS NOT NULL) / nullif(count(*), 0), 1) AS acked_pct
FROM silent_offers s
LEFT JOIN acked a  ON a.driver_id = s.driver_id AND a.ride_id = s.ride_id
LEFT JOIN pushed p ON p.driver_id = s.driver_id AND p.ride_id = s.ride_id
