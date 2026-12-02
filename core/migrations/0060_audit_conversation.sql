-- no-transaction
-- ORY-221: a team's Activity matches audit rows by the conversation they were made in; see 0056
-- for why it is alone here. Additive only: the previous release never names it.
create index concurrently audit_conversation on audit (tenant_id, conversation);
