import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	Activity,
	Agent,
	Approval,
	Conversation,
	ConversationEvent,
	DirectoryNode,
	Dm,
	Grant,
	InboxItem,
	Me,
	MemberRequest,
	Message,
	PendingItem,
	Room,
	TeamDetail,
} from "./index.ts";
import { standIn, standInEvents } from "./standin.ts";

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
				teams: [
					{ id: "team_growth", name: "Growth" },
					{ id: "team_support", name: "Support" },
					{ id: "team_finance", name: "Finance" },
				],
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

describe("stand-in rooms and DMs", () => {
	const signIn = () =>
		standIn("POST", "/v1/auth/password", {
			email: "ada@northstar.io",
			password: "anything",
		});
	const get = async <T>(path: string) =>
		(await (await standIn("GET", path)).json()) as T;
	type Rooms = {
		items: { id: string; team: { id: string } | null; unread: number }[];
	};

	it("lists the rooms of Ada's teams only, with what she hasn't read", async () => {
		await signIn();
		const { items } = await get<Rooms>("/v1/rooms");
		// an org-wide room has no team
		expect(new Set(items.map((r) => r.team?.id ?? null))).toEqual(
			new Set(["team_growth", "team_platform", "team_finance", null]),
		);
		expect(items.find((r) => r.id === "room_launch")?.unread).toBe(3);
		expect(
			(await standIn("GET", "/v1/rooms/room_support/messages")).status,
		).toBe(404);
	});

	it("posts a message, and reading clears the unread", async () => {
		await signIn();
		const posted = await standIn("POST", "/v1/rooms/room_q4/messages", {
			text: " Done ",
		});
		expect(posted.status).toBe(201);
		expect(await posted.json()).toMatchObject({
			author: { kind: "member", id: "mem_ada" },
			text: "Done",
		});
		const page = await get<{ items: { text: string }[]; next_cursor: null }>(
			"/v1/rooms/room_q4/messages?limit=2",
		);
		expect(page.items.at(-1)?.text).toBe("Done");
		expect(page.next_cursor).toBe("4");
		expect((await standIn("POST", "/v1/rooms/room_launch/read")).status).toBe(
			204,
		);
		const { items } = await get<Rooms>("/v1/rooms");
		expect(items.find((r) => r.id === "room_launch")?.unread).toBe(0);
		expect(
			(await standIn("POST", "/v1/rooms/room_q4/messages", { text: " " }))
				.status,
		).toBe(400);
	});

	it("gets or makes the DM with a teammate", async () => {
		await signIn();
		const known = await standIn("POST", "/v1/dms", { member: "mem_rohan" });
		expect(await known.json()).toMatchObject({ id: "dm_rohan" });
		const made = await standIn("POST", "/v1/dms", { member: "mem_nikhil" });
		expect(made.status).toBe(201);
		const dm = (await made.json()) as { id: string };
		const again = await standIn("POST", "/v1/dms", { member: "mem_nikhil" });
		expect(await again.json()).toMatchObject({ id: dm.id });
		expect(
			(await standIn("POST", "/v1/dms", { member: "mem_ada" })).status,
		).toBe(400);
	});
});

describe("stand-in Growth team sample", () => {
	const get = async <T>(path: string) =>
		(await (await standIn("GET", path)).json()) as T;
	beforeEach(() =>
		standIn("POST", "/v1/auth/password", {
			email: "ada@northstar.io",
			password: "anything",
		}),
	);

	it("puts Ada in Growth with its people, roles and approvers", async () => {
		expect((await get<Me>("/v1/me")).teams.map((t) => t.name)).toEqual([
			"Growth",
			"Platform",
			"Finance",
		]);
		const growth = await get<TeamDetail>("/v1/org/teams/team_growth");
		expect(growth.approvals).toBe("approvers");
		expect(
			growth.members.map((m) => `${m.name}:${m.role}:${m.approver}`),
		).toEqual([
			"Priya Shah:admin:true",
			"Ada Brennan:member:true",
			"Kabir Rao:member:false",
			"Ash Kapoor:member:false",
			"Meera Iyer:member:false",
			"Nikhil Bose:member:false",
		]);
	});

	it("lists Growth's bots, one turned off, and Ada may use them", async () => {
		const { items } = await get<{ items: Agent[] }>(
			"/v1/org/teams/team_growth/agents",
		);
		expect(items.map((b) => [b.name, b.enabled, b.paused])).toEqual([
			["Standup", true, false],
			["Release notes", true, false],
			["Support triage", false, false],
			["Huddle scribe", true, false],
		]);
		expect(items.every((b) => b.description)).toBe(true);
		const usable = await get<{ items: Agent[] }>("/v1/agents");
		expect(usable.items.map((a) => a.id)).toEqual(
			expect.arrayContaining(["agt_ada", "agt_standup", "agt_scribe_finance"]),
		);
		expect(usable.items.map((a) => a.id)).not.toContain("agt_support");
	});

	it("finds each teammate's own agent by the teammate's name", async () => {
		const agentOf = async (name: string, owner: string) => {
			const q = new URLSearchParams({ q: name, kind: "agent" });
			const { items } = await get<{ items: DirectoryNode[] }>(
				`/v1/directory/search?${q}`,
			);
			return items.find(
				(n) => n.agent_kind === "personal" && n.owner?.id === owner,
			)?.name;
		};
		expect(await agentOf("Kabir Rao", "mem_kabir")).toBe("Tally");
		expect(await agentOf("Priya Shah", "mem_priya")).toBe("Quill");
		expect(await agentOf("Ash Kapoor", "mem_ash")).toBe("Forge");
		expect(await agentOf("Meera Iyer", "mem_meera")).toBe("Echo");
		expect(await agentOf("Nikhil Bose", "mem_nikhil")).toBe("Orbit");
		// only an agents-only search matches by owner
		const { items } = await get<{ items: DirectoryNode[] }>(
			"/v1/directory/search?q=kabir",
		);
		expect(items.map((n) => n.name)).toEqual(["Kabir Rao"]);
	});

	it("has Growth's rooms and DMs with teammates, some unread", async () => {
		const rooms = await get<{ items: Room[] }>("/v1/rooms");
		expect(
			rooms.items
				.filter((r) => r.team?.id === "team_growth")
				.map((r) => r.name),
		).toEqual(["launch", "general", "design-review"]);
		const launch = await get<{ items: { author: { name: string } }[] }>(
			"/v1/rooms/room_launch/messages",
		);
		expect(new Set(launch.items.map((m) => m.author.name))).toEqual(
			new Set([
				"Standup",
				"Priya Shah",
				"Echo",
				"Ash Kapoor",
				"Forge",
				"Release notes",
			]),
		);
		const dms = await get<{ items: Dm[] }>("/v1/dms");
		expect(dms.items.find((d) => d.with.id === "mem_kabir")?.unread).toBe(2);
	});

	it("puts Growth and Finance items in Needs you, a question and approvals", async () => {
		const { items } = await get<{ items: InboxItem[] }>(
			"/v1/inbox?tab=needs_you",
		);
		const teamed = items.filter((i) => i.team);
		expect(
			teamed.map((i) => `${i.type}:${i.team?.name}:${i.agent?.name}`),
		).toEqual(
			expect.arrayContaining([
				"question:Growth:Standup",
				"approval:Growth:Release notes",
				"approval:Finance:Sales bot",
			]),
		);
		// a teammate's own agent names its owner, as the core does
		expect(items.find((i) => i.id === "question:req_actuals")).toMatchObject({
			agent: { id: "agt_tally", name: "Tally" },
			owner: { id: "mem_kabir", name: "Kabir Rao" },
			team: null,
		});
	});

	it("has Growth's runs in its feed, and grants for its bots", async () => {
		const { items } = await get<{ items: Activity[] }>(
			"/v1/activity?team=team_growth",
		);
		expect(new Set(items.map((a) => a.agent.name))).toEqual(
			new Set(["Standup", "Release notes", "Support triage", "Huddle scribe"]),
		);
		const grants = await get<{ items: Grant[] }>("/v1/grants");
		expect(
			grants.items.filter((g) => g.principal.id === "agt_release").length,
		).toBe(2);
	});
});

describe("stand-in seeded chats", () => {
	const seeded = [
		"cnv_refunds",
		"cnv_q3_launch",
		"cnv_onboarding",
		"cnv_vat_research",
		"cnv_week_catchup",
		"cnv_ask_team",
		"cnv_upgrade",
		"cnv_invoice_failed",
		"cnv_board_deck",
		"cnv_release_notes",
		"cnv_support_digest",
	];
	const signIn = (mod: { standIn: typeof standIn } = { standIn }) =>
		mod.standIn("POST", "/v1/auth/password", {
			email: "ada@northstar.io",
			password: "anything",
		});
	const get = async <T>(path: string, call = standIn) =>
		(await (await call("GET", path)).json()) as T;
	const ids = async (call = standIn) =>
		(await get<{ items: Conversation[] }>("/v1/conversations", call)).items.map(
			(c) => c.id,
		);

	/** Every event a chat's stream replays, as the page hears them. */
	async function replay(id: string): Promise<ConversationEvent[]> {
		const source = standInEvents(id);
		const heard: ConversationEvent[] = [];
		for (const kind of [
			"message",
			"tool",
			"approval_wait",
			"approval_done",
			"error",
			"done",
			"document",
		])
			source.addEventListener(kind, (e) =>
				heard.push({
					id: Number(e.lastEventId),
					kind,
					...JSON.parse(e.data),
				} as ConversationEvent),
			);
		await new Promise((r) => setTimeout(r, 200));
		source.close();
		return heard.sort((a, b) => a.id - b.id);
	}
	const tools = (events: ConversationEvent[]) =>
		events.flatMap((e) => (e.kind === "tool" ? [e] : []));
	const reply = (events: ConversationEvent[]) =>
		events
			.flatMap((e) =>
				e.kind === "message" && e.role === "assistant" ? [e.text] : [],
			)
			.join("\n");

	it("keeps each seeded chat's id after a reload, while a new chat gets its own", async () => {
		await signIn();
		const before = await ids();
		expect(before).toEqual(expect.arrayContaining(seeded));
		const started = (await (
			await standIn("POST", "/v1/conversations", { message: "Hello" })
		).json()) as Conversation;
		expect(seeded).not.toContain(started.id);
		expect(
			(await standIn("GET", `/v1/conversations/${started.id}`)).status,
		).toBe(200);

		// a reload loads the stand-in afresh: the seeded ids and their documents are the same
		vi.resetModules();
		const fresh = await import("./standin.ts");
		await signIn(fresh);
		expect(await ids(fresh.standIn)).toEqual(
			before.filter((id) => seeded.includes(id)),
		);
		for (const id of seeded)
			expect(
				(await fresh.standIn("GET", `/v1/conversations/${id}`)).status,
				id,
			).toBe(200);
		expect(
			(await fresh.standIn("GET", "/v1/documents/doc_vat_notes")).status,
		).toBe(200);
	});

	it("replays research with a browser, documents, sources and code", async () => {
		await signIn();
		const events = await replay("cnv_vat_research");
		expect(tools(events).map((t) => t.name)).toEqual(
			expect.arrayContaining([
				"web.search",
				"web.session.read",
				"web.read_page",
			]),
		);
		expect(
			tools(events).find((t) => t.name === "web.session.open")?.session,
		).toBe("brs_vat");
		expect(
			events.flatMap((e) => (e.kind === "document" ? [e.document.id] : [])),
		).toEqual(["doc_vat_notes", "doc_vat_oss"]);
		expect(reply(events)).toContain("```ts vat.ts");
		expect(reply(events).match(/\]\(https:\/\//g)?.length).toBeGreaterThan(3);
		expect(events.at(-1)?.kind).toBe("done");
		expect(
			await get<{ state: string }>("/v1/browser/sessions/brs_vat"),
		).toMatchObject({ state: "open" });
		const docs = await get<{ documents: { id: string }[] }>(
			"/v1/conversations/cnv_vat_research/documents",
		);
		expect(docs.documents).toHaveLength(2);
	});

	it("replays connected apps' calls in Gmail, Drive, Slack, Linear and GitHub", async () => {
		await signIn();
		const apps = new Set(
			tools(await replay("cnv_week_catchup")).map((t) => t.name.split(".")[1]),
		);
		expect(apps).toEqual(
			new Set(["gmail", "googledrive", "slack", "linear", "github"]),
		);
	});

	it("replays its asks to teammates, whose answers are in the sent requests", async () => {
		await signIn();
		const events = await replay("cnv_ask_team");
		expect(tools(events).filter((t) => t.name === "ask_member")).toHaveLength(
			4, // requested and completed, twice
		);
		const chat = await get<Conversation>("/v1/conversations/cnv_ask_team");
		const { requests } = await get<{ requests: MemberRequest[] }>(
			"/v1/requests?box=sent",
		);
		const asked = requests.filter(
			(r) =>
				r.agent.id === chat.agent?.id &&
				Date.parse(r.created_at) >= Date.parse(chat.created_at),
		);
		expect(asked.map((r) => [r.to.name, r.state])).toEqual([
			["Kabir Rao", "answered"],
			["Priya Shah", "answered"],
		]);
	});

	it("waits for an OK that is also in the approvals list", async () => {
		await signIn();
		const events = await replay("cnv_upgrade");
		const wait = events.find((e) => e.kind === "approval_wait");
		expect(wait?.kind === "approval_wait" && wait.approval.id).toBe(
			"apv_cnv_upgrade",
		);
		const { items } = await get<{ items: Approval[] }>("/v1/approvals");
		expect(items.find((a) => a.id === "apv_cnv_upgrade")).toMatchObject({
			state: "pending",
			conversation: "cnv_upgrade",
		});
		expect(
			(await get<Conversation>("/v1/conversations/cnv_upgrade")).state,
		).toBe("waiting");
	});

	it("replays a failed step and the error that ended it", async () => {
		await signIn();
		const events = await replay("cnv_invoice_failed");
		expect(tools(events).some((t) => t.status === "failed")).toBe(true);
		expect(events.at(-1)?.kind).toBe("error");
	});

	it("has one chat still working, with steps under way and no end", async () => {
		await signIn();
		const events = await replay("cnv_board_deck");
		expect(
			(await get<Conversation>("/v1/conversations/cnv_board_deck")).state,
		).toBe("working");
		expect(tools(events).at(-1)?.status).toBe("requested");
		expect(events.some((e) => e.kind === "done")).toBe(false);
	});

	it("has a team bot's chat and one a schedule started", async () => {
		await signIn();
		expect(
			(await get<Conversation>("/v1/conversations/cnv_release_notes")).agent,
		).toEqual({ id: "agt_release", name: "Release notes" });
		expect(
			(await get<Conversation>("/v1/conversations/cnv_support_digest"))
				.started_by,
		).toBe("schedule");
	});

	it("puts agents' work and asks on room and DM messages (ORY-237 proposal)", async () => {
		await signIn();
		const launch = await get<{ items: Message[] }>(
			"/v1/rooms/room_launch/messages",
		);
		expect(launch.items.find((m) => m.work)?.work).toMatchObject({
			done: 3,
			total: 5,
			now: "Live tests against staging",
		});
		const ship = launch.items.find((m) => m.ask)?.ask;
		expect(ship).toMatchObject({ approval: "apv_ship", answered: null });
		const { items } = await get<{ items: Approval[] }>("/v1/approvals");
		expect(items.map((a) => a.id)).toEqual(
			expect.arrayContaining(["apv_ship", "apv_share"]),
		);
		const kabir = await get<{ items: Message[] }>("/v1/dms/dm_kabir/messages");
		expect(kabir.items.find((m) => m.ask)?.ask?.approval).toBe("apv_share");
		const board = await get<{ items: Message[] }>(
			"/v1/rooms/room_board/messages",
		);
		expect(board.items.find((m) => m.work)?.conversation).toBe(
			"cnv_board_deck",
		);
	});
});
