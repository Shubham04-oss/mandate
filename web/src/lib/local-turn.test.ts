// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeBridge, inMacApp, source } from "./local-sources.fixture.ts";
import {
	pickedSource,
	refreshSources,
	runOn,
	sourceName,
	unavailableText,
	usable,
} from "./local-sources.ts";
import {
	fallbackNotice,
	resetLiveTurn,
	runningIn,
	sendLocal,
} from "./local-turn.ts";
import { writePref } from "./preferences.ts";

afterEach(() => {
	resetLiveTurn();
	inMacApp(undefined);
	window.localStorage.clear();
});

const claude = source();

function send(
	bridge: ReturnType<typeof fakeBridge>["bridge"],
	over: Partial<Parameters<typeof sendLocal>[0]> = {},
) {
	const calls = {
		onStarted: vi.fn(),
		fallback: vi.fn(async () => true),
		say: vi.fn(),
	};
	const sent = sendLocal({
		bridge,
		source: claude,
		message: "Draft the update",
		...calls,
		...over,
	});
	return { sent, ...calls };
}

describe("sending to the person's own AI app", () => {
	it("starts a new chat with its agent and the app's model", async () => {
		const { bridge, emit } = fakeBridge();
		bridge.runTurn.mockImplementation(async () => {
			emit({ type: "started", conversation: { id: "c1" } });
			emit({ type: "text", conversation: "c1", delta: "Hi" });
			expect(runningIn("c1")).toBe(true);
			emit({ type: "ended", conversation: "c1", outcome: "replied" });
			return { ok: true, conversation: "c1", outcome: "replied" };
		});
		const { sent, onStarted, fallback } = send(bridge, { agent: "bot_1" });
		expect(await sent).toBe(true);
		expect(bridge.runTurn).toHaveBeenCalledWith({
			source: "claude",
			message: "Draft the update",
			agent: "bot_1",
			model: "sonnet",
		});
		expect(onStarted).toHaveBeenCalledWith("c1");
		expect(fallback).not.toHaveBeenCalled();
		expect(runningIn("c1")).toBe(false);
	});

	it("continues a chat without naming an agent, which the core refuses alongside one", async () => {
		const { bridge } = fakeBridge();
		bridge.runTurn.mockResolvedValue({
			ok: true,
			conversation: "c1",
			outcome: "replied",
		});
		await send(bridge, { conversation: "c1", agent: "bot_1" }).sent;
		expect(bridge.runTurn).toHaveBeenCalledWith({
			source: "claude",
			message: "Draft the update",
			conversation: "c1",
			model: "sonnet",
		});
	});

	it("sends through Mandate's model with a notice when the app can't run the turn", async () => {
		const { bridge } = fakeBridge();
		bridge.runTurn.mockResolvedValue({
			ok: false,
			code: "signed_out",
			message: "Sign in to Claude Code.",
		});
		const { sent, fallback, say } = send(bridge);
		expect(await sent).toBe(true);
		expect(fallback).toHaveBeenCalledOnce();
		expect(say).toHaveBeenCalledWith(
			"Couldn't use Claude Code (signed out), so Mandate's model answered.",
		);
	});

	it("keeps the words in the box when the app is busy, sending nothing else", async () => {
		const { bridge } = fakeBridge();
		bridge.runTurn.mockResolvedValue({
			ok: false,
			code: "busy",
			message: "Claude Code is still answering.",
		});
		const { sent, fallback, say } = send(bridge);
		expect(await sent).toBe(false);
		expect(fallback).not.toHaveBeenCalled();
		expect(say).toHaveBeenCalledWith("Claude Code is still answering.");
	});

	it("doesn't send the message twice once the core holds it", async () => {
		const { bridge, emit } = fakeBridge();
		bridge.runTurn.mockImplementation(async () => {
			emit({ type: "started", conversation: { id: "c1" } });
			return { ok: false, code: "offline", message: "You're offline." };
		});
		const { sent, fallback } = send(bridge);
		expect(await sent).toBe(true);
		expect(fallback).not.toHaveBeenCalled();
	});

	it("says each reason in plain words, and something general for the rest", () => {
		expect(fallbackNotice("Codex", "local_source_off")).toBe(
			"Couldn't use Codex (turned off for your team), so Mandate's model answered.",
		);
		expect(fallbackNotice("Codex", "beta_refused")).toBe(
			"Couldn't use Codex (it didn't start), so Mandate's model answered.",
		);
	});
});

describe("the apps on this Mac", () => {
	it("say why each can't take a turn", () => {
		expect(
			unavailableText(
				source({ installed: false, unavailableReason: "not_installed" }),
			),
		).toBe("Not installed");
		expect(unavailableText(source({ unavailableReason: "too_old" }))).toBe(
			"Update needed",
		);
		expect(unavailableText(source({ unavailableReason: "signed_out" }))).toBe(
			"Signed out",
		);
		expect(
			unavailableText(
				source({
					unavailableReason: "limit",
					limitedUntil: "2026-12-08T15:40:00",
				}),
			),
		).toMatch(/^Limit reached until (3|15):40/);
		expect(unavailableText(source({ unavailableReason: "check_failed" }))).toBe(
			"Couldn't check",
		);
		expect(unavailableText(source({ status: "disabled" }))).toBe("Turned off");
		expect(unavailableText(claude)).toBeUndefined();
		expect(usable(claude)).toBe(true);
		expect(usable(source({ unavailableReason: "limit" }))).toBe(false);
	});

	it("name a reply's app, and nothing for Mandate's model", () => {
		expect(sourceName("local_claude")).toBe("Claude Code");
		expect(sourceName("local_agy")).toBe("Antigravity");
		expect(sourceName(undefined)).toBeUndefined();
	});

	it("send to the picked app only inside the Mac app and while it's usable", async () => {
		const { bridge } = fakeBridge([
			claude,
			source({
				kind: "codex",
				displayName: "Codex",
				auth: "signed_out",
				unavailableReason: "signed_out",
			}),
		]);
		await refreshSources(bridge);
		expect(pickedSource()).toBeUndefined();
		writePref(runOn, "claude");
		expect(pickedSource()).toBeUndefined();
		inMacApp(bridge);
		expect(pickedSource()?.source.kind).toBe("claude");
		writePref(runOn, "codex");
		expect(pickedSource()).toBeUndefined();
	});
});
