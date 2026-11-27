-- Run AFTER schema.sql in Supabase SQL Editor. Existing ownerless rules stay private to the operator.
begin;
alter table public.watch_rules add column if not exists user_id uuid references auth.users(id) on delete cascade;
create index if not exists watch_rules_user on public.watch_rules(user_id);

create or replace function public.validate_user_watch_rule()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.user_id is not null then
    if tg_op = 'UPDATE' and new.user_id is distinct from old.user_id then
      raise exception 'Rule ownership cannot be changed';
    end if;
    if new.provider not in ('tigerair', 'google-flights') or new.currency <> 'TWD' or
       new.origin !~ '^[A-Z]{3}$' or new.destination !~ '^[A-Z]{3}$' or new.origin = new.destination or
       new.adults not between 1 and 9 or new.new_low_days not between 1 and 365 or
       (new.return_date is not null and new.return_date < new.departure_date) or
       (new.target_price is not null and (new.target_price < 0 or new.target_price::text = 'NaN')) or
       (new.drop_amount is not null and (new.drop_amount <= 0 or new.drop_amount::text = 'NaN')) or
       (new.drop_percent is not null and (new.drop_percent <= 0 or new.drop_percent > 100 or new.drop_percent::text = 'NaN')) or
       (new.baggage_estimate is not null and (new.baggage_estimate < 0 or new.baggage_estimate::text = 'NaN')) then
      raise exception 'Invalid monitoring rule';
    end if;
    -- Turning a rule back on clears an automatic pause; its old failures no longer count.
    if tg_op = 'UPDATE' and new.enabled and not old.enabled then
      new.disabled_reason = null; new.disabled_at = null; new.disabled_by_job = null;
    end if;
    if tg_op = 'INSERT' then
      if new.departure_date < (now() at time zone 'Asia/Taipei')::date then raise exception 'Departure date is in the past'; end if;
      perform pg_advisory_xact_lock(hashtextextended(new.user_id::text, 1));
      if (select count(*) from public.watch_rules where user_id = new.user_id) >= 10 then
        raise exception 'Each account can have at most 10 rules';
      end if;
    end if;
    new.updated_at = now();
  end if;
  return new;
end;
$$;
revoke all on function public.validate_user_watch_rule() from public, anon, authenticated;
drop trigger if exists validate_user_rule on public.watch_rules;
create trigger validate_user_rule before insert or update on public.watch_rules for each row execute function public.validate_user_watch_rule();

-- Exact column grants prevent browser writes to ownership on update or server-managed fields.
revoke all on public.watch_rules, public.price_history, public.alerts, public.monitor_locks from anon, authenticated;
grant select, delete on public.watch_rules to authenticated;
grant insert (user_id, provider, airline, origin, destination, departure_date, return_date, adults, currency, target_price, notify_new_low, new_low_days, drop_amount, drop_percent, enabled, baggage_estimate) on public.watch_rules to authenticated;
grant update (airline, origin, destination, departure_date, return_date, adults, target_price, notify_new_low, new_low_days, drop_amount, drop_percent, enabled, baggage_estimate) on public.watch_rules to authenticated;
grant select on public.price_history to authenticated;
grant select (id, watch_rule_id, price, type, status, created_at, sent_at) on public.alerts to authenticated;
drop policy if exists own_rules on public.watch_rules;
create policy own_rules on public.watch_rules for all to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists own_history on public.price_history;
create policy own_history on public.price_history for select to authenticated using (exists (select 1 from public.watch_rules r where r.id = watch_rule_id and r.user_id = (select auth.uid())));
drop policy if exists own_alerts on public.alerts;
create policy own_alerts on public.alerts for select to authenticated using (exists (select 1 from public.watch_rules r where r.id = watch_rule_id and r.user_id = (select auth.uid())));

-- Only the worker can resolve a current, confirmed account address for an owned rule.
create or replace function public.monitor_recipient(p_rule uuid, p_owner uuid)
returns text language sql security definer set search_path = public as $$
  select u.email::text from public.watch_rules r join auth.users u on u.id = r.user_id
  where r.id = p_rule and r.user_id = p_owner and r.enabled and u.email_confirmed_at is not null;
$$;
revoke all on function public.monitor_recipient(uuid, uuid) from public, anon, authenticated;
grant execute on function public.monitor_recipient(uuid, uuid) to service_role;

-- One dashboard read serves both the visible history and the latest comparable quote
-- for each owned rule, even when a busy route fills all 100 history rows.
create index if not exists price_history_rule_time on public.price_history(watch_rule_id, checked_at desc, id desc);
-- A stored quote is comparable only while its rule still has the same search conditions.
-- Plain expression without a SET clause, so PostgreSQL can inline it into the callers below.
create or replace function public.quote_matches_rule(h public.price_history, r public.watch_rules)
returns boolean language sql immutable as $$
  select h.watch_rule_id=r.id and h.currency=r.currency
    and h.result->>'provider'=r.provider and coalesce(h.result->>'airline','IT')=r.airline
    and h.result->>'origin'=r.origin and h.result->>'destination'=r.destination
    and h.result->>'departureDate'=r.departure_date::text
    and (h.result->>'returnDate') is not distinct from r.return_date::text
    and h.result->>'adults'=r.adults::text
$$;
revoke all on function public.quote_matches_rule(public.price_history,public.watch_rules) from public,anon;
grant execute on function public.quote_matches_rule(public.price_history,public.watch_rules) to authenticated,service_role;
create or replace function public.dashboard_price_history(p_rule_id uuid default null)
returns table(id uuid, watch_rule_id uuid, price numeric, currency varchar, checked_at timestamptz,
  result jsonb, in_history boolean)
language sql stable security invoker set search_path=public as $$
  with recent as materialized (
    select h.id from public.price_history h
    where p_rule_id is null or h.watch_rule_id=p_rule_id
    order by h.checked_at desc,h.id desc limit 100
  ), latest as (
    select sample.id from public.watch_rules r
    cross join lateral (
      select h.id from public.price_history h where h.watch_rule_id=r.id and public.quote_matches_rule(h,r)
      order by h.checked_at desc,h.id desc limit 1
    ) sample where r.user_id=(select auth.uid())
  )
  select h.id,h.watch_rule_id,h.price,h.currency,h.checked_at,h.result,recent.id is not null
  from (select id from recent union select id from latest) chosen
  join public.price_history h on h.id=chosen.id left join recent on recent.id=chosen.id
  order by h.checked_at desc,h.id desc;
$$;
revoke all on function public.dashboard_price_history(uuid) from public,anon,authenticated;
grant execute on function public.dashboard_price_history(uuid) to authenticated;

-- One row per owned rule with comparable quotes: newest, the one before it, the lowest since the
-- current search conditions were set, and each Taipei day's lowest over the last 30 days.
create or replace function public.dashboard_price_trends()
returns table(watch_rule_id uuid, samples integer, first_checked_at timestamptz,
  latest_price numeric, latest_checked_at timestamptz, previous_price numeric, previous_checked_at timestamptz,
  lowest_price numeric, lowest_checked_at timestamptz, daily jsonb)
language sql stable security invoker set search_path=public as $$
  with matched as (
    select h.id,h.watch_rule_id,h.price,h.checked_at from public.watch_rules r
    join public.price_history h on h.watch_rule_id=r.id
    where r.user_id=(select auth.uid()) and public.quote_matches_rule(h,r)
  ), ranked as (
    select m.*,row_number() over (partition by m.watch_rule_id order by m.checked_at desc,m.id desc) newest,
      row_number() over (partition by m.watch_rule_id order by m.price,m.checked_at desc,m.id desc) cheapest
    from matched m
  ), days as (
    select m.watch_rule_id,jsonb_agg(jsonb_build_object('day',m.day,'low',m.low) order by m.day) daily
    from (select watch_rule_id,(checked_at at time zone 'Asia/Taipei')::date as day,min(price) low
      from matched where checked_at>=now()-interval '30 days' group by 1,2) m
    group by m.watch_rule_id
  )
  select k.watch_rule_id,count(*)::integer,min(k.checked_at),
    max(k.price) filter (where k.newest=1),max(k.checked_at) filter (where k.newest=1),
    max(k.price) filter (where k.newest=2),max(k.checked_at) filter (where k.newest=2),
    max(k.price) filter (where k.cheapest=1),max(k.checked_at) filter (where k.cheapest=1),
    coalesce(d.daily,'[]'::jsonb)
  from ranked k left join days d on d.watch_rule_id=k.watch_rule_id
  group by k.watch_rule_id,d.daily;
$$;
revoke all on function public.dashboard_price_trends() from public,anon,authenticated;
grant execute on function public.dashboard_price_trends() to authenticated;
commit;
notify pgrst, 'reload schema';
