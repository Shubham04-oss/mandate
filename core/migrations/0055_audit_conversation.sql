-- ORY-219: the conversation a call was made in (the turn's, from the core's assertion), so a
-- team's Activity can show the calls in chats shared into it. Additive only: the previous release
-- never writes it, and its rows read as made in no conversation.
alter table audit add column conversation uuid;
