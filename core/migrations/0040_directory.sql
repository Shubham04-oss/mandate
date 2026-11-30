-- ORY-110: the org graph the identity resolver reads (docs/superpowers/specs/2026-11-30-identity-resolver-design.md).
-- Structural edges (team membership, agent ownership) stay in their own tables, which the gate
-- decides from; these hold the searchable nodes, the edges nothing else holds, and the picks
-- given to agents. Names are display only, never used to decide access.

-- One row per member, agent and team, kept by the triggers below in the statement that changes
-- the source row, so it never lags or outlives it.
create table directory_nodes (
  tenant_id text not null,
  kind text not null check (kind in ('member', 'agent', 'team')),
  id text not null,
  name text not null,
  primary key (tenant_id, kind, id)
);

-- confirmed: an asker (member) said this mention (`label`, normalised) means this node.
-- parent: the owner made `dst` a sub-agent of `src`. shared: the owner shared agent `src` with a
-- member or team; it grants nothing (the gate never reads it).
create table directory_edges (
  tenant_id text not null,
  kind text not null check (kind in ('confirmed', 'parent', 'shared')),
  src_kind text not null check (src_kind in ('member', 'agent', 'team')),
  src_id text not null,
  label text not null default '',
  dst_kind text not null check (dst_kind in ('member', 'agent', 'team')),
  dst_id text not null,
  weight real not null default 1,
  at timestamptz not null default now(),
  primary key (tenant_id, kind, src_kind, src_id, label, dst_kind, dst_id),
  check ((kind = 'confirmed' and src_kind = 'member' and label <> '')
      or (kind = 'parent' and src_kind = 'agent' and dst_kind = 'agent' and label = '')
      or (kind = 'shared' and src_kind = 'agent' and dst_kind in ('member', 'team') and label = ''))
);
create index directory_edges_dst on directory_edges (tenant_id, dst_kind, dst_id);

-- A medium-confidence pick given to an agent, so an action on it confirms the recipient first.
create table directory_picks (
  tenant_id text not null,
  id uuid not null,
  asker text not null,
  agent text not null,
  conversation uuid,
  label text not null,
  picked_kind text not null check (picked_kind in ('member', 'agent', 'team')),
  picked_id text not null,
  created_at timestamptz not null default now(),
  confirmed_at timestamptz,
  primary key (tenant_id, id)
);
create index directory_picks_open on directory_picks (tenant_id, asker, picked_kind, picked_id)
  where confirmed_at is null;

-- Runs as the caller, inside the statement that changed the row: a removed member's or deleted
-- team's node, edges and picks go in the removal's own transaction.
create function directory_node_sync() returns trigger language plpgsql as $$
declare k text := tg_argv[0];
begin
  if tg_op = 'DELETE' then
    delete from directory_nodes where tenant_id = old.tenant_id and kind = k and id = old.id;
    delete from directory_edges where tenant_id = old.tenant_id
      and ((src_kind = k and src_id = old.id) or (dst_kind = k and dst_id = old.id));
    delete from directory_picks where tenant_id = old.tenant_id
      and ((k = 'member' and asker = old.id) or (picked_kind = k and picked_id = old.id));
    return old;
  end if;
  insert into directory_nodes (tenant_id, kind, id, name)
  values (new.tenant_id, k, new.id, coalesce(new.name, ''))
  on conflict (tenant_id, kind, id) do update set name = excluded.name;
  return new;
end
$$;
create trigger members_directory after insert or update of name or delete on members
  for each row execute function directory_node_sync('member');
create trigger agents_directory after insert or update of name or delete on agents
  for each row execute function directory_node_sync('agent');
create trigger teams_directory after insert or update of name or delete on teams
  for each row execute function directory_node_sync('team');

-- Existing rows. RLS is forced on the sources and the migrator bypasses no policy on RDS, so lift
-- it for this copy (as 0026 does); the new tables get theirs after.
alter table members no force row level security;
alter table agents no force row level security;
alter table teams no force row level security;
insert into directory_nodes (tenant_id, kind, id, name)
  select tenant_id, 'member', id, coalesce(name, '') from members
  union all select tenant_id, 'agent', id, coalesce(name, '') from agents
  union all select tenant_id, 'team', id, coalesce(name, '') from teams;
alter table members force row level security;
alter table agents force row level security;
alter table teams force row level security;

do $$
declare t text;
begin
  foreach t in array array['directory_nodes', 'directory_edges', 'directory_picks'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy tenant_isolation on %I
      using (tenant_id = current_setting('mandate.tenant', true))
      with check (tenant_id = current_setting('mandate.tenant', true))$p$, t);
  end loop;
end $$;
