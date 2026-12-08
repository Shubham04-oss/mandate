// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type Agent,
	ApiError,
	type Memory,
	type Schedule,
} from "#/lib/api/index.ts";

const api = vi.hoisted(() => ({
	list: vi.fn(),
	update: vi.fn(),
	remove: vi.fn(),
	settings: vi.fn(),
	memory: vi.fn(),
	forget: vi.fn(),
	restore: vi.fn(),
	change: vi.fn(),
	agents: vi.fn(),
	rename: vi.fn(),
	setAvatar: vi.fn(),
}));
const viewer = vi.hoisted(() => ({ is_admin: false }));
const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			schedules: { list: api.list, update: api.update, remove: api.remove },
			settings: { list: api.settings, change: api.change },
			memory: { list: api.memory, forget: api.forget, restore: api.restore },
			agents: api.agents,
			agent: { rename: api.rename, setAvatar: api.setAvatar },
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

const { AgentName, AgentSection, Schedules, UNDO_MS, retiredText } =
	await import("./agent-section.tsx");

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
	toast.mockReset();
	api.list.mockResolvedValue({
		schedules: [schedule("s1", "ann"), schedule("s2", "bob", "Bob")],
	});
	api.settings.mockResolvedValue({ settings: [] });
	api.memory.mockResolvedValue({ memories: [] });
	api.agents.mockResolvedValue({ items: [] });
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
});

describe("forgetting a memory", () => {
	const tea: Memory = {
		id: "mem_1",
		text: "I take tea, not coffee.",
		saved_at: "2026-11-29T09:00:00Z",
		agent: "agt_1",
		source: "saved",
		state: "live",
	};
	const named = (text: string) =>
		[...host.querySelectorAll("button")].find((b) => b.textContent === text);
	// the real clock until the memory shows, then only Undo's timer is faked
	async function showTea() {
		api.memory.mockResolvedValue({ memories: [tea] });
		await act(async () => root.render(createElement(AgentSection)));
		await settle();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	}
	const wait = (ms: number) =>
		act(async () => {
			await vi.advanceTimersByTimeAsync(ms);
		});
	afterEach(() => vi.useRealTimers());

	it("offers Undo for a few seconds, then forgets, says Forgetting… and focuses the heading", async () => {
		let answer!: () => void;
		api.forget.mockReturnValue(
			new Promise<void>((r) => {
				answer = r;
			}),
		);
		await showTea();
		const button = named("Forget");
		button?.focus();
		await act(async () => button?.click());
		// the same button turns into Undo, so focus stays on it
		expect(button?.textContent).toBe("Undo");
		expect(document.activeElement).toBe(button);
		expect(host.textContent).toContain("Forgotten");
		await wait(UNDO_MS - 100);
		expect(api.forget).not.toHaveBeenCalled();

		await wait(100);
		expect(api.forget).toHaveBeenCalledExactlyOnceWith("mem_1");
		expect(button?.textContent).toBe("Forgetting…");
		expect(button?.getAttribute("aria-disabled")).toBe("true");
		await act(async () => button?.click());
		expect(api.forget).toHaveBeenCalledTimes(1);

		await act(async () => answer());
		expect(host.textContent).not.toContain("I take tea");
		expect(document.activeElement?.id).toBe("memory-h");
	});

	it("keeps the memory and sends nothing on Undo", async () => {
		await showTea();
		await act(async () => named("Forget")?.click());
		await act(async () => named("Undo")?.click());
		await wait(UNDO_MS * 2);
		expect(api.forget).not.toHaveBeenCalled();
		expect(named("Forget")).toBeDefined();
		expect(host.textContent).toContain("I take tea");
		expect(host.textContent).not.toContain("Forgotten");
	});

	it("forgets one waiting at once when another is forgotten", async () => {
		api.forget.mockResolvedValue(undefined);
		api.memory.mockResolvedValue({
			memories: [tea, { ...tea, id: "mem_2", text: "I live in Pune." }],
		});
		await act(async () => root.render(createElement(AgentSection)));
		await settle();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		await act(async () => named("Forget")?.click());
		await act(async () => named("Forget")?.click());
		expect(api.forget).toHaveBeenCalledExactlyOnceWith("mem_1");
		expect(host.textContent).not.toContain("I take tea");
		expect(named("Undo")).toBeDefined();
	});

	it("says Forgotten under the forgotten memory only, and names each memory's button", async () => {
		api.forget.mockResolvedValue(undefined);
		api.memory.mockResolvedValue({
			memories: [tea, { ...tea, id: "mem_2", text: "I live in Pune." }],
		});
		await act(async () => root.render(createElement(AgentSection)));
		await settle();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const forgetButtons = [
			...host.querySelectorAll<HTMLButtonElement>("button[data-memory]"),
		];
		expect(forgetButtons.map((b) => b.getAttribute("aria-label"))).toEqual([
			'Forget "I take tea, not coffee."',
			'Forget "I live in Pune."',
		]);
		await act(async () => forgetButtons[0].click());
		const [teaRow, puneRow] = [...host.querySelectorAll("li")].filter((li) =>
			li.querySelector("button[data-memory]"),
		);
		expect(teaRow.textContent).toContain("Forgotten");
		expect(puneRow.textContent).not.toContain("Forgotten");
		// nothing outside the rows repeats it after the last memory
		expect(host.textContent?.match(/Forgotten/g)).toHaveLength(1);
		expect(forgetButtons[0].getAttribute("aria-label")).toBe(
			'Undo forgetting "I take tea, not coffee."',
		);
	});

	it("forgets at once when Settings closes before the time is up, and says so if that fails", async () => {
		api.forget.mockRejectedValue(
			new ApiError("internal", "Something went wrong. Please try again.", 500),
		);
		await showTea();
		await act(async () => named("Forget")?.click());
		await act(async () => root.unmount());
		expect(api.forget).toHaveBeenCalledExactlyOnceWith("mem_1");
		await wait(0);
		expect(toast).toHaveBeenCalledWith("Something went wrong. Try again.");
		// afterEach unmounts it again
		root = createRoot(host);
	});

	it("keeps the memory and says why in the shared words when Forget fails", async () => {
		api.forget.mockRejectedValue(
			new ApiError("internal", "Something went wrong. Please try again.", 500),
		);
		await showTea();
		await act(async () => named("Forget")?.click());
		await wait(UNDO_MS);
		expect(host.textContent).toContain("I take tea");
		expect(
			host.querySelector("[aria-labelledby=memory-h] [role=alert]")
				?.textContent,
		).toBe("Something went wrong. Try again.");
		expect(named("Forget")).toBeDefined();
	});
});

describe("what it learned and set aside", () => {
	const day = 86_400_000;
	const learned: Memory = {
		id: "mem_l",
		text: "Ann reviews launch posts in #launch.",
		saved_at: "2026-11-29T09:00:00Z",
		agent: "agt_1",
		source: "learned",
		state: "live",
	};
	const old: Memory = {
		...learned,
		id: "mem_r",
		text: "Ann's 1:1 is on Mondays.",
		state: "retired",
		retired_at: new Date(Date.now() - 6 * day).toISOString(),
		retired_reason: "superseded",
	};
	const group = (id: string) =>
		host.querySelector(`[aria-labelledby=${id}]`) as HTMLElement | null;
	const named = (label: string) =>
		[...host.querySelectorAll("button")].find(
			(b) => b.getAttribute("aria-label") === label,
		);
	const dialogButton = (text: string) =>
		[
			...document.querySelectorAll<HTMLButtonElement>(
				"[role=alertdialog] button",
			),
		].find((b) => b.textContent === text);

	beforeEach(async () => {
		api.memory.mockResolvedValue({ memories: [learned, old] });
		await act(async () => root.render(createElement(AgentSection)));
		await settle();
	});

	it("marks a learned memory in words and keeps retired ones in their own group", () => {
		const live = group("memory-h")?.textContent ?? "";
		expect(live).toContain("Learned ");
		expect(live).not.toContain("Ann's 1:1 is on Mondays.");
		expect(group("retired-h")?.textContent).toContain(
			"Replaced by a newer memory · 24 days left to restore",
		);
	});

	it("restores a retired memory into the list and says so", async () => {
		api.restore.mockResolvedValue(undefined);
		await act(async () => named(`Restore "${old.text}"`)?.click());
		await settle();
		expect(api.restore).toHaveBeenCalledExactlyOnceWith("mem_r");
		expect(group("retired-h")).toBeNull();
		expect(group("memory-h")?.textContent).toContain(old.text);
		expect(toast).toHaveBeenCalledWith(
			"Restored. Your agent will use it again.",
		);
		expect(document.activeElement?.id).toBe("memory-h");
	});

	it("drops one the core can't restore any more and says why", async () => {
		api.restore.mockRejectedValue(new ApiError("not_found", "", 404));
		await act(async () => named(`Restore "${old.text}"`)?.click());
		await settle();
		expect(host.textContent).not.toContain(old.text);
		expect(group("memory-h")?.querySelector("[role=alert]")?.textContent).toBe(
			"That memory is past 30 days and can't be restored.",
		);
	});

	it("asks before forgetting a retired memory for good", async () => {
		api.forget.mockResolvedValue(undefined);
		await act(async () => named(`Forget "${old.text}"`)?.click());
		await settle();
		await act(async () => dialogButton("Keep it")?.click());
		await settle();
		expect(api.forget).not.toHaveBeenCalled();
		expect(group("retired-h")).not.toBeNull();

		await act(async () => named(`Forget "${old.text}"`)?.click());
		await settle();
		await act(async () => dialogButton("Forget")?.click());
		await settle();
		expect(api.forget).toHaveBeenCalledExactlyOnceWith("mem_r");
		expect(group("retired-h")).toBeNull();
	});

	it("turns learning off for the viewer", async () => {
		api.change.mockResolvedValue(undefined);
		const toggle = group("memory-h")?.querySelector<HTMLElement>(
			"[aria-label='Learn from my chats']",
		);
		expect(toggle?.getAttribute("aria-checked")).toBe("true");
		await act(async () => toggle?.click());
		expect(api.change).toHaveBeenCalledWith("member", "memory.learning", "off");
	});

	it("counts down the days left to restore", () => {
		const at = (daysAgo: number, reason?: Memory["retired_reason"]) =>
			retiredText(
				{
					...old,
					retired_at: new Date(
						Date.UTC(2026, 0, 31) - daysAgo * day,
					).toISOString(),
					retired_reason: reason,
				},
				Date.UTC(2026, 0, 31),
			);
		expect(at(0, "merged")).toBe(
			"Merged into another memory · 30 days left to restore",
		);
		expect(at(29, "retired")).toBe("No longer needed · 1 day left to restore");
		expect(at(31)).toBe("Set aside · Last day to restore");
	});
});

describe("naming your agent", () => {
	const atlas = {
		id: "op-ann",
		name: "Atlas",
		kind: "personal",
		owner: { id: "ann", name: "Ann", email: "ann@example.com" },
		enabled: true,
	};
	const field = () => host.querySelector<HTMLInputElement>("#agent-name");
	const type = (value: string) =>
		act(async () => {
			const input = field();
			if (!input) throw new Error("no name field");
			const set = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set;
			set?.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	const save = () =>
		act(async () => {
			host.querySelector("form")?.requestSubmit();
		});

	beforeEach(async () => {
		api.agents.mockResolvedValue({
			items: [
				atlas,
				{ ...atlas, id: "op-bob", owner: { id: "bob", name: "Bob" } },
			],
		});
		await act(async () => root.unmount());
		root = createRoot(host);
		await act(async () =>
			root.render(createElement(AgentName, { viewer: "ann" })),
		);
		await settle();
	});

	it("shows the viewer's own agent's name, and saves a new one", async () => {
		expect(field()?.value).toBe("Atlas");
		api.rename.mockResolvedValue({ ...atlas, name: "Juno" });
		await type("Juno");
		await save();
		await settle();
		expect(api.rename).toHaveBeenCalledWith("op-ann", "Juno");
		expect(field()?.value).toBe("Juno");
		expect(host.querySelector("output")?.textContent).toBe(
			"Saved. Your agent is called Juno.",
		);
	});

	it("keeps Save off until the name differs from the saved one", async () => {
		const button = () =>
			host.querySelector<HTMLButtonElement>("form button[type=submit]");
		expect(button()?.getAttribute("aria-disabled")).toBe("true");
		await save();
		expect(api.rename).not.toHaveBeenCalled();
		await type("Juno");
		expect(button()?.getAttribute("aria-disabled")).not.toBe("true");
		await type("Atlas ");
		expect(button()?.getAttribute("aria-disabled")).toBe("true");
	});

	it("says what's wrong when the core refuses the name", async () => {
		api.rename.mockRejectedValue(
			new ApiError("invalid_input", "Please check what you entered.", 400),
		);
		await type("   ");
		await save();
		await settle();
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"Give your agent a name of 1 to 40 characters, without symbols that hide text.",
		);
		expect(field()?.getAttribute("aria-invalid")).toBe("true");
		expect(host.querySelector("output")?.textContent).toBe("");
	});

	it("says so when the agents can't be loaded", async () => {
		api.agents.mockRejectedValue(new ApiError("internal", "", 500));
		await act(async () => root.unmount());
		root = createRoot(host);
		await act(async () =>
			root.render(createElement(AgentName, { viewer: "ann" })),
		);
		await settle();
		expect(field()).toBeNull();
		expect(host.textContent).toContain("Your agent couldn't be loaded.");
		api.agents.mockResolvedValue({ items: [atlas] });
		await act(async () =>
			[...host.querySelectorAll("button")]
				.find((b) => b.textContent === "Try again")
				?.click(),
		);
		await settle();
		expect(field()?.value).toBe("Atlas");
	});

	it("opens filled in from the app's loaded agents, without asking again", async () => {
		api.agents.mockClear();
		await act(async () => root.unmount());
		root = createRoot(host);
		await act(async () =>
			root.render(
				createElement(AgentName, { viewer: "ann", seed: [atlas as Agent] }),
			),
		);
		expect(field()?.value).toBe("Atlas");
		expect(host.textContent).not.toContain("Loading");
		expect(api.agents).not.toHaveBeenCalled();
	});
});

describe("picking your agent's character", () => {
	const atlas = {
		id: "op-ann",
		name: "Atlas",
		kind: "personal",
		owner: { id: "ann", name: "Ann", email: "ann@example.com" },
		enabled: true,
		avatar: "rocket",
	};
	// the character rows share the name's card: the picker row holds the radios, the other the Change button
	const radios = () => [...host.querySelectorAll<HTMLElement>("[role=radio]")];
	const radio = (name: string) =>
		radios().find((r) => r.getAttribute("aria-label") === name);
	const save = () =>
		act(async () => {
			picker()?.querySelector("form")?.requestSubmit();
		});
	const said = () =>
		button("Change")?.closest("li")?.querySelector("output")?.textContent;
	const picker = () => host.querySelector("#agent-character")?.closest("li");
	const button = (name: string) =>
		[...host.querySelectorAll<HTMLButtonElement>("button")].find(
			(b) => b.textContent === name,
		);
	const openPicker = () => act(async () => button("Change")?.click());

	beforeEach(async () => {
		api.agents.mockResolvedValue({ items: [atlas] });
		await act(async () => root.unmount());
		root = createRoot(host);
		await act(async () =>
			root.render(createElement(AgentName, { viewer: "ann" })),
		);
		await settle();
	});

	it("offers all 30 as one radio group, with the current one checked", () => {
		expect(
			host.querySelector("[aria-labelledby=name-h] [role=radiogroup]"),
		).not.toBeNull();
		expect(radios()).toHaveLength(30);
		// each is named once: no title repeating its label as a description
		expect(radios().some((r) => r.hasAttribute("title"))).toBe(false);
		const checked = radios().filter(
			(r) => r.getAttribute("aria-checked") === "true",
		);
		expect(checked.map((r) => r.getAttribute("aria-label"))).toEqual([
			"Rocket",
		]);
	});

	it("saves the picked character", async () => {
		api.setAvatar.mockResolvedValue({ ...atlas, avatar: "moon-fox" });
		await openPicker();
		await act(async () => radio("Moon Fox")?.click());
		expect(radio("Moon Fox")?.getAttribute("aria-checked")).toBe("true");
		await save();
		await settle();
		expect(api.setAvatar).toHaveBeenCalledExactlyOnceWith("op-ann", "moon-fox");
		expect(said()).toBe("Saved. Atlas is drawn as Moon Fox.");
		expect(picker()?.className).toContain("hidden");
		expect(document.activeElement).toBe(button("Change"));
	});

	it("keeps the characters folded until Change, and Cancel puts the pick back", async () => {
		expect(picker()?.className).toContain("hidden");
		await openPicker();
		expect(picker()?.className).not.toContain("hidden");
		// focus goes into the picker, on the current character
		expect(document.activeElement).toBe(radio("Rocket"));
		await act(async () => radio("Moon Fox")?.click());
		await act(async () => button("Cancel")?.click());
		expect(picker()?.className).toContain("hidden");
		// and comes back to Change, not the top of the page
		expect(document.activeElement).toBe(button("Change"));
		expect(radio("Rocket")?.getAttribute("aria-checked")).toBe("true");
		expect(api.setAvatar).not.toHaveBeenCalled();
	});

	it("says why when the core refuses, and keeps the pick", async () => {
		api.setAvatar.mockRejectedValue(new ApiError("forbidden", "", 403));
		await openPicker();
		await act(async () => radio("Moon Fox")?.click());
		await save();
		await settle();
		expect(picker()?.querySelector("[role=alert]")?.textContent).toBe(
			"Only its owner, or an org owner or admin, can change this agent's character.",
		);
		expect(said()).toBe("");
		// the picker stays open, so the reason can be seen next to the pick
		expect(picker()?.className).not.toContain("hidden");
		expect(radio("Moon Fox")?.getAttribute("aria-checked")).toBe("true");
	});
});
