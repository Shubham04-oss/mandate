-- Composio triggers (docs/tools.md 18.8): which trigger types an app allows, the triggers people
-- set, the RLS-free route from Composio's trigger id to its tenant, and trigger runs.
create table tool_app_triggers (
  tenant_id text not null,
  app text not null,
  trigger_slug text not null,
  allowed_by text not null,
  allowed_at timestamptz not null default now(),
  primary key (tenant_id, app, trigger_slug),
  foreign key (tenant_id, app) references tool_apps (tenant_id, app) on delete cascade
);

-- A trigger goes with its connection: removing the connection removes it, so no run starts.
create table tool_triggers (
  tenant_id text not null,
  id uuid not null,
  app text not null,
  trigger_slug text not null,
  -- The trigger type's name when it was set, for runs and the web.
  name text not null,
  connection uuid not null,
  -- The agent a run starts: the connection owner's personal agent, or the one an admin named.
  agent text not null,
  -- Composio's trigger instance id (`ti_…`).
  composio_id text not null,
  config jsonb not null,
  run_mode text not null default 'read_only'
    check (run_mode in ('read_only', 'writes_ask', 'read_write')),
  state text not null check (state in ('active', 'paused')),
  created_by text not null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, composio_id),
  foreign key (tenant_id, connection) references tool_connections (tenant_id, id) on delete cascade
);
create index tool_triggers_app on tool_triggers (tenant_id, app);

-- RLS-free, ids only: the webhook finds the tenant from Composio's trigger id. Kept after its
-- trigger goes, so a late event can still delete the instance at Composio.
create table tool_trigger_routes (
  composio_id text primary key,
  tenant_id text not null,
  trigger uuid not null
);

-- Trigger runs are unattended runs like scheduled ones: exactly one of schedule and trigger.
alter table schedule_runs alter column schedule drop not null;
alter table schedule_runs add column trigger uuid;
-- Composio's `webhook-id`: a redelivered event finds its run and starts nothing.
alter table schedule_runs add column event_id text;
-- The screened summary eve is told; null when withheld. Never on the bus.
alter table schedule_runs add column summary text;
alter table schedule_runs add constraint schedule_runs_one_origin
  check (num_nonnulls(schedule, trigger) = 1 and (trigger is null) = (event_id is null));
alter table schedule_runs add constraint schedule_runs_trigger_event unique (tenant_id, trigger, event_id);
alter table schedule_runs drop constraint schedule_runs_outcome_check;
alter table schedule_runs add constraint schedule_runs_outcome_check check (outcome in
  ('started', 'skipped_overlap', 'skipped_inactive', 'skipped_limit', 'failed'));
create index schedule_runs_trigger_recent on schedule_runs (tenant_id, trigger, started_at desc)
  where trigger is not null;

do $$ declare t text; begin
  foreach t in array array['tool_app_triggers', 'tool_triggers'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy tenant_isolation on %I
      using (tenant_id = current_setting('mandate.tenant', true))
      with check (tenant_id = current_setting('mandate.tenant', true))$p$, t);
  end loop;
end $$;
