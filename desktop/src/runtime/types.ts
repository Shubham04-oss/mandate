/**
 * What the web app's AI apps page sees as `window.mandateAgents`. The web app relies on these
 * shapes exactly, so change them only together with it.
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

/** An error whose message is written for the person, safe to show on the page. */
export class PlainError extends Error {}
