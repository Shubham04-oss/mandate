// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DirectoryKind, DirectoryNode } from "#/lib/api/index.ts";

const api = vi.hoisted(() => ({ search: vi.fn() }));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return { ...mod, api: { directory: { search: api.search } } };
});

const { DirectoryPicker } = await import("./directory-picker.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ana: DirectoryNode = {
	kind: "member",
	id: "mem_ana",
	name: "Ana Shah",
	role: "member",
	teams: [{ id: "team_platform", name: "Platform" }],
};
const anaBot: DirectoryNode = {
	kind: "agent",
	id: "agt_ana",
	name: "Ana's helper",
	agent_kind: "personal",
	owner: { kind: "member", id: "mem_ana", name: "Ana Shah" },
};
const analytics: DirectoryNode = {
	kind: "team",
	id: "team_analytics",
	name: "Analytics",
};

let host: HTMLElement;
let root: Root;
let chosen: DirectoryNode[];

beforeEach(() => {
	api.search.mockReset();
	api.search.mockResolvedValue({ items: [analytics, ana, anaBot] });
	chosen = [];
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
});

const pause = () =>
	act(async () => {
		await new Promise((r) => setTimeout(r, 300));
	});

function Harness(props: { kind?: DirectoryKind; exclude?: Set<string> }) {
	const [value, setValue] = useState<DirectoryNode | null>(null);
	return createElement(DirectoryPicker, {
		id: "who",
		label: "Who",
		placeholder: "Search people, teams and agents",
		value,
		onChange: (n: DirectoryNode) => {
			chosen.push(n);
			setValue(n);
		},
		...props,
	});
}

async function render(props: Parameters<typeof Harness>[0] = {}) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root.render(createElement(Harness, props)));
}

const box = () => host.querySelector<HTMLInputElement>("[role=combobox]");
const options = () => [...host.querySelectorAll<HTMLElement>("[role=option]")];

async function type(text: string) {
	await act(async () => {
		const input = box();
		if (!input) throw new Error("no combobox");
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

describe("the directory picker", () => {
	it("is a labelled combobox that asks nothing until something is typed", async () => {
		await render();
		const input = box();
		expect(input?.id).toBe("who");
		expect(host.querySelector("label[for=who]")?.textContent).toBe("Who");
		expect(input?.getAttribute("aria-controls")).toBe(
			host.querySelector("[role=listbox]")?.id,
		);
		await pause();
		expect(api.search).not.toHaveBeenCalled();
		expect(host.textContent).toContain("Type a name to search.");
	});

	it("searches once you pause, and shows each result's name, kind and hint", async () => {
		await render();
		await type("a");
		await type("an");
		expect(host.textContent).toContain("Searching…");
		await pause();
		expect(api.search.mock.calls).toEqual([["an", undefined]]);
		const rows = options().map((o) => o.textContent);
		expect(rows).toEqual([
			"AnalyticsTeam",
			"Ana ShahPlatformPerson",
			"Ana's helperAna Shah's agentAgent",
		]);
		expect(host.querySelector("output")?.textContent).toBe("3 results");
	});

	it("says when no one matches", async () => {
		api.search.mockResolvedValue({ items: [] });
		await render();
		await type("zzz");
		await pause();
		expect(options()).toHaveLength(0);
		expect(host.textContent).toContain("No one matches.");
	});

	it("chooses with the arrow keys and Enter", async () => {
		await render();
		await type("an");
		await pause();
		await key("ArrowDown");
		await key("ArrowDown");
		expect(box()?.getAttribute("aria-activedescendant")).toBe(options()[1].id);
		await key("Enter");
		expect(chosen).toEqual([ana]);
		expect(options()[1].getAttribute("aria-selected")).toBe("true");
		await key("ArrowUp");
		await key("ArrowUp");
		// wraps around to the last
		expect(box()?.getAttribute("aria-activedescendant")).toBe(options()[2].id);
	});

	it("chooses with a click, and keeps the choice in view after a new search", async () => {
		await render();
		await type("an");
		await pause();
		await act(async () => options()[2].click());
		expect(chosen).toEqual([anaBot]);
		api.search.mockResolvedValue({ items: [analytics] });
		await type("analy");
		await pause();
		expect(options().map((o) => o.textContent)).toEqual([
			"Ana's helperAna Shah's agentAgent",
			"AnalyticsTeam",
		]);
		expect(options()[0].getAttribute("aria-selected")).toBe("true");
	});

	it("asks for one kind only, and leaves out who's excluded", async () => {
		api.search.mockResolvedValue({ items: [ana] });
		await render({ kind: "member", exclude: new Set(["member:mem_ana"]) });
		await type("ana");
		await pause();
		expect(api.search.mock.calls).toEqual([["ana", "member"]]);
		expect(options()).toHaveLength(0);
		expect(host.textContent).toContain("No one else matches.");
	});

	it("shows a failed search, and tries again", async () => {
		const { ApiError } = await import("#/lib/api/index.ts");
		api.search.mockRejectedValueOnce(
			new ApiError("internal", "Something went wrong. Try again.", 500),
		);
		await render();
		await type("an");
		await pause();
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"Something went wrong. Try again.",
		);
		const retry = [...host.querySelectorAll("button")].find(
			(b) => b.textContent === "Try again",
		);
		await act(async () => retry?.click());
		await pause();
		expect(api.search).toHaveBeenCalledTimes(2);
		expect(options()).toHaveLength(3);
	});
});
