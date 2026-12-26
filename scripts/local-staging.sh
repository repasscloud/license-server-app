#!/usr/bin/env bash
# Local staging: PostgreSQL in Docker with migrations, the least-privilege role, demo products and an admin.
# Usage: scripts/local-staging.sh [up|run|reset]
#   up     create or update the database (default; safe to repeat)
#   run    up, then start the server on http://localhost:8787
#   reset  delete the staging container and its data, then up
# Secrets are random, for this machine only, and live in git-ignored .dev.vars files.
set -euo pipefail
cd "$(dirname "$0")/.."
name=repass-staging-db port=54329
db_file=.dev.vars.local-staging
umask 077

[ "${1:-up}" = reset ] && docker rm -f -v "$name" >/dev/null 2>&1 || true

if [ ! -f .dev.vars ]; then
  cp .dev.vars.example .dev.vars
  for k in SIGNING_KEK_V1 APP_DATA_KEY_V1 MACHINE_PEPPER AUTH_PEPPER API_TOKEN_PEPPER; do
    KEY=$k VALUE="$(openssl rand -base64 32)" perl -pi -e 's/^$ENV{KEY}=.*/$ENV{KEY}=$ENV{VALUE}/' .dev.vars
  done
  echo "Created .dev.vars with demo secrets. Add a Stripe test key there to take test payments."
fi
if [ ! -f "$db_file" ]; then
  printf 'OWNER_PASSWORD=%s\nRUNTIME_PASSWORD=%s\n' "$(openssl rand -hex 16)" "$(openssl rand -hex 16)" > "$db_file"
fi
set -a; source .dev.vars; source "$db_file"; set +a

if ! docker start "$name" >/dev/null 2>&1; then
  POSTGRES_PASSWORD="$OWNER_PASSWORD" docker run -d --name "$name" -p "127.0.0.1:$port:5432" \
    -e POSTGRES_PASSWORD -e POSTGRES_DB=repass_staging postgres:18 >/dev/null
fi
export DATABASE_URL="postgres://postgres:${OWNER_PASSWORD}@127.0.0.1:$port/repass_staging"
for _ in $(seq 60); do psql "$DATABASE_URL" -qc 'SELECT 1' >/dev/null 2>&1 && break; sleep 0.5; done

npm run --silent db:migrate
psql "$DATABASE_URL" -q -v runtime_password="$RUNTIME_PASSWORD" -f sql/roles.sql >/dev/null
npm run --silent db:seed:dev
if [ "$(psql "$DATABASE_URL" -Atc 'SELECT count(*) FROM admin_users')" = 0 ]; then
  npm run --silent admin:bootstrap -- --email admin@example.test --name "Staging admin" > .dev.vars.local-staging-admin
  echo "Admin: admin@example.test. Its authenticator setup code is in .dev.vars.local-staging-admin"
fi
echo "Staging database ready on 127.0.0.1:$port"

if [ "${1:-up}" = run ]; then
  export CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE="postgres://repass_runtime:${RUNTIME_PASSWORD}@127.0.0.1:$port/repass_staging"
  exec npm run dev
fi
