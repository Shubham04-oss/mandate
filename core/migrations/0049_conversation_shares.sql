-- ORY-208: a chat stays private until its owner shares it into one of their teams; the team's
-- members then read it, read-only (api/conversation_shares.rs). Additive only: the previous
-- release never reads or writes this table.
create table conversation_shares (
  tenant_id text not null,
  conversation uuid not null,
  team text not null,
  -- The chat's owner, who shared it.
  shared_by text not null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, conversation, team),
  foreign key (tenant_id, conversation) references conversations (tenant_id, id) on delete cascade,
  -- A deleted team's shares go with it in the same statement, whichever path deletes it.
  foreign key (tenant_id, team) references teams (tenant_id, id) on delete cascade
);
-- A team's chats in one index lookup.
create index conversation_shares_team on conversation_shares (tenant_id, team, conversation);

alter table conversation_shares enable row level security;
alter table conversation_shares force row level security;
create policy tenant_isolation on conversation_shares
  using (tenant_id = current_setting('mandate.tenant', true))
  with check (tenant_id = current_setting('mandate.tenant', true));
