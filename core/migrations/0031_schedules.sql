-- Schedules and their runs (docs/tools.md 4 and 6). EventBridge Scheduler holds the timer; these
-- rows are the authority the fire reader and the gate check.
create table schedules (
  tenant_id text not null,
  id uuid not null,
  agent text not null,
  created_by text not null,
  title text not null,
  -- The task each run is given; shown in the approval that created it.
  prompt text not null,
  -- A 5-field cron and its IANA zone, or a one-time run_at.
  cron text,
  timezone text not null,
  run_at timestamptz,
  target text not null check (target in ('web', 'slack')),
  space text,
  run_mode text not null check (run_mode in ('read_only', 'writes_ask', 'read_write')),
  state text not null check (state in ('active', 'paused', 'removed')),
  -- Bumped on every change; a firing for an older generation starts nothing.
  generation int not null default 1,
  -- The approval spent to create it, if one was asked.
  approval uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  removed_at timestamptz,
  primary key (tenant_id, id),
  check ((cron is null) <> (run_at is null)),
  check ((target = 'web') = (space is null))
);
create index schedules_agent on schedules (tenant_id, agent) where state <> 'removed';
create index schedules_creator on schedules (tenant_id, created_by) where state <> 'removed';

-- One row per firing, started or skipped; the unique key makes a redelivered firing a no-op.
create table schedule_runs (
  tenant_id text not null,
  id uuid not null,
  schedule uuid not null,
  scheduled_for timestamptz not null,
  outcome text not null check (outcome in ('started', 'skipped_overlap', 'skipped_inactive',
    'failed')),
  conversation uuid,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  primary key (tenant_id, id),
  unique (tenant_id, schedule, scheduled_for)
);
create index schedule_runs_recent on schedule_runs (tenant_id, schedule, started_at desc);

alter table conversations add column schedule_run uuid;
-- An approval asked by a scheduled run; only that run can spend it.
alter table approvals add column run uuid;
-- Who a call ran as; member is the accountable person (the schedule's creator for 'agent').
alter table audit add column principal_kind text not null default 'member'
  check (principal_kind in ('member', 'agent'));
alter table audit add column run uuid;

do $$
declare t text;
begin
  foreach t in array array['schedules','schedule_runs'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy tenant_isolation on %I
      using (tenant_id = current_setting('mandate.tenant', true))
      with check (tenant_id = current_setting('mandate.tenant', true))$p$, t);
  end loop;
end $$;
