// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	Activity,
	Agent,
	Approval,
	Conversation,
	Grant,
	Me,
	Role,
	Schedule,
	Team,
} from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({
	rename: vi.fn(),
	invalidate: vi.fn(),
	navigate: vi.fn(),
	updateBot: vi.fn(),
	start: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			agent: { rename: mocks.rename },
			org: { team: { agents: { update: mocks.updateBot } } },
			conversations: { start: mocks.start },
		},
	};
});
// A link as the router would write its address, so the test reads where each one goes.
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	Link: ({
		to,
		params = {},
		search,
		children,
		...rest
	}: {
		to: string;
		params?: Record<string, string>;
		search?: unknown;
		children?: ReactNode;
	}) =>
		createElement(
			"a",
			{
				...rest,
				href: Object.entries(params).reduce(
					(path, [k, v]) => path.replace(`$${k}`, v),
					to,
				),
				"data-search": JSON.stringify(
					typeof search === "function" ? search({}) : search,
				),
			},
			children,
		),
	useRouter: () => ({ invalidate: mocks.invalidate }),
	useNavigate: () => mocks.navigate,
}));

const { AgentProfile, AgentsList, AgentUnavailable } = await import(
	"./agent-pages.tsx"
);
const { ApiError } = await import("#/lib/api/index.ts");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ann = { id: "ann", name: "Ann", email: null };
const bob = { id: "bob", name: "Bob", email: null };
const juno: Agent = {
	id: "agt_ann",
	name: "Juno",
	kind: "personal",
	owner: ann,
	enabled: true,
};
const ops: Agent = {
	id: "agt_ops",
	name: "Ops bot",
	kind: "team",
	owner: { id: "eng", name: "Engineering" },
	enabled: true,
};

const me = (role: Role, person = ann): Me => ({
	person,
	org: { id: "org_1", name: "Acme", summary: null },
	orgs: [],
	mfa_enabled: false,
	is_admin: role !== "member",
	role,
	teams: [{ id: "eng", name: "Engineering" }],
});

const minutesAgo = (m: number) =>
	new Date(Date.now() - m * 60_000).toISOString();
const step = (over: Partial<Activity>): Activity => ({
	id: "act",
	at: minutesAgo(5),
	agent: ops,
	member: bob,
	tool: "web.read_page",
	decision: "run",
	...over,
});
const week = {
	items: [
		step({ id: "a1", conversation: "cnv_1" }),
		step({ id: "a2", at: minutesAgo(10), decision: "refuse", reason: "no" }),
		step({ id: "a3", at: minutesAgo(20), agent: juno, member: ann }),
	],
	complete: true,
};
const schedule: Schedule = {
	id: "sch_1",
	agent: "agt_ann",
	created_by: { id: "ann", name: "Ann" },
	title: "Morning brief",
	prompt: "Summarise my inbox",
	when: { cron: "0 9 * * 1-5", timezone: "UTC" },
	target: "web",
	run_mode: "read_only",
	effective_run_mode: "read_only",
	state: "active",
	next_run_at: null,
	created_at: minutesAgo(60),
};

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	for (const m of Object.values(mocks)) m.mockReset();
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	document.body.innerHTML = "";
});

async function render(node: ReactNode) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root.render(node));
}

const profile = (
	over: Partial<Parameters<typeof AgentProfile>[0]> = {},
): ReactNode =>
	createElement(AgentProfile, {
		agent: juno,
		week,
		schedules: [schedule],
		chats: [] as Conversation[],
		pending: [] as Approval[],
		me: me("member"),
		onTab: () => {},
		...over,
	});

const header = () => host.querySelector("header")?.textContent ?? "";
const button = (text: string) =>
	[...host.querySelectorAll("button")].find((b) => b.textContent === text);
const hintOf = (el: Element | undefined) =>
	document.getElementById(el?.getAttribute("aria-describedby") ?? "")
		?.textContent;
const team = (can_manage: boolean): Team => ({
	id: "eng",
	name: "Engineering",
	source: "manual",
	members: 3,
	approvals: "any_member",
	is_admin: can_manage,
	can_manage,
});
async function type(el: HTMLTextAreaElement | null, to: string) {
	if (!el) throw new Error("no field");
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)?.set?.call(el, to);
		el.dispatchEvent(new Event("input", { bubbles: true }));
	});
}
const tiles = () =>
	Object.fromEntries(
		[...host.querySelectorAll("dl > div")].map((d) => [
			d.querySelector("dt")?.textContent,
			d.querySelector("dd")?.textContent,
		]),
	);
const nameField = () =>
	document.getElementById("agent-profile-name") as HTMLInputElement | null;

async function rename(to: string) {
	const input = nameField();
	if (!input) throw new Error("no name field");
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(input, to);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	const save = [...host.querySelectorAll("button")].find(
		(b) => b.textContent === "Save",
	);
	await act(async () => save?.click());
}

describe("an agent's profile", () => {
	it("shows the viewer's own agent, with Ask opening a chat", async () => {
		await render(
			profile({
				chats: [{ id: "cnv_9", state: "working" } as Conversation],
			}),
		);
		expect(host.querySelector("h2")?.textContent).toBe("Juno");
		expect(header()).toContain("Your agent");
		expect(header()).toContain("Running");
		const ask = [...host.querySelectorAll("a")].find(
			(a) => a.textContent === "Ask",
		);
		expect(ask?.getAttribute("href")).toBe("/agent");
		// only its own run of the week
		expect(tiles()).toEqual({
			Runs: "1",
			Asks: "0",
			Approvals: "0",
			Refusals: "0",
		});
	});

	it("shows a team bot of another team, whose Ask is off and says why", async () => {
		await render(
			profile({
				agent: ops,
				pending: [{ agent: ops } as Approval],
				me: { ...me("member"), teams: [] },
			}),
		);
		expect(header()).toContain("Bot of Engineering");
		expect(header()).toContain("Waiting for approval");
		const ask = button("Ask");
		expect(ask?.getAttribute("aria-disabled")).toBe("true");
		expect(hintOf(ask)).toBe("Only members of Engineering can ask this bot.");
		expect(tiles()).toEqual({
			Runs: "1",
			Asks: "0",
			Approvals: "0",
			Refusals: "1",
		});
		// a recent run opens its chat
		expect(
			[...host.querySelectorAll("li a")].map((a) => a.getAttribute("href")),
		).toEqual(["/agent/cnv_1"]);
	});

	it("says when the week's runs didn't load, with a way to try again", async () => {
		await render(profile({ week: null }));
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"This agent's runs couldn't be loaded.",
		);
		const retry = [...host.querySelectorAll("button")].find(
			(b) => b.textContent === "Try again",
		);
		await act(async () => retry?.click());
		expect(mocks.invalidate).toHaveBeenCalled();
	});

	it("moves between tabs with a click and the arrow keys", async () => {
		const onTab = vi.fn();
		await render(profile({ onTab }));
		const tabs = [...host.querySelectorAll("[role=tab]")];
		expect(tabs.map((t) => t.textContent)).toEqual([
			"Overview",
			"Runs",
			"Schedules",
			"Approvals",
			"Settings",
		]);
		expect(tabs[0].getAttribute("aria-selected")).toBe("true");
		await act(async () => (tabs[2] as HTMLElement).click());
		expect(onTab).toHaveBeenLastCalledWith("schedules");
		await act(async () =>
			tabs[0].dispatchEvent(
				new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
			),
		);
		expect(onTab).toHaveBeenLastCalledWith("settings");
	});

	it("lists the week's runs by day on Runs, with a way to Activity", async () => {
		await render(profile({ agent: ops, tab: "runs" }));
		expect(host.querySelector("h3")?.textContent).toBe("Today");
		expect(host.querySelectorAll("section li")).toHaveLength(2);
		const toActivity = [...host.querySelectorAll("a")].find(
			(a) => a.textContent === "See it in Activity",
		);
		expect(toActivity?.getAttribute("href")).toBe("/activity");
		expect(toActivity?.getAttribute("data-search")).toBe(
			JSON.stringify({ agent: "agt_ops" }),
		);
	});

	it("lists its schedules, and says when they aren't set up or didn't load", async () => {
		await render(profile({ tab: "schedules" }));
		expect(host.textContent).toContain("Morning brief");
		expect(host.textContent).toContain("Weekdays at 09:00 (UTC)");
		await act(async () => root.unmount());
		host.remove();
		await render(profile({ tab: "schedules", schedules: "off" }));
		expect(host.textContent).toContain(
			"Schedules aren't set up on this workspace yet.",
		);
		await act(async () => root.unmount());
		host.remove();
		await render(profile({ tab: "schedules", schedules: null }));
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"Schedules couldn't be loaded.",
		);
	});
});

describe("an agent's Settings", () => {
	it("renames the viewer's own agent, and refreshes the page and sidebar", async () => {
		mocks.rename.mockResolvedValue({ ...juno, name: "Nova" });
		await render(profile({ tab: "settings" }));
		await rename("Nova");
		expect(mocks.rename).toHaveBeenCalledWith("agt_ann", "Nova");
		expect(host.querySelector("output")?.textContent).toBe(
			"Saved. It's called Nova now.",
		);
		expect(mocks.invalidate).toHaveBeenCalled();
	});

	it("says what's wrong with a name the core refuses", async () => {
		mocks.rename.mockRejectedValue(new ApiError("invalid_input", "Bad.", 400));
		await render(profile({ tab: "settings" }));
		await rename("");
		expect(
			document.getElementById("agent-profile-name-error")?.textContent,
		).toContain("1 to 40 characters");
		expect(nameField()).not.toBeNull();
	});

	it("turns read-only once the core refuses the rename with a 403", async () => {
		mocks.rename.mockRejectedValue(
			new ApiError("forbidden", "Forbidden.", 403),
		);
		// an admin is offered the form for a team bot; the core has the last word
		await render(profile({ agent: ops, tab: "settings", me: me("admin") }));
		expect(nameField()).not.toBeNull();
		await rename("Ops");
		expect(nameField()).toBeNull();
		expect(host.textContent).toContain("Ops bot");
		expect(host.textContent).toContain(
			"Only its owner, or an org owner or admin, can rename this agent.",
		);
	});

	it("is read-only from the start for someone the core wouldn't let rename it", async () => {
		await render(profile({ agent: ops, tab: "settings", me: me("member") }));
		expect(nameField()).toBeNull();
		expect(host.textContent).toContain(
			"Only its owner, or an org owner or admin, can rename this agent.",
		);
	});
});

describe("a team bot's controls", () => {
	it("lets a team admin pause a bot, and refreshes the page", async () => {
		mocks.updateBot.mockResolvedValue({ ...ops, enabled: false, paused: true });
		await render(profile({ agent: ops, teams: [team(true)] }));
		await act(async () => button("Pause")?.click());
		expect(mocks.updateBot).toHaveBeenCalledWith("eng", "agt_ops", {
			paused: true,
		});
		expect(mocks.invalidate).toHaveBeenCalled();
	});

	it("shows a paused bot as paused, with Resume and Ask off", async () => {
		mocks.updateBot.mockResolvedValue(ops);
		const paused = { ...ops, enabled: false, paused: true };
		await render(profile({ agent: paused, teams: [team(true)] }));
		expect(header()).toContain("Paused");
		expect(button("Pause")).toBeUndefined();
		const ask = button("Ask");
		expect(ask?.getAttribute("aria-disabled")).toBe("true");
		expect(hintOf(ask)).toBe("This bot is paused.");
		await act(async () => button("Resume")?.click());
		expect(mocks.updateBot).toHaveBeenCalledWith("eng", "agt_ops", {
			paused: false,
		});
	});

	it("offers no Pause or Resume to a bot turned off outside its team", async () => {
		await render(
			profile({ agent: { ...ops, enabled: false }, teams: [team(true)] }),
		);
		expect(header()).toContain("Disabled");
		expect(button("Pause")).toBeUndefined();
		expect(button("Resume")).toBeUndefined();
	});

	it("shows a plain member no Pause, and no description form", async () => {
		await render(profile({ agent: ops, teams: [team(false)] }));
		expect(button("Pause")).toBeUndefined();
		await act(async () => root.unmount());
		host.remove();
		await render(
			profile({ agent: ops, teams: [team(false)], tab: "settings" }),
		);
		expect(document.getElementById("agent-profile-description")).toBeNull();
		expect(host.textContent).toContain("None yet.");
	});

	it("turns read-only once the core refuses a pause with a 403", async () => {
		mocks.updateBot.mockRejectedValue(
			new ApiError("forbidden", "Forbidden.", 403),
		);
		await render(profile({ agent: ops, teams: [team(true)] }));
		await act(async () => button("Pause")?.click());
		expect(button("Pause")).toBeUndefined();
		expect(host.textContent).toContain("Only this team's admins");
		expect(mocks.invalidate).not.toHaveBeenCalled();
	});

	it("says why a resume was refused", async () => {
		mocks.updateBot.mockRejectedValue(
			new ApiError(
				"conflict",
				"This bot was turned off outside its team.",
				409,
			),
		);
		const paused = { ...ops, enabled: false, paused: true };
		await render(profile({ agent: paused, teams: [team(true)] }));
		await act(async () => button("Resume")?.click());
		expect(host.querySelector("[role=alert]")?.textContent).toBeTruthy();
		expect(button("Resume")).toBeDefined();
	});

	it("saves a bot's description for a team admin", async () => {
		mocks.updateBot.mockResolvedValue({ ...ops, description: "Ships it" });
		await render(profile({ agent: ops, teams: [team(true)], tab: "settings" }));
		await type(
			document.getElementById(
				"agent-profile-description",
			) as HTMLTextAreaElement,
			"Ships it",
		);
		const form = document
			.getElementById("agent-profile-description")
			?.closest("form");
		await act(async () => form?.requestSubmit());
		expect(mocks.updateBot).toHaveBeenCalledWith("eng", "agt_ops", {
			description: "Ships it",
		});
		expect(form?.querySelector("output")?.textContent).toBe("Saved.");
	});
});

describe("asking a team bot", () => {
	it("starts a chat with the bot and opens it", async () => {
		mocks.start.mockResolvedValue({ id: "cnv_7" });
		await render(profile({ agent: ops }));
		await act(async () => button("Ask")?.click());
		await type(
			document.getElementById("agent-ask") as HTMLTextAreaElement,
			"  Deploy the docs  ",
		);
		await act(async () => button("Send")?.click());
		expect(mocks.start).toHaveBeenCalledWith("Deploy the docs", "agt_ops");
		expect(mocks.navigate).toHaveBeenCalledWith({
			to: "/agent/$conversationId",
			params: { conversationId: "cnv_7" },
		});
	});

	it("says why a chat didn't start, and keeps what was typed", async () => {
		mocks.start.mockRejectedValue(
			new ApiError("agent_paused" as never, "This agent is paused.", 409),
		);
		await render(profile({ agent: ops }));
		await act(async () => button("Ask")?.click());
		const box = document.getElementById("agent-ask") as HTMLTextAreaElement;
		await type(box, "Deploy");
		await act(async () => button("Send")?.click());
		expect(document.getElementById("agent-ask-error")?.textContent).toContain(
			"This agent is paused.",
		);
		expect(box.value).toBe("Deploy");
		expect(mocks.navigate).not.toHaveBeenCalled();
	});
});

describe("a bot's Mandates and Approvals", () => {
	const grant = (over: Partial<Grant>): Grant =>
		({
			id: "grt_1",
			principal: { kind: "agent", id: "agt_ops" },
			tool: "web.read_page",
			standing: true,
			state: "active",
			expires_at: "2099-01-31T00:00:00Z",
			...over,
		}) as Grant;

	it("shows the bot's own grants, read-only, and links its team's", async () => {
		await render(
			profile({
				agent: ops,
				tab: "mandates",
				grants: {
					items: [
						grant({}),
						grant({ id: "grt_2", principal: { kind: "agent", id: "agt_x" } }),
					],
				},
			}),
		);
		const lines = Object.fromEntries(
			[...host.querySelectorAll("dl > div")].map((d) => [
				d.querySelector("dt")?.textContent,
				d.querySelector("dd")?.textContent,
			]),
		);
		expect(lines["Runs alone"]).toContain("until");
		expect(lines["Asks first"]).toBe("Nothing.");
		expect(host.querySelector("button[aria-label^=Revoke]")).toBeNull();
		const link = [...host.querySelectorAll("a")].find(
			(a) => a.textContent === "See the team's mandates",
		);
		expect(link?.getAttribute("href")).toBe("/teams/eng");
		expect(link?.getAttribute("data-search")).toBe(
			JSON.stringify({ tab: "mandates" }),
		);
	});

	it("says who can see mandates when the core refuses them", async () => {
		await render(
			profile({
				agent: ops,
				tab: "mandates",
				grants: { error: new ApiError("forbidden", "No.", 403) },
			}),
		);
		expect(host.textContent).toContain(
			"Only admins of Acme can see mandates for now.",
		);
	});

	it("has no Mandates tab for a personal agent", async () => {
		await render(profile({ tab: "mandates" }));
		expect(
			[...host.querySelectorAll("[role=tab]")].map((t) => t.textContent),
		).not.toContain("Mandates");
		expect(host.querySelector("[aria-selected=true]")?.textContent).toBe(
			"Overview",
		);
	});

	it("lists the agent's asks, each opening its approval", async () => {
		const ask = (id: string, state: Approval["state"]): Approval =>
			({
				id,
				agent: ops,
				tool: "web.read_page",
				args: { url: "https://acme.com" },
				effect: "read",
				requested_by: bob,
				requested_at: minutesAgo(5),
				expires_at: minutesAgo(-60),
				state,
				decided_by: state === "pending" ? null : ann,
				decided_at: null,
				can_decide: false,
				conversation: null,
			}) as Approval;
		await render(
			profile({
				agent: ops,
				tab: "approvals",
				approvals: [ask("apr_2", "pending"), ask("apr_1", "denied")],
			}),
		);
		const links = [...host.querySelectorAll("li a")];
		expect(links.map((a) => a.getAttribute("href"))).toEqual([
			"/approvals/apr_2",
			"/approvals/apr_1",
		]);
		expect(links[1].textContent).toContain("Denied by Ann");
		expect(links[0].textContent).toContain("Asked by Bob");
	});

	it("says when there are none, and when they didn't load", async () => {
		await render(profile({ agent: ops, tab: "approvals", approvals: [] }));
		expect(host.textContent).toContain("No asks for approval you can see yet.");
		await act(async () => root.unmount());
		host.remove();
		await render(profile({ agent: ops, tab: "approvals", approvals: null }));
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"This agent's approvals couldn't be loaded.",
		);
	});
});

describe("All agents", () => {
	it("lists the viewer's own agent first, each linking to its profile", async () => {
		await render(
			createElement(AgentsList, {
				agents: [ops, { ...juno }],
				week,
				pending: [],
				chats: [],
				me: me("member"),
			}),
		);
		const rows = [...host.querySelectorAll("li")].map((li) => li.textContent);
		expect(rows[0]).toContain("Juno");
		expect(rows[0]).toContain("Your agent");
		expect(rows[0]).toContain("Idle");
		expect(rows[0]).toContain("Last run");
		expect(rows[1]).toContain("Bot of Engineering");
		expect(
			[...host.querySelectorAll("li a")].map((a) => a.getAttribute("href")),
		).toEqual(["/agents/agt_ann", "/agents/agt_ops"]);
	});

	it("marks a disabled agent, and one with nothing this week", async () => {
		await render(
			createElement(AgentsList, {
				agents: [{ ...ops, id: "agt_old", enabled: false }],
				week,
				pending: [],
				chats: [],
				me: me("member"),
			}),
		);
		const row = host.querySelector("li")?.textContent;
		expect(row).toContain("Disabled");
		expect(row).toContain("No runs in the last 7 days");
	});

	it("says when there are none, and when last runs didn't load", async () => {
		await render(
			createElement(AgentsList, {
				agents: [],
				week: null,
				pending: [],
				chats: [],
				me: me("member"),
			}),
		);
		expect(host.textContent).toContain("No agents yet.");
		expect(host.querySelector("[role=alert]")?.textContent).toContain(
			"Last runs couldn't be loaded.",
		);
	});
});

describe("an agent that can't be shown", () => {
	it("is final when gone or refused, and can be tried again otherwise", async () => {
		await render(
			createElement(AgentUnavailable, {
				error: new ApiError("not_found", "Not found.", 404),
				what: "agent",
			}),
		);
		expect(host.textContent).toContain(
			"This agent doesn't exist, or you can't see it.",
		);
		expect(host.querySelector("a")?.getAttribute("href")).toBe("/agents");
		await act(async () => root.unmount());
		host.remove();
		await render(
			createElement(AgentUnavailable, {
				error: new ApiError("internal", "Oops.", 500),
				what: "list",
			}),
		);
		const retry = host.querySelector("button");
		expect(retry?.textContent).toBe("Try again");
		await act(async () => retry?.click());
		expect(mocks.invalidate).toHaveBeenCalled();
	});
});
