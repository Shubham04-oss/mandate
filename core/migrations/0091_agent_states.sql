-- ORY-241: the work state last published for each agent (`agent.state_changed.v1`), so a change
-- is published once even when two of its chats change at the same time. The state itself is
-- derived from the agent's open chats; this row only remembers what went out. Additive only: the
-- previous release never names it.
create table agent_states (
  tenant_id text not null,
  agent text not null,
  state text not null check (state in ('idle', 'working', 'waiting')),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, agent)
);

alter table agent_states enable row level security;
alter table agent_states force row level security;
create policy tenant_isolation on agent_states
  using (tenant_id = current_setting('mandate.tenant', true))
  with check (tenant_id = current_setting('mandate.tenant', true));
