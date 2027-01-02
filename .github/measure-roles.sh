#!/bin/sh
# Creates the database roles. Runs in the PostgreSQL entrypoint, i.e. exactly once on an empty data volume.
#
# Why here and not in a migration: a role cannot be created by the role that
# is meant to lack CREATEROLE, and migrations must run without superuser. With
# an existing volume this script is skipped by the image, so a second start
# changes nothing. It is also safe to re-run by hand (creation is conditional,
# attributes and passwords are re-applied), e.g. after rotating a password:
#   docker compose exec db sh /docker-entrypoint-initdb.d/00-rollen.sh
#
#   buketz_migrator  owns the database and schemas, runs Flyway; not used by the app
#   buketz_app       runtime role: DML only via default privileges (see V1 migration)
#
# Neither role gets SUPERUSER, BYPASSRLS, CREATEROLE or CREATEDB.
set -e

: "${MIGRATOR_PASSWORD:?MIGRATOR_PASSWORD is missing, roles are not created}"
: "${APP_PASSWORD:?APP_PASSWORD is missing, roles are not created}"

psql -v ON_ERROR_STOP=1 \
     --username "$POSTGRES_USER" \
     --dbname "$POSTGRES_DB" \
     -v db="$POSTGRES_DB" \
     -v migrator="$MIGRATOR_PASSWORD" \
     -v app="$APP_PASSWORD" <<'EOSQL'
SELECT 'CREATE ROLE buketz_migrator LOGIN'
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'buketz_migrator') \gexec
SELECT 'CREATE ROLE buketz_app LOGIN'
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'buketz_app') \gexec

ALTER ROLE buketz_migrator LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB PASSWORD :'migrator';
ALTER ROLE buketz_app      LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB PASSWORD :'app';

-- Objects live in the schema "app"; the runtime role resolves names there only.
ALTER ROLE buketz_app SET search_path = app;

-- Owner instead of merely privileged: the migrator can alter what it creates.
ALTER DATABASE :"db" OWNER TO buketz_migrator;
ALTER SCHEMA public OWNER TO buketz_migrator;

-- Flyway keeps its history table in public; the runtime role must not see it.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE CONNECT ON DATABASE :"db" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db" TO buketz_migrator, buketz_app;
EOSQL
