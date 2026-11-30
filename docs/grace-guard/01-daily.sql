-- Grace guard, daily view: one row per day (India time) of how fast rides get a first accept and how many offers time out.
-- Use it for the 14-day BASELINE before raising driver_match_grace_seconds, and to watch after.
-- Read-only. Run with psql against a read replica or a snapshot, never from the app:
--   psql "$DATABASE_URL" -v win_start=2026-11-17 -v win_end=2026-12-01 -f 01-daily.sql
-- win_end is exclusive. Rides booked in advance (scheduled_for set) are left out: their request-to-accept time is the booking lead time, not dispatch.
--
-- first accept   the earliest assignment of the ride the driver answered with yes: responded_at set and status 'accepted', or 'cancelled' after
--                the yes (a driver cancel later). 'declined' and offers cancelled because another driver won (responded_at NULL) are not accepts.
-- offer timeout  an offer that ended 'expired', as a share of offers that got an answer or expired (accepted + declined + expired).
WITH first_accept AS (
  SELECT ride_id, min(responded_at) AS at
  FROM ride_assignments
  WHERE responded_at IS NOT NULL AND status IN ('accepted', 'cancelled')
  GROUP BY ride_id
),
rides_in AS (
  SELECT r.id, r.requested_at, (r.requested_at AT TIME ZONE 'Asia/Kolkata')::date AS day, fa.at AS first_accept_at
  FROM rides r
  LEFT JOIN first_accept fa ON fa.ride_id = r.id
  WHERE r.scheduled_for IS NULL
    AND r.requested_at >= :'win_start'::date AND r.requested_at < :'win_end'::date
),
offers AS (
  SELECT ri.day,
         count(*) FILTER (WHERE a.status = 'expired')                                              AS expired,
         count(*) FILTER (WHERE a.status = 'declined')                                             AS declined,
         count(*) FILTER (WHERE a.responded_at IS NOT NULL AND a.status IN ('accepted', 'cancelled')) AS accepted
  FROM rides_in ri
  JOIN ride_assignments a ON a.ride_id = ri.id
  GROUP BY ri.day
)
SELECT ri.day,
       count(*)                                                                          AS rides,
       count(ri.first_accept_at)                                                         AS rides_accepted,
       round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM ri.first_accept_at - ri.requested_at)))::numeric, 1) AS median_accept_s,
       coalesce(o.accepted, 0) + coalesce(o.declined, 0) + coalesce(o.expired, 0)        AS offers_answered_or_expired,
       coalesce(o.expired, 0)                                                            AS offers_expired,
       round(100.0 * coalesce(o.expired, 0) / nullif(coalesce(o.accepted, 0) + coalesce(o.declined, 0) + coalesce(o.expired, 0), 0), 1) AS timeout_pct
FROM rides_in ri
LEFT JOIN offers o ON o.day = ri.day
GROUP BY ri.day, o.accepted, o.declined, o.expired
ORDER BY ri.day;
