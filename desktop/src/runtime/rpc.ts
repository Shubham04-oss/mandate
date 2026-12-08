/**
 * A small client for the AI apps runtime's WebSocket RPC (Effect RPC, JSON frames), written here
 * rather than taken from the runtime's own client. One socket carries requests and streams; a
 * lost socket fails what was in flight, and streams carry on over a new one with a fresh ticket.
 *
 * Frames, from the runtime's protocol:
 *   out: {"_tag":"Request","id","tag","payload","headers":[]}, {"_tag":"Ack","requestId"} after
 *        each stream chunk (the server waits for it), {"_tag":"Interrupt","requestId"}, {"_tag":"Ping"}
 *   in:  {"_tag":"Chunk","requestId","values":[…]}, {"_tag":"Exit","requestId","exit":{"_tag":
 *        "Success","value"} | {"_tag":"Failure","cause":[…]}}, {"_tag":"Defect"}, {"_tag":"Pong"}
 */

/** The parts of a WebSocket used here; Node's global WebSocket fits. */
export interface SocketLike {
	send(data: string): void;
	close(): void;
	onopen: ((event: unknown) => void) | null;
	onmessage: ((event: { data: unknown }) => void) | null;
	onclose: ((event: unknown) => void) | null;
	onerror: ((event: unknown) => void) | null;
}

export type SocketFactory = (url: string) => SocketLike;

export interface RpcOptions {
	/** The runtime's loopback address, http://127.0.0.1:<port>. */
	base: string;
	/** A bearer token for the runtime; asked again for every new socket. */
	token: () => Promise<string>;
	fetch?: typeof fetch;
	socket?: SocketFactory;
	sleep?: (ms: number) => Promise<void>;
	/** How long a request may wait for its answer. */
	timeoutMs?: number;
	/** Called when the runtime refuses the token, so the next socket asks for a fresh one. */
	onRefused?: () => void;
}

/** The runtime's protocol version that this client speaks. */
const orchestrationProtocol = 2;
const pingEveryMs = 20_000;
const reconnectDelays = [500, 1_000, 2_000, 5_000, 10_000];

export class RpcError extends Error {}

interface Pending {
	resolve(value: unknown): void;
	reject(error: Error): void;
	timer: ReturnType<typeof setTimeout>;
}

interface Stream {
	tag: string;
	payload: unknown;
	onValue(value: unknown): void;
	onEnd(error?: Error): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The error an RPC's failed exit carries, in its own words when it has them. */
export function exitError(exit: unknown): RpcError {
	const cause = isRecord(exit) && Array.isArray(exit.cause) ? exit.cause : [];
	for (const part of cause) {
		if (!isRecord(part)) continue;
		if (part._tag === "Fail" && isRecord(part.error)) {
			const e = part.error;
			for (const key of ["message", "detail", "reason"]) {
				const text = e[key];
				if (typeof text === "string" && text !== "") return new RpcError(text);
			}
			return new RpcError(
				typeof e._tag === "string" ? e._tag : "The request failed.",
			);
		}
		if (part._tag === "Interrupt")
			return new RpcError("The request was stopped.");
	}
	return new RpcError("The AI apps runtime hit an error.");
}

const defaultSocket: SocketFactory = (url) => {
	const Socket = (
		globalThis as unknown as { WebSocket: new (url: string) => SocketLike }
	).WebSocket;
	return new Socket(url);
};

export class RpcClient {
	readonly #base: string;
	readonly #token: () => Promise<string>;
	readonly #fetch: typeof fetch;
	readonly #socketFactory: SocketFactory;
	readonly #sleep: (ms: number) => Promise<void>;
	readonly #timeoutMs: number;
	readonly #onRefused: () => void;
	readonly #pending = new Map<string, Pending>();
	#streams = new Map<string, Stream>();
	#socket: SocketLike | undefined;
	#opening: Promise<SocketLike> | undefined;
	#ping: ReturnType<typeof setInterval> | undefined;
	#nextId = 1;
	#closed = false;
	#reconnecting = false;

	constructor(options: RpcOptions) {
		this.#base = options.base;
		this.#token = options.token;
		this.#fetch = options.fetch ?? fetch;
		this.#socketFactory = options.socket ?? defaultSocket;
		this.#sleep =
			options.sleep ??
			((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
		this.#timeoutMs = options.timeoutMs ?? 120_000;
		this.#onRefused = options.onRefused ?? (() => {});
	}

	/** One request and its one answer. */
	async request<T = unknown>(tag: string, payload: unknown): Promise<T> {
		const socket = await this.#open();
		const id = this.#id();
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new RpcError("The AI apps runtime didn't answer in time."));
			}, this.#timeoutMs);
			this.#pending.set(id, {
				resolve: (value) => resolve(value as T),
				reject,
				timer,
			});
			this.#send(socket, { _tag: "Request", id, tag, payload, headers: [] });
		});
	}

	/**
	 * A stream: `onValue` for each value, `onEnd` once it ends (with the error, if it failed).
	 * Returns a function that stops it.
	 */
	subscribe<T = unknown>(
		tag: string,
		payload: unknown,
		onValue: (value: T) => void,
		onEnd: (error?: Error) => void = () => {},
	): () => void {
		const stream: Stream = {
			tag,
			payload,
			onValue: (value) => onValue(value as T),
			onEnd,
		};
		let id = this.#id();
		this.#streams.set(id, stream);
		void this.#open().then(
			(socket) => this.#startStream(socket, id, stream),
			() => this.#reconnect(),
		);
		return () => {
			// the stream may have moved to a new id over a new socket
			for (const [key, s] of this.#streams) if (s === stream) id = key;
			if (!this.#streams.delete(id)) return;
			if (this.#socket)
				this.#send(this.#socket, { _tag: "Interrupt", requestId: id });
		};
	}

	/** Closes the socket for good; whatever is in flight fails. */
	close() {
		this.#closed = true;
		const socket = this.#socket;
		this.#dropSocket(new RpcError("The AI apps runtime closed."));
		for (const stream of this.#streams.values()) stream.onEnd();
		this.#streams.clear();
		socket?.close();
	}

	#id(): string {
		return String(this.#nextId++);
	}

	#send(socket: SocketLike, message: Record<string, unknown>) {
		try {
			socket.send(JSON.stringify(message));
		} catch {
			// a socket that just closed: its close handler fails what waited on it
		}
	}

	#startStream(socket: SocketLike, id: string, stream: Stream) {
		if (this.#streams.get(id) !== stream) return;
		this.#send(socket, {
			_tag: "Request",
			id,
			tag: stream.tag,
			payload: stream.payload,
			headers: [],
		});
	}

	#open(): Promise<SocketLike> {
		if (this.#closed)
			return Promise.reject(new RpcError("The AI apps runtime closed."));
		if (this.#socket) return Promise.resolve(this.#socket);
		this.#opening ??= this.#connect().finally(() => {
			this.#opening = undefined;
		});
		return this.#opening;
	}

	async #connect(): Promise<SocketLike> {
		const token = await this.#token();
		const response = await this.#fetch(
			`${this.#base}/api/auth/websocket-ticket`,
			{ method: "POST", headers: { authorization: `Bearer ${token}` } },
		);
		if (response.status === 401) this.#onRefused();
		if (!response.ok)
			throw new RpcError(
				`The AI apps runtime refused the connection (HTTP ${response.status}).`,
			);
		const body: unknown = await response.json();
		const ticket = isRecord(body) ? body.ticket : undefined;
		if (typeof ticket !== "string" || ticket === "")
			throw new RpcError("The AI apps runtime gave no connection ticket.");
		const url = `${this.#base.replace(/^http/, "ws")}/ws?orchestrationProtocol=${orchestrationProtocol}&wsTicket=${encodeURIComponent(ticket)}`;
		const socket = this.#socketFactory(url);
		await new Promise<void>((resolve, reject) => {
			socket.onopen = () => resolve();
			socket.onerror = () =>
				reject(new RpcError("Couldn't connect to the AI apps runtime."));
			socket.onclose = () =>
				reject(new RpcError("Couldn't connect to the AI apps runtime."));
		});
		if (this.#closed) {
			socket.close();
			throw new RpcError("The AI apps runtime closed.");
		}
		socket.onmessage = (event) => this.#receive(String(event.data));
		socket.onerror = null;
		socket.onclose = () => this.#lost(socket);
		this.#socket = socket;
		this.#ping = setInterval(
			() => this.#send(socket, { _tag: "Ping" }),
			pingEveryMs,
		);
		this.#ping.unref?.();
		return socket;
	}

	#receive(text: string) {
		let decoded: unknown;
		try {
			decoded = JSON.parse(text);
		} catch {
			return;
		}
		for (const message of Array.isArray(decoded) ? decoded : [decoded])
			if (isRecord(message)) this.#handle(message);
	}

	#handle(message: Record<string, unknown>) {
		const id =
			typeof message.requestId === "string" ||
			typeof message.requestId === "number"
				? String(message.requestId)
				: undefined;
		switch (message._tag) {
			case "Chunk": {
				const stream = id === undefined ? undefined : this.#streams.get(id);
				if (!stream || id === undefined) return;
				if (Array.isArray(message.values))
					for (const value of message.values) stream.onValue(value);
				// the server sends the next chunk only after this
				if (this.#socket)
					this.#send(this.#socket, { _tag: "Ack", requestId: id });
				return;
			}
			case "Exit": {
				if (id === undefined) return;
				const exit = isRecord(message.exit) ? message.exit : {};
				const ok = exit._tag === "Success";
				const pending = this.#pending.get(id);
				if (pending) {
					this.#pending.delete(id);
					clearTimeout(pending.timer);
					if (ok) pending.resolve(exit.value);
					else pending.reject(exitError(exit));
				}
				const stream = this.#streams.get(id);
				if (stream) {
					this.#streams.delete(id);
					stream.onEnd(ok ? undefined : exitError(exit));
				}
				return;
			}
			case "Defect":
			case "ClientProtocolError": {
				const ids = Array.isArray(message.requestIds)
					? message.requestIds.map(String)
					: [...this.#pending.keys(), ...this.#streams.keys()];
				const error = new RpcError("The AI apps runtime hit an error.");
				for (const key of ids) {
					const pending = this.#pending.get(key);
					if (pending) {
						this.#pending.delete(key);
						clearTimeout(pending.timer);
						pending.reject(error);
					}
					const stream = this.#streams.get(key);
					if (stream) {
						this.#streams.delete(key);
						stream.onEnd(error);
					}
				}
				return;
			}
			default:
				return;
		}
	}

	#dropSocket(error: Error) {
		this.#socket = undefined;
		clearInterval(this.#ping);
		this.#ping = undefined;
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.#pending.clear();
	}

	#lost(socket: SocketLike) {
		if (socket !== this.#socket) return;
		this.#dropSocket(
			new RpcError("Lost the connection to the AI apps runtime."),
		);
		void this.#reconnect();
	}

	/** Reopens a socket for the streams still wanted, each under a new request id. */
	async #reconnect() {
		if (this.#reconnecting) return;
		this.#reconnecting = true;
		try {
			for (
				let attempt = 0;
				!this.#closed && this.#streams.size > 0;
				attempt++
			) {
				await this.#sleep(
					reconnectDelays[Math.min(attempt, reconnectDelays.length - 1)],
				);
				if (this.#closed || this.#streams.size === 0) return;
				let socket: SocketLike;
				try {
					socket = await this.#open();
				} catch {
					continue;
				}
				const streams = [...this.#streams.values()];
				this.#streams = new Map();
				for (const stream of streams) {
					const id = this.#id();
					this.#streams.set(id, stream);
					this.#startStream(socket, id, stream);
				}
				return;
			}
		} finally {
			this.#reconnecting = false;
		}
	}
}
