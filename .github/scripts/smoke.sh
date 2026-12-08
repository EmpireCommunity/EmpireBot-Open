#!/usr/bin/env bash
# Starts the Compose stack with the secrets in ./secrets and no outside network: postgres creates the roles,
# migrate ends with 0, web turns healthy, bot reaches the database, and both stop with 0 on SIGTERM. None of
# the secret values may appear in the logs of migrate, bot or web.
set -euo pipefail

# Its own project name: the volumes removed at the end are never those of an installation.
compose=(docker compose --project-name empirebot-smoke --file compose.yaml --file .github/compose.ci.yaml)

# Names, never values, the secret files whose content is in the logs of the application processes.
leaked_secrets() {
  local logs file found=0
  logs="$("${compose[@]}" logs --no-color migrate bot web)" || return 2
  # An empty log would make the search below pass without having looked at anything.
  [[ -n "$logs" ]] || { echo "there are no logs to check" >&2; return 2; }
  for file in secrets/*; do
    # grep reads the value from the file, so it never appears in a command line.
    if grep --quiet --fixed-strings --file="$file" <<<"$logs"; then
      echo "the value of $file is in the logs" >&2
      found=1
    fi
  done
  return "$found"
}

finish() {
  local status=$?
  if ((status != 0)); then
    "${compose[@]}" ps --all || true
    # The logs are printed only when they are known to hold no secret value.
    if leaked_secrets; then
      "${compose[@]}" logs --no-color --tail 100 || true
    fi
  fi
  "${compose[@]}" down --volumes --timeout 30 || true
  exit "$status"
}
trap finish EXIT

# health <service> <port> <JavaScript condition over r (response) and b (JSON body)>
health() {
  "${compose[@]}" exec --no-TTY "$1" node -e "
    fetch('http://127.0.0.1:$2/health')
      .then(async (r) => { const b = await r.json(); process.exit(($3) ? 0 : 1); })
      .catch(() => process.exit(1));
  "
}

wait_for() {
  local attempt
  for attempt in {1..60}; do
    health "$@" 2>/dev/null && return 0
    sleep 2
  done
  echo "$1 did not pass its health check in $attempt attempts" >&2
  return 1
}

exit_code() {
  docker inspect --format '{{.State.ExitCode}}' "$("${compose[@]}" ps --all --quiet "$1")"
}

"${compose[@]}" up --detach --no-build

wait_for web 8082 'r.status === 200'
# Without a real token the gateway never connects, so only the database check of the bot is required.
wait_for bot 8081 'b.checks.database === true'
[[ "$(exit_code migrate)" == 0 ]] || { echo "migrate did not end with 0" >&2; exit 1; }

"${compose[@]}" stop --timeout 30 bot web
for service in bot web; do
  code="$(exit_code "$service")"
  [[ "$code" == 0 ]] || { echo "$service ended with $code after SIGTERM" >&2; exit 1; }
done
leaked_secrets
echo "smoke: migrate, bot and web started and stopped cleanly, with no secret value in their logs"
