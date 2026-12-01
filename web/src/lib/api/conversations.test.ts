import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type Conversation } from "./index.ts";
import { standIn } from "./standin.ts";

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
