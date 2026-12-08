/**
 * What the Mac app knows about an AI app installed on this Mac (a "local source"), as the page
 * sees it. Pure, so every rule is tested without Electron or the AI app.
 */

/** The AI apps a turn can run on. */
export type SourceKind = "claude" | "codex" | "agy";

/** The core's name for each source (`ModelSource` in core/src/assertion.rs). */
export const coreSource: Record<SourceKind, string> = {
	claude: "local_claude",
	codex: "local_codex",
	agy: "local_agy",
};

/** Why a source can't run a turn now. */
export type Unavailable =
	| "not_installed"
	| "too_old"
	| "signed_out"
	| "limit"
	| "check_failed";

/** Who the AI app is signed in as, as the app itself reports it; never a token or a key. */
export interface Account {
	email?: string;
	/** The plan in the app's own words ("max", "plus"), when it says. */
	plan?: string;
}

export interface Model {
	id: string;
	label: string;
}

/** One record per source, refreshed by a check that sends no prompt. */
export interface LocalSource {
	kind: SourceKind;
	displayName: string;
	status: "ready" | "warning" | "error" | "disabled";
	installed: boolean;
	version?: string;
	auth: "signed_in" | "signed_out" | "unknown";
	account?: Account;
	models: Model[];
	/** The last good model list, kept because this check could not read one. */
	modelsRetained: boolean;
	/** ISO time the plan limit lifts, while it is reached. */
	limitedUntil?: string;
	checkedAt: string;
	unavailableReason?: Unavailable;
	/** A beta source: the page warns before its first use (beta.ts). */
	beta?: true;
	/** Whether the person on this Mac has accepted the beta warning. */
	betaAcknowledged?: boolean;
}

/** What one check found, before it becomes a record. */
export interface Check {
	installed: boolean;
	version?: string;
	minimumVersion: string;
	auth: LocalSource["auth"];
	account?: Account;
	models?: Model[];
	limitedUntil?: string;
}

/** "2.1.3 (Claude Code)" → "2.1.3". */
export function parseVersion(output: string): string | undefined {
	return /\b(\d+\.\d+\.\d+)\b/.exec(output)?.[1];
}

/** Numeric compare of dotted versions: negative when a < b. */
export function compareVersions(a: string, b: string): number {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const d = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (d !== 0) return d;
	}
	return 0;
}

/** An account with only the fields that hold something, or none at all. */
export function account(
	email: string | null | undefined,
	plan: string | null | undefined,
): Account | undefined {
	const e = email?.trim();
	const p = plan?.trim();
	if (!e && !p) return undefined;
	return { ...(e ? { email: e } : {}), ...(p ? { plan: p } : {}) };
}

/** Folds a check into the source's record, keeping the previous models when none were read. */
export function record(
	kind: SourceKind,
	displayName: string,
	check: Check,
	previous: LocalSource | undefined,
	now: Date,
): LocalSource {
	const fresh =
		check.models && check.models.length > 0 ? check.models : undefined;
	const models = fresh ?? previous?.models ?? [];
	const limited =
		check.limitedUntil !== undefined &&
		Date.parse(check.limitedUntil) > now.getTime()
			? check.limitedUntil
			: undefined;
	const reason: Unavailable | undefined = !check.installed
		? "not_installed"
		: check.version === undefined ||
				compareVersions(check.version, check.minimumVersion) < 0
			? "too_old"
			: check.auth === "signed_out"
				? "signed_out"
				: limited
					? "limit"
					: check.auth === "unknown"
						? "check_failed"
						: undefined;
	return {
		kind,
		displayName,
		status: reason
			? reason === "not_installed"
				? "disabled"
				: "error"
			: fresh
				? "ready"
				: "warning",
		installed: check.installed,
		...(check.version ? { version: check.version } : {}),
		auth: check.auth,
		...(check.auth === "signed_in" && check.account
			? { account: check.account }
			: {}),
		models,
		modelsRetained: !fresh && models.length > 0,
		...(limited ? { limitedUntil: limited } : {}),
		checkedAt: now.toISOString(),
		...(reason ? { unavailableReason: reason } : {}),
	};
}

/** Why a turn went back to Mandate's model, in the core's words (`FallbackReason`). */
export type FallbackReason =
	| "not_installed"
	| "signed_out"
	| "no_first_token"
	| "limit"
	| "crashed";

/** The fallback reason for a source that can't run a turn at all. */
export function fallbackFor(reason: Unavailable): FallbackReason {
	switch (reason) {
		case "not_installed":
		case "too_old":
			return "not_installed";
		case "signed_out":
			return "signed_out";
		case "limit":
			return "limit";
		case "check_failed":
			return "crashed";
	}
}
