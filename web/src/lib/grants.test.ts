import { describe, expect, it } from "vitest";
import { ApiError, type Grant } from "./api/index.ts";
import {
	accessRows,
	actionColumns,
	actionWords,
	agentGrants,
	appGrants,
	composioApp,
	configFields,
	configSummary,
	expiresAt,
	forTool,
	grantChoices,
	grantsAccess,
	logoUrl,
	principalName,
	searchChoices,
	toggled,
	toolTitle,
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

describe("forTool", () => {
	it("lists one tool's grants, live ones first and soonest to end at the top", () => {
		const list = forTool(
			[
				grant({ id: "late", expires_at: "2027-01-01T00:00:00Z" }),
				grant({
					id: "gone",
					state: "expired",
					expires_at: "2026-11-01T00:00:00Z",
				}),
				grant({ id: "other", tool: "web.submit_form" }),
				grant({ id: "soon", expires_at: "2026-11-25T00:00:00Z" }),
			],
			"web.read_page",
		);
		expect(list.map((g) => g.id)).toEqual(["soon", "late", "gone"]);
	});
});

describe("searching who to allow", () => {
	const choices = grantChoices(
		[
			{ id: "m1", name: "Ada Brennan", email: "ada@northstar.io" },
			{ id: "m2", name: "m2", email: null },
		],
		[
			{
				id: "t1",
				name: "Platform",
				source: "manual",
				members: 3,
				approvals: "any_member",
				is_admin: false,
				can_manage: false,
			},
		],
		[],
	);
	const names = (q: string, picked = "") =>
		searchChoices(choices, q, picked).map((c) => c.name);

	it("includes a member with no email, without failing", () => {
		expect(choices.find((c) => c.principal.id === "m2")?.detail).toBe("");
		expect(names("")).toEqual(["Ada Brennan", "m2", "Platform"]);
		expect(names("m2")).toEqual(["m2"]);
	});

	it("matches names and emails, and keeps the one already picked", () => {
		expect(names("northstar")).toEqual(["Ada Brennan"]);
		expect(names("plat")).toEqual(["Platform"]);
		expect(names("zzz", "member:m2")).toEqual(["m2"]);
	});
});

describe("principalName", () => {
	it("names who a grant is for, or falls back to the id", () => {
		const names = new Map([["team:t1", "Platform"]]);
		expect(principalName({ kind: "team", id: "t1" }, names)).toBe("Platform");
		expect(principalName({ kind: "agent", id: "agt_x" }, names)).toBe("agt_x");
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
		expect(rows[0].title).toBe("a9 · Read a web page");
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
