/**
 * A loopback MCP endpoint for one turn. Claude Code talks to it with a random per-turn secret;
 * it forwards each request to the core's `/mcp` with the turn token as it is now, so the token is
 * renewed without reconnecting Claude and never enters Claude's process.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";

/** Headers passed through each way; everything else (cookies, the caller's auth) stays behind. */
const REQUEST_HEADERS = [
	"accept",
	"content-type",
	"mcp-protocol-version",
	"mcp-session-id",
	"last-event-id",
];
const RESPONSE_HEADERS = ["content-type", "mcp-session-id", "cache-control"];
/** A tool call's request body; the core's own limit is far below this. */
const MAX_BODY = 4 * 1024 * 1024;

export interface McpProxy {
	url: string;
	secret: string;
	/** How many `tools/call` requests came through, so a driver can tell Mandate's tool calls
	 *  from any other tool the AI app might run. */
	calls(): number;
	close(): Promise<void>;
}

/** How many `tools/call` frames a JSON-RPC body (or batch) holds. */
export function toolCalls(payload: Buffer): number {
	try {
		const v: unknown = JSON.parse(payload.toString("utf8"));
		const frames = Array.isArray(v) ? v : [v];
		return frames.filter(
			(f) =>
				typeof f === "object" &&
				f !== null &&
				(f as { method?: unknown }).method === "tools/call",
		).length;
	} catch {
		return 0;
	}
}

function authorized(req: IncomingMessage, secret: Buffer): boolean {
	const got = Buffer.from(req.headers.authorization ?? "");
	const want = Buffer.concat([Buffer.from("Bearer "), secret]);
	return got.length === want.length && timingSafeEqual(got, want);
}

async function body(req: IncomingMessage): Promise<Buffer | undefined> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > MAX_BODY) return undefined;
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks);
}

/** Opens the endpoint on 127.0.0.1; `token()` is read for every request. */
export async function openMcpProxy(
	target: string,
	token: () => string,
): Promise<McpProxy> {
	const secret = randomBytes(32).toString("base64url");
	const secretBytes = Buffer.from(secret);
	let calls = 0;
	const server: Server = createServer((req, res) => {
		void (async () => {
			if (req.url !== "/mcp" || !authorized(req, secretBytes)) {
				res.writeHead(401).end();
				return;
			}
			const payload = req.method === "POST" ? await body(req) : Buffer.alloc(0);
			if (!payload) {
				res.writeHead(413).end();
				return;
			}
			calls += toolCalls(payload);
			const headers: Record<string, string> = {
				authorization: `Bearer ${token()}`,
			};
			for (const h of REQUEST_HEADERS) {
				const v = req.headers[h];
				if (typeof v === "string") headers[h] = v;
			}
			const upstream = await fetch(target, {
				method: req.method,
				headers,
				...(req.method === "POST" ? { body: new Uint8Array(payload) } : {}),
			});
			const out: Record<string, string> = {};
			for (const h of RESPONSE_HEADERS) {
				const v = upstream.headers.get(h);
				if (v) out[h] = v;
			}
			res.writeHead(upstream.status, out);
			// the DOM and Node stream types differ only in typing; the stream is Node's own
			if (upstream.body)
				Readable.fromWeb(
					upstream.body as unknown as import("node:stream/web").ReadableStream,
				).pipe(res);
			else res.end();
		})().catch(() => {
			if (!res.headersSent) res.writeHead(502);
			res.end();
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/mcp`,
		secret,
		calls: () => calls,
		close: () =>
			new Promise((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}
