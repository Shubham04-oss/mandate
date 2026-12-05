/**
 * Beta local sources (Antigravity): a warning the person accepts before the first turn, and an
 * off switch, kept per Mac in a small JSON file the bridge alone writes. Pure apart from
 * BetaStore's file, so every rule is tested without Electron.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { LocalSource, SourceKind } from "./source.ts";

/** Shown before a beta source's first use; the person must accept it. */
export const BETA_WARNING =
	"Google may suspend your Antigravity access for apps like this. Your Google account is not affected.";

const BETA = new Set<SourceKind>(["agy"]);

export function isBeta(kind: unknown): kind is SourceKind {
	return typeof kind === "string" && BETA.has(kind as SourceKind);
}

export interface BetaState {
	acknowledged: SourceKind[];
	disabled: SourceKind[];
}

/** The saved state, keeping only beta kinds; anything unreadable counts as nothing accepted. */
export function readState(raw: unknown): BetaState {
	const r =
		typeof raw === "object" && raw !== null
			? (raw as Record<string, unknown>)
			: {};
	const kinds = (v: unknown) =>
		Array.isArray(v) ? [...new Set(v.filter(isBeta))] : [];
	return { acknowledged: kinds(r.acknowledged), disabled: kinds(r.disabled) };
}

/** A record as the page sees it: beta sources say so, and one switched off is "disabled". */
export function shown(r: LocalSource, s: BetaState): LocalSource {
	if (!isBeta(r.kind)) return r;
	const out: LocalSource = {
		...r,
		beta: true,
		betaAcknowledged: s.acknowledged.includes(r.kind),
	};
	if (!s.disabled.includes(r.kind)) return out;
	const { unavailableReason: _reason, ...off } = out;
	return { ...off, status: "disabled" };
}

/** Why the bridge refuses a turn on this source, if it does. */
export function refusal(
	kind: SourceKind,
	s: BetaState,
): { ok: false; code: string; message: string } | undefined {
	if (!isBeta(kind)) return undefined;
	if (s.disabled.includes(kind))
		return {
			ok: false,
			code: "local_source_disabled",
			message: "This AI app is switched off on this Mac.",
		};
	if (!s.acknowledged.includes(kind))
		return {
			ok: false,
			code: "beta_not_acknowledged",
			message: BETA_WARNING,
		};
	return undefined;
}

export function acknowledge(s: BetaState, kind: SourceKind): BetaState {
	return s.acknowledged.includes(kind)
		? s
		: { ...s, acknowledged: [...s.acknowledged, kind] };
}

export function setEnabled(
	s: BetaState,
	kind: SourceKind,
	on: boolean,
): BetaState {
	const rest = s.disabled.filter((k) => k !== kind);
	return { ...s, disabled: on ? rest : [...rest, kind] };
}

/** The state in one JSON file (in the app's userData folder); writes replace it whole. */
export class BetaStore {
	private current: BetaState = { acknowledged: [], disabled: [] };

	constructor(private readonly file: string) {}

	async load(): Promise<void> {
		const text = await readFile(this.file, "utf8").catch(() => "");
		try {
			this.current = readState(JSON.parse(text));
		} catch {
			this.current = readState(undefined);
		}
	}

	state(): BetaState {
		return this.current;
	}

	async acknowledge(kind: SourceKind): Promise<void> {
		await this.save(acknowledge(this.current, kind));
	}

	async setEnabled(kind: SourceKind, on: boolean): Promise<void> {
		await this.save(setEnabled(this.current, kind, on));
	}

	private async save(next: BetaState): Promise<void> {
		await mkdir(dirname(this.file), { recursive: true });
		const tmp = `${this.file}.tmp`;
		await writeFile(tmp, `${JSON.stringify(next)}\n`, { mode: 0o600 });
		await rename(tmp, this.file);
		this.current = next;
	}
}
