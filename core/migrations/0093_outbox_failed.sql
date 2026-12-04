-- ORY-273: a row the bus refuses for good, or that cannot be built or signed, is set aside with
-- an error code (never content) instead of blocking every row behind it. `outbox_unsent` (sent_at
-- is null) still serves the publisher's pick; failed rows are few, and replacing the index would
-- be a drop (docs/deploy.md, Migrations). Additive only: the previous release never names these.
-- Bounded wait: the ALTER queues behind the publisher's row locks, and every outbox insert behind it.
set local lock_timeout = '10s';
alter table outbox add column failed_at timestamptz, add column failure text;
