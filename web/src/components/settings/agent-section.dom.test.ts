// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Memory, type Schedule } from "#/lib/api/index.ts";

const api = vi.hoisted(() => ({
	list: vi.fn(),
	update: vi.fn(),
	remove: vi.fn(),
	settings: vi.fn(),
	memory: vi.fn(),
	forget: vi.fn(),
}));
const viewer = vi.hoisted(() => ({ is_admin: false }));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			schedules: { list: api.list, update: api.update, remove: api.remove },
			settings: { list: api.settings },
			memory: { list: api.memory, forget: api.forget },
		},
	};
});
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	getRouteApi: () => ({
		useLoaderData: () => ({
			me: { person: { id: "ann" }, is_admin: viewer.is_admin },
		}),
	}),
}));

const { AgentSection, Schedules } = await import("./agent-section.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const schedule = (
	id: string,
	by: string,
	name: string | null = by.toUpperCase(),
): Schedule => ({
	id,
	agent: "agt_1",
	created_by: { id: by, name },
	title: `Digest ${id}`,
	prompt: "Sum up the day.",
	when: { cron: "0 9 * * *", timezone: "UTC" },
	target: "web",
	run_mode: "read_only",
	effective_run_mode: "read_only",
	state: "active",
	next_run_at: "2026-12-01T09:00:00Z",
	created_at: "2026-11-29T09:00:00Z",
});

let host: HTMLElement;
let root: Root;

beforeEach(async () => {
	for (const f of Object.values(api)) f.mockReset();
	api.list.mockResolvedValue({
		schedules: [schedule("s1", "ann"), schedule("s2", "bob", "Bob")],
	});
	api.settings.mockResolvedValue({ settings: [] });
	api.memory.mockResolvedValue({ memories: [] });
	viewer.is_admin = false;
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(createElement(Schedules, { viewer: "ann" })),
	);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
});

const settle = () =>
	act(async () => {
		await new Promise((r) => setTimeout(r, 50));
	});

const rows = () => [...host.querySelectorAll("li")];
const button = (row: Element, text: string) =>
	[...row.querySelectorAll("button")].find((b) => b.textContent === text);
const rowButtons = () => [
	...host.querySelectorAll<HTMLButtonElement>("li button"),
];
const dialogButton = (text: string) =>
	[
		...document.querySelectorAll<HTMLButtonElement>(
			"[role=alertdialog] button",
		),
	].find((b) => b.textContent === text);

describe("schedules in Settings", () => {
	it("names who made a schedule only when it isn't the viewer's", () => {
		const [mine, theirs] = rows();
		expect(mine.textContent).not.toContain("Created by");
		expect(theirs.textContent).toContain("Created by Bob");
	});

	it("says someone else made it when the core has no name for them", async () => {
		api.list.mockResolvedValue({ schedules: [schedule("s3", "gone", null)] });
		await act(async () => root.unmount());
		root = createRoot(host);
		await act(async () =>
			root.render(createElement(Schedules, { viewer: "cy" })),
		);
		await settle();
		expect(rows()[0].textContent).toContain("Created by someone else");
	});

	it("tells an admin they see everyone's schedules, and a member that changes are theirs", async () => {
		const header = async (admin: boolean) => {
			viewer.is_admin = admin;
			await act(async () => root.render(createElement(AgentSection)));
			await settle();
			return host.querySelector("header")?.textContent ?? "";
		};
		const member = await header(false);
		expect(member).toContain("Changes here are yours alone.");
		expect(member).not.toContain("everyone's schedules");
		const admin = await header(true);
		expect(admin).toContain("everyone's schedules in the org");
		expect(admin).not.toContain("yours alone");
	});

	it("asks before Remove, and removes nothing when kept", async () => {
		api.remove.mockResolvedValue(undefined);
		const [mine] = rows();
		await act(async () => button(mine, "Remove")?.click());
		await settle();
		const dialog = document.querySelector("[role=alertdialog]");
		expect(dialog?.textContent).toContain("Remove “Digest s1”?");
		expect(dialog?.textContent).toContain("can't be undone");

		await act(async () => dialogButton("Keep it")?.click());
		await settle();
		expect(api.remove).not.toHaveBeenCalled();

		await act(async () => button(rows()[0], "Remove")?.click());
		await settle();
		await act(async () => dialogButton("Remove")?.click());
		await settle();
		expect(api.remove).toHaveBeenCalledWith("s1");
	});

	it("turns off Pause and Remove while a change is on its way", async () => {
		let answer!: () => void;
		api.update.mockReturnValue(
			new Promise<void>((r) => {
				answer = r;
			}),
		);
		const pause = button(rows()[1], "Pause");
		pause?.focus();
		await act(async () => pause?.click());
		expect(api.update).toHaveBeenCalledWith("s2", { state: "paused" });
		const off = (b: HTMLButtonElement) =>
			b.getAttribute("aria-disabled") === "true";
		expect(rowButtons().every(off)).toBe(true);
		// they stay focusable, so focus isn't dropped to the page meanwhile
		expect(rowButtons().some((b) => b.disabled)).toBe(false);
		expect(document.activeElement).toBe(pause);
		await act(async () => pause?.click());
		expect(api.update).toHaveBeenCalledTimes(1);

		await act(async () => answer());
		await settle();
		expect(rowButtons().some(off)).toBe(false);
	});
});

describe("removing a row", () => {
	it("moves focus to the Schedules heading once a schedule is removed", async () => {
		api.remove.mockResolvedValue(undefined);
		api.list
			.mockResolvedValueOnce({ schedules: [schedule("s2", "bob", "Bob")] })
			.mockResolvedValue({ schedules: [schedule("s2", "bob", "Bob")] });
		await act(async () => button(rows()[0], "Remove")?.click());
		await settle();
		await act(async () => dialogButton("Remove")?.click());
		await settle();
		expect(api.remove).toHaveBeenCalledWith("s1");
		expect(document.activeElement?.id).toBe("schedules-h");
	});

	it("says Forgetting…, takes one press, then focuses the heading once forgotten", async () => {
		const memory: Memory = {
			id: "mem_1",
			text: "I take tea, not coffee.",
			saved_at: "2026-11-29T09:00:00Z",
			agent: "agt_1",
		};
		api.memory.mockResolvedValue({ memories: [memory] });
		let answer!: () => void;
		api.forget.mockReturnValue(
			new Promise<void>((r) => {
				answer = r;
			}),
		);
		await act(async () => root.render(createElement(AgentSection)));
		await settle();
		const forget = [...host.querySelectorAll("button")].find(
			(b) => b.textContent === "Forget",
		);
		forget?.focus();
		await act(async () => forget?.click());
		expect(forget?.textContent).toBe("Forgetting…");
		expect(forget?.getAttribute("aria-disabled")).toBe("true");
		expect(document.activeElement).toBe(forget);
		await act(async () => forget?.click());
		expect(api.forget).toHaveBeenCalledTimes(1);

		await act(async () => answer());
		await settle();
		expect(host.textContent).not.toContain("I take tea");
		expect(document.activeElement?.id).toBe("memory-h");
	});

	it("keeps the memory and says why in the shared words when Forget fails", async () => {
		api.memory.mockResolvedValue({
			memories: [
				{
					id: "mem_1",
					text: "I take tea.",
					saved_at: "2026-11-29T09:00:00Z",
					agent: "agt_1",
				},
			],
		});
		api.forget.mockRejectedValue(
			new ApiError("internal", "Something went wrong. Please try again.", 500),
		);
		await act(async () => root.render(createElement(AgentSection)));
		await settle();
		const forget = [...host.querySelectorAll("button")].find(
			(b) => b.textContent === "Forget",
		);
		await act(async () => forget?.click());
		await settle();
		expect(host.textContent).toContain("I take tea.");
		expect(
			host.querySelector("[aria-labelledby=memory-h] [role=alert]")
				?.textContent,
		).toBe("Something went wrong. Try again.");
		expect(forget?.textContent).toBe("Forget");
	});
});
