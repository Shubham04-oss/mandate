-- ORY-234: the character an agent is drawn as, picked by whoever may rename it. Display only, never
-- used for access. Additive: the previous release never reads it, and null means "not picked yet".
alter table agents add column avatar text;
