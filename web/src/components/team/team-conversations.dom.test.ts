// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamConversation, TeamDetail } from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({
	conversations: vi.fn(),
	invalidate: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: { org: { team: { conversations: mocks.conversations } } },
	};
});
// A link as the router would write its address, so the test reads where each one goes.
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	Link: ({
		to,
		params = {},
		children,
		...rest
	}: {
		to: string;
		params?: Record<string, string>;
		children: ReactNode;
	}) =>
		createElement(
			"a",
			{
				...rest,
				href: Object.entries(params).reduce(
					(path, [k, v]) => path.replace(`$${k}`, v),
					to,
				),
			},
			children,
		),
	useRouter: () => ({ invalidate: mocks.invalidate }),
}));

const { TeamConversations, chatLine } = await import(
	"./team-conversations.tsx"
);
const { ApiError } = await import("#/lib/api/index.ts");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const team: TeamDetail = {
	id: "eng",
	name: "Engineering",
	source: "manual",
	approvals: "any_member",
	bots_answer_org: false,
	is_admin: false,
	can_manage: false,
	members: [],
};

const chat = (
	id: string,
	title: string,
	owner: string,
	agent: string | null,
): TeamConversation => ({
	id,
	title,
	state: "idle",
	channel: "web",
	continued_from: null,
	agent: agent ? { id: `agt_${agent}`, name: agent } : null,
	pinned: false,
	archived: false,
	created_at: new Date().toISOString(),
	updated_at: new Date().toISOString(),
	owner: {
		id: owner,
		name: owner[0].toUpperCase() + owner.slice(1),
		email: `${owner}@example.com`,
	},
	shared_with: ["eng"],
});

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

const settle = () =>
	act(async () => {
		await new Promise((r) => setTimeout(r, 50));
	});

async function render() {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(createElement(TeamConversations, { team, viewer: "ann" })),
	);
	await settle();
}

const button = (label: string) =>
	[...host.querySelectorAll<HTMLButtonElement>("button")].find(
		(b) => b.textContent === label,
	);

describe("chatLine", () => {
	it("names whose chat it is and the bot it speaks to", () => {
		expect(chatLine(chat("c", "", "priya", "Quill"), "ann")).toBe(
			"Priya with Quill",
		);
		expect(chatLine(chat("c", "", "ann", null), "ann")).toBe("You");
	});
});

describe("a team's conversations", () => {
	it("lists each chat, opening it as any chat opens", async () => {
		mocks.conversations.mockResolvedValue({
			items: [
				chat("c1", "Q4 pipeline review", "priya", "Quill"),
				chat("c2", "", "ann", "Scout"),
			],
			next: null,
		});
		await render();
		expect(mocks.conversations).toHaveBeenCalledWith("eng");
		const links = [...host.querySelectorAll("a")].map((a) => [
			a.textContent,
			a.getAttribute("href"),
		]);
		expect(links[0][0]).toContain("Q4 pipeline review");
		expect(links[0][0]).toContain("Priya with Quill");
		expect(links[0][1]).toBe("/agent/c1");
		expect(links[1][0]).toContain("Untitled chat");
		expect(links[1][0]).toContain("You with Scout");
		expect(button("Show more")).toBeUndefined();
	});

	it("says when there are none", async () => {
		mocks.conversations.mockResolvedValue({ items: [], next: null });
		await render();
		expect(host.textContent).toContain("Nothing yet.");
	});

	it("loads the next page after the last", async () => {
		mocks.conversations
			.mockResolvedValueOnce({
				items: [chat("c1", "First", "priya", null)],
				next: "cur_2",
			})
			.mockResolvedValueOnce({
				items: [chat("c2", "Second", "priya", null)],
				next: null,
			});
		await render();
		await act(async () => button("Show more")?.click());
		await settle();
		expect(mocks.conversations).toHaveBeenLastCalledWith("eng", {
			cursor: "cur_2",
		});
		expect(host.textContent).toContain("First");
		expect(host.textContent).toContain("Second");
		expect(button("Show more")).toBeUndefined();
	});

	it("says who may see them on a 403, and offers a retry on any other failure", async () => {
		mocks.conversations.mockRejectedValue(new ApiError("forbidden", "No", 403));
		await render();
		expect(host.textContent).toContain(
			"Only this team's members and org admins can see its conversations.",
		);
		await act(async () => root.unmount());
		host.remove();

		mocks.conversations
			.mockRejectedValueOnce(new ApiError("internal", "", 500))
			.mockResolvedValueOnce({
				items: [chat("c1", "Back again", "priya", null)],
				next: null,
			});
		await render();
		expect(host.querySelector("[role=alert]")).not.toBeNull();
		await act(async () => button("Try again")?.click());
		await settle();
		expect(host.textContent).toContain("Back again");
	});
});
