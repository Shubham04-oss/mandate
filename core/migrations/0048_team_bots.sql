-- ORY-193: team and org admins create, describe, pause and remove a team's bots. Additive only:
-- the previous release reads and writes agents unchanged, and never writes the new reasons.

-- What a bot is for, shown to people beside its name; display only, never used for access.
alter table agents add column description text;

-- `paused`: a team or org admin paused the bot, and only they resume it. `removed`: they removed
-- it; it stays (disabled) so its audit and conversations still resolve, and is never resumed.
alter table agents drop constraint agents_disabled_reason_check;
-- `not valid`, then validated, so the row scan runs under a lock that lets reads and writes on.
-- ponytail: the migration is one transaction, so the drop's exclusive lock lasts to commit anyway.
alter table agents add constraint agents_disabled_reason_check
  check (disabled_reason in ('owner_removed', 'admin', 'paused', 'removed')) not valid;
alter table agents validate constraint agents_disabled_reason_check;
