import { describe, expect, it } from "vitest";
import {
	issueArgs,
	parseIssued,
	RuntimeSession,
	sessionScopes,
} from "./session.ts";

const hour = 60 * 60 * 1000;

describe("the desktop app's session in the runtime", () => {
	it("holds only the scopes to read and manage AI apps", () => {
		expect([...sessionScopes]).toEqual([
			"orchestration:read",
			"providers:manage",
		]);
	});

	it("never holds a scope that runs a shell, a terminal, a file change or a turn", () => {
		for (const scope of sessionScopes)
			expect(scope).not.toMatch(
				/terminal|operate|filesystem|source-control|access|relay|maintain|preview/,
			);
	});

	it("is issued with exactly those scopes, as JSON", () => {
		const args = issueArgs();
		expect(args.slice(0, 3)).toEqual(["auth", "session", "issue"]);
		const scopes = args.flatMap((arg, i) =>
			args[i - 1] === "--scope" ? [arg] : [],
		);
		expect(scopes).toEqual([...sessionScopes]);
		expect(args).toContain("--json");
		expect(args[args.indexOf("--ttl") + 1]).toBe("12h");
	});
});

describe("reading an issued session", () => {
	it("takes the token and expiry, past any log line", () => {
		expect(
			parseIssued(
				'note: starting\n{"sessionId":"s","token":"tok","expiresAt":"2026-12-08T05:00:00.000Z"}\n',
			),
		).toEqual({
			token: "tok",
			expiresAt: Date.parse("2026-12-08T05:00:00.000Z"),
		});
	});

	it("refuses output without a token, and never repeats it", () => {
		for (const out of ["", "{}", '{"token":"","expiresAt":"x"}', "secret-ish"])
			expect(() => parseIssued(out)).toThrow(
				"The AI apps runtime didn't issue a session.",
			);
	});
});

describe("renewing the token", () => {
	function setup() {
		let now = 0;
		let issued = 0;
		const session = new RuntimeSession(
			async () => {
				issued += 1;
				return JSON.stringify({
					token: `t${issued}`,
					expiresAt: new Date(now + 12 * hour).toISOString(),
				});
			},
			() => now,
		);
		return {
			session,
			issued: () => issued,
			at: (ms: number) => {
				now = ms;
			},
		};
	}

	it("keeps a token while it has more than an hour left", async () => {
		const s = setup();
		expect(await s.session.token()).toBe("t1");
		s.at(10 * hour);
		expect(await s.session.token()).toBe("t1");
		s.at(11 * hour + 1);
		expect(await s.session.token()).toBe("t2");
	});

	it("issues once for callers at the same moment, and again once cleared", async () => {
		const s = setup();
		const tokens = await Promise.all([s.session.token(), s.session.token()]);
		expect(tokens).toEqual(["t1", "t1"]);
		expect(s.issued()).toBe(1);
		s.session.clear();
		expect(await s.session.token()).toBe("t2");
	});
});
