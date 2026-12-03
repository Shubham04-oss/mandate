import { describe, expect, it } from "vitest";
import type { Agent, Approval, Conversation } from "#/lib/api/index.ts";
import {
	agentState,
	panelAgentId,
	sourceRows,
	wideTabs,
} from "./tools-panel.tsx";

describe("the wide panel's tabs", () => {
	it("has a tab only for what the chat has", () => {
		expect(
			wideTabs({ browsers: [], teammates: 0, documents: [], code: [] }),
		).toEqual([]);
		expect(
			wideTabs({
				browsers: [
					{ id: "s1", host: "acme.example" },
					{ id: "s2", host: "books.example" },
				],
				teammates: 2,
				documents: [{ id: "d1", title: "INV-2041.pdf" }],
				code: [{ lang: "ts", name: "schedule.ts", text: "x" }],
			}).map((t) => [t.key, t.label]),
		).toEqual([
			["b:s1", "Browser"],
			["b:s2", "books.example"],
			["t", "Teammates"],
			["d:d1", "INV-2041.pdf"],
			["c:0", "schedule.ts"],
		]);
	});

	it("puts the agent's settings first, only while they're open", () => {
		expect(
			wideTabs({
				agent: "Juno",
				browsers: [{ id: "s1", host: null }],
				teammates: 0,
				documents: [],
				code: [],
			}).map((t) => [t.key, t.label, t.kind]),
		).toEqual([
			["a", "Juno", "agent"],
			["b:s1", "Browser", "browser"],
		]);
		expect(
			wideTabs({
				agent: null,
				browsers: [],
				teammates: 0,
				documents: [],
				code: [],
			}),
		).toEqual([]);
	});
});

describe("the panel's sources", () => {
	it("opens a document in the viewer, a cited page in its browser, else in a new tab", () => {
		const rows = sourceRows(
			[{ id: "d1", title: "Invoice", url: "https://acme.example/inv/" }],
			[
				// the same page as the document: listed once
				{ url: "https://acme.example/inv", host: "acme.example", title: null },
				{
					url: "https://books.example/2041",
					host: "books.example",
					title: "Invoice page",
				},
				{ url: "https://news.example/a", host: "news.example", title: null },
			],
			[{ id: "s1", host: "books.example" }],
		);
		expect(rows).toEqual([
			{
				key: "d:d1",
				title: "Invoice",
				where: "acme.example",
				view: { kind: "document", id: "d1" },
			},
			{
				key: "w:https://books.example/2041",
				title: "Invoice page",
				where: "books.example",
				view: { kind: "browser", id: "s1" },
			},
			{
				key: "w:https://news.example/a",
				title: "news.example",
				where: "news.example",
				href: "https://news.example/a",
			},
		]);
	});
});

const juno: Agent = {
	id: "agt_ann",
	name: "Juno",
	kind: "personal",
	owner: { id: "ann", name: "Ann", email: null },
	enabled: true,
};
const ops: Agent = {
	id: "agt_ops",
	name: "Ops bot",
	kind: "team",
	owner: { id: "eng", name: "Engineering" },
	enabled: true,
};

describe("whose About the panel shows", () => {
	const agents = [ops, juno];
	it("is the open chat's agent, else the viewer's own", () => {
		expect(
			panelAgentId(
				{ agent: { id: "agt_ops", name: "Ops" } },
				undefined,
				agents,
				"ann",
			),
		).toBe("agt_ops");
		// a chat that names no agent is with your own, whatever the address says
		expect(panelAgentId({ agent: null }, "agt_ops", agents, "ann")).toBe(
			"agt_ann",
		);
	});
	it("is the agent a new chat is with, else the viewer's own", () => {
		expect(panelAgentId(null, "agt_ops", agents, "ann")).toBe("agt_ops");
		expect(panelAgentId(null, undefined, agents, "ann")).toBe("agt_ann");
	});
	it("is none when the viewer has no agent and none is picked", () => {
		expect(panelAgentId(null, undefined, [ops], "ann")).toBeNull();
	});
});

describe("how the panel's agent stands", () => {
	const data = {
		viewer: "ann",
		pending: [] as Approval[],
		chats: [] as Conversation[],
	};
	const step = (status: "running" | "completed") =>
		({ key: status, tool: "web.read_page", status }) as const;
	it("sleeps when paused, and works while one of your chats does", () => {
		expect(
			agentState({ ...ops, enabled: false, paused: true }, data, null),
		).toBe("sleeping");
		expect(
			agentState(
				juno,
				{ ...data, chats: [{ state: "working" } as Conversation] },
				null,
			),
		).toBe("working");
		// another person's chats don't light a bot
		expect(
			agentState(
				ops,
				{ ...data, chats: [{ state: "working" } as Conversation] },
				null,
			),
		).toBe("idle");
	});
	it("in its open chat, works while a step runs and is done once they've finished", () => {
		expect(agentState(juno, data, [])).toBe("idle");
		expect(agentState(juno, data, [step("completed"), step("running")])).toBe(
			"working",
		);
		expect(agentState(juno, data, [step("completed")])).toBe("done");
	});
});
