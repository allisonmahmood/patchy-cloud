#!/bin/sh
# Linux, local Docker and the bundled compose.yaml only. Don't run other Docker
# commands against the project or write to its databases while this runs.
set -eu
umask 077
unset COMPOSE_FILE COMPOSE_ENV_FILES POSTGRES_PASSWORD PATCHY_DB_PASSWORD PATCHY_PUBLIC_BASE_URL PATCHY_BIND_ADDRESS
fail() { echo "$*" >&2; exit 1; }
compose() { docker compose --progress quiet -f compose.yaml "$@"; }
pg() { compose exec -T postgres "$@"; }
version() { docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' "$1"; }
lock() {
  case "$1" in ''|*[!a-z0-9_-]*) fail "Invalid Compose project name." ;; esac
  exec 9>>"/tmp/patchy-update-$1.lock"
  flock -n 9 || fail "An update or restore already holds the lock for $1."
}
[ -f compose.yaml ] && [ -f install.sh ] || fail "Run beside compose.yaml and install.sh."
pg_image=postgres:18

# Check both the requested configuration and the live containers. Never print
# either JSON document. The service environments contain the operator's secrets.
check_layout() {
  plan=$(compose config --format json)
  current='[]'
  if [ "$#" -gt 1 ]; then
    ours=$(docker ps -aq --no-trunc --filter "label=com.docker.compose.project=$project")
    using=$(docker ps -aq --no-trunc --filter "volume=${project}_data" --filter "volume=${project}_postgres")
    ids=$(printf '%s\n%s\n' "$ours" "$using" | sort -u)
    [ "$ids" = "$(printf '%s\n' "$server" "$postgres" | sort)" ] || fail "Unexpected containers in this project or using its volumes."
    current=$(docker inspect "$server" "$postgres")
  fi
  printf '[%s,%s]' "$plan" "$current" | docker run --rm -i --pull never --network none --entrypoint bun "$1" -e '
    const [plan, live] = JSON.parse(await Bun.stdin.text());
    const {services, volumes, name} = plan;
    function requireStock(ok) { if (!ok) throw new Error("Custom storage or services. Follow Updating by hand in docs/OPERATIONS.md."); }
    requireStock(Object.keys(services).sort().join() === "patchy,postgres" && services.postgres.image === "postgres:18");
    const settings = services.patchy.environment;
    for (const [service, key, path] of [["patchy","data","/data"], ["postgres","postgres","/var/lib/postgresql"]]) {
      const expected = name + "_" + key;
      const mounts = services[service].volumes;
      requireStock(mounts.length === 1 && mounts[0].type === "volume" && mounts[0].target === path &&
        mounts[0].source === key && !mounts[0].read_only && volumes[key].name === expected && Object.keys(volumes[key]).length === 1);
      const c = live.find(c => c.Config.Labels["com.docker.compose.service"] === service);
      if (live.length) requireStock(c && c.Mounts.length === 1 && c.Mounts[0].Name === expected && c.Mounts[0].Destination === path && c.Mounts[0].RW);
    }
    const password = services.postgres.environment.PATCHY_DB_PASSWORD;
    requireStock(password && password !== services.postgres.environment.POSTGRES_PASSWORD);
    for (const env of [settings, ...live.slice(0,1).map(c => Object.fromEntries(c.Config.Env.map(v => v.split(/=(.*)/s))))]) {
      for (const [key, role, path] of [["DATABASE_URL","platform","/patchy"],["PATCHY_COMPANY_DB_ADMIN_URL","provisioning","/postgres"],["PATCHY_COMPANY_DB_URL","data",""]])
        requireStock(env[key] === "postgres://patchy_" + role + ":" + password + "@postgres:5432" + path);
      requireStock(!env.PATCHY_DATA_DIR && !env.PATCHY_STORAGE_DIR);
    }
  '
}

# A manifest covers the image, the complete database inventory, each dump and
# the data archive. Derive filenames from the inventory, never from a checksum file.
checksums() (
  cd "$backup"
  set -- image databases data.tar.gz
  while IFS= read -r db; do
    printf '%s\n' "$db" | grep -Eq '^(patchy|patchy_company_[a-z0-9]{24})$' || fail "Invalid database name."
    set -- "$@" "$db.dump"
  done < databases
  sha256sum "$@"
)
verify() {
  [ -s "$backup/$1" ] && [ -s "$backup/image" ] && [ -s "$backup/databases" ] || fail "Incomplete backup."
  [ "$(head -1 "$backup/databases")" = patchy ] || fail "Missing platform database."
  sums=$(checksums) || fail "Incomplete backup."
  [ "$sums" = "$(cat "$backup/$1")" ] || fail "Backup checksums do not match."
  tar -tzf "$backup/data.tar.gz" >/dev/null
  while IFS= read -r db; do
    docker run --rm -i --network none --entrypoint pg_restore "$pg_image" -f /dev/null <"$backup/$db.dump"
  done <"$backup/databases"
}

# After the new server could have migrated, no previous image may start here.
start() {
  export PATCHY_IMAGE="$1"
  compose up -d --no-deps --wait --wait-timeout 600 patchy || return 1
  id=$(compose ps -q patchy) || return 1
  [ "$(docker inspect -f '{{.Image}}' "$id")" = "$1" ] || return 1
  docker exec "$id" bun -e '
    const response = await fetch("http://127.0.0.1:3000/api/release", {signal: AbortSignal.timeout(10000)});
    process.exit(response.ok && (await response.json()).release === process.argv[1] ? 0 : 1);
  ' "$2"
}

if [ "${1-}" = --restore ] && [ "$#" = 2 ]; then
  backup=$(cd "$2" && pwd -P)
  verify manifest
  grep -Eq '^([a-z0-9._:/-]+@)?sha256:[a-f0-9]{64}$' "$backup/image" || fail "Invalid backup image."
  original=$(cat "$backup/image")
  case "$original" in
    *@sha256:*) docker image inspect "$original" >/dev/null 2>&1 || docker pull "$original" ;;
    sha256:*) ;; # Local builds need the original on this Docker host.
    *) fail "Unrecognized backup image." ;;
  esac
  image=$(docker image inspect -f '{{.Id}}' "$original") || fail "Load the original image before restoring."
  release=$(version "$image")
  project="patchy-restore-$(sha256sum <"$backup/manifest" | cut -c1-12)"
  lock "$project"
  mkdir "$project" || fail "Restore folder $project already exists."
  cp compose.yaml install.sh update.sh "$project/"
  cd "$project"
  export COMPOSE_PROJECT_NAME="$project" PATCHY_IMAGE="$original"
  sh install.sh --prepare
  if [ -f ../.env.instance ]; then cp ../.env.instance .; fi
  check_layout "$image"
  compose up -d --wait --wait-timeout 120 postgres
  while IFS= read -r db; do
    if [ "$db" = patchy ]; then
      pg pg_restore -U postgres --exit-on-error --single-transaction -d patchy <"$backup/$db.dump"
    else
      pg pg_restore -U postgres --exit-on-error --create -d postgres <"$backup/$db.dump"
    fi
  done <"$backup/databases"
  compose run --rm --no-deps -T --user 0 --entrypoint tar patchy -xzpf - --keep-old-files -C /data <"$backup/data.tar.gz"
  start "$image" "$release" || { compose stop patchy; fail "Check the restored project in $project. The original is unchanged."; }
  echo "Restored Patchy $release in $project. Check it before switching traffic."
  exit 0
fi
if [ "$#" != 0 ] && { [ "$#" != 1 ] || [ "$1" != --backup ]; }; then
  fail "Usage: sh update.sh [--backup | --restore backups/<folder>]"
fi
[ -f .env ] || fail "Missing .env. Run in the installed project's folder."
config=$(compose config)
project=$(printf '%s\n' "$config" | sed -n 's/^name: //p')
lock "$project"
server=$(compose ps -q patchy)
postgres=$(compose ps -q postgres)
[ -n "$server" ] && [ -n "$postgres" ] || fail "Both services must be running. A failed upgrade needs a verified backup and --restore."
old=$(docker inspect -f '{{.Image}}' "$server")
before=$(version "$old")
check_layout "$old" live
# Record the old digest before pulling, while the tag still refers to it.
original=$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$old" | sed -n '/\/.*@sha256:/p' | head -1)
if [ "$#" = 0 ]; then
  named=$(compose config --images patchy | grep -vxF "$pg_image")
  case "$named" in */*) compose pull --quiet patchy ;; esac
  image=$(docker image inspect -f '{{.Id}}' "$named")
  release=$(version "$image")
  if [ "$image" = "$old" ]; then echo "Already running Patchy $before."; exit 0; fi
  for v in "$before" "$release"; do
    printf '%s\n' "$v" | grep -Eq '^0\.[0-9]+\.0$' || fail "Unrecognized release."
  done
  [ "$(printf '%s\n' "$before" "$release" | sort -V | tail -1)" = "$release" ] || fail "Refusing a downgrade."
  echo "Updating Patchy $before to $release."
fi
mkdir -p backups
backup=$(mktemp -d "backups/$(date -u +%Y%m%dT%H%M%SZ)-$before-XXXXXX")
echo "Backing up Patchy $before in $backup."
printf '%s\n' "${original:-$old}" >"$backup/image"
databases() {
  pg psql -U postgres -d postgres -XAt -v ON_ERROR_STOP=1 -c "
    SELECT CASE WHEN datname = 'patchy' AND pg_get_userbyid(datdba) = 'patchy_platform'
      OR datname ~ '^patchy_company_[a-z0-9]{24}$' AND pg_get_userbyid(datdba) = 'patchy_data'
      THEN datname ELSE 'unexpected database or owner' END
    FROM pg_database WHERE datname NOT IN ('postgres','template0','template1') ORDER BY datname;"
}
trap 'echo "Backup failed. Restarting the original server." >&2; docker start "$server" >/dev/null' EXIT
trap 'exit 1' HUP INT TERM
docker stop "$server" >/dev/null
databases >"$backup/databases"
while IFS= read -r db; do
  case "$db" in patchy|patchy_company_*) ;; *) fail "Unexpected database or owner. Update by hand." ;; esac
  pg pg_dump -U postgres -Fc -d "$db" </dev/null >"$backup/$db.dump"
done <"$backup/databases"
docker run --rm --pull never --network none --user 0 --volumes-from "$server:ro" --entrypoint tar "$old" \
  -C /data -czf - . >"$backup/data.tar.gz"
again=$(databases)
[ "$again" = "$(cat "$backup/databases")" ] || fail "Database inventory changed."
checksums >"$backup/manifest.new"
verify manifest.new
mv "$backup/manifest.new" "$backup/manifest"
if [ "${1-}" = --backup ]; then
  trap - EXIT
  compose start --wait --wait-timeout 600 patchy
  echo "Patchy $before is running. Keep $backup private."
  exit 0
fi
trap 'compose stop patchy || echo "Check that Patchy has stopped." >&2; echo "Check the logs. Recover with sh update.sh --restore $backup" >&2' EXIT
start "$image" "$release" || exit 1
trap - EXIT
echo "Patchy $release is running. Keep $backup private."
