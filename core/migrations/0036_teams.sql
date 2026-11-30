-- ORY-93 step 4: teams made by hand beside directory teams, with team admins and approvers.
-- Additive only: the previous release reads and writes these tables unchanged.

-- Where a team comes from. Derived from the directory group, so the two can never disagree and
-- the previous release, which never writes it, keeps working.
alter table teams add column source text not null
  generated always as (case when workos_group_id is null then 'manual' else 'directory' end) stored;
-- Who decides the team bots' approvals: any member but the requester, or only the approvers.
-- Choosing an approver switches it to 'approvers'; it goes back only when an admin says so, so
-- the last approver leaving never widens who may decide.
alter table teams add column approvals text not null default 'any_member'
  check (approvals in ('any_member', 'approvers'));
-- Hand-made team names are unique in an org, so people (and the resolver, ORY-110) can tell them apart.
create unique index teams_manual_name on teams (tenant_id, lower(name)) where workos_group_id is null;

alter table team_members add column role text not null default 'member'
  check (role in ('member', 'admin'));
alter table team_members add column approver boolean not null default false;
-- A member's teams in one index lookup: the identity resolver (ORY-110) and sign-in read them.
create index team_members_member on team_members (tenant_id, member_id);
-- A team row goes with its member or team even when adding it races a removal: the check waits
-- for the removal to commit, then fails. NOT VALID: rows from before are not rechecked.
alter table team_members add constraint team_members_member_fk foreign key (tenant_id, member_id)
  references members (tenant_id, id) on delete cascade not valid;
alter table team_members add constraint team_members_team_fk foreign key (tenant_id, team_id)
  references teams (tenant_id, id) on delete cascade not valid;
