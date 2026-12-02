-- no-transaction
-- ORY-220: the daily team digest reads a day of audit rows per tenant; without this it scans the
-- tenant's whole history. Built concurrently so gate calls keep writing audit meanwhile, which
-- needs a migration of its own with this one statement (docs/deploy.md, Migrations). Additive
-- only: the previous release never names it.
create index concurrently audit_at on audit (tenant_id, at);
