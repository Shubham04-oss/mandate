/**
 * The AI apps runtime's shapes (T3 Code's contracts, pinned with its version) turned into the
 * page's: which AI apps show, their status in plain words, and the settings changes behind each
 * action. Pure, so every rule is tested without the runtime. The runtime's own wording names it,
 * and its name must not reach the page, so messages here are Mandate's own.
 */
import type { Agent, AgentStatus, CatalogEntry } from "./types.ts";

/** One AI app as the runtime reports it (its `ServerProvider`), trimmed to what is read here. */
export interface RuntimeProvider {
	instanceId: string;
	driver: string;
	displayName?: string;
	enabled: boolean;
	installed: boolean;
	version: string | null;
	installedVersion?: string | null;
	status: "ready" | "warning" | "error" | "disabled";
	auth: { status: "authenticated" | "unauthenticated" | "unknown" };
	checkedAt: string;
	models: { slug: string; name: string }[];
	setup?: { canAuthenticate: boolean; canInstall: boolean };
	usageLimits?: { windows: { usedPercent: number; resetsAt?: string }[] };
	compatibilityAdvisory?: { status: string };
	updateState?: { status: string };
}

/** A saved AI app (its `ProviderInstanceConfig`); `config` is the driver's own and kept as is. */
export interface InstanceConfig {
	driver: string;
	enabled?: boolean;
	displayName?: string;
	config?: unknown;
	[key: string]: unknown;
}

export interface RuntimeConfig {
	providers: RuntimeProvider[];
	instances: Record<string, InstanceConfig>;
}

/** The driver of AI apps added from the ACP registry. */
export const registryDriver = "acpRegistry";

/**
 * The runtime's built-in drivers Mandate offers, with the name shown when the runtime gives none.
 * Others it knows (Antigravity, Kiro…) stay hidden until Mandate supports them.
 */
const builtInNames = new Map([
	["claudeAgent", "Claude Code"],
	["codex", "Codex"],
	["cursor", "Cursor"],
	["opencode", "OpenCode"],
]);

/** Ids the page may send: an AI app's or a registry agent's, short and plain. */
const safeId = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function isSafeId(value: unknown): value is string {
	return typeof value === "string" && safeId.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function providersFrom(value: unknown): RuntimeProvider[] {
	if (!Array.isArray(value)) return [];
	return value.filter(
		(p): p is RuntimeProvider =>
			isRecord(p) &&
			typeof p.instanceId === "string" &&
			typeof p.driver === "string" &&
			isRecord(p.auth) &&
			Array.isArray(p.models),
	);
}

function instancesFrom(settings: unknown): Record<string, InstanceConfig> {
	const instances = isRecord(settings) ? settings.providerInstances : undefined;
	if (!isRecord(instances)) return {};
	const result: Record<string, InstanceConfig> = {};
	for (const [id, instance] of Object.entries(instances))
		if (isRecord(instance) && typeof instance.driver === "string")
			result[id] = instance as InstanceConfig;
	return result;
}

/** The parts of `server.getConfig`'s reply read here. */
export function configFrom(value: unknown): RuntimeConfig {
	const config = isRecord(value) ? value : {};
	return {
		providers: providersFrom(config.providers),
		instances: instancesFrom(config.settings),
	};
}

/**
 * One event of `subscribeServerConfig`, applied: a snapshot replaces both parts, the others one
 * part each. Returns undefined for events that change nothing shown, so nothing is sent on.
 */
export function applyConfigEvent(
	config: RuntimeConfig | undefined,
	event: unknown,
): RuntimeConfig | undefined {
	if (!isRecord(event)) return undefined;
	const payload = isRecord(event.payload) ? event.payload : {};
	switch (event.type) {
		case "snapshot":
			return configFrom(event.config);
		case "providerStatuses":
			return (
				config && {
					...config,
					providers: providersFrom(payload.providers),
				}
			);
		case "settingsUpdated":
			return (
				config && {
					...config,
					instances: instancesFrom(payload.settings),
				}
			);
		default:
			return undefined;
	}
}

function isShown(provider: RuntimeProvider): boolean {
	return (
		builtInNames.has(provider.driver) || provider.driver === registryDriver
	);
}

/** The runtime's word for a status names the runtime, so the page gets these instead. */
const messages: Record<AgentStatus, string | undefined> = {
	ready: undefined,
	sign_in: "Sign in to use it.",
	not_installed: "Not installed on this Mac.",
	off: "Turned off.",
	needs_update: "Needs an update to work with Mandate.",
	limited: "Usage limit reached.",
	error: "Couldn't start it. Check that it works on its own, then check again.",
	checking: "Checking…",
};

/**
 * Plain words for where an AI app stands, most pressing first: off, then missing, then too old,
 * then signed out, then out of usage. A warning still runs, so it reads as ready.
 */
export function agentStatus(provider: RuntimeProvider): {
	status: AgentStatus;
	limitedUntil?: string;
} {
	if (!provider.enabled || provider.status === "disabled")
		return { status: "off" };
	if (!provider.installed) return { status: "not_installed" };
	const update = provider.updateState?.status;
	if (update === "queued" || update === "running")
		return { status: "checking" };
	const compatibility = provider.compatibilityAdvisory?.status;
	if (compatibility === "unsupported" || compatibility === "broken")
		return { status: "needs_update" };
	if (provider.auth.status === "unauthenticated") return { status: "sign_in" };
	const spent = (provider.usageLimits?.windows ?? []).filter(
		(w) => w.usedPercent >= 100,
	);
	if (spent.length > 0) {
		// usable again only once every spent window has reset
		const resets = spent.map((w) => w.resetsAt);
		const limitedUntil = resets.every((r) => typeof r === "string")
			? resets.sort().at(-1)
			: undefined;
		return limitedUntil
			? { status: "limited", limitedUntil }
			: { status: "limited" };
	}
	if (provider.status === "error") return { status: "error" };
	return { status: "ready" };
}

/**
 * Text from the runtime, shown only when it reads as plain words for a person; else the fallback.
 * It is dropped when it names the runtime, or carries an address, a command or a path in the
 * runtime's own settings ("Settings → Providers"), which point at screens and tools Mandate hasn't.
 */
export function scrub(
	text: string | null | undefined,
	fallback: string,
): string {
	if (!text || /\bT3\b|https?:\/\/|`|→/i.test(text)) return fallback;
	return text;
}

function agentName(provider: RuntimeProvider): string {
	// the runtime calls it "Claude"; Mandate names the app people install
	if (provider.driver === "claudeAgent") return "Claude Code";
	const fallback = builtInNames.get(provider.driver) ?? provider.instanceId;
	return scrub(provider.displayName, fallback);
}

export function toAgent(provider: RuntimeProvider): Agent {
	const { status, limitedUntil } = agentStatus(provider);
	const version = provider.installedVersion ?? provider.version;
	const message = messages[status];
	return {
		id: provider.instanceId,
		name: agentName(provider),
		driver: provider.driver,
		status,
		...(version ? { version } : {}),
		models: provider.models.map((m) => ({ id: m.slug, label: m.name })),
		...(message ? { message } : {}),
		canInstall: provider.setup?.canInstall ?? false,
		canSignIn: provider.setup?.canAuthenticate ?? false,
		builtIn: provider.driver !== registryDriver,
		...(limitedUntil ? { limitedUntil } : {}),
		checkedAt: provider.checkedAt,
	};
}

/** The AI apps the page lists: the supported built-ins and every added registry agent. */
export function toAgents(config: RuntimeConfig): Agent[] {
	return config.providers.filter(isShown).map(toAgent);
}

/** A shown AI app by id, or an error the page can show. */
export function shownProvider(
	config: RuntimeConfig,
	id: string,
): RuntimeProvider {
	const provider = config.providers.find(
		(p) => p.instanceId === id && isShown(p),
	);
	if (!provider) throw new Error("That AI app isn't available here.");
	return provider;
}

function registryAgentIdOf(instance: InstanceConfig): string | undefined {
	if (instance.driver !== registryDriver || !isRecord(instance.config))
		return undefined;
	const agentId = instance.config.agentId;
	return typeof agentId === "string" ? agentId : undefined;
}

interface RegistryAgent {
	id: string;
	name: string;
	description?: string;
}

/** `server.searchAcpRegistry`'s agents, each marked when it is already added. */
export function toCatalog(
	result: unknown,
	config: RuntimeConfig | undefined,
): CatalogEntry[] {
	const agents = isRecord(result) ? result.agents : undefined;
	if (!Array.isArray(agents)) return [];
	const added = new Set(
		Object.values(config?.instances ?? {}).map(registryAgentIdOf),
	);
	return agents
		.filter(
			(a): a is RegistryAgent =>
				isRecord(a) && isSafeId(a.id) && typeof a.name === "string",
		)
		.map((a) => ({
			id: a.id,
			name: a.name,
			...(typeof a.description === "string" && a.description
				? { description: a.description }
				: {}),
			added: added.has(a.id),
		}));
}

/** The settings change that turns an AI app on or off, keeping the rest of its saved settings. */
export function enableMutation(
	config: RuntimeConfig,
	provider: RuntimeProvider,
	enabled: boolean,
) {
	const instance = config.instances[provider.instanceId] ?? {
		driver: provider.driver,
	};
	return {
		operation: "upsert" as const,
		instanceId: provider.instanceId,
		instance: { ...instance, enabled },
	};
}

/** The id a registry agent is saved under: the runtime's own pattern for instance ids. */
export function registryInstanceId(agentId: string): string {
	return `${registryDriver}_${agentId.replace(/[^a-zA-Z0-9_-]/g, "-")}`.slice(
		0,
		64,
	);
}

/** The settings change that adds a registry agent, or undefined when it is already added. */
export function addMutation(
	config: RuntimeConfig,
	agent: { id: string; name: string },
) {
	const exists = Object.values(config.instances).some(
		(i) => registryAgentIdOf(i) === agent.id,
	);
	if (exists) return undefined;
	return {
		operation: "create" as const,
		instanceId: registryInstanceId(agent.id),
		instance: {
			driver: registryDriver,
			enabled: true,
			displayName: agent.name,
			config: { agentId: agent.id, distribution: "auto" },
		},
	};
}

/**
 * The settings change that removes an added registry agent, by its AI app id or its registry id.
 * Built-in AI apps are only turned off.
 */
export function removeMutation(config: RuntimeConfig, id: string) {
	const byInstance = config.instances[id];
	const instanceId =
		byInstance?.driver === registryDriver
			? id
			: Object.entries(config.instances).find(
					([, i]) => registryAgentIdOf(i) === id,
				)?.[0];
	if (!instanceId)
		throw new Error("Only AI apps added from the catalog can be removed.");
	return { operation: "remove" as const, instanceId };
}

/** One update of an install (`ProviderInstallState`), as the page's progress event. */
export function installProgress(state: unknown): {
	step: string;
	message: string;
	done: boolean;
} {
	const s = isRecord(state) ? state : {};
	const phase = typeof s.phase === "string" ? s.phase : "idle";
	const done = Number(s.downloadedBytes);
	const total = Number(s.totalBytes);
	const percent =
		total > 0 && done >= 0 ? ` ${Math.floor((done * 100) / total)}%` : "";
	switch (phase) {
		case "downloading":
			return { step: phase, message: `Downloading…${percent}`, done: false };
		case "extracting":
		case "verifying":
			return { step: phase, message: "Installing…", done: false };
		case "succeeded":
			return { step: phase, message: "Installed.", done: true };
		case "failed":
			return {
				step: phase,
				message: scrub(
					typeof s.message === "string" ? s.message : undefined,
					"Couldn't install it. Try again.",
				),
				done: true,
			};
		case "cancelled":
			return { step: phase, message: "Install cancelled.", done: true };
		default:
			return { step: phase, message: "Starting the install…", done: false };
	}
}

/** What to do with one update of a sign-in (`ProviderAuthState`). */
export interface AuthStep {
	step: string;
	message: string;
	/** A sign-in page to open in the default browser; only https is ever opened. */
	open?: string;
	/** The browser step needs the runtime's go-ahead before its page opens. */
	accept?: { flowId: string; interactionId: string };
	/** A step the page can't take (a terminal, typed keys): the flow is cancelled. */
	cancel?: string;
	done: boolean;
}

/** Only https sign-in pages are opened, so a page from the runtime can't start a local app. */
export function isOpenable(url: unknown): url is string {
	if (typeof url !== "string") return false;
	try {
		return new URL(url).protocol === "https:";
	} catch {
		return false;
	}
}

export function authStep(state: unknown): AuthStep {
	const s = isRecord(state) ? state : {};
	const phase = typeof s.phase === "string" ? s.phase : "idle";
	const flowId = typeof s.flowId === "string" ? s.flowId : undefined;
	const interaction = isRecord(s.interaction) ? s.interaction : undefined;
	const interactionId =
		typeof interaction?.id === "string" ? interaction.id : undefined;
	if (phase === "succeeded")
		return { step: phase, message: "Signed in.", done: true };
	if (phase === "failed")
		return {
			step: phase,
			message: scrub(
				typeof s.message === "string" ? s.message : undefined,
				"Sign-in didn't finish. Try again.",
			),
			done: true,
		};
	if (phase === "cancelled")
		return { step: phase, message: "Sign-in cancelled.", done: true };
	const url = interaction?.url ?? s.authorizationUrl;
	const open = isOpenable(url) ? url : undefined;
	switch (interaction?.type) {
		case "browser":
			return {
				step: "browser",
				message: "Finish signing in in your browser.",
				...(open ? { open } : {}),
				...(interaction.requiresConsent === true && flowId && interactionId
					? { accept: { flowId, interactionId } }
					: {}),
				done: false,
			};
		case "deviceCode":
			return {
				step: "device_code",
				message: `Enter the code ${String(interaction.userCode)} on the page that opened.`,
				...(open ? { open } : {}),
				done: false,
			};
		case "terminal":
		case "credentials":
			return {
				step: "unsupported",
				message:
					"This AI app signs in from its own app or Terminal. Sign in there, then check again.",
				...(flowId ? { cancel: flowId } : {}),
				done: true,
			};
		default:
			return {
				step: phase,
				message: open ? "Finish signing in in your browser." : "Signing in…",
				...(open ? { open } : {}),
				done: false,
			};
	}
}
