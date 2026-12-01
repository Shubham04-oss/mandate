// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolApp, ToolAppDetail } from "#/lib/api/index.ts";
import { curatedApps } from "#/lib/apps.ts";

const tools = vi.hoisted(() => ({ apps: vi.fn(), app: vi.fn() }));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return { ...mod, api: { tools } };
});

const { AppsSection } = await import("./apps-section.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const app = (slug: string, name: string): ToolApp => ({
	slug,
	name,
	logo: null,
	description: `${name} is named for named for its vendor`,
	actions: 12,
	connectable: true,
	state: null,
});

// Composio's first page, by usage: not our order, with Composio itself among it.
const firstPage = [
	app("slack", "Slack"),
	app("composio", "Composio"),
	app("twitter", "Twitter"),
	app("gmail", "Gmail"),
];

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	tools.apps.mockReset();
	tools.app.mockReset();
	tools.apps.mockImplementation(async (search?: string) => ({
		enabled: [],
		items: search
			? firstPage.filter((a) => a.name.toLowerCase().includes(search))
			: firstPage,
		next_cursor: null,
		total: 2108,
	}));
	tools.app.mockImplementation(
		async (slug: string): Promise<ToolAppDetail> => ({
			app: {
				slug,
				name: slug,
				logo: null,
				description: null,
				actions: 0,
				connectable: true,
			},
			mode: null,
			actions: [],
			allowed: [],
			connection: null,
			org_connection: null,
		}),
	);
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
});

const wait = (ms: number) =>
	act(async () => {
		await new Promise((r) => setTimeout(r, ms));
	});

async function render() {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root.render(
			createElement(AppsSection, { admin: false, whoCanUse: () => null }),
		);
	});
	await wait(50);
}

const tiles = () => [
	...host.querySelectorAll<HTMLButtonElement>("button[aria-pressed]"),
];
const tileNamed = (name: string) =>
	tiles().find((b) => b.querySelector(".truncate")?.textContent === name);

async function search(text: string) {
	await act(async () => {
		const input = host.querySelector<HTMLInputElement>(
			"input[aria-label='Search apps']",
		);
		if (!input) throw new Error("no search box");
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(input, text);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await wait(400);
}

describe("the apps catalogue", () => {
	it("opens on the curated apps in our order and words, without Composio or vendor text", async () => {
		await render();
		const names = tiles().map((b) => b.querySelector(".truncate")?.textContent);
		expect(names).toEqual(curatedApps.map((a) => a.name));
		expect(host.textContent).not.toContain("Composio is");
		expect(host.textContent).not.toContain("named for named for");
		expect(tileNamed("Gmail")?.textContent).toContain(
			curatedApps.find((a) => a.slug === "gmail")?.about,
		);
		expect(tileNamed("Gmail")?.textContent).toContain("12 actions");
		expect(host.textContent).not.toContain("Show more apps");
	});

	it("searches the whole catalogue, a found app by name and logo only", async () => {
		await render();
		await search("twit");
		expect(tools.apps).toHaveBeenLastCalledWith("twit");
		expect(tiles()).toHaveLength(1);
		expect(tileNamed("Twitter")).toBeDefined();
		expect(host.textContent).not.toContain("named for named for");
	});

	it("never lists Composio itself, even when searched for", async () => {
		await render();
		await search("composio");
		expect(tileNamed("Composio")).toBeUndefined();
		expect(host.textContent).toContain("No app matches.");
	});

	it("opens an app's details right after its tile, not at the foot of the grid", async () => {
		await render();
		const tile = tileNamed("Slack");
		await act(async () => tile?.click());
		await wait(50);
		const item = tile?.closest("li");
		const panel = item?.nextElementSibling;
		expect(panel?.querySelector("h4")?.textContent).toBe("slack");
		expect(tools.app).toHaveBeenCalledWith("slack");
		// Choosing it again closes it.
		await act(async () => tile?.click());
		expect(item?.nextElementSibling?.querySelector("h4")).toBeNull();
	});
});
