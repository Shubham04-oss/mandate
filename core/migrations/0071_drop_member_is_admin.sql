-- ORY-97: the contract step of 0026 (ORY-93 step 2). `role` has been the only source of who is an
-- admin since 0026 was deployed; no released code reads `is_admin` any more.
drop trigger members_role_sets_is_admin on members;
drop function members_role_sets_is_admin();
alter table members drop column is_admin;
