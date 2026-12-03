-- A code sandbox session (docs/tools.md 20). AgentCore Code Interpreter holds the sandbox; this
-- row is bookkeeping that mirrors it, so it publishes no event.
create table code_sessions (
  tenant_id text not null,
  id uuid not null,
  agent text not null,
  -- The speaker whose call opened it; null for a run with no speaker (a team bot's schedule).
  member text,
  -- Null for a call outside a conversation: that session ends with its call.
  conversation uuid,
  -- AgentCore's session id, set once started; never sent to eve.
  backend_session text,
  -- A call holds the session until then: a second call is refused, not queued. A lease outlives
  -- the MCP timeout, so a call dropped mid-run frees it.
  busy_until timestamptz,
  state text not null check (state in ('open', 'closed')),
  opened_at timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  expires_at timestamptz not null,
  closed_at timestamptz,
  -- call: a run outside a conversation ended; error: the sandbox failed mid-run.
  closed_reason text check (closed_reason in ('call', 'idle', 'expired', 'conversation_finished',
    'member_removed', 'error')),
  -- Set once AgentCore confirmed the stop; a closed row without it is stopped by the sweep.
  stopped_at timestamptz,
  primary key (tenant_id, id)
);
-- One open session per agent, conversation and speaker.
create unique index code_sessions_one_open on code_sessions
  (tenant_id, agent, conversation, coalesce(member, ''))
  where state = 'open' and conversation is not null;
create index code_sessions_unstopped on code_sessions (tenant_id) where stopped_at is null;

alter table code_sessions enable row level security;
alter table code_sessions force row level security;
create policy tenant_isolation on code_sessions
  using (tenant_id = current_setting('mandate.tenant', true))
  with check (tenant_id = current_setting('mandate.tenant', true));

-- A chart a code run saved (docs/tools.md 20): kept for its member like a page, as a PNG.
alter table documents drop constraint documents_source_check;
alter table documents add constraint documents_source_check check (source in ('web', 'code'));
alter table documents add column media_type text check (media_type in ('image/png'));
alter table documents add column data bytea;
alter table documents add constraint documents_image check ((media_type is null) = (data is null));
