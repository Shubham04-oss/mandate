// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	Agent,
	Dm,
	Me,
	Room,
	TeamDetail,
	TeamMember,
} from "#/lib/api/index.ts";
import type { SidebarData } from "./sidebar.tsx";

const mocks = vi.hoisted(() => ({
	team: vi.fn(),
	search: vi.fn(),
	openDm: vi.fn(),
	navigate: vi.fn(),
	invalidate: vi.fn(),
	toast: vi.fn(),
}));
// whether the test stands on a team's page
const route = vi.hoisted(() => ({ onTeamPage: false }));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			org: { team: { get: mocks.team } },
			directory: { search: mocks.search },
			dms: { open: mocks.openDm },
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
		search: _,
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
			},
			children,
		),
	useRouter: () => ({ invalidate: mocks.invalidate }),
	useNavigate: () => mocks.navigate,
	// Activity's icon reads the address; nothing is open here
	useSearch: ({ select }: { select: (s: object) => unknown }) => select({}),
	// not on a team's page unless a test says so
	useMatches: ({
		select,
	}: {
		select: (ms: { routeId: string }[]) => unknown;
	}) => select(route.onTeamPage ? [{ routeId: "/_app/teams/$teamId" }] : []),
}));

const { TeamSidebar } = await import("./team-view.tsx");
const { readPref, sidebarTeam, sidebarView, writePref } = await import(
	"#/lib/preferences.ts"
);

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ada = { id: "mem_ada", name: "Ada Brennan", email: "ada@example.com" };
const member = (id: string, name: string): TeamMember => ({
	id,
	name,
	email: null,
	role: "member",
	approver: false,
});
const platform: TeamDetail = {
	id: "team_platform",
	name: "Platform",
	source: "manual",
	approvals: "any_member",
	bots_answer_org: false,
	is_admin: false,
	can_manage: false,
	members: [
		member(ada.id, ada.name),
		member("mem_rohan", "Rohan Mehta"),
		member("mem_kenji", "Kenji Sato"),
	],
};
const finance: TeamDetail = {
	...platform,
	id: "team_finance",
	name: "Finance",
	members: [member(ada.id, ada.name)],
};
const me: Me = {
	person: ada,
	org: { id: "org", name: "Northstar", summary: null },
	orgs: [],
	mfa_enabled: false,
	is_admin: false,
	role: "member",
	teams: [
		{ id: "team_platform", name: "Platform" },
		{ id: "team_finance", name: "Finance" },
	],
};
const atlas: Agent = {
	id: "agt_ada",
	name: "Atlas",
	kind: "personal",
	owner: ada,
	enabled: true,
};
const ops: Agent = {
	id: "agt_ops",
	name: "Ops bot",
	kind: "team",
	owner: { id: "team_platform", name: "Platform" },
	enabled: true,
};
const room = (id: string, team: TeamDetail, unread = 0): Room => ({
	id,
	name: id,
	team: { id: team.id, name: team.name },
	unread,
	last_message_at: null,
	created_at: "2026-12-01T09:00:00Z",
});
const rohanDm: Dm = {
	id: "dm_rohan",
	with: { id: "mem_rohan", name: "Rohan Mehta" },
	unread: 1,
	last_message_at: null,
};

const data = (over: Partial<SidebarData> = {}): SidebarData => ({
	me,
	agents: [atlas, ops],
	pending: [],
	chats: [],
	needs: [],
	needsYou: 0,
	rooms: [
		room("launch", platform, 3),
		room("general", platform),
		room("q4-close", finance),
	],
	dms: [rohanDm],
	...over,
});

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	for (const m of Object.values(mocks)) m.mockReset();
	window.localStorage.clear();
	mocks.team.mockImplementation(async (id: string) =>
		id === platform.id ? platform : finance,
	);
	mocks.search.mockResolvedValue({ items: [] });
	mocks.navigate.mockResolvedValue(undefined);
	mocks.invalidate.mockResolvedValue(undefined);
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
});

async function render(d: SidebarData) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			createElement(TeamSidebar, {
				data: d,
				onJump: vi.fn(),
				onCollapse: vi.fn(),
				account: null,
			}),
		),
	);
}

const section = (label: string) =>
	host.querySelector<HTMLElement>(`section[aria-label="${label}"]`);
const links = (el: HTMLElement | null) =>
	[...(el?.querySelectorAll("a") ?? [])].map((a) => a.getAttribute("href"));

describe("the sidebar's Team view", () => {
	it("lists the team's agents, bots, rooms and people from the data", async () => {
		writePref(sidebarTeam(ada.id), "team_platform");
		await render(data());
		expect(section("Agents")?.textContent).toContain("Atlas");
		expect(section("Team bots")?.textContent).toContain("Ops bot");
		expect(links(section("Rooms"))).toEqual([
			"/rooms/general",
			"/rooms/launch",
		]);
		// unread reads as a bold name, never a count (ORY-319)
		expect(section("Rooms")?.textContent).not.toContain("3");
		expect(section("Rooms")?.textContent).toContain("launch, unread");
		// Rohan has a DM; Kenji has none yet, so his row opens one
		expect(links(section("Direct messages"))).toEqual(["/dms/dm_rohan"]);
		expect(section("Direct messages")?.textContent).toContain("Kenji Sato");
	});

	it("switches the team from its own button, and back to Personal from the switch", async () => {
		await render(data());
		// the first team by name until one is picked
		const picker = () =>
			host.querySelector<HTMLButtonElement>('button[aria-label^="Team: "]');
		expect(picker()?.getAttribute("aria-label")).toBe(
			"Team: Finance. Switch team",
		);
		expect(links(section("Rooms"))).toEqual(["/rooms/q4-close"]);
		expect(section("Team bots")).toBeNull();
		await act(async () => picker()?.click());
		const platform = [
			...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
		].find((el) => el.textContent?.includes("Platform"));
		await act(async () => platform?.click());
		expect(links(section("Rooms"))).toEqual([
			"/rooms/general",
			"/rooms/launch",
		]);
		const personal = [
			...host.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
		].find((el) => el.textContent?.includes("Personal"));
		await act(async () => personal?.click());
		expect(readPref(sidebarView(ada.id))).toBe("personal");
		// Personal takes the page home, so no team tab is left behind
		expect(mocks.navigate).toHaveBeenLastCalledWith({ to: "/" });
		const team = [
			...host.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
		].find((el) => el.textContent?.includes("Team"));
		await act(async () => team?.click());
		// Team opens the sidebar's team on its Overview
		expect(mocks.navigate).toHaveBeenLastCalledWith({
			to: "/teams/$teamId",
			params: { teamId: "team_platform" },
		});
	});

	it("opens the picked team's page when a team page is open, so the two agree", async () => {
		route.onTeamPage = true;
		try {
			await render(data());
			await act(async () =>
				host
					.querySelector<HTMLButtonElement>('button[aria-label^="Team: "]')
					?.click(),
			);
			const platform = [
				...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
			].find((el) => el.textContent?.includes("Platform"));
			await act(async () => platform?.click());
			expect(mocks.navigate).toHaveBeenCalledWith({
				to: "/teams/$teamId",
				params: { teamId: "team_platform" },
			});
		} finally {
			route.onTeamPage = false;
		}
	});

	it("marks a team with something that needs the viewer", async () => {
		await render(
			data({
				needs: [
					{
						id: "approval:1",
						type: "approval",
						tab: "needs_you",
						created_at: "2026-12-03T09:00:00Z",
						expires_at: null,
						agent: null,
						owner: null,
						team: { id: "team_platform", name: "Platform" },
						summary: "",
						tool: null,
						grant: null,
						link: null,
						resolution: null,
					},
				],
			}),
		);
		// Finance is open, so the team button says another team needs the viewer
		expect(host.textContent).toContain("another team needs you");
		expect(
			host.querySelector('[role="img"][aria-label*="needs you"]'),
		).toBeNull();
	});

	it("marks a DM that waits on the viewer in gold, without a dot, when nothing is unread", async () => {
		writePref(sidebarTeam(ada.id), "team_platform");
		const need = {
			id: "approval:2",
			type: "approval" as const,
			tab: "needs_you" as const,
			created_at: "2026-12-03T09:00:00Z",
			expires_at: null,
			agent: null,
			owner: { id: "mem_rohan", name: "Rohan Mehta" },
			team: { id: "team_platform", name: "Platform" },
			summary: "",
			tool: null,
			grant: null,
			link: null,
			resolution: null,
		};
		await render(data({ needs: [need], dms: [{ ...rohanDm, unread: 0 }] }));
		const row = section("Direct messages")?.querySelector("a");
		expect(row?.textContent).toContain("Rohan Mehta, needs you");
		expect(row?.querySelector(".text-gold-text")).not.toBeNull();
		expect(row?.querySelector('[role="img"]')).toBeNull();
	});

	it("opens a DM with a teammate who has none yet", async () => {
		writePref(sidebarTeam(ada.id), "team_platform");
		await render(data());
		mocks.openDm.mockResolvedValue({
			id: "dm_kenji",
			with: { id: "mem_kenji", name: "Kenji Sato" },
			unread: 0,
			last_message_at: null,
		});
		const kenji = host.querySelector<HTMLButtonElement>(
			'button[aria-label="Message Kenji Sato"]',
		);
		await act(async () => kenji?.click());
		expect(mocks.openDm).toHaveBeenCalledWith("mem_kenji");
		expect(mocks.navigate).toHaveBeenCalledWith({
			to: "/dms/$dmId",
			params: { dmId: "dm_kenji" },
		});
	});

	it("leaves Rooms and DMs out while there are none to show", async () => {
		writePref(sidebarTeam(ada.id), "team_platform");
		await render(data({ rooms: null, dms: null }));
		expect(section("Rooms")).toBeNull();
		expect(section("Direct messages")).toBeNull();
		await act(async () => root.unmount());
		host.remove();
		// no DMs yet still lists the teammates, to start one
		await render(data({ rooms: [], dms: [] }));
		expect(section("Rooms")).toBeNull();
		expect(section("Direct messages")?.textContent).toContain("Kenji Sato");
	});

	it("lists the DMs once the team's people load, before their agents do", async () => {
		writePref(sidebarTeam(ada.id), "team_platform");
		let people: (t: TeamDetail) => void = () => {};
		mocks.team.mockReturnValue(new Promise((r) => (people = r)));
		mocks.search.mockReturnValue(new Promise(() => {}));
		await render(data());
		// not the DMs alone first, then a longer list that pushes rows down
		expect(section("Direct messages")).toBeNull();
		await act(async () => people(platform));
		expect(section("Direct messages")?.textContent).toContain("Kenji Sato");
	});

	it("lists the DMs alone when the team's people can't load", async () => {
		writePref(sidebarTeam(ada.id), "team_platform");
		mocks.team.mockRejectedValue(new Error("down"));
		await render(data());
		expect(links(section("Direct messages"))).toEqual(["/dms/dm_rohan"]);
		expect(section("Direct messages")?.textContent).not.toContain("Kenji");
	});

	it("offers to create or join a team to someone who has none", async () => {
		await render(data({ me: { ...me, teams: [] }, rooms: [], dms: [] }));
		const join = host.querySelector('a[href="/teams"]');
		expect(join?.textContent).toBe("Create or join a team");
		expect(host.querySelector('button[aria-label^="Team:"]')).toBeNull();
		expect(section("Agents")?.textContent).toContain("Atlas");
	});
});
