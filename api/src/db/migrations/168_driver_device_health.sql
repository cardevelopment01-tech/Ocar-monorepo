-- What the driver app last told us about its phone and why it went quiet, one row per driver, updated in place. Admin-only reading
-- (driver detail page). Not a history: every report is also a log line (`driver health event`, `driver process exits`) kept 190 days in S3 and
-- queryable in Athena; this row keeps only the latest value of each field and the 10 most recent app exits, so it stays one small row per driver.
-- Only the primary key is indexed, so an update never touches an index and can be a heap-only update; fillfactor leaves room on the page for that.
-- Additive: nothing reads this table until the admin driver page and the diagnostics endpoint are deployed.
CREATE TABLE IF NOT EXISTS driver_device_health (
  driver_id          BIGINT PRIMARY KEY REFERENCES drivers(id) ON DELETE CASCADE,
  app_version        TEXT,
  brand              TEXT,
  model              TEXT,
  sdk                SMALLINT,
  total_mem_mb       INTEGER,
  battery_ignored    BOOLEAN,       -- battery optimisation switched off for Ocar (NULL = the phone did not say)
  standby_bucket     SMALLINT,      -- Android app standby bucket: 10 active, 20 working set, 30 frequent, 40 rare, 45 restricted, -1 unknown
  bg_restricted      BOOLEAN,       -- Android "restrict background" for Ocar
  avail_mem_mb       INTEGER,       -- free memory when the app last started
  snapshot_at        TIMESTAMPTZ,   -- when the three fields above were read
  last_issue         TEXT,          -- last tracking warning: permission, background_permission, services_off, not_running, no_signal
  last_issue_at      TIMESTAMPTZ,
  last_start_error   TEXT,          -- why the location service failed to start (at most 60 characters), when the app said
  pinger_stop_reason TEXT,          -- why the native pinger last stopped
  pinger_stopped_at  TIMESTAMPTZ,
  recent_exits       JSONB NOT NULL DEFAULT '[]'::jsonb,  -- [{at (ms), reason, importance}], newest first, at most 10
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
) WITH (fillfactor = 85);

DROP TRIGGER IF EXISTS driver_device_health_updated_at ON driver_device_health;
CREATE TRIGGER driver_device_health_updated_at
  BEFORE UPDATE ON driver_device_health
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
