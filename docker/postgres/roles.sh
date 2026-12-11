#!/usr/bin/env bash
# Part 1, cluster level: the database roles and their passwords. Then applies database.sql (part 2) to
# POSTGRES_DB. The postgres image runs it once, when the data folder is empty; it is safe to run again, which is
# also how a rotated password file is applied:
#   docker compose exec -T postgres /docker-entrypoint-initdb.d/10-empirebot.sh
# Contract: docs/contracts/runtime.md, "Database roles".
set -euo pipefail

secrets_dir=${SECRETS_DIR:-/run/secrets}
database_sql=${DATABASE_SQL:-/usr/local/share/empirebot/database.sql}
database=${POSTGRES_DB:?POSTGRES_DB is required}
export PGOPTIONS='-c client_min_messages=warning'

sql() {
  psql -X -q -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" "$@"
}

# Prints the password held in a secret file; names the file, never the value, when it is unusable.
# The same rule as the processes apply: line feeds at the end are dropped, and then the value must not be empty,
# hold a control character (NUL included) or begin or end with a space. Nothing is trimmed.
read_password() {
  local file="$secrets_dir/$1" value LC_ALL=C
  [[ -r "$file" ]] || { echo "cannot read secret file $1" >&2; return 1; }
  # The shell drops NUL bytes when it reads, so they are counted in the file itself.
  (($(tr -cd '\0' <"$file" | wc -c) == 0)) ||
    { echo "secret file $1 holds a control character" >&2; return 1; }
  value=$(<"$file")
  [[ -n "$value" && "$value" != *[[:cntrl:]]* && "$value" != ' '* && "$value" != *' ' ]] ||
    { echo "secret file $1 must hold one non-empty line with no space around it" >&2; return 1; }
  printf '%s' "$value"
}

# ensure_role <name> <LOGIN|NOLOGIN> <connection limit>
ensure_role() {
  sql --dbname postgres -v role="$1" -v login="$2" -v connections="$3" <<'SQL'
SELECT format('CREATE ROLE %I', :'role')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'role') \gexec
ALTER ROLE :"role" :login NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  CONNECTION LIMIT :connections;
SQL
}

# set_password <role> <password>. \password hashes on the client, so no clear text reaches the server or its
# log. Without a terminal psql reads both answers from standard input; printf is a builtin, so the value never
# appears in a process list.
set_password() {
  local output
  output=$(printf '%s\n%s\n' "$2" "$2" | sql --dbname postgres -c "\\password $1" 2>&1) ||
    { echo "could not set the password of $1" >&2; return 1; }
}

# Every file is checked before anything is changed.
migrator_password=$(read_password db_migrator_password)
bot_password=$(read_password db_bot_password)
web_password=$(read_password db_web_password)

ensure_role empirebot_owner NOLOGIN -1
ensure_role empirebot_migrator LOGIN 5
ensure_role empirebot_bot LOGIN 20
ensure_role empirebot_web LOGIN 20

# The migrator inherits nothing: it has the owner's rights only after SET ROLE empirebot_owner.
sql --dbname postgres -c 'GRANT empirebot_owner TO empirebot_migrator WITH INHERIT FALSE, SET TRUE, ADMIN FALSE'

set_password empirebot_migrator "$migrator_password"
set_password empirebot_bot "$bot_password"
set_password empirebot_web "$web_password"

# The application roles connect to their own database only.
sql --dbname postgres -c 'REVOKE CONNECT, TEMPORARY ON DATABASE postgres, template1 FROM PUBLIC'

sql --dbname "$database" --single-transaction --file "$database_sql"

echo "empirebot: roles and database $database are ready"
