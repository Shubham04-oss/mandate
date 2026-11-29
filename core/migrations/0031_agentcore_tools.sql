-- A browser session that outlives one call (docs/tools.md 3.2). AgentCore holds the browser.
create table browser_sessions (
  tenant_id text not null,
  id uuid not null,
  agent text not null,
  -- The speaker who opened it; only they drive it or take it over.
  member text not null,
  conversation uuid,
  -- AgentCore's session id; never sent to eve.
  backend_session text not null,
  -- The CDP target of the tab the core drives, so a later call reconnects to the same tab.
  page_target text not null,
  -- Hosts it may navigate to, fixed at open.
  hosts text[] not null,
  state text not null check (state in ('open', 'human', 'closed')),
  opened_at timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  expires_at timestamptz not null,
  closed_at timestamptz,
  closed_reason text check (closed_reason in ('agent', 'idle', 'expired', 'conversation_finished',
    'member_removed', 'error')),
  -- Set once AgentCore confirmed the stop; a closed row without it is stopped by the sweep.
  stopped_at timestamptz,
  primary key (tenant_id, id)
);
create index browser_sessions_open on browser_sessions (tenant_id, conversation)
  where state <> 'closed';
create index browser_sessions_unstopped on browser_sessions (tenant_id)
  where stopped_at is null;

-- The index of every memory record the core wrote; AgentCore holds the text. Recall returns only
-- records with a live row here whose tags the audience satisfies.
create table memory_records (
  tenant_id text not null,
  id uuid not null,
  scope text not null check (scope in ('member', 'space')),
  member text,
  space text,
  -- Tags fixed at write ('m:<member>', 's:<space>'); every one must be satisfied to recall.
  visibility text[] not null,
  backend_record text not null,
  content_hash bytea not null,
  written_by text not null,
  agent text not null,
  conversation uuid,
  created_at timestamptz not null default now(),
  removed_at timestamptz,
  removed_by text,
  primary key (tenant_id, id),
  unique (tenant_id, backend_record),
  check ((scope = 'member') = (member is not null and space is null)),
  check ((scope = 'space') = (space is not null and member is null))
);
create unique index memory_records_live on memory_records
  (tenant_id, scope, coalesce(member, space), content_hash) where removed_at is null;
create index memory_records_writer on memory_records (tenant_id, written_by, created_at);

do $$
declare t text;
begin
  foreach t in array array['browser_sessions', 'memory_records'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy tenant_isolation on %I
      using (tenant_id = current_setting('mandate.tenant', true))
      with check (tenant_id = current_setting('mandate.tenant', true))$p$, t);
  end loop;
end $$;
