import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Activity, Me, PendingItem } from "./index.ts";
import { standIn } from "./standin.ts";

// The stand-ins keep their session in the tab's sessionStorage; tests run without a browser.
beforeEach(() => {
	const items = new Map<string, string>();
	vi.stubGlobal("window", {
		sessionStorage: {
			getItem: (k: string) => items.get(k) ?? null,
			setItem: (k: string, v: string) => items.set(k, v),
			removeItem: (k: string) => items.delete(k),
		},
	});
});
afterEach(() => vi.unstubAllGlobals());

const me = async () => {
	const res = await standIn("GET", "/v1/me");
	return { status: res.status, me: res.ok ? ((await res.json()) as Me) : null };
};

describe("stand-in session", () => {
	it("answers /v1/me for the organization chosen at sign-in", async () => {
		await standIn("POST", "/v1/auth/choose-org", {
			pending: "pnd_1",
			org: "org_harbourline",
		});
		expect((await me()).me?.org.name).toBe("Harbourline");
	});

	it("is signed out before sign-in and after sign-out", async () => {
		expect((await me()).status).toBe(401);
		await standIn("POST", "/v1/auth/password", {
			email: "ada@northstar.io",
			password: "anything",
		});
		expect((await me()).me?.org.name).toBe("Northstar");
		await standIn("POST", "/v1/auth/sign-out");
		expect((await me()).status).toBe(401);
	});
});

describe("stand-in sign-up", () => {
	it("needs the organization's name, as the core does", async () => {
		const without = await standIn("POST", "/v1/auth/sign-up", {
			email: "new@northstar.io",
			password: "Harbour1light!",
			name: "Ada",
		});
		expect(without.status).toBe(400);
		expect((await without.json()).error.code).toBe("invalid_input");

		const withOrg = await standIn("POST", "/v1/auth/sign-up", {
			email: "new@northstar.io",
			password: "Harbour1light!",
			name: "Ada",
			org_name: "Northstar",
		});
		expect(await withOrg.json()).toMatchObject({
			status: "next",
			next: "verify_email",
		});
	});
});

describe("stand-in grants", () => {
	it("takes a grant for each browser session tool, as the core does", async () => {
		await standIn("POST", "/v1/auth/password", {
			email: "ada@northstar.io",
			password: "anything",
		});
		const expires_at = new Date(Date.now() + 86_400_000).toISOString();
		for (const tool of [
			"web.session.open",
			"web.session.read",
			"web.session.act",
			"web.session.handoff",
			"web.session.close",
		]) {
			const res = await standIn("POST", "/v1/grants", {
				principal: { kind: "agent", id: "agt_ada" },
				tool,
				standing: false,
				expires_at,
			});
			expect(res.status, tool).toBe(201);
		}
	});
});

describe("stand-in phone links", () => {
	const signIn = (email = "ada@northstar.io") =>
		standIn("POST", "/v1/auth/password", { email, password: "anything" });
	const whatsapp = async () => {
		const res = await standIn("GET", "/v1/channels");
		const { channels } = (await res.json()) as {
			channels: {
				kind: string;
				enabled: boolean;
				linked: boolean;
				ending?: string;
			}[];
		};
		return channels.find((c) => c.kind === "whatsapp");
	};
	const link = async (phone = "+15551234567") => {
		const res = await standIn("POST", "/v1/channels/whatsapp/link", { phone });
		return {
			status: res.status,
			body: res.status === 202 ? await res.json() : null,
		};
	};
	const verify = (pending: string, code: string) =>
		standIn("POST", "/v1/channels/whatsapp/link/verify", { pending, code });
	const code = async (res: Response) => (await res.json()).error.code;

	beforeEach(async () => {
		await signIn();
		await standIn("POST", "/v1/channels/whatsapp/enable");
	});
	afterEach(async () => {
		await standIn("DELETE", "/v1/channels/identities/whatsapp");
		vi.useRealTimers();
	});

	it("lets only an admin turn WhatsApp on, once", async () => {
		expect((await whatsapp())?.enabled).toBe(true);
		const again = await standIn("POST", "/v1/channels/whatsapp/enable");
		expect(again.status).toBe(409);
		expect(await code(again)).toBe("installed");
		await signIn("member@northstar.io");
		const member = await standIn("POST", "/v1/channels/sms/enable");
		expect(member.status).toBe(403);
	});

	it("links a number with the code it was sent, then unlinks it", async () => {
		const sent = await link();
		expect(sent.status).toBe(202);
		expect((await verify(sent.body.pending, "123456")).status).toBe(204);
		expect((await whatsapp())?.linked).toBe(true);
		// as the core does, only the last four digits come back
		expect((await whatsapp())?.ending).toBe("4567");
		const unlinked = await standIn(
			"DELETE",
			"/v1/channels/identities/whatsapp",
		);
		expect(unlinked.status).toBe(204);
		expect((await whatsapp())?.linked).toBe(false);
		expect((await whatsapp())?.ending).toBeUndefined();
	});

	it("refuses a wrong code as the core does, and spends it after five", async () => {
		const { body } = await link();
		for (let i = 0; i < 5; i++) {
			const wrong = await verify(body.pending, "000000");
			expect(wrong.status).toBe(400);
			expect(await code(wrong)).toBe("wrong_code");
		}
		expect((await verify(body.pending, "123456")).status).toBe(400);
		expect((await whatsapp())?.linked).toBe(false);
	});

	it("refuses a code after its 10 minutes", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { body } = await link();
		vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
		const late = await verify(body.pending, "123456");
		expect(late.status).toBe(400);
		expect(await code(late)).toBe("wrong_code");
	});

	it("refuses a number that isn't in international format", async () => {
		const bad = await standIn("POST", "/v1/channels/whatsapp/link", {
			phone: "07700900123",
		});
		expect(bad.status).toBe(422);
	});

	it("answers 404 for SMS links, which the core keeps halted", async () => {
		await standIn("POST", "/v1/channels/sms/enable");
		const sms = await standIn("POST", "/v1/channels/sms/link", {
			phone: "+15551234567",
		});
		expect(sms.status).toBe(404);
	});
});

describe("stand-in pending items", () => {
	const signIn = () =>
		standIn("POST", "/v1/auth/password", {
			email: "ada@northstar.io",
			password: "anything",
		});
	const pending = async () =>
		(
			(await (await standIn("GET", "/v1/pending")).json()) as {
				items: PendingItem[];
			}
		).items;

	it("lists Ada's handoff with its browser, and her open asks, as the core does", async () => {
		await signIn();
		const items = await pending();
		const handoff = items.find((i) => i.kind === "tool_task");
		expect(handoff).toMatchObject({
			session: "brs_portal",
			host: "portal.northwind.com",
			state: "waiting",
		});
		const asks = items.filter((i) => i.kind === "member_request");
		expect(asks.map((i) => i.id)).toEqual(["req_contract"]);
		expect(asks[0]).not.toHaveProperty("session");
	});

	it("drops a handoff once she gives the browser back, and an ask once she cancels it", async () => {
		await signIn();
		expect(
			(await standIn("POST", "/v1/browser/sessions/brs_portal/release", {}))
				.status,
		).toBe(204);
		expect(
			(await standIn("POST", "/v1/pending/req_contract/cancel")).status,
		).toBe(204);
		expect(await pending()).toEqual([]);
		// settled now: a second cancel is refused, as the core does
		expect(
			(await standIn("POST", "/v1/pending/req_contract/cancel")).status,
		).toBe(409);
	});
});

describe("stand-in directory", () => {
	const signIn = () =>
		standIn("POST", "/v1/auth/password", {
			email: "ada@northstar.io",
			password: "anything",
		});
	const search = async (q: string, kind?: string) => {
		const params = new URLSearchParams({ q, ...(kind ? { kind } : {}) });
		const res = await standIn("GET", `/v1/directory/search?${params}`);
		return { status: res.status, body: await res.json() };
	};

	it("finds people, teams and agents by the start of any word of their name", async () => {
		await signIn();
		const { status, body } = await search("s");
		expect(status).toBe(200);
		const found = body.items.map(
			(n: { kind: string; name: string }) => `${n.kind}:${n.name}`,
		);
		expect(found).toEqual(
			expect.arrayContaining([
				"member:Priya Shah",
				"member:Kenji Sato",
				"team:Support",
				"agent:Support bot",
				"agent:Sales bot",
			]),
		);
		expect(found).not.toContain("member:Ada Brennan");
	});

	it("sends teams and owners as hints, never an email", async () => {
		await signIn();
		const { body } = await search("priya shah");
		expect(body.items).toEqual([
			{
				kind: "member",
				id: "mem_priya",
				name: "Priya Shah",
				role: "admin",
				teams: [{ id: "team_support", name: "Support" }],
			},
		]);
		const bots = await search("ops", "agent");
		expect(bots.body.items).toEqual([
			{
				kind: "agent",
				id: "agt_ops",
				name: "Ops bot",
				agent_kind: "team",
				owner: { kind: "team", id: "team_platform", name: "Platform" },
			},
		]);
	});

	it("answers nothing for no match, and refuses an empty search", async () => {
		await signIn();
		expect((await search("zzz")).body.items).toEqual([]);
		expect((await search("   ")).status).toBe(400);
		expect((await search("a".repeat(65))).status).toBe(400);
	});

	it("resolves one node by id, and none for an unknown one", async () => {
		await signIn();
		const one = await standIn(
			"GET",
			"/v1/directory/resolve?mention=team%3Ateam_platform&kind=team",
		);
		expect(await one.json()).toMatchObject({
			status: "resolved",
			pick: { kind: "team", id: "team_platform", name: "Platform" },
		});
		const gone = await standIn(
			"GET",
			"/v1/directory/resolve?mention=member%3Amem_gone&kind=member",
		);
		expect(await gone.json()).toEqual({ status: "none" });
	});
});

describe("stand-in activity", () => {
	it("scopes a team's feed to its bots, as the core does", async () => {
		await standIn("POST", "/v1/auth/password", {
			email: "ada@northstar.io",
			password: "anything",
		});
		const res = await standIn("GET", "/v1/activity?team=team_platform");
		const { items } = (await res.json()) as { items: Activity[] };
		expect(items.length).toBeGreaterThan(0);
		expect(new Set(items.map((a) => a.agent.owner?.id))).toEqual(
			new Set(["team_platform"]),
		);
	});
});
