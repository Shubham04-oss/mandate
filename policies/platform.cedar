// An agent may attempt a tool only under a live grant.
permit (principal is Agent, action == Action::"invoke", resource is Tool)
when { context.granted };

// Reads under a grant run without asking; other effects need a standing grant.
permit (principal is Agent, action == Action::"invoke_unattended", resource is Tool)
when { context.granted && (resource.effect == "read" || context.standing) };

// Anything leaving the company or deleting is never unattended, whatever the grant.
forbid (principal, action == Action::"invoke_unattended", resource is Tool)
when { resource.effect == "external" || resource.effect == "delete" };

// A guest speaker (may not use the agent) never runs a tool unattended: the agent's deciders ask.
@id("guest_never_unattended")
forbid (principal, action == Action::"invoke_unattended", resource is Tool)
when { context.guest };

// A read-only scheduled run is allowed nothing but reads (docs/tools.md 4.5).
@id("scheduled_read_only")
forbid (principal, action, resource is Tool)
when { context.scheduled && context.run_mode == "read_only" && resource.effect != "read" };

// Outside read_write, a scheduled run never does anything but read unattended.
@id("scheduled_writes_ask")
forbid (principal, action == Action::"invoke_unattended", resource is Tool)
when { context.scheduled && context.run_mode != "read_write" && resource.effect != "read" };

// An unknown mode fails closed.
@id("scheduled_mode_known")
forbid (principal, action, resource is Tool)
when { context.scheduled && context.run_mode != "read_only"
       && context.run_mode != "writes_ask" && context.run_mode != "read_write" };

// Any brain may answer a member's turn; the forbids below limit the member's own AI app (ORY-304).
permit (principal is Member, action == Action::"use_model", resource is Agent);

// A local AI app answers only a person typing: never a schedule, trigger, helper or brokered ask.
@id("local_source_interactive_only")
forbid (principal, action == Action::"use_model", resource)
when { context.source != "gateway" && context.run_kind != "interactive" };

// Only for the member who started the turn: their app, their plan, their turn.
@id("local_source_own_turn")
forbid (principal, action == Action::"use_model", resource)
when { context.source != "gateway" && !context.started_turn };

// A team admin can turn local AI apps off for the team's bots.
@id("local_source_team_switch")
forbid (principal, action == Action::"use_model", resource)
when { context.source != "gateway" && !context.team_allows };

// An unknown source fails closed.
@id("local_source_known")
forbid (principal, action == Action::"use_model", resource)
when { context.source != "gateway" && context.source != "local_claude"
       && context.source != "local_codex" && context.source != "local_agy" };
