import { fallback } from "#/lib/errors.ts";

/**
 * The AI coding apps on this computer (Claude Code, Codex, Cursor, OpenCode and any agent added from
 * the catalog), as the Mac app reports them. The Mac app runs the engine and hands the page this
 * bridge; in a plain browser there is none.
 */
export type AgentStatus =
	| "ready"
	| "sign_in"
	| "not_installed"
	| "off"
	| "needs_update"
	| "limited"
	| "error"
	| "checking";

export interface Agent {
	id: string;
	name: string;
	driver: string;
	status: AgentStatus;
	version?: string;
	models: { id: string; label: string }[];
	message?: string;
	canInstall: boolean;
	canSignIn: boolean;
	builtIn: boolean;
	limitedUntil?: string;
	checkedAt: string;
}

export interface RuntimeState {
	state: "off" | "downloading" | "starting" | "ready" | "failed";
	/** How far the first download is, from 0 to 1. */
	progress?: number;
	message?: string;
}

export interface CatalogEntry {
	id: string;
	name: string;
	description?: string;
	added: boolean;
}

export type AgentsEvent =
	| { type: "runtime"; state: RuntimeState }
	| { type: "agents"; agents: Agent[] }
	| { type: "progress"; id: string; step: string; message: string };

export interface MandateAgents {
	runtime(): Promise<RuntimeState>;
	start(): Promise<RuntimeState>;
	list(fresh?: boolean): Promise<Agent[]>;
	setEnabled(id: string, enabled: boolean): Promise<void>;
	install(id: string): Promise<void>;
	signIn(id: string): Promise<void>;
	signOut(id: string): Promise<void>;
	search(query: string): Promise<CatalogEntry[]>;
	add(id: string): Promise<void>;
	remove(id: string): Promise<void>;
	onEvent(listener: (e: AgentsEvent) => void): () => void;
}

declare global {
	interface Window {
		/** Set by the Mac app's preload script; absent in a plain browser. */
		mandateAgents?: MandateAgents;
	}
}

/** The Mac app's bridge, or nothing in a plain browser (and while rendering on the server). */
export function aiAppsBridge(): MandateAgents | undefined {
	return typeof window === "undefined" ? undefined : window.mandateAgents;
}

/** The one control a row shows on its right: a switch, or the single step the app needs first. */
export type AgentControl =
	| "switch"
	| "install"
	| "sign_in"
	| "update"
	| "retry"
	| "check";

export function agentControl(agent: Agent): AgentControl | null {
	switch (agent.status) {
		case "ready":
		case "off":
		// still on; it comes back by itself once the limit resets
		case "limited":
			return "switch";
		// a step only the app itself can take: the person does it there, then has it looked at again
		case "not_installed":
			return agent.canInstall ? "install" : "check";
		case "sign_in":
			return agent.canSignIn ? "sign_in" : "check";
		// an update is installed over the old one; without the installer it still runs as it is
		case "needs_update":
			return agent.canInstall ? "update" : "switch";
		case "error":
			return "retry";
		case "checking":
			return null;
	}
}

export const controlLabel: Record<Exclude<AgentControl, "switch">, string> = {
	install: "Install",
	sign_in: "Sign in",
	update: "Update",
	retry: "Try again",
	check: "Check again",
};

/** How many models the status line names before it counts the rest. */
const MODELS_SHOWN = 3;

function modelList(models: Agent["models"]): string {
	const names = models.slice(0, MODELS_SHOWN).map((m) => m.label);
	const rest = models.length - names.length;
	return rest > 0 ? `${names.join(", ")} and ${rest} more` : names.join(", ");
}

/** When a limit lifts: the time today, or the day and time if it's later than that. */
export function backAt(iso: string, now = new Date()): string {
	const at = new Date(iso);
	const time = at.toLocaleTimeString([], {
		hour: "numeric",
		minute: "2-digit",
	});
	return at.toDateString() === now.toDateString()
		? time
		: `${at.toLocaleDateString([], { weekday: "short" })} ${time}`;
}

/** An app's state in one line of plain words, for under its name. */
export function statusLine(agent: Agent, now = new Date()): string {
	switch (agent.status) {
		case "ready":
			return agent.models.length
				? `Ready · ${modelList(agent.models)}`
				: "Ready";
		case "sign_in":
			return agent.canSignIn
				? "Sign in to use it"
				: `Sign in from ${agent.name} itself, then check again`;
		case "not_installed":
			return agent.canInstall
				? "Not installed"
				: "Not installed. Install it, then check again";
		case "off":
			return "Off";
		case "needs_update":
			return "Update available";
		case "limited":
			return agent.limitedUntil
				? `Limit reached, back at ${backAt(agent.limitedUntil, now)}`
				: "Limit reached";
		case "error":
			return agent.message || "Something went wrong";
		case "checking":
			return "Checking…";
	}
}

/** Whether the app is switched on, for its switch. */
export const agentOn = (agent: Agent) => agent.status !== "off";

const signedInStates: AgentStatus[] = ["ready", "limited", "needs_update"];

/** Whether Sign out means anything: the app signs in through the engine and is signed in now. */
export function signedIn(agent: Agent): boolean {
	return agent.canSignIn && signedInStates.includes(agent.status);
}

/** The engine getting ready, in one quiet line. The first run downloads it, once. */
export function runtimeLine(runtime: RuntimeState | null): string {
	if (runtime?.state === "ready") return "Looking for AI apps…";
	if (runtime?.state !== "downloading") return "Starting AI apps…";
	const line = "Setting up AI apps for the first time";
	return runtime.progress === undefined
		? `${line}…`
		: `${line} · ${Math.round(runtime.progress * 100)}%`;
}

const ipcPrefix = /^Error invoking remote method '[^']*': (?:\w*Error: )?/;

/**
 * A bridge call's failure in plain words. The Mac app passes the engine's own sentence, which
 * Electron wraps in its method name; that wrapper means nothing to a person.
 */
export function bridgeError(e: unknown): string {
	if (!(e instanceof Error)) return fallback;
	return e.message.replace(ipcPrefix, "").trim() || fallback;
}
