-- ORY-115: when a replacement conversation binds to a channel thread (eve's 30-day idle end), its
-- starter becomes the thread's opener, so `starter_only` follows the current conversation rather
-- than the first. Kept in a trigger so every writer of `channel_threads.conversation` gets it.
create function channel_threads_opener_follows_conversation() returns trigger language plpgsql as $$
begin
  if old.conversation is not null and new.conversation is distinct from old.conversation then
    new.opener := (select c.member from conversations c
                   where c.tenant_id = new.tenant_id and c.id = new.conversation);
  end if;
  return new;
end
$$;
create trigger channel_threads_opener_follows_conversation
  before update of conversation on channel_threads
  for each row execute function channel_threads_opener_follows_conversation();
