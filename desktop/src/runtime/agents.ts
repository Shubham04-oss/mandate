/**
 * The AI apps behind `window.mandateAgents`: each action as the runtime's RPCs, the runtime started
 * on first use, and changes pushed to the page as events. Electron-free; bridge.ts wires it up.
 */
import {
	addMutation,
	applyConfigEvent,
	authStep,
	configFrom,
	enableMutation,
	installProgress,
	type RuntimeConfig,
	registryDriver,
	removeMutation,
	shownProvider,
	toAgent,
	toAgents,
	toCatalog,
} from "./catalog.ts";
import type { Running } from "./supervisor.ts";
import type {
	Agent,
	AgentsEvent,
	CatalogEntry,
	RuntimeState,
} from "./types.ts";

/** The RPC client's surface used here (rpc.ts). */
export interface Rpc {
	request<T = unknown>(tag: string, payload: unknown): Promise<T>;
	subscribe<T = unknown>(
		tag: string,
		payload: unknown,
		onValue: (value: T) => void,
		onEnd?: (error?: Error) => void,
	): () => void;
	close(): void;
}

/** The supervisor's surface used here (supervisor.ts). */
export interface RuntimeControl {
	state(): RuntimeState;
	start(): Promise<RuntimeState>;
	running(): Running | undefined;
	onState(listener: (state: RuntimeState) => void): () => void;
}

export interface AgentsDeps {
	runtime: RuntimeControl;
	/** A client for the running runtime, signed in with the desktop app's session. */
	connect(running: Running): Rpc;
	/** Opens a sign-in page in the default browser. */
	openExternal(url: string): void;
	emit(event: AgentsEvent): void;
	/** Asks the person on the Mac before code is downloaded and run; false means they said no. */
	confirm(question: { message: string; detail: string }): Promise<boolean>;
}

const searchLimit = 100;
const empty = {};

export class AgentsService {
	readonly #deps: AgentsDeps;
	#rpc: Rpc | undefined;
	#generation = 0;
	#config: RuntimeConfig | undefined;
	/** Registry agents' names from the last search, to name one when it is added. */
	readonly #names = new Map<string, string>();
	/** The install or sign-in each AI app is following, to stop it. */
	readonly #flows = new Map<string, () => void>();

	constructor(deps: AgentsDeps) {
		this.#deps = deps;
		deps.runtime.onState((state) => {
			deps.emit({ type: "runtime", state });
			if (state.state !== "ready") this.#disconnect();
			// a (re)started runtime: follow its AI apps again so the page stays current
			else void this.#client().catch(() => {});
		});
	}

	runtime(): RuntimeState {
		return this.#deps.runtime.state();
	}

	start(): Promise<RuntimeState> {
		return this.#deps.runtime.start();
	}

	async list(fresh = false): Promise<Agent[]> {
		const rpc = await this.#client();
		// checks every AI app again; the reply waits for it, and the config holds the result
		if (fresh)
			await rpc.request("server.refreshProviders", {
				fresh: true,
				omitProviders: true,
			});
		return toAgents(await this.#fetchConfig(rpc));
	}

	async setEnabled(id: string, enabled: boolean): Promise<void> {
		const rpc = await this.#client();
		const config = await this.#fetchConfig(rpc);
		const provider = shownProvider(config, id);
		await this.#mutate(rpc, enableMutation(config, provider, enabled));
	}

	async install(id: string): Promise<void> {
		const rpc = await this.#client();
		const provider = shownProvider(await this.#fetchConfig(rpc), id);
		if (!provider.setup?.canInstall)
			throw new Error(
				"This AI app can't be installed from Mandate. Install it on its own, then check again.",
			);
		const name = toAgent(provider).name;
		if (
			!(await this.#deps.confirm({
				message: `Install ${name} on this Mac?`,
				detail: `Mandate will download ${name} and run its installer.`,
			}))
		)
			throw new Error("Not installed.");
		const first = await rpc.request("provider.install.start", {
			instanceId: id,
		});
		const step = (state: unknown) => {
			const progress = installProgress(state);
			this.#progress(id, progress.step, progress.message);
			return progress.done;
		};
		if (step(first)) void this.#publish(rpc).catch(() => {});
		else this.#follow(id, rpc, "provider.install.subscribe", step);
	}

	async signIn(id: string): Promise<void> {
		const rpc = await this.#client();
		const provider = shownProvider(await this.#fetchConfig(rpc), id);
		if (!provider.setup?.canAuthenticate)
			throw new Error(
				"This AI app signs in from its own app or Terminal. Sign in there, then check again.",
			);
		const opened = new Set<string>();
		const step = (state: unknown) => this.#authStep(rpc, id, state, opened);
		// "server": the runtime takes the sign-in's callback itself, on this computer
		const first = await rpc.request("provider.auth.start", {
			instanceId: id,
			callbackMode: "server",
		});
		if (step(first)) void this.#publish(rpc).catch(() => {});
		else this.#follow(id, rpc, "provider.auth.subscribe", step);
	}

	async signOut(id: string): Promise<void> {
		const rpc = await this.#client();
		const provider = shownProvider(await this.#fetchConfig(rpc), id);
		await rpc.request(
			provider.driver === registryDriver
				? "server.logoutAcpRegistry"
				: "provider.auth.logout",
			{ instanceId: id },
		);
		await this.#publish(rpc);
	}

	async search(query: string): Promise<CatalogEntry[]> {
		const rpc = await this.#client();
		// the catalog is fetched from the internet; its own error names an address, so say it plainly
		const result = await rpc
			.request("server.searchAcpRegistry", {
				query: query.trim(),
				limit: searchLimit,
			})
			.catch(() => {
				throw new Error("Couldn't reach the AI app catalog. Try again.");
			});
		const entries = toCatalog(
			result,
			this.#config ?? (await this.#fetchConfig(rpc)),
		);
		for (const entry of entries) this.#names.set(entry.id, entry.name);
		return entries;
	}

	async add(id: string): Promise<void> {
		const rpc = await this.#client();
		const name = this.#names.get(id) ?? id;
		if (
			!(await this.#deps.confirm({
				message: `Add ${name} to this Mac?`,
				detail: `${name} comes from the AI app catalog, not from Mandate. Mandate will download it and run it when you use it.`,
			}))
		)
			throw new Error("Not added.");
		// downloads and checks the agent the way the registry says, before it is saved
		await rpc.request("server.prepareAcpRegistryAgent", { agentId: id });
		const mutation = addMutation(await this.#fetchConfig(rpc), {
			id,
			name: this.#names.get(id) ?? id,
		});
		if (mutation) await this.#mutate(rpc, mutation);
	}

	async remove(id: string): Promise<void> {
		const rpc = await this.#client();
		await this.#mutate(rpc, removeMutation(await this.#fetchConfig(rpc), id));
	}

	/** The client for the running runtime, starting it first if needed. */
	async #client(): Promise<Rpc> {
		let state = this.#deps.runtime.state();
		if (state.state !== "ready") state = await this.#deps.runtime.start();
		const running = this.#deps.runtime.running();
		if (state.state !== "ready" || !running)
			throw new Error(state.message ?? "AI apps aren't running. Try again.");
		if (!this.#rpc || running.generation !== this.#generation) {
			this.#disconnect();
			const rpc = this.#deps.connect(running);
			this.#rpc = rpc;
			this.#generation = running.generation;
			rpc.subscribe(
				"subscribeServerConfig",
				{ omitKeybindings: true },
				(event) => {
					const next = applyConfigEvent(this.#config, event);
					if (!next) return;
					this.#config = next;
					this.#deps.emit({ type: "agents", agents: toAgents(next) });
				},
			);
		}
		return this.#rpc;
	}

	#disconnect() {
		for (const stop of this.#flows.values()) stop();
		this.#flows.clear();
		this.#rpc?.close();
		this.#rpc = undefined;
	}

	async #fetchConfig(rpc: Rpc): Promise<RuntimeConfig> {
		this.#config = configFrom(await rpc.request("server.getConfig", empty));
		return this.#config;
	}

	async #publish(rpc: Rpc): Promise<void> {
		const config = await this.#fetchConfig(rpc);
		this.#deps.emit({ type: "agents", agents: toAgents(config) });
	}

	/** A change to one saved AI app alone; it needs only the session's providers:manage. */
	async #mutate(rpc: Rpc, providerInstanceMutation: unknown): Promise<void> {
		await rpc.request("server.updateSettings", {
			patch: {},
			providerInstanceMutation,
		});
		await this.#publish(rpc);
	}

	#progress(id: string, step: string, message: string) {
		this.#deps.emit({ type: "progress", id, step, message });
	}

	/** Follows an install or sign-in until `onState` says it is done, one per AI app. */
	#follow(
		id: string,
		rpc: Rpc,
		tag: string,
		onState: (state: unknown) => boolean,
	) {
		this.#flows.get(id)?.();
		let stop = () => {};
		const end = () => {
			stop();
			if (this.#flows.get(id) === end) this.#flows.delete(id);
		};
		this.#flows.set(id, end);
		stop = rpc.subscribe(tag, { instanceId: id }, (state) => {
			if (!onState(state)) return;
			end();
			void this.#publish(rpc).catch(() => {});
		});
	}

	/** One sign-in update: tell the page, open the browser once per page, cancel what can't go on. */
	#authStep(
		rpc: Rpc,
		id: string,
		state: unknown,
		opened: Set<string>,
	): boolean {
		const step = authStep(state);
		this.#progress(id, step.step, step.message);
		const url = step.open;
		if (url && !opened.has(url)) {
			opened.add(url);
			const accept = step.accept;
			if (accept)
				void rpc
					.request("provider.auth.respond", {
						instanceId: id,
						...accept,
						response: { type: "browser", action: "accept" },
					})
					.then(
						() => this.#deps.openExternal(url),
						() =>
							this.#progress(id, "failed", "Sign-in didn't start. Try again."),
					);
			else this.#deps.openExternal(url);
		}
		if (step.cancel)
			void rpc
				.request("provider.auth.cancel", {
					instanceId: id,
					flowId: step.cancel,
				})
				.catch(() => {});
		return step.done;
	}
}
