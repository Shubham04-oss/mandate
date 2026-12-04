-- ORY-293: the WorkOS user who signed in. A member can move to another WorkOS user (a directory
-- email change), and the re-check ends a session whose user is no longer the member's. Sessions
-- from before have none, so each ends at its next re-check and its person signs in again.
alter table sessions add column workos_user_id text;
