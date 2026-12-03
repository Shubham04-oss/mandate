-- no-transaction
-- ORY-220: the digest counts a day's denials by denied_at; see 0056 for why it is alone here.
create index concurrently approvals_denied_at on approvals (tenant_id, denied_at)
  where denied_at is not null;
