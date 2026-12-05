-- A ride the driver did not pick themselves: who put them on it, and when their app said they saw it. Additive only.
-- (acked_at already means "the app received an offer", so the driver's answer gets its own column.)
ALTER TABLE ride_assignments
  ADD COLUMN assigned_by text CHECK (assigned_by IN ('ops', 'reservation')),
  ADD COLUMN driver_acknowledged_at timestamptz;

INSERT INTO system_config (key, value, value_type, description) VALUES
  ('assignment_unseen_alert_enabled', 'false', 'string',
   'When ''true'', ops are alerted if a driver has not answered a ride assigned to them within 2 minutes. Switch on only after the driver app release that can answer has rolled out.')
ON CONFLICT (key) DO NOTHING;
