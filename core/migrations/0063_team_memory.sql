-- ORY-211: team memory and team instructions, kept apart from members' memory. Additive only: the
-- previous release reads memory by scope or by its own namespace's records, so it never sees a
-- team entry, and never reads the new columns. 0049 and 0050 are taken by ORY-208 and ORY-210.

-- A team's entries: read by its members (and its bots for them), written by its admins and org
-- admins on the web. Their namespace and tag come from the team's id alone.
alter table memory_records add column team text;
-- `not valid`, then validated, so the row scan runs under a lock that lets reads and writes on.
alter table memory_records drop constraint memory_records_scope_check;
alter table memory_records add constraint memory_records_scope_check
  check (scope in ('member', 'space', 'team')) not valid;
alter table memory_records validate constraint memory_records_scope_check;
alter table memory_records add constraint memory_records_team_check
  check ((team is not null) = (scope = 'team') and (scope <> 'team' or (member is null and space is null)))
  not valid;
alter table memory_records validate constraint memory_records_team_check;
-- An entry added on the web was written by a person, through no agent.
alter table memory_records alter column agent drop not null;
-- One live entry per text in a team, as `memory_records_live` does for a member or a space.
create unique index memory_records_team_live on memory_records (tenant_id, team, content_hash)
  where scope = 'team' and removed_at is null;

-- What a team's admins tell its bots; never used for access. Null when they have said nothing.
alter table teams add column instructions text;
