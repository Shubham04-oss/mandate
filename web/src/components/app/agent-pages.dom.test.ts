// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	Activity,
	Agent,
	Approval,
	Conversation,
	Me,
	Role,
	Schedule,
} from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({
	rename: vi.fn(),
	invalidate: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return { ...mod, api: { agent: { rename: mocks.rename } } };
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
	mocks.rename.mockReset();
	mocks.invalidate.mockReset();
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

	it("shows a team bot, whose Ask is off and says it's coming", async () => {
		await render(
			profile({ agent: ops, pending: [{ agent: ops } as Approval] }),
		);
		expect(header()).toContain("Bot of Engineering");
		expect(header()).toContain("Waiting for approval");
		const ask = [...host.querySelectorAll("button")].find(
			(b) => b.textContent === "Ask",
		);
		expect(ask?.getAttribute("aria-disabled")).toBe("true");
		const hint = document.getElementById(
			ask?.getAttribute("aria-describedby") ?? "",
		);
		expect(hint?.textContent).toBe("Asking a team bot here is coming soon.");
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
