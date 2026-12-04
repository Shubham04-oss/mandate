-- ORY-276: a consumer that calls an outside service claims its events and commits before the
-- call, so no transaction or pooled connection is held across it. A claim lapses at
-- `claimed_until`, so an attempt that crashed or failed is taken again; null is done, as is
-- every row from before this migration.
-- Bounded wait: the ALTER queues behind open handler transactions, and every inbox insert behind it.
set local lock_timeout = '10s';
alter table events_inbox add column claimed_until timestamptz;

-- The app role still only inserts into the inbox; claims move only through these functions, which
-- never turn a done row back into a claim.

-- Claims each id that is neither done nor held by a live claim. Returns every id with its state:
-- 'claimed' (this attempt's now), 'done' (skip it) or 'held' (another attempt's; retry later).
create function claim_events(p_consumer text, p_ids uuid[], p_lease_secs integer)
returns table (event_id uuid, state text)
language sql security definer set search_path = public, pg_temp as $$
  with ids as (select distinct unnest(p_ids) as id),
  taken as (
    insert into events_inbox as i (consumer, event_id, claimed_until)
    select p_consumer, ids.id, now() + make_interval(secs => p_lease_secs) from ids
    on conflict (consumer, event_id) do update set claimed_until = excluded.claimed_until
      where i.claimed_until <= now()
    returning i.event_id)
  -- The outer read sees the table as it was before `taken`: a row there already is done or held.
  select ids.id,
    case
      when ids.id in (select t.event_id from taken t) then 'claimed'
      when exists (select from events_inbox e where e.consumer = p_consumer
                   and e.event_id = ids.id and e.claimed_until is null) then 'done'
      else 'held'
    end
  from ids;
$$;
revoke all on function claim_events(text, uuid[], integer) from public;

-- The outside call succeeded: the events are done, and every later delivery skips them.
create function finish_events(p_consumer text, p_ids uuid[]) returns void
language sql security definer set search_path = public, pg_temp as $$
  update events_inbox set claimed_until = null
   where consumer = p_consumer and event_id = any(p_ids) and claimed_until is not null;
$$;
revoke all on function finish_events(text, uuid[]) from public;

-- The outside call failed: the claims lapse now, so the redelivery takes them at once.
create function release_events(p_consumer text, p_ids uuid[]) returns void
language sql security definer set search_path = public, pg_temp as $$
  update events_inbox set claimed_until = now()
   where consumer = p_consumer and event_id = any(p_ids) and claimed_until > now();
$$;
revoke all on function release_events(text, uuid[]) from public;
