import { describe, expect, it } from "vitest";
import { exitError, RpcClient, type SocketLike } from "./rpc.ts";

class FakeSocket implements SocketLike {
	sent: Record<string, unknown>[] = [];
	closed = false;
	onopen: ((event: unknown) => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onclose: ((event: unknown) => void) | null = null;
	onerror: ((event: unknown) => void) | null = null;
	readonly url: string;
	constructor(url: string) {
		this.url = url;
		queueMicrotask(() => this.onopen?.({}));
	}
	send(data: string) {
		this.sent.push(JSON.parse(data));
	}
	close() {
		this.closed = true;
	}
	/** A frame from the server. */
	reply(message: unknown) {
		this.onmessage?.({ data: JSON.stringify(message) });
	}
	/** The last request sent. */
	last() {
		return this.sent.filter((m) => m._tag === "Request").at(-1) ?? {};
	}
	drop() {
		this.onclose?.({});
	}
}

function setup() {
	const sockets: FakeSocket[] = [];
	const tickets: string[] = [];
	const tokens: string[] = [];
	let n = 0;
	const client = new RpcClient({
		base: "http://127.0.0.1:4000",
		token: async () => {
			const token = `token-${++n}`;
			tokens.push(token);
			return token;
		},
		fetch: (async (url: string, init: RequestInit) => {
			tickets.push(
				`${url} ${(init.headers as Record<string, string>).authorization}`,
			);
			return Response.json({ ticket: `ticket ${n}`, expiresAt: "x" });
		}) as unknown as typeof fetch,
		socket: (url) => {
			const socket = new FakeSocket(url);
			sockets.push(socket);
			return socket;
		},
		sleep: async () => {},
	});
	return { client, sockets, tickets, tokens };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("connecting", () => {
	it("trades the token for a ticket, and puts only the ticket in the address", async () => {
		const r = setup();
		const answer = r.client.request("server.getConfig", {});
		await settle();
		expect(r.tickets).toEqual([
			"http://127.0.0.1:4000/api/auth/websocket-ticket Bearer token-1",
		]);
		expect(r.sockets[0]?.url).toBe(
			"ws://127.0.0.1:4000/ws?orchestrationProtocol=2&wsTicket=ticket%201",
		);
		expect(r.sockets[0]?.url).not.toContain("token-1");
		r.sockets[0]?.reply({
			_tag: "Exit",
			requestId: r.sockets[0].last().id,
			exit: { _tag: "Success", value: { providers: [] } },
		});
		expect(await answer).toEqual({ providers: [] });
	});
});

describe("requests", () => {
	it("send Effect RPC request frames and match answers by id", async () => {
		const r = setup();
		const a = r.client.request("server.getConfig", {});
		await settle();
		const b = r.client.request("provider.install.start", {
			instanceId: "codex",
		});
		await settle();
		const [first, second] = r.sockets[0]?.sent ?? [];
		expect(first).toEqual({
			_tag: "Request",
			id: "1",
			tag: "server.getConfig",
			payload: {},
			headers: [],
		});
		expect(second).toMatchObject({ id: "2", tag: "provider.install.start" });
		r.sockets[0]?.reply({
			_tag: "Exit",
			requestId: "2",
			exit: { _tag: "Success", value: "b" },
		});
		r.sockets[0]?.reply({
			_tag: "Exit",
			requestId: "1",
			exit: { _tag: "Success", value: "a" },
		});
		expect(await Promise.all([a, b])).toEqual(["a", "b"]);
	});

	it("fail with the server's own words", async () => {
		const r = setup();
		const answer = r.client.request("provider.auth.start", {});
		await settle();
		r.sockets[0]?.reply({
			_tag: "Exit",
			requestId: "1",
			exit: {
				_tag: "Failure",
				cause: [
					{
						_tag: "Fail",
						error: {
							_tag: "ProviderSetupError",
							detail: "Codex isn't installed.",
						},
					},
				],
			},
		});
		await expect(answer).rejects.toThrow("Codex isn't installed.");
	});

	it("fail when the connection is lost", async () => {
		const r = setup();
		const answer = r.client.request("server.getConfig", {});
		await settle();
		r.sockets[0]?.drop();
		await expect(answer).rejects.toThrow("Lost the connection");
	});
});

describe("streams", () => {
	it("hand on each value and acknowledge each chunk", async () => {
		const r = setup();
		const values: unknown[] = [];
		r.client.subscribe(
			"provider.install.subscribe",
			{ instanceId: "codex" },
			(v) => values.push(v),
		);
		await settle();
		const socket = r.sockets[0];
		expect(socket?.last()).toMatchObject({
			id: "1",
			tag: "provider.install.subscribe",
		});
		socket?.reply({
			_tag: "Chunk",
			requestId: "1",
			values: [{ phase: "downloading" }],
		});
		socket?.reply({
			_tag: "Chunk",
			requestId: "1",
			values: [{ phase: "succeeded" }],
		});
		expect(values).toEqual([{ phase: "downloading" }, { phase: "succeeded" }]);
		expect(socket?.sent.filter((m) => m._tag === "Ack")).toEqual([
			{ _tag: "Ack", requestId: "1" },
			{ _tag: "Ack", requestId: "1" },
		]);
	});

	it("stop with an interrupt", async () => {
		const r = setup();
		const stop = r.client.subscribe("subscribeServerConfig", {}, () => {});
		await settle();
		stop();
		expect(r.sockets[0]?.sent.at(-1)).toEqual({
			_tag: "Interrupt",
			requestId: "1",
		});
	});

	it("carry on over a new socket, with a fresh ticket, after the connection drops", async () => {
		const r = setup();
		const values: unknown[] = [];
		r.client.subscribe("subscribeServerConfig", {}, (v) => values.push(v));
		await settle();
		r.sockets[0]?.drop();
		await settle();
		await settle();
		expect(r.sockets).toHaveLength(2);
		expect(r.tokens).toEqual(["token-1", "token-2"]);
		const again = r.sockets[1]?.last();
		expect(again).toMatchObject({ tag: "subscribeServerConfig" });
		r.sockets[1]?.reply({ _tag: "Chunk", requestId: again?.id, values: ["v"] });
		expect(values).toEqual(["v"]);
	});

	it("end with the error when the server fails them", async () => {
		const r = setup();
		const ends: (Error | undefined)[] = [];
		r.client.subscribe(
			"provider.auth.subscribe",
			{},
			() => {},
			(e) => ends.push(e),
		);
		await settle();
		r.sockets[0]?.reply({
			_tag: "Exit",
			requestId: "1",
			exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: "x" }] },
		});
		expect(ends[0]?.message).toBe("The AI apps runtime hit an error.");
	});
});

describe("closing", () => {
	it("fails what waits and connects no more", async () => {
		const r = setup();
		const answer = r.client.request("server.getConfig", {});
		await settle();
		r.client.close();
		await expect(answer).rejects.toThrow();
		expect(r.sockets[0]?.closed).toBe(true);
		await expect(r.client.request("server.getConfig", {})).rejects.toThrow();
		expect(r.sockets).toHaveLength(1);
	});
});

describe("failed exits", () => {
	it("read the error's message, detail or reason", () => {
		expect(
			exitError({
				_tag: "Failure",
				cause: [{ _tag: "Fail", error: { reason: "busy" } }],
			}).message,
		).toBe("busy");
		expect(
			exitError({ _tag: "Failure", cause: [{ _tag: "Interrupt" }] }).message,
		).toBe("The request was stopped.");
		expect(exitError(undefined).message).toBe(
			"The AI apps runtime hit an error.",
		);
	});
});
