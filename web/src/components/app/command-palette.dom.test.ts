// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation, DirectoryNode, Team } from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({
	chats: vi.fn(),
	teams: vi.fn(),
	search: vi.fn(),
	navigate: vi.fn(),
	track: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			conversations: { list: mocks.chats },
			org: { teams: mocks.teams },
			directory: { search: mocks.search },
		},
	};
});
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	useNavigate: () => mocks.navigate,
}));
vi.mock("#/lib/analytics.ts", async (real) => ({
	...(await real<object>()),
	track: mocks.track,
}));

const { CommandPalette, useCommandPalette } = await import(
	"./command-palette.tsx"
);
const { isApple } = await import("#/lib/shortcuts.ts");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const chat = (over: Partial<Conversation>): Conversation => ({
	id: "cnv_1",
	title: "Chat",
	state: "idle",
	channel: "web",
	continued_from: null,
	pinned: false,
	archived: false,
	created_at: "2026-12-01T09:00:00Z",
	updated_at: "2026-12-01T09:00:00Z",
	...over,
});
const invoices = chat({ id: "cnv_inv", title: "Q3 invoices", pinned: true });
const travel = chat({ id: "cnv_trv", title: "Travel plans" });
const team = (id: string, name: string): Team => ({
	id,
	name,
	source: "manual",
	members: 3,
	approvals: "any_member",
	is_admin: false,
	can_manage: false,
});
const platform = team("team_platform", "Platform");
const finance = team("team_finance", "Finance");
const ana: DirectoryNode = {
	kind: "member",
	id: "mem_ana",
	name: "Ana Shah",
	role: "admin",
	teams: [{ id: "team_platform", name: "Platform" }],
};
const mine: DirectoryNode = {
	kind: "agent",
	id: "agt_ada",
	name: "Atlas",
	agent_kind: "personal",
	owner: { kind: "member", id: "mem_ada", name: "Ada" },
};
const opsBot: DirectoryNode = {
	kind: "agent",
	id: "agt_ops",
	name: "Ops bot",
	agent_kind: "team",
	owner: { kind: "team", id: "team_platform", name: "Platform" },
};
const anasAgent: DirectoryNode = {
	kind: "agent",
	id: "agt_ana",
	name: "Ana's helper",
	agent_kind: "personal",
	owner: { kind: "member", id: "mem_ana", name: "Ana Shah" },
};
const platformNode: DirectoryNode = {
	kind: "team",
	id: "team_platform",
	name: "Platform",
};

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	for (const m of Object.values(mocks)) m.mockReset();
	mocks.chats.mockImplementation(async ({ q }: { q?: string } = {}) => ({
		items: [invoices, travel].filter(
			(c) => !q || c.title.toLowerCase().includes(q.toLowerCase()),
		),
		next: null,
	}));
	mocks.teams.mockResolvedValue({ items: [platform, finance] });
	mocks.search.mockResolvedValue({ items: [] });
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	document.body.innerHTML = "";
});

function Harness() {
	const palette = useCommandPalette();
	return createElement(CommandPalette, {
		...palette,
		viewer: { person: { id: "mem_ada" }, org: { name: "Acme" } },
	});
}

async function render() {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root.render(createElement(Harness)));
}

const pause = () =>
	act(async () => {
		await new Promise((r) => setTimeout(r, 300));
	});

const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");
const box = () =>
	document.querySelector<HTMLInputElement>("[role=dialog] [role=combobox]");
const options = () => [
	...document.querySelectorAll<HTMLElement>("[role=dialog] [role=option]"),
];
const groups = () =>
	[...document.querySelectorAll<HTMLElement>("[role=dialog] [role=group]")]
		.filter((g) => g.querySelector("[role=option]"))
		.map((g) => ({
			label: g.getAttribute("aria-labelledby")
				? document.getElementById(g.getAttribute("aria-labelledby") ?? "")
						?.textContent
				: null,
			rows: [...g.querySelectorAll("[role=option]")].map(
				(o) => o.querySelector("[data-slot=result-label]")?.textContent,
			),
		}));

async function shortcut() {
	await act(async () => {
		window.dispatchEvent(
			new KeyboardEvent("keydown", {
				key: "k",
				metaKey: isApple(),
				ctrlKey: !isApple(),
				bubbles: true,
				cancelable: true,
			}),
		);
	});
}

async function type(text: string) {
	await act(async () => {
		const input = box();
		if (!input) throw new Error("no search box");
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(input, text);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

async function key(k: string) {
	await act(async () => {
		box()?.dispatchEvent(
			new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }),
		);
	});
}

async function open() {
	await render();
	await shortcut();
	await pause();
}

describe("the command palette", () => {
	it("opens on ⌘K or Ctrl+K with recent chats, pinned first, and the main pages", async () => {
		await render();
		expect(dialog()).toBeNull();
		await shortcut();
		await pause();
		expect(dialog()).not.toBeNull();
		expect(box()?.getAttribute("aria-label")).toBe(
			"Search chats, teams, people and agents",
		);
		expect(groups()).toEqual([
			{ label: "Recent chats", rows: ["Q3 invoices", "Travel plans"] },
			{ label: "Pages", rows: ["Home", "Needs you", "Chats", "Activity"] },
		]);
		expect(mocks.chats).toHaveBeenCalledWith({ q: undefined });
		// nothing typed, so the directory isn't asked
		expect(mocks.search).not.toHaveBeenCalled();
		expect(mocks.track).toHaveBeenCalledWith("search_opened");
	});

	it("tells chats of one name apart by when they last moved, and keeps Pinned", async () => {
		mocks.chats.mockResolvedValue({
			items: [
				chat({ id: "a", title: "Invoice", pinned: true }),
				chat({ id: "b", title: "Invoice", updated_at: "2026-12-01T15:30:00Z" }),
				travel,
			],
			next: null,
		});
		await open();
		const hints = options()
			.slice(0, 3)
			.map((o) => o.textContent);
		expect(hints[0]).toMatch(/^Invoice.+ · Pinned$/);
		expect(hints[1]).toMatch(/^Invoice.*\d/);
		expect(hints[2]).toBe("Travel plans");
	});

	it("finds a chat by a word of its title, and Enter opens it", async () => {
		await open();
		await type("i");
		await type("in");
		await type("invoices");
		await pause();
		// one ask for what was typed once the typing paused, not one per key
		expect(mocks.chats.mock.calls.map((c) => c[0])).toEqual([
			{ q: undefined },
			{ q: "invoices" },
		]);
		expect(groups()[0]).toEqual({ label: "Chats", rows: ["Q3 invoices"] });
		expect(box()?.getAttribute("aria-activedescendant")).toBe(options()[0].id);
		await key("Enter");
		expect(mocks.navigate).toHaveBeenCalledWith({
			to: "/agent/$conversationId",
			params: { conversationId: "cnv_inv" },
		});
		expect(dialog()).toBeNull();
		expect(mocks.track).toHaveBeenCalledWith("search_result_opened", {
			type: "chat",
		});
	});

	it("puts teams, then people and agents, in their own groups", async () => {
		mocks.search.mockResolvedValue({
			items: [platformNode, ana, mine, opsBot, anasAgent],
		});
		await open();
		await type("pla");
		await pause();
		expect(mocks.search).toHaveBeenCalledWith("pla");
		expect(groups()).toEqual([
			{ label: "Chats", rows: ["Travel plans"] },
			// from the org's teams, so a team isn't listed twice
			{ label: "Teams", rows: ["Platform"] },
			{
				label: "People and agents",
				rows: ["Ana Shah", "Atlas", "Ops bot", "Ana's helper"],
			},
			// "pla" is in Display too
			{ label: "Pages", rows: ["Display"] },
		]);
	});

	it("opens a team's page, and a chat with your agent or a team bot (agents have no page)", async () => {
		mocks.search.mockResolvedValue({ items: [mine, opsBot, anasAgent] });
		await render();
		for (const label of ["Platform", "Atlas", "Ops bot"]) {
			await shortcut();
			await pause();
			await type("p");
			await pause();
			const row = options().find(
				(o) =>
					o.querySelector("[data-slot=result-label]")?.textContent === label,
			);
			await act(async () => row?.click());
			await pause();
			expect(dialog()).toBeNull();
		}
		expect(mocks.navigate.mock.calls.map((c) => c[0])).toEqual([
			{ to: "/teams/$teamId", params: { teamId: "team_platform" } },
			{ to: "/agent" },
			{ to: "/agent", search: { with: "agt_ops" } },
		]);
		expect(
			mocks.track.mock.calls
				.filter((c) => c[0] === "search_result_opened")
				.map((c) => c[1]),
		).toEqual([{ type: "team" }, { type: "agent" }, { type: "agent" }]);
	});

	it("shows the directory card for someone with no page yet", async () => {
		mocks.search.mockResolvedValue({ items: [ana, anasAgent] });
		await open();
		await type("ana");
		await pause();
		expect(
			document
				.getElementById(box()?.getAttribute("aria-activedescendant") ?? "")
				?.querySelector("[data-slot=result-label]")?.textContent,
		).toBe("Ana Shah");
		await key("Enter");
		expect(mocks.navigate).not.toHaveBeenCalled();
		const card = dialog();
		expect(card?.textContent).toContain("Ana Shah");
		expect(card?.textContent).toContain("Admin");
		expect(card?.textContent).toContain("Platform");
		expect(mocks.track).toHaveBeenCalledWith("search_result_opened", {
			type: "person",
		});
		// back to the results, as they were
		const back = [...(card?.querySelectorAll("button") ?? [])].find(
			(b) => b.textContent === "Back to results",
		);
		await act(async () => back?.click());
		expect(box()?.value).toBe("ana");
	});

	it("opens a settings section from Pages", async () => {
		await open();
		await type("displ");
		await pause();
		expect(groups()).toEqual([{ label: "Pages", rows: ["Display"] }]);
		await key("Enter");
		const [to] = mocks.navigate.mock.calls[0];
		expect(to.to).toBe(".");
		expect(to.search({ panel: "apps" })).toEqual({
			panel: "apps",
			settings: "appearance",
		});
		expect(mocks.track).toHaveBeenCalledWith("search_result_opened", {
			type: "page",
		});
	});

	it("moves with the arrow keys, wrapping round, and Esc closes it", async () => {
		await open();
		const ids = options().map((o) => o.id);
		expect(box()?.getAttribute("aria-activedescendant")).toBe(ids[0]);
		await key("ArrowUp");
		expect(box()?.getAttribute("aria-activedescendant")).toBe(ids.at(-1));
		await key("ArrowDown");
		await key("ArrowDown");
		expect(box()?.getAttribute("aria-activedescendant")).toBe(ids[1]);
		await key("Escape");
		await pause();
		expect(dialog()).toBeNull();
	});

	it("says when nothing matches", async () => {
		await open();
		await type("zzzz");
		await pause();
		expect(options()).toHaveLength(0);
		expect(dialog()?.textContent).toContain("No results");
		expect(document.querySelector("[role=dialog] output")?.textContent).toBe(
			"No results",
		);
	});

	it("drops an answer that comes back after the query changed", async () => {
		let late: (v: unknown) => void = () => {};
		mocks.search.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					late = resolve;
				}),
		);
		await open();
		await type("ana");
		await pause();
		mocks.search.mockResolvedValue({ items: [mine] });
		await type("atlas");
		await pause();
		await act(async () => late({ items: [ana] }));
		expect(groups().find((g) => g.label === "People and agents")?.rows).toEqual(
			["Atlas"],
		);
	});

	it("never sends what was typed with its events", async () => {
		mocks.search.mockResolvedValue({ items: [ana] });
		await open();
		await type("Ana secret plan");
		await pause();
		await key("Enter");
		expect(mocks.track).toHaveBeenCalled();
		expect(JSON.stringify(mocks.track.mock.calls)).not.toMatch(/secret|ana/i);
	});
});
