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

async function render(onDone?: (outcome: string) => void) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root.render(createElement(RequestReply, { request, onDone }));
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
		expect(api.answer).toHaveBeenCalledExactlyOnceWith(
			"req_1",
			"It's ready on Friday",
			"asker",
		);
		expect(onDone).toHaveBeenCalledWith("You answered Bo.");
		expect(router.invalidate).toHaveBeenCalledOnce();
	});
});
