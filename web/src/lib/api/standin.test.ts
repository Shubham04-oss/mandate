import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Me } from "./index.ts";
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
			channels: { kind: string; enabled: boolean; linked: boolean }[];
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
		const unlinked = await standIn(
			"DELETE",
			"/v1/channels/identities/whatsapp",
		);
		expect(unlinked.status).toBe(204);
		expect((await whatsapp())?.linked).toBe(false);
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
