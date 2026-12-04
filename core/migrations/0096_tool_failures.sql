-- ORY-282: a run the gate allowed but the tool then failed, so Activity stops calling it done. Its
-- own insert-only table, keyed by the run's audit row, keeps `audit` append-only. Additive only:
-- the previous release never names it.
create table tool_failures (
  tenant_id text not null,
  audit_id bigint not null,
  at timestamptz not null default now(),
  primary key (tenant_id, audit_id)
);

alter table tool_failures enable row level security;
alter table tool_failures force row level security;
create policy tenant_isolation on tool_failures
  using (tenant_id = current_setting('mandate.tenant', true))
  with check (tenant_id = current_setting('mandate.tenant', true));
