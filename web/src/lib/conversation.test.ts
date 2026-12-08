import { describe, expect, it } from "vitest";
import {
	ApiError,
	type Approval,
	type Conversation,
	type ConversationEvent,
	type ToolStatus,
} from "./api/index.ts";
import { brand } from "./brand.ts";
import {
	applyEvent,
	approvalState,
	botName,
	browserLink,
	chatChangeError,
	chatGroups,
	chatHead,
	chatName,
	chatPageTitle,
	chatSections,
	continuedFrom,
	continueError,
	continueReason,
	elapsed,
	emptyView,
	readChatsSearch,
	renamedTitle,
	replyEnded,
	seenLive,
	shownState,
	stepLabel,
	thinkingLabel,
	titleTags,
	toolTitle,
	turnGoing,
	turnStart,
} from "./conversation.ts";

const approval = {
	id: "apv_1",
	tool: "web.submit_form",
	args: { url: "https://help.acme.com/upgrade" },
	state: "pending",
} as unknown as Approval;

const fold = (events: ConversationEvent[]) =>
	events.reduce(applyEvent, emptyView);

describe("a conversation's view", () => {
	it("keeps your words and your agent's apart", () => {
		const v = fold([
			{ id: 1, kind: "message", role: "user", text: "Check the price" },
			{ id: 2, kind: "message", role: "assistant", text: "$12 a seat" },
		]);
		expect(v.lines.map((l) => [l.kind, l.text])).toEqual([
			["you", "Check the price"],
			["agent", "$12 a seat"],
		]);
		expect(v.state).toBe("working");
	});

	it("follows one tool call from requested to done as one step", () => {
		const v = fold([
			{ id: 1, kind: "tool", name: "web.read_page", status: "requested" },
			{ id: 2, kind: "tool", name: "web.read_page", status: "running" },
			{ id: 3, kind: "tool", name: "web.read_page", status: "completed" },
			{ id: 4, kind: "tool", name: "web.read_page", status: "requested" },
		]);
		expect(v.steps.map((s) => s.status)).toEqual(["completed", "requested"]);
	});

	it("puts an approval on the call that waits for it, and follows the decision", () => {
		const waiting = fold([
			{ id: 1, kind: "tool", name: "web.submit_form", status: "requested" },
			{ id: 2, kind: "approval_wait", approval },
		]);
		expect(waiting.steps).toHaveLength(1);
		expect(waiting.steps[0]?.approval?.id).toBe("apv_1");
		expect(waiting.state).toBe("waiting");

		const decided = [
			{ id: 3, kind: "approval_done", approval_id: "apv_1", state: "approved" },
			{ id: 4, kind: "tool", name: "web.submit_form", status: "completed" },
			{ id: 5, kind: "done" },
		] as ConversationEvent[];
		const v = decided.reduce(applyEvent, waiting);
		expect(v.steps[0]?.approval?.state).toBe("approved");
		expect(v.steps[0]?.status).toBe("completed");
		expect(v.state).toBe("idle");
	});

	it("keeps the browser session a step names, from whichever of its events carries it", () => {
		const v = fold([
			{ id: 1, kind: "tool", name: "web.session.open", status: "requested" },
			{
				id: 2,
				kind: "tool",
				name: "web.session.open",
				status: "completed",
				session: "brs_1",
			},
			{
				id: 3,
				kind: "tool",
				name: "web.session.read",
				status: "requested",
				session: "brs_1",
			},
			{ id: 4, kind: "tool", name: "web.session.read", status: "failed" },
		]);
		expect(v.steps.map((s) => [s.tool, s.status, s.session])).toEqual([
			["web.session.open", "completed", "brs_1"],
			["web.session.read", "failed", "brs_1"],
		]);
	});

	it("shows an approval even without a tool event before it", () => {
		const v = fold([{ id: 1, kind: "approval_wait", approval }]);
		expect(v.steps[0]?.tool).toBe("web.submit_form");
	});

	it("says what went wrong in the conversation", () => {
		const v = fold([
			{
				id: 1,
				kind: "error",
				code: "internal",
				message: "The agent is unavailable.",
			},
		]);
		expect(v.lines).toEqual([
			{ key: "1", kind: "error", text: "The agent is unavailable." },
		]);
	});
});

describe("stepLabel", () => {
	it("reads in your agent's voice, and falls back to the tool's name", () => {
		expect(stepLabel({ tool: "web.read_page", status: "running" })).toBe(
			"Reading a web page",
		);
		expect(stepLabel({ tool: "web.submit_form", status: "denied" })).toBe(
			"Didn't submit the form",
		);
		expect(stepLabel({ tool: "crm.export", status: "completed" })).toBe(
			"crm.export",
		);
	});

	it("names the agent tools the core added, not their ids", () => {
		expect(stepLabel({ tool: "web.search", status: "running" })).toBe(
			"Searching the web",
		);
		expect(stepLabel({ tool: "ask_member", status: "completed" })).toBe(
			"Asked a teammate",
		);
		expect(stepLabel({ tool: "schedule.create", status: "denied" })).toBe(
			"Didn't set up the schedule",
		);
		expect(toolTitle("memory.forget")).toBe("Forget something");
	});

	it("says asking a teammate in every state", () => {
		const ask = (status: ToolStatus) =>
			stepLabel({ tool: "ask_member", status });
		expect(ask("running")).toBe("Asking a teammate");
		expect(ask("denied")).toBe("Didn't ask a teammate");
		expect(ask("failed")).toBe("Couldn't ask a teammate");
	});
});

describe("browserLink", () => {
	it("lets you watch a session the agent opened, read or acted on", () => {
		for (const tool of [
			"web.session.open",
			"web.session.read",
			"web.session.act",
		])
			expect(browserLink({ tool, session: "brs_1" })).toEqual({
				session: "brs_1",
				label: "Watch live",
			});
	});

	it("lets you take over when the agent hands you the browser", () => {
		expect(
			browserLink({ tool: "web.session.handoff", session: "brs_1" }),
		).toEqual({ session: "brs_1", label: "Take over" });
	});

	it("links nothing without a session the core named, or for other steps", () => {
		expect(browserLink({ tool: "web.session.read" })).toBeNull();
		expect(
			browserLink({ tool: "web.session.close", session: "brs_1" }),
		).toBeNull();
		expect(browserLink({ tool: "web.read_page", session: "brs_1" })).toBeNull();
	});
});

describe("thinkingLabel", () => {
	it("says what the latest open step is doing, and thinking between steps", () => {
		expect(thinkingLabel([])).toBe("Thinking");
		expect(
			thinkingLabel([{ tool: "web.read_page", status: "completed" }]),
		).toBe("Thinking");
		expect(
			thinkingLabel([
				{ tool: "web.read_page", status: "running" },
				{ tool: "web.submit_form", status: "requested" },
			]),
		).toBe("Submitting a form");
	});

	it("says how long the turn has run once it has thought for about 10 s", () => {
		expect(thinkingLabel([], 9_999)).toBe("Thinking");
		expect(thinkingLabel([], 12_000)).toBe("Still working, 12 s");
		expect(thinkingLabel([], 75_000)).toBe("Still working, 1 min");
		// a step under way says what it is doing, however long the turn has run
		expect(
			thinkingLabel([{ tool: "web.read_page", status: "running" }], 30_000),
		).toBe("Reading a web page");
	});
});

describe("a turn's time", () => {
	const at = (mm: number) => new Date(2026, 11, 1, 11, mm).toISOString();

	it("times a first turn from the chat's start, and a later one from when it was first seen", () => {
		const c = { created_at: at(50), updated_at: at(58) };
		expect(turnStart(c, 1)).toBe(Date.parse(at(50)));
		expect(turnStart(c, 3)).toBe(Date.parse(at(58)));
		expect(turnStart(c, 3, Date.parse(at(59)))).toBe(Date.parse(at(59)));
	});

	it("reads in seconds, then minutes, then hours", () => {
		expect(elapsed(-5_000)).toBe("0 s");
		expect(elapsed(42_000)).toBe("42 s");
		expect(elapsed(3 * 60_000 + 10_000)).toBe("3 min");
		expect(elapsed(60 * 60_000)).toBe("1 h");
		expect(elapsed(65 * 60_000)).toBe("1 h 5 min");
	});
});

describe("an approval nobody decided in time", () => {
	const now = Date.parse("2026-11-25T18:00:00Z");
	const at = (expires_at: string) => ({
		state: "pending" as const,
		expires_at,
	});

	it("reads expired once its time is up, and pending before", () => {
		expect(approvalState(at("2026-11-25T17:55:00Z"), now)).toBe("expired");
		expect(approvalState(at("2026-11-25T18:05:00Z"), now)).toBe("pending");
		expect(
			approvalState(
				{ state: "denied", expires_at: "2026-11-25T17:00:00Z" },
				now,
			),
		).toBe("denied");
	});

	it("turns a wait with no live approval into expired", () => {
		const v = fold([
			{ id: 1, kind: "tool", name: "web.submit_form", status: "requested" },
			{
				id: 2,
				kind: "approval_wait",
				approval: { ...approval, expires_at: "2026-11-25T17:55:00Z" },
			},
		]);
		expect(v.state).toBe("waiting");
		expect(shownState("waiting", v, now)).toBe("expired");
		expect(shownState("waiting", v, Date.parse("2026-11-25T17:00:00Z"))).toBe(
			"waiting",
		);
		expect(shownState("working", v, now)).toBe("working");
	});

	it("never holds a new turn to an older turn's expired ask", () => {
		const v = fold([
			{ id: 1, kind: "tool", name: "web.submit_form", status: "requested" },
			{
				id: 2,
				kind: "approval_wait",
				approval: { ...approval, expires_at: "2026-11-25T17:55:00Z" },
			},
			{ id: 3, kind: "message", role: "user", text: "Try again" },
		]);
		expect(shownState("waiting", v, now)).toBe("waiting");
	});
});

describe("your chats by day", () => {
	const chat = (id: string, updated_at: string) =>
		({
			id,
			title: id,
			state: "done",
			created_at: updated_at,
			updated_at,
		}) as unknown as Conversation;
	const now = new Date(2026, 10, 27, 15, 0);
	const local = (d: number, h: number) =>
		new Date(2026, 10, d, h).toISOString();

	it("groups by today, yesterday and earlier, newest first, leaving out empty groups", () => {
		const groups = chatGroups(
			[
				chat("old", local(20, 9)),
				chat("morning", local(27, 8)),
				chat("late-yesterday", local(26, 23)),
				chat("noon", local(27, 12)),
			],
			now,
		);
		expect(groups.map((g) => [g.label, g.chats.map((c) => c.id)])).toEqual([
			["Today", ["noon", "morning"]],
			["Yesterday", ["late-yesterday"]],
			["Earlier", ["old"]],
		]);
		expect(
			chatGroups([chat("x", local(27, 1))], now).map((g) => g.label),
		).toEqual(["Today"]);
	});
	it("puts pinned chats on top in the order they came, and the rest by day", () => {
		const pin = (c: Conversation) => ({ ...c, pinned: true });
		const sections = chatSections(
			[
				pin(chat("pinned-old", local(20, 9))),
				pin(chat("pinned-new", local(27, 8))),
				chat("noon", local(27, 12)),
				chat("old", local(20, 10)),
			],
			now,
		);
		expect(sections.map((g) => [g.label, g.chats.map((c) => c.id)])).toEqual([
			["Pinned", ["pinned-old", "pinned-new"]],
			["Today", ["noon"]],
			["Earlier", ["old"]],
		]);
		// no pins, no Pinned heading
		expect(
			chatSections([chat("noon", local(27, 12))], now).map((g) => g.label),
		).toEqual(["Today"]);
	});
});

describe("the chats page's address", () => {
	it("keeps words to search for, up to 200 characters, and drops blank ones", () => {
		expect(readChatsSearch({ q: "refund" })).toEqual({ q: "refund" });
		expect(readChatsSearch({ q: "   " })).toEqual({});
		expect(readChatsSearch({ q: "a".repeat(250) }).q).toHaveLength(200);
		// the router reads ?q=2024 as a number
		expect(readChatsSearch({ q: 2024 })).toEqual({ q: "2024" });
		expect(readChatsSearch({ q: { x: 1 } })).toEqual({});
	});

	it("shows the archived chats only for archived=true or 1", () => {
		expect(readChatsSearch({ archived: true })).toEqual({ archived: true });
		expect(readChatsSearch({ archived: 1 })).toEqual({ archived: true });
		expect(readChatsSearch({ archived: false })).toEqual({});
		expect(readChatsSearch({ archived: "yes" })).toEqual({});
	});
});

describe("renaming a chat", () => {
	it("saves the trimmed title, and nothing when it's empty or unchanged", () => {
		expect(renamedTitle("  Launch status ", "hi there")).toBe("Launch status");
		expect(renamedTitle("   ", "hi there")).toBeNull();
		expect(renamedTitle(" hi there ", "hi there")).toBeNull();
	});

	it("says in plain words why a change was refused", () => {
		expect(chatChangeError(new ApiError("forbidden", "x", 403))).toBe(
			"Only the person who started this chat can change it.",
		);
		expect(chatChangeError(new ApiError("invalid_input", "x", 400))).toBe(
			"Use 1 to 80 characters, on one line.",
		);
		// a lost session isn't about who owns the chat
		expect(chatChangeError(new ApiError("forbidden", "x", 401))).toBe(
			"Your session ended. Sign in again.",
		);
		expect(chatChangeError(new ApiError("rate_limited", "x", 429, 60))).toBe(
			"Too many tries. Try again in 1 minute.",
		);
		expect(chatChangeError(new Error("boom"))).toBe(
			"Something went wrong. Try again.",
		);
	});
});

describe("telling a new reply from a replayed one", () => {
	it("decides when a line is first seen, and keeps that", () => {
		const seen = new Map<string, boolean>();
		// replayed before the stream settled
		expect(seenLive(seen, "3", false)).toBe(false);
		// still replayed, even once the stream has settled
		expect(seenLive(seen, "3", true)).toBe(false);
		// arrived after it settled: new
		expect(seenLive(seen, "9", true)).toBe(true);
		expect(seenLive(seen, "9", false)).toBe(true);
	});
});

describe("turnGoing", () => {
	it("holds while an ask waits, so its open steps don't read as unfinished", () => {
		expect(turnGoing("working")).toBe(true);
		expect(turnGoing("waiting")).toBe(true);
		expect(turnGoing("idle")).toBe(false);
		expect(turnGoing("expired")).toBe(false);
	});
});

describe("when a conversation offers Continue here", () => {
	it("offers it for a conversation in another channel, whatever its state", () => {
		expect(continueReason("slack", "idle", false)).toBe("channel");
		expect(continueReason("whatsapp", "working", false)).toBe("channel");
		expect(continueReason("sms", "expired", false)).toBe("channel");
	});

	it("offers it on the web once the core says it ended, or its ask ran out", () => {
		expect(continueReason("web", "idle", true)).toBe("ended");
		expect(continueReason("web", "expired", false)).toBe("expired");
	});

	it("leaves a web conversation that takes replies, or one that never started, alone", () => {
		expect(continueReason("web", "idle", false)).toBeNull();
		expect(continueReason("web", "working", false)).toBeNull();
		expect(continueReason("web", "waiting", false)).toBeNull();
		// Start again covers it
		expect(continueReason("web", "failed", true)).toBeNull();
	});
});

describe("a reply the core refuses because the conversation ended", () => {
	it("is told apart by the core's own sentence", () => {
		expect(
			replyEnded(new ApiError("conflict", "This conversation has ended.", 409)),
		).toBe(true);
	});

	it("is not a wait for an OK, another channel or any other failure", () => {
		expect(
			replyEnded(new ApiError("conflict", "Waiting for an OK first.", 409)),
		).toBe(false);
		expect(
			replyEnded(
				new ApiError("other_channel", "Continue it here to reply.", 409),
			),
		).toBe(false);
		expect(replyEnded(new ApiError("internal", "Something.", 500))).toBe(false);
		expect(replyEnded(new Error("This conversation has ended."))).toBe(false);
	});
});

describe("why a conversation couldn't be continued", () => {
	it("shows a conversation that isn't yours to continue as unavailable", () => {
		expect(continueError(new ApiError("not_found", "Not found.", 404))).toEqual(
			{
				text: "You can't continue this one. Only the person who started it, or someone who took part in it in a shared channel, can.",
				unavailable: true,
			},
		);
		expect(
			continueError(new ApiError("no_access", "You have no agent yet.", 403)),
		).toEqual({
			text: "You don't have an agent yet, so there's no one to continue it with.",
			unavailable: true,
		});
		expect(
			continueError(new ApiError("forbidden", "Forbidden.", 403)),
		).toMatchObject({ unavailable: true });
		expect(
			continueError(
				new ApiError(
					"handoff_unavailable",
					"This conversation can be continued on the web only for now.",
					409,
				),
			),
		).toEqual({
			text: "It can only be continued on the web for now.",
			unavailable: true,
		});
	});

	it("says when to try again after too many new chats", () => {
		expect(
			continueError(new ApiError("rate_limited", "Too many.", 429, 30)),
		).toEqual({
			text: "Too many new chats at once. Try again in 1 minute.",
			unavailable: false,
		});
	});

	it("puts an agent that couldn't start or can't be reached in plain words, and lets you retry", () => {
		expect(
			continueError(
				new ApiError("conflict", "This conversation could not start.", 409),
			),
		).toEqual({
			text: "Your agent couldn't start on it. Try again.",
			unavailable: false,
		});
		expect(
			continueError(new ApiError("internal", "The agent is unavailable.", 503)),
		).toEqual({
			text: "Your agent isn't available right now. Try again in a moment.",
			unavailable: false,
		});
		expect(
			continueError(
				new ApiError(
					"unreachable",
					"Can't reach oryxa right now. Check your connection and try again.",
					0,
				),
			),
		).toEqual({
			text: "Can't reach oryxa right now. Check your connection and try again.",
			unavailable: false,
		});
		expect(continueError(new Error("boom"))).toEqual({
			text: "Something went wrong. Try again.",
			unavailable: false,
		});
	});
});

describe("the link back to the conversation a chat continues", () => {
	it("names the channel it came from", () => {
		expect(continuedFrom("slack")).toBe("Continued from Slack");
		expect(continuedFrom("whatsapp")).toBe("Continued from WhatsApp");
		expect(continuedFrom("sms")).toBe("Continued from SMS");
		expect(continuedFrom("web")).toBe("Continued from an earlier chat");
	});
});

describe("the bot a chat speaks to", () => {
	const yours = { id: "agt_ann", kind: "personal" as const };
	const ops = { id: "agt_ops", kind: "team" as const };

	it("names a team's bot, never your own agent", () => {
		expect(
			botName({ agent: { id: "agt_ops", name: "Ops bot" } }, [yours, ops]),
		).toBe("Ops bot");
		expect(
			botName({ agent: { id: "agt_ann", name: "Atlas" } }, [yours, ops]),
		).toBeNull();
	});

	it("still names a bot you can no longer use, and nothing for a chat without an agent", () => {
		expect(
			botName({ agent: { id: "bot-1", name: "Night bot" } }, [yours]),
		).toBe("Night bot");
		expect(botName({ agent: null }, [yours])).toBeNull();
		expect(botName({}, [yours])).toBeNull();
	});

	it("titles the page with the bot's name, and Your agent for your own or before it loads", () => {
		expect(
			chatPageTitle({ agent: { id: "agt_ops", name: "Retestbot" } }, [
				yours,
				ops,
			]),
		).toBe("Retestbot");
		expect(
			chatPageTitle({ agent: { id: "agt_ann", name: "Atlas" } }, [yours]),
		).toBe("Your agent");
		expect(chatPageTitle(undefined, [yours])).toBe("Your agent");
	});

	it("puts the bot's name in the browser tab, using the agents the app loaded", () => {
		const conversation = {
			agent: { id: "agt_ops", name: "Retestbot" },
		} as Conversation;
		const app = { routeId: "/_app", loaderData: { agents: [yours, ops] } };
		expect(
			chatHead({ loaderData: { conversation }, matches: [app] }).meta[0]?.title,
		).toBe(`Retestbot · ${brand.name}`);
		expect(chatHead({ matches: [app] }).meta[0]?.title).toBe(
			`Your agent · ${brand.name}`,
		);
	});
});

describe("chatName", () => {
	it("is the title, or a plain name for a blank one so its link is never nameless", () => {
		expect(chatName("Acme invoice")).toBe("Acme invoice");
		expect(chatName("  ")).toBe("Untitled chat");
		expect(chatName("")).toBe("Untitled chat");
	});
});

describe("titleTags", () => {
	const chat = (
		id: string,
		title: string,
		agent: string | null,
		at: string,
	) => ({
		id,
		title,
		agent: agent ? { id: agent, name: agent } : null,
		updated_at: at,
	});
	const when = (iso: string) => iso.slice(11, 16);

	it("tags only the chats that share a name, by agent when theirs differ", () => {
		const tags = titleTags(
			[
				chat("a", "Invoice", "Atlas", "2026-12-01T09:00:00Z"),
				chat("b", "invoice ", "Sales bot", "2026-12-01T10:00:00Z"),
				chat("c", "Trip", "Atlas", "2026-12-01T11:00:00Z"),
			],
			when,
		);
		expect(Object.fromEntries(tags)).toEqual({ a: "Atlas", b: "Sales bot" });
	});

	it("tags by time when the same agent, or none, shares the name; blank titles share one", () => {
		const tags = titleTags(
			[
				chat("a", "Invoice", "Atlas", "2026-12-01T09:00:00Z"),
				chat("b", "Invoice", "Atlas", "2026-12-01T10:30:00Z"),
				chat("c", "", null, "2026-12-01T11:00:00Z"),
				chat("d", " ", null, "2026-12-01T12:15:00Z"),
			],
			when,
		);
		expect(Object.fromEntries(tags)).toEqual({
			a: "09:00",
			b: "10:30",
			c: "11:00",
			d: "12:15",
		});
	});
});
