-- Run any time after schema.sql. Nothing else depends on this file and it can be re-run.
--
-- A Free-plan Supabase project is paused after about a week without requests. Every table and
-- function in this schema is revoked from anon, so a scheduled ping carrying only the publishable
-- key has nothing it is allowed to call, and a rejected request is a poor thing to rely on for
-- proof of activity. This function exists purely to give that ping a legal target.
begin;

-- Reads nothing and takes no argument, so exposing it to anon discloses nothing that the
-- response headers of any other request would not already give away.
create or replace function public.heartbeat()
returns timestamptz language sql stable set search_path = public as $$ select now() $$;
revoke all on function public.heartbeat() from public;
grant execute on function public.heartbeat() to anon, authenticated, service_role;

commit;
notify pgrst, 'reload schema';
