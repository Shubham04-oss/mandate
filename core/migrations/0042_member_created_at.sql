-- ORY-112: when each member joined, for Settings › People. Added without a default so rows from
-- before stay null (unknown), then defaulted so every new row records its insert.
alter table members add column created_at timestamptz;
alter table members alter column created_at set default now();
