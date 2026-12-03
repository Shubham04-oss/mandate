-- no-transaction
-- ORY-222: rows from before ORY-219 have no `audit.conversation`. Fill it from the row's approval
-- or scheduled run, as Activity's fallback reads it (an opaque, non-uuid approval reference names
-- no chat), so a team's Activity can match chats on that column and its index alone.
-- One statement, outside a transaction, so it can commit after each batch of 5,000 ids: no lock
-- or snapshot is held for long. A rerun fills nothing twice. Forced RLS binds the migration role
-- (it bypasses no policy on RDS), so each batch names its tenant; every tenant has a `tenants` row.
-- Additive only: the previous release reads the same chat through its fallback.
do $$
declare
  t text;
  lo bigint;
  hi bigint;
begin
  for t in select id from tenants order by id loop
    lo := 0;
    loop
      perform set_config('mandate.tenant', t, true);
      select max(id) into hi from (
        select id from audit where tenant_id = t and id > lo order by id limit 5000) b;
      exit when hi is null;
      update audit u set conversation = f.conversation
      from (
        select o.id, coalesce(case when pg_input_is_valid(a.conversation, 'uuid')
          then a.conversation::uuid end, sr.conversation) as conversation
        from audit o
        left join approvals a on a.tenant_id = o.tenant_id and a.id = o.approval_id
        left join schedule_runs sr on sr.tenant_id = o.tenant_id and sr.id = o.run
        where o.tenant_id = t and o.id > lo and o.id <= hi and o.conversation is null
          and o.decision in ('run', 'ask', 'refuse')
      ) f
      where u.tenant_id = t and u.id = f.id and f.conversation is not null;
      lo := hi;
      commit;
    end loop;
  end loop;
end $$;
