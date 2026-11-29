-- Long-running work the core holds instead of an open MCP call (docs/tools.md 5): one generic row
-- per item, with one detail table per kind. Every transition is a conditional update from
-- 'waiting' or 'working', so the first one wins.
create table pending_items (
  tenant_id text not null,
  id uuid not null,
  kind text not null check (kind in ('member_request', 'tool_task')),
  agent text not null,
  requested_by text not null,
  -- Where the result wakes; null outside a conversation.
  conversation uuid,
  space text,
  state text not null check (state in ('waiting', 'working', 'answered', 'declined', 'done',
    'failed', 'expired', 'cancelled')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  settled_at timestamptz,
  resumed_at timestamptz,
  primary key (tenant_id, id)
);
create index pending_items_open on pending_items (tenant_id, expires_at)
  where state in ('waiting', 'working');
create index pending_items_requester on pending_items (tenant_id, requested_by, created_at desc);

create table member_requests (
  tenant_id text not null,
  id uuid not null,              -- = pending_items.id
  target text not null,
  -- Guarded before it was stored.
  question text not null,
  question_hash bytea not null,
  hop smallint not null check (hop between 0 and 2),
  parent uuid,
  answer text,
  answer_audience text check (answer_audience in ('asker', 'thread')),
  answered_by text,
  answered_via text check (answered_via in ('direct', 'operator')),
  -- The conversation the core opened for the target's operator to draft in.
  delegated_conversation uuid,
  primary key (tenant_id, id)
);
create index member_requests_target on member_requests (tenant_id, target);
create index member_requests_repeat on member_requests (tenant_id, question_hash);

create table tool_tasks (
  tenant_id text not null,
  id uuid not null,              -- = pending_items.id
  kind text not null check (kind in ('browser_handoff')),
  browser_session uuid,
  primary key (tenant_id, id)
);
-- A session's open handoff task, found when the session is released, closed or swept.
create index tool_tasks_session on tool_tasks (tenant_id, browser_session);

-- The request a core-opened drafting conversation answers (hop and who may call
-- member_request.answer there).
alter table conversations add column origin_request uuid;
-- Member-request cards are claimed and edited like approval cards.
alter table channel_messages add column request uuid;
create index channel_messages_request on channel_messages (tenant_id, request)
  where request is not null;

do $$
declare t text;
begin
  foreach t in array array['pending_items', 'member_requests', 'tool_tasks'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy tenant_isolation on %I
      using (tenant_id = current_setting('mandate.tenant', true))
      with check (tenant_id = current_setting('mandate.tenant', true))$p$, t);
  end loop;
end $$;
