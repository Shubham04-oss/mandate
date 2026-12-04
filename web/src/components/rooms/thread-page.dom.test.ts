// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	Agent,
	Approval,
	Me,
	MessagePage,
	Room,
} from "#/lib/api/index.ts";
import type { ChatMessage } from "#/lib/chat-messages.ts";

const mocks = vi.hoisted(() => ({
	roomsList: vi.fn(),
	roomMessages: vi.fn(),
	roomSend: vi.fn(),
	roomRead: vi.fn(),
	dmsList: vi.fn(),
	dmMessages: vi.fn(),
	dmSend: vi.fn(),
	dmRead: vi.fn(),
	team: vi.fn(),
	start: vi.fn(),
	get: vi.fn(),
	send: vi.fn(),
	listen: vi.fn(),
	invalidate: vi.fn(),
	navigate: vi.fn(),
	toast: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			rooms: {
				list: mocks.roomsList,
				messages: mocks.roomMessages,
				send: mocks.roomSend,
				read: mocks.roomRead,
			},
			dms: {
				list: mocks.dmsList,
				messages: mocks.dmMessages,
				send: mocks.dmSend,
				read: mocks.dmRead,
			},
			org: { team: { get: mocks.team } },
			conversations: { start: mocks.start, get: mocks.get, send: mocks.send },
		},
	};
});
vi.mock("sonner", () => ({ toast: mocks.toast }));
// the chat beside a thread hears nothing from the core in these tests
vi.mock("#/lib/conversation-stream.ts", async (real) => ({
	...(await real<object>()),
	listen: mocks.listen,
}));
vi.mock("#/lib/analytics.ts", () => ({
	track: vi.fn(),
	lengthBucket: vi.fn(),
}));
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	// the address a Link goes to, with its params filled in and its search after it
	Link: ({
		children,
		to,
		params = {},
		search,
	}: {
		children: ReactNode;
		to: string;
		params?: Record<string, string>;
		search?:
			| Record<string, string>
			| ((prev: object) => Record<string, string | undefined>);
	}) =>
		createElement(
			"a",
			{
				href:
					to.replace(/\$(\w+)/g, (_, k: string) => params[k] ?? "") +
					(search
						? `?${new URLSearchParams(
								Object.entries(
									typeof search === "function" ? search({}) : search,
								).filter((e): e is [string, string] => e[1] !== undefined),
							)}`
						: ""),
			},
			children,
		),
	useRouter: () => ({ invalidate: mocks.invalidate }),
	useNavigate: () => mocks.navigate,
}));

const { ThreadPage, ThreadEmpty } = await import("./thread-page.tsx");
const { loadRoom } = await import("#/routes/_app/rooms/$roomId.tsx");
const { loadDm } = await import("#/routes/_app/dms/$dmId.tsx");
const { ApiError } = await import("#/lib/api/index.ts");
const { ChatMessages } = await import(
	"#/components/agent/conversation-view.tsx"
);
const { readPref, sidebarTeam, threadChat, writePref } = await import(
	"#/lib/preferences.ts"
);

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ada = { id: "mem_ada", name: "Ada Brennan", email: "ada@example.com" };
const me: Me = {
	person: ada,
	org: { id: "org", name: "Northstar", summary: null },
	orgs: [],
	mfa_enabled: false,
	is_admin: false,
	role: "member",
	teams: [{ id: "team_platform", name: "Platform" }],
};
const atlas: Agent = {
	id: "agt_ada",
	name: "Atlas",
	kind: "personal",
	owner: ada,
	enabled: true,
};
const bot = (id: string, name: string, over: Partial<Agent> = {}): Agent => ({
	id,
	name,
	kind: "team",
	owner: { id: "team_platform", name: "Platform" },
	enabled: true,
	...over,
});
const launch: Room = {
	id: "room_launch",
	name: "launch",
	team: { id: "team_platform", name: "Platform" },
	unread: 2,
	last_message_at: null,
	created_at: "2026-12-01T09:00:00Z",
};
const today = (hh: number, mm: number) => {
	const d = new Date();
	d.setHours(hh, mm, 0, 0);
	return d.toISOString();
};
const page: MessagePage = {
	items: [
		{
			id: "m1",
			author: { kind: "member", id: "mem_rohan", name: "Rohan Mehta" },
			text: "Kicking off the checks.",
			created_at: today(9, 0),
		},
		{
			id: "m2",
			author: { kind: "member", id: "mem_rohan", name: "Rohan Mehta" },
			text: "All green.",
			created_at: today(9, 1),
		},
		{
			id: "m3",
			author: { kind: "agent", id: "agt_ops", name: "Ops bot" },
			text: "Release notes are up.",
			created_at: today(9, 2),
		},
	],
	next_cursor: null,
};

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	for (const m of Object.values(mocks)) m.mockReset();
	window.localStorage.clear();
	mocks.roomRead.mockResolvedValue(undefined);
	mocks.dmRead.mockResolvedValue(undefined);
	mocks.invalidate.mockResolvedValue(undefined);
	mocks.navigate.mockResolvedValue(undefined);
	mocks.listen.mockReturnValue({ stop() {}, pause() {}, resume() {} });
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
});

async function render(node: ReactNode) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root.render(node));
}

const roomPage = (agents: Agent[] = [atlas], room = launch) =>
	createElement(ThreadPage, {
		target: { kind: "room", room, members: null },
		page,
		me,
		agents,
	});

const form = (label: string) =>
	host.querySelector<HTMLFormElement>(`form[aria-label="${label}"]`);
async function type(
	field: HTMLTextAreaElement | HTMLInputElement,
	text: string,
) {
	const proto = Object.getPrototypeOf(field);
	await act(async () => {
		Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(field, text);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

describe("a room's page", () => {
	it("shows the thread under a Today divider, one author's run under one name", async () => {
		await render(roomPage([atlas, bot("agt_ops", "Ops bot")]));
		const thread = host.querySelector('ol[aria-label="Messages"]');
		expect(host.querySelector("h1")?.textContent).toBe("launch");
		expect(thread?.textContent).toContain("Today");
		expect(thread?.textContent).toContain("All green.");
		// Rohan's second message joins his first: his name shows once
		expect(thread?.textContent?.match(/Rohan Mehta/g)).toHaveLength(1);
		expect(thread?.textContent).toContain("Bot");
	});

	it("marks the room read when it opens, and refreshes the badge", async () => {
		await render(roomPage());
		expect(mocks.roomRead).toHaveBeenCalledWith("room_launch");
		expect(mocks.invalidate).toHaveBeenCalled();
	});

	it("posts a message through the API and refreshes the thread", async () => {
		mocks.roomSend.mockResolvedValue(page.items[0]);
		await render(roomPage());
		mocks.invalidate.mockClear();
		const box = host.querySelector<HTMLTextAreaElement>("textarea");
		if (!box) throw new Error("no composer");
		await type(box, "  Ship it  ");
		await act(async () => form("Message #launch")?.requestSubmit());
		expect(mocks.roomSend).toHaveBeenCalledWith("room_launch", "Ship it");
		expect(mocks.invalidate).toHaveBeenCalled();
		expect(box.value).toBe("");
	});

	it("keeps the words and says why when a message fails", async () => {
		mocks.roomSend.mockRejectedValue(
			new ApiError("forbidden", "You can't post here.", 403),
		);
		await render(roomPage());
		const box = host.querySelector<HTMLTextAreaElement>("textarea");
		if (!box) throw new Error("no composer");
		await type(box, "Hello");
		await act(async () => form("Message #launch")?.requestSubmit());
		expect(mocks.toast).toHaveBeenCalledWith("You can't post here.");
		expect(box.value).toBe("Hello");
	});
});

describe("agents' work and asks in a room (ORY-237 proposal)", () => {
	const forge = { kind: "agent" as const, id: "agt_forge", name: "Forge" };
	const withCards: MessagePage = {
		items: [
			{
				id: "w1",
				author: forge,
				text: "Running the release checks.",
				created_at: today(10, 41),
				work: {
					title: "v1.4 release checks",
					done: 3,
					total: 5,
					now: "Live tests against staging",
				},
			},
			{
				id: "a1",
				author: forge,
				text: "Everything passed.",
				created_at: today(11, 2),
				conversation: "cnv_release",
				ask: {
					approval: "apv_ship",
					title: "Ship v1.4 to staging?",
					detail: "All 5 checks passed.",
					answered: null,
				},
			},
			{
				id: "a2",
				author: forge,
				text: "Moved it.",
				created_at: today(11, 5),
				ask: {
					approval: "apv_calendar",
					title: "Move the review to Thursday?",
					detail: null,
					answered: "approved",
				},
			},
		],
		next_cursor: null,
	};
	const render2 = () =>
		render(
			createElement(ThreadPage, {
				target: { kind: "room", room: launch, members: null },
				page: withCards,
				me,
				agents: [atlas],
			}),
		);

	it("shows the work card: its title, step count, bar and the step under way", async () => {
		await render2();
		const card = host.querySelector('[data-card="work"]');
		expect(card?.textContent).toContain("v1.4 release checks");
		expect(card?.textContent).toContain("3 of 5");
		expect(card?.textContent).toContain("Now: Live tests against staging");
		const bar = card?.querySelector('[role="progressbar"]');
		expect(bar?.getAttribute("aria-valuenow")).toBe("3");
		expect(bar?.querySelector("span")?.getAttribute("style")).toContain(
			"width: 60%",
		);
	});

	it("opens an ask on Needs you and the agent's chat, with no way to decide it here", async () => {
		await render2();
		const card = host.querySelector('[data-card="ask"]');
		expect(card?.textContent).toContain("Ship v1.4 to staging?");
		expect(card?.textContent).toContain("All 5 checks passed.");
		const links = [...(card?.querySelectorAll("a") ?? [])].map((a) => [
			a.textContent,
			a.getAttribute("href"),
		]);
		expect(links).toEqual([
			["Open chat", "/agent/cnv_release"],
			// Needs you in the side panel, over the room
			["Open", ".?side=needs&type=approvals&open=apv_ship"],
		]);
		expect(card?.querySelector("button")).toBeNull();
	});

	it("shows an answered ask as its done line", async () => {
		await render2();
		expect(host.querySelectorAll('[data-card="ask"]')).toHaveLength(1);
		expect(host.querySelector('[data-card="ask-done"]')?.textContent).toBe(
			"Approved: Move the review to Thursday?",
		);
	});
});

describe("Atlas beside a room", () => {
	it("shows the team's bots as the core knows them: Paused or Idle", async () => {
		await render(
			roomPage([
				atlas,
				bot("agt_ops", "Ops bot"),
				bot("agt_rel", "Release", { enabled: false, paused: true }),
				bot("agt_fin", "Ledger", { owner: { id: "team_finance", name: "F" } }),
			]),
		);
		const bots = host.querySelector(
			'section[aria-label="Team bots right now"]',
		);
		// each row's words, without the characters' drawings
		const rows = [...(bots?.querySelectorAll("li") ?? [])].map((li) =>
			[...li.querySelectorAll(".min-w-0 > span")].map((n) => n.textContent),
		);
		expect(rows).toEqual([
			["Ops bot", "Idle"],
			["Release", "Paused"],
		]);
		expect(bots?.textContent).toContain("1 on");
		expect(host.textContent).toContain("Watching #launch");
	});

	it("asks Atlas about the room in a chat right in the panel, kept for the room", async () => {
		const chat = {
			id: "conv_1",
			title: "What shipped?",
			state: "working",
		};
		mocks.start.mockResolvedValue(chat);
		mocks.get.mockResolvedValue(chat);
		await render(roomPage());
		const box = host.querySelector<HTMLTextAreaElement>(
			'textarea[aria-label="Ask Atlas about #launch"]',
		);
		if (!box) throw new Error("no ask box");
		await type(box, "What shipped?");
		await act(async () => form("Ask Atlas about #launch")?.requestSubmit());
		expect(mocks.start).toHaveBeenCalledWith("What shipped?\n\nAbout #launch");
		// the chat stays beside the room instead of taking the page
		expect(mocks.navigate).not.toHaveBeenCalled();
		expect(mocks.listen).toHaveBeenCalledWith("conv_1", expect.any(Function));
		expect(form("Reply to Atlas")).not.toBeNull();
		// the full chat is one click away
		expect(host.querySelector('aside a[href="/agent/conv_1"]')).not.toBeNull();
		expect(readPref(threadChat(ada.id, "room_launch"))).toBe("conv_1");

		// a new chat empties the panel and forgets the kept one
		await act(async () =>
			host
				.querySelector<HTMLButtonElement>(
					'button[aria-label="New chat with Atlas"]',
				)
				?.click(),
		);
		expect(form("Ask Atlas about #launch")).not.toBeNull();
		expect(readPref(threadChat(ada.id, "room_launch"))).toBe("");
	});

	it("opens the chat kept for the thread when the viewer comes back", async () => {
		writePref(threadChat(ada.id, "room_launch"), "conv_9");
		mocks.get.mockResolvedValue({ id: "conv_9", title: "x", state: "done" });
		await render(roomPage());
		expect(mocks.get).toHaveBeenCalledWith("conv_9");
		expect(form("Reply to Atlas")).not.toBeNull();
	});

	it("starts afresh when the kept chat is gone", async () => {
		writePref(threadChat(ada.id, "room_launch"), "conv_gone");
		mocks.get.mockRejectedValue(new ApiError("not_found", "Not found.", 404));
		await render(roomPage());
		expect(readPref(threadChat(ada.id, "room_launch"))).toBe("");
		expect(form("Ask Atlas about #launch")).not.toBeNull();
	});

	it("is a chat about the person beside a DM, without the team's bots", async () => {
		writePref(sidebarTeam(ada.id), "team_platform");
		mocks.start.mockResolvedValue({
			id: "conv_2",
			title: "x",
			state: "working",
		});
		mocks.get.mockResolvedValue({ id: "conv_2", title: "x", state: "working" });
		await render(
			createElement(ThreadPage, {
				target: {
					kind: "dm",
					dm: {
						id: "dm_rohan",
						with: { id: "mem_rohan", name: "Rohan Mehta" },
						unread: 0,
						last_message_at: null,
					},
				},
				page,
				me,
				agents: [atlas, bot("agt_ops", "Ops bot")],
			}),
		);
		expect(
			host.querySelector('section[aria-label="Team bots right now"]'),
		).toBeNull();
		const starter = [
			...host.querySelectorAll<HTMLButtonElement>("aside button"),
		].find((b) => b.textContent === "Catch me up with Rohan Mehta");
		await act(async () => starter?.click());
		expect(mocks.start).toHaveBeenCalledWith(
			"Catch me up with Rohan Mehta\n\nAbout Rohan Mehta",
		);
		expect(readPref(threadChat(ada.id, "dm_rohan"))).toBe("conv_2");
	});

	it("folds away from its header button", async () => {
		await render(roomPage());
		const toggle = host.querySelector<HTMLButtonElement>(
			'button[aria-label="Hide Atlas"]',
		);
		await act(async () => toggle?.click());
		expect(host.querySelector('aside[aria-label="Atlas"]')).toBeNull();
	});
});

describe("loading a room or a DM", () => {
	it("says rooms are on their way when the core answers 404", async () => {
		mocks.roomsList.mockRejectedValue(
			new ApiError("not_found", "Not found.", 404),
		);
		const params = { roomId: "room_launch" };
		expect(await loadRoom({ cause: "enter", params })).toEqual({
			state: "unavailable",
		});
		await render(createElement(ThreadEmpty, { state: "unavailable" }));
		expect(host.textContent).toContain("Rooms are on their way");
	});

	it("says a room that isn't the viewer's isn't here", async () => {
		mocks.roomsList.mockResolvedValue({ items: [] });
		expect(
			await loadRoom({ cause: "enter", params: { roomId: "room_x" } }),
		).toEqual({ state: "missing" });
	});

	it("loads the room with its team's people", async () => {
		mocks.roomsList.mockResolvedValue({ items: [launch] });
		mocks.roomMessages.mockResolvedValue(page);
		mocks.team.mockResolvedValue({ members: [{ id: "mem_ada" }] });
		const got = await loadRoom({
			cause: "enter",
			params: { roomId: "room_launch" },
		});
		expect(got).toMatchObject({
			state: "ready",
			target: { kind: "room", room: launch, members: [{ id: "mem_ada" }] },
			page,
		});
	});

	it("still throws anything but a 404", async () => {
		mocks.dmsList.mockRejectedValue(new ApiError("internal", "Oops.", 500));
		await expect(
			loadDm({ cause: "enter", params: { dmId: "dm_1" } }),
		).rejects.toThrow("Oops.");
	});

	it("marks a DM read when it opens", async () => {
		await render(
			createElement(ThreadPage, {
				target: {
					kind: "dm",
					dm: {
						id: "dm_rohan",
						with: { id: "mem_rohan", name: "Rohan Mehta" },
						unread: 0,
						last_message_at: null,
					},
				},
				page,
				me,
				agents: [atlas],
			}),
		);
		expect(mocks.dmRead).toHaveBeenCalledWith("dm_rohan");
		// nothing was unread, so nothing to refresh
		expect(mocks.invalidate).not.toHaveBeenCalled();
		expect(host.querySelector("h1")?.textContent).toBe("Rohan Mehta");
	});
});

describe("an ask for an OK in the chat beside a thread", () => {
	it("opens on Needs you instead of being decided in the panel", async () => {
		const approval = {
			id: "apv_1",
			tool: "web.form.submit",
			state: "pending",
			expires_at: "2999-01-01T00:00:00Z",
			can_decide: true,
		} as Approval;
		await render(
			createElement(ChatMessages, {
				messages: [
					{
						id: "a1",
						role: "assistant",
						parts: [
							{
								type: "dynamic-tool",
								toolName: "web.form.submit",
								toolCallId: "s1",
								input: {},
								state: "approval-requested",
								approval: { id: "apv_1" },
							},
						],
					},
				] as ChatMessage[],
				failed: false,
				isLive: () => false,
				approvals: new Map([["apv_1", approval]]),
				decideHere: false,
			}),
		);
		expect(host.textContent).not.toContain("Approve");
		expect(host.querySelector("a")?.getAttribute("href")).toBe(
			".?side=needs&type=approvals&open=apv_1",
		);
	});
});
