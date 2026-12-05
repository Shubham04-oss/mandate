import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	BETA_WARNING,
	BetaStore,
	isBeta,
	readState,
	refusal,
	shown,
} from "./beta.ts";
import type { LocalSource } from "./source.ts";
import { Sources } from "./sources.ts";

const ready = (kind: LocalSource["kind"]): LocalSource => ({
	kind,
	displayName: kind,
	status: "ready",
	installed: true,
	version: "1.6.0",
	auth: "signed_in",
	models: [],
	modelsRetained: false,
	checkedAt: "2026-12-05T12:00:00Z",
});

async function store() {
	const dir = await mkdtemp(join(tmpdir(), "mandate-beta-"));
	const file = join(dir, "local-sources.json");
	const s = new BetaStore(file);
	await s.load();
	return { s, file };
}

describe("the beta warning", () => {
	it("says exactly what Google may do", () => {
		expect(BETA_WARNING).toBe(
			"Google may suspend your Antigravity access for apps like this. Your Google account is not affected.",
		);
	});

	it("covers agy only", () => {
		expect(isBeta("agy")).toBe(true);
		expect(isBeta("claude")).toBe(false);
		expect(isBeta("codex")).toBe(false);
		expect(isBeta("../agy")).toBe(false);
	});
});

describe("the beta gate", () => {
	it("refuses agy turns until the warning is accepted, then allows them", async () => {
		const { s, file } = await store();
		expect(refusal("agy", s.state())).toEqual({
			ok: false,
			code: "beta_not_acknowledged",
			message: BETA_WARNING,
		});
		await s.acknowledge("agy");
		expect(refusal("agy", s.state())).toBeUndefined();
		expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
			acknowledged: ["agy"],
			disabled: [],
		});
		// kept across restarts
		const again = new BetaStore(file);
		await again.load();
		expect(refusal("agy", again.state())).toBeUndefined();
	});

	it("never gates Claude or Codex", () => {
		const none = readState(undefined);
		expect(refusal("claude", none)).toBeUndefined();
		expect(refusal("codex", none)).toBeUndefined();
	});

	it("refuses turns while switched off, and shows the source as disabled", async () => {
		const { s } = await store();
		await s.acknowledge("agy");
		await s.setEnabled("agy", false);
		expect(refusal("agy", s.state())).toMatchObject({
			code: "local_source_disabled",
		});
		expect(shown(ready("agy"), s.state())).toMatchObject({
			status: "disabled",
			beta: true,
			betaAcknowledged: true,
		});
		await s.setEnabled("agy", true);
		expect(refusal("agy", s.state())).toBeUndefined();
		expect(shown(ready("agy"), s.state()).status).toBe("ready");
	});

	it("marks beta records only", () => {
		const none = readState(undefined);
		expect(shown(ready("agy"), none)).toMatchObject({
			beta: true,
			betaAcknowledged: false,
		});
		expect(shown(ready("claude"), none)).toEqual(ready("claude"));
	});

	it("reads a damaged or foreign file as nothing accepted", async () => {
		const { file } = await store();
		await writeFile(file, "{not json");
		const s = new BetaStore(file);
		await s.load();
		expect(s.state()).toEqual({ acknowledged: [], disabled: [] });
		expect(
			readState({ acknowledged: ["claude", "agy", "agy", 3], disabled: "agy" }),
		).toEqual({ acknowledged: ["agy"], disabled: [] });
	});
});

describe("a switched-off source", () => {
	it("is never started, not even for a check", async () => {
		let checks = 0;
		const sources = new Sources(
			{
				claude: async () => ({
					installed: true,
					version: "2.1.3",
					minimumVersion: "2.0.43",
					auth: "signed_in",
				}),
				codex: async () => ({
					installed: false,
					minimumVersion: "0.136.0",
					auth: "unknown",
				}),
				agy: async () => {
					checks++;
					return { installed: true, minimumVersion: "1.5.5", auth: "unknown" };
				},
			},
			undefined,
			(kind) => kind === "agy",
		);
		const all = await sources.list(true);
		expect(checks).toBe(0);
		expect(all.find((r) => r.kind === "agy")).toMatchObject({
			displayName: "Antigravity",
			status: "disabled",
		});
	});
});
