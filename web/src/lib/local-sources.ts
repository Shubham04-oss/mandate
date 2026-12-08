import { useEffect, useState, useSyncExternalStore } from "react";
import { shellFor } from "#/lib/desktop-shell.ts";
import { clock, formatTime, readPref } from "#/lib/preferences.ts";

/** The person's own AI apps on their Mac, as the Mac app's bridge reports them (desktop/src/preload.cts). */
export type SourceKind = "claude" | "codex" | "agy";

export type LocalSource = {
	kind: SourceKind;
	displayName: string;
	status: "ready" | "warning" | "error" | "disabled";
	installed: boolean;
	version?: string;
	auth: "signed_in" | "signed_out" | "unknown";
	models: { id: string; label: string }[];
	modelsRetained: boolean;
	limitedUntil?: string;
	checkedAt: string;
	unavailableReason?:
		| "not_installed"
		| "too_old"
		| "signed_out"
		| "limit"
		| "check_failed";
	beta?: true;
	betaAcknowledged?: boolean;
	account?: { email?: string; plan?: string };
};

export type TurnOutcome = "replied" | "failed" | "fell_back";

export type TurnResult =
	| { ok: true; conversation: string; outcome: TurnOutcome }
	| { ok: false; code: string; message: string };

export type LocalEvent =
	| { type: "started"; conversation: Record<string, unknown> }
	| { type: "text"; conversation: string; delta: string }
	| { type: "ended"; conversation: string; outcome: TurnOutcome };

type Done = Promise<{ ok: true } | { ok: false; message: string }>;

export type LocalSources = {
	list(fresh?: boolean): Promise<LocalSource[]>;
	runTurn(request: {
		source: SourceKind;
		message: string;
		conversation?: string;
		agent?: string;
		model?: string;
	}): Promise<TurnResult>;
	cancel(): Promise<void>;
	acknowledgeBeta(kind: "agy"): Promise<boolean>;
	setEnabled(kind: "agy", on: boolean): Promise<boolean>;
	onEvent(listener: (e: LocalEvent) => void): () => void;
	signIn(kind: "claude" | "codex"): Done;
	cancelSignIn(): Promise<void>;
	signOut(kind: SourceKind): Done;
};

/** The bridge, only inside the Mac app on Mandate's own page; undefined anywhere else. */
export function localSources(): LocalSources | undefined {
	if (typeof window === "undefined" || !shellFor(navigator.userAgent))
		return undefined;
	return (window as { mandateDesktop?: { localSources?: LocalSources } })
		.mandateDesktop?.localSources;
}

/** Whether a turn can go to this app now. */
export const usable = (s: LocalSource) =>
	s.installed &&
	!s.unavailableReason &&
	(s.status === "ready" || s.status === "warning");

/** Why an app can't take a turn, in a few plain words; nothing when it can. */
export function unavailableText(s: LocalSource): string | undefined {
	switch (s.unavailableReason) {
		case "not_installed":
			return "Not installed";
		case "too_old":
			return "Update needed";
		case "signed_out":
			return "Signed out";
		case "limit":
			return s.limitedUntil
				? `Limit reached until ${formatTime(s.limitedUntil, readPref(clock))}`
				: "Limit reached";
		case "check_failed":
			return "Couldn't check";
	}
	if (!s.installed) return "Not installed";
	if (s.status === "disabled") return "Turned off";
	if (s.status === "error") return "Couldn't check";
	return undefined;
}

/** The status dot's fill: the app's state, never a colour of its own. */
export const dotTone: Record<LocalSource["status"], string> = {
	ready: "bg-ok-solid",
	warning: "bg-gold-solid",
	error: "bg-danger-solid",
	disabled: "bg-faint-foreground",
};

/** The model a turn runs on: the first the app offers. */
export const modelOf = (s: LocalSource) => s.models[0];

/** Where a chat runs, kept on this device: Mandate's model, or one of the person's own apps. */
export const runOn = {
	key: "mandate.run-on",
	parse: (v: string | null): "mandate" | SourceKind =>
		v === "claude" || v === "codex" || v === "agy" ? v : "mandate",
	store: (v: "mandate" | SourceKind) => v,
};

// The latest list, shared by the picker, Settings and a send, so all read the same thing.
let latest: LocalSource[] = [];
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
	listeners.add(fn);
	return () => {
		listeners.delete(fn);
	};
};

/** Reads the list again (`fresh` asks each app again); a failed read keeps what's shown. */
export async function refreshSources(
	bridge: LocalSources,
	fresh = false,
): Promise<LocalSource[]> {
	try {
		latest = await bridge.list(fresh);
		for (const fn of listeners) fn();
	} catch {
		// the Mac app couldn't answer; the last list stands
	}
	return latest;
}

/** The app a send should go to now: the picked one, if it can take a turn. */
export function pickedSource():
	| { bridge: LocalSources; source: LocalSource }
	| undefined {
	const bridge = localSources();
	const kind = readPref(runOn);
	const source = latest.find((s) => s.kind === kind);
	return bridge && source && usable(source) ? { bridge, source } : undefined;
}

const RELIST_MS = 5 * 60_000;

/**
 * The bridge and the apps it lists, read again every five minutes while shown and the page is
 * visible, and when the window takes focus. No bridge (any browser but the Mac app): undefined.
 */
export function useLocalSources() {
	// read once mounted: the bridge lives only in the Mac app's window, never on the server
	const [bridge, setBridge] = useState<LocalSources>();
	useEffect(() => setBridge(localSources()), []);
	// whether the first read has answered, so an empty list isn't said before it has
	const [checked, setChecked] = useState(false);
	const sources = useSyncExternalStore(
		subscribe,
		() => latest,
		() => latest,
	);
	useEffect(() => {
		if (!bridge) return;
		void refreshSources(bridge).then(() => setChecked(true));
		const again = () => {
			if (!document.hidden) void refreshSources(bridge);
		};
		const t = setInterval(again, RELIST_MS);
		window.addEventListener("focus", again);
		return () => {
			clearInterval(t);
			window.removeEventListener("focus", again);
		};
	}, [bridge]);
	return { bridge, sources, checked };
}

const names: Record<string, string> = {
	local_claude: "Claude Code",
	local_codex: "Codex",
	local_agy: "Antigravity",
};

/** The app that wrote a reply, by the core's `source`; nothing for Mandate's own model. */
export const sourceName = (source: string | undefined) =>
	source ? names[source] : undefined;
