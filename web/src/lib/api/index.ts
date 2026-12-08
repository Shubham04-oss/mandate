/**
 * The one place the web app talks to the core. Shapes and rules follow section 4 of
 * docs/superpowers/specs/2026-11-21-v1-remaining-design.md; where the core differs, the core wins.
 *
 * VITE_MANDATE_API_URL names the core and is fixed at build time. In `npm run dev` and tests, leaving
 * it unset answers every call from contract-shaped stand-ins (./standin.ts). A production build
 * without it fails (./api-url.ts), and the stand-ins are never part of one.
 */

// ── Contract shapes (4.3, 5.2; core/src/api where they differ) ───────────────────────────────────
// Timestamps are RFC 3339 in UTC, as the core writes them.

export type Person = {
	id: string;
	name: string;
	/** Null for a member who left (core/src/api/org.rs `person`). */
	email: string | null;
	avatar_url?: string;
};
export type Org = {
	id: string;
	name: string;
	/** Null where the core reads no counts: the sign-in picker, and orgs other than the session's. */
	summary: { people: number; agents: number } | null;
};
export type TeamRef = { id: string; name: string };
/** Who may approve a team bot's requests: anyone in the team, or only its approvers. */
export type TeamApprovals = "any_member" | "approvers";
/** A team in the list (core/src/api/teams.rs `list`). */
export type Team = {
	id: string;
	name: string;
	/** Made in Mandate, or synced from a directory, whose name and members are the directory's. */
	source: "manual" | "directory";
	members: number;
	approvals: TeamApprovals;
	/** The viewer is this team's admin. */
	is_admin: boolean;
	/** The core's hint that the viewer may manage this team (org admin or team admin). */
	can_manage: boolean;
};
export type TeamRole = "member" | "admin";
export type TeamMember = Person & { role: TeamRole; approver: boolean };
/** One team with its members (core/src/api/teams.rs `detail_view`). */
export type TeamDetail = Omit<Team, "members"> & {
	members: TeamMember[];
	/** Its bots answer agents of members outside the team (ORY-232). */
	bots_answer_org: boolean;
};
/** A chat shared into a team or with one of its bots (core/src/api/teams.rs `conversations`). */
export type TeamConversation = Conversation & {
	owner: Person;
	/** The ids of the teams it is shared into. */
	shared_with: string[];
};
/** One thing a team's bots remember (core/src/api/team_memory.rs). */
export type TeamMemory = { id: string; text: string; saved_at: string };
/** An org role, as WorkOS holds it (core/src/events `Role`). */
export type Role = "owner" | "admin" | "member";
export type Me = {
	person: Person;
	org: Org;
	orgs: Org[];
	mfa_enabled: boolean;
	is_admin: boolean;
	role: Role;
	teams: TeamRef[];
};
/**
 * One person on the members routes (core/src/api/org.rs `member_view`). `joined_at`, `directory`
 * and `can_remove` are the shape proposed in ORY-112; until the core sends them, the People page
 * shows no join date, no directory badge and no Remove.
 */
export type Member = Person & {
	role: Role;
	/** When they joined; null for members from before it was recorded. */
	joined_at?: string | null;
	/** Provisioned by directory sync, so their membership is managed there. */
	directory?: boolean;
	/** The core's hint that the viewer may remove this member now. */
	can_remove?: boolean;
};
/** A pending invitation (core/src/api/invites.rs `finish`). */
export type Invite = {
	id: string;
	email: string;
	role: Role;
	state: "pending";
	expires_at: string;
	created_at: string;
	/** Null when no member here sent it (a dashboard invite, or someone who left). */
	inviter: Person | null;
};
/**
 * `name` is "Atlas" until someone names it. `kind` and `owner` are null when the agent is gone
 * (core/src/api/agents.rs `agent_view`).
 */
export type Agent = {
	id: string;
	name: string;
	kind: "personal" | "team" | null;
	owner: Person | TeamRef | null;
	enabled: boolean;
	/** A team bot's description, shown only; null when it has none. */
	description?: string | null;
	/** Off because its team paused it, so its team can resume it (false: turned off otherwise). */
	paused?: boolean;
	/** The character it is drawn as (`assets/agent-avatars`); null until someone picks one. */
	avatar?: string | null;
};
/** What a team's admins change about one of its bots; an empty description clears it. */
export type BotChange = {
	name?: string;
	description?: string;
	paused?: boolean;
};
export type ApprovalState =
	| "pending"
	| "approved"
	| "denied"
	| "used"
	| "expired";
export type Approval = {
	id: string;
	agent: Agent;
	tool: string;
	args: Record<string, unknown>;
	/** Null for a tool the core no longer serves (core/src/api/approvals.rs). */
	effect: "read" | "write" | "external" | "delete" | null;
	requested_by: Person;
	requested_at: string;
	expires_at: string;
	state: ApprovalState;
	decided_by: Person | null;
	decided_at: string | null;
	can_decide: boolean;
	/** The conversation that asked, or null (an ask from outside a conversation). */
	conversation: string | null;
};
/** A team bot's change, on its team's feed only (core/src/api/activity.rs `BOT_CHANGES`). */
export type BotChangeDecision =
	| "agent_created"
	| "agent_renamed"
	| "agent_described"
	| "agent_paused"
	| "agent_resumed"
	| "agent_removed";
export type Activity = {
	id: string;
	at: string;
	agent: Agent;
	member: Person;
	tool: string;
	decision: "run" | "ask" | "refuse" | BotChangeDecision;
	reason?: string;
	approval_id?: string;
	approved_by?: Person;
	/** How an ask's approval ended; null for runs, refusals and asks from before it was recorded. */
	outcome?: "approved" | "denied" | "expired" | "pending" | null;
	/** A run the gate allowed whose tool then failed (ORY-282). */
	failed?: boolean;
	/** An unattended run's call: started by a schedule or a Composio trigger. */
	started_by?: "schedule" | "trigger" | null;
	/** Where it happened: set only when the viewer may open that conversation. */
	conversation?: string | null;
};
export type Page<T> = { items: T[]; next: string | null };

/**
 * Something your agent remembers about you (core/src/api/memory.rs): one you or it saved, or one
 * the learning pass wrote. A retired one is hidden from recall and can be restored for 30 days.
 */
export type Memory = {
	id: string;
	text: string;
	saved_at: string;
	agent: string;
	source: "saved" | "learned";
	state: "live" | "retired";
	/** Set only when retired. */
	retired_at?: string;
	retired_reason?: "retired" | "superseded" | "merged";
};

/** How far a scheduled run may go without asking: lowest to highest. */
export type RunMode = "read_only" | "writes_ask" | "read_write";
/** A run your agent does on its own later (core/src/api/schedules.rs `view`). */
export type Schedule = {
	id: string;
	agent: string;
	/** `name` is null when the creator is no longer in the org. */
	created_by: { id: string; name: string | null };
	title: string;
	prompt: string;
	when: { cron: string; timezone: string } | { at: string };
	target: "web" | "slack";
	run_mode: RunMode;
	/** The strictest of its own mode and the agent's and org's ceilings. */
	effective_run_mode: RunMode;
	state: "active" | "paused" | "removed";
	/** Null when paused or it won't run again. */
	next_run_at: string | null;
	created_at: string;
};

/** A setting as the core reports it (core/src/settings.rs): its value and the layer it came from. */
export type Setting = {
	name: string;
	value: unknown;
	source: "default" | "org" | "agent" | "space" | "member";
	kind?: string;
};
export type SettingScope = "org" | "agent" | "space" | "member";

/** A channel and whether your org turned it on and you linked an account (core/src/channels). */
export type Channel = {
	kind: "slack" | "whatsapp" | "sms";
	enabled: boolean;
	linked: boolean;
	/** The last four digits of your linked phone (WhatsApp, SMS); the core never sends the number. */
	ending?: string;
	installation?: { id: string; agent: string | null };
};

/** The channels a person links by phone, with a code the core texts them. */
export type PhoneKind = Exclude<Channel["kind"], "slack">;

/** A browser session the agent opened (core/src/api/browser.rs): it drives, or you do. */
export type BrowserSession = {
	state: "open" | "human" | "closed";
	/** The site it was opened on. */
	host: string | null;
	expires_at: string;
};

/** Where a teammate's question stands (core/src/pending/mod.rs); `waiting` and `working` are open. */
export type RequestState =
	| "waiting"
	| "working"
	| "answered"
	| "declined"
	| "done"
	| "failed"
	| "expired"
	| "cancelled";
/** Who an answer is shown to: the asker alone, or the whole thread it was asked in. */
export type AnswerAudience = "asker" | "thread";
type Named = { id: string; name: string | null };
/** A question one member's agent asked another member (ask_member, core/src/api/requests.rs). */
export type MemberRequest = {
	id: string;
	state: RequestState;
	from: Named;
	to: Named;
	agent: Named;
	question: string;
	created_at: string;
	expires_at: string;
	/** The asked member's drafting chat, once they handed the question to their agent. */
	conversation?: string;
	/** `path` is the asked member's alone: how the answer went (ORY-212). */
	answer?: {
		text: string;
		audience: AnswerAudience;
		by: string;
		path?: AnswerPath | null;
	};
	/** Their agent's draft, held for them because it used something not known to be safe. Never the asker's. */
	draft?: { text: string; audience: AnswerAudience | null };
	/** What the drafting chat used, for the asked member alone. */
	sources?: AnswerSource[];
};
/** How an answer went: sent on its own, the held draft as is or edited, or the member's own words. */
export type AnswerPath = "auto" | "send" | "edit" | "self";
/** One tool a drafting chat ran (core/src/pending/sources.rs); only all public or shared goes out unreviewed. */
export type AnswerSource = {
	tool: string;
	effect: string;
	class: "public" | "shared" | "private" | "unknown";
	calls: number;
};
/**
 * What the asked member does (core/src/api/requests.rs `AnswerBody`): send the held draft as is,
 * send an edit of it, answer in their own words, or decline. `audience` left out keeps the draft's.
 */
export type AnswerAction =
	| { action: "send"; audience?: AnswerAudience }
	| { action: "edit" | "self"; text: string; audience?: AnswerAudience }
	| { action: "decline" };

/**
 * Something the person's agent started and is still waiting on (core/src/api/requests.rs
 * `pending`): a question it asked a teammate, or a browser it handed to the person. A handoff
 * names its browser session and site; `id` is the item's own, which `pending.cancel` takes.
 */
export type PendingItem = {
	id: string;
	kind: "member_request" | "tool_task";
	state: "waiting" | "working";
	created_at: string;
	expires_at: string;
	session?: string;
	host?: string | null;
};

/**
 * What an inbox item is (core/src/api/inbox.rs `Kind`). `admin_access`: an admin opened one of
 * your chats (fyi while open); `team_digest`: a team's day in counts (fyi for a day);
 * `agent_reply`: your agent's held reply to another agent (needs you while held).
 */
export type InboxType =
	| "approval"
	| "question"
	| "handoff"
	| "run_blocked"
	| "run_failed"
	| "grant_ending"
	| "standing_suggestion"
	| "admin_access"
	| "team_digest"
	| "agent_reply";
export type InboxTab = "needs_you" | "fyi" | "done";
/**
 * One thing in the person's inbox (core/src/api/inbox.rs `view`). It carries ids, tool names and a
 * summary only, never a question's words or an approval's arguments: those load when it opens.
 */
export type InboxItem = {
	/** `{type}:{id of the approval, request, task, run or grant}`. */
	id: string;
	type: InboxType;
	tab: InboxTab;
	created_at: string;
	expires_at: string | null;
	agent: { id: string; name: string } | null;
	owner: { id: string; name: string } | null;
	team: { id: string; name: string } | null;
	summary: string;
	tool: string | null;
	grant: string | null;
	/** Where it is handled, as an app path. */
	link: string | null;
	/** How a `done` item settled; null while it is open. */
	resolution: {
		how: string;
		by: { id: string; name: string } | null;
		at: string | null;
	} | null;
	/** `standing_suggestion` only: the grant it would make and why. */
	suggestion?: StandingSuggestionDetail;
	/** `admin_access` only: the admin who opened the chat. */
	by?: { id: string; name: string };
	/** `team_digest` only: the day's counts. */
	digest?: TeamDigest;
};
/** A team's day as its digest counts it (core/src/team_digest.rs `json`); `day` is a UTC date. */
export type TeamDigest = {
	day: string;
	calls_run: number;
	asks_approved: number;
	asks_denied: number;
	asks_expired: number;
	requests_answered: number;
	refused: number;
	withheld: number;
};
/** The always-allow grant a suggestion would make, and the asks behind it (core/src/api/standing.rs `detail`). */
export type StandingSuggestionDetail = {
	grant: {
		principal: GrantPrincipal;
		tool: string;
		standing: true;
		days: number;
	};
	/** Approved `approved` of `asked` times in the last `days` days. */
	evidence: { approved: number; asked: number; days: number };
};
/** A suggestion to always allow a tool (core/src/api/standing.rs `view_one`); admins decide it. */
export type StandingSuggestion = StandingSuggestionDetail & {
	id: string;
	/** The approval it was suggested from. */
	approval: string;
	state: "open" | "confirmed" | "declined";
	suggested_by: Person;
	suggested_at: string;
	decided_by: Person | null;
	decided_at: string | null;
	/** The grant a confirm made. */
	granted: string | null;
};
/** The inbox's badges, over exactly what `/v1/inbox` lists. */
export type InboxCount = Record<InboxTab, number> & {
	needs_you_by_type: Record<InboxType, number>;
};

/** Who wrote a message in a room or a DM: a person, or an agent (ORY-236). */
export type MessageAuthor = {
	kind: "member" | "agent";
	id: string;
	name: string;
};
/**
 * What an agent is working through, on its message in a room (proposed for ORY-237): `done` of
 * `total` steps, and the one under way (null once finished).
 */
export type MessageWork = {
	title: string;
	done: number;
	total: number;
	now: string | null;
};
/**
 * An agent's ask for an OK, on its message in a room (proposed for ORY-237). It names the approval;
 * the person decides it on Needs you, never in the room. `answered` is how it ended, null while open.
 */
export type MessageAsk = {
	approval: string;
	title: string;
	detail: string | null;
	answered: "approved" | "denied" | null;
};
/**
 * One message in a room or a DM (ORY-236). `conversation`, `work` and `ask` are the additive fields
 * proposed for ORY-237: the agent's chat it came from (set only when the viewer may open it), what
 * it's working through, and an ask for an OK.
 * ponytail: the core doesn't send them yet; only the stand-in does, so a real room shows text alone.
 */
export type Message = {
	id: string;
	author: MessageAuthor;
	text: string;
	created_at: string;
	conversation?: string | null;
	work?: MessageWork | null;
	ask?: MessageAsk | null;
};
/** A page of a room's or DM's messages, oldest to newest within the page; the cursor goes back. */
export type MessagePage = { items: Message[]; next_cursor: string | null };
/** A room people and their agents talk in, in a team or the whole org (ORY-236). */
export type Room = {
	id: string;
	name: string;
	team: TeamRef | null;
	/** Messages since the viewer last read it. */
	unread: number;
	last_message_at: string | null;
	created_at: string;
};
/** A direct message between the viewer and one teammate (ORY-236). */
export type Dm = {
	id: string;
	with: { id: string; name: string; email?: string };
	unread: number;
	last_message_at: string | null;
};

/** A conversation with the person's own agent (core/src/api/conversations.rs). */
/** `expired`: it waited for an OK nobody gave in time; Stop ends it. */
export type ConversationState =
	| "working"
	| "waiting"
	| "expired"
	| "idle"
	| "failed";
/** Where a conversation happens (core/src/channels `ChannelKind`). */
export type ChannelKind = "web" | "slack" | "whatsapp" | "sms";
export type Conversation = {
	id: string;
	title: string;
	state: ConversationState;
	/** The web replies only to its own; one in another channel is continued here instead. */
	channel: ChannelKind;
	/** The conversation this one continues, or null. */
	continued_from: { id: string; channel: ChannelKind } | null;
	/** The agent it speaks to (your own, or a team's bot), by its display name. */
	agent?: { id: string; name: string } | null;
	/** A run nobody typed: started by a schedule or a Composio trigger. */
	started_by?: "schedule" | "trigger" | null;
	/** Kept at the top of the list. */
	pinned: boolean;
	/** Out of the list and in Archived; nothing in it is deleted. */
	archived: boolean;
	created_at: string;
	updated_at: string;
};
/** What the owner may change about a conversation; the core trims a title to 1 to 80 characters. */
export type ConversationChange = {
	title?: string;
	pinned?: boolean;
	archived?: boolean;
};

/** What a tool call has got to; the core sends no call id or target, only the tool and this. */
export type ToolStatus =
	| "requested"
	| "running"
	| "completed"
	| "denied"
	| "failed";

/** One event of a conversation's stream; `id` is its place in the log, counting from 1. */
export type ConversationEvent = { id: number } & (
	| { kind: "message"; role: "user" | "assistant"; text: string }
	| {
			kind: "tool";
			name: string;
			status: ToolStatus;
			/** The browser session a `web.session.*` step drove, sent only to the person who opened it. */
			session?: string;
	  }
	| { kind: "approval_wait"; approval: Approval }
	| { kind: "approval_done"; approval_id: string; state: ApprovalState }
	| { kind: "error"; code: string; message: string }
	| { kind: "done" }
	| { kind: "document"; document: DocumentRef }
);

/**
 * A page the agent read in a conversation (core/src/api/documents.rs): kept for the people in it.
 * `url` is the page asked for, or a browser session's host only.
 */
export type DocumentRef = {
	id: string;
	title: string;
	url: string | null;
	source: "web";
	/** eve's call id, once the call that read it settled. */
	call: string | null;
};
export type DocumentFull = DocumentRef & {
	conversation: string;
	created_at: string;
	/** The page's text, shown as plain text only. */
	text: string;
};
/** What the directory finds (core/src/directory `Kind`). */
export type DirectoryKind = "member" | "agent" | "team";
/**
 * Someone or something in the org, as the directory shows it (core/src/directory `Node`): ids,
 * names, a member's role and teams, an agent's kind and owner. Never an email.
 */
export type DirectoryNode = {
	kind: DirectoryKind;
	id: string;
	name: string;
	role?: Role;
	teams?: TeamRef[];
	agent_kind?: "personal" | "team";
	owner?: { kind: DirectoryKind; id: string; name: string };
};
/** What `/v1/directory/resolve` answers; by id it is `resolved` or `none`. */
export type DirectoryResolution =
	| { status: "resolved"; pick: DirectoryNode }
	| { status: "ambiguous" | "none" };

/** Who an admin let use a tool, until when (core/src/api/grants.rs). */
export type GrantPrincipal = { kind: DirectoryKind; id: string };
export type Grant = {
	id: string;
	principal: GrantPrincipal;
	tool: string;
	/** Runs without asking each time; reads under a grant run anyway. */
	standing: boolean;
	expires_at: string;
	state: "active" | "expired";
	granted_by: Person;
	reason: string | null;
};
export type NewGrant = {
	principal: GrantPrincipal;
	tool: string;
	standing: boolean;
	/** At most 90 days from now. */
	expires_at: string;
	reason?: string;
};
/** How an enabled Composio app connects (core/src/api/tools.rs). */
export type ToolAppMode = "member" | "org";
/** One app in Composio's catalogue, with this org's state and the viewer's connection. */
export type ToolApp = {
	slug: string;
	name: string;
	logo: string | null;
	description: string | null;
	/** How many actions Composio lists for it. */
	actions: number;
	/** Connectable without an OAuth app of our own; only these can be turned on. */
	connectable: boolean;
	/** `null` while the app is off. */
	state: { mode: ToolAppMode; connected: boolean } | null;
};
export type ToolAppPage = {
	/** Every app this org turned on, first. */
	enabled: ToolApp[];
	items: ToolApp[];
	next_cursor: string | null;
	total: number;
};
/** Where an action sits: tags only ever make it stricter; `destructive` always asks. */
export type ToolActionColumn = "read" | "write" | "destructive";
export type ToolAction = {
	/** `composio.<app>.<action>`, what a grant or the allow list names. */
	id: string;
	name: string;
	description: string;
	column: ToolActionColumn;
};
export type ToolConnection = { id: string; since: string };
/**
 * An app's access preset (core/src/composio/access.rs `Level`): what runs without asking.
 * `custom` is what ticking actions one by one leaves; it is never chosen.
 */
export type ToolAppAccess = "ask" | "read" | "read_write" | "custom";
export type ToolAppDetail = {
	app: Omit<ToolApp, "state">;
	mode: ToolAppMode | null;
	/** The preset; null while the app is off. */
	access: ToolAppAccess | null;
	actions: ToolAction[];
	/** Action ids that run without asking. */
	allowed: string[];
	/** The viewer's own connection (member mode). */
	connection: ToolConnection | null;
	/** The org's shared connection (org mode). */
	org_connection: ToolConnection | null;
};
/** One trigger type an app offers; `config` is its JSON Schema (core/src/api/triggers.rs). */
export type ToolTriggerType = {
	slug: string;
	name: string;
	description: string;
	config: unknown;
	/** Admins allowed it, so members may set it. */
	allowed: boolean;
};
export type ToolTrigger = {
	id: string;
	type: string;
	name: string;
	/** The agent its runs start. */
	agent: string;
	state: "active" | "paused";
	run_mode: "read_only" | "writes_ask" | "read_write";
	config: Record<string, unknown>;
	/** On the org's shared account rather than its setter's own. */
	shared: boolean;
	created_by: string;
};
/** One audit row (core/src/api/audit.rs `json`): ids as the core recorded them, never names. */
export type AuditEntry = {
	id: string;
	at: string;
	agent: string;
	member: string;
	principal_kind: string;
	tool: string;
	/** `run`, `ask`, `refuse`, or what a person did (`audit_read`, `standing_confirmed`, ...). */
	decision: string;
	reason: string | null;
	approval_id: string | null;
	approved_by: string | null;
	space: string | null;
	run: string | null;
};
/** The approval an audit row names, as stored (core/src/api/audit.rs `approval`). */
export type AuditApproval = {
	id: string;
	agent: string;
	tool: string;
	requested_by: string;
	requested_at: string;
	approved_by: string | null;
	approved_at: string | null;
	denied_by: string | null;
	denied_at: string | null;
	decided_via: string | null;
	expires_at: string;
	used_at: string | null;
	expired_at: string | null;
	run: string | null;
};
/** One row with its approval and every row of that approval, oldest first. */
export type AuditDetail = AuditEntry & {
	approval: AuditApproval | null;
	chain: AuditEntry[];
};
/** What the audit log can be narrowed to; `from` and `to` are RFC 3339, `to` excluded. */
export type AuditFilter = {
	person?: string;
	agent?: string;
	team?: string;
	tool?: string;
	decision?: string;
	from?: string;
	to?: string;
};
/** The export: at most `cap` rows, `truncated` when there were more. */
export type AuditCsv = { csv: string; truncated: boolean; cap: number | null };
/** An admin's 30-minute window to read someone's chat (core/src/api/admin_access.rs). */
export type AdminAccess = {
	id: string;
	conversation: string;
	expires_at: string;
};

/** How Today read the calendar (core/src/today.rs `Calendar`); the strip shows only when `connected`. */
export type TodayCalendar =
	| "connected"
	| "not_connected"
	| "needs_access"
	| "unavailable";
/** What an agent prepared for a meeting, in a chat of its own. */
export type TodayPrep = {
	agent: string;
	agent_name: string;
	note: string;
	conversation: string;
};
/** One meeting today; `title` is null when the guard withheld it. */
export type TodayEvent = {
	id: string;
	title: string | null;
	withheld: boolean;
	start: string;
	end: string;
	all_day: boolean;
	preps: TodayPrep[];
};
/** The person's day (core/src/api/today.rs): `date` and `tz` are the day shown. */
export type Today = {
	calendar: TodayCalendar;
	date: string;
	tz: string;
	now: string;
	events: TodayEvent[];
};

/** The apps Home's inbox reads (core/src/home_inbox.rs `InboxApp`). */
export type HomeInboxApp = "slack" | "gmail" | "linear" | "github";
/** Something from an app that waits on the person (core/src/api/home_inbox.rs `list`). */
export type HomeInboxItem = {
	id: string;
	app: HomeInboxApp;
	/** The app's own id for it. */
	ref: string;
	/** The agent that brought it in. */
	agent: { id: string; name: string };
	from: string | null;
	subject: string | null;
	text: string;
	/** What the agent noted about it. */
	note: string | null;
	/** Where it opens in its app. */
	url: string | null;
	state: "open" | "done" | "handed";
	received_at: string;
	/** The chat it was handed to. */
	conversation: string | null;
};
/** `open` is how many are open per app, whatever the filter. */
export type HomeInbox = {
	items: HomeInboxItem[];
	open: Record<HomeInboxApp, number>;
};

/** Where agents talking to each other stand (core/src/pending/threads.rs). */
export type AgentThreadState = "open" | "closed" | "expired" | "cancelled";
/**
 * Two agents talking (core/src/api/agent_threads.rs `view`): `side` is the viewer's, and
 * `may_review` says whether they review its held replies.
 */
export type AgentThread = {
	id: string;
	state: AgentThreadState;
	side: "asker" | "target";
	asker: { agent: string; member: string };
	target: { agent: string; team: string | null };
	/** How many agents deep it was asked. */
	hop: number;
	/** The person whose ask started the chain. */
	root: { id: string; name: string | null };
	may_review: boolean;
	created_at: string;
	expires_at: string;
};
/** How a reply went out: on its own, the held draft as is, or edited. */
export type AgentMessagePath = "auto" | "send" | "edit";
/** One message; `text` is shown once posted or released, `draft` only to its reviewer while held. */
export type AgentMessage = {
	id: string;
	seq: number;
	side: "asker" | "target";
	state: "posted" | "held" | "released" | "declined" | "dropped";
	text: string | null;
	path: AgentMessagePath | null;
	created_at: string;
	draft?: string | null;
};
export type AgentThreadDetail = AgentThread & {
	messages: AgentMessage[];
	/** For a reviewer: the threads its agent asked others to answer this one. */
	fed_by?: { thread: string; owner: string }[];
};
/** What the reviewer does with a held reply. */
export type AgentReplyAction =
	| { action: "send" | "decline" }
	| { action: "edit"; text: string };

/** `inviter` is null when no one is named on the invitation (core/src/api/auth.rs). */
export type Invitation = { org: Org; inviter: Person | null; email: string };
export type MfaSetup = { qr_svg: string; secret: string; challenge: string };

// ── Sign-in outcomes (4.2) ───────────────────────────────────────────────────────────────────────

export type NextStep =
	| "mfa"
	| "mfa_setup"
	| "choose_org"
	| "verify_email"
	| "sso_required"
	| "method_required";

export type SignInOutcome =
	| { status: "signed_in"; me: Me }
	| {
			status: "next";
			next: NextStep;
			pending: string;
			orgs?: Org[];
			redirect_url?: string;
			methods?: string[];
	  };

// ── Errors (4.1) ─────────────────────────────────────────────────────────────────────────────────

export type ErrorCode =
	| "invalid_input"
	| "invalid_credentials"
	| "code_invalid"
	| "code_expired"
	| "pending_expired"
	| "mfa_required"
	| "email_unverified"
	| "org_required"
	| "no_access"
	| "rate_limited"
	| "forbidden"
	| "not_found"
	| "conflict"
	| "internal"
	// WorkOS has email codes turned off, for everyone (core/src/api/auth.rs, ORY-280).
	| "method_off"
	// Apps aren't set up, or Composio could not be reached (core/src/api/tools.rs).
	| "unavailable"
	// Channels and phone links (core/src/channels/identity.rs, twilio.rs).
	| "not_installed"
	| "installed"
	| "wrong_code"
	| "taken"
	| "daily_limit"
	| "phone_locked"
	// A reply from the web to another channel's conversation; continuing it to a channel that isn't
	// built yet (core/src/api/conversations.rs).
	| "other_channel"
	| "handoff_unavailable"
	// Text the guard refused to store or send (team memory, an agent's reply).
	| "screened_out"
	// Not a contract code: the request never reached the core.
	| "unreachable";

const contractCodes = new Set<string>([
	"invalid_input",
	"invalid_credentials",
	"code_invalid",
	"code_expired",
	"pending_expired",
	"mfa_required",
	"email_unverified",
	"org_required",
	"no_access",
	"rate_limited",
	"forbidden",
	"not_found",
	"conflict",
	"internal",
	"unavailable",
	"not_installed",
	"installed",
	"wrong_code",
	"taken",
	"daily_limit",
	"phone_locked",
	"other_channel",
	"handoff_unavailable",
	"screened_out",
]);

export class ApiError extends Error {
	constructor(
		readonly code: ErrorCode,
		message: string,
		/** HTTP status; 0 when the request never got an answer. */
		readonly status: number,
		/** Seconds to wait, from `Retry-After` on 429. */
		readonly retryAfter?: number,
	) {
		super(message);
		this.name = "ApiError";
	}

	/** No session: the person has to sign in. A wrong password or a two-step demand is a 401 too. */
	get signedOut() {
		return this.status === 401 && this.code === "forbidden";
	}
}

/** Whether an error means the session is gone; sign-in's own calls handle their 401s in place. */
export function isLostSession(error: unknown, path: string): boolean {
	return (
		error instanceof ApiError &&
		error.signedOut &&
		!path.startsWith("/v1/auth/")
	);
}

// A fresh load of the sign-in page, so nothing of the old session stays in memory.
let goToSignIn = () => {
	if (typeof window !== "undefined" && window.location.pathname !== "/sign-in")
		window.location.assign("/sign-in");
};

/** Replaces what happens when the session is gone; for tests. */
export function onSignedOut(fn: () => void) {
	goToSignIn = fn;
}

/**
 * Asks the core whether the session still holds. A lost one goes to /sign-in through call(), as any
 * call would; any other failure (the core unreachable) counts as still signed in.
 */
export async function stillSignedIn(): Promise<boolean> {
	try {
		await api.me();
		return true;
	} catch (e) {
		return !(e instanceof ApiError && e.signedOut);
	}
}

/**
 * Whether a session holds, for the sign-in pages: unlike stillSignedIn, a signed-out visitor stays
 * where they are rather than going to /sign-in. Any failure counts as signed out.
 */
export async function hasSession(): Promise<boolean> {
	try {
		await send<Me>("GET", "/v1/me");
		return true;
	} catch {
		return false;
	}
}

const fallbackMessage = "Something went wrong. Try again.";

/** Turns any response into the body the contract promises, or throws its error as an ApiError. */
export async function readResponse<T>(res: Response): Promise<T> {
	const text = await res.text();
	if (res.ok) return (text ? JSON.parse(text) : undefined) as T;

	let code: ErrorCode = "internal";
	let message = fallbackMessage;
	try {
		const body = JSON.parse(text) as {
			error?: { code?: unknown; message?: unknown };
		};
		if (
			typeof body.error?.code === "string" &&
			contractCodes.has(body.error.code)
		) {
			code = body.error.code as ErrorCode;
		}
		if (typeof body.error?.message === "string" && body.error.message) {
			message = body.error.message;
		}
	} catch {
		// not JSON: keep the generic message rather than showing raw text
	}
	const retry = Number(res.headers.get("Retry-After"));
	return Promise.reject(
		new ApiError(
			code,
			message,
			res.status,
			Number.isFinite(retry) && retry > 0 ? retry : undefined,
		),
	);
}

// ── Transport ────────────────────────────────────────────────────────────────────────────────────

/** The core's origin, e.g. http://localhost:8080. Empty means stand-ins, in dev and tests only. */
export const apiBaseUrl = (import.meta.env.VITE_MANDATE_API_URL ?? "")
	.trim()
	.replace(/\/+$/, "");

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** A W3C `traceparent` with fresh random ids, sampled. */
export function traceparent(): string {
	const hex = (bytes: number) =>
		Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) =>
			b.toString(16).padStart(2, "0"),
		).join("");
	return `00-${hex(16)}-${hex(8)}-01`;
}

/** Builds the fetch options every call uses; exported for its test. */
export function requestInit(method: Method, body?: unknown): RequestInit {
	const headers: Record<string, string> = { Accept: "application/json" };
	if (body !== undefined) headers["Content-Type"] = "application/json";
	if (method !== "GET") {
		// CSRF guard the core checks on every state-changing request (4.1).
		headers["X-Mandate"] = "1";
		// A new trace per action, which the core links to (never joins). Not on GETs: a custom header
		// would cost each read a CORS preflight, which these requests already pay.
		headers.traceparent = traceparent();
	}
	return {
		method,
		credentials: "include",
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
	};
}

/** Every call to the core goes through here, so a lost session is handled in this one place. */
async function call<T>(
	method: Method,
	path: string,
	body?: unknown,
	read: (res: Response) => Promise<T> = readResponse,
): Promise<T> {
	try {
		return await send<T>(method, path, body, read);
	} catch (e) {
		if (isLostSession(e, path)) goToSignIn();
		throw e;
	}
}

async function send<T>(
	method: Method,
	path: string,
	body?: unknown,
	read: (res: Response) => Promise<T> = readResponse,
): Promise<T> {
	if (!apiBaseUrl) {
		// Loaded on demand inside the DEV branch, so a production bundle never carries the stand-ins.
		if (import.meta.env.DEV) {
			const { standIn } = await import("#/lib/api/standin.ts");
			return read(await standIn(method, path, body));
		}
		// Never reached in a production build: the build fails without the URL.
		throw new ApiError(
			"unreachable",
			"oryxa isn't set up to reach its server.",
			0,
		);
	}
	let res: Response;
	try {
		res = await fetch(`${apiBaseUrl}${path}`, requestInit(method, body));
	} catch {
		throw new ApiError(
			"unreachable",
			"Can't reach oryxa right now. Check your connection and try again.",
			0,
		);
	}
	return read(res);
}

/** Reads the audit export as text, with whether the core cut it at its cap; errors as any call. */
export async function readCsv(res: Response): Promise<AuditCsv> {
	if (!res.ok) return readResponse<AuditCsv>(res);
	const cap = Number(res.headers.get("x-mandate-row-cap"));
	return {
		csv: await res.text(),
		truncated: res.headers.get("x-mandate-truncated") === "true",
		cap: Number.isFinite(cap) && cap > 0 ? cap : null,
	};
}

function query(params: Record<string, string | undefined>): string {
	const q = new URLSearchParams();
	for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
	const s = q.toString();
	return s ? `?${s}` : "";
}

// ── Endpoints (4.3) ──────────────────────────────────────────────────────────────────────────────

export const api = {
	auth: {
		codeStart: (email: string) =>
			call<void>("POST", "/v1/auth/code/start", { email }),
		codeVerify: (email: string, code: string) =>
			call<SignInOutcome>("POST", "/v1/auth/code/verify", { email, code }),
		password: (email: string, password: string) =>
			call<SignInOutcome>("POST", "/v1/auth/password", { email, password }),
		/** Self-serve sign-up: once the email is verified, the core creates the organization with
		 * this person as its admin. */
		signUp: (input: {
			email: string;
			password: string;
			name: string;
			orgName: string;
		}) =>
			call<SignInOutcome>("POST", "/v1/auth/sign-up", {
				email: input.email,
				password: input.password,
				name: input.name,
				org_name: input.orgName,
			}),
		/** A sign-up's step also takes the password again: the core kept none before the code. */
		verifyEmail: (pending: string, code: string, password?: string) =>
			call<SignInOutcome>("POST", "/v1/auth/verify-email", {
				pending,
				code,
				...(password === undefined ? {} : { password }),
			}),
		resendVerification: (pending: string) =>
			call<void>("POST", "/v1/auth/verify-email/resend", { pending }),
		mfaVerify: (pending: string, code: string) =>
			call<SignInOutcome>("POST", "/v1/auth/mfa/verify", { pending, code }),
		/** With `pending` during sign-in; without it when already signed in. */
		mfaSetup: (pending?: string) =>
			call<MfaSetup>("POST", "/v1/auth/mfa/setup", pending ? { pending } : {}),
		/** Answers an outcome during sign-in, nothing (204) when already signed in. */
		mfaEnable: (input: { pending?: string; challenge: string; code: string }) =>
			call<SignInOutcome | undefined>("POST", "/v1/auth/mfa/enable", input),
		chooseOrg: (pending: string, org: string) =>
			call<SignInOutcome>("POST", "/v1/auth/choose-org", { pending, org }),
		/** 404 `not_found` when the email's domain has no SSO. */
		ssoStart: (email: string) =>
			call<{ redirect_url: string }>("POST", "/v1/auth/sso/start", { email }),
		forgotPassword: (email: string) =>
			call<void>("POST", "/v1/auth/password/forgot", { email }),
		resetPassword: (token: string, password: string) =>
			call<void>("POST", "/v1/auth/password/reset", { token, password }),
		invite: (token: string) =>
			call<Invitation>("GET", `/v1/auth/invite/${encodeURIComponent(token)}`),
		acceptInvite: (
			token: string,
			body: { password: string; name: string } | { code: string },
		) =>
			call<SignInOutcome>(
				"POST",
				`/v1/auth/invite/${encodeURIComponent(token)}/accept`,
				body,
			),
		signOut: () => call<void>("POST", "/v1/auth/sign-out"),
	},
	me: () => call<Me>("GET", "/v1/me"),
	org: {
		members: (q?: string, cursor?: string) =>
			call<Page<Member>>("GET", `/v1/org/members${query({ q, cursor })}`),
		/** 403 unless an owner, or an admin moving someone between member and admin; 409 for the
		 * last owner, someone who never signed in, or another change under way. */
		setRole: (id: string, role: Role) =>
			call<Member>("PATCH", `/v1/org/members/${encodeURIComponent(id)}/role`, {
				role,
			}),
		/** Proposed in ORY-112; the page offers it only once the core sends `can_remove`. */
		remove: (id: string) =>
			call<void>("DELETE", `/v1/org/members/${encodeURIComponent(id)}`),
		teams: () => call<{ items: Team[] }>("GET", "/v1/org/teams"),
		/** Teams (core/src/api/teams.rs). A directory team answers 409 to name and membership
		 * changes; only org owners and admins create or delete; a team admin manages their own. */
		team: {
			get: (id: string) =>
				call<TeamDetail>("GET", `/v1/org/teams/${encodeURIComponent(id)}`),
			/** Its bots' calls and calls in chats shared into it; 404 unless a member or org admin. */
			activity: (id: string, cursor?: string) =>
				call<Page<Activity>>(
					"GET",
					`/v1/activity${query({ team: id, cursor })}`,
				),
			/** 409 when another team has the name (any case). */
			create: (name: string) =>
				call<TeamDetail>("POST", "/v1/org/teams", { name }),
			update: (
				id: string,
				change: {
					name?: string;
					approvals?: TeamApprovals;
					bots_answer_org?: boolean;
				},
			) =>
				call<TeamDetail>(
					"PATCH",
					`/v1/org/teams/${encodeURIComponent(id)}`,
					change,
				),
			/** Its bots are disabled, and their grants and unspent approvals go with it. */
			delete: (id: string) =>
				call<void>("DELETE", `/v1/org/teams/${encodeURIComponent(id)}`),
			/** 404 for someone not in the org; 409 if already in the team. */
			addMember: (id: string, member: string) =>
				call<TeamMember>(
					"POST",
					`/v1/org/teams/${encodeURIComponent(id)}/members`,
					{ member },
				),
			/** Choosing an approver makes the team's approvals approvers-only. */
			setMember: (
				id: string,
				member: string,
				change: { role?: TeamRole; approver?: boolean },
			) =>
				call<TeamMember>(
					"PATCH",
					`/v1/org/teams/${encodeURIComponent(id)}/members/${encodeURIComponent(member)}`,
					change,
				),
			removeMember: (id: string, member: string) =>
				call<void>(
					"DELETE",
					`/v1/org/teams/${encodeURIComponent(id)}/members/${encodeURIComponent(member)}`,
				),
			/** Chats shared into it and chats with its bots, newest first; 403 unless a member or org admin. */
			conversations: (
				id: string,
				q: { cursor?: string; agent?: string; person?: string } = {},
			) =>
				call<Page<TeamConversation>>(
					"GET",
					`/v1/org/teams/${encodeURIComponent(id)}/conversations${query(q)}`,
				),
			/**
			 * What its bots remember: its members and org admins read it (403 otherwise); its admins
			 * and org admins add and forget.
			 */
			memory: {
				list: (id: string) =>
					call<{ memories: TeamMemory[] }>(
						"GET",
						`/v1/org/teams/${encodeURIComponent(id)}/memory`,
					),
				/**
				 * New text, or a copy of one of your own memories (`from`). `duplicate` when it was
				 * there already; 409 `conflict` when full; 422 `screened_out`; 429 past the change limit.
				 */
				add: (id: string, entry: { text: string } | { from: string }) =>
					call<{ id: string; duplicate: boolean }>(
						"POST",
						`/v1/org/teams/${encodeURIComponent(id)}/memory`,
						entry,
					),
				forget: (id: string, entry: string) =>
					call<void>(
						"DELETE",
						`/v1/org/teams/${encodeURIComponent(id)}/memory/${encodeURIComponent(entry)}`,
					),
			},
			/**
			 * The team's bots (ORY-193): its members and org admins read them (403 for anyone else);
			 * its admins and org admins change them.
			 */
			agents: {
				list: (id: string) =>
					call<{ items: Agent[] }>(
						"GET",
						`/v1/org/teams/${encodeURIComponent(id)}/agents`,
					),
				/** A new bot is on and has no grants. */
				create: (id: string, bot: { name: string; description?: string }) =>
					call<Agent>(
						"POST",
						`/v1/org/teams/${encodeURIComponent(id)}/agents`,
						bot,
					),
				/** 409 when resuming a bot that was turned off outside its team. */
				update: (id: string, agent: string, change: BotChange) =>
					call<Agent>(
						"PATCH",
						`/v1/org/teams/${encodeURIComponent(id)}/agents/${encodeURIComponent(agent)}`,
						change,
					),
				/** Its grants and pending approvals go; its chats and history stay. */
				remove: (id: string, agent: string) =>
					call<void>(
						"DELETE",
						`/v1/org/teams/${encodeURIComponent(id)}/agents/${encodeURIComponent(agent)}`,
					),
			},
		},
		/** Owners and admins only; only an owner invites, resends or revokes an owner. */
		invites: {
			list: () => call<{ items: Invite[] }>("GET", "/v1/org/invites"),
			/** 409 `conflict` when already a member or invited; 429 past the hourly limits. */
			send: (email: string, role: Role) =>
				call<Invite>("POST", "/v1/org/invites", { email, role }),
			/** 409 `conflict` once it is no longer pending; 429 past 3 resends an hour. */
			resend: (id: string) =>
				call<Invite>(
					"POST",
					`/v1/org/invites/${encodeURIComponent(id)}/resend`,
				),
			revoke: (id: string) =>
				call<void>("DELETE", `/v1/org/invites/${encodeURIComponent(id)}`),
		},
	},
	approvals: {
		list: (state: "pending" | "decided", cursor?: string) =>
			call<Page<Approval>>("GET", `/v1/approvals${query({ state, cursor })}`),
		/** 409 `conflict` when someone else decided first. */
		approve: (id: string) =>
			call<Approval>("POST", `/v1/approvals/${encodeURIComponent(id)}/approve`),
		deny: (id: string) =>
			call<Approval>("POST", `/v1/approvals/${encodeURIComponent(id)}/deny`),
		/**
		 * Suggests always allowing this approval's tool for its agent, for an admin to decide; the
		 * open suggestion when there is one already. 403 unless you may decide the approval.
		 */
		suggestStanding: (id: string) =>
			call<StandingSuggestion>(
				"POST",
				`/v1/approvals/${encodeURIComponent(id)}/suggest-standing`,
			),
	},
	/**
	 * Org admins decide suggestions (403 otherwise). 409 `conflict` once decided, or when the grant
	 * can no longer be made (the suggestion is then declined).
	 */
	standing: {
		confirm: (id: string) =>
			call<StandingSuggestion>(
				"POST",
				`/v1/standing-suggestions/${encodeURIComponent(id)}/confirm`,
			),
		decline: (id: string) =>
			call<StandingSuggestion>(
				"POST",
				`/v1/standing-suggestions/${encodeURIComponent(id)}/decline`,
			),
	},
	/** What your agent remembers about you; 404 when memory isn't set up on the core. */
	memory: {
		list: () =>
			call<{ memories: Memory[] }>(
				"GET",
				`/v1/memory${query({ scope: "member" })}`,
			),
		forget: (id: string) =>
			call<void>("DELETE", `/v1/memory/${encodeURIComponent(id)}`),
		/** Brings back a retired memory; 404 once it is gone or past 30 days. */
		restore: (id: string) =>
			call<void>("POST", `/v1/memory/${encodeURIComponent(id)}/restore`),
	},
	/** Schedules you made, or of agents you decide for; admins see all. */
	schedules: {
		list: () => call<{ schedules: Schedule[] }>("GET", "/v1/schedules"),
		/** 422 `higher_mode` when a run mode would rise; it can only be lowered. */
		update: (
			id: string,
			change: { state?: "active" | "paused"; run_mode?: RunMode },
		) => call<void>("PATCH", `/v1/schedules/${encodeURIComponent(id)}`, change),
		remove: (id: string) =>
			call<void>("DELETE", `/v1/schedules/${encodeURIComponent(id)}`),
	},
	/** Org, agent and space settings change for org admins only (403 otherwise); member ones for you. */
	settings: {
		list: (scope: SettingScope, id?: string) =>
			call<{ settings: Setting[] }>(
				"GET",
				`/v1/settings${query({ scope, id })}`,
			),
		/** 422 when the value isn't one the setting allows. */
		change: (scope: SettingScope, name: string, value: unknown, id?: string) =>
			call<void>(
				"PUT",
				`/v1/settings/${scope}/${encodeURIComponent(name)}`,
				id ? { id, value } : { value },
			),
		/** Back to the scope above, or the default. */
		reset: (scope: SettingScope, name: string, id?: string) =>
			call<void>(
				"DELETE",
				`/v1/settings/${scope}/${encodeURIComponent(name)}${query({ id })}`,
			),
	},
	/** Slack and the other chat channels; 404 when the core has no Slack app configured. */
	channels: {
		list: () => call<{ channels: Channel[] }>("GET", "/v1/channels"),
		/** Admins: Slack's install page to send the browser to; it comes back to /settings/channels. */
		installSlack: () =>
			call<{ url: string }>("POST", "/v1/channels/slack/install"),
		/** Slack's sign-in page that links your Slack account; 409 `not_installed` before install. */
		linkSlack: () => call<{ url: string }>("POST", "/v1/channels/slack/link"),
		/** Admins: turns WhatsApp or SMS on for the org; 409 `installed` when it's on already. */
		enable: (kind: PhoneKind) =>
			call<{ installation: string }>("POST", `/v1/channels/${kind}/enable`),
		/** Texts a 6-digit code to the phone; 404 where the core has no such channel. */
		linkPhone: (kind: PhoneKind, phone: string) =>
			call<{ pending: string }>("POST", `/v1/channels/${kind}/link`, {
				phone,
			}),
		/** The code proves the phone, which links it; 400 `wrong_code` for a wrong or expired one. */
		verifyPhone: (kind: PhoneKind, pending: string, code: string) =>
			call<void>("POST", `/v1/channels/${kind}/link/verify`, {
				pending,
				code,
			}),
		unlink: (kind: Channel["kind"]) =>
			call<void>("DELETE", `/v1/channels/identities/${kind}`),
		/** Admins: turns the channel off for everyone. */
		remove: (installation: string) =>
			call<void>(
				"DELETE",
				`/v1/channels/installations/${encodeURIComponent(installation)}`,
			),
		/** Admins: which team agent answers in Slack; null for each person's own agent. */
		setAgent: (installation: string, agent: string | null) =>
			call<void>(
				"PUT",
				`/v1/channels/installations/${encodeURIComponent(installation)}/agent`,
				{ agent },
			),
	},
	/**
	 * The agent's browser sessions: whoever opened one may watch, take over and give it back; a
	 * decider of an ask that names it may watch while the agent drives. Anyone else gets 404.
	 */
	browser: {
		get: (id: string) =>
			call<BrowserSession>(
				"GET",
				`/v1/browser/sessions/${encodeURIComponent(id)}`,
			),
		/** A live view address for this browser only, good for 5 minutes; never store or share it. */
		live: (id: string) =>
			call<{ url: string; expires_at: string }>(
				"POST",
				`/v1/browser/sessions/${encodeURIComponent(id)}/live`,
				{},
			),
		/** 409 when it isn't the agent's turn to drive (already yours, or ended). */
		takeover: (id: string) =>
			call<void>(
				"POST",
				`/v1/browser/sessions/${encodeURIComponent(id)}/takeover`,
				{},
			),
		release: (id: string) =>
			call<void>(
				"POST",
				`/v1/browser/sessions/${encodeURIComponent(id)}/release`,
				{},
			),
	},
	/** Pages the agent read in a conversation; 404 `not_found` for anyone else's. */
	documents: {
		get: (id: string) =>
			call<DocumentFull>("GET", `/v1/documents/${encodeURIComponent(id)}`),
		/** Newest first, without their text. */
		list: (conversation: string) =>
			call<{ documents: Omit<DocumentFull, "text">[] }>(
				"GET",
				`/v1/conversations/${encodeURIComponent(conversation)}/documents`,
			),
	},
	/** Questions from teammates' agents (`inbox`), and the ones your agent asked (`sent`). */
	requests: {
		list: (box: "inbox" | "sent") =>
			call<{ requests: MemberRequest[] }>(
				"GET",
				`/v1/requests${query({ box })}`,
			),
		/** 404 `not_found` unless you asked it or were asked it. */
		get: (id: string) =>
			call<MemberRequest>("GET", `/v1/requests/${encodeURIComponent(id)}`),
		/**
		 * 409 `conflict` once settled or when there is no draft to send; 422 `screened_out` when the
		 * answer looks like instructions.
		 */
		answer: (id: string, body: AnswerAction) =>
			call<void>("POST", `/v1/requests/${encodeURIComponent(id)}/answer`, body),
		decline: (id: string) =>
			call<void>("POST", `/v1/requests/${encodeURIComponent(id)}/decline`),
		/** Hands it to your own agent, which drafts in a new chat; a safe answer goes at once, else it waits for you. */
		delegate: (id: string) =>
			call<{ conversation: string }>(
				"POST",
				`/v1/requests/${encodeURIComponent(id)}/delegate`,
			),
	},
	/** What the person's agent is waiting on: its questions to teammates and browser handoffs. */
	/** Everything that needs the person, one tab at a time, newest first (ORY-184). */
	inbox: {
		list: (
			q: {
				tab?: InboxTab;
				type?: InboxType;
				team?: string;
				cursor?: string;
			} = {},
		) => call<Page<InboxItem>>("GET", `/v1/inbox${query(q)}`),
		count: (team?: string) =>
			call<InboxCount>("GET", `/v1/inbox/count${query({ team })}`),
	},
	/** What came in from the person's apps for them (ORY-243), newest first. */
	homeInbox: {
		/** `done` lists the settled ones (done or handed). */
		list: (q: { app?: HomeInboxApp; state?: "open" | "done" } = {}) =>
			call<HomeInbox>("GET", `/v1/home/inbox${query(q)}`),
		/** 409 `conflict` once settled; 429 past 60 changes a minute. */
		done: (id: string) =>
			call<{ id: string; state: "done" }>(
				"POST",
				`/v1/home/inbox/${encodeURIComponent(id)}/done`,
			),
		/**
		 * Hands it to your own agent, or `agent`, in a new chat. 403 `no_access` for an agent you
		 * may not use; 503 `unavailable` when agents are down; 409 `conflict` once settled.
		 */
		hand: (id: string, agent?: string) =>
			call<{ id: string; state: "handed"; conversation: string }>(
				"POST",
				`/v1/home/inbox/${encodeURIComponent(id)}/hand`,
				agent ? { agent } : {},
			),
	},
	/** The person's meetings today from their own calendar, in `tz` (an IANA zone; UTC without). */
	today: (tz?: string) => call<Today>("GET", `/v1/today${query({ tz })}`),
	/** Agents talking to each other (ORY-232): the threads the viewer may see. */
	agentThreads: {
		list: () => call<{ items: AgentThread[] }>("GET", "/v1/agent-threads"),
		/** 404 `not_found` for one you may not see. */
		get: (id: string) =>
			call<AgentThreadDetail>(
				"GET",
				`/v1/agent-threads/${encodeURIComponent(id)}`,
			),
		/**
		 * Sends, edits or declines a held reply. 409 `conflict` when the thread ended or nothing
		 * waits; 422 `screened_out` for an edit the guard refuses.
		 */
		review: (id: string, message: string, action: AgentReplyAction) =>
			call<void>(
				"POST",
				`/v1/agent-threads/${encodeURIComponent(id)}/messages/${encodeURIComponent(message)}`,
				action,
			),
	},
	/** Org admins only (403 otherwise); every read is itself audited. */
	audit: {
		list: (filter: AuditFilter & { cursor?: string } = {}) =>
			call<Page<AuditEntry>>("GET", `/v1/audit${query(filter)}`),
		/** 404 `not_found` for a row that isn't there. */
		get: (id: string) =>
			call<AuditDetail>("GET", `/v1/audit/${encodeURIComponent(id)}`),
		/** The filtered log as CSV, at most 50,000 rows. */
		csv: (filter: AuditFilter = {}) =>
			call<AuditCsv>(
				"GET",
				`/v1/audit.csv${query(filter)}`,
				undefined,
				readCsv,
			),
		/**
		 * Opens someone's chat to read for 30 minutes, telling them why (1 to 200 characters). 409
		 * `conflict` for your own chat; 403 for an owner's chat unless you're an owner.
		 */
		access: (conversation: string, reason: string) =>
			call<AdminAccess>("POST", "/v1/audit/access", { conversation, reason }),
	},
	pending: {
		list: () => call<{ items: PendingItem[] }>("GET", "/v1/pending"),
		/** The asker takes back a question that's still open; 409 `conflict` once settled. */
		cancel: (id: string) =>
			call<void>("POST", `/v1/pending/${encodeURIComponent(id)}/cancel`),
	},
	/** The identity resolver (core/src/api/directory.rs): read-only, never records a pick. */
	directory: {
		/** Up to 20 matches, best first for the viewer; 400 `invalid_input` for an empty or over-long query. */
		search: (q: string, kind?: DirectoryKind) =>
			call<{ items: DirectoryNode[] }>(
				"GET",
				`/v1/directory/search${query({ q, kind })}`,
			),
		/** One node by id; `none` once it's gone (a disabled agent, a member who left). */
		byId: (kind: DirectoryKind, id: string) =>
			call<DirectoryResolution>(
				"GET",
				`/v1/directory/resolve${query({ mention: `${kind}:${id}`, kind })}`,
			),
	},
	activity: (cursor?: string) =>
		call<Page<Activity>>("GET", `/v1/activity${query({ cursor })}`),
	agents: () => call<{ items: Agent[] }>("GET", "/v1/agents"),
	agent: {
		/** Its owner, or an org owner or admin; 400 `invalid_input` unless 1 to 40 characters. */
		rename: (id: string, name: string) =>
			call<Agent>("PATCH", `/v1/agents/${encodeURIComponent(id)}`, { name }),
		/** Picks the character it is drawn as; one of `AVATARS` in lib/avatars.ts. */
		setAvatar: (id: string, avatar: string) =>
			call<Agent>("PATCH", `/v1/agents/${encodeURIComponent(id)}`, { avatar }),
	},
	conversations: {
		/**
		 * The person's own conversations, pinned first, then newest first. `q` matches the title or
		 * first message (up to 200 characters); archived ones are left out unless `archived` asks for
		 * only them.
		 */
		list: ({
			cursor,
			q,
			archived,
		}: {
			cursor?: string;
			q?: string;
			archived?: boolean;
		} = {}) =>
			call<Page<Conversation>>(
				"GET",
				`/v1/conversations${query({
					cursor,
					q: q?.trim(),
					archived: archived ? "true" : undefined,
				})}`,
			),
		/** One of the person's own conversations; 404 `not_found` for anyone else's. */
		get: (id: string) =>
			call<Conversation>("GET", `/v1/conversations/${encodeURIComponent(id)}`),
		/**
		 * With your own agent, or with `agent`, a bot of one of your teams. 403 `no_access` when the
		 * person has no agent yet or may not use that one; 403 `agent_paused` for a paused bot.
		 */
		start: (message: string, agent?: string) =>
			call<Conversation>(
				"POST",
				"/v1/conversations",
				agent ? { message, agent } : { message },
			),
		/** Rename, pin or archive; the owner only (403 for one you only took part in). */
		update: (id: string, change: ConversationChange) =>
			call<Conversation>(
				"PATCH",
				`/v1/conversations/${encodeURIComponent(id)}`,
				change,
			),
		send: (id: string, message: string) =>
			call<void>(
				"POST",
				`/v1/conversations/${encodeURIComponent(id)}/messages`,
				{ message },
			),
		cancel: (id: string) =>
			call<void>("POST", `/v1/conversations/${encodeURIComponent(id)}/cancel`),
		/**
		 * A new web conversation with your own agent that carries this one on, linked back to it.
		 * 404 `not_found` unless you started it, or took part in it in a shared channel; 403
		 * `no_access` with no agent yet.
		 */
		continue: (id: string) =>
			call<{ conversation: string }>(
				"POST",
				`/v1/conversations/${encodeURIComponent(id)}/continue`,
				{ channel: "web" },
			),
	},
	/** Rooms (ORY-236): the ones the viewer belongs to, their messages, and marking them read. */
	rooms: {
		list: () => call<{ items: Room[] }>("GET", "/v1/rooms"),
		/** In `team`, or the whole org without one. */
		create: (name: string, team?: string) =>
			call<Room>("POST", "/v1/rooms", team ? { name, team } : { name }),
		messages: (id: string, page: { cursor?: string; limit?: number } = {}) =>
			call<MessagePage>(
				"GET",
				`/v1/rooms/${encodeURIComponent(id)}/messages${query({
					cursor: page.cursor,
					limit: page.limit?.toString(),
				})}`,
			),
		send: (id: string, text: string) =>
			call<Message>("POST", `/v1/rooms/${encodeURIComponent(id)}/messages`, {
				text,
			}),
		read: (id: string) =>
			call<void>("POST", `/v1/rooms/${encodeURIComponent(id)}/read`),
	},
	/** Direct messages (ORY-236): one per teammate, made the first time either opens it. */
	dms: {
		list: () => call<{ items: Dm[] }>("GET", "/v1/dms"),
		/** The DM with `member`, made if there isn't one yet. */
		open: (member: string) => call<Dm>("POST", "/v1/dms", { member }),
		messages: (id: string, page: { cursor?: string; limit?: number } = {}) =>
			call<MessagePage>(
				"GET",
				`/v1/dms/${encodeURIComponent(id)}/messages${query({
					cursor: page.cursor,
					limit: page.limit?.toString(),
				})}`,
			),
		send: (id: string, text: string) =>
			call<Message>("POST", `/v1/dms/${encodeURIComponent(id)}/messages`, {
				text,
			}),
		read: (id: string) =>
			call<void>("POST", `/v1/dms/${encodeURIComponent(id)}/read`),
	},
	/** Composio apps (docs/tools.md 18.4). 503 `unavailable` when apps aren't set up. */
	tools: {
		apps: (search?: string, cursor?: string) =>
			call<ToolAppPage>("GET", `/v1/tools/apps${query({ search, cursor })}`),
		app: (slug: string) =>
			call<ToolAppDetail>("GET", `/v1/tools/apps/${encodeURIComponent(slug)}`),
		/** Admins: turns an app on, or changes how it connects. */
		enable: (slug: string, mode: ToolAppMode) =>
			call<{ app: string; mode: ToolAppMode }>(
				"PUT",
				`/v1/tools/apps/${encodeURIComponent(slug)}`,
				{ mode },
			),
		/** Admins: turns an app off, removing its allow list and every connection. */
		disable: (slug: string) =>
			call<void>("DELETE", `/v1/tools/apps/${encodeURIComponent(slug)}`),
		/** Admins: chooses a preset, which replaces the actions that run without asking. */
		setAccess: (slug: string, access: Exclude<ToolAppAccess, "custom">) =>
			call<{ access: ToolAppAccess; allowed: string[] }>(
				"PUT",
				`/v1/tools/apps/${encodeURIComponent(slug)}/access`,
				{ access },
			),
		/** Admins: replaces the actions that run without asking; the app becomes `custom`. */
		setAllowed: (slug: string, tools: string[]) =>
			call<{ allowed: string[] }>(
				"PUT",
				`/v1/tools/apps/${encodeURIComponent(slug)}/allowed`,
				{ tools },
			),
		/** A pending connection and Composio's sign-in page to send the browser to. */
		connect: (slug: string) =>
			call<{ connection: string; redirect_url: string }>(
				"POST",
				`/v1/tools/apps/${encodeURIComponent(slug)}/connect`,
			),
		/** 409 `conflict` while Composio hasn't finished connecting. */
		confirm: (id: string) =>
			call<{ connection: string; status: "active" }>(
				"POST",
				`/v1/tools/connections/${encodeURIComponent(id)}/confirm`,
			),
		disconnect: (id: string) =>
			call<void>("DELETE", `/v1/tools/connections/${encodeURIComponent(id)}`),
		/** The app's trigger types and the triggers the viewer may see (all of them for admins). */
		triggers: (slug: string) =>
			call<{ types: ToolTriggerType[]; triggers: ToolTrigger[] }>(
				"GET",
				`/v1/tools/apps/${encodeURIComponent(slug)}/triggers`,
			),
		/** Admins: replaces the allowed types; triggers of a type no longer allowed end. */
		setAllowedTriggers: (slug: string, types: string[]) =>
			call<{ allowed: string[] }>(
				"PUT",
				`/v1/tools/apps/${encodeURIComponent(slug)}/triggers/allowed`,
				{ types },
			),
		/** 409 `conflict` when the app isn't connected yet, or the trigger is already set. */
		addTrigger: (
			slug: string,
			input: { type: string; config: Record<string, unknown>; agent?: string },
		) =>
			call<ToolTrigger>(
				"POST",
				`/v1/tools/apps/${encodeURIComponent(slug)}/triggers`,
				input,
			),
		setTriggerState: (id: string, state: "active" | "paused") =>
			call<void>("PATCH", `/v1/tools/triggers/${encodeURIComponent(id)}`, {
				state,
			}),
		removeTrigger: (id: string) =>
			call<void>("DELETE", `/v1/tools/triggers/${encodeURIComponent(id)}`),
	},
	/** Org admins only: anyone else gets 403 `forbidden`. */
	grants: {
		list: () => call<{ items: Grant[] }>("GET", "/v1/grants"),
		/** 409 `conflict` when the principal already has a live grant for the tool. */
		create: (grant: NewGrant) => call<Grant>("POST", "/v1/grants", grant),
		revoke: (id: string) =>
			call<void>("DELETE", `/v1/grants/${encodeURIComponent(id)}`),
	},
};

/** Where a conversation's event stream is, for EventSource; empty with stand-ins. */
export function conversationEventsUrl(id: string): string {
	return apiBaseUrl
		? `${apiBaseUrl}/v1/conversations/${encodeURIComponent(id)}/events`
		: "";
}
