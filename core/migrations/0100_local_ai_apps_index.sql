-- no-transaction
-- ORY-304: open local turns per chat; see 0056 for why it is alone here. Partial, so it holds only
-- the few local turns open now. Additive only.
create index concurrently conversation_turns_open_local on conversation_turns (tenant_id, conversation)
  where settled_at is null and source <> 'gateway';
