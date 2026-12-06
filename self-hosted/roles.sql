-- Patchy's three logins and its empty platform database (docs/OPERATIONS.md › Postgres roles;
-- ADR-0009 says what each login is for). The compose file carries this file as its patchy-roles
-- config, which its Postgres runs once, when its volume is new. On a Postgres of your own, run it
-- once as a superuser, or as a login with CREATEROLE and CREATEDB, then give each login its
-- password with psql's \password, which sends Postgres only a SCRAM verifier:
--
--   psql "host=<host> user=<admin> dbname=postgres" -v ON_ERROR_STOP=1 -f roles.sql
--
-- It names no password, and holds no dollar sign, which compose would read as a variable. One
-- statement per line ending in a semicolon: the tests make their logins with this file too.
--
-- A login with CREATEROLE but not SUPERUSER may make a role a database's owner only once it may
-- SET ROLE to it: this has each role it makes granted to it that way. A superuser needs nothing.
SET createrole_self_grant = 'set';
-- Owns the platform database and migrates it at every start.
CREATE ROLE patchy_platform LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
-- Owns each company database and does everything in it: its tables, files and inventory.
CREATE ROLE patchy_data LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
-- Makes each company database, owned by patchy_data. It may SET ROLE to patchy_data, as dropping
-- one takes, and inherits none of patchy_data's access.
CREATE ROLE patchy_provisioning LOGIN CREATEDB NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
GRANT patchy_data TO patchy_provisioning WITH SET TRUE, INHERIT FALSE;
-- From template0, so nothing a cluster's template1 holds, such as a table named like one of
-- Patchy's, is copied into it.
CREATE DATABASE patchy OWNER patchy_platform TEMPLATE template0;
-- Only its owner connects to the platform database, as only patchy_data connects to a company's.
SET ROLE patchy_platform;
REVOKE ALL ON DATABASE patchy FROM PUBLIC;
RESET ROLE;
