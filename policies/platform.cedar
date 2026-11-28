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
