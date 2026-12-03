-- ORY-233: the access preset an admin last chose for an app. Choosing one ticks the actions it
-- covers on the allow list (`read`: read-tagged ones; `read_write`: all but destructive ones);
-- `custom` once an admin ticks actions one by one.
-- Additive: the previous release never reads it.
alter table tool_apps add column access text not null default 'ask'
  check (access in ('ask', 'read', 'read_write', 'custom'));
-- An app someone already ticked by hand is custom, so it never shows "Ask every time" while
-- actions run unasked.
update tool_apps a set access = 'custom'
  where exists (select 1 from tool_app_allowed t where t.tenant_id = a.tenant_id and t.app = a.app);
