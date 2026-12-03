-- no-transaction
-- ORY-220: the digest counts a day's expired asks by expires_at; see 0056 for why it is alone here.
create index concurrently approvals_expires_at on approvals (tenant_id, expires_at);
