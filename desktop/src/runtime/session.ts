/**
 * The desktop app's own sign-in to the AI apps runtime: a bearer token the runtime's CLI issues
 * with only the scopes below, renewed before it runs out. It stays in the main process; the page
 * never sees it.
 */

/**
 * Read AI apps and manage them (install, sign in, on/off, add from the catalog), and nothing
 * else. Mandate's AI apps run with Mandate's tools only, and chat turns go through Mandate's own
 * runners, so this session never holds a scope that runs a shell, a terminal, a file change or a
 * turn (terminal:operate, orchestration:operate, filesystem:*, source-control:write…).
 */
export const sessionScopes = [
	"orchestration:read",
	"providers:manage",
] as const;

/** How long one token lives; it is renewed an hour before it runs out. */
export const sessionTtl = "12h";
const renewBeforeMs = 60 * 60 * 1000;

/** `t3 auth session issue`'s arguments; T3CODE_HOME in its environment picks the runtime. */
export function issueArgs(): string[] {
	return [
		"auth",
		"session",
		"issue",
		...sessionScopes.flatMap((scope) => ["--scope", scope]),
		"--ttl",
		sessionTtl,
		"--label",
		"Mandate desktop",
		"--json",
	];
}

export interface IssuedSession {
	token: string;
	expiresAt: number;
}

/** The token and its expiry from `--json` output; any log line before the JSON is skipped. */
export function parseIssued(stdout: string): IssuedSession {
	const start = stdout.indexOf("{");
	const end = stdout.lastIndexOf("}");
	let value: unknown;
	try {
		value = JSON.parse(stdout.slice(start, end + 1));
	} catch {
		value = undefined;
	}
	const { token, expiresAt } =
		typeof value === "object" && value !== null
			? (value as Record<string, unknown>)
			: {};
	const expires =
		typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.NaN;
	// never echo the output: it holds the token
	if (typeof token !== "string" || token === "" || Number.isNaN(expires))
		throw new Error("The AI apps runtime didn't issue a session.");
	return { token, expiresAt: expires };
}

/** Runs the runtime's CLI with these arguments and returns what it printed. */
export type RunCli = (args: string[]) => Promise<string>;

export class RuntimeSession {
	readonly #run: RunCli;
	readonly #now: () => number;
	#current: IssuedSession | undefined;
	#issuing: Promise<IssuedSession> | undefined;

	constructor(run: RunCli, now: () => number = Date.now) {
		this.#run = run;
		this.#now = now;
	}

	/** A token good for at least another hour, issuing a new one when needed. */
	async token(): Promise<string> {
		const current = this.#current;
		if (current && current.expiresAt - this.#now() > renewBeforeMs)
			return current.token;
		// callers at the same moment share one issue
		this.#issuing ??= this.#run(issueArgs())
			.then(parseIssued)
			.finally(() => {
				this.#issuing = undefined;
			});
		this.#current = await this.#issuing;
		return this.#current.token;
	}

	/** Forget the token, as when the runtime refuses it, so the next call issues a fresh one. */
	clear() {
		this.#current = undefined;
	}
}
