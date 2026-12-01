import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Me, PendingItem } from "./index.ts";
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
