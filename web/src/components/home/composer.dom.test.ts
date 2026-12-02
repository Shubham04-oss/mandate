// @vitest-environment happy-dom
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, DirectoryNode } from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({
	search: vi.fn(),
	agents: vi.fn(),
	start: vi.fn(),
	track: vi.fn(),
}));
vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: { directory: { search: mocks.search }, agents: mocks.agents },
	};
});
vi.mock("#/components/agent/use-start-conversation.ts", () => ({
	useStartConversation: () => mocks.start,
}));
vi.mock("#/lib/analytics.ts", () => ({
	track: mocks.track,
	lengthBucket: () => "short",
}));

const { Composer } = await import("./composer.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const priya: DirectoryNode = {
	kind: "member",
	id: "mem_priya",
	name: "Priya Shah",
	role: "member",
	teams: [{ id: "team_support", name: "Support" }],
};
const helpdesk: DirectoryNode = {
	kind: "agent",
	id: "agt_help",
	name: "Helpdesk",
	agent_kind: "team",
	owner: { kind: "team", id: "team_support", name: "Support" },
};
// A bot of a team the viewer isn't in: the directory finds it, the core doesn't list it as usable.
const ledger: DirectoryNode = {
	kind: "agent",
	id: "agt_ledger",
	name: "Ledger",
	agent_kind: "team",
	owner: { kind: "team", id: "team_finance", name: "Finance" },
};
const usable: Agent[] = [
	{
		id: "agt_help",
		name: "Helpdesk",
		kind: "team",
		owner: { id: "team_support", name: "Support" },
		enabled: true,
	},
];

let host: HTMLElement;
let root: Root;
const input = createRef<HTMLInputElement>();

beforeEach(async () => {
	for (const m of Object.values(mocks)) m.mockReset();
	mocks.search.mockResolvedValue({ items: [priya, helpdesk, ledger] });
	mocks.agents.mockResolvedValue({ items: usable });
	mocks.start.mockResolvedValue(true);
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(createElement(Composer, { agent: "Atlas", inputRef: input })),
	);
});
afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
});

const box = () =>
	host.querySelector<HTMLInputElement>("input") as HTMLInputElement;
const options = () => [...host.querySelectorAll('[role="option"]')];
const pause = () =>
	act(async () => {
		await new Promise((r) => setTimeout(r, 250));
	});

// Types as a person does: the value changes and the caret sits at its end.
async function type(text: string) {
	const el = box();
	const set = Object.getOwnPropertyDescriptor(
		HTMLInputElement.prototype,
		"value",
	)?.set;
	await act(async () => {
		set?.call(el, text);
		el.setSelectionRange(text.length, text.length);
		el.dispatchEvent(new Event("input", { bubbles: true }));
	});
}
const key = (k: string) =>
	act(async () => {
		box().dispatchEvent(
			new KeyboardEvent("keydown", { key: k, bubbles: true }),
		);
	});
const submit = () =>
	act(async () => {
		host
			.querySelector("form")
			?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	});

describe("the @ picker", () => {
	it("offers people and usable bots, never a bot the core doesn't list", async () => {
		await type("@");
		expect(box().getAttribute("aria-expanded")).toBe("true");
		expect(host.textContent).toContain("Type a name");
		await type("@he");
		await pause();
		expect(mocks.search).toHaveBeenLastCalledWith("he");
		const names = options().map((o) => o.textContent);
		expect(names).toEqual([
			"Priya ShahSupportPerson",
			"HelpdeskSupport teamBot",
		]);
	});

	it("asks a picked person through your own agent, by keyboard", async () => {
		await type("@pri");
		await pause();
		await key("Enter");
		expect(box().value).toBe("@Priya Shah ");
		expect(mocks.track).toHaveBeenCalledWith("mention_picked", {
			kind: "person",
		});
		await type("@Priya Shah can you review the deck?");
		await submit();
		expect(mocks.start).toHaveBeenCalledWith(
			"Ask @Priya Shah (member:mem_priya): can you review the deck?",
			undefined,
		);
		expect(box().value).toBe("");
	});

	it("starts a chat with a picked bot", async () => {
		await type("@he");
		await pause();
		await key("ArrowDown");
		await key("Tab");
		expect(box().value).toBe("@Helpdesk ");
		await type("@Helpdesk reset the queue");
		await submit();
		expect(mocks.start).toHaveBeenCalledWith("reset the queue", "agt_help");
	});

	it("closes on Escape and keeps the words", async () => {
		await type("hi @pri");
		await pause();
		await key("Escape");
		expect(box().getAttribute("aria-expanded")).toBe("false");
		expect(options()).toHaveLength(0);
		await submit();
		expect(mocks.start).toHaveBeenCalledWith("hi @pri", undefined);
	});
});
