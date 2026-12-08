// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemberRequest } from "#/lib/api/index.ts";
import { MAX_ANSWER } from "#/lib/requests.ts";

const api = vi.hoisted(() => ({
	answer: vi.fn(),
	decline: vi.fn(),
	delegate: vi.fn(),
}));
const router = vi.hoisted(() => ({ invalidate: vi.fn(), navigate: vi.fn() }));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			requests: {
				answer: api.answer,
				decline: api.decline,
				delegate: api.delegate,
			},
		},
	};
});
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	useRouter: () => ({ invalidate: router.invalidate }),
	useNavigate: () => router.navigate,
}));

const { RequestReply } = await import("./request-reply.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const request: MemberRequest = {
	id: "req_1",
	state: "waiting",
	from: { id: "bo", name: "Bo" },
	to: { id: "ana", name: "Ana" },
	agent: { id: "bo-op", name: "Bo's agent" },
	question: "Is the deck ready?",
	created_at: "2026-11-30T10:00:00Z",
	expires_at: "2026-12-01T10:00:00Z",
};

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	for (const f of [...Object.values(api), ...Object.values(router)])
		f.mockReset();
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
});

async function render(
	onDone?: (outcome: string) => void,
	shown: MemberRequest = request,
) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root.render(createElement(RequestReply, { request: shown, onDone }));
	});
}

const field = () => host.querySelector("input") as HTMLInputElement;
const send = () =>
	[...host.querySelectorAll("button")].find((b) => b.textContent === "Send");

/** Types into the field as a person would, so React sees the change. */
async function type(value: string) {
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(field(), value);
		field().dispatchEvent(new Event("input", { bubbles: true }));
	});
}

describe("the quick reply", () => {
	it("holds no more than the core takes, and sends nothing blank", async () => {
		await render();
		// mirrors MAX_ANSWER_CHARS in core/src/pending/requests.rs
		expect(MAX_ANSWER).toBe(4000);
		expect(field().maxLength).toBe(MAX_ANSWER);
		expect(send()?.disabled).toBe(true);
		await type("   ");
		expect(send()?.disabled).toBe(true);
		await type("Friday");
		expect(send()?.disabled).toBe(false);
	});

	it("goes to the asker only, trimmed, and says so", async () => {
		api.answer.mockResolvedValue(undefined);
		const onDone = vi.fn();
		await render(onDone);
		expect(host.textContent).toContain("Only Bo sees it");
		expect(host.textContent).not.toContain("thread");
		await type("  It's ready on Friday  ");
		await act(async () => send()?.click());
		expect(api.answer).toHaveBeenCalledExactlyOnceWith("req_1", {
			action: "self",
			text: "It's ready on Friday",
			audience: "asker",
		});
		expect(onDone).toHaveBeenCalledWith("You answered Bo.");
		expect(router.invalidate).toHaveBeenCalledOnce();
	});
});

/** Ana's agent drafted from her own mail, so the core held the draft for her (ORY-212). */
const heldRequest: MemberRequest = {
	...request,
	state: "working",
	conversation: "cnv_draft",
	draft: { text: "The deck ships Friday.", audience: "thread" },
	sources: [
		{
			tool: "composio.gmail.search",
			effect: "read",
			class: "private",
			calls: 2,
		},
		{ tool: "web.search", effect: "read", class: "public", calls: 1 },
	],
};
const button = (text: string) =>
	[...host.querySelectorAll("button")].find((b) => b.textContent === text);
const textarea = () => host.querySelector("textarea") as HTMLTextAreaElement;

async function write(value: string) {
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)?.set?.call(textarea(), value);
		textarea().dispatchEvent(new Event("input", { bubbles: true }));
	});
}

describe("a draft held for the asked member", () => {
	it("shows the draft, what it used and the four actions", async () => {
		await render(undefined, heldRequest);
		expect(host.textContent).toContain("The deck ships Friday.");
		const used = [...host.querySelectorAll("li")].map((l) => l.textContent);
		expect(used).toEqual([
			"composio.gmail.search · private to you",
			"web.search · public web",
		]);
		for (const label of ["Send as is", "Edit", "Write my own", "Decline"])
			expect(button(label)).toBeDefined();
		// the draft's audience, not the quick reply's
		expect(host.textContent).toContain(
			"Everyone in the thread it came from sees it.",
		);
		expect(field()).toBeNull();
		expect(button("Let my agent draft it")).toBeUndefined();
	});

	it("sends the draft as is, with no text", async () => {
		api.answer.mockResolvedValue(undefined);
		const onDone = vi.fn();
		await render(onDone, heldRequest);
		await act(async () => button("Send as is")?.click());
		expect(api.answer).toHaveBeenCalledExactlyOnceWith("req_1", {
			action: "send",
		});
		expect(onDone).toHaveBeenCalledWith("You answered Bo.");
		expect(router.invalidate).toHaveBeenCalledOnce();
	});

	it("edits the draft from its own words", async () => {
		api.answer.mockResolvedValue(undefined);
		await render(undefined, heldRequest);
		await act(async () => button("Edit")?.click());
		expect(textarea().value).toBe("The deck ships Friday.");
		expect(textarea().maxLength).toBe(MAX_ANSWER);
		await write("  The deck ships Monday.  ");
		await act(async () => button("Send")?.click());
		expect(api.answer).toHaveBeenCalledExactlyOnceWith("req_1", {
			action: "edit",
			text: "The deck ships Monday.",
		});
	});

	it("sends the owner's own words to whoever the draft was for", async () => {
		api.answer.mockResolvedValue(undefined);
		await render(undefined, heldRequest);
		await act(async () => button("Write my own")?.click());
		expect(textarea().value).toBe("");
		expect(button("Send")?.disabled).toBe(true);
		await write("Ask me on Monday");
		await act(async () => button("Send")?.click());
		expect(api.answer).toHaveBeenCalledExactlyOnceWith("req_1", {
			action: "self",
			text: "Ask me on Monday",
			audience: "thread",
		});
	});

	it("goes back to the draft without sending", async () => {
		await render(undefined, heldRequest);
		await act(async () => button("Write my own")?.click());
		await act(async () => button("Back to the draft")?.click());
		expect(textarea()).toBeNull();
		expect(button("Send as is")).toBeDefined();
		expect(api.answer).not.toHaveBeenCalled();
	});

	it("declines through the answer action", async () => {
		api.answer.mockResolvedValue(undefined);
		const onDone = vi.fn();
		await render(onDone, heldRequest);
		await act(async () => button("Decline")?.click());
		expect(api.answer).toHaveBeenCalledExactlyOnceWith("req_1", {
			action: "decline",
		});
		expect(api.decline).not.toHaveBeenCalled();
		expect(onDone).toHaveBeenCalledWith("You declined Bo's request.");
	});

	it("says why the core refused, and keeps the draft", async () => {
		const { ApiError } = await import("#/lib/api/index.ts");
		api.answer.mockRejectedValue(
			new ApiError(
				"conflict",
				"There is no draft waiting for you to send.",
				409,
			),
		);
		await render(undefined, heldRequest);
		await act(async () => button("Send as is")?.click());
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"There is no draft waiting for you to send.",
		);
		expect(host.textContent).toContain("The deck ships Friday.");
	});

	it("shows the quick reply when nothing is held", async () => {
		// working with no draft: the agent is still drafting, or the core gave this view no draft
		await render(undefined, { ...heldRequest, draft: undefined });
		expect(host.textContent).not.toContain("What it used");
		expect(host.textContent).not.toContain("composio.gmail.search");
	});
});

describe("the chat's ask reply", () => {
	const renderChat = async () => {
		const { ChatAskReply } = await import("./request-reply.tsx");
		host = document.createElement("div");
		document.body.append(host);
		root = createRoot(host);
		await act(async () => {
			root.render(
				createElement(ChatAskReply, { request, primary: "", secondary: "" }),
			);
		});
	};

	it("declines right here, as the tray does", async () => {
		api.decline.mockResolvedValue(undefined);
		await renderChat();
		await act(async () => button("Decline")?.click());
		expect(api.decline).toHaveBeenCalledExactlyOnceWith("req_1");
	});

	it("names the action that failed when the core gave no reason", async () => {
		api.decline.mockRejectedValue(new TypeError("Failed to fetch"));
		await renderChat();
		await act(async () => button("Decline")?.click());
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"Couldn't decline Bo's request. Try again.",
		);
	});
});
