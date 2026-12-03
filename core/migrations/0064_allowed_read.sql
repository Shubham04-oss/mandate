-- Whether an allow-listed action was a read (Composio's readOnlyHint) when a person ticked it
-- (ORY-228). A read-only routine runs a ticked action only while this is true and the tag still
-- says read, so a later re-tag never turns a ticked write into a read. Earlier ticks are false:
-- routines need them ticked again.
alter table tool_app_allowed add column read boolean not null default false;
