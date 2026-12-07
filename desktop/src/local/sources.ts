/**
 * The local sources this Mac has, checked on demand and kept between checks: the last good model
 * list survives a failed check, and a plan limit seen in a turn shows until it lifts.
 */
import type { Check, LocalSource, SourceKind } from "./source.ts";
import { record } from "./source.ts";

/** A check older than this is run again before a turn uses the source. */
const FRESH_MS = 60_000;

const names: Record<SourceKind, string> = {
	claude: "Claude Code",
	codex: "Codex",
};

export type Checker = (
	limitedUntil: string | undefined,
) => Promise<Check & { path?: string }>;

export class Sources {
	private records = new Map<SourceKind, LocalSource & { path?: string }>();
	private limits = new Map<SourceKind, string>();
	private running = new Map<
		SourceKind,
		Promise<LocalSource & { path?: string }>
	>();

	constructor(
		private readonly checkers: Record<SourceKind, Checker>,
		private readonly now: () => Date = () => new Date(),
	) {}

	/** Runs one check (joining one already running) and keeps its record. */
	refresh(kind: SourceKind): Promise<LocalSource & { path?: string }> {
		const running = this.running.get(kind);
		if (running) return running;
		const p = this.checkers[kind](this.limits.get(kind))
			.then(({ path, ...check }) => {
				const r = {
					...record(
						kind,
						names[kind],
						check,
						this.records.get(kind),
						this.now(),
					),
					...(path ? { path } : {}),
				};
				this.records.set(kind, r);
				return r;
			})
			.finally(() => this.running.delete(kind));
		this.running.set(kind, p);
		return p;
	}

	/** The record a turn uses: the kept one while fresh, else a new check. */
	async get(kind: SourceKind): Promise<LocalSource & { path?: string }> {
		const r = this.records.get(kind);
		if (r && this.now().getTime() - Date.parse(r.checkedAt) < FRESH_MS)
			return r;
		return this.refresh(kind);
	}

	/** What the page sees: every source's record, without where its binary lives. */
	async list(fresh: boolean): Promise<LocalSource[]> {
		const kinds = Object.keys(this.checkers) as SourceKind[];
		const all = await Promise.all(
			kinds.map((k) => (fresh ? this.refresh(k) : this.get(k))),
		);
		return all.map(({ path: _path, ...r }) => r);
	}

	limited(kind: SourceKind, until: string): void {
		this.limits.set(kind, until);
		this.records.delete(kind);
	}
}
