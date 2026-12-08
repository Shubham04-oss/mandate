import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { openMcpProxy, toolCalls } from "./proxy.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	while (closers.length) await closers.pop()?.();
});

/** A stand-in for the core's /mcp that records what reached it. */
async function upstream() {
	const seen: { headers: IncomingHttpHeaders; body: string }[] = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => {
			body += c;
		});
		req.on("end", () => {
			seen.push({ headers: req.headers, body });
			res.writeHead(200, {
				"content-type": "application/json",
				"set-cookie": "x=1",
			});
			res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	closers.push(() => new Promise((r) => server.close(() => r())));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
		seen,
	};
}

describe("the turn's MCP proxy", () => {
	it("forwards with the token as it is now, and only the MCP headers", async () => {
		const up = await upstream();
		let token = "tok-1";
		const p = await openMcpProxy(up.url, () => token);
		closers.push(p.close);
		const send = () =>
			fetch(p.url, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${p.secret}`,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					cookie: "session=abc",
				},
				body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
			});
		const res = await send();
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ result: { ok: true } });
		expect(res.headers.get("set-cookie")).toBeNull();
		token = "tok-2";
		await send();

		expect(up.seen.map((s) => s.headers.authorization)).toEqual([
			"Bearer tok-1",
			"Bearer tok-2",
		]);
		expect(up.seen[0]?.headers.cookie).toBeUndefined();
		expect(up.seen[0]?.body).toContain("tools/list");
	});

	it("refuses a caller without the turn's secret, and any other path", async () => {
		const up = await upstream();
		const p = await openMcpProxy(up.url, () => "tok");
		closers.push(p.close);
		const post = (url: string, auth?: string) =>
			fetch(url, {
				method: "POST",
				headers: auth ? { Authorization: auth } : {},
				body: "{}",
			});
		expect((await post(p.url)).status).toBe(401);
		expect((await post(p.url, "Bearer wrong")).status).toBe(401);
		expect((await post(p.url, "Bearer tok")).status).toBe(401);
		expect(
			(await post(p.url.replace("/mcp", "/other"), `Bearer ${p.secret}`))
				.status,
		).toBe(401);
		expect(up.seen).toHaveLength(0);
	});

	it("listens on this computer only", async () => {
		const p = await openMcpProxy("http://127.0.0.1:1/mcp", () => "tok");
		closers.push(p.close);
		expect(new URL(p.url).hostname).toBe("127.0.0.1");
	});
});

describe("toolCalls", () => {
	it("counts every tools/call frame in a batch, and nothing in other bodies", () => {
		const call = { jsonrpc: "2.0", id: 1, method: "tools/call" };
		const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
		expect(toolCalls(Buffer.from(JSON.stringify(call)))).toBe(1);
		expect(toolCalls(Buffer.from(JSON.stringify([call, call, list])))).toBe(2);
		expect(toolCalls(Buffer.from(JSON.stringify(list)))).toBe(0);
		expect(toolCalls(Buffer.from("not json"))).toBe(0);
	});
});
