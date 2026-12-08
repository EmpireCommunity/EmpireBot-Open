#!/bin/sh
# Runs bot or web under "restart: unless-stopped", which brings them back after a reboot but cannot choose by exit
# code. This decides what each ending costs:
#   78 (configuration refused, docs/contracts/runtime.md): stays up doing nothing, so the container is not
#       restarted over and over with a secret that cannot work. It shows as unhealthy until someone fixes the
#       configuration and restarts it.
#   any other failure: waits before ending, so a crash that repeats is retried slowly. Discord limits how many
#       times a day a bot may log in.
#   a stop requested with SIGTERM or SIGINT: passed on, and the exit code of the process is kept.
# It needs an init process as PID 1 ("init: true" in compose.yaml).
set -u

RETRY_DELAY_SECONDS=90

child=''
stopping=''
stop() {
  stopping=yes
  if [ -n "$child" ]; then kill -TERM "$child" 2>/dev/null; fi
}
trap stop TERM INT

"$@" &
child=$!
wait "$child"
code=$?
# A trapped signal ends wait early: keep waiting for the process itself.
while kill -0 "$child" 2>/dev/null; do
  wait "$child"
  code=$?
done
trap - TERM INT

if [ -n "$stopping" ] || [ "$code" -eq 0 ]; then
  exit "$code"
fi
if [ "$code" -eq 78 ]; then
  echo "configuration refused (exit code 78): fix it, then restart this container" >&2
  exec sleep infinity
fi
echo "process ended with exit code $code: ending in $RETRY_DELAY_SECONDS seconds" >&2
sleep "$RETRY_DELAY_SECONDS"
exit "$code"
