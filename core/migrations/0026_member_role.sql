-- ORY-93 step 2: the org role follows the WorkOS role slug (owner, admin, member), replacing the
-- admin flag. Existing admins stay admins; owners come from WorkOS (and the one-off backfill).
alter table members add column role text not null default 'member'
  check (role in ('owner', 'admin', 'member'));
update members set role = 'admin' where is_admin;
alter table members drop column is_admin;
