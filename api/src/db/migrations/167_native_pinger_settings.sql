-- Native pinger (in-process Kotlin keep-alive) cohort switches, and the matching grace as a setting. Additive; every default keeps today's behaviour:
-- the pinger is off for everyone, and the grace stays at the old 60 s constant. Read live (cached ~30 s), edited in the admin config page.
INSERT INTO system_config (key, value, value_type, description) VALUES
  ('native_pinger_enabled', 'false', 'boolean',
   'Master switch for the native pinger. Off: no driver is given a ping token and any ping already in flight gets 410 NATIVE_DISABLED, so the app falls back to its normal path.'),
  ('native_pinger_min_version', '0.0.0', 'string',
   'Lowest driver app version (major.minor.patch) that may use the native pinger.'),
  ('native_pinger_percent', '0', 'integer',
   'Share of drivers (0-100) put on the native pinger, chosen by driver id so the same drivers stay in. 0 = nobody.'),
  ('native_pinger_brands_off', '', 'string',
   'Phone brands kept off the native pinger, lowercase, separated by commas (e.g. xiaomi,vivo). Empty = none.'),
  ('native_pinger_force_driver_ids', '', 'string',
   'Driver ids always on the native pinger (test phones), separated by commas. Still needs the master switch on. A driver also listed in the deny list stays off.'),
  ('native_pinger_deny_driver_ids', '', 'string',
   'Driver ids never on the native pinger, separated by commas. Wins over the percent rule and the force list.'),
  ('driver_match_grace_seconds', '60', 'integer',
   'Seconds after a driver is paused for silence during which they can still be matched and pushed a ride offer. 60-900.')
ON CONFLICT (key) DO NOTHING;
