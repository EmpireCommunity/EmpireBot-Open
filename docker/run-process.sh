#!/bin/sh
# Runs bot or web under "restart: unless-stopped", which brings them back after a reboot but cannot choose by exit
# code and forgets how often a process failed. This decides what each ending costs:
#   78 (configuration refused, docs/contracts/runtime.md): stays up doing nothing, so a secret that cannot work is
#       not tried over and over. It shows as unhealthy until someone fixes the configuration and restarts it.
#   any other ending that nobody asked for, exit code 0 included: runs the process again after a wait. The wait
#       starts at 90 s and doubles with each failure up to 30 min. A run of 10 min or more starts over at 90 s.
#   a stop requested with SIGTERM or SIGINT: passed on, and the exit code of the process is kept.
# Why: Discord allows 1000 IDENTIFY calls (session starts) in 24 hours, then ends every session and resets the bot
# token (https://docs.discord.com/developers/events/gateway#identifying). With these numbers a process that always
# fails starts about 50 times a day, and one that always fails just after 10 min about 125 times.
# The count lives in this process, so restarting the container starts over: that is a person deciding to retry.
# It needs an init process as PID 1 ("init: true" in compose.yaml).
set -u

FIRST_DELAY_SECONDS=90
MAX_DELAY_SECONDS=1800
STABLE_RUN_SECONDS=600

stop() {
  stopping=yes
  if [ -n "$child" ]; then kill -TERM "$child" 2>/dev/null; fi
}

delay=$FIRST_DELAY_SECONDS
while :; do
  child=''
  stopping=''
  trap stop TERM INT

  started=$(date +%s)
  "$@" &
  child=$!
  # A stop that arrived before the process existed is passed on now.
  if [ -n "$stopping" ]; then stop; fi
  wait "$child"
  code=$?
  # A trapped signal ends wait early: keep waiting for the process itself.
  while kill -0 "$child" 2>/dev/null; do
    wait "$child"
    code=$?
  done
  # From here on a stop ends this script at once, in the middle of a wait too.
  trap - TERM INT

  if [ -n "$stopping" ]; then
    exit "$code"
  fi
  if [ "$code" -eq 78 ]; then
    echo "configuration refused (exit code 78): fix it, then restart this container" >&2
    exec sleep infinity
  fi

  if [ $(($(date +%s) - started)) -ge "$STABLE_RUN_SECONDS" ]; then
    delay=$FIRST_DELAY_SECONDS
  fi
  echo "process ended with exit code $code: starting it again in $delay seconds" >&2
  sleep "$delay"
  delay=$((delay * 2))
  if [ "$delay" -gt "$MAX_DELAY_SECONDS" ]; then
    delay=$MAX_DELAY_SECONDS
  fi
done
