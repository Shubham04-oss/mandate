-- no-transaction
-- ORY-220: the digest counts a day's approvals by approved_at; see 0056 for why it is alone here.
create index concurrently approvals_approved_at on approvals (tenant_id, approved_at)
  where approved_at is not null;
