-- no-transaction
-- ORY-222: a team's Activity reads its bots' rows by agent, combined with `audit_conversation`
-- for the chats shared into it; see 0056 for why it is alone here. Additive only: the previous
-- release never names it.
create index concurrently audit_agent on audit (tenant_id, agent);
