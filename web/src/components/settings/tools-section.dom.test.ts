// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DirectoryNode, Grant, NewGrant } from "#/lib/api/index.ts";

const api = vi.hoisted(() => ({
	list: vi.fn(),
	create: vi.fn(),
	revoke: vi.fn(),
	teams: vi.fn(),
	agents: vi.fn(),
	search: vi.fn(),
	byId: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			grants: { list: api.list, create: api.create, revoke: api.revoke },
			org: { teams: api.teams },
			agents: api.agents,
			directory: { search: api.search, byId: api.byId },
		},
	};
});
// One object, as the router keeps its loader data: the section reloads when `me` changes.
const loader = vi.hoisted(() => ({
	me: { person: { id: "ann" }, org: { name: "Acme" }, is_admin: true },
}));
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	getRouteApi: () => ({ useLoaderData: () => loader }),
}));
// The Composio apps below the catalog load on their own; they aren't under test here.
vi.mock("#/components/settings/apps-section.tsx", () => ({
	AppsSection: () => null,
}));

const { ToolsSection } = await import("./tools-section.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION = [
	"web.session.open",
	"web.session.read",
	"web.session.act",
	"web.session.handoff",
	"web.session.close",
];

const grant = (id: string, agent: string, tool: string): Grant => ({
	id,
	principal: { kind: "agent", id: agent },
	tool,
	standing: false,
	expires_at: "2099-01-01T00:00:00Z",
	state: "active",
	granted_by: { id: "ann", name: "Ann", email: null },
	reason: null,
});

const everyone: DirectoryNode[] = [
	{ kind: "member", id: "ann", name: "Ann", role: "owner", teams: [] },
	// past the members list's first page
	{ kind: "member", id: "zed", name: "Zed Far", role: "member", teams: [] },
	{
		kind: "agent",
		id: "agt_ops",
		name: "Ops bot",
		agent_kind: "team",
		owner: { kind: "team", id: "team_platform", name: "Platform" },
	},
];

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	for (const f of Object.values(api)) f.mockReset();
	api.list.mockResolvedValue({ items: [] });
	// the directory finds anyone in the org, not only the lists' first pages
	api.search.mockImplementation(async (q: string) => ({
		items: everyone.filter((n) =>
			n.name.toLowerCase().includes(q.toLowerCase()),
		),
	}));
	api.byId.mockImplementation(async (kind: string, id: string) => {
		const pick = everyone.find((n) => n.kind === kind && n.id === id);
		return pick ? { status: "resolved", pick } : { status: "none" };
	});
	api.teams.mockResolvedValue({ items: [] });
	api.agents.mockResolvedValue({
		items: [
			{ id: "agt_ops", name: "Ops bot" },
			{ id: "agt_old", name: "Old bot" },
		],
	});
	let n = 0;
	api.create.mockImplementation(async (g: NewGrant) => ({
		...grant(`new_${++n}`, g.principal.id, g.tool),
		principal: g.principal,
		expires_at: g.expires_at,
	}));
	api.revoke.mockResolvedValue(undefined);
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
});

const settle = () =>
	act(async () => {
		await new Promise((r) => setTimeout(r, 50));
	});

async function render() {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root.render(createElement(ToolsSection));
	});
	await settle();
}

const buttons = (label: RegExp) =>
	[...document.querySelectorAll("button")].filter((b) =>
		label.test(b.getAttribute("aria-label") ?? b.textContent ?? ""),
	);

const dialogButton = (text: string) =>
	[
		...document.querySelectorAll<HTMLButtonElement>(
			"[role=alertdialog] button, [role=dialog] button",
		),
	].find((b) => b.textContent === text);

async function openBrowserTile() {
	const tile = buttons(/^Use a browser/).find((b) =>
		b.hasAttribute("aria-pressed"),
	);
	expect(tile).toBeDefined();
	await act(async () => tile?.click());
	await settle();
}

async function allow(who: string) {
	await act(async () => buttons(/^Allow someone$/)[0].click());
	await settle();
	await act(async () => {
		const input = document.querySelector<HTMLInputElement>(
			"[role=dialog] [role=combobox]",
		);
		if (!input) throw new Error("no search box");
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(input, who);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await act(async () => {
		await new Promise((r) => setTimeout(r, 300));
	});
	const option = [
		...document.querySelectorAll<HTMLElement>("[role=dialog] [role=option]"),
	].find((o) => o.textContent?.includes(who));
	expect(option).toBeDefined();
	await act(async () => option?.click());
	await act(async () => dialogButton("Allow")?.click());
	await settle();
}

describe("Use a browser", () => {
	it("is a tool tile that says what it does", async () => {
		await render();
		await openBrowserTile();
		expect(host.textContent).toContain(
			"Opens a live browser your agent drives; you can watch and take over.",
		);
	});

	it("allowing someone creates a grant for each of the five session tools, ending together", async () => {
		await render();
		await openBrowserTile();
		await act(async () => buttons(/^Allow someone$/)[0].click());
		await settle();
		const dialog = document.querySelector("[role=dialog]");
		expect(dialog?.textContent).toContain("Allow someone to use a browser");
		expect(dialog?.textContent).toContain(
			"Pages off your allowed sites ask before they open",
		);
		await act(async () => dialogButton("Cancel")?.click());
		await settle();

		await allow("Ops bot");
		const made = api.create.mock.calls.map(([g]) => g as NewGrant);
		expect(made.map((g) => g.tool)).toEqual(SESSION);
		expect(new Set(made.map((g) => g.expires_at)).size).toBe(1);
		for (const g of made) {
			expect(g.principal).toEqual({ kind: "agent", id: "agt_ops" });
			expect(g.standing).toBe(false);
		}
		expect(api.revoke).not.toHaveBeenCalled();
		expect(document.querySelector("[role=dialog]")).toBeNull();
	});

	it("revokes the grants it made when one fails part way, and says why", async () => {
		const { ApiError } = await import("#/lib/api/index.ts");
		let n = 0;
		api.create.mockImplementation(async (g: NewGrant) => {
			if (++n === 3) throw new ApiError("internal", "The core is down.", 502);
			return grant(`new_${n}`, g.principal.id, g.tool);
		});
		await render();
		await openBrowserTile();
		await allow("Ops bot");
		expect(api.create).toHaveBeenCalledTimes(3);
		expect(api.revoke.mock.calls.map(([id]) => id).sort()).toEqual([
			"new_1",
			"new_2",
		]);
		expect(
			document.querySelector("[role=dialog] [role=alert]")?.textContent,
		).toBe("Something went wrong. Try again.");
	});

	it("shows five grants as one row and Remove revokes all five; a partial set shows and goes too", async () => {
		api.list.mockResolvedValue({
			items: [
				...SESSION.map((t, i) => grant(`ops_${i}`, "agt_ops", t)),
				grant("old_open", "agt_old", "web.session.open"),
				grant("read", "agt_ops", "web.read_page"),
			],
		});
		await render();
		const tile = buttons(/^Use a browser/).find((b) =>
			b.hasAttribute("aria-pressed"),
		);
		expect(tile?.textContent).toContain("2 allowed");
		await openBrowserTile();
		expect(buttons(/^Remove .* from Use a browser$/)).toHaveLength(2);

		await act(async () =>
			buttons(/^Remove Ops bot from Use a browser$/)[0].click(),
		);
		await settle();
		expect(document.querySelector("[role=alertdialog]")?.textContent).toContain(
			"stops being able to use a browser",
		);
		await act(async () => dialogButton("Remove")?.click());
		await settle();
		expect(api.revoke.mock.calls.map(([id]) => id).sort()).toEqual(
			SESSION.map((_, i) => `ops_${i}`),
		);

		api.revoke.mockClear();
		await act(async () =>
			buttons(/^Remove Old bot from Use a browser$/)[0].click(),
		);
		await settle();
		await act(async () => dialogButton("Remove")?.click());
		await settle();
		expect(api.revoke.mock.calls).toEqual([["old_open"]]);
	});
});

describe("who to allow", () => {
	it("finds someone past the first page through the directory, and names their row", async () => {
		await render();
		await openBrowserTile();
		await allow("Zed Far");
		expect(api.search).toHaveBeenCalledWith("Zed Far", undefined);
		for (const [g] of api.create.mock.calls)
			expect((g as NewGrant).principal).toEqual({ kind: "member", id: "zed" });

		api.list.mockResolvedValue({
			items: SESSION.map((t, i) => ({
				...grant(`zed_${i}`, "zed", t),
				principal: { kind: "member", id: "zed" },
			})),
		});
		await act(async () => root.unmount());
		await render();
		await openBrowserTile();
		expect(buttons(/^Remove Zed Far from Use a browser$/)).toHaveLength(1);
		// looked up once, though five grants name them
		expect(api.byId.mock.calls).toEqual([["member", "zed"]]);
	});

	it("says to choose someone under the picker before allowing, and takes focus there", async () => {
		await render();
		await openBrowserTile();
		await act(async () => buttons(/^Allow someone$/)[0].click());
		await settle();
		await act(async () => dialogButton("Allow")?.click());
		expect(
			document.querySelector("[role=dialog] [role=alert]")?.textContent,
		).toBe("Choose who to allow.");
		const search = document.getElementById("grant-who");
		expect(search?.getAttribute("aria-invalid")).toBe("true");
		expect(search?.getAttribute("aria-describedby")).toBe("grant-who-error");
		expect(document.activeElement).toBe(search);
		expect(api.create).not.toHaveBeenCalled();
	});

	it("names the expiry choices by their label and ties the end date to them", async () => {
		await render();
		await openBrowserTile();
		await act(async () => buttons(/^Allow someone$/)[0].click());
		await settle();
		const days = document.getElementById("grant-days");
		expect(days?.getAttribute("aria-labelledby")).toBe("grant-days-label");
		expect(days?.getAttribute("aria-describedby")).toBe("grant-days-hint");
		expect(document.getElementById("grant-days-hint")?.textContent).toMatch(
			/^Until .+\.$/,
		);
		expect(document.getElementById("grant-reason-label")?.textContent).toBe(
			"Reason optional",
		);
	});
});
