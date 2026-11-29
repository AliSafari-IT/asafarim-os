#!/bin/sh
# QA only (deploy/compose.qa.yml): identity's own database for local sign-in, owned by its own role. Runs once, on
# qa-os-postgres's first start (an empty volume). Production's identity reads the platform's accounts instead.
set -eu
: "${IDENTITY_DB_PASSWORD:?IDENTITY_DB_PASSWORD is not set}"
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres -v pw="$IDENTITY_DB_PASSWORD" <<'SQL'
CREATE ROLE identity LOGIN PASSWORD :'pw';
CREATE DATABASE identity OWNER identity;
REVOKE CONNECT ON DATABASE identity FROM PUBLIC;
SQL
