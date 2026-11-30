-- ORY-125: one confirmed pick per asker and mention, so two concurrent chooses can't both stay and
-- a later resolve never picks between them. Any duplicates already stored keep only the newest.
-- RLS is forced and the migrator bypasses no policy on RDS, so lift it for this cleanup (as 0026 does).
alter table directory_edges no force row level security;
delete from directory_edges e using directory_edges newer
  where e.kind = 'confirmed' and newer.kind = 'confirmed'
    and newer.tenant_id = e.tenant_id and newer.src_id = e.src_id and newer.label = e.label
    and (newer.at, newer.dst_kind, newer.dst_id) > (e.at, e.dst_kind, e.dst_id);
alter table directory_edges force row level security;
create unique index directory_edges_one_confirmed on directory_edges (tenant_id, src_id, label)
  where kind = 'confirmed';
