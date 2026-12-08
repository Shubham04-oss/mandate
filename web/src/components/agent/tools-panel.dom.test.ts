// @vitest-environment happy-dom
import { act, createElement, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, MemberRequest } from "#/lib/api/index.ts";

vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	useRouter: () => ({ invalidate: () => Promise.resolve() }),
	Link: ({ children }: { children?: ReactNode }) =>
		createElement("a", null, children),
}));
// the characters load their drawings; a plain mark is enough here
vi.mock("#/components/agent/agent-avatar.tsx", () => ({
	AgentAvatar: () => createElement("span"),
}));

const { AgentRow, Section, Steps, panelSubject, showStep } = await import(
	"./tools-panel.tsx"
);
const { ReplyBox } = await import("./teammates/teammate-threads.tsx");
const { teammatesOf } = await import("./teammates/threads.ts");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
beforeEach(() => {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

function Toggled() {
	const [open, setOpen] = useState(true);
	return createElement(Section, {
		title: "Steps",
		icon: null,
		open,
		onToggle: () => setOpen((o) => !o),
		// biome-ignore lint/correctness/noChildrenProp: tests are .ts (no JSX), and the props type requires children
		children: createElement("p", null, "Searched Gmail"),
	});
}

describe("the tools panel", () => {
	it("shuts and opens a section from its title", async () => {
		await act(async () => root.render(createElement(Toggled)));
		const title = host.querySelector("button") as HTMLButtonElement;
		expect(title.getAttribute("aria-expanded")).toBe("true");
		expect(host.textContent).toContain("Searched Gmail");
		await act(async () => title.click());
		expect(title.getAttribute("aria-expanded")).toBe("false");
		expect(host.textContent).not.toContain("Searched Gmail");
		await act(async () => title.click());
		expect(host.textContent).toContain("Searched Gmail");
	});

	it("switches who a teammate reply goes to, round and back, and can't send to their agent", async () => {
		const ask = (over: Partial<MemberRequest>): MemberRequest => ({
			id: "q",
			state: "waiting",
			from: { id: "me", name: "Shubham" },
			to: { id: "kabir", name: "Kabir" },
			agent: { id: "atlas", name: "Atlas" },
			question: "Paid?",
			created_at: "2026-12-03T10:00:00Z",
			expires_at: "2026-12-04T10:00:00Z",
			...over,
		});
		const [mate] = teammatesOf(
			[ask({})],
			[
				ask({
					id: "w",
					from: { id: "kabir", name: "Kabir" },
					agent: { id: "tally", name: "Tally" },
				}),
			],
		);
		await act(async () =>
			root.render(
				createElement(ReplyBox, { mate, agents: [], onSent: () => {} }),
			),
		);
		const field = host.querySelector("textarea") as HTMLTextAreaElement;
		const toggle = () =>
			host.querySelector("button[aria-label^='Send to']") as HTMLButtonElement;
		const seen: (string | null)[] = [];
		for (let i = 0; i < 4; i++) {
			seen.push(toggle().getAttribute("aria-label"));
			if (i === 2) expect(field.disabled).toBe(true);
			else expect(field.disabled).toBe(false);
			await act(async () => toggle().click());
		}
		expect(seen).toEqual([
			"Send to: Auto. Click to switch",
			"Send to: Kabir. Click to switch",
			"Send to: Tally. Click to switch",
			"Send to: Auto. Click to switch",
		]);
	});
});

const ops: Agent = {
	id: "agt_ops",
	name: "Ops bot",
	kind: "team",
	owner: { id: "eng", name: "Engineering" },
	enabled: true,
};

describe("the agent's row", () => {
	it("shows the agent's name and state, and a settings button that opens its settings", async () => {
		const onSettings = vi.fn();
		await act(async () =>
			root.render(
				createElement(AgentRow, {
					about: {
						id: "agt_ops",
						agent: ops,
						name: null,
						state: "idle",
						// the sidebar's words for the same moment, not the drawing's
						label: "Waiting for your approval",
					},
					onSettings,
				}),
			),
		);
		expect(host.textContent).toContain("Ops bot");
		expect(host.textContent).toContain("Waiting for your approval");
		// no section to open and no tabs: just the row
		expect(host.querySelector("[aria-expanded]")).toBeNull();
		expect(host.querySelector("[role=tab]")).toBeNull();
		const settings = host.querySelector(
			"button[aria-label='Ops bot settings']",
		) as HTMLButtonElement;
		await act(async () => settings.click());
		expect(onSettings).toHaveBeenCalledTimes(1);
	});

	it("names an agent the viewer can't use from its chat", async () => {
		await act(async () =>
			root.render(
				createElement(AgentRow, {
					about: {
						id: "agt_x",
						agent: null,
						name: "Helper",
						state: "idle",
						label: "Idle",
					},
					onSettings: () => {},
				}),
			),
		);
		expect(host.textContent).toContain("Helper");
		expect(host.textContent).toContain("Idle");
	});
});

describe("who the panel's empty lines speak of", () => {
	it("names a team bot, and calls your own agent yours", () => {
		expect(
			panelSubject({
				id: "agt_ops",
				agent: ops,
				name: null,
				state: "idle",
				label: "Idle",
			}),
		).toBe("Ops bot");
		expect(
			panelSubject({
				id: "agt_me",
				agent: { ...ops, kind: "personal", name: "Atlas" },
				name: null,
				state: "idle",
				label: "Idle",
			}),
		).toBe("Your agent");
		expect(panelSubject(null)).toBe("Your agent");
	});
});

describe("the panel's steps", () => {
	const steps = [
		{ key: "3", tool: "web.search", status: "completed" as const },
		{ key: "5", tool: "web.read_page", status: "failed" as const },
	];

	it("are buttons that find the step in the chat, only in the panel", async () => {
		const onPick = vi.fn();
		await act(async () => root.render(createElement(Steps, { steps, onPick })));
		const buttons = [...host.querySelectorAll("li button")];
		expect(buttons.map((b) => b.textContent)).toEqual([
			"Searched the web",
			"Couldn't read a web page",
		]);
		await act(async () => (buttons[1] as HTMLButtonElement).click());
		expect(onPick).toHaveBeenCalledWith("5");
		// in the chat's own run line they stay plain text
		await act(async () => root.render(createElement(Steps, { steps })));
		expect(host.querySelector("li button")).toBeNull();
	});

	it("takes the chat to the step's run, focuses it and flashes it", () => {
		const run = document.createElement("div");
		run.dataset.steps = "3 5";
		const line = document.createElement("button");
		run.append(line);
		const scroll = vi.fn();
		run.scrollIntoView = scroll;
		host.append(run);
		vi.useFakeTimers();
		showStep("5");
		expect(scroll).toHaveBeenCalledOnce();
		expect(document.activeElement).toBe(line);
		expect(run.hasAttribute("data-flash")).toBe(true);
		vi.runAllTimers();
		expect(run.hasAttribute("data-flash")).toBe(false);
		vi.useRealTimers();
		// a step the chat doesn't show does nothing
		expect(() => showStep("9")).not.toThrow();
	});

	it("lands on an ask's card, never on its Approve", () => {
		const card = document.createElement("div");
		card.dataset.steps = "7";
		card.tabIndex = -1;
		card.scrollIntoView = vi.fn();
		card.append(document.createElement("button"));
		host.append(card);
		showStep("7");
		expect(document.activeElement).toBe(card);
	});
});
