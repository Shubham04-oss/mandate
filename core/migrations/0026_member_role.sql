-- ORY-93 step 2: the org role follows the WorkOS role slug (owner, admin, member), replacing the
-- admin flag. Expand step: `is_admin` stays, kept equal to the role by a trigger, so the previous
-- release (which reads it) works during the roll and after a rollback; a later migration drops it.
alter table members add column role text not null default 'member'
  check (role in ('owner', 'admin', 'member'));
-- RLS is forced on members and the migrator bypasses no policy on RDS, so lift it for this copy.
alter table members no force row level security;
update members set role = 'admin' where is_admin;
alter table members force row level security;
create function members_role_sets_is_admin() returns trigger language plpgsql as $$
begin
  new.is_admin := new.role in ('owner', 'admin');
  return new;
end
$$;
create trigger members_role_sets_is_admin before insert or update of role on members
  for each row execute function members_role_sets_is_admin();
