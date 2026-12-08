// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AgentThreadDetail,
	ApiError,
	type DirectoryNode,
} from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({
	review: vi.fn(),
	invalidate: vi.fn(),
	toast: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return { ...mod, api: { agentThreads: { review: mocks.review } } };
});
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	Link: ({ children }: { children: ReactNode }) =>
		createElement("a", {}, children),
	useRouter: () => ({ invalidate: mocks.invalidate }),
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));

const { AgentThreadPage, threadNames, threadRow, threadStatus } = await import(
	"./agent-thread-page.tsx"
);

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
const names: Record<string, DirectoryNode> = {
	agt_tally: { kind: "agent", id: "agt_tally", name: "Tally" },
	agt_ada: {
		kind: "agent",
		id: "agt_ada",
		name: "Atlas",
		owner: { kind: "member", id: "mem_ada", name: "Ada" },
	},
	mem_kabir: { kind: "member", id: "mem_kabir", name: "Kabir" },
};
const thread = (more: Partial<AgentThreadDetail> = {}): AgentThreadDetail => ({
	id: "ath_1",
	state: "open",
	side: "target",
	asker: { agent: "agt_tally", member: "mem_kabir" },
	target: { agent: "agt_ada", team: null },
	hop: 1,
	root: { id: "mem_kabir", name: "Kabir" },
	may_review: true,
	created_at: at(-40),
	expires_at: at(60 * 23),
	// out of order, so the page has to sort them
	messages: [
		{
			id: "msg_reply",
			seq: 2,
			side: "target",
			state: "held",
			text: null,
			path: null,
			created_at: at(-38),
			draft: "Q3 was $4.2M.",
		},
		{
			id: "msg_ask",
			seq: 1,
			side: "asker",
			state: "posted",
			text: "What was Q3 revenue?",
			path: null,
			created_at: at(-40),
		},
	],
	...more,
});

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	for (const f of Object.values(mocks)) f.mockReset();
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
});

async function show(t: AgentThreadDetail | null) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			createElement(AgentThreadPage, { thread: t, names, me: "mem_ada" }),
		),
	);
}

const button = (text: string, within: ParentNode = document.body) =>
	[...within.querySelectorAll<HTMLButtonElement>("button")].find(
		(b) => b.textContent === text,
	);

describe("an agent thread's page (ORY-270)", () => {
	it("names who asks and who answers, and lists the messages in order", async () => {
		await show(thread());
		expect(host.querySelector("h1")?.textContent).toBe("Tally asked Atlas");
		const facts = [...host.querySelectorAll("dd")].map((d) => d.textContent);
		expect(facts).toEqual(["Tally, Kabir's agent", "Atlas, your agent"]);
		const items = [...host.querySelectorAll("ol > li")];
		expect(items[0].textContent).toContain("What was Q3 revenue?");
		expect(items[1].textContent).toContain("Q3 was $4.2M.");
	});

	it("marks the held reply as needing you, in gold, for screen readers too", async () => {
		await show(thread());
		const held = host.querySelectorAll("ol > li")[1];
		expect(held.querySelector(".text-gold-text")?.textContent).toBe(
			"Atlas, needs you",
		);
		expect(held.textContent).toContain("Needs you");
	});

	it("sends the draft as it is, says so and reloads", async () => {
		mocks.review.mockResolvedValue(undefined);
		await show(thread());
		await act(async () => button("Send as is")?.click());
		expect(mocks.review).toHaveBeenCalledWith("ath_1", "msg_reply", {
			action: "send",
		});
		expect(mocks.toast).toHaveBeenCalledWith("Reply sent");
		expect(mocks.invalidate).toHaveBeenCalled();
	});

	it("sends an edit of the draft", async () => {
		mocks.review.mockResolvedValue(undefined);
		await show(thread());
		await act(async () => button("Edit")?.click());
		const field = host.querySelector("textarea") as HTMLTextAreaElement;
		expect(field.value).toBe("Q3 was $4.2M.");
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			)?.set?.call(field, "  Q3 was about $4M. ");
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => button("Send")?.click());
		expect(mocks.review).toHaveBeenCalledWith("ath_1", "msg_reply", {
			action: "edit",
			text: "Q3 was about $4M.",
		});
	});

	it("asks once more before declining", async () => {
		mocks.review.mockResolvedValue(undefined);
		await show(thread());
		await act(async () => button("Decline")?.click());
		expect(mocks.review).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("Decline this reply?");
		await act(async () => button("Decline reply")?.click());
		expect(mocks.review).toHaveBeenCalledWith("ath_1", "msg_reply", {
			action: "decline",
		});
		expect(mocks.toast).toHaveBeenCalledWith("Reply declined");
	});

	it("shows why the core refused, and reloads when it was settled elsewhere", async () => {
		mocks.review.mockRejectedValue(
			new ApiError("conflict", "This thread has ended.", 409),
		);
		await show(thread());
		await act(async () => button("Send as is")?.click());
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"This thread has ended.",
		);
		expect(mocks.invalidate).toHaveBeenCalled();
	});

	it("tells the asking side the reply waits for its owner, with nothing to do", async () => {
		const t = thread({
			side: "asker",
			asker: { agent: "agt_tally", member: "mem_ada" },
			may_review: false,
		});
		t.messages[0].draft = undefined;
		await show(t);
		expect(host.textContent).toContain(
			"This reply waits for Ada to review it.",
		);
		expect(host.textContent).not.toContain("Needs you");
		expect(button("Send as is")).toBeUndefined();
	});

	it("names a team bot's team, and who started a longer chain", async () => {
		await show(
			thread({
				target: { agent: "agt_ops", team: "team_platform" },
				root: { id: "mem_lin", name: "Lin" },
				may_review: false,
				messages: [],
			}),
		);
		const facts = [...host.querySelectorAll("dd")].map((d) => d.textContent);
		expect(facts).toEqual([
			"Tally, Kabir's agent",
			"An agent, a team's bot",
			"Lin",
		]);
		expect(host.textContent).toContain("Nothing's been said yet.");
	});

	it("shows how a sent or declined reply ended", async () => {
		const t = thread({ state: "closed" });
		t.messages[0] = {
			...t.messages[0],
			state: "released",
			text: "Q3 was $4M.",
			path: "edit",
			draft: undefined,
		};
		await show(t);
		expect(host.textContent).toContain("Edited before it was sent");
		await show(
			thread({
				messages: [
					{ ...thread().messages[0], state: "declined", draft: undefined },
				],
			}),
		);
		expect(host.textContent).toContain("This reply was declined");
	});

	it("says when the thread is gone or not yours", async () => {
		await show(null);
		expect(host.textContent).toContain(
			"This conversation is gone, or it isn't yours to see.",
		);
	});
});

describe("threadNames", () => {
	it("looks each id up once, and leaves out what it can't find", async () => {
		const byId = vi.fn(async (_kind: string, id: string) =>
			id === "agt_tally"
				? { status: "resolved" as const, pick: names.agt_tally }
				: id === "mem_kabir"
					? Promise.reject(new Error("down"))
					: { status: "none" as const },
		);
		const t = thread({ target: { agent: "agt_tally", team: "team_x" } });
		expect(await threadNames([t, t], byId)).toEqual({
			agt_tally: names.agt_tally,
		});
		expect(byId.mock.calls).toEqual([
			["agent", "agt_tally"],
			["member", "mem_kabir"],
			["team", "team_x"],
		]);
	});
});

describe("a thread's row in Activity", () => {
	it("opens the thread, and says what it has left or how it ended", () => {
		const row = threadRow(thread(), names);
		expect(row).toMatchObject({
			threadId: "ath_1",
			title: "Tally asked Atlas",
			kind: "running",
			detail: "23 h left",
		});
		expect(threadRow(thread({ state: "closed" }), names).kind).toBe("done");
		expect(threadStatus(thread({ state: "expired" }))).toBe("Expired");
		expect(threadStatus(thread({ state: "cancelled" }))).toBe("Called off");
	});
});
