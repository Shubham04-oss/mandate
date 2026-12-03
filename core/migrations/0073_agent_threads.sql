-- Agent threads (ORY-232): one agent asks another (a teammate's personal agent or a team bot)
-- through the core and they go back and forth. The core keeps the thread, each message, and what
-- the answering side used; eve never addresses another agent. A thread's id is also the run id
-- its answering side's turns act under (schedules::live_run), for that agent's owner or team.

-- A team bot answers its own team; the rest of the org only when the team's admins allow it.
alter table teams add column bots_answer_org boolean not null default false;

create table agent_threads (
  tenant_id text not null,
  id uuid not null,
  asker_agent text not null,
  -- Who the asking side acts for: the speaker, or a run's accountable member.
  asker_member text not null,
  -- The asking run (a schedule's, a trigger's or another thread's answering side), else null.
  asker_run uuid,
  asker_conversation uuid not null,
  -- The member who started the chain: the asker at hop 0, else the parent thread's root.
  root_member text not null,
  target_agent text not null,
  -- Who the answering side acts for and who reviews a held reply: the personal agent's owner, or
  -- for a team bot the team admin it was opened under.
  target_member text not null,
  target_team text,
  target_conversation uuid not null,
  -- A team bot asked by a member of its own team (else on the team's org-wide access); read again
  -- on every turn, so leaving the team ends it.
  team_own boolean not null default false,
  -- Always read_only: the answering side only reads, so its one output is the held-or-sent reply.
  run_mode text not null check (run_mode in ('read_only', 'writes_ask', 'read_write')),
  question_hash bytea not null,
  hop smallint not null check (hop between 0 and 1),
  parent uuid,
  -- Every agent in the chain, the first asker first, so a thread never routes back into one.
  chain text[] not null,
  state text not null default 'open' check (state in ('open', 'closed', 'expired', 'cancelled')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  closed_at timestamptz,
  primary key (tenant_id, id)
);
create index agent_threads_asker on agent_threads (tenant_id, asker_agent, created_at);
create index agent_threads_target_conversation on agent_threads (tenant_id, target_conversation);
create index agent_threads_open on agent_threads (tenant_id, expires_at) where state = 'open';

-- One message of a thread. A reply held for its owner keeps its text in `draft` until they send,
-- edit or decline it; only `text` ever reaches the other side.
create table agent_messages (
  tenant_id text not null,
  id uuid not null,
  thread uuid not null,
  seq smallint not null,
  side text not null check (side in ('asker', 'target')),
  text text,
  draft text,
  state text not null check (state in ('posted', 'held', 'released', 'declined', 'dropped')),
  path text check (path in ('auto', 'send', 'edit')),
  decided_by text,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  delivered_at timestamptz,
  primary key (tenant_id, id),
  unique (tenant_id, thread, seq)
);

-- What the answering side's turns ran, by tool and effect only, recorded by the gate.
create table agent_thread_sources (
  tenant_id text not null,
  id bigserial,
  thread uuid not null,
  tool text not null,
  effect text not null,
  at timestamptz not null default now(),
  primary key (tenant_id, id)
);
create index agent_thread_sources_thread on agent_thread_sources (tenant_id, thread);

alter table agent_threads enable row level security;
alter table agent_threads force row level security;
create policy tenant_isolation on agent_threads
  using (tenant_id = current_setting('mandate.tenant', true))
  with check (tenant_id = current_setting('mandate.tenant', true));
alter table agent_messages enable row level security;
alter table agent_messages force row level security;
create policy tenant_isolation on agent_messages
  using (tenant_id = current_setting('mandate.tenant', true))
  with check (tenant_id = current_setting('mandate.tenant', true));
alter table agent_thread_sources enable row level security;
alter table agent_thread_sources force row level security;
create policy tenant_isolation on agent_thread_sources
  using (tenant_id = current_setting('mandate.tenant', true))
  with check (tenant_id = current_setting('mandate.tenant', true));
