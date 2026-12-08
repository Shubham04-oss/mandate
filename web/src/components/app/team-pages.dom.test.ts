// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamSpaceData } from "#/components/team/team-space.tsx";
import type {
	Activity,
	Agent,
	Grant,
	InboxItem,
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
					typeof search === "function"
						? JSON.stringify(search({}))
						: search
							? JSON.stringify(search)
							: undefined,
				"data-with":
					search && typeof search === "object" && "with" in search
						? String(search.with)
						: undefined,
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
	bots_answer_org: false,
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
	found: {},
	bots: { items: [] },
	activity: [],
	grants: { items: [] },
	teams: null,
	usable: [],
	apps: { items: [] },
	needs: [],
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

	it("says when there are no teams yet, and offers Create team in its place", async () => {
		await render(
			createElement(TeamsList, {
				teams: [],
				me: me("member"),
				onCreated: () => {},
			}),
		);
		expect(host.textContent).toContain(
			"No teams yet. An org owner or admin creates them.",
		);
		expect(host.querySelector("li")).toBeNull();
		expect(buttons(/^(New|Create) team$/)).toHaveLength(0);
		await act(async () => root.unmount());
		host.remove();
		await render(
			createElement(TeamsList, {
				teams: [],
				me: me("admin"),
				onCreated: () => {},
			}),
		);
		// the empty page's own button, not the corner's
		expect(buttons(/^New team$/)).toHaveLength(0);
		expect(buttons(/^Create team$/)).toHaveLength(1);
	});

	it("offers New team only to org owners and admins", async () => {
		await render(
			createElement(TeamsList, {
				teams: [summary(team())],
				me: me("member"),
				onCreated: () => {},
			}),
		);
		expect(buttons(/^New team$/)).toHaveLength(0);
		await act(async () => root.unmount());
		host.remove();
		await render(
			createElement(TeamsList, {
				teams: [summary(team())],
				me: me("admin"),
				onCreated: () => {},
			}),
		);
		expect(buttons(/^New team$/)).toHaveLength(1);
		expect(buttons(/^Create team$/)).toHaveLength(0);
	});

	const submitButton = () =>
		[
			...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button"),
		].find((b) => b.textContent === "Create team");

	async function createTeam(name: string) {
		await act(async () => buttons(/^(New|Create) team$/)[0].click());
		await settle();
		const input = document.getElementById("team-name") as HTMLInputElement;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(input, name);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => submitButton()?.click());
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

	it("holds Create team back until the name has more than spaces", async () => {
		await render(
			createElement(TeamsList, {
				teams: [summary(team())],
				me: me("owner"),
				onCreated: () => {},
			}),
		);
		await act(async () => buttons(/^New team$/)[0].click());
		await settle();
		const input = document.getElementById("team-name") as HTMLInputElement;
		expect(input.placeholder).toBe("e.g. Engineering");
		expect(submitButton()?.getAttribute("aria-disabled")).toBe("true");
		const type = (value: string) =>
			act(async () => {
				Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)?.set?.call(input, value);
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});
		await type("   ");
		expect(submitButton()?.getAttribute("aria-disabled")).toBe("true");
		// Enter on a blank name doesn't reach the core
		await act(async () => input.form?.requestSubmit());
		await settle();
		expect(mocks.create).not.toHaveBeenCalled();
		await type("Design");
		expect(submitButton()?.getAttribute("aria-disabled")).not.toBe("true");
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
			[...host.querySelectorAll("button")].filter((b) =>
				/^(New|Create) team$/.test(b.textContent ?? ""),
			),
		).toHaveLength(0);
		expect(onCreated).not.toHaveBeenCalled();
	});
});

describe("a team's page", () => {
	it("shows its members and who approves, with nothing to change", async () => {
		await render(view({ team: team(), me: me("member") }));
		expect(host.querySelector("h2")?.textContent).toBe("Engineering");
		expect(host.textContent).toContain("2 people · 2 agents · 0 bots");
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
		// someone who can't manage it isn't sent to change it, nor to invite
		expect(links()).toEqual([
			["Overview", "."],
			["Teammates", "."],
			["Their agents", "."],
			["Team bots", "."],
			["Conversations", "."],
			["Memory", "."],
			["Connected", "."],
			["Activity", "."],
			["Ask Bob", "/agent"],
		]);
	});

	it("lets you ask a teammate through your agent, once, but not yourself", async () => {
		await render(view({ team: team(), me: me("member") }));
		const reach = [...host.querySelectorAll("li a")].map((a) => [
			a.getAttribute("aria-label"),
			a.getAttribute("data-search"),
		]);
		expect(reach).toEqual([["Ask Bob", JSON.stringify({ ask: "Bob" })]]);
	});

	it("shows each teammate's agent, yours by its own name and character, theirs by owner and idle", async () => {
		const mine: Agent = {
			id: "agt_ann",
			name: "Atlas",
			kind: "personal",
			owner: { id: "ann", name: "Ann", email: null },
			enabled: true,
			avatar: "rocket",
		};
		await render(
			view({ team: team(), me: me("member"), data: space({ usable: [mine] }) }),
		);
		const rows = [...host.querySelectorAll("li")].map((li) => li.textContent);
		expect(rows[0]).toContain("AtlasIdle");
		expect(rows[1]).toContain("Bob's agentIdle");
	});

	it("finds a teammate by name", async () => {
		await render(view({ team: team(), me: me("member") }));
		await typeInto(
			host.querySelector("input[type=search]") as HTMLInputElement,
			"bo",
		);
		const rows = [...host.querySelectorAll("li")].map((li) => li.textContent);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toContain("Bob");
		await typeInto(
			host.querySelector("input[type=search]") as HTMLInputElement,
			"zed",
		);
		expect(host.textContent).toContain("No teammate matches “zed”.");
	});

	it("offers Invite to org admins only, opening Settings › People", async () => {
		await render(view({ team: team(), me: me("member") }));
		expect(links().some(([text]) => text === "Invite")).toBe(false);
		await act(async () => root.unmount());
		host.remove();
		await render(view({ team: team(), me: me("admin") }));
		const invite = [...host.querySelectorAll("a")].find(
			(a) => a.textContent === "Invite",
		);
		expect(invite?.getAttribute("data-search")).toBe(
			JSON.stringify({ settings: "people" }),
		);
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
		expect(host.textContent).toContain("0 people");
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
const toggle = (name: string) =>
	host.querySelector<HTMLElement>(`[role=switch][aria-label="${name}"]`);

describe("a team's space", () => {
	it("opens on the Overview as the artboard: tiles, teammates, agents, bots, and nothing else", async () => {
		const ops = bot("ops");
		const paused = bot("night", false);
		await render(
			view({
				team: team(),
				me: me("member"),
				tab: "overview",
				data: space({
					bots: { items: [ops, paused] },
					activity: [step("a1", ops, "zed")],
					grants: { items: [grant("g1"), grant("g2", { standing: true })] },
				}),
			}),
		);
		expect(tabsNow()).toEqual([
			["Overview", "page"],
			["Teammates", null],
			["Their agents", null],
			["Team bots", null],
			["Conversations", null],
			["Memory", null],
			["Connected", null],
			["Activity", null],
		]);
		// no ask box, mandates, apps or activity: they live in their own tabs
		// this team first; the viewer's other teams come last
		expect(sections()).toEqual([
			"Teammates",
			"Their agents",
			"Team bots",
			"Your other teams",
		]);
		expect(host.querySelector('input[aria-label^="Ask "]')).toBeNull();
		expect(host.textContent).toContain("2 people · 2 agents · 2 bots");
		// headings carry no counts (ORY-319); each bot shows its own switch
		expect(host.textContent).not.toContain("1 of 2 on");
		expect(host.textContent).toContain("ops bot");
		expect(host.textContent).toContain("night bot");
		expect(host.textContent).toContain("Paused");
	});

	it("shows its activity in the Activity tab", async () => {
		const ops = bot("ops");
		const elsewhere = { ...bot("sales"), owner: { id: "s", name: "Sales" } };
		await render(
			view({
				team: team(),
				me: me("member"),
				tab: "activity",
				data: space({
					activity: [
						step("a1", ops, "zed"),
						step("a2", elsewhere, "zed"),
						step("a3", elsewhere, "bob"),
					],
				}),
			}),
		);
		expect(tabsNow().find(([, on]) => on === "page")?.[0]).toBe("Activity");
		// every row the core returned: it scopes `?team=` itself, shared chats included
		expect(
			host.querySelectorAll('section[aria-labelledby="team-activity-h"] li'),
		).toHaveLength(3);
	});

	it("shows what in this team waits on you, each opening in Needs you", async () => {
		const item = (id: string, teamId: string): InboxItem => ({
			id,
			type: "approval",
			tab: "needs_you",
			created_at: new Date().toISOString(),
			expires_at: null,
			agent: { id: "ops", name: "ops bot" },
			owner: { id: "bob", name: "Bob" },
			team: { id: teamId, name: "x" },
			summary: "",
			tool: "web.read_page",
			grant: null,
			link: null,
			resolution: null,
		});
		await render(
			view({
				team: team(),
				me: me("member"),
				tab: "overview",
				data: space({
					needs: [item("approval:apr_1", "eng"), item("approval:apr_2", "ops")],
				}),
			}),
		);
		const block = host.querySelector('section[aria-labelledby="team-needs-h"]');
		expect(block?.querySelectorAll("li")).toHaveLength(1);
		expect(block?.textContent).toContain("ops bot · For Bob");
		// the whole row is the link, with no Open button and no count
		const open = block?.querySelector("li a");
		expect(open?.textContent).not.toContain("Open");
		expect(block?.querySelector("h3")?.parentElement?.textContent).toBe(
			"Needs youAll",
		);
		expect(open?.getAttribute("href")).toBe(".");
		expect(open?.getAttribute("data-search")).toBe(
			JSON.stringify({ side: "needs", type: "approvals", open: "apr_1" }),
		);
		// nothing waits: no block
		await act(async () => root.unmount());
		host.remove();
		await render(view({ team: team(), me: me("member"), tab: "overview" }));
		expect(
			host.querySelector('section[aria-labelledby="team-needs-h"]'),
		).toBeNull();
	});

	it("shows your other teams as tiles, never the open one, with a Join or create tile while there's room", async () => {
		const viewer = {
			...me("member"),
			teams: [
				{ id: "eng", name: "Engineering" },
				{ id: "ops", name: "Operations" },
			],
		};
		await render(
			view({
				team: team(),
				me: viewer,
				tab: "overview",
				data: space({ teams: [summary(team()), summary(ops)] }),
			}),
		);
		const tiles = [
			...host.querySelectorAll<HTMLAnchorElement>(
				'section[aria-labelledby="team-tiles-h"] a',
			),
		].map((a) => [a.textContent, a.getAttribute("href")]);
		expect(tiles).toEqual([
			["Operations1 person", "/teams/ops"],
			["Join or create a teamTeams share bots, projects and a room", "/teams"],
		]);
		// each tile is painted with a scene, the same for a team every time
		expect(
			host.querySelectorAll('section[aria-labelledby="team-tiles-h"] img'),
		).toHaveLength(1);
	});

	it("keeps at most three tiles, with one heading link to every team when there are more", async () => {
		const viewer = {
			...me("member"),
			teams: ["eng", "a", "b", "c", "d"].map((id) => ({ id, name: id })),
		};
		await render(
			view({ team: team(), me: viewer, tab: "overview", data: space() }),
		);
		const section = host.querySelector(
			'section[aria-labelledby="team-tiles-h"]',
		);
		const imgs = section?.querySelectorAll("img") ?? [];
		expect(imgs).toHaveLength(3);
		const links = [...(section?.querySelectorAll("a") ?? [])].map(
			(a) => a.textContent,
		);
		const heading = [
			...(section?.querySelector("h3")?.parentElement?.querySelectorAll("a") ??
				[]),
		].map((a) => [a.textContent, a.getAttribute("href")]);
		expect(heading).toEqual([["All teams", "/teams"]]);
		expect(links.some((l) => l?.includes("Teams share bots"))).toBe(false);
	});

	it("moves Join or create to the heading when exactly three tiles fill the row", async () => {
		const viewer = {
			...me("member"),
			teams: ["eng", "a", "b", "c"].map((id) => ({ id, name: id })),
		};
		await render(
			view({ team: team(), me: viewer, tab: "overview", data: space() }),
		);
		const section = host.querySelector(
			'section[aria-labelledby="team-tiles-h"]',
		);
		const heading = [
			...(section?.querySelector("h3")?.parentElement?.querySelectorAll("a") ??
				[]),
		].map((a) => [a.textContent, a.getAttribute("href")]);
		expect(heading).toEqual([["Join or create a team", "/teams"]]);
	});

	it("lets a team admin pause a bot from the Overview with its switch", async () => {
		mocks.changeBot.mockResolvedValue(bot("ops"));
		await render(
			view({
				team: team({ can_manage: true }),
				me: me("member"),
				tab: "overview",
				data: space({ bots: { items: [described("ops", "Watches deploys")] } }),
			}),
		);
		const sw = toggle("ops bot");
		expect(sw?.getAttribute("aria-checked")).toBe("true");
		await act(async () => sw?.click());
		expect(mocks.changeBot).toHaveBeenCalledWith("eng", "ops", {
			paused: true,
		});
		expect(mocks.invalidate).toHaveBeenCalled();
	});

	it("filters the agents by whose they are", async () => {
		await render(view({ team: team(), me: me("member"), tab: "agents" }));
		const cards = () =>
			[...host.querySelectorAll("section li")].map((li) =>
				[...li.querySelectorAll("b, small, span:last-child")]
					.map((e) => e.textContent)
					.join("|"),
			);
		expect(cards()).toEqual(["Bob's agent|Bob|Idle", "Your agent|Yours|Idle"]);
		expect(host.textContent).not.toContain("2 · 0 working");
		await act(async () => buttons(/^Yours$/)[0].click());
		expect(cards()).toEqual(["Your agent|Yours|Idle"]);
		expect(buttons(/^Yours$/)[0].getAttribute("aria-pressed")).toBe("true");
		await act(async () => buttons(/^Teammates'$/)[0].click());
		expect(cards()).toEqual(["Bob's agent|Bob|Idle"]);
	});

	it("lists the org's apps that are on, with one link to manage them in Settings", async () => {
		await render(
			view({
				team: team(),
				me: me("member"),
				tab: "apps",
				data: space({
					apps: {
						items: [
							{
								slug: "github",
								name: "GitHub",
								logo: null,
								description: null,
								actions: 10,
								connectable: true,
								state: { mode: "org", connected: true },
							},
						],
					},
				}),
			}),
		);
		expect(host.querySelector("#team-apps-h")?.textContent).toBe(
			"Apps in Acme",
		);
		expect(host.textContent).toContain("GitHubShared account · Connected");
		const manage = [...host.querySelectorAll("a")].filter(
			(a) =>
				a.getAttribute("data-search") === JSON.stringify({ settings: "tools" }),
		);
		expect(manage.map((a) => a.textContent)).toEqual(["Manage apps"]);
	});

	it("says plainly when apps aren't set up or are refused", async () => {
		await render(
			view({
				team: team(),
				me: me("member"),
				tab: "apps",
				data: space({
					apps: { error: new ApiError("unavailable", "Down.", 503) },
				}),
			}),
		);
		expect(host.textContent).toContain("Apps aren't set up here yet.");
		expect(host.querySelector("[role=alert]")).toBeNull();
		await act(async () => root.unmount());
		host.remove();
		await render(
			view({
				team: team(),
				me: me("member"),
				tab: "apps",
				data: space({ apps: { error: forbidden() } }),
			}),
		);
		expect(host.textContent).toContain("Only admins can see this org's apps.");
	});

	it("says team admins add bots in Team bots when it has none", async () => {
		await render(view({ team: team(), me: me("member"), tab: "overview" }));
		expect(host.textContent).toContain(
			"No bots yet. Team admins add them in Team bots.",
		);
		expect(links().some(([text]) => text === "Add a bot")).toBe(false);
	});

	it("lets a team admin add a bot from the Overview, in the same dialog as Team bots", async () => {
		mocks.addBot.mockResolvedValue(bot("docs"));
		await render(
			view({
				team: team({ can_manage: true }),
				me: me("member"),
				tab: "overview",
			}),
		);
		await act(async () => buttons(/^Add a bot$/)[0].click());
		await settle();
		await typeInto(
			document.getElementById("bot-name") as HTMLInputElement,
			"Docs bot",
		);
		await act(async () => dialogButton("Create bot")?.click());
		await settle();
		expect(mocks.addBot).toHaveBeenCalledWith("eng", { name: "Docs bot" });
		expect(mocks.invalidate).toHaveBeenCalled();
		expect(document.querySelector("[role=dialog]")).toBeNull();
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
		// Mandates opens from Team bots, which stays lit, with a way back
		expect(tabsNow()[3]).toEqual(["Team bots", "page"]);
		expect(links()).toContainEqual(["Team bots", "."]);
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
		expect(rows[1]).toContain("night bot");
		expect(rows[1]).toContain("Paused");
		expect(host.textContent).toContain(
			"A new bot starts with no tools. Give it tools in Mandates.",
		);
		// one way to Mandates: the head's link, not a second one in the sentence
		const mandates = [...host.querySelectorAll("a")].filter(
			(a) =>
				a.getAttribute("data-search") === JSON.stringify({ tab: "mandates" }),
		);
		expect(mandates.map((a) => a.textContent)).toEqual(["Mandates"]);
	});

	it("lets a team admin create a bot with a name and a description", async () => {
		mocks.addBot.mockResolvedValue(described("docs", "Answers docs questions"));
		await render(asAdmin());
		await act(async () => buttons(/^Add a bot$/)[0].click());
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
		await act(async () => buttons(/^Add a bot$/)[0].click());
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

	it("lets a team admin pause a bot and resume a paused one with its switch", async () => {
		mocks.changeBot.mockResolvedValue(bot("ops"));
		await render(asAdmin());
		expect(toggle("ops bot")?.getAttribute("aria-checked")).toBe("true");
		expect(toggle("night bot")?.getAttribute("aria-checked")).toBe("false");
		await act(async () => toggle("ops bot")?.click());
		expect(mocks.changeBot).toHaveBeenCalledWith("eng", "ops", {
			paused: true,
		});
		await act(async () => toggle("night bot")?.click());
		expect(mocks.changeBot).toHaveBeenCalledWith("eng", "night", {
			paused: false,
		});
		expect(mocks.invalidate).toHaveBeenCalledTimes(2);
	});

	it("offers no Resume for a bot turned off outside its team", async () => {
		await render(asAdmin([{ ...bot("old", false), paused: false }]));
		expect(host.textContent).toContain("Turned off");
		expect(toggle("old bot")).toBeNull();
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
		expect(host.querySelector("[role=switch]")).toBeNull();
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
		await act(async () => toggle("ops bot")?.click());
		await settle();
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"Only this team's admins and org admins can change its bots.",
		);
		expect(host.textContent).toContain(
			"Only this team's admins and org admins can add or change its bots.",
		);
		expect(buttons(/^(Add a bot|Edit|Remove)/)).toHaveLength(0);
		expect(host.querySelector("[role=switch]")).toBeNull();
		// the bots still show
		expect(host.textContent).toContain("ops bot");
	});

	it("says when the team has no bots yet", async () => {
		await render(asAdmin([]));
		expect(host.textContent).toContain("No bots yet.");
		expect(buttons(/^Add a bot$/)).toHaveLength(1);
	});
});

describe("a team's bots on the Overview", () => {
	const overview = (items: Agent[]) =>
		view({
			team: team(),
			me: me("member"),
			tab: "overview",
			data: space({ bots: { items } }),
		});

	it("links each bot to a chat with it, as agents have no page", async () => {
		await render(overview([bot("ops"), pausedBot("night")]));
		const chats = [...host.querySelectorAll("a")]
			.filter((a) => a.getAttribute("data-with"))
			.map((a) => [a.textContent, a.getAttribute("data-with")]);
		expect(chats).toEqual([
			["ops bot", "ops"],
			["night bot", "night"],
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
