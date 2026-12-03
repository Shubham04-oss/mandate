-- ORY-230: memory that learns. Additive only: the previous release never reads the new table or
-- column, and its inserts take the column's default.

-- Where a record came from: `saved` by a tool call or a person, `learned` by the core's pass over a
-- quiet conversation. Shown on the web so people see what was learned.
alter table memory_records add column source text not null default 'saved';
alter table memory_records add constraint memory_records_source_check
  check (source in ('saved', 'learned')) not valid;
alter table memory_records validate constraint memory_records_source_check;

-- One learning pass over a quiet web conversation: the messages after `after_seq` up to and
-- including `through_seq`. The next pass starts after this one's `through_seq`.
create table memory_learning (
  tenant_id text not null,
  id uuid not null,
  conversation uuid not null,
  after_seq bigint not null,
  through_seq bigint not null,
  -- requested: the event is on its way; done: applied; skipped: the rules or a setting said no;
  -- failed: the model's answer was refused. None but `requested` is ever looked at again.
  state text not null check (state in ('requested', 'done', 'skipped', 'failed')),
  created_at timestamptz not null default now(),
  settled_at timestamptz,
  primary key (tenant_id, id),
  check (through_seq > after_seq)
);
-- Two sweeps that see the same conversation at once request one pass.
create unique index memory_learning_once on memory_learning (tenant_id, conversation, after_seq);

alter table memory_learning enable row level security;
alter table memory_learning force row level security;
create policy tenant_isolation on memory_learning
  using (tenant_id = current_setting('mandate.tenant', true))
  with check (tenant_id = current_setting('mandate.tenant', true));
