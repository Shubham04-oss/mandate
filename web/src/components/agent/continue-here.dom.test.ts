// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "#/lib/api/index.ts";
import type { ContinueReason } from "#/lib/conversation.ts";

const api = vi.hoisted(() => ({ continue: vi.fn() }));
const router = vi.hoisted(() => ({ invalidate: vi.fn(), navigate: vi.fn() }));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return { ...mod, api: { conversations: { continue: api.continue } } };
});
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	useRouter: () => ({ invalidate: router.invalidate }),
	useNavigate: () => router.navigate,
	Link: ({
		children,
		to,
		params,
		...rest
	}: {
		children: ReactNode;
		to: string;
		params: { conversationId: string };
	}) =>
		createElement(
			"a",
			{ ...rest, href: to.replace("$conversationId", params.conversationId) },
			children,
		),
}));

const { ContinueHere, ContinuedFrom, takeCarried } = await import(
	"./continue-here.tsx"
);

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	for (const f of [...Object.values(api), ...Object.values(router)])
		f.mockReset();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
});

async function render(
	reason: ContinueReason,
	channel: "web" | "slack" = "slack",
	onStop?: () => void,
	unsent?: string,
) {
	await act(async () => {
		root.render(
			createElement(ContinueHere, {
				conversation: { id: "cnv_src", channel },
				reason,
				onStop,
				unsent,
			}),
		);
	});
}

const button = (name: string) =>
	[...host.querySelectorAll("button")].find((b) => b.textContent === name);

async function click(b: HTMLButtonElement | undefined) {
	await act(async () => {
		b?.click();
	});
}

describe("Continue here", () => {
	it("says the conversation is in another channel, and opens the new chat once the core makes it", async () => {
		api.continue.mockResolvedValue({ conversation: "cnv_new" });
		await render("channel");
		expect(host.textContent).toContain("This conversation is in Slack.");
		await click(button("Continue here"));
		expect(api.continue).toHaveBeenCalledWith("cnv_src");
		expect(router.navigate).toHaveBeenCalledWith({
			to: "/agent/$conversationId",
			params: { conversationId: "cnv_new" },
		});
	});

	it("can't be pressed twice while the core is making the new chat", async () => {
		let finish: (v: { conversation: string }) => void = () => {};
		api.continue.mockReturnValue(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		await render("channel");
		await click(button("Continue here"));
		const busy = button("Continuing…");
		expect(busy?.disabled).toBe(true);
		await click(busy);
		expect(api.continue).toHaveBeenCalledTimes(1);
		await act(async () => finish({ conversation: "cnv_new" }));
	});

	it("shows a conversation that isn't yours to continue as unavailable, with no button left", async () => {
		api.continue.mockRejectedValue(
			new ApiError("not_found", "Not found.", 404),
		);
		await render("channel");
		await click(button("Continue here"));
		const alert = host.querySelector('[role="alert"]');
		expect(alert?.textContent).toBe(
			"You can't continue this one. Only the person who started it, or someone who took part in it in a shared channel, can.",
		);
		expect(button("Continue here")).toBeUndefined();
		expect(router.navigate).not.toHaveBeenCalled();
	});

	it("keeps the button after a failure worth retrying, and refreshes the list", async () => {
		api.continue.mockRejectedValue(
			new ApiError("rate_limited", "Too many.", 429, 30),
		);
		await render("ended", "web");
		expect(host.textContent).toContain("This conversation has ended.");
		await click(button("Continue in a new chat"));
		expect(host.querySelector('[role="alert"]')?.textContent).toBe(
			"Too many new chats at once. Try again in 1 minute.",
		);
		expect(button("Continue in a new chat")?.disabled).toBe(false);
		// a new chat that couldn't start still shows in the list, failed
		expect(router.invalidate).toHaveBeenCalled();
	});

	it("carries a reply the ended chat refused into the new chat's reply box, once", async () => {
		api.continue.mockResolvedValue({ conversation: "cnv_new" });
		await render("ended", "web", undefined, "how many unread emails?");
		expect(host.textContent).toContain(
			"Your message wasn't sent. It will be waiting in the new chat.",
		);
		await click(button("Continue in a new chat"));
		expect(takeCarried("cnv_new")).toBe("how many unread emails?");
		expect(takeCarried("cnv_new")).toBe("");
	});

	it("carries nothing when no reply was refused", async () => {
		api.continue.mockResolvedValue({ conversation: "cnv_other" });
		await render("ended", "web");
		expect(host.textContent).not.toContain("Your message wasn't sent.");
		await click(button("Continue in a new chat"));
		expect(takeCarried("cnv_other")).toBe("");
	});

	it("offers Stop beside it only while there's a turn to stop", async () => {
		const stop = vi.fn();
		await render("expired", "web", stop);
		await click(button("Stop"));
		expect(stop).toHaveBeenCalled();
		await render("expired", "web");
		expect(button("Stop")).toBeUndefined();
		expect(button("Continue in a new chat")).toBeDefined();
	});
});

describe("Continued from", () => {
	it("links back to the conversation this one continues", async () => {
		await act(async () => {
			root.render(
				createElement(ContinuedFrom, {
					from: { id: "cnv_src", channel: "slack" },
				}),
			);
		});
		const link = host.querySelector("a");
		expect(link?.textContent).toBe("Continued from Slack");
		expect(link?.getAttribute("href")).toBe("/agent/cnv_src");
	});
});
