// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Conversation, Me, ToolApp } from "#/lib/api/index.ts";
import type { SidebarData } from "./sidebar.tsx";

const mocks = vi.hoisted(() => ({ apps: vi.fn() }));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return { ...mod, api: { tools: { apps: mocks.apps } } };
});
// A link as the router would write it; the search it sets, from an empty address, rides along.
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	Link: ({
		to,
		params = {},
		search,
		activeOptions: _,
		children,
		...rest
	}: {
		to: string;
		params?: Record<string, string>;
		search?: object | ((prev: object) => object);
		activeOptions?: unknown;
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
				"data-search": JSON.stringify(
					typeof search === "function" ? search({}) : (search ?? {}),
				),
			},
			children,
		),
	useRouter: () => ({ invalidate: vi.fn() }),
	useNavigate: () => vi.fn(),
	useSearch: ({ select }: { select: (s: object) => unknown }) => select({}),
	useMatches: ({ select }: { select: (ms: object[]) => unknown }) => select([]),
}));

const { Sidebar } = await import("./sidebar.tsx");
const { SEARCH_LABEL } = await import("#/components/app/command-palette.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ada = { id: "mem_ada", name: "Ada Brennan", email: "ada@example.com" };
const me: Me = {
	person: ada,
	org: { id: "org", name: "Northstar", summary: null },
	orgs: [],
	mfa_enabled: false,
	is_admin: false,
	role: "member",
	teams: [],
};
const atlas: Agent = {
	id: "agt_ada",
	name: "Atlas",
	kind: "personal",
	owner: ada,
	enabled: true,
};
const gmail: ToolApp = {
	slug: "gmail",
	name: "Gmail",
	logo: null,
	description: null,
	actions: 1,
	connectable: true,
	state: { mode: "member", connected: true },
};
const chat = (id: string, title: string, at: string): Conversation => ({
	id,
	title,
	state: "idle",
	channel: "web",
	continued_from: null,
	agent: { id: atlas.id, name: atlas.name },
	pinned: false,
	archived: false,
	created_at: at,
	updated_at: at,
});

let host: HTMLElement;
let root: Root;
const onJump = vi.fn();
const onCollapse = vi.fn();

beforeEach(() => {
	window.localStorage.clear();
	onJump.mockReset();
	onCollapse.mockReset();
	mocks.apps.mockReset().mockResolvedValue({ enabled: [gmail] });
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
});

async function render(chats: Conversation[] = []) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	const data: SidebarData = {
		me,
		agents: [atlas],
		pending: [],
		chats,
		needs: [],
		needsYou: 0,
	};
	await act(async () =>
		root.render(
			createElement(Sidebar, {
				data,
				onApps: vi.fn(),
				settingsOpen: false,
				account: null,
				onJump,
				onCollapse,
			}),
		),
	);
}

const byLabel = (label: string) =>
	host.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const linkTo = (href: string) =>
	[...host.querySelectorAll("a")].find((a) => a.getAttribute("href") === href);

describe("the Personal sidebar", () => {
	it("starts a new chat, searches and collapses in one click", async () => {
		await render();
		expect(linkTo("/agent")?.textContent).toBe("New chat");
		const search = [...host.querySelectorAll("button")].find((b) =>
			b.textContent?.includes(SEARCH_LABEL),
		);
		await act(async () => search?.click());
		expect(onJump).toHaveBeenCalled();
		await act(async () => byLabel("Collapse the sidebar")?.click());
		expect(onCollapse).toHaveBeenCalled();
	});

	it("opens Settings → tools on a connected app from its icon", async () => {
		await render();
		const app = byLabel("Gmail, connected");
		expect(JSON.parse(app?.dataset.search ?? "{}")).toEqual({
			settings: "tools",
			app: "gmail",
		});
	});

	it("tells recent chats of one name apart, and links to Your chats", async () => {
		const at = (h: number) => new Date(2026, 11, 1, h, 5).toISOString();
		await render([
			chat("c1", "Invoice", at(9)),
			chat("c2", "Invoice", at(15)),
			chat("c3", "Trip", at(11)),
		]);
		expect(linkTo("/agent/c1")?.textContent).toMatch(/Invoice9:05/);
		expect(linkTo("/agent/c3")?.textContent).toBe("Trip");
		expect(linkTo("/agent/chats")?.textContent).toBe("Your chats");
	});
});
