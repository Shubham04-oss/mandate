import { describe, expect, it } from "vitest";
import { ApiError, type Grant } from "./api/index.ts";
import {
	accessRows,
	actionColumns,
	actionWords,
	agentGrants,
	allowAll,
	appGrants,
	catalog,
	composioApp,
	configFields,
	configSummary,
	expiresAt,
	grantsAccess,
	knownNames,
	logoUrl,
	principalName,
	revokeAll,
	sessionTools,
	toggled,
	toolRows,
	toolTitle,
	unaskedSummary,
} from "./grants.ts";

describe("the grants admin check", () => {
	it("shows the controls to admins only", () => {
		expect(grantsAccess({ is_admin: true })).toBe("manage");
		expect(grantsAccess({ is_admin: false })).toBe("not_admin");
	});

	it("treats a 403 from the core as not an admin, whatever the page thought", () => {
		expect(
			grantsAccess({ is_admin: true }, new ApiError("forbidden", "No", 403)),
		).toBe("not_admin");
		expect(
			grantsAccess({ is_admin: true }, new ApiError("internal", "Down", 502)),
		).toBe("manage");
	});
});

describe("expiresAt", () => {
	const now = new Date("2026-11-23T10:00:00Z");

	it("adds whole days", () => {
		expect(expiresAt(7, now)).toBe("2026-11-30T10:00:00.000Z");
	});

	it("never goes past the core's 90 days, keeping a minute in hand at the limit", () => {
		expect(expiresAt(90, now)).toBe("2027-02-21T09:59:00.000Z");
		expect(expiresAt(365, now)).toBe(expiresAt(90, now));
		expect(expiresAt(0, now)).toBe(expiresAt(1, now));
	});
});

const grant = (over: Partial<Grant>): Grant => ({
	id: "g",
	principal: { kind: "member", id: "m1" },
	tool: "web.read_page",
	standing: false,
	expires_at: "2026-12-01T00:00:00Z",
	state: "active",
	granted_by: { id: "m0", name: "Ada", email: "ada@x.io" },
	reason: null,
	...over,
});

describe("toolRows", () => {
	it("lists one tool's grants, live ones first and soonest to end at the top", () => {
		const rows = toolRows(
			[
				grant({ id: "late", expires_at: "2027-01-01T00:00:00Z" }),
				grant({
					id: "gone",
					principal: { kind: "member", id: "m2" },
					state: "expired",
					expires_at: "2026-11-01T00:00:00Z",
				}),
				grant({ id: "other", tool: "web.submit_form" }),
				grant({
					id: "soon",
					principal: { kind: "team", id: "t1" },
					expires_at: "2026-11-25T00:00:00Z",
				}),
			],
			["web.read_page"],
		);
		expect(rows.map((r) => r.map((g) => g.id))).toEqual([
			["soon"],
			["late"],
			["gone"],
		]);
	});

	it("shows a principal's grants for a multi-tool tile as one row, led by its weakest grant", () => {
		const who = (id: string) => ({ kind: "agent" as const, id });
		const rows = toolRows(
			[
				...sessionTools.map((tool, i) =>
					grant({ id: `ops_${i}`, principal: who("ops"), tool }),
				),
				grant({
					id: "old_gone",
					principal: who("old"),
					tool: "web.session.act",
					state: "expired",
					expires_at: "2026-11-01T00:00:00Z",
				}),
				grant({
					id: "old_open",
					principal: who("old"),
					tool: "web.session.open",
					expires_at: "2026-11-20T00:00:00Z",
				}),
				grant({ id: "read", principal: who("ops") }),
			],
			sessionTools,
		);
		// a row leads with the grant that gives out first, so a lapsed part offers Allow again
		expect(rows.map((r) => r.map((g) => g.id))).toEqual([
			sessionTools.map((_, i) => `ops_${i}`),
			["old_gone", "old_open"],
		]);
	});
});

describe("Use a browser", () => {
	it("is one tile for the core's five browser session tools", () => {
		const tile = catalog.find((t) => t.title === "Use a browser");
		expect(tile?.tools).toEqual([
			"web.session.open",
			"web.session.read",
			"web.session.act",
			"web.session.handoff",
			"web.session.close",
		]);
		expect(tile?.about).toBe(
			"Opens a live browser your agent drives; you can watch and take over.",
		);
		for (const t of sessionTools) expect(toolTitle(t)).toBe("Use a browser");
	});

	it("shows on Home as one line, not five", () => {
		const rows = accessRows(
			sessionTools.map((tool, i) =>
				grant({ id: `g${i}`, principal: { kind: "agent", id: "a1" }, tool }),
			),
			new Map([["agent:a1", "Ops bot"]]),
			(iso) => iso,
		);
		expect(rows.map((r) => r.title)).toEqual(["Ops bot · Use a browser"]);
	});
});

describe("allowAll", () => {
	const base = {
		principal: { kind: "agent" as const, id: "a1" },
		standing: false,
		expires_at: "2026-12-31T00:00:00Z",
	};
	const fake = (fail: (tool: string) => Error | null) => {
		const made: string[] = [];
		const revoked: string[] = [];
		return {
			made,
			revoked,
			grants: {
				create: async (g: { tool: string }) => {
					const e = fail(g.tool);
					if (e) throw e;
					made.push(g.tool);
					return grant({ id: `id:${g.tool}`, tool: g.tool });
				},
				revoke: async (id: string) => {
					revoked.push(id);
				},
			},
		};
	};

	it("makes one grant per tool", async () => {
		const f = fake(() => null);
		await allowAll(f.grants, sessionTools, base);
		expect(f.made).toEqual([...sessionTools]);
		expect(f.revoked).toEqual([]);
	});

	it("counts a tool they already have as allowed, so a partial set can be completed", async () => {
		const f = fake((t) =>
			t === "web.session.open" ? new ApiError("conflict", "Has it", 409) : null,
		);
		await allowAll(f.grants, sessionTools, base);
		expect(f.made).toEqual(sessionTools.slice(1));
	});

	it("renews a live grant they already have, so every tool ends on the date chosen", async () => {
		let first = true;
		const f = fake((t) => {
			if (t === "web.session.open" && first) {
				first = false;
				return new ApiError("conflict", "Has it", 409);
			}
			return null;
		});
		const old = grant({
			id: "old_open",
			principal: base.principal,
			tool: "web.session.open",
			expires_at: "2026-12-03T00:00:00Z",
		});
		await allowAll(f.grants, sessionTools, base, [old]);
		expect(f.revoked).toEqual(["old_open"]);
		expect(f.made).toEqual([...sessionTools]);
	});

	it("leaves another principal's grant alone when renewing", async () => {
		const f = fake((t) =>
			t === "web.session.open" ? new ApiError("conflict", "Has it", 409) : null,
		);
		const theirs = grant({
			id: "theirs",
			principal: { kind: "agent", id: "other" },
			tool: "web.session.open",
		});
		await allowAll(f.grants, sessionTools, base, [theirs]);
		expect(f.revoked).toEqual([]);
		expect(f.made).toEqual(sessionTools.slice(1));
	});

	it("says they already have it when every tool conflicts", async () => {
		const f = fake(() => new ApiError("conflict", "Has it", 409));
		await expect(allowAll(f.grants, sessionTools, base)).rejects.toMatchObject({
			code: "conflict",
		});
	});

	it("revokes what it made and rethrows when a call fails", async () => {
		const down = new ApiError("internal", "Down", 502);
		const f = fake((t) => (t === "web.session.act" ? down : null));
		await expect(allowAll(f.grants, sessionTools, base)).rejects.toBe(down);
		expect(f.revoked.sort()).toEqual([
			"id:web.session.open",
			"id:web.session.read",
		]);
	});
});

describe("revokeAll", () => {
	it("revokes every grant, counting one already gone as revoked", async () => {
		const asked: string[] = [];
		await revokeAll(
			{
				revoke: async (id) => {
					asked.push(id);
					if (id === "b") throw new ApiError("not_found", "Not found", 404);
				},
			},
			["a", "b", "c"],
		);
		expect(asked.sort()).toEqual(["a", "b", "c"]);
	});

	it("tries them all, then throws the first failure", async () => {
		const asked: string[] = [];
		const down = new ApiError("internal", "Down", 502);
		await expect(
			revokeAll(
				{
					revoke: async (id) => {
						asked.push(id);
						if (id === "a") throw down;
					},
				},
				["a", "b"],
			),
		).rejects.toBe(down);
		expect(asked.sort()).toEqual(["a", "b"]);
	});
});

describe("principalName", () => {
	it("names who a grant is for, or falls back to the id", () => {
		const names = new Map([["team:t1", "Platform"]]);
		expect(principalName({ kind: "team", id: "t1" }, names)).toBe("Platform");
		expect(principalName({ kind: "member", id: "m9" }, names)).toBe("m9");
	});

	it("never shows an agent's id, even for an agent the admin can't list", () => {
		const names = knownNames(
			[{ id: "t1", name: "Platform" }],
			[
				// an unnamed personal agent: the core sends its id as its name
				{
					id: "op-a616",
					name: "op-a616",
					kind: "personal",
					owner: null,
					enabled: true,
				},
				{
					id: "agt_ops",
					name: "Ops bot",
					kind: "team",
					owner: null,
					enabled: true,
				},
			],
		);
		expect(principalName({ kind: "team", id: "t1" }, names)).toBe("Platform");
		expect(principalName({ kind: "agent", id: "op-a616" }, names)).toBe(
			"Personal agent",
		);
		expect(principalName({ kind: "agent", id: "agt_ops" }, names)).toBe(
			"Ops bot",
		);
		expect(principalName({ kind: "agent", id: "op-b0b" }, names)).toBe(
			"An agent",
		);
	});
});

describe("an agent's own grants on Home", () => {
	const grant = (
		id: string,
		principal: Grant["principal"],
		state: Grant["state"],
		expires_at: string,
	): Grant => ({
		id,
		principal,
		tool: "web.submit_form",
		standing: false,
		expires_at,
		state,
		granted_by: { id: "mem_ada", name: "Ada", email: null },
		reason: null,
	});
	const grants = [
		grant(
			"late",
			{ kind: "agent", id: "agt_ops" },
			"active",
			"2026-12-20T00:00:00Z",
		),
		grant(
			"soon",
			{ kind: "agent", id: "agt_ops" },
			"active",
			"2026-12-01T00:00:00Z",
		),
		grant(
			"gone",
			{ kind: "agent", id: "agt_ops" },
			"expired",
			"2026-11-01T00:00:00Z",
		),
		grant(
			"other",
			{ kind: "agent", id: "agt_sales" },
			"active",
			"2026-12-02T00:00:00Z",
		),
		grant(
			"team",
			{ kind: "team", id: "agt_ops" },
			"active",
			"2026-12-03T00:00:00Z",
		),
	];

	it("keeps only live grants naming that agent, soonest to end first", () => {
		expect(agentGrants("agt_ops", grants).map((g) => g.id)).toEqual([
			"soon",
			"late",
		]);
	});

	it("names a known tool by its title, and an unknown one by its id", () => {
		expect(toolTitle("web.read_page")).toBe("Read a web page");
		expect(toolTitle("slack.reply")).toBe("slack.reply");
	});
});

describe("Home's access feed", () => {
	const base = {
		tool: "web.read_page",
		standing: false,
		granted_by: { id: "mem_ada", name: "Ada", email: null },
		reason: null,
	};
	const grants: Grant[] = [
		{
			...base,
			id: "old",
			principal: { kind: "member", id: "m1" },
			state: "expired",
			expires_at: "2026-10-01",
		},
		{
			...base,
			id: "late",
			principal: { kind: "agent", id: "a1" },
			state: "active",
			expires_at: "2026-12-20",
		},
		{
			...base,
			id: "recent",
			principal: { kind: "team", id: "t1" },
			state: "expired",
			expires_at: "2026-11-20",
		},
		{
			...base,
			id: "soon",
			principal: { kind: "agent", id: "a9" },
			state: "active",
			expires_at: "2026-12-01",
		},
	];
	const names = new Map([["agent:a1", "Ops bot"]]);
	const rows = accessRows(grants, names, (iso) => iso);

	it("lists live grants soonest first, then the latest to have ended", () => {
		expect(rows.map((r) => r.id)).toEqual(["soon", "late", "recent", "old"]);
	});

	it("names who and what, and says until when or since when", () => {
		expect(rows[1]).toEqual({
			id: "late",
			kind: "approved",
			title: "Ops bot · Read a web page",
			detail: "Until 2026-12-20 · allowed by Ada",
		});
		expect(rows[0].title).toBe("An agent · Read a web page");
		expect(rows[2].detail).toBe("Ended 2026-11-20");
	});
});

describe("app logos", () => {
	it("come from Composio's CDN, with the slug made safe for a path", () => {
		expect(logoUrl("slack")).toBe("https://logos.composio.dev/api/slack");
		expect(logoUrl("a/b?c")).toBe("https://logos.composio.dev/api/a%2Fb%3Fc");
	});
});

describe("Composio apps", () => {
	it("reads the app of an app or action id, and nothing else", () => {
		expect(composioApp("composio.gmail")).toBe("gmail");
		expect(composioApp("composio.gmail.send_email")).toBe("gmail");
		for (const not of [
			"web.read_page",
			"composio",
			"composio.",
			"composio.gmail.",
			"composio.gmail.a.b",
		])
			expect(composioApp(not), not).toBe(null);
	});

	it("names an action in words, and a Composio grant by app and action", () => {
		expect(actionWords("composio.gmail.send_email")).toBe("Send email");
		expect(toolTitle("composio.gmail.send_email")).toBe("gmail · Send email");
		expect(toolTitle("composio.gmail")).toBe("All of gmail");
	});

	it("finds the grants for one app only", () => {
		const g = (id: string, tool: string) => ({ id, tool }) as unknown as Grant;
		const grants = [
			g("a", "composio.gmail"),
			g("b", "composio.gmail.send_email"),
			g("c", "composio.gmailx.send"),
			g("d", "web.read_page"),
		];
		expect(appGrants(grants, "gmail").map((x) => x.id)).toEqual(["a", "b"]);
	});

	it("puts reads in one column and writes in the other, destructive ones last", () => {
		const a = (name: string, column: string) => ({ name, column });
		const cols = actionColumns([
			a("Delete message", "destructive"),
			a("Fetch emails", "read"),
			a("Send email", "write"),
		]);
		expect(cols.read.map((x) => x.name)).toEqual(["Fetch emails"]);
		expect(cols.write.map((x) => x.name)).toEqual([
			"Send email",
			"Delete message",
		]);
		expect(actionColumns([a("Send email", "write")], "fetch").write).toEqual(
			[],
		);
	});

	it("ticks and unticks an action, keeping the list sorted", () => {
		expect(toggled(["b"], "a", true)).toEqual(["a", "b"]);
		expect(toggled(["a", "b"], "a", false)).toEqual(["b"]);
		expect(toggled(["a"], "a", true)).toEqual(["a"]);
	});
});

describe("what runs without asking, in words", () => {
	const a = (id: string, column: "read" | "write" | "destructive") => ({
		id,
		column,
	});
	const actions = [
		a("fetch", "read"),
		a("list", "read"),
		a("send", "write"),
		a("modify", "write"),
		a("delete", "destructive"),
	];

	it("says nothing when every action asks", () => {
		expect(unaskedSummary(actions, [])).toBe(null);
	});

	it("counts ticked reads, and says changes still ask", () => {
		expect(unaskedSummary(actions, ["fetch", "list"])).toBe(
			"Reads run without asking; changes ask first.",
		);
		expect(unaskedSummary(actions, ["fetch"])).toBe(
			"1 of 2 reads runs without asking; changes ask first.",
		);
	});

	it("calls out a change that runs without asking", () => {
		expect(unaskedSummary(actions, ["fetch", "list", "modify"])).toBe(
			"3 of 5 actions run without asking, including 1 change.",
		);
		expect(unaskedSummary(actions, ["fetch", "modify", "send"])).toBe(
			"3 of 5 actions run without asking, including 2 changes.",
		);
	});

	it("ignores a tick on a destructive or unknown action, which never runs unasked", () => {
		expect(unaskedSummary(actions, ["delete", "gone"])).toBe(null);
	});
});

describe("trigger config", () => {
	it("reads the simple fields of a schema, required first", () => {
		const fields = configFields({
			type: "object",
			properties: {
				query: { type: "string", description: "Search" },
				labelIds: { type: "string", title: "Label" },
				interval: { type: "integer" },
				nested: { type: "object" },
				flag: { type: "boolean" },
			},
			required: ["labelIds"],
		});
		expect(fields.map((f) => [f.name, f.kind, f.required])).toEqual([
			["labelIds", "text", true],
			["query", "text", false],
			["interval", "number", false],
			["flag", "boolean", false],
		]);
		expect(fields[0].title).toBe("Label");
		expect(configFields(null)).toEqual([]);
		expect(configFields({ properties: "nope" })).toEqual([]);
	});

	it("sums a config up in one bounded line", () => {
		expect(
			configSummary({ labelIds: "INBOX", query: "", n: 2, o: { x: 1 } }),
		).toBe("labelIds INBOX, n 2");
		expect(configSummary({ q: "x".repeat(200) }).length).toBe(80);
	});
});
