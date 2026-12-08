// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamMemory as Entry, TeamDetail } from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	add: vi.fn(),
	forget: vi.fn(),
	toast: vi.fn(),
	invalidate: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			org: {
				team: {
					memory: { list: mocks.list, add: mocks.add, forget: mocks.forget },
				},
			},
		},
	};
});
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	useRouter: () => ({ invalidate: mocks.invalidate }),
}));

const { TeamMemory } = await import("./team-memory.tsx");
const { ApiError } = await import("#/lib/api/index.ts");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const team = (can_manage: boolean): TeamDetail => ({
	id: "eng",
	name: "Engineering",
	source: "manual",
	approvals: "any_member",
	bots_answer_org: false,
	is_admin: can_manage,
	can_manage,
	members: [],
});

const entry = (id: string, text: string): Entry => ({
	id,
	text,
	saved_at: new Date().toISOString(),
});

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	for (const m of Object.values(mocks)) m.mockReset();
	mocks.list.mockResolvedValue({
		memories: [entry("m1", "Standup skips Fridays.")],
	});
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	document.body.innerHTML = "";
});

const settle = () =>
	act(async () => {
		await new Promise((r) => setTimeout(r, 50));
	});

async function render(manage: boolean) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(createElement(TeamMemory, { team: team(manage) })),
	);
	await settle();
}

const button = (label: string) =>
	[...document.querySelectorAll<HTMLButtonElement>("button")].find(
		(b) => (b.getAttribute("aria-label") ?? b.textContent) === label,
	);

async function typeInto(el: HTMLTextAreaElement, value: string) {
	await act(async () => {
		const set = Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)?.set;
		set?.call(el, value);
		el.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

describe("a team's memory", () => {
	it("shows a member what its bots remember, read-only", async () => {
		await render(false);
		expect(host.textContent).toContain("Standup skips Fridays.");
		expect(host.textContent).toContain(
			"Only this team's admins and org admins can add to or forget its memory.",
		);
		expect(host.querySelector("textarea")).toBeNull();
		expect(button('Forget "Standup skips Fridays."')).toBeUndefined();
	});

	it("says when there's nothing yet", async () => {
		mocks.list.mockResolvedValue({ memories: [] });
		await render(true);
		expect(host.textContent).toContain(
			"Nothing yet. Add what its bots should know about how this team works.",
		);
	});

	it("lets an admin add an entry, and says when it was already there", async () => {
		mocks.add.mockResolvedValue({ id: "m2", duplicate: false });
		await render(true);
		const field = host.querySelector("textarea") as HTMLTextAreaElement;
		await typeInto(field, "  Deploys freeze on Fridays. ");
		mocks.list.mockResolvedValue({
			memories: [
				entry("m2", "Deploys freeze on Fridays."),
				entry("m1", "Standup skips Fridays."),
			],
		});
		await act(async () => button("Remember")?.click());
		await settle();
		expect(mocks.add).toHaveBeenCalledWith("eng", {
			text: "Deploys freeze on Fridays.",
		});
		expect(mocks.toast).toHaveBeenCalledWith("Remembered");
		expect(host.textContent).toContain("Deploys freeze on Fridays.");
		expect(field.value).toBe("");

		mocks.add.mockResolvedValue({ id: "m2", duplicate: true });
		await typeInto(field, "Deploys freeze on Fridays.");
		await act(async () => button("Remember")?.click());
		await settle();
		expect(mocks.toast).toHaveBeenLastCalledWith("Already remembered");
	});

	it("asks for text before adding", async () => {
		await render(true);
		await act(async () => button("Remember")?.click());
		expect(document.getElementById("team-memory-text-error")?.textContent).toBe(
			"Write what its bots should remember.",
		);
		expect(mocks.add).not.toHaveBeenCalled();
	});

	it("shows the core's reason for a screened entry, and goes read-only on a 403", async () => {
		mocks.add.mockRejectedValueOnce(
			new ApiError("screened_out", "This can't be saved.", 422),
		);
		await render(true);
		const field = host.querySelector("textarea") as HTMLTextAreaElement;
		await typeInto(field, "my password is hunter2");
		await act(async () => button("Remember")?.click());
		await settle();
		expect(document.getElementById("team-memory-text-error")?.textContent).toBe(
			"This can't be saved.",
		);

		mocks.add.mockRejectedValueOnce(new ApiError("forbidden", "No", 403));
		await act(async () => button("Remember")?.click());
		await settle();
		expect(host.querySelector("textarea")).toBeNull();
		expect(host.textContent).toContain(
			"Only this team's admins and org admins can add to or forget its memory.",
		);
	});

	it("forgets an entry only after confirming", async () => {
		mocks.forget.mockResolvedValue(undefined);
		await render(true);
		await act(async () => button('Forget "Standup skips Fridays."')?.click());
		await settle();
		expect(document.querySelector("[role=alertdialog]")?.textContent).toContain(
			"Forget this memory?",
		);
		expect(mocks.forget).not.toHaveBeenCalled();
		mocks.list.mockResolvedValue({ memories: [] });
		const confirm = [
			...document.querySelectorAll<HTMLButtonElement>(
				"[role=alertdialog] button",
			),
		].find((b) => b.textContent === "Forget");
		await act(async () => confirm?.click());
		await settle();
		expect(mocks.forget).toHaveBeenCalledWith("eng", "m1");
		expect(mocks.toast).toHaveBeenCalledWith("Forgotten");
		expect(host.textContent).not.toContain("Standup skips Fridays.");
	});

	it("says who may see it on a 403, and offers a retry on any other failure", async () => {
		mocks.list.mockRejectedValue(new ApiError("forbidden", "No", 403));
		await render(false);
		expect(host.textContent).toContain(
			"Only this team's members and org admins can see its memory.",
		);
		await act(async () => root.unmount());
		host.remove();

		mocks.list.mockRejectedValueOnce(new ApiError("internal", "", 500));
		mocks.list.mockResolvedValueOnce({
			memories: [entry("m1", "Standup skips Fridays.")],
		});
		await render(false);
		expect(host.querySelector("[role=alert]")).not.toBeNull();
		await act(async () => button("Try again")?.click());
		await settle();
		expect(host.textContent).toContain("Standup skips Fridays.");
	});
});
