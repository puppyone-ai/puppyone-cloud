-- Additive: grant service_role column-level UPDATE on projects.appearance.
-- public.projects uses explicit per-column UPDATE grants for service_role so that
-- lifecycle_status stays protected by the project initialization control plane.
-- 20261208150000 added the appearance column without this grant, so every
-- Cloud Machine appearance save (PUT /projects/{id}, and POST /projects with an
-- appearance) failed with 42501 "permission denied for table projects".
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='2min';

GRANT UPDATE ("appearance") ON TABLE public.projects TO service_role;

COMMIT;
