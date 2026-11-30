-- Each forward token starts at most one turn (ORY-104), so a compromised eve cannot replay an older
-- member's token to make them the thread's newest turn. `token` is SHA-256 of the signed token;
-- a row past `expires_at` can never match a live token, and the registry deletes it as it goes.
create table forward_token_uses (
  tenant_id text not null,
  token bytea not null,
  conversation uuid not null,
  turn_id text not null,
  expires_at timestamptz not null,
  primary key (tenant_id, token)
);
create index forward_token_uses_expiry on forward_token_uses (tenant_id, expires_at);
alter table forward_token_uses enable row level security;
alter table forward_token_uses force row level security;
create policy tenant_isolation on forward_token_uses
  using (tenant_id = current_setting('mandate.tenant', true))
  with check (tenant_id = current_setting('mandate.tenant', true));
