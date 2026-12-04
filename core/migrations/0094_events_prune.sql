-- Retention for event bookkeeping (ORY-278). The app role still cannot delete from the outbox; it
-- prunes only through this function, which deletes only rows sent more than 7 days ago (well past
-- the 24 h replay window, sign::MAX_AGE), so no caller can erase an unsent or replayable event.
-- Forced RLS binds the owner too, so the function opts in like the publisher, under this policy.
-- Bounded wait: CREATE POLICY locks the outbox, and every outbox insert would queue behind it.
set local lock_timeout = '10s';
create policy publisher_prunes on outbox for delete
  using (current_setting('mandate.outbox_publisher', true) = 'on' and sent_at is not null);

create function prune_outbox(p_limit integer) returns bigint
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  prev text := current_setting('mandate.outbox_publisher', true);
  n bigint;
begin
  perform set_config('mandate.outbox_publisher', 'on', true);
  delete from outbox where (tenant_id, id) in (
    select tenant_id, id from outbox
    where sent_at is not null and sent_at < now() - interval '7 days'
    limit greatest(p_limit, 0));
  get diagnostics n = row_count;
  perform set_config('mandate.outbox_publisher', coalesce(prev, ''), true);
  return n;
end
$$;
revoke all on function prune_outbox(integer) from public;

-- The consumer inbox and quarantine log the same way: the app role only inserts, so a bug can't
-- erase the inbox row that skips a redelivery (inside 24 h) or the record of a forged message.
create function prune_events_inbox(p_limit integer) returns bigint
language sql security definer set search_path = public, pg_temp as $$
  with gone as (
    delete from events_inbox where (consumer, event_id) in (
      select consumer, event_id from events_inbox
      where at < now() - interval '7 days'
      limit greatest(p_limit, 0))
    returning 1)
  select count(*) from gone;
$$;
revoke all on function prune_events_inbox(integer) from public;

create function prune_events_quarantine(p_limit integer) returns bigint
language sql security definer set search_path = public, pg_temp as $$
  with gone as (
    delete from events_quarantine where id in (
      select id from events_quarantine
      where at < now() - interval '30 days'
      limit greatest(p_limit, 0))
    returning 1)
  select count(*) from gone;
$$;
revoke all on function prune_events_quarantine(integer) from public;
