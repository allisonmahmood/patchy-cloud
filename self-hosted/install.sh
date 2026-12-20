#!/bin/sh
# Run beside compose.yaml. --prepare makes a fresh project for update.sh to restore into.
set -eu
umask 077
fail() { echo "$*" >&2; exit 1; }
[ -f compose.yaml ] || fail "Run sh install.sh in the folder containing compose.yaml."
[ ! -e .env ] && [ ! -L .env ] || fail ".env already exists. Keep it and use docker compose up -d --pull never to start this instance."
case "${1-}" in ''|--prepare) ;; *) fail "Usage: sh install.sh [--prepare]" ;; esac
echo "Patchy self-hosted public beta. Use test data and keep backups." >&2
echo "Official images enable daily usage reports and feedback. To opt out, set PATCHY_TELEMETRY=off and PATCHY_FEEDBACK=off in .env.instance." >&2

# Neither a checkout's Compose settings nor exported database credentials belong to this install.
unset COMPOSE_FILE COMPOSE_ENV_FILES POSTGRES_PASSWORD PATCHY_DB_PASSWORD PATCHY_PUBLIC_BASE_URL PATCHY_BIND_ADDRESS
project=${COMPOSE_PROJECT_NAME:-patchy}
case "$project" in [!a-z0-9]*|*[!a-z0-9_-]*) fail "Invalid Compose project name." ;; esac
case "${PATCHY_PORT:-8470}" in *[!0-9]*) fail "Invalid PATCHY_PORT." ;; esac
case "${PATCHY_IMAGE-}" in *[!a-zA-Z0-9_./:@-]*) fail "Invalid PATCHY_IMAGE." ;; esac
label="label=com.docker.compose.project=$project"
containers=$(docker ps -aq --filter "$label")
networks=$(docker network ls -q --filter "$label")
volumes=$(docker volume ls -q --filter "$label")
names=$(docker volume ls -q)
if [ -n "$containers$networks$volumes" ] || printf '%s\n' "$names" | grep -Eq "^${project}_(postgres|data)$"; then
  fail "Compose project $project or its volumes already exist. Choose a new COMPOSE_PROJECT_NAME."
fi

password() {
  value=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
  [ "${#value}" = 48 ] || fail "Could not generate database passwords."
  printf '%s' "$value"
}
admin=$(password)
app=$(password)
[ "$admin" != "$app" ] || fail "Could not generate distinct database passwords."
temp=$(mktemp .env.XXXXXX)
trap 'rm -f "$temp"' EXIT
{
  echo "COMPOSE_PROJECT_NAME=$project"
  echo "POSTGRES_PASSWORD=$admin"
  echo "PATCHY_DB_PASSWORD=$app"
  echo "PATCHY_PORT=${PATCHY_PORT:-8470}"
  if [ -n "${PATCHY_IMAGE-}" ]; then echo "PATCHY_IMAGE=$PATCHY_IMAGE"; fi
} >"$temp"
# A failed first pull must leave a fresh folder ready for another install.
# Restore has already checked its original image, which can be a local image ID.
if [ "${1-}" != --prepare ]; then
  docker compose --env-file "$temp" -f compose.yaml pull --policy missing
fi
ln "$temp" .env || fail "Could not create .env. No existing settings were replaced."
[ "${1-}" = --prepare ] && exit 0

docker compose -f compose.yaml up -d --pull never --wait --wait-timeout 120
until=$(($(date +%s) + 90))
while [ "$(date +%s)" -lt "$until" ]; do
  link=$(docker compose -f compose.yaml logs --no-log-prefix --no-color patchy | grep '^Set up Patchy at ' | tail -1)
  if [ -n "$link" ]; then echo "$link"; exit 0; fi
  sleep 1
done
fail "No setup link yet. Check docker compose logs patchy. Keep .env and both volumes."
