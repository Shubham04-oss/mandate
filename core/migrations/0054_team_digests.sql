-- ORY-218: once a day, each team whose bots did anything gets one digest of the previous UTC day:
-- counts from the core's own rows, shown to the team's current members as an FYI inbox item
-- (team_digest.rs, api/inbox.rs). Ids and counts only. Additive only: the previous release never
-- reads or writes these tables.
create table team_digests (
  tenant_id text not null,
  id uuid not null default gen_random_uuid(),
  team text not null,
  day date not null,
  calls_run integer not null,
  refused integer not null,
  withheld integer not null,
  asks_approved integer not null,
  asks_denied integer not null,
  asks_expired integer not null,
  requests_answered integer not null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, id),
  -- One per team and day, so a rerun or a retry never makes a second.
  unique (tenant_id, team, day),
  foreign key (tenant_id, team) references teams (tenant_id, id) on delete cascade
);

-- A tenant's day is claimed in the transaction that writes its digests, so it is counted once
-- and later runs that day skip it.
create table team_digest_runs (
  tenant_id text not null,
  day date not null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, day)
);

do $$
declare t text;
begin
  foreach t in array array['team_digests', 'team_digest_runs'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy tenant_isolation on %I
      using (tenant_id = current_setting('mandate.tenant', true))
      with check (tenant_id = current_setting('mandate.tenant', true))$p$, t);
  end loop;
end $$;
