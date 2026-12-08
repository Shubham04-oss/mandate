// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemberRequest } from "#/lib/api/index.ts";

const api = vi.hoisted(() => ({
	answer: vi.fn(),
	decline: vi.fn(),
	delegate: vi.fn(),
}));
const router = vi.hoisted(() => ({ invalidate: vi.fn(), navigate: vi.fn() }));
const drawn = vi.hoisted(() => [] as string[]);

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
// the drawing itself is lane A's; here only which character is asked for
vi.mock("#/components/agent/agent-avatar.tsx", () => ({
	AgentAvatar: ({ character }: { character: string }) => {
		drawn.push(character);
		return null;
	},
}));

const { asksInChat, TeammateAsk } = await import("./teammate-ask.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ask: MemberRequest = {
	id: "req_1",
	state: "waiting",
	from: { id: "kabir", name: "Kabir" },
	to: { id: "ana", name: "Ana" },
	agent: { id: "kabir-op", name: "Kabir's agent" },
	question: "Should the follow-up mention the late fee?",
	created_at: "2026-12-03T10:00:00Z",
	expires_at: "2026-12-04T10:00:00Z",
};

describe("which teammates' questions a chat shows", () => {
	const handedHere = { ...ask, id: "req_2", conversation: "cnv_here" };
	const handedElsewhere = { ...ask, id: "req_3", conversation: "cnv_other" };
	const all = [ask, handedHere, handedElsewhere];

	it("shows only the ones tied to this chat; the rest wait on Home and Needs you", () => {
		expect(asksInChat(all, "cnv_here").map((r) => r.id)).toEqual(["req_2"]);
		expect(asksInChat(all, "cnv_new")).toEqual([]);
	});
});

let host: HTMLElement;
let root: Root;

beforeEach(async () => {
	for (const f of [...Object.values(api), ...Object.values(router)])
		f.mockReset();
	drawn.length = 0;
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			createElement(TeammateAsk, {
				request: ask,
				agents: [{ id: "kabir-op", avatar: "moon-mech" }],
			}),
		),
	);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
});

const button = (text: string) =>
	[...host.querySelectorAll("button")].find((b) => b.textContent === text);

describe("a teammate's question in the chat", () => {
	it("names them and asks the question, with no dot beside the name (ORY-319)", () => {
		expect(host.textContent).toContain("Kabir");
		expect(host.querySelector('[aria-label="needs you"]')).toBeNull();
		expect(host.textContent).toContain(
			"Should the follow-up mention the late fee?",
		);
		// their agent's picked character, at the corner of their initial
		expect(drawn).toContain("moon-mech");
		expect(host.textContent).toContain("K");
	});

	it("sends a written reply to the asker only, then says so", async () => {
		api.answer.mockResolvedValue(undefined);
		await act(async () => button("Reply")?.click());
		const field = host.querySelector("textarea") as HTMLTextAreaElement;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			)?.set?.call(field, "  Leave it out  ");
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => button("Send")?.click());
		expect(api.answer).toHaveBeenCalledExactlyOnceWith("req_1", {
			action: "self",
			text: "Leave it out",
			audience: "asker",
		});
		expect(host.textContent).toContain("You answered Kabir.");
		expect(host.querySelector('[aria-label="needs you"]')).toBeNull();
		expect(router.invalidate).toHaveBeenCalledOnce();
	});

	it("hands the question to your agent and opens its drafting chat", async () => {
		api.delegate.mockResolvedValue({ conversation: "cnv_draft" });
		await act(async () => button("Let my agent draft it")?.click());
		expect(api.delegate).toHaveBeenCalledExactlyOnceWith("req_1");
		expect(router.navigate).toHaveBeenCalledWith({
			to: "/agent/$conversationId",
			params: { conversationId: "cnv_draft" },
		});
	});

	it("offers the tray's three answers: reply, hand it over, or decline", () => {
		expect(button("Reply")).toBeTruthy();
		expect(button("Let my agent draft it")).toBeTruthy();
		expect(button("Decline")).toBeTruthy();
	});
});
