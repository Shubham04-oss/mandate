// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamSpaceData } from "#/components/team/team-space.tsx";
import type {
	Activity,
	Agent,
	Grant,
	Me,
	Role,
	Team,
	TeamDetail,
	TeamMember,
} from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({
	create: vi.fn(),
	invalidate: vi.fn(),
	navigate: vi.fn(),
	revoke: vi.fn(),
	grant: vi.fn(),
	addBot: vi.fn(),
	changeBot: vi.fn(),
	removeBot: vi.fn(),
	start: vi.fn(),
	toast: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			org: {
				team: {
					create: mocks.create,
					agents: {
						create: mocks.addBot,
						update: mocks.changeBot,
						remove: mocks.removeBot,
					},
				},
			},
			grants: { create: mocks.grant, revoke: mocks.revoke },
			conversations: { start: mocks.start },
		},
	};
});
vi.mock("sonner", () => ({ toast: mocks.toast }));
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
		children: ReactNode;
	}) =>
		createElement(
			"a",
			{
				...rest,
				href: Object.entries(params).reduce(
					(path, [k, v]) => path.replace(`$${k}`, v),
					to,
				),
				"data-search":
					typeof search === "function" ? JSON.stringify(search({})) : undefined,
			},
			children,
		),
	useRouter: () => ({ invalidate: mocks.invalidate }),
	useNavigate: () => mocks.navigate,
}));

const { TeamsList, TeamView, TeamUnavailable } = await import(
	"./team-pages.tsx"
);
const { ApiError } = await import("#/lib/api/index.ts");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const person = (
	id: string,
	role: TeamMember["role"] = "member",
	approver = false,
): TeamMember => ({
	id,
	name: `${id[0].toUpperCase()}${id.slice(1)}`,
	email: `${id}@example.com`,
	role,
	approver,
});

const team = (over: Partial<TeamDetail> = {}): TeamDetail => ({
	id: "eng",
	name: "Engineering",
	source: "manual",
	approvals: "any_member",
	is_admin: false,
	can_manage: false,
	members: [person("ann", "admin", true), person("bob")],
	...over,
});

const summary = (t: TeamDetail): Team => ({
	...t,
	members: t.members.length,
});

const me = (role: Role): Me => ({
	person: { id: "ann", name: "Ann", email: "ann@example.com" },
	org: { id: "org_1", name: "Acme", summary: null },
	orgs: [],
	mfa_enabled: false,
	is_admin: role !== "member",
	role,
	teams: [{ id: "eng", name: "Engineering" }],
});

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	for (const m of Object.values(mocks)) m.mockReset();
	mocks.invalidate.mockResolvedValue(undefined);
	mocks.navigate.mockResolvedValue(undefined);
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	document.body.innerHTML = "";
});

const settle = () =>
	act(async () => {
		await new Promise((r) => setTimeout(r, 50));
	});

async function render(node: ReactNode) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root.render(node));
}

const buttons = (label: RegExp) =>
	[...document.querySelectorAll("button")].filter((b) =>
		label.test(b.getAttribute("aria-label") ?? b.textContent ?? ""),
	);
const links = () =>
	[...host.querySelectorAll("a")].map((a) => [
		a.textContent,
		a.getAttribute("href"),
	]);

const space = (over: Partial<TeamSpaceData> = {}): TeamSpaceData => ({
	bots: { items: [] },
	activity: [],
	grants: { items: [] },
	...over,
});

const view = (
	props: Partial<Parameters<typeof TeamView>[0]> &
		Pick<Parameters<typeof TeamView>[0], "team" | "me">,
) => createElement(TeamView, { tab: "members", data: space(), ...props });

const ops = team({
	id: "ops",
	name: "Operations",
	source: "directory",
	approvals: "approvers",
	members: [person("dee")],
});

describe("the Teams page", () => {
	it("lists each team with its size and approvals rule, linking to its page", async () => {
		await render(
			createElement(TeamsList, {
				teams: [summary(team({ is_admin: true })), summary(ops)],
				me: me("member"),
				onCreated: () => {},
			}),
		);
		const rows = [...host.querySelectorAll("li")].map((li) => li.textContent);
		expect(rows[0]).toContain("2 members · Anyone in the team approves");
		expect(rows[0]).toContain("You're a team admin");
		expect(rows[1]).toContain("1 member · Only approvers approve");
		expect(rows[1]).toContain("Managed by your directory");
		expect(
			[...host.querySelectorAll("li a")].map((a) => a.getAttribute("href")),
		).toEqual(["/teams/eng", "/teams/ops"]);
	});

	it("says when there are no teams yet", async () => {
		await render(
			createElement(TeamsList, {
				teams: [],
				me: me("member"),
				onCreated: () => {},
			}),
		);
		expect(host.textContent).toContain("No teams yet.");
		expect(host.querySelector("li")).toBeNull();
	});

	it("offers New team only to org owners and admins", async () => {
		await render(
			createElement(TeamsList, {
				teams: [],
				me: me("member"),
				onCreated: () => {},
			}),
		);
		expect(buttons(/^New team$/)).toHaveLength(0);
		await act(async () => root.unmount());
		host.remove();
		await render(
			createElement(TeamsList, {
				teams: [],
				me: me("admin"),
				onCreated: () => {},
			}),
		);
		expect(buttons(/^New team$/)).toHaveLength(1);
	});

	async function createTeam(name: string) {
		await act(async () => buttons(/^New team$/)[0].click());
		await settle();
		const input = document.getElementById("team-name") as HTMLInputElement;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(input, name);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const submit = [
			...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button"),
		].find((b) => b.textContent === "Create team");
		await act(async () => submit?.click());
		await settle();
	}

	it("creates a team through the same dialog as Settings, then opens it", async () => {
		const made = team({ id: "design", name: "Design", members: [] });
		mocks.create.mockResolvedValue(made);
		const onCreated = vi.fn();
		await render(
			createElement(TeamsList, { teams: [], me: me("owner"), onCreated }),
		);
		await createTeam("Design");
		expect(mocks.create).toHaveBeenCalledWith("Design");
		expect(onCreated).toHaveBeenCalledWith(made);
	});

	it("hides New team once the core refuses it", async () => {
		mocks.create.mockRejectedValue(
			new ApiError("forbidden", "Forbidden.", 403),
		);
		const onCreated = vi.fn();
		await render(
			createElement(TeamsList, { teams: [], me: me("admin"), onCreated }),
		);
		await createTeam("Design");
		expect(document.getElementById("team-name-error")?.textContent).toBe(
			"Only org owners and admins create teams, and team admins rename their own.",
		);
		expect(
			[...host.querySelectorAll("button")].filter(
				(b) => b.textContent === "New team",
			),
		).toHaveLength(0);
		expect(onCreated).not.toHaveBeenCalled();
	});
});

describe("a team's page", () => {
	it("shows its members and who approves, with nothing to change", async () => {
		await render(view({ team: team(), me: me("member") }));
		expect(host.querySelector("h2")?.textContent).toBe("Engineering");
		expect(host.textContent).toContain("2 members");
		const rows = [...host.querySelectorAll("li")].map((li) => li.textContent);
		expect(rows[0]).toContain("Ann");
		expect(rows[0]).toContain("You");
		expect(rows[0]).toContain("Team admin · Approver");
		expect(rows[1]).toContain("Bob");
		expect(rows[1]).toContain("bob@example.com");
		expect(rows[1]).toContain("Member");
		expect(host.textContent).toContain("Anyone in the team approves");
		expect(host.querySelectorAll("button")).toHaveLength(0);
		expect(host.querySelector("[role=switch]")).toBeNull();
		// someone who can't manage it isn't sent to change it
		expect(links()).toEqual([
			["Teams", "/teams"],
			["Overview", "."],
			["Bots", "."],
			["Mandates", "."],
			["Members", "."],
		]);
	});

	it("sends someone who manages it to Settings to make changes", async () => {
		await render(
			view({
				team: team({ can_manage: true }),
				me: me("member"),
			}),
		);
		const manage = [...host.querySelectorAll("a")].find(
			(a) => a.textContent === "Manage in Settings",
		);
		expect(manage?.getAttribute("data-search")).toBe(
			JSON.stringify({ settings: "teams" }),
		);
	});

	it("warns when only approvers approve and there are none", async () => {
		await render(
			view({
				team: team({
					approvals: "approvers",
					members: [person("ann"), person("bob")],
				}),
				me: me("member"),
			}),
		);
		expect(host.textContent).toContain("Only approvers approve");
		expect(host.textContent).toContain(
			"No one is an approver yet, so no one can approve this team's bots' requests.",
		);
	});

	it("says when no one is in it yet", async () => {
		await render(
			view({
				team: team({ members: [] }),
				me: me("member"),
			}),
		);
		expect(host.textContent).toContain("No members");
		expect(host.textContent).toContain("No one is in this team yet.");
		expect(host.querySelector("li")).toBeNull();
	});
});

const bot = (id: string, enabled = true): Agent => ({
	id,
	name: `${id} bot`,
	kind: "team",
	owner: { id: "eng", name: "Engineering" },
	enabled,
});

const step = (id: string, agent: Agent, member: string): Activity => ({
	id,
	at: new Date().toISOString(),
	agent,
	member: { id: member, name: member, email: null },
	tool: "web.read_page",
	decision: "run",
});

const grant = (id: string, over: Partial<Grant> = {}): Grant => ({
	id,
	principal: { kind: "team", id: "eng" },
	tool: "web.read_page",
	standing: false,
	expires_at: new Date(Date.now() + 86_400_000 * 5).toISOString(),
	state: "active",
	granted_by: { id: "ann", name: "Ann", email: null },
	reason: null,
	...over,
});

const forbidden = () => new ApiError("forbidden", "Forbidden.", 403);
const tabsNow = () =>
	[...host.querySelectorAll("nav a")].map((a) => [
		a.textContent,
		a.getAttribute("aria-current"),
	]);
const sections = () =>
	[...host.querySelectorAll("h3")].map((h) => h.textContent);

describe("a team's space", () => {
	it("opens on the Overview: its bots, its mandates in brief, and its activity", async () => {
		const ops = bot("ops");
		const paused = bot("night", false);
		const elsewhere = { ...bot("sales"), owner: { id: "s", name: "Sales" } };
		await render(
			view({
				team: team(),
				me: me("member"),
				tab: "overview",
				data: space({
					bots: { items: [ops, paused] },
					activity: [
						step("a1", ops, "zed"),
						step("a2", elsewhere, "zed"),
						step("a3", elsewhere, "bob"),
					],
					grants: { items: [grant("g1"), grant("g2", { standing: true })] },
				}),
			}),
		);
		expect(tabsNow()).toEqual([
			["Overview", "page"],
			["Bots", null],
			["Mandates", null],
			["Members", null],
		]);
		expect(sections()).toEqual(["Bots", "Mandates", "Activity"]);
		expect(host.textContent).toContain("ops bot");
		expect(host.textContent).toContain("Active");
		expect(host.textContent).toContain("night bot");
		expect(host.textContent).toContain("Paused");
		expect(host.textContent).toContain("Runs alone 1");
		expect(host.textContent).toContain("Asks first 1");
		// every row the core returned: it scopes `?team=` itself, shared chats included
		expect(host.querySelectorAll("section:last-of-type li")).toHaveLength(3);
	});

	it("says team admins add bots in the Bots tab when it has none", async () => {
		await render(view({ team: team(), me: me("member"), tab: "overview" }));
		expect(host.textContent).toContain(
			"No bots yet. Team admins add them in the Bots tab.",
		);
		// nothing to ask
		expect(host.querySelector("input")).toBeNull();
	});

	it("shows an org admin the three lines for the team and each bot, with grant and revoke", async () => {
		mocks.revoke.mockResolvedValue(undefined);
		await render(
			view({
				team: team(),
				me: me("admin"),
				tab: "mandates",
				data: space({
					bots: { items: [bot("ops")] },
					grants: {
						items: [
							grant("g1"),
							grant("g2", {
								principal: { kind: "agent", id: "ops" },
								tool: "web.submit_form",
								standing: true,
							}),
						],
					},
				}),
			}),
		);
		expect(sections()).toEqual(["Engineering", "ops bot"]);
		const [eng, ops] = [...host.querySelectorAll("section")];
		expect(eng.textContent).toContain("Asks firstRead a web page");
		expect(ops.textContent).toContain("Runs aloneSubmit a form");
		expect(host.querySelectorAll("form")).toHaveLength(2);
		await act(async () => buttons(/Revoke Read a web page/)[0].click());
		expect(mocks.revoke).toHaveBeenCalledWith("g1");
		expect(mocks.invalidate).toHaveBeenCalled();
	});

	it("tells a plain member why they can't see or change mandates", async () => {
		await render(
			view({
				team: team(),
				me: me("member"),
				tab: "mandates",
				data: space({ grants: { error: forbidden() } }),
			}),
		);
		expect(host.textContent).toContain(
			"Only admins of Acme can see and change mandates for now.",
		);
		expect(buttons(/Revoke|Allow/)).toHaveLength(0);
		expect(host.querySelector("form")).toBeNull();
	});

	it("turns read-only, saying why, once the core refuses a revoke", async () => {
		mocks.revoke.mockRejectedValue(forbidden());
		await render(
			view({
				team: team(),
				me: me("admin"),
				tab: "mandates",
				data: space({ grants: { items: [grant("g1")] } }),
			}),
		);
		await act(async () => buttons(/Revoke/)[0].click());
		await settle();
		expect(host.textContent).toContain(
			"Only admins of Acme can grant or revoke mandates for now.",
		);
		expect(host.querySelector("[role=alert]")).not.toBeNull();
		expect(buttons(/Revoke|Allow/)).toHaveLength(0);
		// the grant still shows
		expect(host.textContent).toContain("Read a web page");
	});

	it("offers to try again when the grants didn't load", async () => {
		await render(
			view({
				team: team(),
				me: me("admin"),
				tab: "mandates",
				data: space({
					grants: { error: new ApiError("unavailable", "Down.", 503) },
				}),
			}),
		);
		await act(async () => buttons(/Try again/)[0].click());
		expect(mocks.invalidate).toHaveBeenCalled();
	});
});

const typeInto = async (
	el: HTMLInputElement | HTMLTextAreaElement,
	value: string,
) =>
	act(async () => {
		const proto =
			el instanceof HTMLTextAreaElement
				? HTMLTextAreaElement.prototype
				: HTMLInputElement.prototype;
		Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
		el.dispatchEvent(new Event("input", { bubbles: true }));
	});
const dialogButton = (text: string) =>
	[
		...document.querySelectorAll<HTMLButtonElement>(
			"[role=dialog] button, [role=alertdialog] button",
		),
	].find((b) => b.textContent === text);
const described = (id: string, description: string): Agent => ({
	...bot(id),
	description,
	paused: false,
});
const pausedBot = (id: string): Agent => ({
	...bot(id, false),
	paused: true,
});

describe("a team's Bots tab", () => {
	const bots = () => [described("ops", "Watches deploys"), pausedBot("night")];
	const asAdmin = (items: Agent[] = bots()) =>
		view({
			team: team({ can_manage: true }),
			me: me("member"),
			tab: "bots",
			data: space({ bots: { items } }),
		});

	it("lists each bot with its description and status, and says a new bot has no tools", async () => {
		await render(asAdmin());
		const rows = [...host.querySelectorAll("li")].map((li) => li.textContent);
		expect(rows[0]).toContain("ops bot");
		expect(rows[0]).toContain("Watches deploys");
		expect(rows[0]).toContain("Active");
		expect(rows[1]).toContain("night bot");
		expect(rows[1]).toContain("Paused");
		expect(host.textContent).toContain("A new bot starts with no tools.");
		const mandates = [...host.querySelectorAll("a")].find((a) =>
			a.textContent?.includes("Give it tools in Mandates"),
		);
		expect(mandates?.getAttribute("data-search")).toBe(
			JSON.stringify({ tab: "mandates" }),
		);
	});

	it("lets a team admin create a bot with a name and a description", async () => {
		mocks.addBot.mockResolvedValue(described("docs", "Answers docs questions"));
		await render(asAdmin());
		await act(async () => buttons(/^New bot$/)[0].click());
		await settle();
		await typeInto(
			document.getElementById("bot-name") as HTMLInputElement,
			"  Docs bot ",
		);
		await typeInto(
			document.getElementById("bot-description") as HTMLTextAreaElement,
			"Answers docs questions",
		);
		await act(async () => dialogButton("Create bot")?.click());
		await settle();
		expect(mocks.addBot).toHaveBeenCalledWith("eng", {
			name: "Docs bot",
			description: "Answers docs questions",
		});
		expect(mocks.invalidate).toHaveBeenCalled();
		expect(document.querySelector("[role=dialog]")).toBeNull();
	});

	it("asks for a name before creating a bot", async () => {
		await render(asAdmin());
		await act(async () => buttons(/^New bot$/)[0].click());
		await settle();
		await act(async () => dialogButton("Create bot")?.click());
		expect(document.getElementById("bot-name-error")?.textContent).toBe(
			"Give the bot a name of 1 to 40 characters.",
		);
		expect(mocks.addBot).not.toHaveBeenCalled();
	});

	it("lets a team admin rename a bot and change its description", async () => {
		mocks.changeBot.mockResolvedValue(described("ops", ""));
		await render(asAdmin());
		await act(async () => buttons(/^Edit ops bot$/)[0].click());
		await settle();
		const name = document.getElementById("bot-name") as HTMLInputElement;
		expect(name.value).toBe("ops bot");
		await typeInto(name, "Deploy bot");
		await typeInto(
			document.getElementById("bot-description") as HTMLTextAreaElement,
			"",
		);
		await act(async () => dialogButton("Save")?.click());
		await settle();
		// an empty description clears it
		expect(mocks.changeBot).toHaveBeenCalledWith("eng", "ops", {
			name: "Deploy bot",
			description: "",
		});
		expect(mocks.invalidate).toHaveBeenCalled();
	});

	it("lets a team admin pause a bot and resume a paused one", async () => {
		mocks.changeBot.mockResolvedValue(bot("ops"));
		await render(asAdmin());
		expect(buttons(/^Resume ops bot$/)).toHaveLength(0);
		await act(async () => buttons(/^Pause ops bot$/)[0].click());
		expect(mocks.changeBot).toHaveBeenCalledWith("eng", "ops", {
			paused: true,
		});
		await act(async () => buttons(/^Resume night bot$/)[0].click());
		expect(mocks.changeBot).toHaveBeenCalledWith("eng", "night", {
			paused: false,
		});
		expect(mocks.invalidate).toHaveBeenCalledTimes(2);
	});

	it("offers no Resume for a bot turned off outside its team", async () => {
		await render(asAdmin([{ ...bot("old", false), paused: false }]));
		expect(host.textContent).toContain("Turned off");
		expect(buttons(/^(Resume|Pause) old bot$/)).toHaveLength(0);
		expect(buttons(/^Remove old bot$/)).toHaveLength(1);
	});

	it("removes a bot only after a confirm that says its pending approvals are cancelled", async () => {
		mocks.removeBot.mockResolvedValue(undefined);
		await render(asAdmin());
		await act(async () => buttons(/^Remove ops bot$/)[0].click());
		await settle();
		const confirm = document.querySelector("[role=alertdialog]");
		expect(confirm?.textContent).toContain("Remove ops bot?");
		expect(confirm?.textContent).toContain(
			"Its pending approvals are cancelled",
		);
		expect(mocks.removeBot).not.toHaveBeenCalled();
		await act(async () => dialogButton("Remove bot")?.click());
		await settle();
		expect(mocks.removeBot).toHaveBeenCalledWith("eng", "ops");
		expect(mocks.invalidate).toHaveBeenCalled();
	});

	it("shows a plain member the bots read-only, saying why", async () => {
		await render(
			view({
				team: team(),
				me: me("member"),
				tab: "bots",
				data: space({ bots: { items: bots() } }),
			}),
		);
		expect(host.textContent).toContain("ops bot");
		expect(host.textContent).toContain(
			"Only this team's admins and org admins can add or change its bots.",
		);
		expect(host.querySelectorAll("button")).toHaveLength(0);
	});

	it("shows the core's reason when it refuses the list", async () => {
		await render(
			view({
				team: team(),
				me: me("member"),
				tab: "bots",
				data: space({ bots: { error: forbidden() } }),
			}),
		);
		expect(host.textContent).toContain(
			"Only this team's members and org admins can see its bots.",
		);
		expect(host.querySelectorAll("button")).toHaveLength(0);
	});

	it("turns read-only, saying why, once the core refuses a change", async () => {
		mocks.changeBot.mockRejectedValue(forbidden());
		await render(asAdmin());
		await act(async () => buttons(/^Pause ops bot$/)[0].click());
		await settle();
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"Only this team's admins and org admins can change its bots.",
		);
		expect(host.textContent).toContain(
			"Only this team's admins and org admins can add or change its bots.",
		);
		expect(buttons(/^(New bot|Edit|Pause|Resume|Remove)/)).toHaveLength(0);
		// the bots still show
		expect(host.textContent).toContain("ops bot");
	});

	it("says when the team has no bots yet", async () => {
		await render(asAdmin([]));
		expect(host.textContent).toContain("No bots yet.");
		expect(buttons(/^New bot$/)).toHaveLength(1);
	});
});

describe("asking a team bot from the Overview", () => {
	const overview = (items: Agent[], t: TeamDetail = team()) =>
		view({
			team: t,
			me: me("member"),
			tab: "overview",
			data: space({ bots: { items } }),
		});
	const askBox = () =>
		host.querySelector<HTMLInputElement>('input[aria-label^="Ask "]');

	it("asks the first active bot and opens the chat with it", async () => {
		mocks.start.mockResolvedValue({ id: "cnv_1" });
		await render(overview([pausedBot("night"), bot("ops"), bot("docs")]));
		const box = askBox();
		// a paused bot is never the one asked
		expect(box?.getAttribute("aria-label")).toBe("Ask ops bot");
		if (!box) throw new Error("no composer");
		await typeInto(box, "What broke last night?");
		await act(async () =>
			box
				.closest("form")
				?.dispatchEvent(
					new Event("submit", { bubbles: true, cancelable: true }),
				),
		);
		await settle();
		expect(mocks.start).toHaveBeenCalledWith("What broke last night?", "ops");
		expect(mocks.navigate).toHaveBeenCalledWith({
			to: "/agent/$conversationId",
			params: { conversationId: "cnv_1" },
		});
	});

	it("offers nothing to ask while every bot is paused", async () => {
		await render(overview([pausedBot("night")]));
		expect(askBox()).toBeNull();
		expect(host.textContent).toContain("night bot");
	});

	it("offers nothing to ask to someone outside the team", async () => {
		await render(overview([bot("ops")], team({ members: [person("bob")] })));
		expect(askBox()).toBeNull();
	});

	it("links each bot to its profile", async () => {
		await render(overview([bot("ops"), pausedBot("night")]));
		const profiles = links().filter(([, href]) => href?.startsWith("/agents/"));
		expect(profiles).toEqual([
			["ops botActive", "/agents/ops"],
			["night botPaused", "/agents/night"],
		]);
	});

	it("gives the core's reason when it won't list the team's bots", async () => {
		await render(
			view({
				team: team(),
				me: me("member"),
				tab: "overview",
				data: space({ bots: { error: forbidden() } }),
			}),
		);
		expect(host.textContent).toContain(
			"Only this team's members and org admins can see its bots.",
		);
		expect(askBox()).toBeNull();
	});
});

describe("when a team can't be shown", () => {
	it("says so plainly for a team the core refuses or doesn't know", async () => {
		await render(
			createElement(TeamUnavailable, {
				error: new ApiError("forbidden", "Forbidden.", 403),
				what: "team",
			}),
		);
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"You don't have access to this team.",
		);
		expect(links()).toEqual([["All teams", "/teams"]]);
		// nothing to retry: the answer won't change
		expect(buttons(/^Try again$/)).toHaveLength(0);
		await act(async () => root.unmount());
		host.remove();
		await render(
			createElement(TeamUnavailable, {
				error: new ApiError("not_found", "Not found.", 404),
				what: "team",
			}),
		);
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"This team doesn't exist, or it was deleted.",
		);
	});

	it("offers to try again when the list didn't load", async () => {
		await render(
			createElement(TeamUnavailable, {
				error: new ApiError("internal", "Something broke.", 500),
				what: "list",
			}),
		);
		await act(async () => buttons(/^Try again$/)[0].click());
		expect(mocks.invalidate).toHaveBeenCalled();
		await act(async () => root.unmount());
		host.remove();
		await render(
			createElement(TeamUnavailable, {
				error: new ApiError("forbidden", "Forbidden.", 403),
				what: "list",
			}),
		);
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"You don't have access to the teams here.",
		);
		expect(links()).toEqual([]);
	});
});
