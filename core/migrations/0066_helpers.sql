-- Helper agents (ORY-229): a pending item of kind 'tool_task' with this detail row. A helper is
-- its own run: its id is the run id the gate checks (schedules::live_run), it acts for the
-- parent's accountable member at the parent's run mode or stricter, in its own conversation
-- (`conversations.schedule_run` = the helper's id). Its end settles the item and its authority in
-- one transaction.
create table helpers (
  tenant_id text not null,
  id uuid not null,              -- = pending_items.id, and the helper's run id
  -- The parent's own run when the parent is one (a schedule's, a trigger's), else null.
  parent_run uuid,
  conversation uuid,
  title text not null,
  task text not null,
  run_mode text not null check (run_mode in ('read_only', 'writes_ask', 'read_write')),
  -- The parent's latest changed instructions, until the helper's session takes them.
  note text,
  -- The helper's last guarded message when it finished; never on the bus.
  result text,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  primary key (tenant_id, id)
);
create index helpers_conversation on helpers (tenant_id, conversation);

alter table helpers enable row level security;
alter table helpers force row level security;
create policy tenant_isolation on helpers
  using (tenant_id = current_setting('mandate.tenant', true))
  with check (tenant_id = current_setting('mandate.tenant', true));
