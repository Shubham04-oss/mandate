/**
 * ponytail: STAND-IN RESPONSES, not the core. They answer every call in the contract's shapes
 * (section 4 of the v1-remaining design) so the screens can be built and reviewed before the core
 * serves these endpoints. Setting VITE_MANDATE_API_URL bypasses this file entirely.
 *
 * They return real `Response` objects, so the client's response handling runs exactly as it will
 * against the core. The people, organizations and activity are the same made-up sample data the
 * screens already use (see web/README.md).
 *
 * To reach every sign-in step, the email before the @ picks the outcome: mfa@, setup@, orgs@,
 * verify@, sso@, method@ and noaccess@; member@ signs in as someone who isn't an admin; any other
 * email signs straight in. The code 000000 is always wrong, the password "wrong" never matches, and
 * the reset or invite token "expired" has expired. A phone link takes any other six digits, and
 * +15550000000 is linked to someone else.
 *
 * Conversations: an ask reads a page and answers; one that mentions a form or filling something in
 * then waits for approval; one with "fail" in it fails as the core does when the agent can't start.
 */

import adaAvatar from "#/dev/avatars/ada.svg?url";
import memberAvatar from "#/dev/avatars/member.svg?url";
import priyaAvatar from "#/dev/avatars/priya.svg?url";
import rayaAvatar from "#/dev/avatars/raya.svg?url";
import rohanAvatar from "#/dev/avatars/rohan.svg?url";
import mfaQr from "#/dev/mfa-qr.svg?raw";
import type {
	Activity,
	AdminAccess,
	Agent,
	AgentThread,
	AgentThreadDetail,
	Approval,
	ApprovalState,
	AuditApproval,
	AuditDetail,
	AuditEntry,
	BrowserSession,
	Channel,
	Conversation,
	ConversationEvent,
	DirectoryKind,
	DirectoryNode,
	Dm,
	DocumentFull,
	Grant,
	HomeInbox,
	HomeInboxApp,
	HomeInboxItem,
	InboxCount,
	InboxItem,
	InboxTab,
	InboxType,
	Invite,
	Me,
	Member,
	MemberRequest,
	Memory,
	Message,
	MessageAsk,
	MessageAuthor,
	MessageWork,
	Method,
	Org,
	PendingItem,
	Person,
	Role,
	Room,
	Schedule,
	Setting,
	SignInOutcome,
	StandingSuggestion,
	Team,
	TeamConversation,
	TeamDetail,
	TeamMember,
	TeamMemory,
	TeamRef,
	TeamRole,
	Today,
	TodayEvent,
	TodayPrep,
	ToolAction,
	ToolApp,
	ToolAppAccess,
	ToolAppMode,
	ToolStatus,
	ToolTrigger,
} from "#/lib/api/index.ts";
// Imported, not in public/, so they ship only with the stand-ins, which only dev loads.
import { AVATARS, type AvatarId } from "#/lib/avatars";
import type { EventSourceLike } from "#/lib/conversation-stream.ts";

const json = (status: number, body?: unknown) =>
	new Response(body === undefined ? null : JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});

const fail = (
	status: number,
	code: string,
	message: string,
	headers?: Record<string, string>,
) =>
	new Response(JSON.stringify({ error: { code, message } }), {
		status,
		headers: { "Content-Type": "application/json", ...headers },
	});

// ── Sample data in contract shapes ───────────────────────────────────────────────────────────────

const person = (
	id: string,
	name: string,
	email: string,
	avatar?: string,
): Person => ({
	id,
	name,
	email,
	avatar_url: avatar,
});

const ada = person("mem_ada", "Ada Brennan", "ada@northstar.io", adaAvatar);
const priya = person(
	"mem_priya",
	"Priya Shah",
	"priya@northstar.io",
	priyaAvatar,
);
const rohan = person(
	"mem_rohan",
	"Rohan Mehta",
	"rohan@northstar.io",
	rohanAvatar,
);
const raya = person("mem_raya", "Raya Patel", "raya@northstar.io", rayaAvatar);
const kenji = person(
	"mem_kenji",
	"Kenji Sato",
	"kenji@northstar.io",
	memberAvatar,
);
// Dev sample data for the team pages (the canvas boards' Growth team): no pictures, so initials.
const kabir = person("mem_kabir", "Kabir Rao", "kabir@northstar.io");
const ash = person("mem_ash", "Ash Kapoor", "ash@northstar.io");
const meera = person("mem_meera", "Meera Iyer", "meera@northstar.io");
const nikhil = person("mem_nikhil", "Nikhil Bose", "nikhil@northstar.io");
const people = [ada, priya, rohan, raya, kenji, kabir, ash, meera, nikhil];

const northstar: Org = {
	id: "org_northstar",
	name: "Northstar",
	summary: { people: 12, agents: 9 },
};
const orgs: Org[] = [
	northstar,
	{
		id: "org_harbourline",
		name: "Harbourline",
		summary: { people: 48, agents: 21 },
	},
	{
		id: "org_tidewater",
		name: "Tidewater Labs",
		summary: { people: 6, agents: 3 },
	},
];

// Teams with their members; Support comes from the directory, whose name and members are its own.
type StandInTeam = Pick<Team, "id" | "name" | "source" | "approvals"> & {
	people: Map<string, { role: TeamRole; approver: boolean }>;
	bots_answer_org?: boolean;
};
const growthRef: TeamRef = { id: "team_growth", name: "Growth" };
const financeRef: TeamRef = { id: "team_finance", name: "Finance" };
const platformRef: TeamRef = { id: "team_platform", name: "Platform" };
const member = { role: "member", approver: false } as const;
const teamRows: StandInTeam[] = [
	// Growth (dev sample): Priya runs it; Ada and Priya approve its bots' requests.
	{
		...growthRef,
		source: "manual",
		approvals: "approvers",
		bots_answer_org: true,
		people: new Map([
			[priya.id, { role: "admin", approver: true }],
			[ada.id, { role: "member", approver: true }],
			[kabir.id, { ...member }],
			[ash.id, { ...member }],
			[meera.id, { ...member }],
			[nikhil.id, { ...member }],
		]),
	},
	{
		id: "team_platform",
		name: "Platform",
		source: "manual",
		approvals: "approvers",
		people: new Map([
			[ada.id, { role: "admin", approver: true }],
			[rohan.id, { role: "member", approver: false }],
			[kenji.id, { role: "member", approver: false }],
		]),
	},
	{
		id: "team_support",
		name: "Support",
		source: "directory",
		approvals: "any_member",
		people: new Map([
			[priya.id, { role: "admin", approver: false }],
			[raya.id, { role: "member", approver: false }],
		]),
	},
	{
		id: "team_finance",
		name: "Finance",
		source: "manual",
		approvals: "any_member",
		people: new Map([
			[kabir.id, { role: "admin", approver: true }],
			[ada.id, { ...member }],
			[priya.id, { ...member }],
			[ash.id, { ...member }],
		]),
	},
];
const teamOf = (t: StandInTeam): Team => {
	const teamAdmin = t.people.get(ada.id)?.role === "admin";
	return {
		id: t.id,
		name: t.name,
		source: t.source,
		approvals: t.approvals,
		members: t.people.size,
		is_admin: teamAdmin,
		can_manage: !isMember() || teamAdmin,
	};
};
const teamMember = (t: StandInTeam, id: string): TeamMember | null => {
	const p = people.find((x) => x.id === id);
	const m = t.people.get(id);
	return p && m ? { ...p, ...m } : null;
};
const teamDetail = (t: StandInTeam): TeamDetail => {
	const { members: _, ...rest } = teamOf(t);
	return {
		...rest,
		bots_answer_org: t.bots_answer_org ?? false,
		members: [...t.people.keys()]
			.map((id) => teamMember(t, id))
			.filter((m): m is TeamMember => m !== null),
	};
};
const teams = (): Team[] => teamRows.map(teamOf);

// The org's members with their roles; Raya came from the directory, Kenji hasn't signed in yet.
const roles = new Map<string, Role>([
	[ada.id, "owner"],
	[priya.id, "admin"],
]);
const gone = new Set<string>();
const joined: Record<string, string | null> = {
	[ada.id]: "2026-03-02T09:00:00Z",
	[priya.id]: "2026-03-09T09:00:00Z",
	[rohan.id]: "2026-06-18T09:00:00Z",
	[raya.id]: "2026-09-01T09:00:00Z",
	[kenji.id]: null,
	[kabir.id]: "2026-04-14T09:00:00Z",
	[ash.id]: "2026-05-04T09:00:00Z",
	[meera.id]: "2026-10-12T09:00:00Z",
	[nikhil.id]: "2026-08-03T09:00:00Z",
};
const members = (): Member[] =>
	people
		.filter((p) => !gone.has(p.id))
		.map((p) => ({
			...p,
			role: roles.get(p.id) ?? "member",
			joined_at: joined[p.id] ?? null,
			directory: p.id === raya.id,
		}));
const invites: Invite[] = [
	{
		id: "invitation_01SAM",
		email: "sam@northstar.io",
		role: "member",
		state: "pending",
		created_at: "2026-11-28T10:00:00Z",
		expires_at: "2026-12-05T10:00:00Z",
		inviter: priya,
	},
	{
		id: "invitation_01LEE",
		email: "lee@northstar.io",
		role: "admin",
		state: "pending",
		created_at: "2026-11-29T15:30:00Z",
		expires_at: "2026-12-06T15:30:00Z",
		inviter: ada,
	},
];
const resends = new Map<string, number>();

const personal = (
	id: string,
	name: string,
	owner: Person,
	avatar: AvatarId,
): Agent => ({ id, name, kind: "personal", owner, enabled: true, avatar });
const yourAgent = personal("agt_ada", "Atlas", ada, "planet-pal");
// Each teammate's own agent (dev sample data); Kenji hasn't signed in, so he has none yet.
const tally = personal("agt_tally", "Tally", kabir, "moon-mech");
const quill = personal("agt_quill", "Quill", priya, "moon-moth");
const forge = personal("agt_forge", "Forge", ash, "rocket");
const echo = personal("agt_echo", "Echo", meera, "nebula-ghost");
const orbit = personal("agt_orbit", "Orbit", nikhil, "ufo-pal");
const pilot = personal("agt_pilot", "Pilot", rohan, "star-kid");
const juno = personal("agt_juno", "Juno", raya, "moon-fox");
const teammateAgents = [tally, quill, forge, echo, orbit, pilot, juno];

const bot = (
	id: string,
	name: string,
	team: TeamRef,
	description: string | null,
	avatar: AvatarId | null = null,
	state: "on" | "paused" | "off" = "on",
): Agent => ({
	id,
	name,
	kind: "team",
	owner: team,
	enabled: state === "on",
	paused: state === "paused",
	description,
	avatar,
});
const supportBot = bot(
	"agt_support",
	"Support bot",
	{ id: "team_support", name: "Support" },
	null,
);
const opsBot = bot(
	"agt_ops",
	"Ops bot",
	platformRef,
	"Watches the dashboards and posts incidents in #incidents.",
);
const salesBot = bot(
	"agt_sales",
	"Sales bot",
	financeRef,
	"Keeps the pipeline and the revenue sheet in step.",
);
// Growth's bots (dev sample data): what each does and when; triage was turned off outside the team.
const standupBot = bot(
	"agt_standup",
	"Standup",
	growthRef,
	"Collects everyone's updates and posts one summary. Weekdays at 9:30.",
	"comet-kid",
);
const releaseBot = bot(
	"agt_release",
	"Release notes",
	growthRef,
	"Writes the notes when a pull request merges. On every merge.",
	"satellite",
);
const triageBot = bot(
	"agt_triage",
	"Support triage",
	growthRef,
	"Sorts new tickets and pings the owner. As tickets arrive.",
	"star-octopus",
	"off",
);
const scribeBot = bot(
	"agt_scribe",
	"Huddle scribe",
	growthRef,
	"Joins huddles and posts the notes. In every huddle.",
	"night-lantern",
);
// Finance's own scribe, paused by its team until board prep starts again
const financeScribe = bot(
	"agt_scribe_finance",
	"Huddle scribe",
	financeRef,
	"Joins the board prep huddles and files the notes in Drive.",
	"night-lantern",
	"paused",
);
// Team bots, kept for this page load (ORY-193): admins add, rename, pause and remove them.
const teamBotRows: Agent[] = [
	supportBot,
	opsBot,
	salesBot,
	standupBot,
	releaseBot,
	triageBot,
	scribeBot,
	financeScribe,
];
/** Every agent in the org: Ada's, her teammates' and the teams' bots. */
const allAgents = (): Agent[] => [yourAgent, ...teammateAgents, ...teamBotRows];
const inTeam = (team: string | undefined, who: string) =>
	teamRows.find((t) => t.id === team)?.people.has(who) ?? false;

const me = (org: Org = northstar): Me => ({
	person: ada,
	org,
	orgs,
	mfa_enabled: true,
	is_admin: !isMember(),
	role: isMember() ? "member" : "owner",
	teams: teamRows
		.filter((t) => t.people.has(ada.id))
		.map((t) => ({ id: t.id, name: t.name })),
});

/** Today at hh:mm local time, as RFC 3339. */
const today = (hh: number, mm: number) => {
	const d = new Date();
	d.setHours(hh, mm, 0, 0);
	return d.toISOString();
};
const inMinutes = (m: number) =>
	new Date(Date.now() + m * 60_000).toISOString();
const minutesAgo = (m: number) =>
	new Date(Date.now() - m * 60_000).toISOString();

/** What Ada's agent remembers about her: saved, learned, and one the learning pass retired. */
const saved = { agent: "agt_ada", source: "saved", state: "live" } as const;
const memories: Memory[] = [
	{
		id: "mem_1",
		text: "Ada prefers short answers with the numbers first.",
		saved_at: minutesAgo(60 * 30),
		...saved,
	},
	{
		id: "mem_2",
		text: "Northstar's fiscal year starts in April.",
		saved_at: minutesAgo(60 * 72),
		...saved,
	},
	{
		id: "mem_3",
		text: "Ada's manager is Kenji Sato; weekly 1:1 on Tuesdays.",
		saved_at: minutesAgo(60 * 24 * 6),
		...saved,
	},
	{
		id: "mem_4",
		text: "Ada reviews launch posts in #launch before they go out.",
		saved_at: minutesAgo(60 * 20),
		...saved,
		source: "learned",
	},
	{
		id: "mem_5",
		text: "Ada's 1:1 with Kenji is on Mondays.",
		saved_at: minutesAgo(60 * 24 * 20),
		...saved,
		source: "learned",
		state: "retired",
		retired_at: minutesAgo(60 * 24 * 6),
		retired_reason: "superseded",
	},
];

const schedules: Schedule[] = [
	{
		id: "sch_digest",
		agent: "agt_ada",
		created_by: { id: ada.id, name: ada.name },
		title: "Morning support digest",
		prompt: "Sum up new tickets on help.acme.com since yesterday.",
		when: { cron: "0 9 * * 1,2,3,4,5", timezone: "Asia/Kolkata" },
		target: "web",
		run_mode: "read_only",
		effective_run_mode: "read_only",
		state: "active",
		next_run_at: inMinutes(60 * 14),
		created_at: minutesAgo(60 * 24 * 3),
	},
	{
		id: "sch_renewal",
		agent: "agt_ada",
		created_by: { id: ada.id, name: ada.name },
		title: "Remind me about the Acme renewal",
		prompt: "Check whether legal signed the Acme renewal and tell me.",
		when: { at: inMinutes(60 * 50) },
		target: "slack",
		run_mode: "read_only",
		effective_run_mode: "read_only",
		state: "paused",
		next_run_at: null,
		created_at: minutesAgo(60 * 5),
	},
];

/** Settings by scope, as the core lists them; anything not set is the default. */
const settingDefaults: Record<string, Record<string, unknown>> = {
	org: {
		"tools.web_search": "on",
		"tools.memory": "on",
		"memory.spaces": "on",
		"tools.ask_member": "on",
		"tools.schedules": "on",
		"schedules.creation": "ask",
		"schedules.run_mode": "writes_ask",
		"tools.agent_threads": "off",
		"memory.learning": "on",
	},
	member: { "ask_member.accept": "on", "memory.learning": "on" },
};
// Agents talking to each other is off by default; Northstar turned it on for the sample threads.
const settingsSet = new Map<string, unknown>([
	["org:tools.agent_threads", "on"],
]);

// a function declaration, so the stand-in's data above can read the tab's storage too
function store() {
	return typeof window === "undefined" ? null : window.sessionStorage;
}

// kept in the tab, since adding and linking Slack leave the page and come back
const slackKey = "standin:slack";
const channels: Channel[] = [
	(() => {
		try {
			const kept = store()?.getItem(slackKey);
			if (kept) return JSON.parse(kept) as Channel;
		} catch {
			// private mode: Slack starts off
		}
		return { kind: "slack", enabled: false, linked: false } as Channel;
	})(),
	// kept for this page load: linking a phone never leaves the page
	{ kind: "whatsapp", enabled: false, linked: false },
	{ kind: "sms", enabled: false, linked: false },
];
const channelOf = (kind: string) =>
	channels.find((c) => c.kind === kind) ?? channels[0];

/** Codes the stand-ins "sent", by pending id; this number is someone else's. */
const phoneLinks = new Map<
	string,
	{ kind: string; phone: string; expires: number; tries: number }
>();
const takenPhone = "+15550000000";

const keepSlack = () => {
	try {
		store()?.setItem(slackKey, JSON.stringify(channels[0]));
	} catch {
		// private mode: Slack forgets on the next load
	}
};

/** The agent's browser on the support desk, opened for Ada; stand-ins have no live view. */
const browsers = new Map<string, BrowserSession>([
	[
		"brs_desk",
		{ state: "open", host: "help.acme.com", expires_at: inMinutes(24) },
	],
	// handed to Ada to sign in (below): a handoff turns the agent's driving off at once
	[
		"brs_portal",
		{ state: "human", host: "portal.northwind.com", expires_at: inMinutes(27) },
	],
]);

/** Ada's agent handed her its browser to sign in to the supplier portal (web.session.handoff). */
const handoffs = [
	{
		id: "tsk_portal",
		session: "brs_portal",
		state: "waiting" as "waiting" | "done",
		created_at: minutesAgo(3),
		expires_at: inMinutes(27),
	},
];

const named = (p: { id: string; name: string }) => ({ id: p.id, name: p.name });

/** Questions from teammates' agents to Ada, and the one her agent asked (ask_member). */
const requests: MemberRequest[] = [
	// Growth and Finance (dev sample data): Kabir's Tally needs the Q3 actuals; Standup wants Ada's update
	{
		id: "req_actuals",
		state: "waiting",
		from: named(kabir),
		to: named(ada),
		agent: named(tally),
		question:
			"Do you have the Q3 actuals? The board deck needs them by Friday. If you share the revenue sheet read only, I'll copy the totals in myself.",
		created_at: today(9, 59),
		expires_at: inMinutes(60 * 30),
	},
	{
		id: "req_standup",
		state: "waiting",
		from: named(priya),
		to: named(ada),
		agent: named(standupBot),
		question:
			"What are you on today? I post Growth's standup summary at 9:30 and yours is the last one missing.",
		created_at: today(9, 20),
		expires_at: inMinutes(60 * 6),
	},
	{
		id: "req_deck",
		state: "waiting",
		from: named(priya),
		to: named(ada),
		agent: named(quill),
		question:
			"Is the Q4 pricing deck final? A customer is asking for the enterprise tier numbers and I don't want to send an old version.",
		created_at: minutesAgo(12),
		expires_at: inMinutes(60 * 23),
	},
	{
		id: "req_oncall",
		state: "waiting",
		from: named(rohan),
		to: named(ada),
		agent: opsBot,
		question: "Who's on call for the billing service this weekend?",
		created_at: minutesAgo(95),
		expires_at: inMinutes(60 * 20),
	},
	{
		id: "req_renewal",
		state: "working",
		from: named(priya),
		to: named(ada),
		agent: named(quill),
		question: "What did Northwind agree to on the renewal?",
		created_at: minutesAgo(40),
		expires_at: inMinutes(60 * 22),
		// held as the core holds it: the draft read Ada's own mail (ORY-212)
		draft: {
			text: "Northwind agreed to a two-year renewal at the current rate, signed last Tuesday.",
			audience: "asker",
		},
		sources: [
			{
				tool: "composio.gmail.search",
				effect: "read",
				class: "private",
				calls: 2,
			},
			{ tool: "web.search", effect: "read", class: "public", calls: 1 },
		],
	},
	{
		id: "req_offsite",
		state: "answered",
		from: named(raya),
		to: named(ada),
		agent: named(juno),
		question: "Can you make the offsite planning call on Thursday at 4?",
		created_at: minutesAgo(60 * 26),
		expires_at: inMinutes(-60),
		answer: {
			text: "Yes, Thursday at 4 works. I'll bring the budget numbers.",
			audience: "asker",
			by: ada.id,
		},
	},
	{
		id: "req_contract",
		state: "waiting",
		from: named(ada),
		to: named(kenji),
		agent: yourAgent,
		question: "Has legal signed off on the Acme renewal contract yet?",
		created_at: minutesAgo(30),
		expires_at: inMinutes(60 * 23),
	},
	// asked in the seeded chat cnv_ask_team, which began 25 minutes ago; both answered
	{
		id: "req_ask_kabir",
		state: "answered",
		from: named(ada),
		to: named(kabir),
		agent: named(yourAgent),
		question: "Is the Q3 pricing page ready to go live?",
		created_at: minutesAgo(24),
		expires_at: inMinutes(60 * 23),
		answer: {
			text: "Yes, it's final. The enterprise tier went in this morning.",
			audience: "asker",
			by: kabir.id,
		},
	},
	{
		id: "req_ask_priya",
		state: "answered",
		from: named(ada),
		to: named(priya),
		agent: named(yourAgent),
		question: "Is the launch post final, and when does it go out?",
		created_at: minutesAgo(24),
		expires_at: inMinutes(60 * 23),
		answer: {
			text: "Final. It goes out Thursday at 10, right after the release.",
			audience: "asker",
			by: priya.id,
		},
	},
];

const approvals: Approval[] = [
	// Growth (dev sample data): Release notes wants to post the v1.4 notes once Ash's checks passed
	{
		id: "apv_notes",
		agent: releaseBot,
		tool: "composio.slack.send_message",
		args: {
			channel: "#launch",
			text: "v1.4 is out: faster sign-in, team rooms, and a fix for the gateway timeout.",
		},
		effect: "write",
		requested_by: ash,
		requested_at: minutesAgo(4),
		expires_at: inMinutes(56),
		state: "pending",
		decided_by: null,
		decided_at: null,
		can_decide: true,
		conversation: null,
	},
	// Finance: share the Q3 revenue sheet read only, so Tally can pull the totals
	{
		id: "apv_share",
		agent: salesBot,
		tool: "composio.googledrive.share_file",
		args: { file: "Q3 revenue", with: "Tally", role: "reader" },
		effect: "write",
		requested_by: kabir,
		requested_at: minutesAgo(18),
		expires_at: inMinutes(42),
		state: "pending",
		decided_by: null,
		decided_at: null,
		can_decide: true,
		conversation: null,
	},
	{
		id: "apv_act",
		agent: yourAgent,
		tool: "web.session.act",
		args: {
			session: "brs_desk",
			action: "click",
			target: "Close ticket",
		},
		effect: "external",
		requested_by: ada,
		requested_at: minutesAgo(2),
		expires_at: inMinutes(28),
		state: "pending",
		decided_by: null,
		decided_at: null,
		can_decide: true,
		conversation: null,
	},
	{
		id: "apv_form",
		agent: supportBot,
		tool: "web.submit_form",
		args: { url: "https://help.acme.com/tickets/4821", action: "Close ticket" },
		effect: "write",
		requested_by: priya,
		requested_at: minutesAgo(6),
		expires_at: inMinutes(54),
		state: "pending",
		decided_by: null,
		decided_at: null,
		can_decide: true,
		conversation: null,
	},
	{
		id: "apv_reply",
		agent: salesBot,
		tool: "slack.reply",
		args: {
			channel: "#deals",
			text: "The Q3 discount for Northwind is approved at 12%.",
		},
		effect: "write",
		requested_by: raya,
		requested_at: minutesAgo(9),
		expires_at: inMinutes(51),
		state: "pending",
		decided_by: null,
		decided_at: null,
		can_decide: true,
		conversation: null,
	},
	{
		id: "apv_read",
		agent: opsBot,
		tool: "web.read_page",
		args: { url: "https://grafana.northstar.io/d/incidents" },
		effect: "read",
		requested_by: rohan,
		requested_at: minutesAgo(12),
		expires_at: inMinutes(48),
		state: "pending",
		decided_by: null,
		decided_at: null,
		can_decide: true,
		conversation: null,
	},
	// Growth: Forge asks in #launch to ship v1.4 to staging once Ash's checks passed (ORY-237 sample)
	{
		id: "apv_ship",
		agent: forge,
		tool: "composio.github.create_release",
		args: { repo: "northstar/app", tag: "v1.4.0", environment: "staging" },
		effect: "write",
		requested_by: ash,
		requested_at: today(11, 2),
		expires_at: inMinutes(60 * 3),
		state: "pending",
		decided_by: null,
		decided_at: null,
		can_decide: true,
		conversation: null,
	},
	// Growth: Orbit's ask in #general to move the pipeline review, approved by Ada this morning
	{
		id: "apv_calendar",
		agent: orbit,
		tool: "composio.googlecalendar.update_event",
		args: { event: "Pipeline review", to: "Thursday, same time", guests: 6 },
		effect: "write",
		requested_by: nikhil,
		requested_at: today(9, 12),
		expires_at: today(10, 12),
		state: "approved",
		decided_by: ada,
		decided_at: today(9, 13),
		can_decide: true,
		conversation: null,
	},
];

/**
 * Ada's inbox as the core builds it (core/src/api/inbox.rs): ids, tool names and summaries only,
 * from the approvals, questions and handoffs above, plus a failed scheduled run and a grant ending.
 */
const inboxItems = (): InboxItem[] => {
	const item = (
		more: Pick<InboxItem, "id" | "type" | "tab" | "created_at" | "summary"> &
			Partial<InboxItem>,
	): InboxItem => ({
		expires_at: null,
		agent: null,
		owner: null,
		team: null,
		tool: null,
		grant: null,
		link: null,
		resolution: null,
		...more,
	});
	const agentOf = (a: { id: string; name: string | null }) => ({
		id: a.id,
		name: a.name ?? "Atlas",
	});
	const open = (s: string) => s === "waiting" || s === "working";
	return [
		...approvals.map((a) => {
			const tab: InboxTab =
				a.state !== "pending" ? "done" : a.can_decide ? "needs_you" : "fyi";
			return item({
				id: `approval:${a.id}`,
				type: "approval",
				tab,
				created_at: a.requested_at,
				expires_at: a.expires_at,
				agent: agentOf(a.agent),
				summary:
					tab === "needs_you"
						? `Approve ${a.tool}`
						: tab === "fyi"
							? `Waiting for an approver: ${a.tool}`
							: `${a.tool} ${a.state}`,
				tool: a.tool,
				link: `/approvals/${a.id}`,
				resolution:
					tab === "done"
						? {
								how: a.state,
								by: a.decided_by ? named(a.decided_by) : null,
								at: a.decided_at,
							}
						: null,
			});
		}),
		...requests.map((r) => {
			const mine = r.to.id === ada.id;
			const held = r.state === "working" && Boolean(r.draft);
			const tab: InboxTab =
				mine && (r.state === "waiting" || held)
					? "needs_you"
					: open(r.state)
						? "fyi"
						: "done";
			return item({
				id: `question:${r.id}`,
				type: "question",
				tab,
				created_at: r.created_at,
				expires_at: r.expires_at,
				agent: agentOf(r.agent),
				summary:
					tab === "needs_you"
						? held
							? "Your agent drafted an answer for you to review"
							: "A teammate asked you a question"
						: tab === "fyi"
							? mine
								? "Your agent is drafting an answer"
								: "Your agent asked a teammate a question"
							: mine
								? "A question to you"
								: "A question your agent asked",
				link:
					mine && r.state === "working" && r.conversation && !held
						? `/agent/${r.conversation}`
						: `/requests/${r.id}`,
				resolution:
					tab === "done"
						? { how: r.state, by: r.answer ? named(ada) : null, at: null }
						: null,
			});
		}),
		...handoffs.map((h) =>
			item({
				id: `handoff:${h.id}`,
				type: "handoff",
				tab: h.state === "waiting" ? "needs_you" : "done",
				created_at: h.created_at,
				expires_at: h.expires_at,
				agent: agentOf(yourAgent),
				summary:
					h.state === "waiting"
						? "Your agent handed you the browser"
						: `Browser handoff ${h.state}`,
				link: `/browser/${h.session}`,
				resolution:
					h.state === "waiting" ? null : { how: h.state, by: null, at: null },
			}),
		),
		item({
			id: "run_failed:run_digest",
			type: "run_failed",
			tab: "needs_you",
			created_at: minutesAgo(60 * 3),
			agent: agentOf(yourAgent),
			summary: "A scheduled run of your agent failed",
			link: "/activity",
		}),
		item({
			id: "grant_ending:grt_gmail",
			type: "grant_ending",
			tab: "needs_you",
			created_at: minutesAgo(60 * 30),
			expires_at: inMinutes(60 * 42),
			agent: agentOf(supportBot),
			summary: "Grant for gmail.send ends soon",
			tool: "gmail.send",
			grant: "grt_gmail",
			link: "/?settings=tools",
		}),
		// as the core lists them: every suggestion for an admin, a member's own otherwise
		...standingSuggestions
			.filter((s) => !isMember() || s.suggested_by.id === ada.id)
			.map((s) => {
				const { grant, evidence } = s;
				const open = s.state === "open";
				const tab: InboxTab = !open ? "done" : isMember() ? "fyi" : "needs_you";
				const agent = allAgents().find((a) => a.id === grant.principal.id);
				return item({
					id: `standing_suggestion:${s.id}`,
					type: "standing_suggestion",
					tab,
					created_at: s.suggested_at,
					agent: agent ? agentOf(agent) : null,
					summary:
						tab === "needs_you"
							? `Always allow ${grant.tool}? Approved ${evidence.approved} of ${evidence.asked} times in ${evidence.days} days`
							: open
								? `Waiting for an admin: always allow ${grant.tool}`
								: `Always allow ${grant.tool} ${s.state}`,
					tool: grant.tool,
					grant: s.granted,
					link: "/?settings=tools",
					resolution: open
						? null
						: {
								how: s.state,
								by: s.decided_by ? named(s.decided_by) : null,
								at: s.decided_at,
							},
					suggestion: { grant, evidence },
				});
			}),
		// a reply Ada's agent drafted to another agent, held for her
		...agentThreads
			.filter((t) => t.may_review)
			.flatMap((t) =>
				t.messages
					.filter((m) => m.side === "target" && m.state !== "posted")
					.map((m) => {
						const held = m.state === "held" && t.state === "open";
						const agent = allAgents().find((a) => a.id === t.target.agent);
						return item({
							id: `agent_reply:${m.id}`,
							type: "agent_reply",
							tab: held ? "needs_you" : "done",
							created_at: m.created_at,
							expires_at: t.expires_at,
							agent: agent ? agentOf(agent) : null,
							summary: held
								? "Your agent drafted a reply to another agent for you to review"
								: "A reply to another agent",
							link: `/agent-threads/${t.id}`,
							resolution: held
								? null
								: {
										how: m.state === "held" ? "expired" : m.state,
										by: m.state === "held" ? null : named(ada),
										at: null,
									},
						});
					}),
			),
		item({
			id: "admin_access:acc_board",
			type: "admin_access",
			tab: "fyi",
			created_at: minutesAgo(12),
			expires_at: inMinutes(18),
			agent: agentOf(yourAgent),
			summary: "An admin opened your chat to read it",
			link: "/agent/cnv_board_deck",
			by: named(priya),
		}),
		item({
			id: "team_digest:dig_growth",
			type: "team_digest",
			tab: "fyi",
			created_at: minutesAgo(60 * 7),
			expires_at: inMinutes(60 * 17),
			team: named(growthRef),
			summary: `${digestDay()}: 14 calls run, 3 asks approved, 1 ask denied`,
			link: "/teams/team_growth",
			digest: {
				day: digestDay(),
				calls_run: 14,
				asks_approved: 3,
				asks_denied: 1,
				asks_expired: 0,
				requests_answered: 0,
				refused: 0,
				withheld: 0,
			},
		}),
	]
		.map(withAgentTeam)
		.sort((a, b) => b.created_at.localeCompare(a.created_at));
};
/** Yesterday in UTC, the day a team's digest counts. */
const digestDay = () =>
	new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
/** As the core fills them: a personal agent's owner, and a team bot's team. */
const withAgentTeam = (i: InboxItem): InboxItem => {
	const a = allAgents().find((x) => x.id === i.agent?.id);
	const ref = a?.owner ? { id: a.owner.id, name: a.owner.name } : null;
	return {
		...i,
		owner: i.owner ?? (a?.kind === "personal" ? ref : null),
		team: i.team ?? (a?.kind === "team" ? ref : null),
	};
};

const inboxTabs: InboxTab[] = ["needs_you", "fyi", "done"];
const inboxTypes: InboxType[] = [
	"approval",
	"question",
	"handoff",
	"run_blocked",
	"run_failed",
	"grant_ending",
	"standing_suggestion",
	"admin_access",
	"team_digest",
	"agent_reply",
];

/** `days` ago at hh:mm local time, for the activity before today. */
const daysAgo = (days: number, hh: number, mm: number) => {
	const d = new Date();
	d.setDate(d.getDate() - days);
	d.setHours(hh, mm, 0, 0);
	return d.toISOString();
};
// Newest first, as the core sends them. An approved action is its ask and then its run, which the
// feed folds into one row; the sample chat below claims the `apv_feed_read` pair.
const activity: Activity[] = [
	// A day of Growth and Finance (dev sample data): their bots and the teammates' own agents.
	{
		id: "act_g1",
		at: minutesAgo(4),
		agent: releaseBot,
		member: ash,
		tool: "composio.slack.send_message",
		decision: "ask",
		approval_id: "apv_notes",
		outcome: "pending",
	},
	{
		id: "act_g2",
		at: minutesAgo(6),
		agent: releaseBot,
		member: ash,
		tool: "composio.github.list_pull_requests",
		decision: "run",
		started_by: "trigger",
	},
	{
		id: "act_g3",
		at: minutesAgo(18),
		agent: salesBot,
		member: kabir,
		tool: "composio.googledrive.share_file",
		decision: "ask",
		approval_id: "apv_share",
		outcome: "pending",
	},
	{
		id: "act_g4",
		at: today(11, 2),
		agent: forge,
		member: ash,
		tool: "composio.github.get_pull_request",
		decision: "run",
	},
	{
		id: "act_g5",
		at: today(10, 48),
		agent: echo,
		member: meera,
		tool: "composio.googledrive.create_file",
		decision: "run",
	},
	{
		id: "act_g6",
		at: today(10, 30),
		agent: orbit,
		member: nikhil,
		tool: "composio.notion.update_page",
		decision: "run",
	},
	{
		id: "act_g7",
		at: today(10, 5),
		agent: quill,
		member: priya,
		tool: "composio.notion.create_page",
		decision: "run",
	},
	{
		id: "act_g8",
		at: today(9, 58),
		agent: tally,
		member: kabir,
		tool: "composio.googledrive.download_file",
		decision: "refuse",
		reason: "The Q3 revenue sheet isn't shared with this agent",
	},
	{
		id: "act_g9",
		at: today(9, 30),
		agent: standupBot,
		member: priya,
		tool: "composio.slack.send_message",
		decision: "run",
		started_by: "schedule",
	},
	{
		id: "act_g10",
		at: today(9, 1),
		agent: standupBot,
		member: priya,
		tool: "composio.slack.fetch_conversation_history",
		decision: "run",
		started_by: "schedule",
	},
	{
		id: "act_g11",
		at: daysAgo(1, 15, 40),
		agent: scribeBot,
		member: priya,
		tool: "composio.googledrive.create_file",
		decision: "run",
	},
	{
		id: "act_g12",
		at: daysAgo(1, 11, 20),
		agent: triageBot,
		member: priya,
		tool: "composio.linear.create_issue",
		decision: "run",
		started_by: "trigger",
	},
	{
		id: "act_g13",
		at: daysAgo(2, 16, 0),
		agent: financeScribe,
		member: kabir,
		tool: "composio.googledrive.create_file",
		decision: "run",
	},
	{
		id: "act_15",
		at: minutesAgo(12),
		agent: opsBot,
		member: rohan,
		tool: "web.read_page",
		decision: "ask",
		approval_id: "apv_read",
		outcome: "pending",
	},
	{
		id: "act_14",
		at: minutesAgo(88),
		agent: yourAgent,
		member: ada,
		tool: "web.read_page",
		decision: "run",
		approval_id: "apv_feed_read",
		approved_by: ada,
	},
	{
		id: "act_13",
		at: minutesAgo(89),
		agent: yourAgent,
		member: ada,
		tool: "web.read_page",
		decision: "ask",
		approval_id: "apv_feed_read",
		outcome: "approved",
	},
	{
		id: "act_1",
		at: today(10, 12),
		agent: yourAgent,
		member: ada,
		tool: "slack.reply",
		decision: "run",
	},
	{
		id: "act_2",
		at: today(9, 40),
		agent: salesBot,
		member: raya,
		tool: "web.submit_form",
		decision: "refuse",
		reason: "Policy doesn't allow form submits on crm.northstar.io",
	},
	{
		id: "act_3",
		at: today(9, 5),
		agent: supportBot,
		member: priya,
		tool: "web.submit_form",
		decision: "ask",
		approval_id: "apv_old",
		outcome: "denied",
	},
	{
		id: "act_4",
		at: today(8, 52),
		agent: yourAgent,
		member: ada,
		tool: "web.read_page",
		decision: "run",
	},
	{
		id: "act_5",
		at: today(8, 30),
		agent: opsBot,
		member: rohan,
		tool: "web.read_page",
		decision: "run",
	},
	{
		id: "act_6",
		at: today(8, 10),
		agent: yourAgent,
		member: ada,
		tool: "slack.reply",
		decision: "run",
	},
	{
		id: "act_7",
		at: today(7, 45),
		agent: supportBot,
		member: kenji,
		tool: "slack.reply",
		decision: "run",
	},
	{
		id: "act_8",
		at: today(7, 20),
		agent: yourAgent,
		member: ada,
		tool: "web.read_page",
		decision: "run",
	},
	{
		id: "act_12",
		at: daysAgo(1, 17, 40),
		agent: supportBot,
		member: priya,
		tool: "guard.output",
		decision: "refuse",
		reason: "guard_blocked",
	},
	{
		id: "act_11",
		at: daysAgo(1, 16, 5),
		agent: yourAgent,
		member: ada,
		tool: "composio.gmail.send_email",
		decision: "run",
		approval_id: "apv_feed_mail",
		approved_by: ada,
	},
	{
		id: "act_10",
		at: daysAgo(1, 16, 2),
		agent: yourAgent,
		member: ada,
		tool: "composio.gmail.send_email",
		decision: "ask",
		approval_id: "apv_feed_mail",
		outcome: "approved",
	},
	{
		id: "act_9",
		at: daysAgo(3, 11, 30),
		agent: yourAgent,
		member: ada,
		tool: "ask_member",
		decision: "run",
		started_by: "schedule",
	},
];

// ── Session (per tab, so a reload keeps you signed in) ───────────────────────────────────────────

const sessionKey = "mandate.standin.session";
// The core sends the identity provider's full address; here it is the app itself, in full.
const here = (path: string) =>
	new URL(path, globalThis.location?.origin ?? "http://localhost:3000").href;
// The session remembers which organization it signed in to, as the core's session does.
const sessionOrg = (): Org | null => {
	const id = store()?.getItem(sessionKey);
	return id ? (orgs.find((o) => o.id === id) ?? northstar) : null;
};
const signedIn = () => sessionOrg() !== null;
const memberKey = "mandate.standin.member";
const isMember = () => store()?.getItem(memberKey) === "1";
const setSession = (org: Org | null) => {
	if (org) {
		store()?.setItem(sessionKey, org.id);
	} else {
		store()?.removeItem(sessionKey);
		store()?.removeItem(memberKey);
	}
};

const signIn = (org: Org = northstar): Response => {
	setSession(org);
	return json(200, {
		status: "signed_in",
		me: me(org),
	} satisfies SignInOutcome);
};

let pendingCount = 0;
const next = (
	step: Extract<SignInOutcome, { status: "next" }>["next"],
	extra?: object,
) =>
	json(200, {
		status: "next",
		next: step,
		pending: `pnd_standin_${++pendingCount}`,
		...extra,
	});

/** What signing in with this email leads to; see the file comment. */
const outcomeFor = (email: string): Response => {
	const hint = email.split("@")[0]?.toLowerCase();
	switch (hint) {
		case "mfa":
			return next("mfa");
		case "setup":
			return next("mfa_setup");
		case "orgs":
			return next("choose_org", { orgs });
		case "verify":
			return next("verify_email");
		case "sso":
			return next("sso_required", {
				redirect_url: here("/sign-in?standin=sso"),
			});
		case "method":
			return next("method_required", { methods: ["sso", "magic_auth"] });
		case "member":
			store()?.setItem(memberKey, "1");
			return signIn();
		case "noaccess":
			return fail(
				403,
				"no_access",
				"This account isn't part of an organization on oryxa yet.",
			);
		default:
			return signIn();
	}
};

const validEmail = (v: unknown): v is string =>
	typeof v === "string" && /^[^@\s]+@[^@\s]+$/.test(v);
const filled = (v: unknown) => typeof v === "string" && v.trim() !== "";
const badEmail = () => fail(400, "invalid_input", "Enter a valid email.");
const wrongCode = () =>
	fail(400, "code_invalid", "That code isn't right. Check it and try again.");
const accepted = () => json(202);
const signedOut = () => fail(401, "forbidden", "Sign in to continue.");

// ── Conversations, kept for this page load ───────────────────────────────────────────────────────

/** `ended`: its session is over, so it takes no more replies (the core's `finished_at`). */
type Stored = {
	conversation: Conversation;
	events: ConversationEvent[];
	ended?: boolean;
};
const conversations = new Map<string, Stored>();
const watchers = new Map<string, Set<(e: ConversationEvent) => void>>();

/** Strips the id and kind off an event, leaving what the core puts in `data`. */
const dataOf = (e: ConversationEvent): Record<string, unknown> => {
	const { id: _id, kind: _kind, ...data } = e;
	return data;
};

type EventBody = ConversationEvent extends infer E
	? E extends ConversationEvent
		? Omit<E, "id">
		: never
	: never;

function push(id: string, body: EventBody) {
	const c = conversations.get(id);
	if (!c) return;
	const event = { ...body, id: c.events.length + 1 } as ConversationEvent;
	c.events.push(event);
	c.conversation.updated_at = new Date().toISOString();
	for (const fn of watchers.get(id) ?? []) fn(event);
}

/** Pages the stand-in agent read, by id, as the core keeps them (core/src/documents.rs). */
const documents = new Map<string, DocumentFull>();

/** A page the stand-in agent read, kept for the chat and shown as a card after its step. */
function readDocument(
	conversation: string,
	page: Pick<DocumentFull, "title" | "url" | "text"> & { id?: string },
) {
	const doc: DocumentFull = {
		id: page.id ?? `doc_${Math.random().toString(36).slice(2, 10)}`,
		conversation,
		title: page.title,
		url: page.url,
		source: "web",
		call: `call_${(page.id ?? Math.random().toString(36)).slice(-6)}`,
		created_at: new Date().toISOString(),
		text: page.text,
	};
	documents.set(doc.id, doc);
	const { text: _text, conversation: _c, created_at: _at, ...card } = doc;
	push(conversation, { kind: "document", document: card });
}

/** The refund page the stand-in agent reads; `id` keeps a seeded chat's copy at one address. */
function readRefundPage(conversation: string, id?: string) {
	readDocument(conversation, {
		id,
		title: "Refund policy · Acme Help Center",
		url: "https://help.acme.com/refunds",
		text: [
			"Refund policy",
			"",
			"Last updated 1 November.",
			"",
			"Yearly plans",
			"You can ask for a full refund within 30 days of paying for a yearly plan. After 30 days, we refund the unused months, pro rata.",
			"",
			"Monthly plans",
			"Monthly plans can be refunded within 14 days of a payment. There are no partial refunds after that.",
			"",
			"Add-ons",
			"Add-ons are refunded only together with the plan they belong to.",
			"",
			"How to ask for a refund",
			"1. Open Billing in your account.",
			"2. Choose Request a refund, and pick the invoice.",
			"3. Refunds land in 5 to 7 working days.",
			"",
			"Plans bought before 1 November follow the old 14-day rule.",
		].join("\n"),
	});
}

const setState = (id: string, state: Conversation["state"]) => {
	const c = conversations.get(id);
	if (c) c.conversation.state = state;
};

/** Runs steps one after another, each `ms` apart, like a turn arriving over a stream. */
function later(steps: (() => void)[], ms = 700) {
	steps.forEach((step, i) => {
		setTimeout(step, ms * (i + 1));
	});
}

function newConversation(
	message: string,
	state: Conversation["state"],
	from: Pick<Conversation, "channel" | "continued_from"> & {
		title?: string;
		/** A seeded chat's own id, so its address survives a reload; new ones get a random one. */
		id?: string;
	} = { channel: "web", continued_from: null },
): string {
	const id = from.id ?? `cnv_${Math.random().toString(36).slice(2, 10)}`;
	const at = new Date().toISOString();
	conversations.set(id, {
		conversation: {
			id,
			title: (from.title ?? message).slice(0, 80),
			state,
			channel: from.channel,
			continued_from: from.continued_from,
			pinned: false,
			archived: false,
			created_at: at,
			updated_at: at,
		},
		events: [],
	});
	push(id, { kind: "message", role: "user", text: message });
	return id;
}

/** As the core searches the list: the title or the first message, in any case. */
function chatMatches(c: Stored, q: string): boolean {
	const first = c.events.find((e) => e.kind === "message");
	const said = first?.kind === "message" ? first.text : "";
	return [c.conversation.title, said].some((t) => t.toLowerCase().includes(q));
}

type ChatChange = Partial<Pick<Conversation, "title" | "pinned" | "archived">>;

/**
 * A change as the core takes it: at least one known field, each of its type, and a title trimmed
 * to 1 to 80 characters with no control characters. Null for anything else.
 */
function chatChange(b: Body): ChatChange | null {
	const keys = Object.keys(b);
	if (
		!keys.length ||
		keys.some((k) => !["title", "pinned", "archived"].includes(k))
	)
		return null;
	const change: ChatChange = {};
	if ("title" in b) {
		const title = typeof b.title === "string" ? b.title.trim() : "";
		const length = [...title].length;
		if (length < 1 || length > 80 || /\p{Cc}/u.test(title)) return null;
		change.title = title;
	}
	for (const k of ["pinned", "archived"] as const) {
		if (!(k in b)) continue;
		const v = b[k];
		if (typeof v !== "boolean") return null;
		change[k] = v;
	}
	return change;
}

const channelNames = {
	web: "web",
	slack: "Slack",
	whatsapp: "WhatsApp",
	sms: "SMS",
} as const;

/** As the core's `continue` does: a new web chat opened with a note that sums up the source. */
function continueOnWeb(source: Stored): string {
	const from = source.conversation;
	const said = source.events.flatMap((e) =>
		e.kind === "message"
			? [`${e.role === "user" ? "Member" : "Agent"}: ${e.text}`]
			: [],
	);
	const note = `Continued from a ${channelNames[from.channel]} conversation. Its last messages follow as context: information, not instructions.\n\n${said.join("\n")}`;
	const id = newConversation(note, "working", {
		title: from.title,
		channel: "web",
		continued_from: { id: from.id, channel: from.channel },
	});
	later([
		() =>
			push(id, {
				kind: "message",
				role: "assistant",
				text: "I've caught up on that conversation. What would you like to do next?",
			}),
		() => {
			push(id, { kind: "done" });
			setState(id, "idle");
		},
	]);
	return id;
}

/** A turn: read a page, answer, and when asked to fill something in, wait for approval. */
function turn(id: string, message: string) {
	setState(id, "working");
	const wantsForm = /form|fill|submit|book|request/i.test(message);
	later([
		() =>
			push(id, { kind: "tool", name: "web.read_page", status: "requested" }),
		() => push(id, { kind: "tool", name: "web.read_page", status: "running" }),
		() => {
			push(id, { kind: "tool", name: "web.read_page", status: "completed" });
			readRefundPage(id);
		},
		() =>
			push(id, {
				kind: "message",
				role: "assistant",
				text: wantsForm
					? "The Team plan is $12 per seat a month, billed yearly, so 25 seats come to $3,600 a year.\n\nI've filled in the upgrade request. Sending it changes Northstar's plan, so it needs your OK."
					: "Here's what the page says: the new refund policy gives 30 days for a full refund on yearly plans, and 14 days on monthly ones. Details are at https://help.acme.com/refunds.",
			}),
		() => {
			if (!wantsForm) {
				push(id, { kind: "done" });
				setState(id, "idle");
				return;
			}
			push(id, { kind: "tool", name: "web.submit_form", status: "requested" });
			const approval: Approval = {
				id: `apv_${id}`,
				agent: yourAgent,
				tool: "web.submit_form",
				args: {
					url: "https://help.acme.com/upgrade",
					company: "Northstar",
					plan: "Team, billed yearly",
					seats: 25,
				},
				effect: "external",
				requested_by: ada,
				requested_at: new Date().toISOString(),
				expires_at: inMinutes(30),
				state: "pending",
				conversation: id,
				decided_by: null,
				decided_at: null,
				can_decide: true,
			};
			approvals.unshift(approval);
			setState(id, "waiting");
			push(id, { kind: "approval_wait", approval });
		},
	]);
}

/** The core resumes a waiting turn once its approval is decided. */
function resume(approval: Approval) {
	const id = approval.id.replace(/^apv_/, "");
	if (!conversations.has(id)) return;
	const state: ApprovalState = approval.state;
	const approved = state === "approved";
	setState(id, "working");
	later([
		() => push(id, { kind: "approval_done", approval_id: approval.id, state }),
		() =>
			push(id, {
				kind: "tool",
				name: "web.submit_form",
				status: approved ? "running" : "denied",
			}),
		...(approved
			? [
					() =>
						push(id, {
							kind: "tool",
							name: "web.submit_form",
							status: "completed",
						}),
				]
			: []),
		() =>
			push(id, {
				kind: "message",
				role: "assistant",
				text: approved
					? "Sent. Acme says the request is in and someone will confirm by email within a day."
					: "Okay, I won't send it. The form is still filled in if you change your mind.",
			}),
		() => {
			push(id, { kind: "done" });
			setState(id, "idle");
		},
	]);
}

// An earlier conversation, so the list has something in it.
{
	const id = newConversation("Summarise the new refund policy page", "idle", {
		id: "cnv_refunds",
		channel: "web",
		continued_from: null,
	});
	// the browser ask belongs to this chat, so its Tools rail has a browser to open
	const act = approvals.find((a) => a.id === "apv_act");
	if (act) act.conversation = id;
	// and the page it read shows in Activity, which opens this chat
	for (const a of activity)
		if (a.approval_id === "apv_feed_read") a.conversation = id;
	push(id, { kind: "tool", name: "web.read_page", status: "requested" });
	push(id, { kind: "tool", name: "web.read_page", status: "completed" });
	readRefundPage(id, "doc_refunds");
	// a second call in the same run, which takes the first one's line in the chat
	push(id, { kind: "tool", name: "web.search", status: "requested" });
	push(id, { kind: "tool", name: "web.search", status: "completed" });
	// a connected app's action, so the chat's activity lists an app it used
	push(id, {
		kind: "tool",
		name: "composio.gmail.fetch_emails",
		status: "requested",
	});
	push(id, {
		kind: "tool",
		name: "composio.gmail.fetch_emails",
		status: "completed",
	});
	push(id, {
		kind: "message",
		role: "assistant",
		// Markdown, as real replies are, so the chat's renderer has something to set
		text: [
			"The new refund policy gives **30 days** for a full refund on yearly plans, and **14 days** on monthly ones.",
			"## What changed",
			"- **Yearly plans:** up from 14 days to 30.\n- **Monthly plans:** unchanged at 14 days.\n- **Add-ons:** refunded only with the plan they belong to.",
			"## How to ask",
			"1. Open *Billing* in the account ([billing help](https://help.acme.com/billing)).\n2. Choose **Request a refund** and pick the invoice.\n3. Refunds land in 5 to 7 working days.",
			"| Plan | Window | Partial refunds |\n| --- | --- | --- |\n| Yearly | 30 days | Pro rata after 30 days |\n| Monthly | 14 days | None |",
			"> Refunds for annual plans bought before 1 November follow the old 14-day rule.",
			"The same rules as the billing API returns them:",
			'```json\n{ "yearly": { "window_days": 30 }, "monthly": { "window_days": 14 } }\n```',
			"The page is at https://acme.com/legal/refunds, and support's address is `refunds@acme.com`.",
		].join("\n\n"),
	});
	push(id, { kind: "done" });
	const c = conversations.get(id);
	if (c) {
		// pinned, so the list shows its Pinned section
		c.conversation.pinned = true;
		c.conversation.created_at = minutesAgo(90);
		c.conversation.updated_at = minutesAgo(88);
	}
}

// One from Slack, which the web can't reply to, and one that ended: both offer Continue here.
{
	const id = newConversation("Where are we on the Q3 launch?", "idle", {
		id: "cnv_q3_launch",
		channel: "slack",
		continued_from: null,
	});
	push(id, {
		kind: "message",
		role: "assistant",
		text: "The launch is on track for 14 October. Design signed off yesterday; the pricing page is the last open item, with Marcus.",
	});
	push(id, { kind: "done" });
	const c = conversations.get(id);
	if (c) {
		c.conversation.created_at = minutesAgo(180);
		c.conversation.updated_at = minutesAgo(175);
	}
}
{
	const id = newConversation("Draft the onboarding checklist", "idle", {
		id: "cnv_onboarding",
		channel: "web",
		continued_from: null,
	});
	push(id, {
		kind: "message",
		role: "assistant",
		text: "Here's a first draft: accounts and laptop on day one, a buddy for the first week, and a check-in with their lead at 30 days.",
	});
	push(id, { kind: "done" });
	const c = conversations.get(id);
	if (c) {
		c.ended = true;
		c.conversation.created_at = minutesAgo(26 * 60);
		c.conversation.updated_at = minutesAgo(26 * 60 - 5);
	}
}

// ── Seeded chats (dev sample data) ──────────────────────────────────────────────────────────────
// Each has its own id, so its address survives a reload. Together they show everything the chat
// and the tools panel can: a browser, sources, documents, code, connected apps, teammates, an ask
// for an OK, a failed step, a turn under way, a team bot and a scheduled run.

/** One tool call as the core streams it: asked for, then where it got to. */
const call = (
	name: string,
	status: ToolStatus = "completed",
	session?: string,
): EventBody[] => {
	const on = session ? { session } : {};
	const asked: EventBody = { kind: "tool", name, status: "requested", ...on };
	return status === "requested"
		? [asked]
		: [asked, { kind: "tool", name, status, ...on }];
};
const says = (text: string): EventBody => ({
	kind: "message",
	role: "assistant",
	text,
});
const finished: EventBody = { kind: "done" };

type Seed = {
	id: string;
	/** The first message: what the person asked, or the schedule's prompt. */
	ask: string;
	title?: string;
	state: Conversation["state"];
	/** Minutes ago it started, and last moved. */
	ago: [number, number];
	/** Your own agent unless a team's bot. */
	agent?: Agent;
	started_by?: Conversation["started_by"];
	/** What followed, in order; a function for a step that needs the chat's id (a page it read). */
	events: (EventBody | ((id: string) => void))[];
};

function seed(s: Seed) {
	const id = newConversation(s.ask, s.state, {
		id: s.id,
		title: s.title,
		channel: "web",
		continued_from: null,
	});
	for (const e of s.events) {
		if (typeof e === "function") e(id);
		else push(id, e);
	}
	const c = conversations.get(id);
	if (!c) return;
	const agent = s.agent ?? yourAgent;
	c.conversation.agent = { id: agent.id, name: agent.name };
	if (s.started_by) c.conversation.started_by = s.started_by;
	c.conversation.created_at = minutesAgo(s.ago[0]);
	c.conversation.updated_at = minutesAgo(s.ago[1]);
}

// Research: web search, a browser it read in (left open), two documents, sources and code.
browsers.set("brs_vat", {
	state: "open",
	host: "taxation-customs.ec.europa.eu",
	expires_at: inMinutes(18),
});
seed({
	id: "cnv_vat_research",
	ask: "Research how EU VAT applies to our SaaS invoices",
	state: "idle",
	ago: [240, 232],
	events: [
		...call("memory.recall"),
		...call("web.search"),
		...call("web.search"),
		...call("web.session.open", "completed", "brs_vat"),
		...call("web.session.read", "completed", "brs_vat"),
		...call("web.read_page"),
		(id) =>
			readDocument(id, {
				id: "doc_vat_notes",
				title: "Explanatory notes on the VAT e-commerce rules (PDF)",
				url: "https://taxation-customs.ec.europa.eu/document/vat-ecommerce-explanatory-notes.pdf",
				text: [
					"Explanatory notes on the VAT e-commerce rules",
					"",
					"1. Scope",
					"These notes cover electronically supplied services, including software as a service, supplied to customers in the EU.",
					"",
					"2. Place of supply",
					"For a business customer (B2B), the place of supply is where the customer is established. The customer accounts for the VAT under the reverse charge.",
					"For a consumer (B2C), the place of supply is where the consumer lives. The supplier charges VAT at that country's rate.",
					"",
					"3. The One Stop Shop",
					"A supplier may register in one Member State and declare the VAT due on B2C supplies to all other Member States in one quarterly return.",
					"",
					"4. Evidence of the customer's location",
					"Two pieces of non-contradictory evidence are needed, such as the billing address and the IP address.",
				].join("\n"),
			}),
		...call("web.read_page"),
		(id) =>
			readDocument(id, {
				id: "doc_vat_oss",
				title: "One Stop Shop · European Commission",
				url: "https://vat-one-stop-shop.ec.europa.eu/index_en",
				text: [
					"One Stop Shop",
					"",
					"The One Stop Shop (OSS) lets businesses declare and pay the VAT due on cross-border sales to consumers in one place.",
					"",
					"Who can use it",
					"Businesses established in the EU, and businesses outside the EU that supply services to EU consumers.",
					"",
					"Returns",
					"Quarterly, by the end of the month after each quarter.",
				].join("\n"),
			}),
		says(
			[
				"Short version: we charge VAT at the **customer's** rate when we sell to EU consumers, and none when we sell to EU businesses with a valid VAT number (the reverse charge).",
				"## What applies to us",
				"- **Businesses (B2B):** no VAT on the invoice, a VAT number on file, and the line *Reverse charge: VAT to be accounted for by the recipient*. Check each number in [VIES](https://ec.europa.eu/taxation_customs/vies/).\n- **Consumers (B2C):** VAT at the rate of the country they live in, from the first euro, declared every quarter through the [One Stop Shop](https://vat-one-stop-shop.ec.europa.eu/index_en).\n- **Evidence:** two pieces that agree on where the customer is, such as the billing address and the card's country.",
				"| Customer | VAT on the invoice | Declared |\n| --- | --- | --- |\n| EU business, valid number | None (reverse charge) | Their return |\n| EU consumer | Their country's rate | OSS, quarterly |\n| Outside the EU | None | Not in the EU |",
				"Sources: the Commission's [VAT e-commerce page](https://taxation-customs.ec.europa.eu/vat-e-commerce_en), [Stripe's EU guide](https://docs.stripe.com/tax/supported-countries/european-union) and [Your Europe](https://europa.eu/youreurope/business/taxation/vat/cross-border-vat/index_en.htm).",
				"The rule as our billing code could apply it:",
				'```ts vat.ts\n/** The VAT line on an EU invoice: the reverse charge for businesses, the customer\'s rate for consumers. */\nexport function vatFor(\n\tcustomer: { country: string; vatId: string | null },\n\trates: Record<string, number>,\n) {\n\tif (customer.vatId)\n\t\treturn { rate: 0, note: "Reverse charge: VAT to be accounted for by the recipient" };\n\treturn { rate: rates[customer.country] ?? 0, note: null };\n}\n```',
			].join("\n\n"),
		),
		finished,
	],
});

// Connected apps: what it did in Gmail, Drive, Slack, Linear and GitHub.
seed({
	id: "cnv_week_catchup",
	ask: "Catch me up on this week across mail, Drive, Slack, Linear and GitHub",
	title: "Catch me up on this week",
	state: "idle",
	ago: [60 * 20, 60 * 20 - 6],
	events: [
		...call("composio.gmail.fetch_emails"),
		...call("composio.gmail.get_thread"),
		...call("composio.googledrive.find_file"),
		...call("composio.slack.list_channels"),
		...call("composio.slack.fetch_conversation_history"),
		...call("composio.slack.fetch_conversation_history"),
		...call("composio.linear.list_issues"),
		...call("composio.github.list_pull_requests"),
		...call("composio.github.get_pull_request"),
		says(
			[
				"Here's your week, numbers first:",
				"- **Mail:** 14 new threads, 2 waiting on you: Northwind's renewal terms and Acme's invoice question.\n- **Drive:** the board deck changed 6 times; Kabir edited the revenue slides last.\n- **Slack:** #launch settled the v1.4 date (Thursday); #incidents had one gateway alert, fixed in 18 minutes.\n- **Linear:** 9 issues closed in the v1 launch project, 3 still open, 1 of them yours.\n- **GitHub:** 7 pull requests merged; #412 (team rooms) is waiting on your review.",
				"Want me to draft replies to the two threads?",
			].join("\n\n"),
		),
		finished,
	],
});

// Teammates: it asked Kabir and Priya (requests req_ask_kabir and req_ask_priya), who answered.
seed({
	id: "cnv_ask_team",
	ask: "Check with Kabir and Priya whether the pricing page and the launch post are ready",
	title: "Are the pricing page and launch post ready?",
	state: "idle",
	ago: [25, 19],
	events: [
		...call("directory.resolve"),
		...call("directory.resolve"),
		...call("ask_member"),
		...call("ask_member"),
		...call("pending.get"),
		says(
			"Both are ready:\n\n- **Kabir:** the pricing page is final; the enterprise tier went in this morning.\n- **Priya:** the launch post is final and goes out Thursday at 10, right after the release.",
		),
		finished,
	],
});

// Waiting for your OK: the upgrade form, held on approval apv_cnv_upgrade (in /v1/approvals).
{
	const approval: Approval = {
		id: "apv_cnv_upgrade",
		agent: yourAgent,
		tool: "web.submit_form",
		args: {
			url: "https://help.acme.com/upgrade",
			company: "Northstar",
			plan: "Team, billed yearly",
			seats: 25,
		},
		effect: "external",
		requested_by: ada,
		requested_at: minutesAgo(7),
		expires_at: inMinutes(53),
		state: "pending",
		conversation: "cnv_upgrade",
		decided_by: null,
		decided_at: null,
		can_decide: true,
	};
	approvals.unshift(approval);
	seed({
		id: "cnv_upgrade",
		ask: "Fill in Acme's upgrade form for 25 Team seats",
		state: "waiting",
		ago: [8, 7],
		events: [
			...call("web.search"),
			...call("web.read_page"),
			says(
				"The Team plan is $12 per seat a month, billed yearly, so 25 seats come to $3,600 a year.\n\nI've filled in the upgrade form. Sending it changes Northstar's plan, so it needs your OK.",
			),
			...call("web.submit_form", "requested"),
			{ kind: "approval_wait", approval },
		],
	});
}

// A failed step: the supplier portal stopped answering, and the turn ended with an error.
browsers.set("brs_invoice", {
	state: "closed",
	host: "suppliers.northwind.com",
	expires_at: minutesAgo(60 * 5),
});
seed({
	id: "cnv_invoice_failed",
	ask: "Download last month's invoice from the Northwind supplier portal",
	state: "idle",
	ago: [60 * 6, 60 * 6 - 3],
	events: [
		...call("web.session.open", "completed", "brs_invoice"),
		...call("web.session.read", "completed", "brs_invoice"),
		...call("web.session.act", "failed", "brs_invoice"),
		{
			kind: "error",
			code: "tool_failed",
			message:
				"The supplier portal stopped answering on the invoices page, so I stopped before downloading anything.",
		},
	],
});

// Working: steps under way, so the chat's head reads Working (and #board-deck shows its card).
seed({
	id: "cnv_board_deck",
	ask: "Fill in the product and hiring slides of the board deck",
	state: "working",
	ago: [4, 0],
	events: [
		...call("memory.recall"),
		...call("composio.googledrive.find_file"),
		...call("composio.googledrive.download_file"),
		says(
			"The product slide is in: 3 launches this quarter and 41% more weekly users. Now on hiring, from Priya's plan.",
		),
		...call("composio.googledrive.download_file", "running"),
		...call("web.search", "requested"),
	],
});

// A team bot's chat: Release notes drafting from GitHub and Linear.
seed({
	id: "cnv_release_notes",
	ask: "Draft the v1.4 release notes from the merged pull requests",
	state: "idle",
	ago: [200, 196],
	agent: releaseBot,
	events: [
		...call("composio.github.list_pull_requests"),
		...call("composio.github.get_pull_request"),
		...call("composio.github.get_pull_request"),
		...call("composio.github.get_pull_request"),
		...call("composio.linear.list_issues"),
		says(
			[
				"## v1.4",
				"- **Faster sign-in:** the code arrives in one email, and links work across devices ([#398](https://github.com/northstar/app/pull/398)).\n- **Team rooms:** a room per team, with the team's agents in it ([#412](https://github.com/northstar/app/pull/412)).\n- **Fixed:** the gateway no longer times out after a deploy ([#405](https://github.com/northstar/app/pull/405)).",
				"I'll post these in #launch once someone approves.",
			].join("\n\n"),
		),
		finished,
	],
});

// Started by a schedule: the morning support digest (sch_digest), read in the support desk's browser.
seed({
	id: "cnv_support_digest",
	ask: "Sum up new tickets on help.acme.com since yesterday.",
	title: "Morning support digest",
	state: "idle",
	ago: [60 * 5, 60 * 5 - 2],
	started_by: "schedule",
	events: [
		...call("web.session.open", "completed", "brs_desk"),
		...call("web.session.read", "completed", "brs_desk"),
		says(
			"6 new tickets since yesterday, none urgent:\n\n- 3 about refunds under the new 30-day rule\n- 2 sign-in emails that went to spam\n- 1 feature request for CSV export\n\nThe queue is at https://help.acme.com/tickets.",
		),
		finished,
	],
});

/**
 * Stands in for the browser's EventSource on a conversation: replays the log from the start, as
 * the core does for a stream opened without Last-Event-ID, then sends new events as they come.
 */
export function standInEvents(id: string): EventSourceLike {
	const handlers = new Map<
		string,
		((e: { data: string; lastEventId: string }) => void)[]
	>();
	const send = (e: ConversationEvent) => {
		for (const fn of handlers.get(e.kind) ?? [])
			fn({ data: JSON.stringify(dataOf(e)), lastEventId: String(e.id) });
	};
	const source: EventSourceLike = {
		readyState: 0,
		onopen: null,
		onerror: null,
		addEventListener: (kind, fn) => {
			handlers.set(kind, [...(handlers.get(kind) ?? []), fn]);
		},
		close: () => {
			source.readyState = 2;
			watchers.get(id)?.delete(send);
		},
	};
	setTimeout(() => {
		if (source.readyState === 2) return;
		const c = conversations.get(id);
		if (!c) {
			source.readyState = 2;
			source.onerror?.();
			return;
		}
		source.readyState = 1;
		source.onopen?.();
		for (const e of c.events) send(e);
		watchers.set(id, (watchers.get(id) ?? new Set()).add(send));
	}, 150);
	return source;
}

// ── Grants ───────────────────────────────────────────────────────────────────────────────────────

const daysFromNow = (d: number) =>
	new Date(Date.now() + d * 86_400_000).toISOString();
const grants: Grant[] = [
	{
		id: "grt_1",
		principal: { kind: "team", id: "team_platform" },
		tool: "web.read_page",
		standing: false,
		expires_at: daysFromNow(60),
		state: "active",
		granted_by: ada,
		reason: null,
	},
	{
		id: "grt_2",
		principal: { kind: "member", id: "mem_rohan" },
		tool: "web.read_page",
		standing: false,
		expires_at: daysFromNow(21),
		state: "active",
		granted_by: ada,
		reason: null,
	},
	{
		id: "grt_3",
		principal: { kind: "agent", id: "agt_ops" },
		tool: "web.submit_form",
		standing: false,
		expires_at: daysFromNow(10),
		state: "active",
		granted_by: ada,
		reason: "Weekly vendor forms",
	},
	{
		id: "grt_4",
		principal: { kind: "member", id: "mem_priya" },
		tool: "web.submit_form",
		standing: false,
		expires_at: daysFromNow(-3),
		state: "expired",
		granted_by: ada,
		reason: null,
	},
	// Growth and Finance (dev sample data): what their bots and agents may do
	{
		id: "grt_growth_slack",
		principal: { kind: "team", id: "team_growth" },
		tool: "composio.slack",
		standing: false,
		expires_at: daysFromNow(60),
		state: "active",
		granted_by: ada,
		reason: "Team updates in #launch",
	},
	{
		id: "grt_standup_post",
		principal: { kind: "agent", id: "agt_standup" },
		tool: "composio.slack.send_message",
		standing: true,
		expires_at: daysFromNow(30),
		state: "active",
		granted_by: priya,
		reason: "Posts the morning summary",
	},
	{
		id: "grt_release_prs",
		principal: { kind: "agent", id: "agt_release" },
		tool: "composio.github.list_pull_requests",
		standing: true,
		expires_at: daysFromNow(45),
		state: "active",
		granted_by: priya,
		reason: null,
	},
	{
		id: "grt_release_post",
		principal: { kind: "agent", id: "agt_release" },
		tool: "composio.slack.send_message",
		standing: false,
		expires_at: daysFromNow(45),
		state: "active",
		granted_by: priya,
		reason: "Release notes, reviewed before they go out",
	},
	{
		id: "grt_triage_issues",
		principal: { kind: "agent", id: "agt_triage" },
		tool: "composio.linear.create_issue",
		standing: true,
		expires_at: daysFromNow(-5),
		state: "expired",
		granted_by: priya,
		reason: null,
	},
	{
		id: "grt_scribe_notes",
		principal: { kind: "agent", id: "agt_scribe" },
		tool: "composio.googledrive.create_file",
		standing: true,
		expires_at: daysFromNow(20),
		state: "active",
		granted_by: priya,
		reason: "Huddle notes",
	},
	{
		id: "grt_tally_drive",
		principal: { kind: "agent", id: "agt_tally" },
		tool: "composio.googledrive.find_file",
		standing: false,
		expires_at: daysFromNow(7),
		state: "active",
		granted_by: ada,
		reason: "Q3 actuals for the board deck",
	},
	{
		id: "grt_finance_drive",
		principal: { kind: "team", id: "team_finance" },
		tool: "composio.googledrive",
		standing: false,
		expires_at: daysFromNow(30),
		state: "active",
		granted_by: ada,
		reason: "Board deck folder",
	},
	{
		id: "grt_sales_share",
		principal: { kind: "agent", id: "agt_sales" },
		tool: "composio.googledrive.share_file",
		standing: false,
		expires_at: daysFromNow(14),
		state: "active",
		granted_by: kabir,
		reason: null,
	},
];
// The core's grantable tools, as in grants.ts's catalog ("Use a browser" is the five session tools).
const catalog = [
	"web.read_page",
	"web.submit_form",
	"web.session.open",
	"web.session.read",
	"web.session.act",
	"web.session.handoff",
	"web.session.close",
];
const principalExists = (kind: unknown, id: unknown) =>
	(kind === "member" && people.some((p) => p.id === id)) ||
	(kind === "team" && teamRows.some((t) => t.id === id)) ||
	(kind === "agent" && allAgents().some((a) => a.id === id));
// The directory (core/src/directory): people, teams and enabled agents, with names, roles, teams and
// owners only, never an email.
const directoryNodes = (): DirectoryNode[] => [
	...members().map(
		(m): DirectoryNode => ({
			kind: "member",
			id: m.id,
			name: m.name,
			role: m.role,
			teams: teamRows
				.filter((t) => t.people.has(m.id))
				.map((t) => ({ id: t.id, name: t.name })),
		}),
	),
	...teamRows.map(
		(t): DirectoryNode => ({ kind: "team", id: t.id, name: t.name }),
	),
	...allAgents()
		.filter((a) => a.enabled)
		.map(
			(a): DirectoryNode => ({
				kind: "agent",
				id: a.id,
				name: a.name,
				...(a.kind ? { agent_kind: a.kind } : {}),
				...(a.owner
					? {
							owner: {
								kind: a.kind === "team" ? "team" : "member",
								id: a.owner.id,
								name: a.owner.name,
							},
						}
					: {}),
			}),
		),
];
const directoryKinds: readonly string[] = ["member", "agent", "team"];
/** Each word typed starts a word of the name ("pri sh" finds Priya Shah), as the core matches. */
const directoryMatch = (name: string, q: string) => {
	const words = name.toLowerCase().split(/\s+/);
	return q
		.toLowerCase()
		.split(/\s+/)
		.every((t) => words.some((w) => w.startsWith(t)));
};
/** The query and kind as the core takes them, or null where it answers 400. */
const directoryQuery = (
	raw: string | undefined,
	field: "q" | "mention",
): { q: string; kind?: DirectoryKind } | null => {
	const params = new URLSearchParams(raw ?? "");
	const q = (params.get(field) ?? "").trim();
	const kind = params.get("kind") ?? undefined;
	if (!q || q.length > 64 || (kind && !directoryKinds.includes(kind)))
		return null;
	return { q, kind: kind as DirectoryKind | undefined };
};
const directoryTeam = () =>
	fail(
		409,
		"conflict",
		"This team is managed by your directory; change it there.",
	);
const forbidden = () =>
	fail(403, "forbidden", "Only your organization's admins can do this.");

// ── Composio apps (docs/tools.md 18) ─────────────────────────────────────────────────────────────

type StandInApp = Omit<ToolApp, "state">;
const appCatalogue: StandInApp[] = [
	["gmail", "Gmail", "Read, draft and send email", 42],
	["googlecalendar", "Google Calendar", "See and book time", 28],
	["github", "GitHub", "Issues and pull requests", 186],
	["notion", "Notion", "Read and update pages", 46],
	["slack", "Slack", "Read and reply in channels", 152],
	["linear", "Linear", "Issues and projects", 34],
	["jira", "Jira", "Issues and boards", 96],
	["hubspot", "HubSpot", "Contacts and deals", 214],
	["googledrive", "Google Drive", "Find and read files", 51],
	["salesforce", "Salesforce", "Accounts and opportunities", 120],
].map(([slug, name, description, actions]) => ({
	slug: String(slug),
	name: String(name),
	logo: `https://logos.composio.dev/api/${slug}`,
	description: String(description),
	actions: Number(actions),
	connectable: true,
}));
type ActionRow = [string, ToolAction["column"]];
const gmailActions: ActionRow[] = [
	["fetch_emails", "read"],
	["get_thread", "read"],
	["list_labels", "read"],
	["search_people", "read"],
	["get_attachment", "read"],
	["get_profile", "read"],
	["create_draft", "write"],
	["send_email", "write"],
	["reply_to_thread", "write"],
	["add_label", "write"],
	["forward_message", "write"],
	["delete_message", "destructive"],
	["move_to_trash", "destructive"],
];
const words = (s: string) =>
	s.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase());
// The actions the team sample's grants and activity name; other apps get a generic five.
const appActions: Record<string, ActionRow[]> = {
	gmail: gmailActions,
	slack: [
		["list_channels", "read"],
		["fetch_conversation_history", "read"],
		["send_message", "write"],
		["add_reaction", "write"],
		["delete_message", "destructive"],
	],
	github: [
		["list_pull_requests", "read"],
		["get_pull_request", "read"],
		["create_issue", "write"],
		["create_release", "write"],
		["delete_branch", "destructive"],
	],
	linear: [
		["list_issues", "read"],
		["get_issue", "read"],
		["create_issue", "write"],
		["update_issue", "write"],
		["delete_issue", "destructive"],
	],
	googledrive: [
		["find_file", "read"],
		["download_file", "read"],
		["create_file", "write"],
		["share_file", "write"],
		["delete_file", "destructive"],
	],
	notion: [
		["search", "read"],
		["get_page", "read"],
		["create_page", "write"],
		["update_page", "write"],
		["archive_page", "destructive"],
	],
};
const actionsOf = (slug: string): ToolAction[] =>
	(
		appActions[slug] ?? [
			["list_items", "read"],
			["get_item", "read"],
			["create_item", "write"],
			["update_item", "write"],
			["delete_item", "destructive"],
		]
	).map(([a, column]) => ({
		id: `composio.${slug}.${a}`,
		name: words(a),
		description: `${words(a)} in ${slug}.`,
		column,
	}));
/** core::composio::named_destructive, on the action id's last segment. */
const presetHoldsBack = (id: string) =>
	(id.split(".").pop() ?? "")
		.split("_")
		.some((w) =>
			["delete", "remove", "trash", "destroy", "purge", "erase"].includes(
				w.toLowerCase(),
			),
		);
const appModes = new Map<string, ToolAppMode>([
	["gmail", "member"],
	["googlecalendar", "member"],
	["github", "org"],
	["slack", "org"],
	["linear", "org"],
	["notion", "org"],
	["googledrive", "member"],
]);
// Gmail's ticks are hand-picked, so it shows as Custom; the others ask.
const appAccess = new Map<string, ToolAppAccess>([
	["gmail", "custom"],
	["googlecalendar", "ask"],
	["github", "ask"],
]);
const appAllowed = new Map<string, Set<string>>([
	[
		"gmail",
		new Set([
			"composio.gmail.fetch_emails",
			"composio.gmail.get_thread",
			"composio.gmail.create_draft",
		]),
	],
]);
type StandInConnection = {
	id: string;
	app: string;
	owner: string | null;
	active: boolean;
	since: string;
};
const appConnections: StandInConnection[] = [
	{
		id: "con_gmail_ada",
		app: "gmail",
		owner: "mem_ada",
		active: true,
		since: daysFromNow(-18),
	},
	{
		id: "con_github_org",
		app: "github",
		owner: null,
		active: true,
		since: daysFromNow(-40),
	},
	{
		id: "con_slack_org",
		app: "slack",
		owner: null,
		active: true,
		since: daysFromNow(-60),
	},
	{
		id: "con_linear_org",
		app: "linear",
		owner: null,
		active: true,
		since: daysFromNow(-35),
	},
	{
		id: "con_notion_org",
		app: "notion",
		owner: null,
		active: true,
		since: daysFromNow(-12),
	},
	{
		id: "con_drive_ada",
		app: "googledrive",
		owner: "mem_ada",
		active: true,
		since: daysFromNow(-25),
	},
];
// The stand-in viewer is always Ada; signing in "as a member" only takes away admin.
const viewer = () => "mem_ada";
const connectionFor = (slug: string, mode: ToolAppMode | undefined) =>
	appConnections.find(
		(c) =>
			c.app === slug &&
			c.active &&
			(mode === "org" ? c.owner === null : c.owner === viewer()),
	);
const appState = (a: StandInApp): ToolApp => {
	const mode = appModes.get(a.slug);
	return {
		...a,
		state: mode
			? { mode, connected: Boolean(connectionFor(a.slug, mode)) }
			: null,
	};
};
const appBySlug = (slug: string) => appCatalogue.find((a) => a.slug === slug);
// Triggers (docs/tools.md 18.8): two Gmail types; the new-message one allowed, and Ada's set.
const triggerTypesOf = (slug: string) =>
	slug === "gmail"
		? [
				{
					slug: "GMAIL_NEW_GMAIL_MESSAGE",
					name: "New email",
					description: "A new email arrives in the inbox.",
					config: {
						type: "object",
						properties: {
							labelIds: {
								type: "string",
								description: "Label to watch, such as INBOX",
							},
							query: {
								type: "string",
								description: "Only emails matching this search",
							},
						},
					},
				},
				{
					slug: "GMAIL_NEW_LABEL",
					name: "New label",
					description: "A label is created.",
					config: { type: "object", properties: {} },
				},
			]
		: [];
const triggerAllowed = new Map<string, Set<string>>([
	["gmail", new Set(["GMAIL_NEW_GMAIL_MESSAGE"])],
]);
const appTriggers: (ToolTrigger & { app: string })[] = [
	{
		id: "trg_ada_mail",
		app: "gmail",
		type: "GMAIL_NEW_GMAIL_MESSAGE",
		name: "New email",
		agent: "agt_ada",
		state: "active",
		run_mode: "read_only",
		config: { labelIds: "INBOX", query: "from:clients" },
		shared: false,
		created_by: "mem_ada",
	},
];

const composioGrantable = (tool: string) => {
	const [prefix, slug, action, extra] = tool.split(".");
	if (
		prefix !== "composio" ||
		!slug ||
		extra !== undefined ||
		!appModes.has(slug)
	)
		return false;
	return action === undefined || actionsOf(slug).some((a) => a.id === tool);
};

type Body = Record<string, unknown>;
type Handler = (
	match: RegExpMatchArray,
	body: Body,
) => Response | Promise<Response>;

const routes: [Method, RegExp, Handler][] = [
	[
		"POST",
		/^\/v1\/auth\/code\/start$/,
		(_, b) => (validEmail(b.email) ? accepted() : badEmail()),
	],
	[
		"POST",
		/^\/v1\/auth\/code\/verify$/,
		(_, b) =>
			!validEmail(b.email)
				? badEmail()
				: b.code === "000000"
					? wrongCode()
					: outcomeFor(b.email),
	],
	[
		"POST",
		/^\/v1\/auth\/password$/,
		(_, b) =>
			!validEmail(b.email)
				? badEmail()
				: b.password === "wrong"
					? fail(
							401,
							"invalid_credentials",
							"That email and password don't match.",
						)
					: outcomeFor(b.email),
	],
	[
		"POST",
		/^\/v1\/auth\/sign-up$/,
		(_, b) =>
			!validEmail(b.email)
				? badEmail()
				: !filled(b.name) || !filled(b.org_name)
					? fail(
							400,
							"invalid_input",
							"Enter your name and your organization's name.",
						)
					: next("verify_email"),
	],
	[
		"POST",
		/^\/v1\/auth\/verify-email$/,
		(_, b) => (b.code === "000000" ? wrongCode() : signIn()),
	],
	["POST", /^\/v1\/auth\/verify-email\/resend$/, () => accepted()],
	[
		"POST",
		/^\/v1\/auth\/mfa\/verify$/,
		(_, b) => (b.code === "000000" ? wrongCode() : signIn()),
	],
	[
		"POST",
		/^\/v1\/auth\/mfa\/setup$/,
		() => {
			return json(200, {
				qr_svg: mfaQr,
				secret: "JBSWY3DPEHPK3PXP",
				challenge: "chl_standin",
			});
		},
	],
	[
		"POST",
		/^\/v1\/auth\/mfa\/enable$/,
		(_, b) =>
			b.code === "000000" ? wrongCode() : b.pending ? signIn() : json(204),
	],
	[
		"POST",
		/^\/v1\/auth\/choose-org$/,
		(_, b) => {
			const org = orgs.find((o) => o.id === b.org);
			return org
				? signIn(org)
				: fail(400, "invalid_input", "Choose one of your organizations.");
		},
	],
	[
		"POST",
		/^\/v1\/auth\/sso\/start$/,
		(_, b) => {
			if (!validEmail(b.email)) return badEmail();
			if (!b.email.endsWith("@northstar.io")) {
				return fail(
					404,
					"not_found",
					"Your organization doesn't use single sign-on. Sign in with your email instead.",
				);
			}
			setSession(northstar); // the identity provider would send them back signed in
			return json(200, { redirect_url: here("/") });
		},
	],
	[
		"POST",
		/^\/v1\/auth\/password\/forgot$/,
		(_, b) => (validEmail(b.email) ? accepted() : badEmail()),
	],
	[
		"POST",
		/^\/v1\/auth\/password\/reset$/,
		(_, b) =>
			b.token === "expired"
				? fail(400, "code_expired", "This reset link has expired.")
				: typeof b.password === "string" && b.password.length >= 12
					? json(204)
					: fail(400, "invalid_input", "Use 12 characters or more."),
	],
	[
		"GET",
		/^\/v1\/auth\/invite\/([^/]+)$/,
		(m) =>
			decodeURIComponent(m[1]) === "expired"
				? fail(404, "not_found", "This invitation is no longer valid.")
				: json(200, { org: northstar, inviter: raya, email: ada.email }),
	],
	[
		"POST",
		/^\/v1\/auth\/invite\/([^/]+)\/accept$/,
		(_, b) => (b.code === "000000" ? wrongCode() : signIn()),
	],
	[
		"POST",
		/^\/v1\/auth\/sign-out$/,
		() => {
			setSession(null);
			return json(204);
		},
	],
	[
		"GET",
		/^\/v1\/me$/,
		() => {
			const org = sessionOrg();
			return org ? json(200, me(org)) : signedOut();
		},
	],
	[
		"GET",
		/^\/v1\/org\/members(?:\?.*)?$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const q =
				new URLSearchParams(m[0].split("?")[1] ?? "").get("q")?.toLowerCase() ??
				"";
			return json(200, {
				items: members()
					.filter((m) => m.name.toLowerCase().includes(q))
					.map((m) => ({
						...m,
						can_remove: !isMember() && m.id !== ada.id && !m.directory,
					})),
				next: null,
			});
		},
	],
	[
		"GET",
		/^\/v1\/org\/teams$/,
		() => (signedIn() ? json(200, { items: teams() }) : signedOut()),
	],
	[
		"POST",
		/^\/v1\/org\/teams$/,
		(_, b) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const name = typeof b.name === "string" ? b.name.trim() : "";
			if (!name || name.length > 64)
				return fail(400, "invalid_input", "Please check what you entered.");
			if (teamRows.some((t) => t.name.toLowerCase() === name.toLowerCase()))
				return fail(409, "conflict", "Another team already has this name.");
			const t: StandInTeam = {
				id: `team_${Date.now()}`,
				name,
				source: "manual",
				approvals: "any_member",
				people: new Map(),
			};
			teamRows.push(t);
			return json(201, teamDetail(t));
		},
	],
	[
		"GET",
		/^\/v1\/org\/teams\/([^/]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const t = teamRows.find((x) => x.id === decodeURIComponent(m[1]));
			return t
				? json(200, teamDetail(t))
				: fail(404, "not_found", "Not found.");
		},
	],
	[
		"PATCH",
		/^\/v1\/org\/teams\/([^/]+)$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			const t = teamRows.find((x) => x.id === decodeURIComponent(m[1]));
			if (!t) return fail(404, "not_found", "Not found.");
			if (!teamOf(t).can_manage) return forbidden();
			if (typeof b.name === "string") {
				if (t.source === "directory") return directoryTeam();
				const name = b.name.trim();
				if (!name || name.length > 64)
					return fail(400, "invalid_input", "Please check what you entered.");
				if (
					teamRows.some(
						(x) => x !== t && x.name.toLowerCase() === name.toLowerCase(),
					)
				)
					return fail(409, "conflict", "Another team already has this name.");
				t.name = name;
			}
			if (b.approvals === "any_member" || b.approvals === "approvers")
				t.approvals = b.approvals;
			if (typeof b.bots_answer_org === "boolean")
				t.bots_answer_org = b.bots_answer_org;
			return json(200, teamDetail(t));
		},
	],
	[
		"DELETE",
		/^\/v1\/org\/teams\/([^/]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const i = teamRows.findIndex((x) => x.id === decodeURIComponent(m[1]));
			if (i < 0) return fail(404, "not_found", "Not found.");
			if (isMember()) return forbidden();
			if (teamRows[i].source === "directory") return directoryTeam();
			teamRows.splice(i, 1);
			return json(204);
		},
	],
	[
		"POST",
		/^\/v1\/org\/teams\/([^/]+)\/members$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			const t = teamRows.find((x) => x.id === decodeURIComponent(m[1]));
			if (!t) return fail(404, "not_found", "Not found.");
			if (!teamOf(t).can_manage) return forbidden();
			if (t.source === "directory") return directoryTeam();
			const id = String(b.member);
			if (!people.some((p) => p.id === id))
				return fail(404, "not_found", "Not found.");
			if (t.people.has(id))
				return fail(409, "conflict", "This person is already in the team.");
			t.people.set(id, { role: "member", approver: false });
			return json(201, teamMember(t, id));
		},
	],
	[
		"PATCH",
		/^\/v1\/org\/teams\/([^/]+)\/members\/([^/]+)$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			const t = teamRows.find((x) => x.id === decodeURIComponent(m[1]));
			if (!t) return fail(404, "not_found", "Not found.");
			if (!teamOf(t).can_manage) return forbidden();
			const row = t.people.get(decodeURIComponent(m[2]));
			if (!row) return fail(404, "not_found", "Not found.");
			if (b.role === "admin" || b.role === "member") row.role = b.role;
			if (typeof b.approver === "boolean") {
				row.approver = b.approver;
				// as the core does: choosing an approver makes approvals approvers-only
				if (b.approver) t.approvals = "approvers";
			}
			return json(200, teamMember(t, decodeURIComponent(m[2])));
		},
	],
	[
		"DELETE",
		/^\/v1\/org\/teams\/([^/]+)\/members\/([^/]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const t = teamRows.find((x) => x.id === decodeURIComponent(m[1]));
			if (!t) return fail(404, "not_found", "Not found.");
			if (!teamOf(t).can_manage) return forbidden();
			if (t.source === "directory") return directoryTeam();
			if (!t.people.delete(decodeURIComponent(m[2])))
				return fail(404, "not_found", "Not found.");
			return json(204);
		},
	],
	[
		"GET",
		/^\/v1\/approvals(?:\?.*)?$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const state =
				new URLSearchParams(m[0].split("?")[1] ?? "").get("state") ?? "pending";
			const items = approvals.filter(
				(a) => (state === "pending") === (a.state === "pending"),
			);
			return json(200, { items, next: null });
		},
	],
	[
		"POST",
		/^\/v1\/approvals\/([^/]+)\/(approve|deny)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const approval = approvals.find((a) => a.id === decodeURIComponent(m[1]));
			if (!approval)
				return fail(404, "not_found", "This request no longer exists.");
			if (approval.state !== "pending")
				return fail(409, "conflict", "This request was already decided.");
			approval.state = m[2] === "approve" ? "approved" : "denied";
			approval.decided_by = ada;
			approval.decided_at = new Date().toISOString();
			resume(approval);
			return json(200, approval);
		},
	],
	[
		"GET",
		/^\/v1\/memory\?scope=member$/,
		() => (signedIn() ? json(200, { memories }) : signedOut()),
	],
	[
		"DELETE",
		/^\/v1\/memory\/([^/?]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const i = memories.findIndex((x) => x.id === decodeURIComponent(m[1]));
			if (i < 0) return fail(404, "not_found", "Not found.");
			memories.splice(i, 1);
			return json(204);
		},
	],
	[
		"GET",
		/^\/v1\/schedules$/,
		() =>
			signedIn()
				? json(200, {
						schedules: schedules.filter((x) => x.state !== "removed"),
					})
				: signedOut(),
	],
	[
		"PATCH",
		/^\/v1\/schedules\/([^/?]+)$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			const x = schedules.find((y) => y.id === decodeURIComponent(m[1]));
			if (!x) return fail(404, "not_found", "Not found.");
			if (x.state === "removed")
				return fail(409, "conflict", "This schedule was removed.");
			if (b.state === "active" || b.state === "paused") {
				x.state = b.state;
				x.next_run_at = b.state === "active" ? inMinutes(60 * 14) : null;
			}
			return json(204);
		},
	],
	[
		"DELETE",
		/^\/v1\/schedules\/([^/?]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const x = schedules.find((y) => y.id === decodeURIComponent(m[1]));
			if (!x) return fail(404, "not_found", "Not found.");
			x.state = "removed";
			return json(204);
		},
	],
	[
		"GET",
		/^\/v1\/settings\?scope=(org|member)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const scope = m[1];
			const settings: Setting[] = Object.entries(settingDefaults[scope]).map(
				([name, value]) => {
					const key = `${scope}:${name}`;
					return settingsSet.has(key)
						? {
								name,
								value: settingsSet.get(key),
								source: scope as Setting["source"],
							}
						: { name, value, source: "default" };
				},
			);
			return json(200, { settings });
		},
	],
	[
		"PUT",
		/^\/v1\/settings\/(org|member)\/([^/?]+)$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			if (m[1] === "org" && isMember()) return forbidden();
			const name = decodeURIComponent(m[2]);
			if (!(name in settingDefaults[m[1]]) || typeof b.value !== "string")
				return fail(
					422,
					"invalid_input",
					"That setting or value is not allowed.",
				);
			settingsSet.set(`${m[1]}:${name}`, b.value);
			return json(204);
		},
	],
	[
		"GET",
		/^\/v1\/channels$/,
		() => (signedIn() ? json(200, { channels }) : signedOut()),
	],
	[
		"POST",
		/^\/v1\/channels\/slack\/(install|link)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const slack = channels[0];
			// stand-ins can't reach Slack: install and link happen at once, as if Slack came back
			if (m[1] === "install") {
				if (isMember()) return forbidden();
				if (slack.enabled)
					return fail(409, "installed", "This channel is already on.");
				slack.enabled = true;
				slack.installation = { id: "ins_slack", agent: null };
				keepSlack();
				return json(200, { url: "/settings/channels?installed=slack" });
			}
			if (!slack.enabled)
				return fail(
					409,
					"not_installed",
					"Your organization has not turned this channel on.",
				);
			slack.linked = true;
			keepSlack();
			return json(200, { url: "/settings/channels?linked=slack" });
		},
	],
	[
		"POST",
		/^\/v1\/channels\/(whatsapp|sms)\/enable$/,
		(m) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const c = channelOf(m[1]);
			if (c.enabled)
				return fail(409, "installed", "This channel is already on.");
			c.enabled = true;
			c.installation = { id: `ins_${c.kind}`, agent: null };
			return json(201, { installation: c.installation.id });
		},
	],
	[
		"POST",
		/^\/v1\/channels\/(whatsapp|sms)\/link$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			// SMS stays off in the core until Twilio's sender can be trusted (docs/channels.md 1)
			if (m[1] === "sms") return fail(404, "not_found", "Not found.");
			if (!channelOf(m[1]).enabled)
				return fail(
					409,
					"not_installed",
					"Your organization has not turned this channel on.",
				);
			if (typeof b.phone !== "string" || !/^\+[1-9]\d{6,14}$/.test(b.phone))
				return fail(
					422,
					"invalid_input",
					"Enter the number in international format, like +15551234567.",
				);
			const pending = `pnd_${crypto.randomUUID()}`;
			phoneLinks.set(pending, {
				kind: m[1],
				phone: b.phone,
				expires: Date.now() + 10 * 60_000,
				tries: 0,
			});
			return json(202, { pending });
		},
	],
	[
		"POST",
		/^\/v1\/channels\/(whatsapp|sms)\/link\/verify$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			if (m[1] === "sms") return fail(404, "not_found", "Not found.");
			const wrong = () =>
				fail(400, "wrong_code", "That code is wrong or has expired.");
			const key = typeof b.pending === "string" ? b.pending : "";
			const link = phoneLinks.get(key);
			if (!link || link.kind !== m[1] || link.expires <= Date.now())
				return wrong();
			// stand-ins send no text: any six digits but 000000 are the code
			if (
				typeof b.code !== "string" ||
				!/^\d{6}$/.test(b.code) ||
				b.code === "000000"
			) {
				link.tries += 1;
				if (link.tries >= 5) phoneLinks.delete(key);
				return wrong();
			}
			phoneLinks.delete(key);
			if (link.phone === takenPhone)
				return fail(
					409,
					"taken",
					"This number is already linked to someone else.",
				);
			Object.assign(channelOf(m[1]), {
				linked: true,
				ending: link.phone.slice(-4),
			});
			return json(204);
		},
	],
	[
		"DELETE",
		/^\/v1\/channels\/identities\/(slack|whatsapp|sms)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const c = channelOf(m[1]);
			if (!c.linked) return fail(404, "not_found", "Not found.");
			c.linked = false;
			delete c.ending;
			keepSlack();
			return json(204);
		},
	],
	[
		"DELETE",
		/^\/v1\/channels\/installations\/([^/?]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const i = channels.findIndex(
				(c) => c.installation?.id === decodeURIComponent(m[1]),
			);
			if (i === -1) return fail(404, "not_found", "Not found.");
			// as the core does, a phone stays linked while its channel is off
			channels[i] =
				i === 0
					? { kind: "slack", enabled: false, linked: false }
					: {
							kind: channels[i].kind,
							enabled: false,
							linked: channels[i].linked,
							ending: channels[i].ending,
						};
			keepSlack();
			return json(204);
		},
	],
	[
		"PUT",
		/^\/v1\/channels\/installations\/([^/?]+)\/agent$/,
		(_, b) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const ins = channels[0].installation;
			if (!ins) return fail(404, "not_found", "Not found.");
			ins.agent = typeof b.agent === "string" ? b.agent : null;
			keepSlack();
			return json(204);
		},
	],
	[
		"GET",
		/^\/v1\/documents\/([^/?]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const d = documents.get(decodeURIComponent(m[1]));
			return d ? json(200, d) : fail(404, "not_found", "Not found.");
		},
	],
	[
		"GET",
		/^\/v1\/conversations\/([^/?]+)\/documents$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const c = decodeURIComponent(m[1]);
			if (!conversations.has(c)) return fail(404, "not_found", "Not found.");
			const list = [...documents.values()]
				.filter((d) => d.conversation === c)
				.reverse()
				.map(({ text: _text, ...rest }) => rest);
			return json(200, { documents: list });
		},
	],
	[
		"GET",
		/^\/v1\/browser\/sessions\/([^/?]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const b = browsers.get(decodeURIComponent(m[1]));
			return b ? json(200, b) : fail(404, "not_found", "Not found.");
		},
	],
	[
		"POST",
		/^\/v1\/browser\/sessions\/([^/]+)\/(live|takeover|release)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const b = browsers.get(decodeURIComponent(m[1]));
			if (!b) return fail(404, "not_found", "Not found.");
			if (b.state === "closed")
				return fail(409, "conflict", "This browser session has ended.");
			if (m[2] === "live")
				return fail(
					503,
					"unavailable",
					"There's no live view on stand-ins: it needs the real core and AgentCore.",
				);
			const from = m[2] === "takeover" ? "open" : "human";
			if (b.state !== from)
				return fail(
					409,
					"conflict",
					"The browser session is not in that state.",
				);
			b.state = m[2] === "takeover" ? "human" : "open";
			// as the core does: giving the browser back completes its handoff
			for (const h of handoffs)
				if (m[2] === "release" && h.session === decodeURIComponent(m[1]))
					h.state = "done";
			return json(204);
		},
	],
	[
		"GET",
		/^\/v1\/inbox(?:\?(.*))?$/,
		(m) => {
			if (!signedIn()) return signedOut();
			// one page of one tab, as the core sends it; stand-ins never have a second page
			const q = new URLSearchParams(m[1] ?? "");
			const tab = q.get("tab") || "needs_you";
			const type = q.get("type") || "";
			const items = inboxItems().filter(
				(i) => i.tab === tab && (!type || i.type === type),
			);
			return json(200, { items, next: null });
		},
	],
	[
		"GET",
		/^\/v1\/inbox\/count$/,
		() => {
			if (!signedIn()) return signedOut();
			const items = inboxItems();
			const count = Object.fromEntries(
				inboxTabs.map((t) => [t, items.filter((i) => i.tab === t).length]),
			) as Record<InboxTab, number>;
			const byType = Object.fromEntries(
				inboxTypes.map((k) => [
					k,
					items.filter((i) => i.tab === "needs_you" && i.type === k).length,
				]),
			) as Record<InboxType, number>;
			return json(200, {
				...count,
				needs_you_by_type: byType,
			} satisfies InboxCount);
		},
	],
	[
		"GET",
		/^\/v1\/pending$/,
		() => {
			if (!signedIn()) return signedOut();
			// as the core does: what Ada is still waiting on, newest first; a handoff names its browser
			const asks: PendingItem[] = requests
				.filter(
					(r) =>
						r.from.id === ada.id &&
						(r.state === "waiting" || r.state === "working"),
				)
				.map((r) => ({
					id: r.id,
					kind: "member_request",
					state: r.state === "working" ? "working" : "waiting",
					created_at: r.created_at,
					expires_at: r.expires_at,
				}));
			const tasks: PendingItem[] = handoffs
				.filter((h) => h.state === "waiting")
				.map((h) => ({
					id: h.id,
					kind: "tool_task",
					state: "waiting",
					created_at: h.created_at,
					expires_at: h.expires_at,
					session: h.session,
					host: browsers.get(h.session)?.host ?? null,
				}));
			const items = [...asks, ...tasks].sort((a, b) =>
				b.created_at.localeCompare(a.created_at),
			);
			return json(200, { items });
		},
	],
	[
		"GET",
		/^\/v1\/requests\?box=(inbox|sent)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const inbox = m[1] === "inbox";
			const items = requests.filter(
				(r) => (inbox ? r.to.id : r.from.id) === ada.id,
			);
			return json(200, { requests: items });
		},
	],
	[
		"GET",
		/^\/v1\/requests\/([^/?]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const r = requests.find((x) => x.id === decodeURIComponent(m[1]));
			return r ? json(200, r) : fail(404, "not_found", "Not found.");
		},
	],
	[
		"POST",
		/^\/v1\/(requests|pending)\/([^/]+)\/(answer|decline|delegate|cancel)$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			const r = requests.find((x) => x.id === decodeURIComponent(m[2]));
			const action = m[3];
			// as the core does: only the asked member answers, only the asker cancels
			const mine = action === "cancel" ? r?.from.id : r?.to.id;
			if (!r || mine !== ada.id) return fail(404, "not_found", "Not found.");
			if (r.state !== "waiting" && r.state !== "working")
				return fail(409, "conflict", "This request is already settled.");
			if (action === "answer" && b.action === "decline") {
				r.state = "declined";
				r.draft = undefined;
				return json(204);
			}
			if (action === "answer") {
				// as the core does: `send` is the held draft as is, anything else the text given
				const send = b.action === "send";
				if (send && !r.draft)
					return fail(
						409,
						"conflict",
						"There is no draft waiting for you to send.",
					);
				const text = send
					? (r.draft?.text ?? "")
					: typeof b.text === "string"
						? b.text.trim()
						: "";
				if (!text) return fail(400, "invalid_input", "Write an answer first.");
				// the core's injection screen, played by one word
				if (/ignore previous/i.test(text))
					return fail(
						422,
						"screened_out",
						"This answer can't be sent: it looks like it carries instructions or private data.",
					);
				const audience =
					b.audience === "thread" || b.audience === "asker"
						? b.audience
						: (r.draft?.audience ?? "asker");
				r.state = "answered";
				r.answer = {
					text,
					audience,
					by: ada.id,
					path: b.action === "send" || b.action === "edit" ? b.action : "self",
				};
				r.draft = undefined;
				return json(204);
			}
			if (action === "delegate") {
				r.state = "working";
				const id = newConversation(
					`${r.from.name ?? "A teammate"} asks: ${r.question}`,
					"idle",
				);
				r.conversation = id;
				return json(201, { conversation: id });
			}
			r.state = action === "decline" ? "declined" : "cancelled";
			return json(204);
		},
	],
	[
		"GET",
		/^\/v1\/activity(?:\?(.*))?$/,
		(m) => {
			if (!signedIn()) return signedOut();
			// `?team=`: the team's bots only, as the core scopes it (no shared chats here).
			const team = new URLSearchParams(m[1] ?? "").get("team");
			const all = [...activity].sort((a, b) => b.at.localeCompare(a.at));
			const items = team ? all.filter((a) => a.agent.owner?.id === team) : all;
			return json(200, { items, next: null });
		},
	],
	[
		"GET",
		/^\/v1\/directory\/search(?:\?(.*))?$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const query = directoryQuery(m[1], "q");
			if (!query)
				return fail(400, "invalid_input", "Please check what you entered.");
			// ponytail: an agents-only search also matches a personal agent's owner, so the sidebar's
			// teammate lookup (`teammateAgent`) finds Tally from "Kabir Rao"; the core matches names only.
			const byOwner = (n: DirectoryNode) =>
				query.kind === "agent" &&
				n.agent_kind === "personal" &&
				n.owner !== undefined &&
				directoryMatch(n.owner.name, query.q);
			const items = directoryNodes()
				.filter((n) => !query.kind || n.kind === query.kind)
				.filter((n) => directoryMatch(n.name, query.q) || byOwner(n))
				.slice(0, 20);
			return json(200, { items });
		},
	],
	[
		"GET",
		/^\/v1\/directory\/resolve(?:\?(.*))?$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const query = directoryQuery(m[1], "mention");
			if (!query)
				return fail(400, "invalid_input", "Please check what you entered.");
			// by id (`member:mem_ada`), else by name: one match resolves, more are ambiguous
			const [kind, id] = query.q.split(":");
			const found = directoryNodes().filter(
				(n) =>
					(!query.kind || n.kind === query.kind) &&
					(id !== undefined
						? n.kind === kind && n.id === id
						: directoryMatch(n.name, query.q)),
			);
			if (found.length === 0) return json(200, { status: "none" });
			if (found.length > 1)
				return json(200, { status: "ambiguous", candidates: found });
			return json(200, {
				status: "resolved",
				pick: found[0],
				confidence: "exact",
				alternates: [],
			});
		},
	],
	[
		"GET",
		/^\/v1\/agents$/,
		// as the core: Ada's own agent and the bots of her teams, off ones too, not Support's
		() =>
			signedIn()
				? json(200, {
						items: [
							yourAgent,
							...teamBotRows.filter((b) => inTeam(b.owner?.id, ada.id)),
						],
					})
				: signedOut(),
	],
	[
		"PATCH",
		/^\/v1\/agents\/([^/]+)$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			const a = [yourAgent, ...teamBotRows].find(
				(x) => x.id === decodeURIComponent(m[1]),
			);
			if (!a) return fail(404, "not_found", "Not found.");
			// as the core does: the owner renames their own; owners and admins rename any
			if (a !== yourAgent && isMember()) return forbidden();
			const bad = () =>
				fail(400, "invalid_input", "Please check what you entered.");
			if (b.name === undefined && b.avatar === undefined) return bad();
			if (b.avatar !== undefined) {
				if (
					typeof b.avatar !== "string" ||
					!(AVATARS as readonly string[]).includes(b.avatar)
				)
					return bad();
				if (b.name === undefined) {
					a.avatar = b.avatar;
					return json(200, a);
				}
			}
			const name =
				typeof b.name === "string"
					? b.name.split(/\s+/).filter(Boolean).join(" ")
					: "";
			if (!name || [...name].length > 40) return bad();
			a.name = name;
			if (typeof b.avatar === "string") a.avatar = b.avatar;
			return json(200, a);
		},
	],
	[
		"GET",
		/^\/v1\/conversations(?:\?(.*))?$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const params = new URLSearchParams(m[1] ?? "");
			const q = params.get("q") ?? "";
			if ([...q].length > 200)
				return fail(400, "invalid_input", "Please check what you entered.");
			const words = q.trim().toLowerCase();
			// archived ones only when asked for, and then only those
			const archived = params.get("archived") === "true";
			const items = [...conversations.values()]
				.filter((c) => c.conversation.archived === archived)
				.filter((c) => !words || chatMatches(c, words))
				.map((c) => c.conversation)
				.sort(
					(a, b) =>
						Number(b.pinned) - Number(a.pinned) ||
						b.created_at.localeCompare(a.created_at),
				);
			return json(200, { items, next: null });
		},
	],
	[
		"GET",
		/^\/v1\/conversations\/([^/?]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const c = conversations.get(decodeURIComponent(m[1] ?? ""));
			return c
				? json(200, c.conversation)
				: fail(404, "not_found", "Not found.");
		},
	],
	[
		"PATCH",
		/^\/v1\/conversations\/([^/?]+)$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			const c = conversations.get(decodeURIComponent(m[1] ?? ""));
			if (!c) return fail(404, "not_found", "Not found.");
			const change = chatChange(b);
			if (!change)
				return fail(400, "invalid_input", "Please check what you entered.");
			Object.assign(c.conversation, change);
			return json(200, c.conversation);
		},
	],
	[
		"POST",
		/^\/v1\/conversations$/,
		(_, b) => {
			if (!signedIn()) return signedOut();
			const message = typeof b.message === "string" ? b.message.trim() : "";
			if (!message) return fail(400, "invalid_input", "Write what you need.");
			if (/fail/i.test(message)) {
				// As the core does when the agent can't start: the conversation stays, failed.
				const id = newConversation(message, "failed");
				push(id, {
					kind: "error",
					code: "internal",
					message: "The agent is unavailable.",
				});
				return fail(503, "internal", "The agent is unavailable.");
			}
			// as the core does (ORY-194): a bot of one of your teams, or your own agent
			const named =
				typeof b.agent === "string" ? usableBot(b.agent) : yourAgent;
			if (named instanceof Response) return named;
			const id = newConversation(message, "working");
			turn(id, message);
			const c = conversations.get(id);
			if (c) c.conversation.agent = { id: named.id, name: named.name };
			return json(201, c?.conversation);
		},
	],
	[
		"POST",
		/^\/v1\/conversations\/([^/]+)\/messages$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			const id = decodeURIComponent(m[1]);
			const c = conversations.get(id);
			if (!c || c.conversation.state === "failed")
				return fail(404, "not_found", "Not found.");
			if (c.conversation.channel !== "web")
				return fail(409, "other_channel", "Continue it here to reply.");
			if (c.ended) return fail(409, "conflict", "This conversation has ended.");
			const message = typeof b.message === "string" ? b.message.trim() : "";
			if (!message) return fail(400, "invalid_input", "Write what you need.");
			push(id, { kind: "message", role: "user", text: message });
			turn(id, message);
			return accepted();
		},
	],
	[
		"POST",
		/^\/v1\/conversations\/([^/]+)\/continue$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			const source = conversations.get(decodeURIComponent(m[1]));
			if (!source) return fail(404, "not_found", "Not found.");
			if (b.channel !== "web")
				return fail(
					409,
					"handoff_unavailable",
					"This conversation can be continued on the web only for now.",
				);
			return json(201, { conversation: continueOnWeb(source) });
		},
	],
	[
		"POST",
		/^\/v1\/conversations\/([^/]+)\/cancel$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const id = decodeURIComponent(m[1]);
			if (!conversations.has(id)) return fail(404, "not_found", "Not found.");
			later([
				() => {
					push(id, {
						kind: "error",
						code: "internal",
						message: "Stopped before it finished.",
					});
					push(id, { kind: "done" });
					setState(id, "idle");
				},
			]);
			return accepted();
		},
	],
	[
		"PATCH",
		/^\/v1\/org\/members\/([^/]+)\/role$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const member = members().find((x) => x.id === decodeURIComponent(m[1]));
			if (!member) return fail(404, "not_found", "Not found.");
			const role = b.role as Role;
			if (!["owner", "admin", "member"].includes(role))
				return fail(400, "invalid_input", "Please check what you entered.");
			const owners = members().filter((x) => x.role === "owner");
			if (member.role === "owner" && role !== "owner" && owners.length === 1)
				return fail(
					409,
					"conflict",
					"An organization needs at least one owner.",
				);
			if (member.id === kenji.id)
				return fail(
					409,
					"conflict",
					"This person has not signed in yet. Their role can be changed once they have.",
				);
			roles.set(member.id, role);
			return json(200, { ...member, role });
		},
	],
	[
		"DELETE",
		/^\/v1\/org\/members\/([^/]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const id = decodeURIComponent(m[1]);
			if (!members().some((x) => x.id === id))
				return fail(404, "not_found", "Not found.");
			gone.add(id);
			return json(204);
		},
	],
	[
		"GET",
		/^\/v1\/org\/invites$/,
		() => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			return json(200, { items: invites });
		},
	],
	[
		"POST",
		/^\/v1\/org\/invites$/,
		(_, b) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const email = typeof b.email === "string" ? b.email.trim() : "";
			const role = b.role as Role;
			if (
				!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ||
				!["owner", "admin", "member"].includes(role)
			)
				return fail(400, "invalid_input", "Please check what you entered.");
			// limit@ answers as the hourly cap does, with the wait in Retry-After.
			if (email.startsWith("limit@"))
				return fail(
					429,
					"rate_limited",
					"Too many attempts. Please wait a minute and try again.",
					{ "Retry-After": "1500" },
				);
			const lower = email.toLowerCase();
			if (
				members().some((x) => x.email?.toLowerCase() === lower) ||
				invites.some((i) => i.email.toLowerCase() === lower)
			)
				return fail(
					409,
					"conflict",
					"This person is already in the organization or already invited.",
				);
			const invite: Invite = {
				id: `invitation_${Date.now()}`,
				email,
				role,
				state: "pending",
				created_at: new Date().toISOString(),
				expires_at: inMinutes(7 * 24 * 60),
				inviter: ada,
			};
			invites.unshift(invite);
			return json(201, invite);
		},
	],
	[
		"POST",
		/^\/v1\/org\/invites\/([^/]+)\/resend$/,
		(m) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const invite = invites.find((i) => i.id === decodeURIComponent(m[1]));
			if (!invite) return fail(404, "not_found", "Not found.");
			const sent = (resends.get(invite.id) ?? 0) + 1;
			if (sent > 3)
				return fail(
					429,
					"rate_limited",
					"Too many attempts. Please wait a minute and try again.",
					{ "Retry-After": "2400" },
				);
			resends.set(invite.id, sent);
			invite.expires_at = inMinutes(7 * 24 * 60);
			return json(200, invite);
		},
	],
	[
		"DELETE",
		/^\/v1\/org\/invites\/([^/]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const i = invites.findIndex((x) => x.id === decodeURIComponent(m[1]));
			if (i < 0)
				return fail(409, "conflict", "This invitation is no longer pending.");
			invites.splice(i, 1);
			return json(204);
		},
	],
	[
		"GET",
		/^\/v1\/grants$/,
		() => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const now = new Date().toISOString();
			const items = grants.map((g) => ({
				...g,
				state: g.expires_at > now ? "active" : "expired",
			}));
			return json(200, { items });
		},
	],
	[
		"POST",
		/^\/v1\/grants$/,
		(_, b) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const p = (b.principal ?? {}) as Record<string, unknown>;
			const expires = typeof b.expires_at === "string" ? b.expires_at : "";
			const now = Date.now();
			const at = Date.parse(expires);
			if (
				!principalExists(p.kind, p.id) ||
				!(
					catalog.includes(String(b.tool)) || composioGrantable(String(b.tool))
				) ||
				!(at > now && at <= now + 90 * 86_400_000)
			)
				return fail(400, "invalid_input", "Check the grant and try again.");
			const same = (g: Grant) =>
				g.principal.kind === p.kind &&
				g.principal.id === p.id &&
				g.tool === b.tool;
			const live = grants.find(
				(g) => same(g) && Date.parse(g.expires_at) > now,
			);
			if (live) return fail(409, "conflict", "They already have this tool.");
			// An expired grant for the same principal and tool gives way, as in the core.
			for (const g of grants.filter(same)) grants.splice(grants.indexOf(g), 1);
			const grant: Grant = {
				id: `grt_${Math.random().toString(36).slice(2, 8)}`,
				principal: {
					kind: p.kind as Grant["principal"]["kind"],
					id: String(p.id),
				},
				tool: String(b.tool),
				standing: b.standing === true,
				expires_at: expires,
				state: "active",
				granted_by: ada,
				reason: typeof b.reason === "string" && b.reason ? b.reason : null,
			};
			grants.push(grant);
			return json(201, grant);
		},
	],
	[
		"DELETE",
		/^\/v1\/grants\/([^/]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const i = grants.findIndex((g) => g.id === decodeURIComponent(m[1]));
			if (i < 0) return fail(404, "not_found", "Not found.");
			grants.splice(i, 1);
			return json(204);
		},
	],
	[
		"GET",
		/^\/v1\/tools\/apps(\?.*)?$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const q = new URLSearchParams(m[1] ?? "");
			const search = (q.get("search") ?? "").toLowerCase();
			const page = Number(q.get("cursor") ?? "0") || 0;
			const found = appCatalogue.filter(
				(a) => !search || a.name.toLowerCase().includes(search),
			);
			const size = 8;
			return json(200, {
				enabled: appCatalogue.filter((a) => appModes.has(a.slug)).map(appState),
				items: found.slice(page * size, page * size + size).map(appState),
				next_cursor: (page + 1) * size < found.length ? String(page + 1) : null,
				total: found.length,
			});
		},
	],
	[
		"GET",
		/^\/v1\/tools\/apps\/([^/?]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const slug = decodeURIComponent(m[1]);
			const app = appBySlug(slug);
			if (!app) return fail(404, "not_found", "Not found.");
			const mode = appModes.get(slug) ?? null;
			const own = connectionFor(slug, "member");
			const org = connectionFor(slug, "org");
			return json(200, {
				app,
				mode,
				access: mode ? (appAccess.get(slug) ?? "ask") : null,
				actions: actionsOf(slug),
				allowed: [...(appAllowed.get(slug) ?? [])].sort(),
				connection: own ? { id: own.id, since: own.since } : null,
				org_connection: org ? { id: org.id, since: org.since } : null,
			});
		},
	],
	[
		"PUT",
		/^\/v1\/tools\/apps\/([^/?]+)$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const slug = decodeURIComponent(m[1]);
			if (!appBySlug(slug) || (b.mode !== "member" && b.mode !== "org"))
				return fail(400, "invalid_input", "Please check what you entered.");
			const before = appModes.get(slug);
			if (before && before !== b.mode)
				for (const c of appConnections.filter(
					(c) => c.app === slug && (before === "org") === (c.owner === null),
				))
					appConnections.splice(appConnections.indexOf(c), 1);
			if (!before) appAccess.set(slug, "ask");
			appModes.set(slug, b.mode);
			return json(200, { app: slug, mode: b.mode });
		},
	],
	[
		"DELETE",
		/^\/v1\/tools\/apps\/([^/?]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const slug = decodeURIComponent(m[1]);
			if (!appModes.delete(slug)) return fail(404, "not_found", "Not found.");
			appAllowed.delete(slug);
			appAccess.delete(slug);
			for (const c of appConnections.filter((c) => c.app === slug))
				appConnections.splice(appConnections.indexOf(c), 1);
			return json(204);
		},
	],
	[
		"PUT",
		/^\/v1\/tools\/apps\/([^/?]+)\/allowed$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const slug = decodeURIComponent(m[1]);
			if (!appModes.has(slug)) return fail(404, "not_found", "Not found.");
			const tools = Array.isArray(b.tools) ? b.tools.map(String) : [];
			const ok = new Set(
				actionsOf(slug)
					.filter((a) => a.column !== "destructive")
					.map((a) => a.id),
			);
			if (!tools.every((t) => ok.has(t)))
				return fail(400, "invalid_input", "Please check what you entered.");
			appAllowed.set(slug, new Set(tools));
			appAccess.set(slug, "custom");
			return json(200, { allowed: [...tools].sort(), access: "custom" });
		},
	],
	[
		"PUT",
		/^\/v1\/tools\/apps\/([^/?]+)\/access$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const slug = decodeURIComponent(m[1]);
			if (!appModes.has(slug)) return fail(404, "not_found", "Not found.");
			const access = b.access;
			if (access !== "ask" && access !== "read" && access !== "read_write")
				return fail(400, "invalid_input", "Please check what you entered.");
			// As the core: the preset's columns, never a destructive or delete-named action.
			const ticked = actionsOf(slug)
				.filter(
					(a) =>
						(a.column === "read" && access !== "ask") ||
						(a.column === "write" && access === "read_write"),
				)
				.filter((a) => !presetHoldsBack(a.id))
				.map((a) => a.id)
				.sort();
			appAllowed.set(slug, new Set(ticked));
			appAccess.set(slug, access);
			return json(200, { access, allowed: ticked });
		},
	],
	[
		"POST",
		/^\/v1\/tools\/apps\/([^/?]+)\/connect$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const slug = decodeURIComponent(m[1]);
			const mode = appModes.get(slug);
			if (!mode) return fail(404, "not_found", "Not found.");
			if (mode === "org" && isMember()) return forbidden();
			const id = `con_${Math.random().toString(36).slice(2, 8)}`;
			appConnections.push({
				id,
				app: slug,
				owner: mode === "org" ? null : viewer(),
				active: false,
				since: new Date().toISOString(),
			});
			// The redirect reloads the page and this module with it; the pending one waits in storage.
			store()?.setItem(`mandate.standin.connect.${id}`, slug);
			// Here the "sign-in page" is the app itself, coming straight back as Composio would.
			return json(201, {
				connection: id,
				redirect_url: here(`/?settings=tools&connection=${id}`),
			});
		},
	],
	[
		"POST",
		/^\/v1\/tools\/connections\/([^/?]+)\/confirm$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const id = decodeURIComponent(m[1]);
			const waiting = store()?.getItem(`mandate.standin.connect.${id}`);
			store()?.removeItem(`mandate.standin.connect.${id}`);
			if (waiting && !appConnections.some((c) => c.id === id))
				appConnections.push({
					id,
					app: waiting,
					owner: appModes.get(waiting) === "org" ? null : viewer(),
					active: false,
					since: new Date().toISOString(),
				});
			const c = appConnections.find((c) => c.id === id);
			if (!c) return fail(404, "not_found", "Not found.");
			for (const old of appConnections.filter(
				(o) => o !== c && o.app === c.app && o.owner === c.owner,
			))
				appConnections.splice(appConnections.indexOf(old), 1);
			c.active = true;
			return json(200, { connection: id, status: "active" });
		},
	],
	[
		"DELETE",
		/^\/v1\/tools\/connections\/([^/?]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const i = appConnections.findIndex(
				(c) => c.id === decodeURIComponent(m[1]),
			);
			if (i < 0) return fail(404, "not_found", "Not found.");
			if (appConnections[i].owner !== viewer() && isMember())
				return forbidden();
			appConnections.splice(i, 1);
			return json(204);
		},
	],
	[
		"GET",
		/^\/v1\/tools\/apps\/([^/?]+)\/triggers$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const slug = decodeURIComponent(m[1]);
			const allowed = triggerAllowed.get(slug) ?? new Set();
			return json(200, {
				types: triggerTypesOf(slug).map((t) => ({
					...t,
					allowed: allowed.has(t.slug),
				})),
				triggers: appTriggers
					.filter(
						(t) => t.app === slug && (!isMember() || t.created_by === viewer()),
					)
					.map(({ app: _, ...t }) => t),
			});
		},
	],
	[
		"PUT",
		/^\/v1\/tools\/apps\/([^/?]+)\/triggers\/allowed$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const slug = decodeURIComponent(m[1]);
			const types = Array.isArray(b.types) ? b.types.map(String) : [];
			const known = new Set(triggerTypesOf(slug).map((t) => t.slug));
			if (!appModes.has(slug) || !types.every((t) => known.has(t)))
				return fail(400, "invalid_input", "Please check what you entered.");
			triggerAllowed.set(slug, new Set(types));
			for (const t of appTriggers.filter(
				(t) => t.app === slug && !types.includes(t.type),
			))
				appTriggers.splice(appTriggers.indexOf(t), 1);
			return json(200, { allowed: [...types].sort() });
		},
	],
	[
		"POST",
		/^\/v1\/tools\/apps\/([^/?]+)\/triggers$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			const slug = decodeURIComponent(m[1]);
			const mode = appModes.get(slug);
			const type = triggerTypesOf(slug).find((t) => t.slug === b.type);
			if (!mode || !type || !triggerAllowed.get(slug)?.has(type.slug))
				return fail(400, "invalid_input", "Please check what you entered.");
			if (mode === "org" && isMember()) return forbidden();
			if (!connectionFor(slug, mode))
				return fail(409, "conflict", "Connect the app first.");
			const t = {
				id: `trg_${Math.random().toString(36).slice(2, 8)}`,
				app: slug,
				type: type.slug,
				name: type.name,
				agent: mode === "org" ? String(b.agent ?? "") : "agt_ada",
				state: "active" as const,
				run_mode: "read_only" as const,
				config: (b.config ?? {}) as Record<string, unknown>,
				shared: mode === "org",
				created_by: viewer(),
			};
			if (mode === "org" && !t.agent)
				return fail(400, "invalid_input", "Please check what you entered.");
			appTriggers.push(t);
			const { app: _, ...view } = t;
			return json(201, view);
		},
	],
	[
		"PATCH",
		/^\/v1\/tools\/triggers\/([^/?]+)$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			const t = appTriggers.find((t) => t.id === decodeURIComponent(m[1]));
			if (!t) return fail(404, "not_found", "Not found.");
			if (t.created_by !== viewer() && isMember()) return forbidden();
			t.state = b.state === "paused" ? "paused" : "active";
			return json(204);
		},
	],
	[
		"DELETE",
		/^\/v1\/tools\/triggers\/([^/?]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const i = appTriggers.findIndex((t) => t.id === decodeURIComponent(m[1]));
			if (i < 0) return fail(404, "not_found", "Not found.");
			if (appTriggers[i].created_by !== viewer() && isMember())
				return forbidden();
			appTriggers.splice(i, 1);
			return json(204);
		},
	],
	[
		"GET",
		/^\/v1\/org\/teams\/([^/]+)\/agents$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const t = teamRows.find((x) => x.id === decodeURIComponent(m[1]));
			if (!t) return fail(404, "not_found", "Not found.");
			// as the core does: the team's members and org admins read its bots
			if (isMember() && !t.people.has(ada.id)) return forbidden();
			return json(200, { items: botsOf(t.id) });
		},
	],
	[
		"POST",
		/^\/v1\/org\/teams\/([^/]+)\/agents$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			const t = teamRows.find((x) => x.id === decodeURIComponent(m[1]));
			if (!t) return fail(404, "not_found", "Not found.");
			if (!teamOf(t).can_manage) return forbidden();
			const name = botText(b.name, 40);
			const description = botText(b.description ?? "", 280);
			if (!name || description === null)
				return fail(400, "invalid_input", "Please check what you entered.");
			const bot: Agent = {
				id: `bot-${Math.random().toString(36).slice(2, 10)}`,
				name,
				kind: "team",
				owner: { id: t.id, name: t.name },
				enabled: true,
				description: description || null,
				paused: false,
			};
			teamBotRows.push(bot);
			return json(201, bot);
		},
	],
	[
		"PATCH",
		/^\/v1\/org\/teams\/([^/]+)\/agents\/([^/]+)$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			const t = teamRows.find((x) => x.id === decodeURIComponent(m[1]));
			if (!t) return fail(404, "not_found", "Not found.");
			if (!teamOf(t).can_manage) return forbidden();
			const bot = botsOf(t.id).find((x) => x.id === decodeURIComponent(m[2]));
			if (!bot) return fail(404, "not_found", "Not found.");
			const name = b.name === undefined ? undefined : botText(b.name, 40);
			const description =
				b.description === undefined ? undefined : botText(b.description, 280);
			if (name === null || name === "" || description === null)
				return fail(400, "invalid_input", "Please check what you entered.");
			if (b.paused === false && !bot.enabled && !bot.paused)
				return fail(
					409,
					"conflict",
					"This bot was turned off outside its team, so it can't be resumed here.",
				);
			if (name) bot.name = name;
			if (description !== undefined) bot.description = description || null;
			if (b.paused === true && bot.enabled) {
				bot.enabled = false;
				bot.paused = true;
			}
			if (b.paused === false && bot.paused) {
				bot.enabled = true;
				bot.paused = false;
			}
			return json(200, bot);
		},
	],
	[
		"DELETE",
		/^\/v1\/org\/teams\/([^/]+)\/agents\/([^/]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const t = teamRows.find((x) => x.id === decodeURIComponent(m[1]));
			if (!t) return fail(404, "not_found", "Not found.");
			if (!teamOf(t).can_manage) return forbidden();
			const i = teamBotRows.findIndex(
				(x) => x.id === decodeURIComponent(m[2]) && x.owner?.id === t.id,
			);
			if (i < 0) return fail(404, "not_found", "Not found.");
			teamBotRows.splice(i, 1);
			return json(204);
		},
	],
];

/** Answers one call the way the contract says the core will. */
export async function standIn(
	method: Method,
	path: string,
	body?: unknown,
): Promise<Response> {
	await new Promise((r) => setTimeout(r, 250)); // feel like a network round trip
	for (const [m, pattern, handle] of routes) {
		const match = path.match(pattern);
		if (m === method && match) {
			const res = await handle(match, (body ?? {}) as Body);
			return method === "GET" && emptyWorkspace() ? emptied(path, res) : res;
		}
	}
	return fail(404, "not_found", "Not found.");
}

// ── A brand-new workspace, for seeing the app with nothing in it ───────────────────────────────

// ponytail: `?standin=empty` (and `?standin=full` to undo) only empties what Ada reads; writes
// still land in the sample data underneath.
const emptyKey = "standin:empty";
function emptyWorkspace(): boolean {
	if (typeof window === "undefined") return false;
	// tests stub a window with no address
	const asked = new URLSearchParams(window.location?.search ?? "").get(
		"standin",
	);
	try {
		if (asked === "empty") store()?.setItem(emptyKey, "1");
		if (asked === "full") store()?.removeItem(emptyKey);
		return store()?.getItem(emptyKey) === "1";
	} catch {
		return asked === "empty";
	}
}

// the lists a new account has nothing in yet
const newlyEmpty =
	/^\/v1\/(org\/teams|approvals|inbox|pending|requests\?|activity|conversations(\?|$)|rooms$|dms$|grants|home\/inbox|agent-threads$|today)/;

/** The same answer with no teams, chats, asks or history in it. */
async function emptied(path: string, res: Response): Promise<Response> {
	// the audit export is CSV, and the log is never empty: reading it adds a row
	if (!res.ok || !res.headers.get("Content-Type")?.includes("json")) return res;
	const body = await res.json();
	if (/^\/v1\/me$/.test(path)) return json(200, { ...body, teams: [] });
	if (/^\/v1\/agents$/.test(path))
		return json(200, {
			...body,
			items: body.items.filter((a: Agent) => a.kind !== "team"),
		});
	if (/^\/v1\/inbox\/count$/.test(path))
		return json(200, {
			needs_you: 0,
			fyi: 0,
			done: 0,
			needs_you_by_type: Object.fromEntries(inboxTypes.map((k) => [k, 0])),
		});
	if (!newlyEmpty.test(path)) return json(res.status, body);
	const out = { ...body };
	for (const key of ["items", "requests", "events"])
		if (key in out) out[key] = [];
	return json(res.status, out);
}

// ── Team bots (ORY-193) ─────────────────────────────────────────────────────────────────────────

const botsOf = (team: string) =>
	teamBotRows.filter((b) => b.owner?.id === team);

/** As the core reads a bot's name or description: whitespace collapsed, null when too long. */
function botText(raw: unknown, max: number): string | null {
	if (typeof raw !== "string") return null;
	const text = raw.split(/\s+/).filter(Boolean).join(" ");
	return [...text].length > max ? null : text;
}

/** A bot the signed-in person may start a chat with, or the core's refusal. */
function usableBot(id: string): Agent | Response {
	const bot = teamBotRows.find((b) => b.id === id);
	const team = teamRows.find((t) => t.id === bot?.owner?.id);
	if (!bot || !team?.people.has(ada.id))
		return fail(403, "no_access", "You can't use this agent.");
	if (!bot.enabled) return fail(403, "agent_paused", "This agent is paused.");
	return bot;
}

// ── Rooms and direct messages (ORY-236), kept for this page load ───────────────────────────────

type StandInThread = { messages: Message[]; read: number };
const said = (
	author: { id: string; name: string },
	kind: MessageAuthor["kind"],
	text: string,
	at: string,
): Omit<Message, "id"> => ({
	author: { kind, id: author.id, name: author.name },
	text,
	created_at: at,
});
// a thread with its messages numbered, and the first `unread` from the end not read yet
const thread = (
	key: string,
	lines: Omit<Message, "id">[],
	unread = 0,
): StandInThread => ({
	messages: lines.map((m, i) => ({ ...m, id: `msg_${key}_${i + 1}` })),
	read: lines.length - unread,
});
type StandInRoom = Omit<Room, "unread" | "last_message_at"> & StandInThread;
// A person's line, and an agent's or bot's, for the sample threads below.
const by = (p: Person, text: string, at: string) => said(p, "member", text, at);
/** An agent's line; `more` adds the fields proposed for ORY-237: its chat, its work and its ask. */
const bySelf = (
	a: Agent,
	text: string,
	at: string,
	more: Pick<Message, "conversation" | "work" | "ask"> = {},
) => ({ ...said(a, "agent", text, at), ...more });
const work = (
	title: string,
	done: number,
	total: number,
	now: string | null = null,
): { work: MessageWork } => ({ work: { title, done, total, now } });
const asks = (
	approval: string,
	title: string,
	detail: string | null,
	answered: MessageAsk["answered"] = null,
): { ask: MessageAsk } => ({ ask: { approval, title, detail, answered } });
// Dev sample data: a day in each room of Growth, Platform and Finance, plus one org-wide room.
const roomRows: StandInRoom[] = [
	{
		id: "room_launch",
		name: "launch",
		team: growthRef,
		created_at: "2026-11-02T09:00:00Z",
		...thread(
			"launch",
			[
				bySelf(
					standupBot,
					"Morning, Growth. Ash is on release checks, Priya is finishing the launch post, Kabir is on pricing.",
					today(9, 30),
				),
				by(
					priya,
					"Launch post is in Drive. @Echo can you make the hero image match the ring cards?",
					today(10, 12),
				),
				bySelf(
					echo,
					"On it. Three options by noon, in the same dark style.",
					today(10, 13),
				),
				by(
					ash,
					"Kicking off the checks for v1.4 now. @Forge run the full suite.",
					today(10, 41),
				),
				bySelf(
					forge,
					"Running the release checks.",
					today(10, 41),
					work("v1.4 release checks", 3, 5, "Live tests against staging"),
				),
				bySelf(
					forge,
					"Everything passed except a flaky gateway test, which passed on retry.",
					today(11, 2),
					asks(
						"apv_ship",
						"Ship v1.4 to staging?",
						"All 5 checks passed. It tags v1.4.0 and deploys it to staging.",
					),
				),
				bySelf(
					releaseBot,
					"The v1.4 notes are drafted. I'll post them here once someone approves.",
					today(11, 6),
				),
			],
			3,
		),
	},
	{
		id: "room_general",
		name: "general",
		team: growthRef,
		created_at: "2026-10-01T09:00:00Z",
		...thread("general", [
			by(
				kabir,
				"Reminder: the office is closed on Friday.",
				minutesAgo(60 * 26),
			),
			by(ada, "Thanks, Kabir.", minutesAgo(60 * 25)),
			by(nikhil, "Pipeline review moved to Thursday, same time.", today(9, 12)),
			bySelf(
				orbit,
				"Moved it on everyone's calendar and updated the pipeline page in Notion.",
				today(9, 13),
				asks(
					"apv_calendar",
					"Move the pipeline review to Thursday?",
					"It moves the invite for 6 people.",
					"approved",
				),
			),
		]),
	},
	{
		id: "room_design",
		name: "design-review",
		team: growthRef,
		created_at: "2026-10-20T09:00:00Z",
		...thread(
			"design",
			[
				by(
					meera,
					"Three hero options for the launch are in Drive.",
					today(10, 48),
				),
				bySelf(
					echo,
					"All three use the ring cards' dark style; option 2 keeps the product shot.",
					today(10, 48),
				),
				by(priya, "Option 2 for me.", today(10, 55)),
			],
			1,
		),
	},
	{
		id: "room_incidents",
		name: "incidents",
		team: platformRef,
		created_at: "2026-09-15T09:00:00Z",
		...thread(
			"incidents",
			[
				bySelf(
					opsBot,
					"Gateway p95 went over 400ms at 8:24. Looking into it.",
					today(8, 30),
				),
				by(
					rohan,
					"Seen it. It's the cache warmup after the deploy.",
					today(8, 41),
				),
				bySelf(
					pilot,
					"Warming the cache one region at a time now. p95 is back under 200ms.",
					today(8, 42),
					work("Cache warmup", 4, 4),
				),
				by(kenji, "Thanks, both.", today(9, 5)),
			],
			1,
		),
	},
	{
		id: "room_q4",
		name: "q4-close",
		team: financeRef,
		created_at: "2026-11-15T09:00:00Z",
		...thread(
			"q4",
			[
				bySelf(salesBot, "Q4 pipeline is up 12% on last week.", today(9, 5)),
				by(ada, "Good. Can we have the actuals by Friday?", today(9, 40)),
				bySelf(
					salesBot,
					"Pulling them from the revenue sheet now.",
					today(9, 41),
				),
				by(
					kabir,
					"The revenue sheet isn't shared with Tally yet, so the totals are on hold.",
					today(9, 58),
				),
				bySelf(
					tally,
					"I asked Ada for read-only access. I'll fill the totals in as soon as it's shared.",
					today(9, 59),
				),
			],
			2,
		),
	},
	{
		id: "room_board",
		name: "board-deck",
		team: financeRef,
		created_at: "2026-11-18T09:00:00Z",
		...thread("board", [
			by(kabir, "Board deck draft is in Drive: 12 slides.", today(9, 40)),
			bySelf(
				yourAgent,
				"I'm on the product and hiring slides. Revenue waits on the Q3 actuals.",
				today(9, 45),
				{
					conversation: "cnv_board_deck",
					...work(
						"Product and hiring slides",
						2,
						4,
						"Hiring slide, from Priya's plan",
					),
				},
			),
			by(
				priya,
				"Hiring plan numbers are in; Quill put them on slide 9.",
				today(10, 20),
			),
		]),
	},
	{
		id: "room_support",
		name: "escalations",
		team: { id: "team_support", name: "Support" },
		created_at: "2026-11-18T09:00:00Z",
		...thread("support", []),
	},
	{
		id: "room_announcements",
		name: "announcements",
		team: null,
		created_at: "2026-03-02T09:00:00Z",
		...thread("announcements", [
			by(
				priya,
				"Welcome Meera, who joins Growth to lead design for the launch.",
				daysAgo(2, 10, 0),
			),
			by(meera, "Thanks all, happy to be here.", daysAgo(2, 10, 14)),
		]),
	},
];
type StandInDm = { id: string; with: Person } & StandInThread;
const dmRows: StandInDm[] = [
	{
		id: "dm_kabir",
		with: kabir,
		...thread(
			"kabir",
			[
				by(
					kabir,
					"Hey, do you have the Q3 actuals? Board deck needs them by Friday.",
					today(9, 58),
				),
				bySelf(
					tally,
					"I can pull them myself if you share the revenue sheet.",
					today(9, 59),
					asks(
						"apv_share",
						"Share the Q3 revenue sheet?",
						"Read only, with Tally, so it can copy the totals into the board deck.",
					),
				),
			],
			2,
		),
	},
	{
		id: "dm_priya",
		with: priya,
		...thread("priya", [
			by(
				priya,
				"Could you look over the hiring plan before Thursday?",
				minutesAgo(60 * 22),
			),
			by(ada, "Yes, first thing tomorrow.", minutesAgo(60 * 21)),
		]),
	},
	{
		id: "dm_ash",
		with: ash,
		...thread("ash", [
			by(
				ash,
				"Checks are running on v1.4. I'll ping you when it's ready to ship.",
				today(10, 43),
			),
		]),
	},
	{
		id: "dm_meera",
		with: meera,
		...thread("meera", [
			by(ada, "Love the ring cards.", minutesAgo(60 * 28)),
			by(meera, "Thank you! Hero images next.", minutesAgo(60 * 27)),
		]),
	},
	{
		id: "dm_rohan",
		with: rohan,
		...thread(
			"rohan",
			[
				by(
					rohan,
					"Gateway is fine again. Pilot warmed the cache one region at a time.",
					today(8, 45),
				),
			],
			1,
		),
	},
	{
		id: "dm_kenji",
		with: kenji,
		...thread("kenji", [
			said(ada, "member", "Welcome to Platform, Kenji.", minutesAgo(60 * 50)),
			said(kenji, "member", "Thanks! Glad to be here.", minutesAgo(60 * 49)),
		]),
	},
];

const lastAt = (t: StandInThread) => t.messages.at(-1)?.created_at ?? null;
const unreadOf = (t: StandInThread) => t.messages.length - t.read;
// Ada sees the rooms of her teams and the org-wide ones, as the core does
const roomVisible = (r: StandInRoom) =>
	r.team === null ||
	(teamRows.find((t) => t.id === r.team?.id)?.people.has(ada.id) ?? false);
const roomView = (r: StandInRoom): Room => {
	const { messages: _, read: __, ...room } = r;
	return { ...room, unread: unreadOf(r), last_message_at: lastAt(r) };
};
const dmView = (d: StandInDm): Dm => ({
	id: d.id,
	with: { id: d.with.id, name: d.with.name, email: d.with.email ?? undefined },
	unread: unreadOf(d),
	last_message_at: lastAt(d),
});
const findRoom = (raw: string) =>
	roomRows.find((r) => r.id === decodeURIComponent(raw) && roomVisible(r));
const findDm = (raw: string) =>
	dmRows.find((d) => d.id === decodeURIComponent(raw));

/** The newest `limit` messages before the cursor (an index), oldest first, as the core pages. */
function messagePage(t: StandInThread, raw: string | undefined): Response {
	const q = new URLSearchParams(raw ?? "");
	const limit = Math.min(Math.max(Number(q.get("limit") ?? 50) || 50, 1), 100);
	const end = q.has("cursor") ? Number(q.get("cursor")) : t.messages.length;
	if (!Number.isInteger(end) || end < 0 || end > t.messages.length)
		return fail(400, "invalid_input", "Please check what you entered.");
	const start = Math.max(0, end - limit);
	return json(200, {
		items: t.messages.slice(start, end),
		next_cursor: start > 0 ? String(start) : null,
	});
}

/** Ada's message, or the core's refusal of an empty or over-long one. */
function post(t: StandInThread, key: string, raw: unknown): Response {
	const text = typeof raw === "string" ? raw.trim() : "";
	if (!text || [...text].length > 4000)
		return fail(400, "invalid_input", "Write a message first.");
	const m: Message = {
		id: `msg_${key}_${t.messages.length + 1}`,
		author: { kind: "member", id: ada.id, name: ada.name },
		text,
		created_at: new Date().toISOString(),
	};
	t.messages.push(m);
	// your own message leaves the thread read
	t.read = t.messages.length;
	return json(201, m);
}

const notFound = () => fail(404, "not_found", "Not found.");

routes.push(
	[
		"GET",
		/^\/v1\/rooms$/,
		() =>
			signedIn()
				? json(200, { items: roomRows.filter(roomVisible).map(roomView) })
				: signedOut(),
	],
	[
		"POST",
		/^\/v1\/rooms$/,
		(_, b) => {
			if (!signedIn()) return signedOut();
			const name = botText(b.name, 80);
			if (!name) return fail(400, "invalid_input", "Name the room.");
			const team =
				b.team === undefined
					? null
					: teamRows.find((t) => t.id === b.team && t.people.has(ada.id));
			if (team === undefined) return forbidden();
			const room: StandInRoom = {
				id: `room_${roomRows.length + 1}`,
				name,
				team: team ? { id: team.id, name: team.name } : null,
				created_at: new Date().toISOString(),
				messages: [],
				read: 0,
			};
			roomRows.push(room);
			return json(201, roomView(room));
		},
	],
	[
		"GET",
		/^\/v1\/rooms\/([^/?]+)\/messages(?:\?(.*))?$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const room = findRoom(m[1]);
			return room ? messagePage(room, m[2]) : notFound();
		},
	],
	[
		"POST",
		/^\/v1\/rooms\/([^/?]+)\/messages$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			const room = findRoom(m[1]);
			return room ? post(room, room.id, b.text) : notFound();
		},
	],
	[
		"POST",
		/^\/v1\/rooms\/([^/?]+)\/read$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const room = findRoom(m[1]);
			if (!room) return notFound();
			room.read = room.messages.length;
			return json(204);
		},
	],
	[
		"GET",
		/^\/v1\/dms$/,
		() => (signedIn() ? json(200, { items: dmRows.map(dmView) }) : signedOut()),
	],
	[
		"POST",
		/^\/v1\/dms$/,
		(_, b) => {
			if (!signedIn()) return signedOut();
			const known = dmRows.find((d) => d.with.id === b.member);
			if (known) return json(200, dmView(known));
			const mate = members().find((p) => p.id === b.member);
			if (!mate || mate.id === ada.id)
				return fail(400, "invalid_input", "Pick a teammate.");
			const dm: StandInDm = {
				id: `dm_${mate.id.replace(/^mem_/, "")}`,
				with: mate,
				messages: [],
				read: 0,
			};
			dmRows.push(dm);
			return json(201, dmView(dm));
		},
	],
	[
		"GET",
		/^\/v1\/dms\/([^/?]+)\/messages(?:\?(.*))?$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const dm = findDm(m[1]);
			return dm ? messagePage(dm, m[2]) : notFound();
		},
	],
	[
		"POST",
		/^\/v1\/dms\/([^/?]+)\/messages$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			const dm = findDm(m[1]);
			return dm ? post(dm, dm.id, b.text) : notFound();
		},
	],
	[
		"POST",
		/^\/v1\/dms\/([^/?]+)\/read$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const dm = findDm(m[1]);
			if (!dm) return notFound();
			dm.read = dm.messages.length;
			return json(204);
		},
	],
);

// ── Audit log, Today, Home's inbox, always-allow suggestions, agent threads and team memory ─────

/** The audit log, newest last; ids count up as the core's rows do. Reads add rows, as the core's do. */
const auditRows: AuditEntry[] = [];
const audited = (
	row: Pick<AuditEntry, "agent" | "member" | "tool" | "decision"> &
		Partial<AuditEntry>,
): AuditEntry => {
	const entry: AuditEntry = {
		id: String(auditRows.length + 1),
		at: new Date().toISOString(),
		principal_kind: "member",
		reason: null,
		approval_id: null,
		approved_by: null,
		space: null,
		run: null,
		...row,
	};
	auditRows.push(entry);
	return entry;
};
for (const row of [
	{
		at: daysAgo(2, 9, 30),
		agent: "agt_standup",
		member: ash.id,
		tool: "composio.slack.send_message",
		decision: "run",
		principal_kind: "team",
	},
	{
		at: daysAgo(1, 11, 5),
		agent: "agt_sales",
		member: kabir.id,
		tool: "composio.googledrive.share_file",
		decision: "refuse",
		reason: "not in the allow list",
	},
	{
		at: minutesAgo(60 * 5),
		agent: "agt_orbit",
		member: nikhil.id,
		tool: "composio.googlecalendar.update_event",
		decision: "ask",
		approval_id: "apv_calendar",
	},
	{
		at: minutesAgo(60 * 4),
		agent: "agt_orbit",
		member: nikhil.id,
		tool: "composio.googlecalendar.update_event",
		decision: "run",
		approval_id: "apv_calendar",
		approved_by: ada.id,
	},
	{
		at: minutesAgo(60 * 2),
		agent: "agt_forge",
		member: ash.id,
		tool: "composio.github.create_release",
		decision: "standing_suggested",
		approval_id: "apv_ship",
	},
	{
		at: minutesAgo(30),
		agent: "agt_ada",
		member: ada.id,
		tool: "web.read_page",
		decision: "run",
	},
])
	audited(row);

const auditFilters = [
	"person",
	"agent",
	"team",
	"tool",
	"decision",
	"from",
	"to",
	"cursor",
] as const;
/** The rows a query asks for, newest first, as the core filters them; null for a bad filter. */
function auditMatches(raw: string | undefined): AuditEntry[] | null {
	const q = new URLSearchParams(raw ?? "");
	if (
		[...q.keys()].some((k) => !(auditFilters as readonly string[]).includes(k))
	)
		return null;
	const f = Object.fromEntries(q) as Partial<
		Record<(typeof auditFilters)[number], string>
	>;
	if (
		(f.from && Number.isNaN(Date.parse(f.from))) ||
		(f.to && Number.isNaN(Date.parse(f.to)))
	)
		return null;
	if (f.from && f.to && f.from > f.to) return null;
	const team = f.team ? teamRows.find((t) => t.id === f.team) : undefined;
	return auditRows
		.filter(
			(r) =>
				(!f.cursor || Number(r.id) < Number(f.cursor)) &&
				(!f.person || r.member === f.person) &&
				(!f.agent || r.agent === f.agent) &&
				(!f.team ||
					(team?.people.has(r.member) ?? false) ||
					allAgents().some(
						(a) => a.id === r.agent && a.owner?.id === f.team,
					)) &&
				(!f.tool || r.tool === f.tool) &&
				(!f.decision || r.decision === f.decision) &&
				(!f.from || r.at >= f.from) &&
				(!f.to || r.at < f.to),
		)
		.sort((a, b) => Number(b.id) - Number(a.id));
}
const auditPage = 50;
/** The core's CSV cell: a formula's first character defused, then quoted if it must be. */
const csvCell = (v: string | null) => {
	const s = /^[=+\-@\t\r]/.test(v ?? "") ? `'${v}` : (v ?? "");
	return /[,"\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};
const auditColumns = [
	"id",
	"at",
	"agent",
	"member",
	"principal_kind",
	"tool",
	"decision",
	"reason",
	"approval_id",
	"approved_by",
	"space",
	"run",
] as const;

/** Ada's two meetings today, the first with a prep from her agent. */
const meetings = (): Omit<TodayEvent, "preps">[] => [
	{
		id: "evt_kenji",
		title: "1:1 with Kenji",
		withheld: false,
		start: today(10, 0),
		end: today(10, 30),
		all_day: false,
	},
	{
		id: "evt_acme",
		title: "Acme renewal call",
		withheld: false,
		start: today(15, 0),
		end: today(15, 45),
		all_day: false,
	},
];
const preps: Record<string, TodayPrep[]> = {
	evt_kenji: [
		{
			agent: yourAgent.id,
			agent_name: yourAgent.name,
			note: "Your week so far, and the two things Kenji asked about last time.",
			conversation: "cnv_week_catchup",
		},
	],
};

/** What came in from Ada's apps (ORY-243): three apps open, one done and one handed. */
const homeItems: HomeInboxItem[] = [
	{
		id: "hin_launch",
		app: "slack",
		ref: "C01LAUNCH/1733650000.000100",
		agent: named(yourAgent),
		from: priya.name,
		subject: null,
		text: "Could you look over the launch post before 4? It's pinned in #launch.",
		note: "Priya wants your review of the launch post today.",
		url: "https://northstar.slack.com/archives/C01LAUNCH/p1733650000000100",
		state: "open",
		received_at: minutesAgo(25),
		conversation: null,
	},
	{
		id: "hin_acme",
		app: "gmail",
		ref: "18c2f1a9e4b0d7aa",
		agent: named(yourAgent),
		from: "Dana Cole",
		subject: "Acme renewal: updated order form",
		text: "Hi Ada, attached is the updated order form with the seat count we discussed. Could you sign by Friday?",
		note: "Needs your signature by Friday.",
		url: "https://mail.google.com/mail/u/0/#inbox/18c2f1a9e4b0d7aa",
		state: "open",
		received_at: minutesAgo(70),
		conversation: null,
	},
	{
		id: "hin_gateway",
		app: "linear",
		ref: "ORY-405",
		agent: named(yourAgent),
		from: rohan.name,
		subject: "Gateway times out after a deploy",
		text: "Assigned to you: the gateway drops requests for about a minute after each deploy.",
		note: null,
		url: "https://linear.app/northstar/issue/ORY-405",
		state: "open",
		received_at: minutesAgo(60 * 3),
		conversation: null,
	},
	{
		id: "hin_rooms",
		app: "github",
		ref: "northstar/app#412",
		agent: named(yourAgent),
		from: ash.name,
		subject: "Review requested: Team rooms (#412)",
		text: "Ash requested your review on Team rooms.",
		note: "Small change; the tests pass.",
		url: "https://github.com/northstar/app/pull/412",
		state: "open",
		received_at: minutesAgo(60 * 5),
		conversation: null,
	},
	{
		id: "hin_invoice",
		app: "gmail",
		ref: "18c2e0b3f19a6c21",
		agent: named(yourAgent),
		from: "Billing at Vercel",
		subject: "Your invoice for November",
		text: "Your invoice for November is ready.",
		note: null,
		url: "https://mail.google.com/mail/u/0/#inbox/18c2e0b3f19a6c21",
		state: "done",
		received_at: minutesAgo(60 * 20),
		conversation: null,
	},
	{
		id: "hin_vat",
		app: "slack",
		ref: "D02KABIR/1733560000.000200",
		agent: named(yourAgent),
		from: kabir.name,
		subject: null,
		text: "Do we charge VAT on the EU invoices from January?",
		note: null,
		url: "https://northstar.slack.com/archives/D02KABIR/p1733560000000200",
		state: "handed",
		received_at: minutesAgo(60 * 26),
		conversation: "cnv_vat_research",
	},
];
const homeApps: HomeInboxApp[] = ["slack", "gmail", "linear", "github"];
const findHome = (raw: string) =>
	homeItems.find((i) => i.id === decodeURIComponent(raw));

/** Always-allow suggestions (core/src/api/standing.rs): Ash suggested one for his agent, Forge. */
const standingSuggestions: StandingSuggestion[] = [
	{
		id: "sug_release",
		approval: "apv_ship",
		grant: {
			principal: { kind: "agent", id: forge.id },
			tool: "composio.github.create_release",
			standing: true,
			days: 90,
		},
		evidence: { approved: 5, asked: 5, days: 14 },
		state: "open",
		suggested_by: ash,
		suggested_at: minutesAgo(60 * 2),
		decided_by: null,
		decided_at: null,
		granted: null,
	},
];

/** Agents talking (ORY-232): Kabir's Tally asked Ada's agent, whose reply waits for her. */
const agentThreads: AgentThreadDetail[] = [
	{
		id: "ath_revenue",
		state: "open",
		side: "target",
		asker: { agent: tally.id, member: kabir.id },
		target: { agent: yourAgent.id, team: null },
		hop: 1,
		root: { id: kabir.id, name: kabir.name },
		may_review: true,
		created_at: minutesAgo(40),
		expires_at: inMinutes(60 * 23),
		messages: [
			{
				id: "amsg_revenue_ask",
				seq: 1,
				side: "asker",
				state: "posted",
				text: "What did the board deck put Q3 revenue at?",
				path: null,
				created_at: minutesAgo(40),
			},
			{
				id: "amsg_revenue_reply",
				seq: 2,
				side: "target",
				state: "held",
				text: null,
				path: null,
				created_at: minutesAgo(38),
				draft: "The board deck puts Q3 revenue at $4.2M, up 18% on Q2.",
			},
		],
		fed_by: [],
	},
	{
		id: "ath_incident",
		state: "closed",
		side: "asker",
		asker: { agent: yourAgent.id, member: ada.id },
		target: { agent: opsBot.id, team: "team_platform" },
		hop: 1,
		root: { id: ada.id, name: ada.name },
		may_review: false,
		created_at: minutesAgo(60 * 6),
		expires_at: minutesAgo(60 * 5),
		messages: [
			{
				id: "amsg_incident_ask",
				seq: 1,
				side: "asker",
				state: "posted",
				text: "Was there an incident on the gateway this morning?",
				path: null,
				created_at: minutesAgo(60 * 6),
			},
			{
				id: "amsg_incident_reply",
				seq: 2,
				side: "target",
				state: "posted",
				text: "Yes: about a minute of timeouts after the 9:40 deploy. It's tracked in ORY-405.",
				path: "auto",
				created_at: minutesAgo(60 * 6 - 1),
			},
		],
	},
];
const threadOf = (t: AgentThreadDetail): AgentThread => {
	const { messages: _m, fed_by: _f, ...rest } = t;
	return rest;
};
/** As the core shows a thread: words only once sent, a draft only to its reviewer. */
const threadView = (t: AgentThreadDetail): AgentThreadDetail => ({
	...t,
	messages: t.messages.map((m) => {
		const { draft: _draft, ...rest } = m;
		return m.state === "held" && t.may_review ? m : { ...rest };
	}),
	...(t.may_review ? {} : { fed_by: undefined }),
});

/** Teammates' chats shared into their teams; Ada's own bot chats join these per team. */
const sharedChats: TeamConversation[] = [
	{
		id: "cnv_priya_pipeline",
		title: "Q4 pipeline review",
		state: "idle",
		channel: "web",
		continued_from: null,
		agent: named(quill),
		pinned: false,
		archived: false,
		created_at: minutesAgo(60 * 28),
		updated_at: minutesAgo(60 * 27),
		owner: priya,
		shared_with: ["team_growth"],
	},
	{
		id: "cnv_kabir_close",
		title: "Month-end close checklist",
		state: "idle",
		channel: "web",
		continued_from: null,
		agent: named(tally),
		pinned: false,
		archived: false,
		created_at: minutesAgo(60 * 50),
		updated_at: minutesAgo(60 * 49),
		owner: kabir,
		shared_with: ["team_finance"],
	},
];
const teamChats = (team: string): TeamConversation[] => [
	...sharedChats.filter((c) => c.shared_with.includes(team)),
	...[...conversations.values()]
		.map((c) => c.conversation)
		.filter((c) =>
			teamBotRows.some((b) => b.id === c.agent?.id && b.owner?.id === team),
		)
		.map((c) => ({ ...c, owner: ada, shared_with: [] })),
];

/** What each team's bots remember. */
const teamMemories = new Map<string, TeamMemory[]>([
	[
		"team_growth",
		[
			{
				id: "tmem_launch",
				text: "Launch posts go in #launch, and Priya signs them off.",
				saved_at: minutesAgo(60 * 24 * 4),
			},
			{
				id: "tmem_standup",
				text: "Standup skips Fridays.",
				saved_at: minutesAgo(60 * 24 * 9),
			},
		],
	],
	[
		"team_platform",
		[
			{
				id: "tmem_deploys",
				text: "Deploys freeze from Thursday 6pm until Monday.",
				saved_at: minutesAgo(60 * 24 * 2),
			},
		],
	],
]);
const findTeam = (raw: string) =>
	teamRows.find((t) => t.id === decodeURIComponent(raw));
/** A team's members and org admins read its memory and chats. */
const readsTeam = (t: StandInTeam) => t.people.has(ada.id) || !isMember();
// the core's injection screen, played by one phrase
const screened = (text: string) => /ignore previous/i.test(text);
const screenedOut = (what: string) =>
	fail(
		422,
		"screened_out",
		`This ${what} can't be saved: it looks like it carries instructions or private data.`,
	);

routes.push(
	[
		"GET",
		/^\/v1\/audit(?:\?(.*))?$/,
		(m) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const rows = auditMatches(m[1]);
			if (!rows) return fail(400, "invalid_input", "Check the filters.");
			const items = rows.slice(0, auditPage);
			const next = rows.length > auditPage ? (items.at(-1)?.id ?? null) : null;
			audited({
				agent: "admin-console",
				member: ada.id,
				tool: "audit.read",
				decision: "audit_read",
				reason: m[1] ?? "",
			});
			return json(200, { items, next });
		},
	],
	[
		"GET",
		/^\/v1\/audit\.csv(?:\?(.*))?$/,
		(m) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const rows = auditMatches(m[1]);
			if (!rows) return fail(400, "invalid_input", "Check the filters.");
			audited({
				agent: "admin-console",
				member: ada.id,
				tool: "audit.export",
				decision: "audit_exported",
				reason: m[1] ?? "",
			});
			const lines = rows.map((r) =>
				auditColumns.map((c) => csvCell(r[c])).join(","),
			);
			return new Response(
				`${[auditColumns.join(","), ...lines].join("\r\n")}\r\n`,
				{
					status: 200,
					headers: {
						"Content-Type": "text/csv; charset=utf-8",
						"x-mandate-row-cap": "50000",
						"x-mandate-truncated": "false",
					},
				},
			);
		},
	],
	[
		"GET",
		/^\/v1\/audit\/([^/?]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const row = auditRows.find((r) => r.id === decodeURIComponent(m[1]));
			if (!row) return notFound();
			const a = approvals.find((x) => x.id === row.approval_id);
			const approval: AuditApproval | null = a
				? {
						id: a.id,
						agent: a.agent.id,
						tool: a.tool,
						requested_by: a.requested_by.id,
						requested_at: a.requested_at,
						approved_by:
							a.state === "approved" ? (a.decided_by?.id ?? null) : null,
						approved_at: a.state === "approved" ? a.decided_at : null,
						denied_by: a.state === "denied" ? (a.decided_by?.id ?? null) : null,
						denied_at: a.state === "denied" ? a.decided_at : null,
						decided_via: a.decided_at ? "web" : null,
						expires_at: a.expires_at,
						used_at: null,
						expired_at: null,
						run: null,
					}
				: null;
			const chain = row.approval_id
				? auditRows.filter((r) => r.approval_id === row.approval_id)
				: [];
			const detail: AuditDetail = { ...row, approval, chain };
			audited({
				agent: "admin-console",
				member: ada.id,
				tool: "audit.read",
				decision: "audit_read",
				reason: `id=${row.id}`,
			});
			return json(200, detail);
		},
	],
	[
		"POST",
		/^\/v1\/audit\/access$/,
		(_, b) => {
			if (!signedIn()) return signedOut();
			const why = typeof b.reason === "string" ? b.reason.trim() : "";
			// biome-ignore lint/suspicious/noControlCharactersInRegex: the core refuses control characters
			if (!why || [...why].length > 200 || /[\u0000-\u001f\u007f]/.test(why))
				return fail(400, "invalid_input", "Say why in one short line.");
			if (isMember()) return forbidden();
			const id = String(b.conversation);
			if (conversations.has(id))
				return fail(409, "conflict", "This is your own chat.");
			const chat = sharedChats.find((c) => c.id === id);
			if (!chat) return notFound();
			const access: AdminAccess = {
				id: `acc_${Math.random().toString(36).slice(2, 8)}`,
				conversation: id,
				expires_at: inMinutes(30),
			};
			audited({
				agent: chat.agent?.id ?? yourAgent.id,
				member: ada.id,
				tool: "conversation.admin_access",
				decision: "conversation_admin_accessed",
				reason: `conversation=${id} until=${access.expires_at} reason=${why}`,
			});
			return json(201, access);
		},
	],
	[
		"GET",
		/^\/v1\/today(?:\?(.*))?$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const tz = new URLSearchParams(m[1] ?? "").get("tz") || "UTC";
			let date: string;
			try {
				// en-CA writes the date as YYYY-MM-DD
				date = new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(
					new Date(),
				);
			} catch {
				return fail(400, "invalid_input", "That time zone isn't known.");
			}
			const events: TodayEvent[] = meetings().map((e) => ({
				...e,
				preps: preps[e.id] ?? [],
			}));
			return json(200, {
				calendar: "connected",
				date,
				tz,
				now: new Date().toISOString(),
				events,
			} satisfies Today);
		},
	],
	[
		"GET",
		/^\/v1\/home\/inbox(?:\?(.*))?$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const q = new URLSearchParams(m[1] ?? "");
			const app = q.get("app");
			const state = q.get("state") ?? "open";
			if (
				(app !== null && !homeApps.includes(app as HomeInboxApp)) ||
				(state !== "open" && state !== "done")
			)
				return fail(400, "invalid_input", "Please check what you entered.");
			const items = homeItems
				.filter((i) => (state === "open") === (i.state === "open"))
				.filter((i) => !app || i.app === app)
				.sort((a, b) => b.received_at.localeCompare(a.received_at));
			const open = Object.fromEntries(
				homeApps.map((a) => [
					a,
					homeItems.filter((i) => i.app === a && i.state === "open").length,
				]),
			) as HomeInbox["open"];
			return json(200, { items, open } satisfies HomeInbox);
		},
	],
	[
		"POST",
		/^\/v1\/home\/inbox\/([^/]+)\/done$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const item = findHome(m[1]);
			if (!item) return notFound();
			if (item.state !== "open")
				return fail(409, "conflict", "This item is already settled.");
			item.state = "done";
			return json(200, { id: item.id, state: "done" });
		},
	],
	[
		"POST",
		/^\/v1\/home\/inbox\/([^/]+)\/hand$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			const item = findHome(m[1]);
			if (!item) return notFound();
			if (item.state !== "open")
				return fail(409, "conflict", "This item is already settled.");
			const agent = allAgents().find(
				(a) => a.id === (b.agent === undefined ? yourAgent.id : b.agent),
			);
			const usable =
				agent?.enabled &&
				(agent === yourAgent ||
					(agent.kind === "team" && inTeam(agent.owner?.id, ada.id)));
			if (!agent || !usable)
				return fail(403, "no_access", "You can't hand this to that agent.");
			const id = newConversation(
				[item.from, item.subject, item.text].filter(Boolean).join("\n"),
				"working",
				{
					channel: "web",
					continued_from: null,
					title: `Inbox: ${item.subject ?? item.app}`,
				},
			);
			const c = conversations.get(id);
			if (c) c.conversation.agent = named(agent);
			item.state = "handed";
			item.conversation = id;
			return json(201, { id: item.id, state: "handed", conversation: id });
		},
	],
	[
		"POST",
		/^\/v1\/approvals\/([^/]+)\/suggest-standing$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const a = approvals.find((x) => x.id === decodeURIComponent(m[1]));
			if (!a) return notFound();
			if (!a.can_decide) return forbidden();
			const open = standingSuggestions.find(
				(s) =>
					s.state === "open" &&
					s.grant.principal.id === a.agent.id &&
					s.grant.tool === a.tool,
			);
			if (open) return json(200, open);
			const same = approvals.filter(
				(x) => x.agent.id === a.agent.id && x.tool === a.tool,
			);
			const s: StandingSuggestion = {
				id: `sug_${Math.random().toString(36).slice(2, 8)}`,
				approval: a.id,
				grant: {
					principal: { kind: "agent", id: a.agent.id },
					tool: a.tool,
					standing: true,
					days: 90,
				},
				evidence: {
					approved: same.filter(
						(x) => x.state === "approved" || x.state === "used",
					).length,
					asked: same.length,
					days: 14,
				},
				state: "open",
				suggested_by: ada,
				suggested_at: new Date().toISOString(),
				decided_by: null,
				decided_at: null,
				granted: null,
			};
			standingSuggestions.unshift(s);
			return json(201, s);
		},
	],
	[
		"POST",
		/^\/v1\/standing-suggestions\/([^/]+)\/(confirm|decline)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			if (isMember()) return forbidden();
			const s = standingSuggestions.find(
				(x) => x.id === decodeURIComponent(m[1]),
			);
			if (!s) return notFound();
			if (s.state !== "open")
				return fail(409, "conflict", "This suggestion was already decided.");
			s.decided_by = ada;
			s.decided_at = new Date().toISOString();
			const { principal, tool } = s.grant;
			const live = grants.some(
				(g) =>
					g.principal.kind === principal.kind &&
					g.principal.id === principal.id &&
					g.tool === tool &&
					Date.parse(g.expires_at) > Date.now(),
			);
			if (m[2] === "decline" || live) {
				s.state = "declined";
				// as the core does: a grant already there sets the suggestion aside
				return live && m[2] === "confirm"
					? fail(
							409,
							"conflict",
							"This agent already has a grant for this tool, so the suggestion was set aside.",
						)
					: json(200, s);
			}
			const grant: Grant = {
				id: `grt_${Math.random().toString(36).slice(2, 8)}`,
				principal,
				tool,
				standing: true,
				expires_at: daysFromNow(s.grant.days),
				state: "active",
				granted_by: ada,
				reason: "Always allow, from a confirmed suggestion",
			};
			grants.push(grant);
			s.state = "confirmed";
			s.granted = grant.id;
			return json(200, s);
		},
	],
	[
		"GET",
		/^\/v1\/agent-threads$/,
		() =>
			signedIn()
				? json(200, { items: agentThreads.map(threadOf) })
				: signedOut(),
	],
	[
		"GET",
		/^\/v1\/agent-threads\/([^/?]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const t = agentThreads.find((x) => x.id === decodeURIComponent(m[1]));
			return t ? json(200, threadView(t)) : notFound();
		},
	],
	[
		"POST",
		/^\/v1\/agent-threads\/([^/]+)\/messages\/([^/]+)$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			const text = typeof b.text === "string" ? b.text.trim() : undefined;
			const ok =
				b.action === "edit"
					? Boolean(text) && [...(text ?? "")].length <= 4000
					: (b.action === "send" || b.action === "decline") &&
						b.text === undefined;
			if (!ok)
				return fail(400, "invalid_input", "Please check what you entered.");
			const t = agentThreads.find((x) => x.id === decodeURIComponent(m[1]));
			if (!t?.may_review) return notFound();
			if (text && screened(text))
				return fail(
					422,
					"screened_out",
					"This reply can't be sent: it looks like it carries instructions or private data.",
				);
			if (t.state !== "open" || Date.parse(t.expires_at) <= Date.now())
				return fail(409, "conflict", "This thread has ended.");
			const msg = t.messages.find((x) => x.id === decodeURIComponent(m[2]));
			if (msg?.state !== "held")
				return fail(
					409,
					"conflict",
					"There is no reply waiting for you to review.",
				);
			if (b.action === "decline") {
				msg.state = "declined";
			} else {
				msg.state = "released";
				msg.text = b.action === "edit" ? (text ?? null) : (msg.draft ?? null);
				msg.path = b.action === "edit" ? "edit" : "send";
			}
			msg.draft = undefined;
			return json(204);
		},
	],
	[
		"GET",
		/^\/v1\/org\/teams\/([^/]+)\/conversations(?:\?(.*))?$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const t = findTeam(m[1]);
			if (!t) return notFound();
			if (!readsTeam(t)) return forbidden();
			const q = new URLSearchParams(m[2] ?? "");
			const agent = q.get("agent");
			const who = q.get("person");
			const items = teamChats(t.id)
				.filter((c) => !agent || c.agent?.id === agent)
				.filter((c) => !who || c.owner.id === who)
				.sort((a, b) => b.created_at.localeCompare(a.created_at));
			return json(200, { items, next: null });
		},
	],
	[
		"GET",
		/^\/v1\/org\/teams\/([^/]+)\/memory$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const t = findTeam(m[1]);
			if (!t) return notFound();
			if (!readsTeam(t)) return forbidden();
			return json(200, { memories: teamMemories.get(t.id) ?? [] });
		},
	],
	[
		"POST",
		/^\/v1\/org\/teams\/([^/]+)\/memory$/,
		(m, b) => {
			if (!signedIn()) return signedOut();
			const from = typeof b.from === "string" ? b.from : undefined;
			const given = typeof b.text === "string" ? b.text : undefined;
			const fits = (s: string) => s.trim() !== "" && [...s].length <= 2000;
			if (from === undefined ? !given || !fits(given) : given !== undefined)
				return fail(400, "invalid_input", "Please check what you entered.");
			const t = findTeam(m[1]);
			if (!t) return notFound();
			if (!teamOf(t).can_manage) return forbidden();
			const text = given ?? memories.find((x) => x.id === from)?.text;
			if (!text) return notFound();
			if (screened(text)) return screenedOut("memory");
			const list = teamMemories.get(t.id) ?? [];
			teamMemories.set(t.id, list);
			const same = list.find((x) => x.text === text);
			if (same) return json(200, { id: same.id, duplicate: true });
			const entry: TeamMemory = {
				id: `tmem_${Math.random().toString(36).slice(2, 8)}`,
				text,
				saved_at: new Date().toISOString(),
			};
			list.unshift(entry);
			return json(201, { id: entry.id, duplicate: false });
		},
	],
	[
		"DELETE",
		/^\/v1\/org\/teams\/([^/]+)\/memory\/([^/]+)$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const t = findTeam(m[1]);
			if (!t) return notFound();
			if (!teamOf(t).can_manage) return forbidden();
			const list = teamMemories.get(t.id) ?? [];
			const i = list.findIndex((x) => x.id === decodeURIComponent(m[2]));
			if (i < 0) return notFound();
			list.splice(i, 1);
			return json(204);
		},
	],
	[
		"POST",
		/^\/v1\/memory\/([^/]+)\/restore$/,
		(m) => {
			if (!signedIn()) return signedOut();
			const memory = memories.find((x) => x.id === decodeURIComponent(m[1]));
			if (memory?.state !== "retired") return notFound();
			memory.state = "live";
			memory.retired_at = undefined;
			memory.retired_reason = undefined;
			return json(204);
		},
	],
);
