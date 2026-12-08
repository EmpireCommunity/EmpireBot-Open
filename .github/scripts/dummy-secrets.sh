#!/usr/bin/env bash
# Throwaway secret files for CI, random per run and never printed. Not for a real installation: see the header
# of compose.yaml. It refuses to touch an existing secrets folder.
set -euo pipefail

mkdir -m 700 secrets
for name in postgres_password db_migrator_password db_bot_password db_web_password session_key pseudonym_key \
  discord_bot_token discord_client_secret; do
  openssl rand -hex 32 | tr -d '\n' >"secrets/$name"
done
chmod 444 secrets/*
