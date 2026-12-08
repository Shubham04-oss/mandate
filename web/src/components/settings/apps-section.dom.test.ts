// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolApp, ToolAppDetail } from "#/lib/api/index.ts";
import { curatedApps } from "#/lib/apps.ts";

const tools = vi.hoisted(() => ({
	apps: vi.fn(),
	app: vi.fn(),
	setAccess: vi.fn(),
	setAllowed: vi.fn(),
	enable: vi.fn(),
	disable: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return { ...mod, api: { tools } };
});

vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	Link: ({ children }: { children: ReactNode }) =>
		createElement("a", null, children),
}));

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
	tools.setAccess.mockReset();
	tools.setAllowed.mockReset();
	tools.enable.mockReset();
	tools.disable.mockReset();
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
			access: null,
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

async function render(admin = false) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root.render(createElement(AppsSection, { admin, whoCanUse: () => null }));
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

	it("opens the app the address names (?app=gmail)", async () => {
		window.history.replaceState(null, "", "/?settings=tools&app=gmail");
		try {
			await render();
		} finally {
			window.history.replaceState(null, "", "/");
		}
		expect(tools.app).toHaveBeenCalledWith("gmail");
		expect(tileNamed("Gmail")?.getAttribute("aria-pressed")).toBe("true");
		expect(
			tileNamed("Gmail")?.closest("li")?.nextElementSibling?.querySelector("h4")
				?.textContent,
		).toBe("gmail");
	});

	it("says why an app's details didn't load, and tries again", async () => {
		tools.app.mockRejectedValueOnce(new Error("offline"));
		await render();
		await act(async () => tileNamed("Gmail")?.click());
		await wait(50);
		expect(host.querySelector("[role=alert]")).not.toBeNull();
		const retry = [...host.querySelectorAll("button")].find(
			(b) => b.textContent === "Try again",
		);
		await act(async () => retry?.click());
		await wait(50);
		expect(tools.app).toHaveBeenCalledTimes(2);
		expect(host.querySelector("[role=alert]")).toBeNull();
		expect(host.textContent).toContain(
			"gmail is off. Ask an admin to turn it on.",
		);
	});
});

describe("an app's access presets", () => {
	const on = (access: ToolAppDetail["access"]) =>
		tools.app.mockImplementation(
			async (slug: string): Promise<ToolAppDetail> => ({
				app: {
					slug,
					name: "Gmail",
					logo: null,
					description: null,
					actions: 2,
					connectable: true,
				},
				mode: "member",
				access,
				actions: [
					{
						id: "composio.gmail.fetch_emails",
						name: "Fetch emails",
						description: "",
						column: "read",
					},
					{
						id: "composio.gmail.send_email",
						name: "Send email",
						description: "",
						column: "write",
					},
				],
				allowed: [],
				connection: null,
				org_connection: null,
			}),
		);
	const open = async (admin: boolean) => {
		await render(admin);
		await act(async () => tileNamed("Gmail")?.click());
		await wait(50);
	};
	const preset = (title: string) =>
		[
			...host.querySelectorAll<HTMLButtonElement>(
				"[aria-label='What agents can do on their own'] button",
			),
		].find((b) => b.querySelector("span")?.textContent === title);

	it("shows admins three presets, the current one chosen, and saves a pick", async () => {
		on("read");
		tools.setAccess.mockResolvedValue({ access: "read_write", allowed: [] });
		await open(true);
		const group = host.querySelector(
			"[aria-label='What agents can do on their own']",
		);
		expect(group?.querySelectorAll("button")).toHaveLength(3);
		expect(preset("Read")?.getAttribute("aria-pressed")).toBe("true");
		// The single actions stay folded until asked for.
		expect(host.textContent).not.toContain("Runs without asking");
		await act(async () => preset("Read and write")?.click());
		await wait(50);
		expect(tools.setAccess).toHaveBeenCalledWith("gmail", "read_write");
	});

	it("asks before a preset replaces hand-picked ticks", async () => {
		on("custom");
		await open(true);
		expect(host.textContent).toContain("Custom");
		// Custom opens with the single actions showing.
		expect(host.textContent).toContain("Runs without asking");
		await act(async () => preset("Read")?.click());
		await wait(50);
		expect(tools.setAccess).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("Replace your custom choices?");
		// Replacing saves the preset; the reload then folds the single actions.
		tools.setAccess.mockResolvedValue({ access: "read", allowed: [] });
		on("read");
		const replace = [...document.body.querySelectorAll("button")].find(
			(b) => b.textContent === "Replace",
		);
		await act(async () => replace?.click());
		await wait(50);
		expect(tools.setAccess).toHaveBeenCalledWith("gmail", "read");
		expect(host.textContent).not.toContain("Runs without asking");
	});

	it("saves a single tick from Customize", async () => {
		on("read");
		tools.setAllowed.mockResolvedValue({ allowed: [] });
		await open(true);
		const toggle = [...host.querySelectorAll("button")].find(
			(b) => b.textContent === "Customize single actions",
		);
		await act(async () => toggle?.click());
		const box = [...host.querySelectorAll("label")]
			.find((l) => l.textContent?.includes("Send email"))
			?.querySelector("input");
		await act(async () => box?.click());
		await wait(50);
		expect(tools.setAllowed).toHaveBeenCalledWith("gmail", [
			"composio.gmail.send_email",
		]);
	});

	it("shows a member which actions run on their own when custom, without ticks to change", async () => {
		on("custom");
		await open(false);
		expect(host.textContent).toContain("picked one by one");
		expect(host.textContent).toContain("Runs without asking");
		expect(
			host.querySelector<HTMLInputElement>("input[type=checkbox]")?.disabled,
		).toBe(true);
	});

	it("tells a member the level in words, with no controls", async () => {
		on("read");
		await open(false);
		expect(
			host.querySelector("[aria-label='What agents can do on their own']"),
		).toBeNull();
		expect(host.textContent).toContain("Reading runs on its own.");
		expect(host.textContent).not.toContain("Customize single actions");
	});
});

describe("how people connect an app", () => {
	const detail = (mode: ToolAppDetail["mode"]) =>
		tools.app.mockImplementation(
			async (slug: string): Promise<ToolAppDetail> => ({
				app: {
					slug,
					name: "Gmail",
					logo: null,
					description: null,
					actions: 0,
					connectable: true,
				},
				mode,
				access: "ask",
				actions: [],
				allowed: [],
				connection: null,
				org_connection: null,
			}),
		);
	const preset = (title: string) =>
		[
			...host.querySelectorAll<HTMLButtonElement>(
				"[aria-label='How people connect'] button",
			),
		].find((b) => b.querySelector("span")?.textContent === title);
	const open = async () => {
		await render(true);
		await act(async () => tileNamed("Gmail")?.click());
		await wait(50);
	};

	it("turns an app that is off on at once, with Off pressed until then", async () => {
		detail(null);
		tools.enable.mockResolvedValue(undefined);
		await open();
		expect(preset("Off")?.getAttribute("aria-pressed")).toBe("true");
		await act(async () => preset("Each member")?.click());
		await wait(50);
		expect(tools.enable).toHaveBeenCalledWith("gmail", "member");
		expect(document.body.textContent).not.toContain("Switch to");
	});

	it("asks before turning an app off", async () => {
		detail("member");
		tools.disable.mockResolvedValue(undefined);
		await open();
		expect(host.textContent).not.toContain("Turn off");
		await act(async () => preset("Off")?.click());
		expect(tools.disable).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("Turn Gmail off?");
		const confirm = [...document.body.querySelectorAll("button")].find(
			(b) => b.textContent === "Turn off",
		);
		await act(async () => confirm?.click());
		await wait(50);
		expect(tools.disable).toHaveBeenCalledWith("gmail");
	});
});
