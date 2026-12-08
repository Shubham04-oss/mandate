/**
 * The rules for `window.mandateAgents`'s messages, pure so they are tested without Electron: what
 * each call may carry. Who may call is `bridgeAllowed` (rules.ts), as for `localSources`.
 */
import { isSafeId, scrub } from "./catalog.ts";

/** The IPC channels; preload.cts repeats these names, and a test keeps the two in step. */
export const channels = {
	/** Is this page allowed the API? Asked once, synchronously, as the preload runs. */
	allowed: "mandate-agents:allowed",
	call: "mandate-agents:call",
	event: "mandate-agents:event",
} as const;

/** One validated call from the page. */
export type Call =
	| { method: "runtime" | "start" | "watch" }
	| { method: "list"; fresh: boolean }
	| { method: "setEnabled"; id: string; enabled: boolean }
	| {
			method: "install" | "signIn" | "signOut" | "add" | "remove";
			id: string;
	  }
	| { method: "search"; query: string };

/** The answer a call gets back; an error travels as words, never as an object. */
export type Reply =
	| { ok: true; value: unknown }
	| { ok: false; message: string };

/** The registry's own limit on a search's words. */
const maxQueryLength = 120;

/** A call the page may make, with arguments of the right kind; anything else is undefined. */
export function parseCall(method: unknown, args: unknown[]): Call | undefined {
	const [first, second] = args;
	switch (method) {
		case "runtime":
		case "start":
		case "watch":
			return args.length === 0 ? { method } : undefined;
		case "list":
			return args.length <= 1 &&
				(first === undefined || typeof first === "boolean")
				? { method, fresh: first === true }
				: undefined;
		case "setEnabled":
			return args.length === 2 && isSafeId(first) && typeof second === "boolean"
				? { method, id: first, enabled: second }
				: undefined;
		case "install":
		case "signIn":
		case "signOut":
		case "add":
		case "remove":
			return args.length === 1 && isSafeId(first)
				? { method, id: first }
				: undefined;
		case "search":
			return args.length === 1 &&
				typeof first === "string" &&
				first.length <= maxQueryLength
				? { method, query: first }
				: undefined;
		default:
			return undefined;
	}
}

/** An error as the page may show it. */
export function errorReply(error: unknown): Reply {
	return {
		ok: false,
		message: scrub(
			error instanceof Error ? error.message : undefined,
			"Something went wrong with AI apps. Try again.",
		),
	};
}
