-- ORY-213: an org owner or admin opens a member's private chat, read-only, for a short while and
-- with a stated reason (api/admin_access.rs). Each row is one access: audited, published and shown
-- to the chat's owner in their inbox. Additive only: the previous release never reads or writes
-- this table.
create table conversation_admin_access (
  tenant_id text not null,
  id uuid not null default gen_random_uuid(),
  conversation uuid not null,
  -- Not a foreign key: the owner's record of who looked outlives the admin; the read rule joins
  -- `members` for the admin's current role, so a removed or demoted admin reads nothing.
  admin text not null,
  reason text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (tenant_id, id),
  foreign key (tenant_id, conversation) references conversations (tenant_id, id) on delete cascade
);
-- The read rule: this admin's live access to this chat, in one index lookup.
create index conversation_admin_access_reader
  on conversation_admin_access (tenant_id, conversation, admin, expires_at);

alter table conversation_admin_access enable row level security;
alter table conversation_admin_access force row level security;
create policy tenant_isolation on conversation_admin_access
  using (tenant_id = current_setting('mandate.tenant', true))
  with check (tenant_id = current_setting('mandate.tenant', true));
