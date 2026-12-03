// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({
	updateBot: vi.fn(),
	changed: vi.fn(),
	refused: vi.fn(),
	retry: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: { org: { team: { agents: { update: mocks.updateBot } } } },
	};
});

const { PauseResume, AgentUnavailable } = await import("./agent-pages.tsx");
const { ApiError } = await import("#/lib/api/index.ts");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ops: Agent = {
	id: "agt_ops",
	name: "Ops bot",
	kind: "team",
	owner: { id: "eng", name: "Engineering" },
	enabled: true,
};

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	for (const m of Object.values(mocks)) m.mockReset();
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	document.body.innerHTML = "";
});

async function render(node: ReactNode) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root.render(node));
}
async function again(node: ReactNode) {
	await act(async () => root.unmount());
	host.remove();
	await render(node);
}

const button = (text: string) =>
	[...host.querySelectorAll("button")].find((b) => b.textContent === text);
const pauseResume = (agent: Agent) =>
	createElement(PauseResume, {
		agent,
		onChanged: mocks.changed,
		onRefused: mocks.refused,
	});

describe("a team bot's Pause and Resume", () => {
	it("pauses a running bot", async () => {
		mocks.updateBot.mockResolvedValue({ ...ops, enabled: false, paused: true });
		await render(pauseResume(ops));
		await act(async () => button("Pause")?.click());
		expect(mocks.updateBot).toHaveBeenCalledWith("eng", "agt_ops", {
			paused: true,
		});
		expect(mocks.changed).toHaveBeenCalled();
	});

	it("offers a paused bot Resume", async () => {
		mocks.updateBot.mockResolvedValue(ops);
		await render(pauseResume({ ...ops, enabled: false, paused: true }));
		expect(button("Pause")).toBeUndefined();
		await act(async () => button("Resume")?.click());
		expect(mocks.updateBot).toHaveBeenCalledWith("eng", "agt_ops", {
			paused: false,
		});
	});

	it("offers nothing for a bot turned off outside its team, or a personal agent", async () => {
		await render(pauseResume({ ...ops, enabled: false }));
		expect(host.querySelector("button")).toBeNull();
		await again(
			pauseResume({
				...ops,
				kind: "personal",
				owner: { id: "ann", name: "Ann", email: null },
			}),
		);
		expect(host.querySelector("button")).toBeNull();
	});

	it("hands a 403 up, and says why anything else failed", async () => {
		mocks.updateBot.mockRejectedValueOnce(
			new ApiError("forbidden", "Forbidden.", 403),
		);
		await render(pauseResume(ops));
		await act(async () => button("Pause")?.click());
		expect(mocks.refused).toHaveBeenCalled();
		expect(mocks.changed).not.toHaveBeenCalled();
		mocks.updateBot.mockRejectedValueOnce(
			new ApiError(
				"conflict",
				"This bot was turned off outside its team.",
				409,
			),
		);
		await act(async () => button("Pause")?.click());
		expect(host.querySelector("[role=alert]")?.textContent).toBeTruthy();
	});
});

describe("an agent that can't be shown", () => {
	it("is final when gone or refused, and can be tried again otherwise", async () => {
		await render(
			createElement(AgentUnavailable, {
				error: new ApiError("not_found", "Not found.", 404),
				onRetry: mocks.retry,
			}),
		);
		expect(host.textContent).toContain(
			"This agent doesn't exist, or you can't see it.",
		);
		expect(host.querySelector("button")).toBeNull();
		await again(
			createElement(AgentUnavailable, {
				error: new ApiError("internal", "Oops.", 500),
				onRetry: mocks.retry,
			}),
		);
		const retry = host.querySelector("button");
		expect(retry?.textContent).toBe("Try again");
		await act(async () => retry?.click());
		expect(mocks.retry).toHaveBeenCalled();
	});
});
