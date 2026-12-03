-- ORY-233: the access preset an admin last chose for an app. Choosing one ticks the actions it
-- covers on the allow list (`read`: read-tagged ones; `read_write`: all but destructive ones);
-- `custom` once an admin ticks actions one by one.
-- Additive: the previous release never reads it, and every existing app keeps asking.
alter table tool_apps add column access text not null default 'ask'
  check (access in ('ask', 'read', 'read_write', 'custom'));
