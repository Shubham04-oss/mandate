-- ORY-177: chats get pinned, archived and a real title. Archiving only hides a chat from the
-- default list: its events and the audit of what was done in it stay. The table keeps forced RLS.
alter table conversations add column pinned_at timestamptz;
alter table conversations add column archived_at timestamptz;
-- A web chat still titled by its first message: the agent's title replaces it once, after the
-- first reply, unless the owner renamed it first. Older chats keep their titles.
alter table conversations add column title_pending boolean not null default false;
