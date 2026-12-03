-- ORY-242: what an agent prepares for a meeting on its person's Home "Today" timeline. The
-- calendar itself is never stored (it is read live through the gate); a row holds only the
-- calendar's event id, the chat that prepares it and the agent's short, guarded note. Additive.
create table today_preps (
  tenant_id text not null,
  id uuid not null,
  -- Whose Home it shows on: the speaker of the call that linked it.
  member text not null,
  -- The calendar's own event id, as its list read returned it.
  event text not null check (length(event) between 1 and 256),
  agent text not null,
  -- The chat that prepares the meeting.
  conversation uuid not null,
  -- The agent's note, after the output guard (a masked copy when it masked).
  note text not null check (length(note) between 1 and 140),
  created_at timestamptz not null default now(),
  -- The day after the meeting's own day ends; reads skip it after, and a new link deletes it.
  expires_at timestamptz not null,
  primary key (tenant_id, id),
  foreign key (tenant_id, member) references members (tenant_id, id) on delete cascade
);
-- One note per agent per meeting; a new link replaces it.
create unique index today_preps_one on today_preps (tenant_id, member, event, agent);
create index today_preps_member on today_preps (tenant_id, member, expires_at);

alter table today_preps enable row level security;
alter table today_preps force row level security;
create policy tenant_isolation on today_preps
  using (tenant_id = current_setting('mandate.tenant', true))
  with check (tenant_id = current_setting('mandate.tenant', true));
