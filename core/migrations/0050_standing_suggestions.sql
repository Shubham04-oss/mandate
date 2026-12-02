-- ORY-210: "Always allow" on an approval suggests a standing grant; an org admin confirms or
-- declines it. A suggestion never grants anything by itself. Additive only.
create table standing_suggestions (
  tenant_id text not null,
  id uuid not null default gen_random_uuid(),
  -- The approval it was suggested from, and that approval's agent and tool. No foreign key: a
  -- removal deletes unspent approvals, and must never wait on or fail over a suggestion.
  approval uuid not null,
  agent text not null,
  tool text not null,
  -- The exact grant a confirm makes: to this principal, standing, for this many days from then.
  principal_kind text not null check (principal_kind in ('agent', 'member', 'team')),
  principal_id text not null,
  grant_days integer not null check (grant_days between 1 and 90),
  -- The core's evidence when suggested: approved of asked, in the last window_days.
  approved integer not null check (approved >= 0),
  asked integer not null check (asked >= approved),
  window_days integer not null check (window_days > 0),
  suggested_by text not null,
  suggested_at timestamptz not null default now(),
  state text not null default 'open' check (state in ('open', 'confirmed', 'declined')),
  decided_by text,
  decided_at timestamptz,
  -- The grant a confirm made; it may since have been revoked.
  granted uuid,
  primary key (tenant_id, id),
  check ((state = 'open') = (decided_by is null and decided_at is null)),
  check ((state = 'confirmed') = (granted is not null))
);
-- At most one open suggestion per principal and tool: a repeat returns it.
create unique index standing_suggestions_open on standing_suggestions
  (tenant_id, principal_kind, principal_id, tool) where state = 'open';
create index standing_suggestions_inbox on standing_suggestions (tenant_id, suggested_at desc, id desc);

alter table standing_suggestions enable row level security;
alter table standing_suggestions force row level security;
create policy tenant_isolation on standing_suggestions
  using (tenant_id = current_setting('mandate.tenant', true))
  with check (tenant_id = current_setting('mandate.tenant', true));
