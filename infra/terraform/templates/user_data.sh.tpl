#!/bin/bash
# Boot script for a fresh EC2 instance: install Docker + Compose, pull the
# app image plus the observability sidecars (alloy, node_exporter) via the
# same docker-compose.prod.yml the old single-EC2 box uses (minus nginx --
# the ALB terminates TLS now, so it's never named in the `up` command below).
# Zero SSH required -- everything an instance needs to become healthy comes
# from IAM + SSM.
set -euxo pipefail
exec > >(tee /var/log/user-data.log) 2>&1

# Instances here are disposable: a deploy replaces them, so they are never patched in place. Ubuntu's own apt timers
# (apt-daily, apt-daily-upgrade -> unattended-upgrades) are switched off at the very start of boot. Left on, they catch up the
# whole package backlog of an older image on first boot, burn CPU for many minutes, hold the dpkg lock against the apt calls
# below, and push the ASG's CPU target-tracking policy into scaling out with no traffic (the 3-instance spike of 2026-12-03).
# Patching happens by moving to a newer image: see "Patching and the 3-instance spike" in docs/OPS_RUNBOOK.md.
systemctl disable --now apt-daily.timer apt-daily-upgrade.timer || true
systemctl mask apt-daily.service apt-daily-upgrade.service apt-daily.timer apt-daily-upgrade.timer unattended-upgrades.service
printf 'APT::Periodic::Update-Package-Lists "0";\nAPT::Periodic::Unattended-Upgrade "0";\n' > /etc/apt/apt.conf.d/20auto-upgrades
# A run that already started keeps the dpkg lock: wait for it (up to 10 min) instead of failing the boot, and never stop it mid-install.
printf 'DPkg::Lock::Timeout "600";\n' > /etc/apt/apt.conf.d/99ocar-lock-timeout
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a

apt-get update -y
apt-get install -y docker.io curl
systemctl enable --now docker

# Ubuntu 24.04 dropped the `awscli` apt package -- install the official CLI
# v2 bundle instead (AWS's current recommended method for Linux).
apt-get install -y unzip
curl -sS "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o /tmp/awscliv2.zip
unzip -q /tmp/awscliv2.zip -d /tmp
/tmp/aws/install

# Ubuntu's own repos don't reliably carry a working Compose v2 plugin without
# adding Docker's official apt repo -- installing the official binary
# directly sidesteps that, same reasoning as the awscli fix above.
mkdir -p /usr/local/lib/docker/cli-plugins
curl -sSL "https://github.com/docker/compose/releases/download/v5.4.0/docker-compose-linux-x86_64" \
  -o /usr/local/lib/docker/cli-plugins/docker-compose
chmod +x /usr/local/lib/docker/cli-plugins/docker-compose

TOKEN=$(curl -sS -X PUT "http://169.254.169.254/latest/api/token" -H "X-aws-ec2-metadata-token-ttl-seconds: 21600")
INSTANCE_ID=$(curl -sS -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/instance-id)

REGION="${region}"
IMAGE_TAG=$(aws ssm get-parameter --region "$REGION" --name "${image_tag_parameter_name}" --query 'Parameter.Value' --output text)

# set -x traces variable ASSIGNMENTS too, not just commands -- a plain
# `GHCR_TOKEN=$(...)` line would print the resolved secret value into
# /var/log/user-data.log once the substitution completes. Turn tracing off
# for the assignment itself, not just the later use of the variable.
set +x
GHCR_TOKEN=$(aws ssm get-parameter --region "$REGION" --name "${ghcr_token_parameter_name}" --with-decryption --query 'Parameter.Value' --output text)
set -x

mkdir -p /opt/ocar/infra/alloy
cd /opt/ocar

# .env.prod: injected into the api/alloy containers via docker-compose.prod.yml's
# own `env_file: .env.prod` -- filename matches exactly what that (unmodified)
# committed file already expects. ALLOY_HOSTNAME is unique per instance (that's
# the whole point -- see config.alloy's per-target host label); ALLOY_COLOR is
# the same for every instance in this launch template (blue or green, baked in
# at Terraform render time -- there's no runtime way to ask "which color am I"
# otherwise) and is what lets Grafana dashboards actually split by color during
# a deploy, matching the EC2 Color tag asg.tf already sets. Everything else in
# this file (DB/JWT/Redis creds, GRAFANA_CLOUD_* creds) is shared across
# instances and comes straight from the api-env parameter.
aws ssm get-parameter --region "$REGION" --name "${api_env_parameter_name}" --with-decryption --query 'Parameter.Value' --output text > .env.prod
{
  echo "ALLOY_HOSTNAME=$INSTANCE_ID"
  echo "ALLOY_ENV=${environment}"
  echo "ALLOY_COLOR=${color}"
  # config.alloy's S3 log archive (s3-logs-archive.tf). Own names, not
  # AWS_REGION -- this file is also the api container's env, and the app's
  # own AWS_REGION must not be shadowed by this.
  echo "LOGS_ARCHIVE_BUCKET=${logs_archive_bucket}"
  echo "LOGS_ARCHIVE_REGION=${region}"
} >> .env.prod

# DB_HOST/DB_PORT/DB_SECRET_ARN are derived fresh from RDS here, NOT copied
# into the hand-maintained api-env SecureString -- a copied value goes stale
# the moment the DB instance is ever recreated (confirmed live: a staging
# rebuild left api-env pointing at a destroyed instance). DB_NAME/DB_USER are
# static Terraform values, not secrets, safe to bake in at render time. Only
# postgres_exporter's docker-compose entrypoint needs these four -- the app
# itself defaults to DB_AUTH_MODE=password (DATABASE_URL) and is unaffected
# either way (api/src/config/index.ts). Guarded so a real, intentionally-set
# value in api-env is never silently overridden.
if ! grep -q '^DB_HOST=' .env.prod; then
  DB_INFO=$(aws rds describe-db-instances --region "$REGION" --db-instance-identifier "${db_instance_identifier}" \
    --query "DBInstances[0].{Host:Endpoint.Address,Port:Endpoint.Port,SecretArn:MasterUserSecret.SecretArn}" --output json)
  {
    echo "DB_HOST=$(echo "$DB_INFO" | python3 -c 'import json,sys; print(json.load(sys.stdin)["Host"])')"
    echo "DB_PORT=$(echo "$DB_INFO" | python3 -c 'import json,sys; print(json.load(sys.stdin)["Port"])')"
    echo "DB_SECRET_ARN=$(echo "$DB_INFO" | python3 -c 'import json,sys; print(json.load(sys.stdin)["SecretArn"])')"
    echo "DB_NAME=${db_name}"
    echo "DB_USER=${db_master_username}"
  } >> .env.prod
fi

# .env: Compose's own auto-loaded substitution file (unrelated to env_file
# above) -- fills in docker-compose.prod.yml's $${GITHUB_REPOSITORY_OWNER}/
# $${IMAGE_TAG} references.
cat > .env <<EOF
GITHUB_REPOSITORY_OWNER=${ghcr_username}
IMAGE_TAG=$IMAGE_TAG
EOF

aws ssm get-parameter --region "$REGION" --name "${docker_compose_parameter_name}" --query 'Parameter.Value' --output text > docker-compose.prod.yml
aws ssm get-parameter --region "$REGION" --name "${alloy_config_parameter_name}" --query 'Parameter.Value' --output text > infra/alloy/config.alloy

# set -x would otherwise echo this command with $GHCR_TOKEN already expanded
# into /var/log/user-data.log -- turn tracing off for just this one line.
set +x
echo "$GHCR_TOKEN" | docker login ghcr.io -u "${ghcr_username}" --password-stdin
set -x

docker compose -f docker-compose.prod.yml pull api alloy node_exporter postgres_exporter cadvisor

# postgres_exporter reads its DB password from a file this script keeps in
# sync with RDS's auto-rotating Secrets-Manager password (see the script's
# own header comment and docs/INCIDENT_2026-08-25_PROD_DB_AUTH_OUTAGE.md) --
# populate it once, synchronously, before postgres_exporter's first start so
# there's no boot-time race against an empty/missing password file.
aws ssm get-parameter --region "$REGION" --name "${refresh_pg_exporter_secret_script_parameter_name}" --query 'Parameter.Value' --output text > refresh-postgres-exporter-secret.sh
chmod +x refresh-postgres-exporter-secret.sh
# The script needs AWS_REGION for its own `aws secretsmanager` call -- .env.prod
# doesn't define it (confirmed live: "AWS_REGION: unbound variable" under set -u),
# so it's passed explicitly here, and via the systemd unit's Environment= below
# for the recurring timer-triggered runs (a fresh systemd process has no shell
# variables to inherit).
# Non-fatal: this is a monitoring sidecar's credential refresh, not the API
# itself -- confirmed live that a failure here (missing env var, transient
# Secrets Manager hiccup, etc.) was aborting this ENTIRE script under set -e
# before docker compose ever ran, taking the whole API container down over a
# postgres_exporter password rotation. If this fails, postgres_exporter just
# doesn't get metrics until the next successful timer run (see below) -- that
# must never block the API from booting.
AWS_REGION="$REGION" ./refresh-postgres-exporter-secret.sh || echo "refresh-postgres-exporter-secret.sh failed at boot -- continuing without blocking the API (postgres_exporter will retry on its 5-min timer)" >&2

docker compose -f docker-compose.prod.yml up -d api alloy node_exporter postgres_exporter cadvisor

# Runs the same script every 5 minutes so a future password rotation
# self-heals without needing a redeploy -- the script itself is a no-op
# (skips the container recreate) whenever the password hasn't changed.
cat > /etc/systemd/system/pg-exporter-secret-refresh.service <<'EOF'
[Unit]
Description=Refresh postgres_exporter's DB password from Secrets Manager

[Service]
Type=oneshot
WorkingDirectory=/opt/ocar
Environment=AWS_REGION=${region}
ExecStart=/opt/ocar/refresh-postgres-exporter-secret.sh
EOF

cat > /etc/systemd/system/pg-exporter-secret-refresh.timer <<'EOF'
[Unit]
Description=Run pg-exporter-secret-refresh.service every 5 minutes

[Timer]
OnUnitActiveSec=5min
OnBootSec=5min

[Install]
WantedBy=timers.target
EOF

systemctl enable --now pg-exporter-secret-refresh.timer

%{ if environment == "staging" ~}
# Archives every exporter's raw /metrics to S3 every minute -- see
# infra/scripts/archive-metrics-to-s3.sh's header for why. Staging-only,
# this whole block doesn't render for prod.
aws ssm get-parameter --region "$REGION" --name "${archive_metrics_to_s3_script_parameter_name}" --query 'Parameter.Value' --output text > archive-metrics-to-s3.sh
chmod +x archive-metrics-to-s3.sh

cat > /etc/systemd/system/archive-metrics-to-s3.service <<'EOF'
[Unit]
Description=Snapshot every exporter's /metrics to S3

[Service]
Type=oneshot
WorkingDirectory=/opt/ocar
Environment=AWS_REGION=${region}
Environment=METRICS_ARCHIVE_BUCKET=${metrics_archive_bucket}
ExecStart=/opt/ocar/archive-metrics-to-s3.sh
EOF

cat > /etc/systemd/system/archive-metrics-to-s3.timer <<'EOF'
[Unit]
Description=Run archive-metrics-to-s3.service every minute

[Timer]
OnUnitActiveSec=1min
OnBootSec=1min

[Install]
WantedBy=timers.target
EOF

systemctl enable --now archive-metrics-to-s3.timer
%{ endif ~}
