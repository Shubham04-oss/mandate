import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type Conversation } from "./index.ts";
import { standIn } from "./standin.ts";

// The real stand-in, watched, so a test can read the address and body each call sent.
vi.mock("./standin.ts", async (real) => {
	const mod = await real<typeof import("./standin.ts")>();
	return { ...mod, standIn: vi.fn(mod.standIn) };
});

// The stand-ins answer in tests (no core URL), keeping their session in a stubbed sessionStorage.
beforeEach(async () => {
	const items = new Map<string, string>();
	vi.stubGlobal("window", {
		sessionStorage: {
			getItem: (k: string) => items.get(k) ?? null,
			setItem: (k: string, v: string) => items.set(k, v),
			removeItem: (k: string) => items.delete(k),
		},
	});
	await api.auth.password("ada@northstar.io", "anything");
});
afterEach(() => vi.unstubAllGlobals());

describe("one conversation", () => {
	it("loads by id, in the list's shape", async () => {
		const started = await api.conversations.start("Summarise the pricing page");
		const loaded = await api.conversations.get(started.id);
		expect(loaded).toMatchObject({
			id: started.id,
			title: started.title,
			state: "working",
			channel: "web",
			continued_from: null,
		});
	});

	it("is not found when it isn't yours or doesn't exist", async () => {
		await expect(api.conversations.get("cnv_nope")).rejects.toMatchObject({
			code: "not_found",
			status: 404,
		});
	});
});

/** A stand-in conversation already in the list, found by what it is. */
async function find(
	match: (c: Conversation) => boolean,
): Promise<Conversation> {
	const found = (await api.conversations.list()).items.find(match);
	if (!found) throw new Error("no such stand-in conversation");
	return found;
}

describe("continuing a conversation", () => {
	it("opens a new web chat that links back to the one it continues", async () => {
		const slack = await find((c) => c.channel === "slack");
		const { conversation } = await api.conversations.continue(slack.id);
		expect(conversation).not.toBe(slack.id);
		expect(await api.conversations.get(conversation)).toMatchObject({
			title: slack.title,
			channel: "web",
			continued_from: { id: slack.id, channel: "slack" },
		});
	});

	it("refuses a reply from the web to a conversation in another channel, as the core does", async () => {
		const slack = await find((c) => c.channel === "slack");
		await expect(
			api.conversations.send(slack.id, "Any news?"),
		).rejects.toMatchObject({ status: 409, code: "other_channel" });
	});

	it("says a conversation has ended when it takes no more replies", async () => {
		const ended = await find(
			(c) => c.title === "Draft the onboarding checklist",
		);
		await expect(
			api.conversations.send(ended.id, "One more thing"),
		).rejects.toMatchObject({
			status: 409,
			code: "conflict",
			message: "This conversation has ended.",
		});
		const { conversation } = await api.conversations.continue(ended.id);
		expect(await api.conversations.get(conversation)).toMatchObject({
			continued_from: { id: ended.id, channel: "web" },
		});
	});

	it("is not found for a conversation that isn't yours or doesn't exist", async () => {
		await expect(api.conversations.continue("cnv_nope")).rejects.toMatchObject({
			status: 404,
			code: "not_found",
		});
	});

	it("continues on the web only, for now", async () => {
		const slack = await find((c) => c.channel === "slack");
		const res = await standIn(
			"POST",
			`/v1/conversations/${slack.id}/continue`,
			{ channel: "slack" },
		);
		expect(res.status).toBe(409);
		expect((await res.json()).error.code).toBe("handoff_unavailable");
	});
});

describe("finding, renaming, pinning and archiving chats", () => {
	const titles = (items: Conversation[]) => items.map((c) => c.title);
	const lastCall = () => vi.mocked(standIn).mock.lastCall;

	it("asks for a search and the archived ones in the address, leaving blanks out", async () => {
		await api.conversations.list({ q: " refund ", archived: true });
		expect(lastCall()).toEqual([
			"GET",
			"/v1/conversations?q=refund&archived=true",
			undefined,
		]);
		await api.conversations.list({ q: "  ", cursor: "next-1" });
		expect(lastCall()?.[1]).toBe("/v1/conversations?cursor=next-1");
		await api.conversations.list();
		expect(lastCall()?.[1]).toBe("/v1/conversations");
	});

	it("sends a change as a PATCH to the chat", async () => {
		const chat = await find(
			(c) => c.title === "Where are we on the Q3 launch?",
		);
		await api.conversations.update(chat.id, { pinned: true });
		expect(lastCall()).toEqual([
			"PATCH",
			`/v1/conversations/${chat.id}`,
			{ pinned: true },
		]);
		await api.conversations.update(chat.id, { pinned: false });
	});

	it("lists pinned chats first, then the newest", async () => {
		const { items } = await api.conversations.list();
		expect(items[0]).toMatchObject({
			title: "Summarise the new refund policy page",
			pinned: true,
		});
		const rest = items.slice(1).map((c) => c.created_at);
		expect(rest).toEqual([...rest].sort().reverse());
	});

	it("finds a chat by a word of its title or its first message, in any case", async () => {
		const started = await api.conversations.start(
			"Compare the Team and Business plans",
		);
		await api.conversations.update(started.id, { title: "Plan prices" });
		// an earlier test continued this one, so its copy has the same title
		expect(
			new Set(
				titles((await api.conversations.list({ q: "ONBOARDING" })).items),
			),
		).toEqual(new Set(["Draft the onboarding checklist"]));
		expect(
			titles((await api.conversations.list({ q: "business plans" })).items),
		).toEqual(["Plan prices"]);
		expect((await api.conversations.list({ q: "zzz" })).items).toEqual([]);
		await expect(
			api.conversations.list({ q: "a".repeat(201) }),
		).rejects.toMatchObject({ status: 400, code: "invalid_input" });
	});

	it("renames with the title trimmed", async () => {
		const chat = await find(
			(c) => c.title === "Draft the onboarding checklist",
		);
		expect(
			await api.conversations.update(chat.id, { title: "  Onboarding  " }),
		).toMatchObject({ id: chat.id, title: "Onboarding" });
		await api.conversations.update(chat.id, {
			title: "Draft the onboarding checklist",
		});
	});

	it("refuses a title that's empty, too long or has control characters, and an empty change", async () => {
		const chat = await find(
			(c) => c.title === "Draft the onboarding checklist",
		);
		for (const change of [
			{ title: "   " },
			{ title: "a".repeat(81) },
			{ title: "Two\nlines" },
			{},
			{ pinned: "yes" },
			{ colour: "red" },
		])
			await expect(
				api.conversations.update(chat.id, change as never),
			).rejects.toMatchObject({ status: 400, code: "invalid_input" });
		// 80 characters, counted as characters rather than UTF-16 units
		await expect(
			api.conversations.update(chat.id, { title: `${"é".repeat(79)}🙂` }),
		).resolves.toMatchObject({ title: `${"é".repeat(79)}🙂` });
		await api.conversations.update(chat.id, {
			title: "Draft the onboarding checklist",
		});
	});

	it("moves an archived chat out of the list and into the archived one, and back", async () => {
		const chat = await find(
			(c) => c.title === "Where are we on the Q3 launch?",
		);
		await api.conversations.update(chat.id, { archived: true });
		const list = (await api.conversations.list()).items.map((c) => c.id);
		expect(list).not.toContain(chat.id);
		expect(
			(await api.conversations.list({ archived: true })).items,
		).toMatchObject([{ id: chat.id, archived: true }]);

		await api.conversations.update(chat.id, { archived: false });
		expect((await api.conversations.list()).items.map((c) => c.id)).toContain(
			chat.id,
		);
		expect((await api.conversations.list({ archived: true })).items).toEqual(
			[],
		);
	});

	it("is not found for a chat that doesn't exist", async () => {
		await expect(
			api.conversations.update("cnv_nope", { pinned: true }),
		).rejects.toMatchObject({ status: 404, code: "not_found" });
	});
});

describe("a chat with a team's bot", () => {
	it("names the bot when starting, and the chat carries it", async () => {
		const c = await api.conversations.start("Any deploys today?", "agt_ops");
		expect(vi.mocked(standIn).mock.lastCall).toEqual([
			"POST",
			"/v1/conversations",
			{ message: "Any deploys today?", agent: "agt_ops" },
		]);
		expect(c.agent).toEqual({ id: "agt_ops", name: "Ops bot" });
	});

	it("sends no agent without one, so the chat speaks to your own", async () => {
		const c = await api.conversations.start("Summarise my week");
		expect(vi.mocked(standIn).mock.lastCall?.[2]).toEqual({
			message: "Summarise my week",
		});
		expect(c.agent).toEqual({ id: "agt_ada", name: "Atlas" });
	});

	it("is refused for a bot of a team you're not in, as the core does", async () => {
		await expect(
			api.conversations.start("Hello", "agt_support"),
		).rejects.toMatchObject({ code: "no_access", status: 403 });
	});
});

describe("a team's bots", () => {
	it("are created, paused, resumed and removed by a team admin", async () => {
		const made = await api.org.team.agents.create("team_platform", {
			name: "  Docs   bot ",
			description: "Answers docs questions",
		});
		expect(made).toMatchObject({
			name: "Docs bot",
			kind: "team",
			enabled: true,
			paused: false,
			description: "Answers docs questions",
		});
		const paused = await api.org.team.agents.update("team_platform", made.id, {
			paused: true,
		});
		expect(paused).toMatchObject({ enabled: false, paused: true });
		const resumed = await api.org.team.agents.update("team_platform", made.id, {
			paused: false,
		});
		expect(resumed).toMatchObject({ enabled: true, paused: false });
		await api.org.team.agents.remove("team_platform", made.id);
		const { items } = await api.org.team.agents.list("team_platform");
		expect(items.map((b) => b.id)).not.toContain(made.id);
		expect(items.map((b) => b.id)).toContain("agt_ops");
	});

	it("refuses a name that's empty or too long", async () => {
		await expect(
			api.org.team.agents.create("team_platform", { name: "   " }),
		).rejects.toMatchObject({ code: "invalid_input", status: 400 });
		await expect(
			api.org.team.agents.create("team_platform", { name: "x".repeat(41) }),
		).rejects.toMatchObject({ code: "invalid_input", status: 400 });
	});
});

describe("a team's activity", () => {
	it("asks the core for that team's feed, not the viewer's own", async () => {
		await api.org.team.activity("team_platform");
		expect(vi.mocked(standIn).mock.lastCall).toEqual([
			"GET",
			"/v1/activity?team=team_platform",
			undefined,
		]);
		await api.org.team.activity("team_platform", "42");
		expect(vi.mocked(standIn).mock.lastCall?.[1]).toBe(
			"/v1/activity?team=team_platform&cursor=42",
		);
	});
});
