// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	Agent,
	AgentsEvent,
	CatalogEntry,
	MandateAgents,
} from "#/lib/ai-apps.ts";
import { AiAppsSection } from "./ai-apps-section.tsx";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** The Mac app's bridge, faked: each call answers as the test sets it. */
const bridge = {
	runtime: vi.fn(),
	start: vi.fn(),
	list: vi.fn(),
	setEnabled: vi.fn(),
	install: vi.fn(),
	signIn: vi.fn(),
	signOut: vi.fn(),
	search: vi.fn(),
	add: vi.fn(),
	remove: vi.fn(),
	onEvent: vi.fn(),
};
const unsubscribe = vi.fn();
let listener: ((e: AgentsEvent) => void) | null = null;

const agent = (id: string, name: string, over: Partial<Agent> = {}): Agent => ({
	id,
	name,
	driver: id,
	status: "ready",
	models: [],
	canInstall: true,
	canSignIn: true,
	builtIn: true,
	checkedAt: "2026-12-07T09:00:00Z",
	...over,
});

const apps = [
	agent("claude", "Claude Code", {
		models: [
			{ id: "sonnet", label: "Sonnet 5.5" },
			{ id: "opus", label: "Opus 5.5" },
		],
	}),
	agent("codex", "Codex", { status: "not_installed" }),
	agent("cursor", "Cursor", { status: "sign_in" }),
	agent("opencode", "OpenCode", { status: "off" }),
	agent("gemini", "Gemini CLI", { status: "needs_update", builtIn: false }),
	agent("goose", "Goose", { status: "error", message: "The CLI crashed." }),
];

const catalog: CatalogEntry[] = [
	{ id: "aider", name: "Aider", description: "Pair programming", added: false },
	{ id: "gemini", name: "Gemini CLI", added: true },
];

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	// every step answers at once, unless a test says otherwise
	for (const f of Object.values(bridge))
		f.mockReset().mockResolvedValue(undefined);
	unsubscribe.mockReset();
	bridge.start.mockResolvedValue({ state: "ready" });
	bridge.list.mockResolvedValue(apps);
	bridge.search.mockResolvedValue(catalog);
	bridge.onEvent.mockImplementation((l: (e: AgentsEvent) => void) => {
		listener = l;
		return unsubscribe;
	});
	window.mandateAgents = bridge as unknown as MandateAgents;
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	window.mandateAgents = undefined;
	listener = null;
});

const settle = (ms = 20) =>
	act(async () => {
		await new Promise((r) => setTimeout(r, ms));
	});

const show = async () => {
	await act(async () => root.render(createElement(AiAppsSection)));
	await settle();
};

const emit = (e: AgentsEvent) => act(async () => listener?.(e));

/** A row by its app's name, which leads its text. */
const row = (name: string) => {
	const li = [...host.querySelectorAll("li")].find((el) =>
		el.textContent?.startsWith(name),
	);
	expect(li, name).toBeDefined();
	return li as HTMLLIElement;
};

/** A row's control on its right, leaving out the menu that holds the rare steps. */
const controls = (name: string) =>
	[...row(name).querySelectorAll("[role=switch], button")]
		.filter((el) => !el.getAttribute("aria-label")?.startsWith("More for"))
		.map((el) =>
			el.getAttribute("role") === "switch"
				? `switch ${el.getAttribute("aria-checked")}`
				: el.textContent,
		);

const pressables = "button, [role=switch], [role=menuitem]";

/** Anything pressable on the page, dialogs and menus included, by its name. */
const pressable = (label: string) =>
	[...document.querySelectorAll<HTMLElement>(pressables)].find(
		(el) => (el.getAttribute("aria-label") ?? el.textContent) === label,
	);

const press = async (label: string) => {
	const el = pressable(label);
	expect(el, label).toBeDefined();
	await act(async () => el?.click());
	await settle();
};

const type = async (input: HTMLInputElement, value: string) => {
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
};

describe("Settings › AI apps in a plain browser", () => {
	it("says they're managed in the Mac app, with nothing to press", async () => {
		window.mandateAgents = undefined;
		await show();
		expect(host.textContent).toContain(
			"AI apps on this computer are managed in oryxa for Mac.",
		);
		expect(host.querySelectorAll("button")).toHaveLength(0);
		expect(bridge.start).not.toHaveBeenCalled();
	});
});

describe("Settings › AI apps while the engine gets ready", () => {
	it("shows the first download's progress over skeleton rows, then the list once it's ready", async () => {
		bridge.start.mockResolvedValue({ state: "downloading", progress: 0.42 });
		await show();
		expect(host.querySelector("output")?.textContent).toBe(
			"Setting up AI apps for the first time · 42%",
		);
		expect(host.querySelectorAll("[data-slot=skeleton]")).toHaveLength(3);
		expect(bridge.list).not.toHaveBeenCalled();
		await emit({ type: "runtime", state: { state: "ready" } });
		await settle();
		expect(bridge.list).toHaveBeenCalled();
		expect(row("Claude Code").textContent).toContain(
			"Ready · Sonnet 5.5, Opus 5.5",
		);
	});

	it("says why it couldn't start, and starts again on Try again", async () => {
		bridge.start.mockResolvedValueOnce({
			state: "failed",
			message: "The download stopped.",
		});
		await show();
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"The download stopped.",
		);
		await press("Try again");
		expect(bridge.start).toHaveBeenCalledTimes(2);
		expect(row("Codex").textContent).toContain("Not installed");
	});
});

describe("Settings › AI apps, the list", () => {
	it("gives each app one control that fits its state", async () => {
		await show();
		expect(controls("Claude Code")).toEqual(["switch true"]);
		expect(controls("Codex")).toEqual(["Install"]);
		expect(controls("Cursor")).toEqual(["Sign in"]);
		expect(controls("OpenCode")).toEqual(["switch false"]);
		expect(controls("Gemini CLI")).toEqual(["Update"]);
		expect(controls("Goose")).toEqual(["Try again"]);
		expect(row("Cursor").textContent).toContain("Sign in to use it");
		expect(row("OpenCode").textContent).toContain("Off");
		expect(row("Gemini CLI").textContent).toContain("Update available");
		expect(row("Goose").textContent).toContain("The CLI crashed.");
	});

	it("turns an app off and on with its switch", async () => {
		await show();
		await press("Use Claude Code");
		expect(bridge.setEnabled).toHaveBeenCalledWith("claude", false);
		await press("Use OpenCode");
		expect(bridge.setEnabled).toHaveBeenCalledWith("opencode", true);
		// each change reads the list again
		expect(bridge.list).toHaveBeenCalledTimes(3);
	});

	it("keeps the switch where it went until the list is read again", async () => {
		await show();
		let reread: (agents: Agent[]) => void = () => {};
		bridge.list.mockImplementationOnce(
			() => new Promise<Agent[]>((resolve) => (reread = resolve)),
		);
		await press("Use Claude Code");
		expect(controls("Claude Code")).toEqual(["switch false"]);
		await act(async () =>
			reread(
				apps.map((a) => (a.id === "claude" ? { ...a, status: "off" } : a)),
			),
		);
		await settle();
		expect(controls("Claude Code")).toEqual(["switch false"]);
	});

	it("says so when the list can't be read again after a change", async () => {
		await show();
		bridge.list.mockRejectedValueOnce(new Error("gone"));
		await press("Use Claude Code");
		expect(row("Claude Code").querySelector("[role=alert]")?.textContent).toBe(
			"Couldn't refresh this list. Check again to see where it got to.",
		);
	});

	it("installs, signs in, updates and checks again through the bridge", async () => {
		await show();
		await press("Install Codex");
		expect(bridge.install).toHaveBeenCalledWith("codex");
		await press("Sign in Cursor");
		expect(bridge.signIn).toHaveBeenCalledWith("cursor");
		await press("Update Gemini CLI");
		expect(bridge.install).toHaveBeenCalledWith("gemini");
		await press("Try again Goose");
		expect(bridge.list).toHaveBeenCalledWith(true);
	});

	it("says under the row why a step failed, without Electron's wrapper", async () => {
		bridge.install.mockRejectedValue(
			new Error(
				"Error invoking remote method 'agents:install': Error: npm isn't installed.",
			),
		);
		await show();
		await press("Install Codex");
		expect(row("Codex").querySelector("[role=alert]")?.textContent).toBe(
			"npm isn't installed.",
		);
	});

	it("keeps the rare steps in a menu, Remove only for an app that was added", async () => {
		await show();
		await press("More for Claude Code");
		const items = () =>
			[...document.querySelectorAll("[role=menuitem]")].map(
				(el) => el.textContent,
			);
		expect(items()).toEqual(["Sign out", "Check again"]);
		await press("Sign out");
		expect(bridge.signOut).toHaveBeenCalledWith("claude");
		await press("More for Gemini CLI");
		expect(items()).toEqual(["Sign out", "Check again", "Remove"]);
		await press("Remove");
		expect(bridge.remove).toHaveBeenCalledWith("gemini");
	});
});

describe("Settings › AI apps, the engine's events", () => {
	it("shows a step's progress in the row's status line until it's done", async () => {
		const install = { done: (): void => undefined };
		bridge.install.mockReturnValue(
			new Promise<void>((r) => {
				install.done = () => r();
			}),
		);
		await show();
		await press("Install Codex");
		expect(row("Codex").textContent).toContain("Installing…");
		await emit({
			type: "progress",
			id: "codex",
			step: "download",
			message: "Downloading Codex…",
		});
		expect(row("Codex").textContent).toContain("Downloading Codex…");
		bridge.list.mockResolvedValue([agent("codex", "Codex")]);
		await act(async () => install.done());
		await settle();
		expect(row("Codex").textContent).toContain("Ready");
		expect(controls("Codex")).toEqual(["switch true"]);
	});

	it("follows a fresh list the engine sends", async () => {
		await show();
		await emit({
			type: "agents",
			agents: [agent("claude", "Claude Code", { status: "off" })],
		});
		expect(host.querySelectorAll("li")).toHaveLength(1);
		expect(controls("Claude Code")).toEqual(["switch false"]);
	});

	it("stops listening when the section closes", async () => {
		await show();
		expect(bridge.onEvent).toHaveBeenCalledTimes(1);
		expect(unsubscribe).not.toHaveBeenCalled();
		await act(async () => root.unmount());
		expect(unsubscribe).toHaveBeenCalledTimes(1);
	});
});

describe("Settings › AI apps, adding one", () => {
	it("searches the catalog as you type and adds the one you pick", async () => {
		await show();
		await press("Add an AI app");
		const dialog = document.querySelector("[role=dialog]");
		expect(dialog?.textContent).toContain("Aider");
		expect(bridge.search).toHaveBeenCalledWith("");
		// one already added says so instead of offering Add
		expect(pressable("Add Gemini CLI")).toBeUndefined();
		expect(dialog?.textContent).toContain("Added");

		const box = dialog?.querySelector("input") as HTMLInputElement;
		await type(box, "a");
		await type(box, "aid");
		await settle(400);
		// one search once typing paused, not one per key
		expect(bridge.search.mock.calls.map((c) => c[0])).toEqual(["", "aid"]);

		const reads = bridge.list.mock.calls.length;
		await press("Add Aider");
		expect(bridge.add).toHaveBeenCalledWith("aider");
		expect(pressable("Add Aider")).toBeUndefined();
		expect(bridge.list.mock.calls.length).toBe(reads + 1);
	});

	it("shows only the error when the catalog can't be reached", async () => {
		bridge.search.mockRejectedValue(
			new Error("Couldn't reach the AI app catalog. Try again."),
		);
		await show();
		await press("Add an AI app");
		const dialog = document.querySelector("[role=dialog]");
		expect(dialog?.textContent).toContain(
			"Couldn't reach the AI app catalog. Try again.",
		);
		// not also a search that never ends
		expect(dialog?.textContent).not.toContain("Searching…");
	});
});
