-- Who opened each channel thread (ORY-100): `starter_only` compares against it, so the thread is
-- closed to others from its first message, before eve reports its session. Null for threads
-- bound before this column; those fall back to the conversation's starter, else forward no one.
alter table channel_threads add column opener text;
