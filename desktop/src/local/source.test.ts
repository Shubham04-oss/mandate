import { describe, expect, it } from "vitest";
import {
	account,
	type Check,
	compareVersions,
	fallbackFor,
	parseVersion,
	record,
} from "./source.ts";

const now = new Date("2026-12-05T12:00:00Z");
const good: Check = {
	installed: true,
	version: "2.1.3",
	minimumVersion: "2.0.43",
	auth: "signed_in",
	models: [{ id: "opus", label: "Opus" }],
};

describe("versions", () => {
	it("reads Claude Code's --version line", () => {
		expect(parseVersion("2.1.3 (Claude Code)\n")).toBe("2.1.3");
		expect(parseVersion("command not found")).toBeUndefined();
	});

	it("compares numerically, not as text", () => {
		expect(compareVersions("2.0.43", "2.0.9")).toBeGreaterThan(0);
		expect(compareVersions("2.0.42", "2.0.43")).toBeLessThan(0);
		expect(compareVersions("2.1", "2.1.0")).toBe(0);
	});
});

describe("a source's record", () => {
	it("is ready when installed, new enough, signed in and with models", () => {
		const r = record("claude", "Claude Code", good, undefined, now);
		expect(r).toMatchObject({
			status: "ready",
			auth: "signed_in",
			modelsRetained: false,
		});
		expect(r.unavailableReason).toBeUndefined();
	});

	it("says why it can't run, in order: not installed, too old, signed out, limit", () => {
		const reason = (c: Partial<Check>) =>
			record("claude", "Claude Code", { ...good, ...c }, undefined, now)
				.unavailableReason;
		expect(reason({ installed: false })).toBe("not_installed");
		expect(reason({ version: "2.0.42" })).toBe("too_old");
		expect(reason({ version: undefined })).toBe("too_old");
		expect(reason({ auth: "signed_out" })).toBe("signed_out");
		expect(reason({ limitedUntil: "2026-12-05T23:30:00Z" })).toBe("limit");
		expect(reason({ auth: "unknown" })).toBe("check_failed");
	});

	it("forgets a plan limit once it has lifted", () => {
		const r = record(
			"claude",
			"Claude Code",
			{ ...good, limitedUntil: "2026-12-05T11:00:00Z" },
			undefined,
			now,
		);
		expect(r.unavailableReason).toBeUndefined();
		expect(r.limitedUntil).toBeUndefined();
	});

	it("keeps the last good models when a check reads none, and says so", () => {
		const before = record("claude", "Claude Code", good, undefined, now);
		const r = record(
			"claude",
			"Claude Code",
			{ ...good, models: [] },
			before,
			now,
		);
		expect(r.models).toEqual(good.models);
		expect(r).toMatchObject({ modelsRetained: true, status: "warning" });
	});

	it("is disabled when not installed and an error otherwise", () => {
		expect(
			record(
				"claude",
				"Claude Code",
				{ ...good, installed: false },
				undefined,
				now,
			).status,
		).toBe("disabled");
		expect(
			record(
				"claude",
				"Claude Code",
				{ ...good, auth: "signed_out" },
				undefined,
				now,
			).status,
		).toBe("error");
	});
});

describe("the account", () => {
	it("keeps only fields that hold something", () => {
		expect(account(" ann@x.com ", "max")).toEqual({
			email: "ann@x.com",
			plan: "max",
		});
		expect(account(null, "")).toBeUndefined();
		expect(account(undefined, "plus")).toEqual({ plan: "plus" });
	});

	it("shows only while signed in", () => {
		const who = { email: "ann@x.com", plan: "max" };
		expect(
			record("claude", "Claude Code", { ...good, account: who }, undefined, now)
				.account,
		).toEqual(who);
		expect(
			record(
				"claude",
				"Claude Code",
				{ ...good, auth: "signed_out", account: who },
				undefined,
				now,
			).account,
		).toBeUndefined();
	});
});

describe("fallback reasons", () => {
	it("map to the core's words", () => {
		expect(fallbackFor("not_installed")).toBe("not_installed");
		expect(fallbackFor("too_old")).toBe("not_installed");
		expect(fallbackFor("signed_out")).toBe("signed_out");
		expect(fallbackFor("limit")).toBe("limit");
		expect(fallbackFor("check_failed")).toBe("crashed");
	});
});
