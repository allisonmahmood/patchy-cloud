-- Patchy's three logins and its platform database, for a self-hosted instance on a Postgres of your
-- own (docs/OPERATIONS.md › Postgres roles; ADR-0009 says what each login is for). The compose
-- file's own Postgres makes the same logins itself. Run it once, as a superuser or as a login with
-- CREATEROLE and CREATEDB, with psql filling in the three passwords:
--
--   psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -v platform_password="$PLATFORM_PASSWORD" \
--     -v provisioning_password="$PROVISIONING_PASSWORD" -v data_password="$DATA_PASSWORD" \
--     -f self-hosted/roles.sql
--
-- One statement per line ending in a semicolon: the tests make their logins with this file too.
--
-- A login with CREATEROLE but not SUPERUSER may make a role a database's owner only once it may
-- SET ROLE to it: this has each role it makes granted to it that way. A superuser needs nothing.
SET createrole_self_grant = 'set';
-- Owns the platform database and migrates it at every start.
CREATE ROLE patchy_platform LOGIN PASSWORD :'platform_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
-- Owns each company database and does everything in it: its tables, files and inventory.
CREATE ROLE patchy_data LOGIN PASSWORD :'data_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
-- Makes each company database, owned by patchy_data. It may SET ROLE to patchy_data, as dropping
-- one takes, and inherits none of patchy_data's access.
CREATE ROLE patchy_provisioning LOGIN PASSWORD :'provisioning_password' CREATEDB NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
GRANT patchy_data TO patchy_provisioning WITH SET TRUE, INHERIT FALSE;
CREATE DATABASE patchy OWNER patchy_platform;
-- Only its owner connects to the platform database, as only patchy_data connects to a company's.
SET ROLE patchy_platform;
REVOKE ALL ON DATABASE patchy FROM PUBLIC;
RESET ROLE;
