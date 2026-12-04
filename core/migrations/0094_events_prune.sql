-- Retention for event bookkeeping (ORY-278). The app role still cannot delete from the outbox; it
-- prunes only through this function, which deletes only rows sent more than 7 days ago (well past
-- the 24 h replay window, sign::MAX_AGE), so no caller can erase an unsent or replayable event.
-- Forced RLS binds the owner too, so the function opts in like the publisher, under this policy.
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
