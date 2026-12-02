# Ops Runbook

How to operate the system. Production is the `prd` environment and staging is `stg`; both are built from `infra/terraform`. Read
`docs/INFRA_ENVIRONMENTS.md` first: it has the commands for each environment and the guard that stops a command pointed at the wrong one.
Architecture and rationale: `docs/TERRAFORM_INFRA_BRIEF.md`. Staging: `docs/STG_ENVIRONMENT.md`.

Prerequisites: the `aws` CLI with credentials for region `ap-south-1` (or the GitHub Actions OIDC role, see "Who can do what"), Terraform 1.9.0
or newer, the repository checked out, and `infra/terraform` as the working directory for infra commands.

## Deploy new API code

A merge to `main` does **not** deploy production. Production is released on purpose with `.github/workflows/deploy.yml`:

- **prd:** GitHub Actions > Deploy > Run workflow, branch `main`, environment `prd`. The workflow refuses any other branch, and refuses unless CI has
  passed on that exact commit (`CI has not passed on <sha>`: wait for CI to finish and run it again; nothing was built or deployed). The deploy job runs in
  the `prd` GitHub Environment, which has required reviewers and a deployment-branch policy (Settings > Environments > prd). It always deploys the commit it is run on.
- **stg:** a push to `develop` deploys automatically; Run workflow with environment `stg` does it by hand.
- A run builds and deploys only if the diff since the last successful deploy touches `api/`, `infra/alloy/`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`,
  `package.json` or `deploy.yml`. Otherwise the "Detect relevant changes" step skips the build.

The deploy is **blue/green**. Two Auto Scaling groups (`blue` and `green`) exist at all times: one serves traffic, the other sits at zero instances.
A run does this, in order:

1. Reads the live color from SSM `/ocar/prd/active-color`; the other color is the idle one.
2. Runs migrations against the shared database, using the new image on an instance of the live color. Traffic is unchanged.
3. Writes the new image tag to the idle color's own parameter, `/ocar/prd/<color>/image-tag`.
4. Scales the idle color up, waits for its targets to pass health checks, and checks the telemetry agent (Alloy) is healthy on it.
5. Smoke-tests the idle color through the load balancer with the header `X-Deploy-Preview: <color>`. No live traffic reaches it yet. If this fails the idle
   color is rolled back and nothing user-facing has changed.
6. Flips the load balancer's HTTPS listener (port 443) to the idle color. This is the one moment traffic moves.
7. Watches `HTTPCode_Target_5XX_Count` for 600 seconds, polling every 60 seconds. If the check fails the listener is flipped straight back.
8. After a clean watch, drains the old color's WebSockets gradually, then scales the old color down to zero.

Resource names (`prd` and `stg` use these; see `asg.tf` and `alb.tf`): Auto Scaling groups `ocar-prd-asg-blue` and `ocar-prd-asg-green`, target groups
`ocar-prd-api-tg-blue` and `ocar-prd-api-tg-green`, load balancer `ocar-prd-alb`.

Find which color is live:
```bash
aws ssm get-parameter --name /ocar/prd/active-color --query 'Parameter.Value' --output text
```

**A normal deploy needs no manual step.** Use the rest of this section only if the pipeline itself is broken.

**Manual rollback** (the automatic rollback did not fire, or you need to go back further than the previous deploy). This repeats what the workflow's own
"Flip the listener" and "Resume scaling" steps do:
```bash
ACTIVE=$(aws ssm get-parameter --name /ocar/prd/active-color --query 'Parameter.Value' --output text)
if [ "$ACTIVE" = "blue" ]; then IDLE="green"; else IDLE="blue"; fi
IDLE_ASG="ocar-prd-asg-$IDLE"; IDLE_TG="ocar-prd-api-tg-$IDLE"; OLD_ASG="ocar-prd-asg-$ACTIVE"
echo "Rolling back: $ACTIVE (currently live) -> $IDLE"

# Bring the target color back up if it had been scaled to 0 (harmless if it is still at 1)
aws autoscaling update-auto-scaling-group --auto-scaling-group-name "$IDLE_ASG" --min-size 1 --desired-capacity 1

# Wait until it is healthy before flipping: repeat this until the targets show "healthy"
IDLE_TG_ARN=$(aws elbv2 describe-target-groups --names "$IDLE_TG" --query 'TargetGroups[0].TargetGroupArn' --output text)
aws elbv2 describe-target-health --target-group-arn "$IDLE_TG_ARN"

# Flip the listener
LISTENER_ARN=$(aws elbv2 describe-listeners --load-balancer-arn \
  "$(aws elbv2 describe-load-balancers --names ocar-prd-alb --query 'LoadBalancers[0].LoadBalancerArn' --output text)" \
  --query "Listeners[?Port==\`443\`].ListenerArn | [0]" --output text)
aws elbv2 modify-listener --listener-arn "$LISTENER_ARN" --default-actions "Type=forward,TargetGroupArn=$IDLE_TG_ARN"
aws ssm put-parameter --name /ocar/prd/active-color --type String --value "$IDLE" --overwrite

# Restore the minimum on the color that is now live, drop it on the one going idle
aws autoscaling update-auto-scaling-group --auto-scaling-group-name "$IDLE_ASG" --min-size 1
aws autoscaling resume-processes --auto-scaling-group-name "$IDLE_ASG" --scaling-processes AlarmNotification
aws autoscaling update-auto-scaling-group --auto-scaling-group-name "$OLD_ASG" --min-size 0
aws autoscaling suspend-processes --auto-scaling-group-name "$OLD_ASG" --scaling-processes AlarmNotification
```
Migrations are forward-only: rolling back the color does **not** undo a migration. If a bad migration is the actual problem, fix it forward with a new
migration file.

## Diagnose a failed blue/green deploy

Failure modes seen in practice, and what to check.

- **The run fails at "Detect relevant changes" with `CI has not passed on <sha>`.** CI on that commit is still running or failed. Nothing was built or deployed.
  Wait for CI to finish, then run Deploy again.
- **`AccessDenied` on `elasticloadbalancing:Describe*` in the deploy log.** The ELB `Describe*` actions (`DescribeTargetHealth`, `DescribeTargetGroups`,
  `DescribeListeners`, `DescribeLoadBalancers`) do not support resource-level permissions; they need `Resource: "*"`. If someone narrowed them to one ARN in
  `aws_iam_role_policy.github_actions_deploy` (`infra/terraform/github-oidc.tf`), every poll fails and the deploy times out. Restore `"*"`.
- **The live color drops to 0 instances with no deploy running.** The live color's minimum (`min_size = 1`) is set at run time by `deploy.yml`, not by
  Terraform: `asg.tf` lists `min_size`, `desired_capacity` and `suspended_processes` under `lifecycle.ignore_changes`. If one of them is removed from that
  list, the next unrelated `terraform apply` resets it and the scaling policy can scale the live color to zero. Check:
  `aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names ocar-prd-asg-blue ocar-prd-asg-green --query 'AutoScalingGroups[].{Name:AutoScalingGroupName,Min:MinSize,Desired:DesiredCapacity}'`.
  The color named by `/ocar/prd/active-color` must show `Min: 1`.
- **A `terraform plan` wants to destroy and recreate an Auto Scaling group, target group, launch template or scaling policy.** Their names are immutable, so
  the naming changed. Do not apply. `local.legacy_names` in `iam.tf` selects the naming; it must be false for `prd` and `stg`.
- **An `apply` (for example an AMI bump) wants to clear a color's `suspended_processes`.** `deploy.yml` keeps `AlarmNotification` suspended on the idle
  color at run time. Same cause as the `min_size` case: `suspended_processes` was removed from `ignore_changes`.
- **Grafana dashboards are empty or stale ("Live Instances" shows 0) while `/health` and the load balancer are fine.** On a live instance, through
  `aws ssm send-command` (no SSH), run `docker logs ocar_alloy --tail 100` and look for repeated `429 Too Many Requests`, `err-mimir-max-active-series`
  or `err-mimir-tenant-max-ingestion-rate`. The cause is Grafana Cloud's cap of 15,000 active series: every new server brings its own series, and servers
  that were just replaced stay active for about 20 minutes, so a burst of deploys or scale-outs can push the total over the cap and every write is rejected.
  What is in place: `config.alloy` filters `node_exporter` (`prometheus.relabel "node"`) and trims the API latency histogram (`prometheus.relabel "api"`),
  Postgres metrics go to S3 only, and every scrape is also written unfiltered to S3 under
  `metrics/<api|node|postgres|cadvisor|alloy>/year=/month=/day=/hour=/` (OTLP JSON, gzip, 90-day expiry, `s3-logs-archive.tf`), so a Grafana blackout loses
  nothing. Measure usage with `grafanacloud_instance_active_series` (datasource `grafanacloud-usage`) and `count by (host) ({__name__=~".+"})`. Measured on
  2026-10-18: 444 active series in total, 3% of the cap. A server costs about 283 fixed series plus about 5.6 per route, method and status combination it has
  served. Changing `config.alloy` needs a `terraform apply` (its SSM copy has an 8 KB cap) and then a deploy; running servers keep the old config until replaced.

## Scale capacity (more/fewer instances)

Within the existing 1–4 range, nothing to do for whichever color is
currently active — its target-tracking policy
(`aws_autoscaling_policy.request_count_tracking` in `asg.tf`, one per
color) already adds/removes instances on `ALBRequestCountPerTarget`
between 1 and 4. The **minimum is 1** (set on 2026-10-18: one server
while traffic is small, to be raised as it grows). It is enforced by
`min_size`, which is runtime-managed by `deploy.yml` on whichever color is
active — see "Diagnose a failed blue/green deploy" above if you ever see it
drop to 0 unexpectedly. Trade-off, from the 2026-10-17 load tests: with one
server there is no redundancy and a sudden jump in load has nothing to share
it for the 5 minutes the autoscaler needs (p95 reached 2 s for a minute, no
errors). Moving the minimum to 2 across two Availability Zones removes most
of that and costs one more `t3.medium`.

How a color scales out (one policy on each color's ASG, `asg.tf`, `request_count_tracking`; the name is historical):

- **Average CPU only.** Target tracking on `ASGAverageCPUUtilization`, target `asg_cpu_target_percent` (prd 19, stg 20). There is
  no request-based rule in any environment: a request-count or request-burst rule can add servers while the CPU is idle
  (a freshly started server tripped one in stg on 2026-10-30). AWS manages the alarms of a target tracking policy and they
  cannot be tuned. Scale-in (after about 15 quiet minutes) is done by this policy too.
- **Metric resolution:** prd has detailed monitoring on (1-minute CPU); stg does not (5-minute CPU), so stg reacts more slowly.
- **Cold start:** a server that has just booted (image pull, migrations) can lift average CPU above the target and make the group
  add one more server; it scales back in by itself.
- **Idle color:** has no targets; `deploy.yml` suspends `AlarmNotification` on it, which also silences its CPU alarm until the cutover.
- **Test it:** `k6 run` a load against the API and watch
  `aws autoscaling describe-scaling-activities --auto-scaling-group-name <active asg> --max-items 3`; the launch cause names the
  `TargetTracking-...-AlarmHigh` alarm.

To change the range itself (e.g. raise `max_size` past 4, change the
redundancy floor, or raise the `t3.medium` baseline), edit
`infra/terraform/asg.tf` (`min_size` / `desired_capacity` / `max_size` —
both colors' `for_each`-generated resources share the same expressions,
you're editing the formula, not a per-color value) or `instance_type` in
`variables.tf`, then:
```bash
pnpm infra:prd:init   # only needed once per terminal session / after switching envs
pnpm infra:prd:plan   # review the diff
pnpm infra:prd:apply  # re-checks the plan file, then asks you to type `apply prd`
```
(Staging has the same commands as `infra:stg:*`; see `docs/STG_ENVIRONMENT.md`. The old `prod` stack no longer exists.)
Opening a PR that touches `infra/**` also gets you the same plan for free as
a PR comment (`.github/workflows/terraform-plan.yml`) before you apply
locally.

## Graceful socket drain (deploys and scale-in)

When a server is removed, the load balancer keeps its WebSockets open until the deregistration delay (300 s) ends and
then closes ALL of them in the same instant, so every user on that server reconnects together (measured 2026-10: about
720 new connections in one minute against a normal 20-30). Draining closes them one by one, in random order, over
`SOCKET_DRAIN_SECONDS` (default 90) before that cut-off; each client reconnects by itself and recovers its session.

- **Deploys:** the step "Drain the old color's sockets gradually before scaling it down" in `deploy.yml` sends `SIGUSR2`
  to `ocar_api` on every old-color instance after a clean bake, then waits `DRAIN_SECONDS + 15` s before the scale-down.
  `DRAIN_SECONDS` there must match `SOCKET_DRAIN_SECONDS` (`api/src/config/index.ts`), and stay well under 300. The step is
  best effort (`continue-on-error`): if it cannot run, the scale-down behaves exactly as before.
- **Autoscaler scale-in and any other termination:** in production the API watches its instance's Auto Scaling target
  lifecycle state (IMDSv2, `api/src/websocket/termination-watcher.ts`) and starts the same drain when it becomes
  `Terminated`. AWS does not document whether that happens before or after the load balancer starts draining, so the
  API logs the moment it sees it (`instance target lifecycle state`). **Measured in production on 2026-10-18** (three
  autoscaler scale-ins after a load test): the state became `Terminated` and the watcher saw it 11 to 14 seconds after
  the scaling activity started, and the load balancer's drain finished 5.7 minutes after that, so the drain starts at the
  beginning of the 300 s window with the whole window available. Those three servers had no sockets connected, so the
  drain logged `total: 0`; a drain of live sockets on a real scale-in is not yet observed (read `socket drain started` /
  `socket drain finished` in the logs). The `SIGTERM` log line (`shutting down gracefully`) comes at the end of the load
  balancer's drain, about 5 minutes later. Turn the watcher off with `DRAIN_ON_TERMINATION=false` in SSM `/ocar/prd/api-env`.
- **How a socket is closed matters:** `socket.conn.close()` (the transport) makes the client reconnect by itself and
  recover; `socket.disconnect(true)` makes it report "io server disconnect" and NOT reconnect. A draining server also must
  not refuse connections from a middleware (a refused client does not retry), so a late arrival is accepted and closed.
- **Manual drain of one server:** `docker kill --signal=SIGUSR2 ocar_api` on the instance (through SSM). Look for
  `socket drain started` and `socket drain finished` in `docker logs ocar_api`.
- **Not covered:** `docker stop`/`SIGTERM` (an instance shutting down) still closes every socket at once within 10 s.

## Database connection budget

The database is `db.t4g.medium` (Multi-AZ). RDS sets `max_connections` = instance memory / 9,531,392; read the live value with `SHOW max_connections;`.
The figures below were measured on the earlier `db.t4g.small`, where it was **181** with 3 reserved for the superuser, about **178 usable**; they are conservative for the
larger instance. Redo the sums with the live value before raising any cap. Every API server opens up to three pools:
`DATABASE_POOL_MAX` (requests) + `WORKER_POOL_MAX` (background jobs) + `ANALYTICS_POOL_MAX` (reports), plus one
connection for its Postgres exporter. A deployment runs the old and the new colour together (up to 4 + 4 = 8 servers).

- **Values in use** (SSM `/ocar/prd/api-env`; the code defaults are 15 + 10 + 4): 8 + 6 + 2 = 16 per server (the defaults would be 29 per server, 232 for
  8 servers, over the limit). 8 servers x 16 = 128, plus 8 exporters and 1 migration = about 137, 77% of 178.
- **Rule:** servers at the same time x (sum of the three caps + 1) + about 5 must stay under 80% of 178 (about 142).
  Raise a cap, or the maximum fleet size, only with that sum redone. Pools fill lazily and idle connections close
  after 30 s, so the real count follows load: the highest seen in the 2026-10-17 tests was 43 with 6 servers.
- **Watch:** dashboard panels "Database connections by pool" and "Waiting for a database connection"; Grafana alerts
  "Database connections high" (over 100 for 5 min), "Background job pool waiting" and "pg.Pool exhaustion".
  A pool that waits over 5 s errors, so sustained waiting means its cap is too low for the load.
- **Change a value:** edit the three keys in SSM `/ocar/prd/api-env`; servers read it when they boot, so it takes
  effect on the next deployment (or any server the autoscaler starts).
- **RDS Proxy** was considered and declined on 2026-10-18 (new cost and failure point; the session advisory lock in
  the report refresh and the connect-time statement timeout would pin connections). Revisit it if the fleet grows past
  4 servers per colour or pool waits show up under real load.

## Make any other infra change

Same flow as above (`init` → `plan` → a deliberate, approved manual `apply`) for anything in
`infra/terraform/*.tf` — security groups, ALB listener rules, IAM, etc.
Always read the plan output before applying; nothing here auto-applies on
merge (only `terraform-plan.yml`'s PR-comment plan runs in CI — actual
`apply` is a deliberate local/manual step, by design, since AWS changes
aren't cheaply reversible the way an app deploy is).

## Check health / logs / metrics

- `GET https://api.ocarindia.com/health` — same check the ALB target
  group and deploy pipeline use.
- Grafana Cloud (Loki/Mimir/Tempo, shipped by the Alloy agent on each
  instance) — logs, `pg_pool_connections`, `http_request_duration_seconds`,
  `bullmq_queue_job_counts`, per-container CPU/memory (cAdvisor row on the
  `ocar-overview` dashboard), BullMQ queue depth.
- AWS Console → EC2 → Auto Scaling Groups → `ocar-prd-asg-blue` (blue) or
  `ocar-prd-asg-green` (green) for instance count/health, or
  `aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names
  ocar-prd-asg-blue ocar-prd-asg-green`. Check `/ocar/prd/active-color`
  (SSM) first if you only care about the one actually serving traffic.
- The `Color` tag (`blue`/`green`) on every ASG/instance/target-group lets
  Grafana dashboards split metrics by color during a deploy.

## Archived logs (S3 + Athena)

The `ocar_api` container's Pino lines are copied by Alloy to
`s3://ocar-prd-logs-archive/logs/year=…/month=…/day=…/hour=…/` (UTC, gzip,
5-minute batches, deleted after 190 days). Loki stays the live-debugging path.
Metrics are archived to S3 as well (prefix `metrics/`, 90-day expiry) and also live in Grafana Cloud
(13 months on Pro; query via its Prometheus API).

- **Query:** Athena console → workgroup `ocar-prd-logs`, database
  `ocar_prd_logs`, table `app_logs` (one `line` column = raw JSON). Saved
  queries `app-logs-errors-today` / `app-logs-by-request-id`. **Always filter
  `year`/`month`/`day`**; the workgroup cancels queries scanning >10 GB.
  Access: attach the `logs_archive_reader_policy_arn` Terraform output to the
  person's IAM user/role.
- **Roll out a config change:** `terraform apply` updates the IAM role and the
  SSM `alloy-config`/`docker-compose-prod` copies, but running instances only
  read them at boot. Infra-only merges don't trigger a deploy, so after the
  apply run **Actions → Deploy → Run workflow** to roll a fresh color.
- **Verify after a deploy:** objects appear in the bucket within ~10 min;
  `docker logs ocar_alloy` shows no awss3/`stability` errors; the Athena
  "errors today" query returns rows.
- **If it breaks:** archiving failure never affects Loki or the API. A scrape
  over its `sample_limit` shows as `up == 0` for that job.
- **Alloy health:** the `ocar_alloy` container has a healthcheck on `/-/ready`
  (`docker ps` shows `healthy`). `deploy.yml` blocks cutover and rolls the
  idle color back if it isn't healthy. Grafana alerts (folder "Ocar Alerts",
  group `ocar-alloy-pipeline`): heartbeat lost, config load failed, unhealthy
  components, S3 archive failing, remote_write failing. Those alerts need
  `terraform apply` in `infra/terraform/observability/` (separate state).
- **Runtime health alerts** (group `ocar-runtime-health`, `alerts-runtime.tf`; they read
  series already shipped, so they add no active series): API p95 latency over 500 ms
  (warning) / 2 s (critical), 5xx over 2% on any route, an API server down, Node.js event
  loop p99 lag over 250 ms, host CPU over 85% for 10 m, host memory over 90%, a container
  OOM kill, requests per server per minute over 1,500 for 10 m (scale-out lagging or at the
  maximum size), queue backlog over 200 waiting jobs. "File descriptor exhaustion" watches
  the API process (`process_open_fds / process_max_fds`, over 80%), not the host-wide
  kernel maximum, which these servers report as effectively unlimited. "Active series
  usage" warns at 70% (early) and 85% of the 15,000 cap.

## Native pinger (driver app keep-alive)

A small Kotlin keep-alive inside the driver app's location service that tells the server the driver is still there, so Android putting the app to
sleep does not pause the driver. Design: `docs/superpowers/specs/2026-11-30-native-driver-tracking-design.md`. Queries to read the rollout:
`docs/athena/native-pinger/` (its README says how to read them). **Everything is off by default**: with the switch off the app behaves exactly as before.

Settings: Admin → Config → System Config → Drivers. A change to any of them takes effect at once (the cache is cleared on save).

| Setting (title) | Key | Default | What it does |
|---|---|---|---|
| Native pinger | `native_pinger_enabled` | off | Master switch. Off = nobody is on it, and anyone who was gets `410 NATIVE_DISABLED` on their next ping and falls back |
| Native pinger share of drivers | `native_pinger_percent` | 0 | 0 to 100, always the same drivers (by driver id) |
| Native pinger minimum app version | `native_pinger_min_version` | 0.0.0 | Lowest driver app version allowed |
| Phone brands kept off it | `native_pinger_brands_off` | empty | Lowercase, comma separated, e.g. `xiaomi,vivo` |
| Drivers always on it (test phones) | `native_pinger_force_driver_ids` | empty | Driver ids, comma separated. Still needs the master switch on |
| Drivers never on it | `native_pinger_deny_driver_ids` | empty | Driver ids. Wins over everything |
| Keep matching a silent driver for | `driver_match_grace_seconds` | 60 | See "Grace guard" below. Allowed 60 to 900 |

Who is in: master switch off = nobody. Otherwise "never" list beats "always" list, which beats the version, brand and share rules (share = driver id mod 100
is below the percentage).

### Enable it on your own phone first
1. The server with migration 167 is deployed, and your phone runs a driver build that contains the `ocar-tracking` module at or above the minimum version.
2. Set: Native pinger **on**, share **0**, "Drivers always on it" **your driver id**. Nobody else is affected.
3. Go online in the app. Within a minute the logs show `ping token minted` (your `driverId`) and then `driver ping accepted` with `writer: native`
   about every 30 seconds (one per location fix; on a real realme phone over 30 minutes the average gap was 35 s and the longest 52 s). In Athena, `06-daily-watch.sql` counts them as `tokens_minted` and `native_pings`; to see one, search `app_logs` for your driver id and
   `msg = 'driver ping accepted'` (filter year/month/day).
4. Healthy means the native side reports `running` true, `healthy` true, `lastSuccessAgeS` between 0 and 60 and `lastErrorCode` null. There is no screen for this:
   you can only read it from a debug build. The server log line in step 3 is the proof that matters.
5. Lock the phone for 30 minutes and look again: the pings should keep arriving and you should not be paused. Then swipe the app from recents and see what happens
   (this is the test that decides whether it works on that phone; write down the brand and Android version).
6. To turn it off: switch **off** (everyone falls back within one ping) or add your id to "Drivers never on it".

### Ping error codes
`POST /api/v1/rides/sessions/ping` answers with `application/problem+json`: `type`, `title`, `status`, `code`, `request_id`, and `retry_after` on a 429. The
`X-Request-Id` header carries the same id. Look the id up with the Athena named query `app-logs-by-request-id`. The codes never change (tested in
`api/tests/unit/rides/ping-codes.test.ts`).

| Code | Status | Meaning | What the app does | You do |
|---|---|---|---|---|
| `AUTH_TOKEN_EXPIRED` | 401 | The 24 h ping token ran out | Asks the JS side for a new one once, keeps going when it arrives | Nothing, unless it repeats; then check `/sessions/current` is returning `ping_token` |
| `AUTH_TOKEN_INVALID` | 401 | Token is not a valid ping token (wrong signature, wrong audience, or a normal login token) | Stops (`TOKEN_INVALID`); the normal path keeps sending | A burst after a JWT secret rotation is expected: drivers get a new token the next time they go online or the app resyncs |
| `AUTH_SESSION_REPLACED` | 401 | The driver went online on another phone | Stops | Nothing |
| `DRIVER_BANNED` | 403 | Account banned or suspended | Stops | Nothing |
| `SESSION_ENDED` | 409 | The online session ended (went offline) | Stops | Nothing |
| `NATIVE_DISABLED` | 410 | Switch off, or this driver is no longer in the cohort | Stops; the normal path takes over | Nothing; this is how a rollback reaches phones |
| `VALIDATION_ERROR` | 422 | Bad body or coordinates | Drops that one ping | Many of them is an app bug: find the build from the `app_version` on the request line |
| `RATE_LIMIT_EXCEEDED` | 429 | More than 12 pings a minute for this driver | Waits `retry_after` seconds and retries; not counted as unhealthy | A lot of them means a loop in the app |
| `INTERNAL_ERROR` | 5xx | Server error (or no network) | Retries after 3 s, doubling to 30 s with random spread; gives up after 10 minutes of failures in a row (`BACKOFF_TIMEOUT`) and the normal path takes over | See below |

The other reasons a pinger stops by itself: `FGS_DEAD` (the app's location service is gone, so the pinger would be running without protection) and `INIT_ERROR`.
The app reports why it stopped as a `driver health event` log line with `event.type` `pinger_stopped`; search `app_logs` for it.

### Unhealthy pinger loop
Check each morning while it rolls out:
1. Run `05-ping-status-by-hour.sql`. `fail_pct` is 401 plus 5xx over live pings (429 and 409/410 are left out as expected answers).
2. Run `06-daily-watch.sql`. Pauses per day should not rise in the days after a step up.
3. If `fail_pct` is above 5% on any day at 50% or higher, or three or more drivers show ten failed pings in a row (at 10%): **stop the rollout**. Set "Native pinger share of
   drivers" to 0 (everyone but the "always" list falls back within one ping), or switch **off** to stop all of it. Then find the cause from the code
   column: a spike of `AUTH_TOKEN_INVALID` points at a token problem, 5xx at the server.
4. Nothing is lost by stopping: the app's normal path starts sending again whenever the native side is not healthy, so a driver is covered either way.
5. Write the day, the cause and the code in the rollout note. Restart at the same step only after the cause is fixed.

### Grace guard (`driver_match_grace_seconds`)
After a driver is paused for silence they can still be offered rides for this many seconds. Raising it covers short silences but can send offers to a phone
that will not answer, so accept times can get worse. First set "Pause a silent driver after" (`driver_idle_pause_seconds`) to 300 s, which is a separate setting.
- Baseline: run `docs/grace-guard/01-daily.sql` over the 14 days before raising anything and put the output in the rollout note. After the change, `02-compare-windows.sql` gives the verdict (`ROLL BACK`, `OK` or `NOT ENOUGH RIDES`). Both are read-only psql queries: run them on a replica or snapshot, not the live database, and only with the owner's OK. `03-proxy-offers-to-silent-drivers.sql` (Athena) is the fallback when no window has 20 rides.
- Go 60 → 300 with live drivers first. Go to 600 only after 14 days at 300 without tripping the guard.
- Trip rule: in any window of at least 20 rides, if accept time is worse by more than 20% or offer timeouts are up by more than 10 points, set it back to 60.
- If after 14 days there is no window of 20 rides to judge and the driver-side proxy is below 20%, set it back to 60.

### Worked example: one driver, one ping
The app starts the pinger once background tracking is up and the driver has a ping token; JS then calls `updateToken` with each fresh token and `stop` when the driver
goes offline or logs out. A location ping (the token is the Bearer token; it is not a normal login token):
```
POST https://api.ocarindia.com/api/v1/rides/sessions/ping
Authorization: Bearer <ping token>
{"kind":"location","lat":20.2961,"lng":85.8245,"recordedAt":"2026-12-01T09:00:00.000Z"}

200  {"success":true}                      X-Request-Id: 7c1f…
```
While the driver has a ride, a location ping is treated as a heartbeat only (the ride trail stays on the normal path). A few minutes later the driver goes offline
and the next ping gets:
```
409  application/problem+json
{"type":"https://ocar.in/problems/session-ended","title":"The online session has ended","status":409,"code":"SESSION_ENDED","request_id":"b94e…"}
```
The pinger stops itself with reason `SESSION_ENDED`. In the logs the 200 is `driver ping accepted` (with `kind`, `writer`) and both are `request completed` lines for
`/api/v1/rides/sessions/ping` with their `res.statusCode`.

## A driver or rider says "I never got the OTP"

SMS goes out through BulkSMSPlans (`api/src/providers/sms.provider.ts`). A send is "sent" in our data as soon as the vendor accepts it, so
a message the vendor accepted but an operator or DLT filter dropped still looks sent. What we keep, per send:

- `notification_logs.provider_response` holds the vendor's reply (code, message and any message id), with anything that echoes the SMS text removed so an OTP is never stored.
  `failure_reason` holds the vendor's message or "SMS provider returned a non-JSON reply (HTTP n)" for a failed send.
- One log line per send: `event: "sms.sent"` (accepted) or `"sms.rejected"`, with `phone_tail` (last 4 digits), `template_id`, `http_status`, and the vendor's fields under `provider`.
  Query them in Athena (`app_logs`, filter `year/month/day` first): `json_extract_scalar(line,'$.event') IN ('sms.sent','sms.rejected')`.

To tell "we never sent it" from "sent, not delivered": find the request (`auth.otp.request`, `phone_tail`), then the `sms.sent` line a moment later, then take the vendor's
message id from it to the BulkSMSPlans delivery report. No `sms.sent` line and a `notifications job failed` or `sms.rejected` line means we failed (balance, bad template, vendor down).
`sms.sent` present and nothing on the phone means delivery: check the vendor's delivery report, the DLT template (`BULKSMSPLANS_OTP_TEMPLATE_ID`) and sender ID approval, balance, and the phone's operator.

## Dispatch desk: advance bookings and rides waiting on a driver

Admin → Dispatch (`/dispatch`, roles super/ops/support; only super and ops can assign). It is the one place that lists rides needing a person's attention; the Rides page only links to it.

- **Scheduled** lane: advance bookings (`status = scheduled`), soonest pickup first. Each is dispatched automatically at pickup minus its buffer (15 min); the sweep (`sweep_scheduled_rides`) is the safety net.
- **Needs a driver** lane: rides in `requested` for more than 90 s after they should have been dispatched, and `no_drivers` rides from the last 24 h.
- **Overdue to dispatch** (tile): a scheduled ride whose dispatch time passed 5+ minutes ago and is still `scheduled`: the sweep missed it. Check the `scheduler` worker is running (Grafana, BullMQ queue counts) before assigning by hand.
- **Assigning**: "Ask the driver" sends a request (30 s to accept; if declined or unanswered the ride returns to open dispatch). "Book directly" books at once and, if the driver's app shows no activity in 4 minutes, releases the ride and re-broadcasts it. Assigning an advance booking **early is not a reservation**: it opens the ride for dispatch immediately and the driver must be online now, so leave far-off rides to automatic dispatch.
- Cost at scale: every list and count is an index-backed set over a rare status (`rides_scheduled_idx`, `rides_active_idx`, `rides_no_drivers_idx`), paged before any join. The driver list asks for online drivers only unless a name or phone is searched.

### Advance booking lifecycle (what the rider and ops see)

- **Rider messages** (push and in-app): booked (with when driver search starts), a 24 h and a 1 h reminder (one slot, the later replaces the earlier), pickup time changed, "still finding your driver", "no driver found (not charged)". Reminders ride the same 60 s `sweep_scheduled_rides`; each is claimed with an `UPDATE ... WHERE reminder_*_sent_at IS NULL`, so it cannot repeat. A booking made inside a reminder window gets only its confirmation.
- **No driver at dispatch**: the ride is no longer closed 15 minutes before pickup. It searches again in fresh sets of rounds (90 s apart) until **pickup plus the grace** (Policy tab, default 10 min). The rider is told once, and every admin is alerted once on the first miss ("Scheduled ride has no driver yet"): assign from the Dispatch desk. While searching, `ride_advance_meta.search_until` is set so the stale-ride sweep and the dispatch watchdog leave the ride alone; after the window they close it as before and the rider is told.
- **Changing the time**: the rider can move a still-`scheduled` ride (limit per booking in Policy, default 3; free until driver search starts). Support can change it any time from the Dispatch panel (reason required, no limit). It moves the BullMQ dispatch job (`changeDelay`) and resets reminders; if the queue is down the sweep dispatches from `scheduled_for` anyway.
- **Cancelling for a rider** (Dispatch panel, ops/super): only rides with no driver yet (`scheduled`, `requested`, `no_drivers`). Free, the offer is given back, the rider is told. A ride a driver already accepted is not cancellable here.
- **Late-cancel fee** (Policy tab, super admin, off by default): applies only to an advance booking the rider cancels after a driver accepted and inside the window before pickup. Percent of the fare up to a cap, or a flat amount; never more than the fare; charged to the rider's wallet all-or-nothing like the existing fee (recorded as owed if the wallet cannot cover it), and the driver gets their usual share. After the driver arrives the rate card's cancellation fee applies as before. The rider sees the exact amount before confirming (`GET /rides/:id/cancel-preview`). Every policy change needs a reason and is audit-logged.
- **Metrics**: `advance_booking_events_total{event}` (booked, rescheduled, dispatched, search_retry, no_drivers, late_fee_charged, admin_cancelled, reminder_24h, reminder_1h). Fulfilment rate is `dispatched` against `no_drivers`; a rising `search_retry` means supply is thin at dispatch time.

## Reports: digest did not arrive / Reports slow

Alert: **Admin daily digest not sent** (Grafana, `admin_digest_runs_total{result="sent"}`). The digest runs
at 09:00 IST from the API's scheduler queue and sends yesterday's numbers (5 KPIs to super/finance admins, 3 to ops).

1. `admin_digest_runs_total` by `result`: `failed` rising = a send or dedupe-key Redis error (check API logs for
   `admin digest send failed` / `admin digest dedupe check failed`); `skipped_duplicate` only = it already sent today.
2. Scheduler registered? `bullmq_queue_job_counts{queue="scheduler"}` and the log line `scheduler worker started`.
   The schedule is one `upsertJobScheduler('admin-daily-digest')` (09:00 `Asia/Kolkata`), safe to re-run on any instance.
3. Resend a day manually: delete the Redis keys `admin-digest:<YYYY-MM-DD>:finance` and `:ops` (set only after a
   successful send, TTL 48h); the next scheduler tick resends. Never delete them to "test" on a normal day: admins get a duplicate.

Reports slow or erroring: `pg_analytics_pool_connections{state="waiting"}` (dedicated pool, max `ANALYTICS_POOL_MAX`=4,
isolated from ride/payment traffic); `analytics_cache_requests_total{result="bypass"}` means Redis is unreachable
(Reports still works, just uncached). Ranges are capped at 366 days and answered from `idx_rides_requested_at` /
`idx_rides_completed_at_completed`. CSV exports are audited (`admin_audit_log.action = 'analytics_export'`).

Deploy-day note: Overview "revenue today" and completed count moved from `payments.created_at` / `requested_at` to the
ride `completed_at` clock (shared definitions in `api/src/modules/analytics/kpi-definitions.ts`), so rides that cross
midnight IST land on their completion day; expect a one-time shift versus yesterday's numbers.

## Releases and rollbacks (API + web + mobile)

**Order of a release:** merge to `main` (CI runs) -> run `Deploy` for `prd` by hand (API: migrations, blue/green, 10-minute
watch, automatic flip-back) -> when that Deploy run completes, `Deploy Web (Vercel)` runs for the three web apps. The web workflow deploys
production only if CI passed and the API deploy neither failed nor rolled back (`gate` job, `.github/scripts/web_release.py gate`),
so a site never ships against a backend that was rolled back. Pull requests get preview deployments only.
A manual run (Actions > Deploy Web (Vercel) > Run workflow, on `main`) deploys production without
the gate: use it only when you know the API is healthy.

**What rolls back automatically**
- API: failed health/smoke test (nothing user-facing changed) or 5xx during the bake -> traffic flips back to the old color.
- Web: after a production deploy the workflow promotes it, waits until it is the live production
  deployment, then checks the live domain (pages load, no baked `[SENSITIVE]` placeholder, prod API
  address present, `/health` ok). On failure it runs `vercel rollback <previous deployment>` (Pro
  plan: any earlier production deployment) and the job fails. After a rollback Vercel stops
  auto-assigning domains to new deployments; the next production deploy runs `vercel promote`, which
  re-enables it. Manual rollback: Vercel dashboard > project > Deployments > Instant Rollback.
- Mobile apps: nothing rolls back (installed builds stay in use). The API must therefore stay
  compatible with old app versions; `mobile_payments_enabled` is the kill switch for in-app payments.

**What does NOT roll back: the database.** Migrations run before the traffic flip and are never
undone, so after a flip-back the old API runs against the new schema. Rules (expand/contract):
1. Ship additive changes first (new nullable column / new table / new index / new endpoint). Old code must keep working with them.
2. Never drop, rename or change the type of something the previous release still reads or writes in the same release as the code change. Remove it in a later release, after the bake window and after old app versions are retired.
3. Backfills run as separate jobs, not inside the release migration.
4. New endpoints and response fields are additive; do not change or remove existing ones while old web/mobile builds exist.

**Enforced in CI.** The `Migration safety` job (pull requests, `.github/scripts/migration_check.py`)
fails a PR that edits, renames or deletes an existing migration (the runner skips files it already ran,
so such an edit never reaches existing databases), reuses a migration number, or adds a statement that
breaks the previous release: DROP TABLE/COLUMN/TYPE, RENAME, ALTER COLUMN TYPE, SET NOT NULL, ADD COLUMN
NOT NULL without DEFAULT, TRUNCATE, DELETE/UPDATE without WHERE, UPDATE cities.boundary, UPDATE rate_cards.
A reviewed exception goes in the file, with a reason on the same line:
`-- migration-check: allow drop-column no reader since release 2026-09, backfill done in 104`.

**API smoke test before the traffic flip** (`.github/scripts/api_smoke.py`, run by the Deploy workflow
against the idle color): health (db + redis), a public read, request validation, auth middleware on
wallet/rides/admin, and the PayU money routes (SDK signer + confirm, return redirect, webhook ack). Ten
harmless calls; any failure rolls the idle color back with nothing user-facing changed. Add a check there
when you add a route whose absence would be a silent outage.

**If a production deploy fails at "Detect relevant changes"** with `CI has not passed on <sha>`: CI on `main` is still running (or failed).
Nothing was built or deployed. Wait for CI on that commit to finish, then run Deploy again (Actions > Deploy > Run workflow, environment `prd`, on `main`).
Past root causes of app and release issues are written up in `docs/RCA_2026-12-02_DRIVER_AND_RIDER_APP_ISSUES.md`.

## Mobile releases (Play): driver and rider

The apps are built locally (not with EAS) and uploaded to Play by the account owner. The API must stay compatible with old app versions (nothing rolls back on a phone).

**Version rules.** Read what has been uploaded from Play Console before choosing numbers; the repository does not know.
1. `versionCode` must be strictly above every code ever uploaded for that app; never reuse or lower one.
2. `versionName` must be unique per upload and increasing. The server and support see only the name (`X-App-Version`).
3. Bump in `apps/<app>-mobile/app.json` in a PR, merge it to `main`, and build from that `main`.
4. A file built but never uploaded may be replaced; rename the old one `DO-NOT-UPLOAD_...` so it cannot be uploaded by mistake.
On 2 Dec 2026: driver 1.5.1 (8) and rider 1.4.2 (8) were built and verified for upload; the last versions confirmed on Play were driver 1.5.0 (7) and rider 1.4.0 (6). Once those are uploaded, the next builds need code 9 or higher.

**Build** (the steps, and the points that bite):
- Export a clean `main` (`git archive origin/main`) into a short folder (Windows long paths). Never use a working checkout: its `.env` / `.env.local` point the app at the emulator (`http://10.0.2.2:4000`) and would ship.
- Copy each app's `google-services.json` (untracked); hoisted install (`pnpm install --no-frozen-lockfile --config.node-linker=hoisted`); `expo prebuild --platform android --clean --no-install`; `org.gradle.jvmargs=-Xmx4096m`, `org.gradle.parallel=false`.
- `EXPO_PUBLIC_PAYU_ENV=prod NODE_ENV=production`, then `gradlew bundleRelease -PreactNativeArchitectures=arm64-v8a,armeabi-v7a --no-daemon` (driver about 20 minutes, rider about 30 when the machine is busy). Needs about 10 GB of free disk and several GB of free RAM: do not run an emulator at the same time.
- Signed by the `withReleaseSigning` Expo plugin, which reads `OCAR_UPLOAD_*` from `~/.gradle/gradle.properties`. The upload keystore is held by the account owner and is not in the repository.

**Verify every file before handing it over:**
- `keytool -printcert -jarfile app.aab`: SHA-1 `25:89:08:2C:03:59:5A:5C:4F:97:C5:97:C9:E5:E7:47:A9:CB:1C:1E`.
- `base/assets/app.config` inside the bundle: the version, `versionCode` and `package` (`com.ocarindia.driver` / `com.ocarindia.rider`).
- The production API address (`api.ocarindia.com`) is present. `10.0.2.2` appears once, inside a library's table of well-known IP addresses (`classes*.dex`); that is normal. Anywhere else, stop.
- Both patches applied in the installed packages: `react-native-maps` (rider, `Ocar patch` in `MapMarker.java`) and `expo-audio` (driver, `Ocar patch` in `AudioPlayer.kt`, the alarm-volume patch).
- Name the file `<app>-<version>-vc<code>-<date>.aab` and record its sha256.

**After uploading to Play**, once the build is live to users, turn on the update prompt (next section).

## Update prompt (app update available / required)

The apps ask `GET /api/v1/app/version-policy?app=<driver|rider>&platform=android&version=<x.y.z>` on launch, when brought to the foreground and at most every 30 minutes. The answer decides what a user sees:

| Installed version | Result |
|---|---|
| Below `app_update_<app>_android_min` | Hard "update required" screen; blocks the app. A 426 `UPGRADE_REQUIRED` answer to something the user starts (booking, going online) shows the same screen at once |
| Below `app_update_<app>_android_recommended` | Soft "update available" sheet; can be snoozed 72 hours; on a Play install the update downloads inside the app |
| Otherwise, or `app_update_enabled` is `false` | Nothing |

Settings: Admin > Config > System Config. A change saved there applies at once. Both `_min` and `_recommended` default to `0.0.0`, which means **no prompt at all**.

- **To prompt for a new build:** set `app_update_driver_android_recommended` (and the rider one) to the new version only **after** it is live on Play to the users it is meant for; otherwise people are told to update to something they cannot get.
- **`_min` blocks everyone below it.** Raise it only when old versions must stop working (an incompatible API change), and not before most users have updated.
- **Kill switch:** `app_update_enabled` = `false` stops every prompt, including the hard block.
- A driver is not interrupted while online, in a ride, in a session or looking at a request; the sheet appears when they are offline.
- The Play link the apps fall back to (an app without Play's in-app update) is fixed in the server: `https://play.google.com/store/apps/details?id=com.ocarindia.<app>`.
- Builds from the 6 Nov 2026 uploads onward (driver 1.2.0, rider 1.1.0) have the gate; older installs cannot be prompted.
- Check what production answers: `curl "https://api.ocarindia.com/api/v1/app/version-policy?app=driver&platform=android&version=1.0.0"`.

## A new vehicle category does not show for riders, or blocks onboarding

- **Rider does not see the category for a city ride:** it needs a rate card for that ride type. `POST /api/v1/pricing/estimate` with the category and `trip_mode: city` must return a price; `CITY_RIDE_UNAVAILABLE` or `No rate card for category N / one_way` means a card is missing. Add it in Admin > Config > Rate cards. A rate card with "All cities" applies to any city without its own.
- **Driver cannot finish the vehicle step:** seats are limited to 1 to 60 and bags to 0 to 50 (`VEHICLE_SEATS_MAX`, `VEHICLE_LUGGAGE_MAX`); the error says which field.
- Category slugs use lowercase letters, digits and underscores; the built-in slugs cannot be renamed or reused.

## Backups and restore

What exists, as read from AWS and Terraform on 2 December 2026.

| Data | Where | Protection |
|---|---|---|
| Database (all rides, users, payments, wallets, settings) | RDS `ocar-prd-db`: PostgreSQL 18.4, `db.t4g.medium`, Multi-AZ, encrypted, 200 GB growing to 500 GB, deletion protection on | Automated backups kept **14 days**: a snapshot every night in the 20:58-21:28 UTC window (`rds:ocar-prd-db-YYYY-MM-DD-HH-MM`) plus transaction logs, so the database can be restored to **any second in the last 14 days**. The newest restorable time was 06:59 UTC on 2 Dec. Manual snapshots from October also exist (for example `ocar-prd-db-manual-20261030-0826`) and stay until deleted |
| Driver documents and photos | S3 bucket `ocar-prd` | Versioning on. Current files never expire; replaced or deleted copies are kept 90 days (`s3-documents.tf`) |
| Logs and metrics | S3 `ocar-prd-logs-archive` | Logs 190 days, metrics 90 days |
| Audit log | Table `admin_audit_log` plus a nightly copy under `audit-archive/` in the bucket named by `S3_BUCKET_NAME` | See "Admin audit trail" |
| API settings and secrets | SSM `/ocar/prd/api-env` | SSM keeps earlier versions: `aws ssm get-parameter-history --name /ocar/prd/api-env --with-decryption` |
| Terraform state | S3 `ocar-terraform-state` | Not reviewed here |
| **Redis (queues, cache, in-flight state)** | ElastiCache `ocar-prd-valkey` | **None.** One node, no replica, no snapshots. See "Redis" |

Multi-AZ protects against a failed server or Availability Zone (automatic failover). It is **not** a backup: a bad write or deleted rows replicate to the standby at once.

**Take a manual snapshot before any risky database change** (additive, safe):
```bash
aws rds create-db-snapshot --db-instance-identifier ocar-prd-db \
  --db-snapshot-identifier ocar-prd-db-manual-$(date -u +%Y%m%d-%H%M)
```

**Restore: always to a new instance, never over the live one.** Read the subnet group and security groups from the live instance first
(`aws rds describe-db-instances --db-instance-identifier ocar-prd-db`) and use the same ones:
```bash
aws rds restore-db-instance-to-point-in-time \
  --source-db-instance-identifier ocar-prd-db \
  --target-db-instance-identifier ocar-prd-db-restore-<yyyymmdd> \
  --restore-time 2026-12-02T05:30:00Z \
  --db-subnet-group-name <same as the live instance> --vpc-security-group-ids <same as the live instance> \
  --db-instance-class db.t4g.medium --no-multi-az
# or from a snapshot:  aws rds restore-db-instance-from-db-snapshot --db-snapshot-identifier <id> --db-instance-identifier ...
```
Then connect to the restored instance, check the data, and copy back only what is needed (`pg_dump` of the affected tables, then fix the live database).
That is the normal recovery for deleted or corrupted rows.

**Replacing the live database with a restored one is not scripted.** The servers read the database host from RDS **at boot**, by instance identifier
(`infra/terraform/templates/user_data.sh.tpl`), and the instance is managed by Terraform (`rds.tf`). Using a restored instance as the live one means
changing the identifier Terraform passes to the launch template, applying it, and replacing the servers. Plan it as an infra change (see "Make any other
infra change") and keep the old instance until the new one is verified. No rehearsed procedure is recorded in the repository.

**To fill in (not in the repository):**
- Recovery point objective (how much data loss is acceptable): _______
- Recovery time objective (how long recovery may take): _______
- Date and result of the last restore test: _______ (none recorded)

## Redis (ElastiCache Valkey)

`ocar-prd-valkey`: Valkey 8, **one `cache.t4g.micro` node, no replica, automatic failover off, no snapshots**, encryption in transit and at rest, eviction
policy `noeviction` (BullMQ needs job data to never be evicted; when memory is full, writes fail instead). It is a single point of failure.

**What uses it** (from `api/src`): the job queues (12 BullMQ queues, including dispatch, push, notifications, payments, settlements) and every repeating job
schedule; sign-in codes and their attempt counters and lockouts (`lib/otp.ts`); ride dispatch state (`ride:ack`, `ride:gone`, `ride:push_sent`, ride payment
and wallet top-up order bindings); driver heartbeat and idle-sweep markers; request rate-limit counters; reference-data and route caches; and WebSocket
delivery between servers (`@socket.io/redis-streams-adapter`). Durable records (rides, payments, `wallet_topup_orders`) are in PostgreSQL, not Redis.

**How the API behaves when Redis is unreachable** (from the code, not tested for this runbook):
- `GET /health` still answers HTTP 200: read the body, `"redis":"error"` is the signal. The deploy smoke test checks it.
- Queue work stops (nothing is sent, dispatched or settled) and resumes by itself when Redis returns; the client retries with back-off up to 2 seconds.
- Sign-in codes cannot be stored or checked, so sign-in fails.
- Rate limiting is skipped (`passOnStoreError`), and Reports run without the cache.
- Live updates between servers stop.

**If Redis loses its data** (node replaced or restarted; nothing is restored because there are no snapshots):
1. Check the node: `aws elasticache describe-replication-groups --replication-group-id ocar-prd-valkey` (status `available`) and the cache metrics in CloudWatch.
2. The primary endpoint is the same after a node is replaced, and the API reconnects by itself (it retries with back-off).
3. **Roll the API** (run Deploy for `prd`, or restart the containers). The repeating jobs are registered when each API server starts (`server.ts`), so a Redis that came
   back empty has no schedules until a server starts again. Confirm with the log line `scheduler worker started` and `bullmq_queue_job_counts{queue="scheduler"}`.
4. What is lost: queued and delayed jobs, in-flight dispatch state, one-time codes in progress and rate-limit counters. Recovered from the database by the
   sweeps: scheduled rides (`sweep_scheduled_rides`), stuck rides (`sweep_stuck_rides`) and pending payments (`reconcile_pending_payments`).
   Riders and drivers may need to retry a booking or a sign-in code.

**Watch:** no alert on Redis memory or CPU exists in `infra/terraform/observability` at the time of writing. A `cache.t4g.micro` has under 1 GB of memory: check
`DatabaseMemoryUsagePercentage` and `EngineCPUUtilization` in CloudWatch before a large broadcast or load test. Adding a replica (or a larger node) is an open decision
(`TODO(decide)` in `prd.tfvars`).

## Scheduled jobs

All repeating jobs are registered at API start (`api/src/server.ts`) and run on BullMQ workers. A schedule with no time zone uses the server clock, which is UTC
(the compose file sets no `TZ`); the ones marked IST carry `Asia/Kolkata`. To see whether a queue is alive use `bullmq_queue_job_counts{queue=...}` in Grafana and the
worker start lines in the logs.

| Job (queue) | When | What it does |
|---|---|---|
| `sweep_stale_sos` (scheduler) | every 30 s | Reminds the on-call admin, then every admin, about SOS alerts nobody has acknowledged |
| `sweep_scheduled_rides` (scheduler) | every 60 s | Dispatches advance bookings at pickup minus the buffer, reminders, early go-live of reserved bookings |
| `sweep_stuck_rides` (cleanup) | every 60 s | Ride and idle-driver sweeps (stuck rides, dispatch watchdog, pausing and ending silent drivers) |
| `sweep_offer_expiry` (scheduler) | every 60 s | Ends offers past their end date |
| `sweep_dispute_sla` (scheduler) | every 5 min | Pages all admins about disputes past their deadline |
| `reconcile_pending_payments` (payments) | every 5 min | Re-checks pending PayU and Razorpay payments, top-ups and package purchases |
| `submit_processing_settlements` (settlements) | every 5 min | Submits approved settlements to RazorpayX |
| `sweep_offer_reservations` (scheduler) | every 10 min | Releases offer reservations whose ride never settled |
| `clear_available_earnings` (settlements) | every 15 min | Moves driver earnings to available |
| `check_credit_balance` (call-masking) | every 15 min | Checks the IVR (call masking) credit balance |
| `sweep_kyc_reminders` (scheduler) | hourly | Onboarding reminders |
| `sweep_document_expiry` (scheduler) | 04:00 UTC daily | Driver document expiry |
| `run_scheduled_settlement_batch` (settlements) | 02:00 UTC daily | Daily settlement batch |
| `issue_commission_invoices` (scheduler) | 02:30 IST daily | GST commission invoices for any ended period not yet invoiced |
| `audit_verify_chain`, `audit_archive_day` (scheduler) | 03:10 and 03:40 IST daily | Audit log integrity check and S3 copy |
| `admin_daily_digest` (scheduler) | 09:00 IST daily | Daily summary to admins |
| `create_next_partition`, `purge_old_partitions` (partition-maintenance) | 03:00 and 03:30 UTC on the 25th | Creates next month's partitions; removes old ones |
| `purge_old_notifications`, `purge_eta_shadow`, `purge_ride_shares`, `purge_auth_tables` (partition-maintenance) | 04:00, 04:15, 04:45 and 04:30 UTC daily | Retention clean-up |

**If a job has stopped:** check Redis first (see above), then that the worker started (`scheduler worker started` and the matching line for the queue), then the job's own error in
Loki or `app_logs`. Most jobs are safe to run again (they are idempotent), so rolling the API is the usual fix.

## When a vendor is down

| Service | Used for | Configured in (`/ocar/prd/api-env`) | When it is down |
|---|---|---|---|
| BulkSMSPlans | Sign-in codes, ride SMS, the IVR call-masking number | `BULKSMSPLANS_*` | Codes and SMS do not arrive; the send shows as failed in `notification_logs`. See "I never got the OTP". Call masking also needs credit: watch the 15-minute balance check |
| Firebase Cloud Messaging | Push, including the loud ride request ring on a locked phone | `FCM_PROJECT_ID`, `FCM_SERVICE_ACCOUNT_KEY` | Phones with the app open still get requests over the socket. Broadcasts retry a failing group 3 times, then show as refused (see Broadcasts) |
| PayU | Ride fares, wallet top-ups, packages | `PAYU_KEY`, `PAYU_SALT`, `PAYU_ENV` | Payments stay pending; the reconcile sweep credits a captured payment later. See "PayU collections" |
| Razorpay / RazorpayX | Driver payouts only | `RAZORPAY_*`, `RAZORPAYX_ACCOUNT_NUMBER` | Payouts wait |
| Google Maps Platform | Server side: address search, geocoding and routes (the apps carry their own map keys) | `GOOGLE_MAPS_API_KEY` | No search suggestions; addresses show as coordinates |
| AWS S3 | Driver documents and photos, broadcast pictures | `S3_*`, `BROADCAST_IMAGE_BUCKET` | Uploads and document viewing fail |
| AWS Rekognition | Driver selfie and plate checks | the API's AWS role | The daily check still completes and is queued for review; no driver is stopped (see identity verification) |
| Email (Google Workspace SMTP or Amazon SES) | Admin invites | `EMAIL_PROVIDER`, `EMAIL_FROM`, `SMTP_*`, `SES_*` | The invite shows "Email failed"; copy the link and send it by hand (see Admin accounts) |
| Grafana Cloud | Dashboards and alerts | Alloy config (`config.alloy`) | The API is unaffected and logs and metrics are still archived to S3 |
| GitHub (Actions, GHCR image registry) | Builds, deploys, the server image | repo secrets, `/ocar/prd/ghcr-token` | A deploy or a newly started server cannot pull the image; running servers are unaffected |
| Vercel | The admin, driver and rider web apps | `VERCEL_*` secrets | Web apps unavailable; the API and mobile apps are unaffected |
| Sentry, PostHog | Crash reports and analytics in the mobile apps | public keys in each app's `.env.production` | Client side only; the API does not depend on them |

## Escalation and access (fill in before sharing)

This is not in the repository and only the account owner can complete it.

- **Who is called, in what order, for a production incident:** _______
- **Severity levels and expected response times:** _______
- **Who holds access to** the AWS account, the GitHub organisation and repository admin, Vercel, Grafana Cloud, Google Play Console and the upload keystore,
  the PayU and Razorpay dashboards, the SMS vendor, Firebase, and the domain registrar: _______
- **Break-glass:** how someone with no access is given it in an emergency, and who approves: _______
- **Where incidents are written up:** a new file under `docs/` named `INCIDENT_<date>_<short title>.md` (example: `docs/INCIDENT_2026-08-25_PROD_DB_AUTH_OUTAGE.md`),
  with the symptom, timeline, root cause, fix and follow-ups. Customer-reported app issues go in an RCA file like `docs/RCA_2026-12-02_DRIVER_AND_RIDER_APP_ISSUES.md`.

## Web deploys (Vercel, admin / driver / user): setup

The three web apps deploy from GitHub Actions (`.github/workflows/deploy-web.yml`), not from
Vercel's Git integration: Vercel blocks every deployment it builds itself when the commit author is
not a seat on the team (single-seat plan, pushes come from another account), so each app's
`vercel.json` sets `git.deploymentEnabled: false` and the workflow builds on the runner and uploads
the result (`--prebuilt`, which is not subject to that check).

- **Secrets** (repo Actions secrets): `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID_ADMIN`, `VERCEL_PROJECT_ID_DRIVER`, `VERCEL_PROJECT_ID_USER`, and `WEB_ENV_ADMIN` / `WEB_ENV_DRIVER` / `WEB_ENV_USER` (each app's public `NEXT_PUBLIC_*` / `VITE_*` settings as a dotenv block). The Vercel projects keep those settings as Sensitive, which `vercel pull` cannot read (it returns the text `[SENSITIVE]`), so the workflow overrides them from these secrets; a guard fails the job if the placeholder is still in the build. To change a public setting, update the matching `WEB_ENV_*` secret (and Vercel, for consistency) and re-run the workflow.
- **Rotate the token:** create a new one at vercel.com/account/tokens (scope = the team), update `VERCEL_TOKEN`, delete the old one.

## Rotate a secret (DB URL, JWT secret, Razorpay keys, etc.)

> Use `pnpm env:edit <env>` (see `docs/INFRA_ENVIRONMENTS.md`, "Editing API settings"). It does the pull, the edit, a masked diff,
> a version check and the push for you. The manual commands below are the same steps by hand.

All of it lives in one SSM `SecureString` parameter, `/ocar/prd/api-env` —
there's no Terraform resource for it (`iam.tf` only grants read access, it's
never created by `apply`). To change one value you must pull the whole
blob, edit it, and push the whole thing back:
```bash
aws ssm get-parameter --name /ocar/prd/api-env --with-decryption \
  --query 'Parameter.Value' --output text > api-env.txt
# edit api-env.txt by hand
aws ssm put-parameter --name /ocar/prd/api-env --type SecureString \
  --value "$(cat api-env.txt)" --overwrite
rm api-env.txt   # don't leave decrypted secrets on disk
```
Then roll whichever color currently has running instances so they pick it
up (they only read SSM at boot) — normally just the active one, since the
idle color sits at 0 instances between deploys:
```bash
ACTIVE=$(aws ssm get-parameter --name /ocar/prd/active-color --query 'Parameter.Value' --output text)
ACTIVE_ASG="ocar-prd-asg-$ACTIVE"
aws autoscaling start-instance-refresh \
  --auto-scaling-group-name "$ACTIVE_ASG" \
  --preferences '{"MinHealthyPercentage":100,"MaxHealthyPercentage":100}'
```

## Database password rotation (managed RDS master password)

The RDS master password (`ocar_admin`) is created and rotated every 7 days by AWS (`manage_master_user_password` in `rds.tf`;
secret `rds!db-...` in Secrets Manager). A rotation changes the password in place: open connections keep working, **new**
connections that present the old one are refused with Postgres `28P01`. The first rotation on prd (5 Nov 2026, 04:09 UTC) did
exactly that: the API's cached password was the old one and every call that needed a new connection
returned 500 until the cache expired. Same class as `docs/INCIDENT_2026-08-25_PROD_DB_AUTH_OUTAGE.md`.

**Setup (already in place on prd):** `/ocar/prd/api-env` has `DB_AUTH_MODE=secrets-manager` and no `DATABASE_URL`. `user_data.sh.tpl`
derives `DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_SECRET_ARN` from RDS at boot, so there is no copied password to go stale. The instance role
can read the secret (`rds_secret_read`, `iam.tf`). A new environment must set `DB_AUTH_MODE=secrets-manager` in its api-env the same way.

**How the API survives a rotation:** it reads the secret on each new connection with a 15 s cache (it was 5 min, which left up to 5 minutes
of refused new connections after each rotation) and, on `28P01`, forgets the cache and retries once, so callers see nothing. Test on
**stg first**: `aws secretsmanager rotate-secret --secret-id <stg secret arn>` (changes stg only), then confirm no 5xx and no `28P01`.
Never `rds_iam` on `ocar_admin`.

**If "Database password rejected" (alert) or `28P01` persists past a minute:** check `DB_AUTH_MODE` in api-env. If the env still uses a
copied `DATABASE_URL`, put the current secret's password in it (`pnpm env:edit <env>`) and roll the active color.

## PayU collections

PayU collects ride fares, driver wallet top-ups and package purchases.
Razorpay/RazorpayX stays for driver payouts: keep its keys.

**Required env** (in the `api-env` SSM blob, `/ocar/{prd,stg}/api-env`):

| Key | Value |
|---|---|
| `PAYU_KEY`, `PAYU_SALT` | from the PayU dashboard; test and live are different pairs |
| `PAYU_ENV` | `prod` for live keys, `test` for sandbox keys (selects the PayU endpoints) |
| `API_BASE_URL` | public https API origin — PayU posts the browser back to `<API_BASE_URL>/api/v1/payments/payu/return` (verify it; it used to be unused in prod) |
| `USER_APP_URL` | public https rider portal origin (ride receipt redirect) |
| `DRIVER_APP_URL` | public https driver portal origin (wallet / package redirect) |

**The API refuses to boot in production** if `PAYU_KEY`/`PAYU_SALT` is empty
or any of the three URLs is not `https://` or points at localhost. So secrets
go in **before** the image: a deploy without them fails the idle color's
health check and never takes traffic (safe, but the deploy fails).

1. Pull, edit, push the whole blob (same as "Rotate a secret" above; staging:
   `/ocar/stg/api-env`):
   ```bash
   aws ssm get-parameter --name /ocar/prd/api-env --with-decryption \
     --query 'Parameter.Value' --output text > api-env.txt
   # add PAYU_KEY, PAYU_SALT, PAYU_ENV, USER_APP_URL, DRIVER_APP_URL; verify API_BASE_URL
   aws ssm put-parameter --name /ocar/prd/api-env --type SecureString \
     --value "$(cat api-env.txt)" --overwrite
   rm api-env.txt
   ```
2. Then deploy (see "Deploy new API code"). New instances read SSM at boot.
3. PayU dashboard → Developers → Webhooks → Create Webhook → URL
   `https://<api>/api/v1/payments/webhook/payu`, events **Successful**,
   **Failed**, **Refund**, **Dispute** (refund/dispute are acknowledged and
   logged only, never acted on). Do it in test mode first for staging.

**Razorpay drain window.** Riders who opened a Razorpay checkout just before
the cutover can still pay it afterwards. The 30-minute Redis order binding
only limits `/payment/verify`; `/webhook/razorpay` and the Razorpay branch of
the reconcile sweep still confirm a late capture with no time limit. So keep
the Razorpay keys and Razorpay webhook in place, and don't treat the cutover
as done (or remove anything Razorpay-side), until this drain query returns no
rows:
```sql
SELECT ride_id, status, updated_at FROM payments
WHERE status = 'pending'
  AND razorpay_order_id IS NOT NULL
  AND gateway IS DISTINCT FROM 'payu'
ORDER BY updated_at;
```

### Missed PayU webhooks (reconcile sweep)

Every payment-reconcile worker run also sweeps pending PayU package purchases
(`package_purchase_orders`) and wallet top-ups (`wallet_topup_orders`, a
durable row written when the order is created) aged 10 minutes to 3 days, and
re-runs each through `verify_payment`: captured → credited once (same
idempotent path as the webhook); pending/failed/unknown → row left as is. Rows
older than 3 days are not polled and never auto-failed. Find stuck ones and
check each txnid in the PayU dashboard:
```sql
SELECT * FROM wallet_topup_orders
WHERE status = 'pending' AND created_at < now() - interval '3 days';
SELECT * FROM package_purchase_orders
WHERE gateway = 'payu' AND status = 'pending' AND created_at < now() - interval '3 days';
```

### Driver app in-app payments (PayU native SDK)

The driver app pays through PayU's native sheet. Server pieces: `client: 'sdk'` on
`POST /payments/wallet/driver/topup/order` and `/payments/packages/purchase/order`,
`POST /payments/payu/sdk-hash` (validating signer) and `POST /payments/payu/confirm`.

**Kill switch** (default OFF; both order creation and hash signing refuse with 403 while off; `confirm` keeps
working so in-flight payments always resolve). Admin portal: Config > System config > Payments & fees > "Driver app payments (PayU)" (super admin; migration 115 creates the row, off). Or flip it in SQL:

```sql
INSERT INTO system_config (key, value, description)
VALUES ('mobile_payments_enabled', 'true', 'Driver app native PayU payments')
ON CONFLICT (key) DO UPDATE SET value = 'true';   -- set 'false' to switch off
```

A change saved in the admin portal applies at once; a change made directly in SQL can take up to 30 seconds (`CONFIG_CACHE_TTL_SECONDS`).

**Rollout order:** ship the app with the flag off → enable for internal drivers on **test keys** (`PAYU_ENV=test`, debug or test builds) → switch to live keys + `PAYU_ENV=prod` and use a **release** build (it is
built with `EXPO_PUBLIC_PAYU_ENV=prod`; a build and server on different environments refuse to open the sheet) → one
small live ₹ UPI payment on a real phone (UPI intent cannot be tested in PayU test mode) → enable for everyone → only
then restore `driver_minimum_balance` to 500.

**Support:** a driver who paid but sees no credit: the app resumes unresolved payments on next launch, the webhook
and the 5-minute sweep credit them anyway. Check `wallet_topup_orders` / `package_purchase_orders` by `gateway_txn_id`
and `payment_gateway_events`. Signer rejections show up as 400s on `/payu/sdk-hash`; an SDK that asks for a hash name
we do not allow-list (new SDK version) fails payments — see `payu-sdk.ts` before widening the allow-list.

### Unattributed PayU captures

Money PayU captured that the API did not credit increments
`payu_unattributed_captures_total{reason}`:

| `reason` | Meaning |
|---|---|
| `unknown_txn` | capture for a txnid we can't map (e.g. a superseded ride retry txn) |
| `amount_mismatch` | captured amount differs from what we stored — not confirmed |
| `duplicate_capture` | ride payment already settled by a different payment (rider paid twice) |
| `confirm_lost_race` | ride payment re-failed between revive and confirm |

Note: an `amount_mismatch` row stays `pending`, so the reconcile sweep
re-increments the counter for it on every run until someone resolves it by hand.
That includes wallet top-up and package purchase mismatches: they are
re-checked every 5-minute sweep for up to 3 days, so the
`increase(...[10m]) > 0` alert below keeps firing until the row is resolved.

**Alert:** create by hand in Grafana Cloud (not in Terraform):
`increase(payu_unattributed_captures_total[10m]) > 0`.

Each one also leaves an unprocessed audit row (txnid, mihpayid, amount — no
card data):
```sql
SELECT id, event_type, gateway_event_id, payload, created_at
FROM payment_gateway_events
WHERE processed = false AND gateway_event_id IS NOT NULL
ORDER BY created_at DESC;
```
Action: look up the `mihpayid` in the PayU dashboard. Refund it there
manually (duplicate / unknown / wrong amount), or, if it clearly belongs to a
pending payment, attribute it by hand and record what you did. The API never
guesses an owner.

## Offers and coupons

Money model: the rider pays the post-offer amount, the
driver is paid that same amount (not the gross fare), and no commission is taken while `commission_percent` is 0. Offers
only apply while `commission_percent` is 0 and never in package-billing cities, so restoring commission by hand stops new
offers on its own. The commission holiday itself is switched on and off manually.

**Switches** (`system_config`, Admin > Config; all default `'false'`):

| Key | Effect |
|---|---|
| `offers_enabled` | Master switch. Off: preview answers `enabled:false`, the apps hide every coupon row, booking ignores offers. |
| `offers_cash_discounts_enabled` | Lets cash rides get a discount. Saving it `true` is refused (422 `CASH_DISCOUNT_GUARD`) until the guard conditions hold; read the message. |
| `offers_cash_guard_enforced` | Default `'true'`. Set `'false'` to lift the cash-discount driver-version guard for internal testing before the cash_due driver build (1.2.0) is in production. While lifted, a discounted cash ride reaching a driver on an older app shows that driver the undiscounted fare. Put it back to `'true'` (refused while cash discounts are on and the driver minimum is still low) before the public launch. |
| `offers_cashback_enabled` | Cashback benefits. Leave off until riders can spend wallet credit. |
| `offers_max_discount_percent` | Hard cap on any discount as a percent of the fare (default 15). |

**Go-live order:** staging soak -> prd `offers_enabled=true` with cash discounts still off -> raise the driver app minimum
version (`app_update_driver_android_min`) once the driver release that understands discounted fares is out -> only then
`offers_cash_discounts_enabled=true`. Cashback last.

**Kill switch:** set `offers_enabled` to `'false'`. In-flight reservations are released by the sweep (below); rides already
booked keep their discount.

**Metrics** (Grafana, `offers_*`):
- `offers_redemptions_total{status}` - reserved / consumed / released / reversed.
- `offers_preview_rejections_total{reason}` and `offers_reserve_refused_total{reason}` - spikes in `BUDGET` or
  `DISABLED` mean an offer ran out or was ended while riders still see it.
- `offers_budget_remaining{offer}` - burn rate per offer.

**Stuck reservations:** the `sweep_offer_reservations` job releases reservations whose ride never settled; `sweep_offer_expiry`
ends offers past their end date. If an offer's budget looks too low, check for `reserved` rows older than the sweep window in
`offer_redemptions` before raising the budget.

**Changing an offer mid-flight:** edit through Admin > Offers (creates a new version; riders with the old price get a 409
`PRICE_CHANGED` and see the new price, nothing is re-booked automatically).

## A driver says "a document was rejected" and cannot go online

To find every driver in this state at once, open **Drivers -> Blocked by docs**: active drivers a document keeps offline, each with the reason next to the status (for example `Insurance expired +1`; hover for the full text). The count on the tab is the number of such drivers. Then open one driver's profile (Drivers -> the driver). Red chips under the name list every document that blocks them and why, for example `Can't go online: Insurance expired on 30 Oct 2026`. The same list is what the driver sees in the app (Home banner, the Documents screen, and the error when they tap Go online). The four reasons:

- **Expired**: the document is approved but its valid-until date has passed. This is the one that looks fine on the card (it used to read "approved"); it now reads "Expired <date>" in red. The driver uploads a renewed copy; approve it with the new valid-until date. Any approved vehicle document counts, including the optional pollution (PUC) and fitness certificates.
- **Rejected**: a reviewer rejected it. The note says why.
- **Waiting for review**: a required document was uploaded and is still pending. Review it in the same profile.
- **Missing**: an RC front with no RC back. The driver uploads the back.

The list comes from one server rule (`api/src/modules/drivers/doc-issues.ts`, same rule as the dispatch gate `docIssueExistsSql`; `tests/integration/doc-issues-vs-gate.test.ts` checks the two agree). No developer is needed to find the reason. Raw check, read-only: `docIssueExistsSql` in `drivers.repository.ts`.

## Broadcasts: send a notice, and see what happened to it

Admin -> **Broadcasts** (super admin and ops admin). Pick drivers or riders, narrow them down if you want (city, vehicle type, "blocked by a document", "missing the RC back", riders who booked recently), write the title and message, and **Check audience** first: it shows how many people will be notified, how many of them also get the push on their phone (a phone seen in the last 30 days), how many get the in-app notification only, and who was left out and why. Sending to more than 10 people asks for a confirmation. A send cannot be recalled.

- **Test first.** Tick "Specific phone numbers only" and type your own number (up to 10). Those sends are not counted against the daily limit. The check lists who each number belongs to (name and driver code), so a mistyped number is caught before you send.
- **Daily limit applies to offers only.** A person gets at most 2 offers in any 24 hours (`BROADCAST_DAILY_CAP_PER_PERSON` in `api/src/constants/limits.ts`). Anyone over it is left out of an offer and counted under "Left out". **Announcements are never limited**, so an urgent notice always goes out, and they do not use up a person's offers. Sends to typed phone numbers never count. Offers are only allowed 10:00-21:00 IST: an offer whose retry lands after 21:00 stops, and the history shows "Failed" with the reason and how many it reached out of how many it was meant for.
- **Sent broadcasts** (below the form) updates itself for a couple of minutes after a send. Columns: *Notified* = an in-app notification was created; *Pushed* = Firebase accepted the push for at least one of their phones (not proof they saw it); *In-app only* = no registered phone, or the result is still arriving (marked *); *Refused* = Firebase rejected every phone (invalid phones are removed from our list); *Opened* = the person tapped the push, or opened it in the driver app's notification list (both apps mark it read on a tap; an app version from before this change does not, so those taps are not counted); *Left out* = switched this type off, or over the daily limit (at the check, or by the time it was sent: the check is a snapshot, so someone may have used up their limit on another broadcast in between). A row marked *before tracking* was sent by an older release that kept no per-person records: only how many it went to is known, and the other columns show a dash.
- **Size and pacing.** Tested at about 100,000 people in one send (roughly 100 seconds). People are sent in groups of 500 (`BROADCAST_CHUNK_SIZE`, Firebase's per-call limit) with `BROADCAST_CHUNK_PAUSE_MS` (250) between groups: lower it to go faster, raise it to be gentler on Firebase's shared limit of 600,000 per minute. Both are in `api/src/constants/limits.ts`.
- **Firebase trouble.** A group whose Firebase call fails for a reason a retry can fix is retried for just those phones, 3 times in all, pausing longer each time. After that the person shows as *Refused* with reason `fcm_unavailable` in `notification_logs.failure_reason`.
- **No live toast for broadcasts.** A broadcast no longer sends a live socket update to each connected app (that was a Redis write per person). The push is the alert, and the app's notification list refreshes when it is opened.
- **Riders:** the rider app has no notification list (by design: ride updates live on the ride and Trips screens), so a rider with no registered phone does not see a broadcast at all. The preview warns about this.
- **Picture and tap screen (optional).** *Picture*: an `https://` link, shown large in the Android notification (a wide 2:1 picture under 1 MB works best); the form previews it and refuses anything that is not https, because Firebase rejects a malformed picture link for the whole message. The picture is fetched by the phone, so the link must stay up while people may still receive it. *When they tap it*: a screen key, never a path. Riders: home, offers, trips. Drivers: home, wallet, earnings, documents (`BROADCAST_LINKS` in `broadcast.service.ts`; the apps map each key to a route in `pushRouting.ts`). With none chosen a tap opens the app (drivers land on their notification list). An app that does not know a key just opens the app. Action buttons are not supported: they need the app to build the notification itself instead of the system doing it.
- **If a send stops part way** (a deploy or a crash), it is retried automatically and only notifies people who have not been notified yet; nobody gets it twice. Status *Failed* means every retry failed: check the API logs for `broadcast:`.
- **Sending the same broadcast twice.** The same title, text, type and audience from the same admin within 2 minutes is refused (409), so a double click or a retried request cannot notify everyone twice. A send to typed phone numbers is exempt.
- Data: `notification_broadcasts` (one row per send, with counts) and `notification_logs.broadcast_id` (one row per person per send, unique).

### Broadcast pictures (upload)

The Broadcasts page can upload a picture instead of pasting a link: the admin picks any JPEG, PNG or WebP at least 512 pixels wide; the browser crops the centre to 2:1, shrinks it to 1024x512 and compresses it to a JPEG (aiming at 400 KB; Firebase's limit is 1 MB), and `POST /api/v1/admin/notifications/broadcast-image` re-checks it (a real JPEG or PNG judged by its bytes, 512-2048 px wide, about 2:1, under 1 MB) and stores it. It is **off until a pictures bucket is configured**: the upload answers 503 "not set up", and pasting a link keeps working.

**Why a separate bucket.** A phone fetches the picture itself, so it has to be readable by anyone with the link. The documents bucket is private (identity documents) and must stay so. Pictures go in their own bucket, and only the `broadcasts/` prefix is public. Nothing else may be put in it.

Setup (by hand, once per environment; not in Terraform, because the app's S3 settings are not managed there either):
1. Create a bucket, e.g. `ocar-prd-public`, in `ap-south-1`. Turn off "block public access" for **bucket policies** only (`BlockPublicPolicy` and `RestrictPublicBuckets` off; keep the two ACL blocks on). Do not use ACLs.
2. Bucket policy, public read of the prefix only:
   `{"Version":"2012-10-17","Statement":[{"Sid":"PublicReadBroadcastPictures","Effect":"Allow","Principal":"*","Action":"s3:GetObject","Resource":"arn:aws:s3:::ocar-prd-public/broadcasts/*"}]}`
3. Let the API's role (or keys) write there: `s3:PutObject` on `arn:aws:s3:::ocar-prd-public/broadcasts/*`. It needs no read, list or delete.
4. Optional: a lifecycle rule that expires `broadcasts/` after 120 days (a picture only matters while a push can still be delivered, at most a day).
5. Set two environment values for the API and restart it: `BROADCAST_IMAGE_BUCKET=ocar-prd-public` and, optionally, `BROADCAST_IMAGE_BASE_URL=https://ocar-prd-public.s3.ap-south-1.amazonaws.com` (the public address with no trailing slash; leave empty to use the bucket's own S3 address). **The address must be a public `https` one**: a broadcast whose picture link is not is refused ("Picture: Image must be a public https link"), so an `http` or private base URL would let uploads work and then every send fail.
6. Check: upload a picture on the Broadcasts page, open the link it was given in a private browser window (it must load without signing in), and send a broadcast to your own number.

Each upload gets a new random name and is served with a one-year cache header, so a picture never changes after it is stored. Pictures are never deleted by the app.

## Admin accounts: invites, passwords, audit

Admin -> **Admins** (super admin only). A super admin invites by email and role; the invitee gets a link (valid **48 hours**, usable **once**) and sets a password on `/accept-invite`.

- **Expired invites.** An unanswered invite is shown as **Expired** once its 48 hours pass (the row itself still says `pending` until someone tries the link; every list, the duplicate check and the accept page treat it as expired). The person can simply be invited again, and the row has an "Invite again" button that pre-fills the form.
- **Already an admin.** Inviting an address that already has an admin account (any letter case, including a removed one: `admins.email` is unique across all of them) is refused up front with "An admin account with this email already exists". Addresses are trimmed and lower-cased.
- **Password rule.** At least **12** characters (64 at most), no character-mix rules, no expiry (NIST SP 800-63B-4). A new password is refused if it contains `ocar` or the first part of the person's email (4+ characters), or if it appears in a known data breach. The breach check uses Have I Been Pwned's range API: only the first 5 characters of the password's SHA-1 leave the server, with padding on, and a timeout or outage **lets the password through** (it can never stop an activation). Switch it off with `PASSWORD_BREACH_CHECK=off` on a network with no outbound access. The check only runs for someone holding a live invite, so the public endpoint cannot be used to test passwords. Existing admins are not affected: the login form keeps its old 8-character floor, so nobody is locked out.
- **Audit log** (Admin -> Audit Log, super admin): `admins.invite_create` (who invited which address as which role), `admins.invite_revoke`, `admins.invite_accept` (the new admin is the actor; records who invited them) and the existing `admins.status_change`. Tokens are never written to the audit log, the database (only a SHA-256 hash) or the server logs.
- **The invitation email** (`api/src/modules/admin-invites/admin-invite-email.ts`): an HTML email with a plain-text version sent together, with a button and the plain link as a fallback. It names who invited the person and as which role, gives the expiry in Indian time ("Wed, 25 Nov 2026, 3:00 pm IST"), says the link works once and for 48 hours, gives the password rule and a "not expecting this? ignore it" notice, and replies go to the inviter. It loads nothing from the internet (no images or fonts). The wording lives in code, not in Notification Templates: the old `admin_invite` row there **no longer affects this email** and can be deactivated in a later release (do not delete it before every server runs this version, because the previous release still reads it).
- **Email setup (do this before relying on invites).** Pick the service with `EMAIL_PROVIDER`: `smtp` for **Google Workspace** (recommended while volume is a handful of emails: no sandbox, no extra cost) or `ses` for Amazon SES (the default; needs a verified domain and a request to leave the SES sandbox, which AWS answers within about 96 hours). `ADMIN_APP_URL` must be the public https address of the admin app: with production settings, an invite is **refused** if it is localhost or not https, because the link would not work. If the sender (`EMAIL_FROM`, or the old `SES_FROM_EMAIL`) is empty in production the invite job **fails** (visible in the API log and `notification_logs` as failed, retried 3 times) instead of being recorded as sent, and the email is never written to the log. A non-production server with no sender can set `ALLOW_DEV_EMAIL=true` to have the email printed to its log, so a tester can read the link. There is no start-up check for the sender yet (it would stop a deploy where it is unset); add one once it is confirmed set on prd and stg.
- **Google Workspace setup (`EMAIL_PROVIDER=smtp`).** Tested with a real send: a Workspace mailbox signing in to **`smtp.gmail.com`** (port 587, STARTTLS) with an **app password** worked (`250 2.0.0 OK`). Limit 2,000 messages per mailbox per day. Steps:
  1. Pick the sender mailbox (an existing one is fine; a new `no-reply@` may use a paid seat). Sign in as it, turn on **Google Account -> Security -> 2-Step Verification**, then **App passwords** -> create one ("Ocar API") and copy the 16-character code (shown once). If App passwords is missing, a Workspace admin may need to allow 2-Step Verification for that user. Google no longer accepts the normal password for SMTP.
  2. Check **DKIM** is on for the domain (Admin console -> Gmail -> Authenticate email) and the domain has SPF and DMARC records, or invites may land in spam.
  3. Set on the API (secrets: never commit, never paste in chat): `EMAIL_PROVIDER=smtp`, `EMAIL_FROM=Ocar Admin <mailbox@your-domain>`, `SMTP_USER=mailbox@your-domain`, `SMTP_PASS=<the app password>`. `SMTP_HOST=smtp.gmail.com` and port 587 are the defaults. `SMTP_SECURITY=none` is refused in production, and a server that will not upgrade to TLS makes the send fail rather than fall back to plain text.
  4. Restart the API (each server reads its settings at boot), invite your own address, and open the email in a real inbox. Sent invites also appear in the mailbox's Sent folder.
  A wrong or revoked app password shows up as a failed invite job in the API log and `notification_logs`. To test a mailbox from a terminal without deploying anything: `node -e "require('nodemailer').createTransport({host:'smtp.gmail.com',port:587,requireTLS:true,auth:{user:process.env.SMTP_USER,pass:process.env.SMTP_PASS}}).sendMail({from:process.env.SMTP_USER,to:process.env.TO,subject:'test',text:'ok'}).then(r=>console.log('sent',r.response),e=>console.log('FAILED:',e.message))"` from `api/`, with `SMTP_USER`, `SMTP_PASS` and `TO` set in that terminal only.
  **Not recommended: Google's SMTP relay (`smtp-relay.gmail.com`).** It is meant for servers whose public IP addresses are registered in the Admin console. A test from an unregistered address was refused at the first greeting ("421 4.7.0 Try again later, closing connection"), and our servers' addresses change on a blue/green deploy. Use it only if the API gets a fixed outbound address that is registered there.
- **Copy link, Resend, and "did the email go out".** After **Send Invite** the panel stays open and shows the activation link with a **Copy link** button: it is shown **only then** (the server keeps just a hash of the token), and the response is sent with `Cache-Control: no-store`. If email is not set up or fails, copy it and send it yourself (WhatsApp, Slack). **Resend** (envelope icon on a live or lapsed invite) issues a **new** link: the old one stops working at once, the 48 hours start over, and a new email goes out naming the person who resent it. Rules: not on an accepted or revoked invite, not for someone who has become an admin, and **not within 60 seconds** of the last send ("Wait N seconds before resending"). Each row shows what happened to its email: "Sending email..." then "Email sent", or "Email failed: <the mail server's own reason>" (for example `535 5.7.8 Username and Password not accepted` for a wrong app password, `connect ECONNREFUSED` for an unreachable server). A failure is only shown once the job has used its 3 attempts, so a hiccup that a retry fixes never shows as failed. If the email job cannot even be queued (Redis down) the invite is kept, marked failed, and the link is still shown. Invites from before this feature show nothing about their email. Audit: `admins.invite_resend`.
- **Throttle on the public invite endpoints.** `GET /admin/invites/verify` allows 20 **failed** lookups per minute per address, `POST /admin/invites/redeem` 10 failed attempts per minute per address (HTTP 429, `RATE_LIMIT_EXCEEDED`). Only failures count, so people opening their own link are never slowed. The token is 256 bits, so this is defence in depth, not the main protection.
- **Managing other admins (super admin only).** On the Admins page each other admin's row has: change role, reset 2FA (only shown when they have it), sign out everywhere, remove, and suspend. Each of the first four asks for the acting admin's own password again (a wrong one is a 403 and shows in the dialog; 10 wrong tries per 15 minutes per admin, then 429). Nobody can do these to their own account. Removing also needs the target's email typed. Changes apply on the target's very next request, not after the 20-second principal cache: the cache entry is dropped, and `admins.sessions_valid_from` makes any access token issued before a sign-out/removal/2FA-reset stop working at once. The last active super admin cannot be demoted, suspended or removed (409 `ADMIN_LAST_SUPER`, enforced under a row lock). A removed admin is soft-deleted and their email becomes `name+removed-<id>@domain`, so the original address can be invited again. Audit actions: `admins.role_change`, `admins.remove`, `admins.reset_2fa`, `admins.sign_out`, `admins.status_change`; none store a password hash or 2FA secret.
- **Mandatory 2FA is switched off.** `api/src/middleware/auth.middleware.ts` has `const mustEnrollTotp = false && ...`, so super and finance admins can work with a password alone. Re-enable it only after the Security page's setup flow has been tested with real accounts, otherwise those admins are locked out until they enrol.

## Admin audit trail (Admin -> Audit Log, super admin)

What is recorded, and how to trust it.

- **Coverage.** Every `POST/PUT/PATCH/DELETE` under `/api/v1/admin/*` is recorded by `middleware/admin-activity.middleware.ts`: a handler that writes its own detailed row (`recordAuditLog`, with before/after and reason) gets exactly one row; any other successful write gets one generic row (`source = http`, request body, route, status); a refused (403) or failed (409, 5xx) request always gets a row (`outcome = denied | failure`). Validation errors (400/404/422) are deliberately not logged. Admin sign-in, failed sign-in and 2FA are recorded by `auth.controller.ts` (`auth.admin.login`, `auth.admin.totp`, `source = auth`). Exporting the log is itself logged (`audit_log.export`). Not recorded yet: sign-out, and reads of sensitive records.
- **Never lost.** `recordAuditLog` inserts directly. If that insert fails it queues the row (BullMQ `audit`, 5 attempts) and bumps `audit_write_failures_total{stage="direct"}`; only if the queue also fails does it log `AUDIT ROW LOST` and bump `{stage="queue"}`. **Alert on `audit_write_failures_total{stage="queue"} > 0`.** Passing `client` writes the row in the caller's transaction (change and record commit or roll back together); the hand-written call sites do not do that yet, so a crash between the change and the row is still possible for them.
- **Redaction.** Secret-looking keys (`password`, `token`, `otp`, `hash`, `secret`, card/account/Aadhaar/PAN numbers, ...) are replaced, phone numbers keep the last 4 digits, signed-URL query strings are cut, values are size-capped (`lib/audit-redact.ts`). The table is immutable, so anything that slips through stays: add the key pattern there.
- **Tamper evidence.** `admin_audit_log` refuses UPDATE, DELETE and (unless `ocar.allow_audit_truncate = 'on'` is set in the session) TRUNCATE. Every new row is also chained: a trigger stores `chain_seq`, `prev_hash` and `event_hash = sha256(...)` of the row and the previous hash, so changing, removing or inserting a row behind the app's back is detectable even by someone who disables the triggers. **Verify** with the "Verify now" button (`GET /admin/audit-log/verify`) or wait for the nightly job. Rows from before migration 162 have no chain position and cannot be verified.
- **If the check fails** (`audit_chain_broken` gauge = 1, every super admin gets a push "Audit log integrity check failed"): the message names the first bad `chain_seq` and what is wrong ("row content does not match its hash", "a row is missing before this one", "link to the previous row is broken"). Do not "repair" the table. Compare with the S3 copy of that day (below), find who had superuser database access, and treat it as a security incident.
- **Nightly jobs** (scheduler queue, IST): 03:10 `audit_verify_chain`, 03:40 `audit_archive_day` (production only): yesterday's rows (UTC day) are written to `s3://<S3_BUCKET_NAME>/audit-archive/YYYY/MM/YYYY-MM-DD.ndjson.gz`. Re-running is safe (same key). This copy is what lets a wiped or rewritten table be noticed and rebuilt. **Put a lifecycle rule on the `audit-archive/` prefix that keeps it for the retention period below and never expires it sooner** (not done yet).
- **Retention.** The table keeps everything (admin write volume is small, so no partitioning or purge). Keep the S3 archive at least 7 years unless counsel says otherwise.
- **Alerts to people.** A successful sensitive action (`drivers.delete`, any `*balance*`, `system_config.*`, `maintenance_mode.*`, `admins.*`, rate-card create, force-resolve, 2FA reset, sign-out, role change, audit export) sends a push + in-app notification to every super admin. The list is `RISKY` in `lib/audit-log.ts` (kept in step with `isRiskyAction` in `apps/admin/lib/audit-log-model.ts`).

## Driver identity verification (selfie + number plate)

Design: `docs/superpowers/specs/2026-11-02-driver-identity-verification-design.md`. Goal: stop one account being driven by
several people. The daily selfie is matched to the onboarding selfie and the plate photo is read and compared with the
registered plate, using AWS Rekognition. Everything ships **off**: deploying changes nothing for drivers.

**Switches** (`system_config`, Admin > Config):

| Key | Effect |
|---|---|
| `verification_mode` | `off` (today's behaviour), `shadow` (score and record only, drivers see nothing), `flag` (low scores queue for an admin, drivers keep working, an unusable photo is a retake), `block` (a selfie that does not match stops the driver until an admin clears it). |
| `spot_check_enabled` | `'true'` turns on the re-check: after a random 2-3 rides, or a long one-way/round-trip ride, the driver is taken offline and must redo selfie + plate to go online. Only acts while `verification_mode` is not `off`. |
| `spot_check_rides_min` / `_max` | The random "after N rides" range (default 2-3). |
| `spot_check_long_ride_km` / `_minutes` | A completed one-way or round-trip ride at or above either always triggers a re-check (60 km / 90 min). |
| `verification_face_pass_min` / `_review_min` | Similarity at or above pass = pass; between = admin review; below = mismatch. Start 90 / 75; **calibrate in shadow first**. |
| `verification_retake_max` | Retakes of an unusable photo per day before it goes to an admin (3). In block mode also the number of mismatches before "An admin will review this". |

`drivers.verification_mode_override` (`off|shadow|flag|block`) beats the global mode for one driver: use it to pilot on a
single phone, or to exempt the seeded load-test drivers (`+918888%`), without touching everyone.

**Go-live order (do not skip steps):**

1. **IAM first.** The API's AWS identity needs `rekognition:DetectFaces`, `CompareFaces`, `DetectText` and read on the photo
   bucket. Via the prd process only; any change here needs ops approval. Check with `aws rekognition detect-faces` against a
   test object. Rekognition must be in the bucket's region (`S3_REGION`, ap-south-1).
2. **Raise the driver app minimum version** (`app_update_driver_android_min`) to a build that has the consent card, the
   "Quick safety check" screen and the retake messages, **before** `flag`, `block` or `spot_check_enabled`. An older build cannot
   show the consent card or read the retake reasons and would see a generic error.
3. **Shadow for at least 7 days.** Scores are stored but nothing is enforced. Read the similarity histogram in Admin >
   Verifications > stats (`GET /api/v1/admin/verifications/stats`), then set the two thresholds so the review band yields about
   20-30 cases a day (the admin budget).
4. **Legal sign-off** on the consent wording and photo retention (the consent card says photos are kept "only as long as
   these checks need them"; there is **no automatic deletion job yet**, so decide retention before `flag`).
5. **Flag for about 2 weeks**, then enable `spot_check_enabled`. Admins work the queue in Admin > Verifications (J/K move,
   O looks fine, M mismatch).
6. **Block** only when the confirmed-ok vs confirmed-mismatch rates look right.

**Roll back:** set `verification_mode` to `off`. A driver with an open re-check is released at once (an open challenge is
ignored while verification is off). Nothing else needs undoing.

**A driver says "I'm offline and can't verify"** (broken camera, no light): Admin > Verifications > **Open checks** > Waive
check. They can then go online; the waiver is in the audit log.

**If Rekognition is down:** the daily check still completes (scoring fails open) and the case is queued for review at the
lowest priority; no driver is stopped by an outage.

## Updating an observability secret (Grafana Cloud alerting/SLO/synthetics)

`infra/terraform/observability/` (alert rules, SLOs, synthetic monitoring —
one account-wide Grafana Cloud stack, applied locally, not from CI) reads
every credential/config value it needs from SSM under
`/ocar/observability/*` — never from a local `.tfvars` file or `TF_VAR_*`
env vars (a laptop-only tfvars file for this module got lost once already,
2026-08-19, which is exactly the single point of failure this avoids).

To change one (e.g. rotating the Grafana Service Account token):
```bash
aws ssm put-parameter --name /ocar/observability/grafana-auth \
  --type SecureString --value "<new-value>" --overwrite
```
Same pattern for the other 8 parameters (`grafana-url`, `slack-webhook-url`,
`alert-email`, `prometheus-datasource-uid`, `synthetic-probe-ids` —
comma-separated numbers, e.g. `"39,44"`, `sm-access-token`, `sm-url`,
`usage-insights-datasource-uid`) — use `--type String` for the non-secret
ones. No instance refresh needed (Terraform reads SSM live at `plan`/`apply`
time, unlike the boot-time-only params in `/ocar/prd/*`). Then:
```bash
cd infra/terraform/observability
terraform plan   # no -var/-var-file needed, ever
terraform apply
```

## Stand up / tear down staging

Staging is `stg`. Bring-up, changes (instance, database) and teardown are in `docs/STG_ENVIRONMENT.md`:
`pnpm infra:stg:init|check|plan|apply`, and `pnpm infra:stg:destroy` to remove it. A push to `develop` deploys to it.

## Who can do what (access and protections, as checked on 2 December 2026)

- **Production deploys** are released by hand and run in the `prd` GitHub Environment, which has required reviewers and a deployment-branch policy.
  `stg` has no protection rules and deploys on every push to `develop`.
- **`main` has no ruleset, and pull requests have been merged without an approving review**, so a review is not enforced. Whether required status checks
  are set could not be read with the access used (the branch-protection API answered 404 for a non-admin account). A repository admin should confirm in
  Settings > Branches and add protection if it is missing: require a pull request and the CI jobs `Lint`, `Typecheck API`, `Test API` and the three app typechecks.
- **The repository is public.** Nothing secret may be committed: secrets live in SSM and in GitHub Actions secrets. CI runs a Trivy scan for dependency
  vulnerabilities (critical), and for misconfiguration and secrets (critical and high), on every push and pull request. GitHub's own secret scanning and
  push protection are free on public repositories; confirm in Settings > Code security that both are on (not readable with the access used).
- **Admin 2FA is not enforced** (see "Admin accounts").
