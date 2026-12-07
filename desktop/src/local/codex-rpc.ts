/**
 * A `codex app-server` or `agy acp` process and its line-delimited JSON-RPC: requests out,
 * replies, the server's notifications and the server's own requests in. One per check or turn;
 * closing it ends the process.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { childPath } from "./claude.ts";

/** A frame larger than this ends the connection; no Mandate turn needs one. */
const MAX_LINE = 8 * 1024 * 1024;
const REQUEST_MS = 30_000;

export interface Handlers {
	notification: (method: string, params: unknown) => void;
	/** The server asks something; the answer is sent back as the reply. */
	request: (
		method: string,
		params: unknown,
	) => { result: unknown } | { error: { code: number; message: string } };
	exit: (code: number | null) => void;
}

/** An error reply, with its JSON-RPC code (ACP's -32000 means signed out). */
export class RpcError extends Error {
	constructor(
		message: string,
		readonly code?: number,
	) {
		super(message);
	}
}

export interface Options {
	/** Added to the inherited environment. */
	env?: Record<string, string>;
	/** Frames carry `"jsonrpc": "2.0"` (ACP); Codex's app-server leaves it out. */
	jsonrpc?: boolean;
}

interface Pending {
	resolve: (v: unknown) => void;
	reject: (e: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

export class CodexRpc {
	private next = 1;
	private pending = new Map<number, Pending>();
	private closed = false;
	readonly child: ChildProcess;

	constructor(
		path: string,
		args: readonly string[],
		cwd: string,
		private readonly handlers: Handlers,
		private readonly options: Options = {},
	) {
		this.child = spawn(path, [...args], {
			cwd,
			stdio: ["pipe", "pipe", "ignore"],
			env: {
				...process.env,
				PATH: childPath(path, process.env),
				...(options.env ?? {}),
			},
		});
		// lines by hand, so one that never ends is cut off at MAX_LINE, not buffered whole
		let buf = "";
		this.child.stdout?.setEncoding("utf8");
		this.child.stdout?.on("data", (chunk: string) => {
			buf += chunk;
			let nl = buf.indexOf("\n");
			while (nl >= 0) {
				this.receive(buf.slice(0, nl));
				buf = buf.slice(nl + 1);
				nl = buf.indexOf("\n");
			}
			if (buf.length > MAX_LINE) {
				buf = "";
				this.close();
			}
		});
		this.child.on("error", () => this.end(null));
		this.child.on("exit", (code) => this.end(code));
	}

	private end(code: number | null) {
		if (this.closed) return;
		this.closed = true;
		for (const p of this.pending.values()) {
			clearTimeout(p.timer);
			p.reject(new RpcError("process exited"));
		}
		this.pending.clear();
		this.handlers.exit(code);
	}

	private send(frame: Record<string, unknown>) {
		if (this.closed || !this.child.stdin?.writable) return;
		const out = this.options.jsonrpc ? { jsonrpc: "2.0", ...frame } : frame;
		this.child.stdin.write(`${JSON.stringify(out)}\n`);
	}

	private receive(line: string) {
		if (line.length > MAX_LINE) {
			this.close();
			return;
		}
		let frame: Record<string, unknown>;
		try {
			const parsed: unknown = JSON.parse(line);
			if (typeof parsed !== "object" || parsed === null) return;
			frame = parsed as Record<string, unknown>;
		} catch {
			return;
		}
		const { id, method } = frame;
		if (typeof method === "string" && id !== undefined) {
			this.send({ id, ...this.handlers.request(method, frame.params) });
			return;
		}
		if (typeof method === "string") {
			this.handlers.notification(method, frame.params);
			return;
		}
		const p = typeof id === "number" ? this.pending.get(id) : undefined;
		if (!p || typeof id !== "number") return;
		this.pending.delete(id);
		clearTimeout(p.timer);
		const error = frame.error as
			| { message?: string; code?: unknown }
			| undefined;
		if (error)
			p.reject(
				new RpcError(
					error.message ?? "error",
					typeof error.code === "number" ? error.code : undefined,
				),
			);
		else p.resolve(frame.result);
	}

	request(method: string, params: unknown, ms = REQUEST_MS): Promise<unknown> {
		if (this.closed) return Promise.reject(new RpcError("process closed"));
		const id = this.next++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new RpcError(`${method} timed out`));
			}, ms);
			this.pending.set(id, { resolve, reject, timer });
			this.send({ method, id, params });
		});
	}

	notify(method: string, params?: unknown) {
		this.send(params === undefined ? { method } : { method, params });
	}

	close() {
		if (!this.closed) this.child.kill();
	}
}
