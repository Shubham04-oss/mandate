-- Composio app tools (docs/tools.md 18.3). An enabled app, its allow list, and the connections
-- whose credentials Composio holds. Rows are deleted to end access, so the gate stops at commit.
create table tool_apps (
  tenant_id text not null,
  app text not null,
  mode text not null check (mode in ('member', 'org')),
  enabled_by text not null,
  enabled_at timestamptz not null default now(),
  primary key (tenant_id, app)
);

-- Actions that run without asking; `tool` is the full `composio.<app>.<action>` id.
create table tool_app_allowed (
  tenant_id text not null,
  app text not null,
  tool text not null,
  allowed_by text not null,
  allowed_at timestamptz not null default now(),
  primary key (tenant_id, tool),
  foreign key (tenant_id, app) references tool_apps (tenant_id, app) on delete cascade
);

create table tool_connections (
  tenant_id text not null,
  id uuid not null,
  app text not null,
  owner_kind text not null check (owner_kind in ('member', 'org')),
  -- The member for a member connection; null for the org's.
  owner_id text,
  -- Composio's connected account id (`ca_…`); never a credential.
  account text not null,
  status text not null check (status in ('pending', 'active')),
  created_by text not null,
  created_at timestamptz not null default now(),
  -- When a pending connection gives up, as Composio's link does; null once active.
  expires_at timestamptz,
  primary key (tenant_id, id),
  check ((owner_kind = 'member') = (owner_id is not null)),
  check ((status = 'pending') = (expires_at is not null)),
  foreign key (tenant_id, app) references tool_apps (tenant_id, app) on delete cascade
);
-- At most one active connection per owner and app.
create unique index tool_connections_active on tool_connections
  (tenant_id, app, owner_kind, coalesce(owner_id, '')) where status = 'active';

do $$ declare t text; begin
  foreach t in array array['tool_apps', 'tool_app_allowed', 'tool_connections'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy tenant_isolation on %I
      using (tenant_id = current_setting('mandate.tenant', true))
      with check (tenant_id = current_setting('mandate.tenant', true))$p$, t);
  end loop;
end $$;
