-- Run any time after schema.sql. Nothing else depends on this file and it can be re-run.
--
-- A Free-plan project can pause after a week of low database activity, even with some requests.
-- Give the independent heartbeat a legal database query without exposing application data.
-- This health check cannot guarantee exclusion from the Free-plan pause policy.
begin;

-- Reads nothing and takes no argument, so exposing it to anon discloses nothing that the
-- response headers of any other request would not already give away.
create or replace function public.heartbeat()
returns timestamptz language sql stable security invoker set search_path = pg_catalog as $$ select now() $$;
revoke all on function public.heartbeat() from public;
grant execute on function public.heartbeat() to anon, authenticated, service_role;

commit;
notify pgrst, 'reload schema';
