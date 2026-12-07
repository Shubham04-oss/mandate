import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	accessSync,
	constants,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	assetFor,
	downloadUrl,
	ensureRuntime,
	type RuntimeAsset,
	runtimeVersion,
} from "./install.ts";

const sha256 = (data: Buffer | string) =>
	createHash("sha256").update(data).digest("hex");

const scratch: string[] = [];
function tempDir(prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratch.push(dir);
	return dir;
}
afterAll(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

describe("the pinned runtime", () => {
	it("has a build for Apple silicon and the cloud test machines only", () => {
		expect(assetFor("darwin", "arm64")?.file).toBe(
			`t3-${runtimeVersion}-darwin-arm64.tar.gz`,
		);
		expect(assetFor("linux", "x64")?.file).toBe(
			`t3-${runtimeVersion}-linux-x64.tar.gz`,
		);
		expect(assetFor("darwin", "x64")).toBeUndefined();
		expect(assetFor("win32", "x64")).toBeUndefined();
		expect(assetFor("constructor", "")).toBeUndefined();
	});

	it("pins full SHA-256 hashes and downloads from the project's own releases", () => {
		for (const [platform, arch] of [
			["darwin", "arm64"],
			["linux", "x64"],
		]) {
			const asset = assetFor(platform, arch);
			expect(asset?.archiveSha256).toMatch(/^[0-9a-f]{64}$/);
			expect(asset?.binarySha256).toMatch(/^[0-9a-f]{64}$/);
			if (asset)
				expect(downloadUrl(asset)).toBe(
					`https://github.com/pingdotgg/t3code/releases/download/v${runtimeVersion}/${asset.file}`,
				);
		}
	});
});

/** A release-shaped archive: one top folder holding `t3`, as the real ones are. */
function makeRelease(script: string) {
	const work = tempDir("mandate-release-");
	const top = join(work, "src", "t3-test");
	mkdirSync(top, { recursive: true });
	writeFileSync(join(top, "t3"), script);
	writeFileSync(join(top, "README"), "runtime");
	const archive = join(work, "t3-test.tar.gz");
	const tar = spawnSync("tar", [
		"-czf",
		archive,
		"-C",
		join(work, "src"),
		"t3-test",
	]);
	if (tar.status !== 0) throw new Error("tar failed");
	const bytes = readFileSync(archive);
	const asset: RuntimeAsset = {
		file: "t3-test.tar.gz",
		archiveSha256: sha256(bytes),
		binarySha256: sha256(script),
	};
	return { bytes, asset };
}

function fakeFetch(bytes: Buffer) {
	let calls = 0;
	const fetchImpl = (async () => {
		calls += 1;
		return new Response(new Uint8Array(bytes), {
			headers: { "content-length": String(bytes.length) },
		});
	}) as unknown as typeof fetch;
	return { fetchImpl, calls: () => calls };
}

describe("installing the runtime", () => {
	it("checks the archive, unpacks it and marks the executable runnable", async () => {
		const home = tempDir("mandate-home-");
		const { bytes, asset } = makeRelease("#!/bin/sh\necho ok\n");
		const { fetchImpl } = fakeFetch(bytes);
		const progress: (number | undefined)[] = [];
		const binary = await ensureRuntime({
			home,
			asset,
			url: "https://example.invalid/t3.tar.gz",
			fetch: fetchImpl,
			onProgress: (p) => progress.push(p),
		});
		expect(binary).toBe(
			join(home, "runtime", "versions", runtimeVersion, "t3"),
		);
		expect(() => accessSync(binary, constants.X_OK)).not.toThrow();
		expect(readFileSync(join(binary, "..", "README"), "utf8")).toBe("runtime");
		expect(progress.at(-1)).toBe(1);
		// nothing half-done is left beside it
		expect(readdirSync(join(home, "runtime", "versions"))).toEqual([
			runtimeVersion,
		]);
	});

	it("reuses a checked install without downloading again", async () => {
		const home = tempDir("mandate-home-");
		const { bytes, asset } = makeRelease("#!/bin/sh\necho ok\n");
		const download = fakeFetch(bytes);
		const options = {
			home,
			asset,
			url: "https://x.invalid",
			fetch: download.fetchImpl,
		};
		await ensureRuntime(options);
		await ensureRuntime(options);
		expect(download.calls()).toBe(1);
	});

	it("installs again when the executable on disk was changed", async () => {
		const home = tempDir("mandate-home-");
		const { bytes, asset } = makeRelease("#!/bin/sh\necho ok\n");
		const download = fakeFetch(bytes);
		const options = {
			home,
			asset,
			url: "https://x.invalid",
			fetch: download.fetchImpl,
		};
		const binary = await ensureRuntime(options);
		writeFileSync(binary, "#!/bin/sh\necho tampered\n");
		await ensureRuntime(options);
		expect(download.calls()).toBe(2);
		expect(readFileSync(binary, "utf8")).toBe("#!/bin/sh\necho ok\n");
	});

	it("refuses an archive whose hash isn't the pinned one, and keeps nothing of it", async () => {
		const home = tempDir("mandate-home-");
		const { bytes, asset } = makeRelease("#!/bin/sh\necho ok\n");
		const { fetchImpl } = fakeFetch(bytes);
		await expect(
			ensureRuntime({
				home,
				asset: { ...asset, archiveSha256: "0".repeat(64) },
				url: "https://x.invalid",
				fetch: fetchImpl,
			}),
		).rejects.toThrow("didn't download correctly");
		expect(readdirSync(join(home, "runtime", "versions"))).toEqual([]);
	});

	it("refuses an archive whose executable isn't the pinned one", async () => {
		const home = tempDir("mandate-home-");
		const { bytes, asset } = makeRelease("#!/bin/sh\necho ok\n");
		const { fetchImpl } = fakeFetch(bytes);
		await expect(
			ensureRuntime({
				home,
				asset: { ...asset, binarySha256: "0".repeat(64) },
				url: "https://x.invalid",
				fetch: fetchImpl,
			}),
		).rejects.toThrow("didn't unpack correctly");
		expect(readdirSync(join(home, "runtime", "versions"))).toEqual([]);
	});

	it("fails plainly when the download does", async () => {
		const home = tempDir("mandate-home-");
		const { asset } = makeRelease("x");
		const fetchImpl = (async () =>
			new Response("nope", { status: 404 })) as unknown as typeof fetch;
		await expect(
			ensureRuntime({
				home,
				asset,
				url: "https://x.invalid",
				fetch: fetchImpl,
			}),
		).rejects.toThrow("HTTP 404");
	});
});
