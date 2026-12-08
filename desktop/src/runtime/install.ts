/**
 * Puts the AI apps runtime (T3 Code's self-contained server, MIT) on disk: download the pinned
 * release archive, check its SHA-256, unpack it beside its final place and move it in whole.
 * Nothing here runs the executable; the supervisor runs it only once this has checked it.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
	chmod,
	mkdir,
	mkdtemp,
	open,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { PlainError } from "./types.ts";

/** The runtime this app is built and tested against; moving to another is a code change. */
export const runtimeVersion = "0.1.14";

export interface RuntimeAsset {
	/** The release archive's file name. */
	file: string;
	/** The archive's SHA-256, as the release's SHA256SUMS lists it. */
	archiveSha256: string;
	/** The `t3` executable's own SHA-256, to check a copy already on disk without the archive. */
	binarySha256: string;
}

// From https://github.com/pingdotgg/t3code/releases/download/v0.1.14/SHA256SUMS, each archive
// downloaded and hashed again, and the executable inside it hashed. There is no Intel Mac build.
const assets = new Map<string, RuntimeAsset>([
	[
		"darwin-arm64",
		{
			file: "t3-0.1.14-darwin-arm64.tar.gz",
			archiveSha256:
				"3c81a83ff430ab595097d573b78adeb4b2106b981bba0ea1f8d138af7c7260ab",
			binarySha256:
				"1c3445454ddaf458d98e83e91188b51f619456b0103ed6ed8c01b99f193309f5",
		},
	],
	[
		// for tests on cloud machines; the Mac app ships for Apple silicon
		"linux-x64",
		{
			file: "t3-0.1.14-linux-x64.tar.gz",
			archiveSha256:
				"fa7dac81fc43fe23a0fca9aff1dfbbd3aee1c34de8081a5c3055246153ced0d2",
			binarySha256:
				"33679b9f227862dcf52ca8f6987e5257c841f53db7f85379e23727f248dc0c95",
		},
	],
]);

/** The pinned archive for this computer, or undefined where the runtime has no build. */
export function assetFor(
	platform: string,
	arch: string,
): RuntimeAsset | undefined {
	return assets.get(`${platform}-${arch}`);
}

export function downloadUrl(asset: RuntimeAsset): string {
	return `https://github.com/pingdotgg/t3code/releases/download/v${runtimeVersion}/${asset.file}`;
}

export interface InstallOptions {
	/** The runtime's home (T3CODE_HOME); the executable goes under runtime/versions/<version>. */
	home: string;
	asset: RuntimeAsset;
	url: string;
	/** Called as the download goes, with the fraction done, or undefined when its size is unknown. */
	onProgress?: (fraction: number | undefined) => void;
	fetch?: typeof fetch;
}

/** Written once an unpacked runtime is checked; its size and time let later starts skip the hash. */
const markerName = ".mandate-verified";

interface Marker {
	sha256: string;
	size: number;
	mtimeMs: number;
}

/** The checked executable's path: the one on disk if it still matches, else a fresh install. */
export async function ensureRuntime(options: InstallOptions): Promise<string> {
	const dir = join(options.home, "runtime", "versions", runtimeVersion);
	const binary = join(dir, "t3");
	if (await isVerified(dir, binary, options.asset.binarySha256)) return binary;
	await install(dir, options);
	return binary;
}

export async function sha256File(file: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(file)) hash.update(chunk);
	return hash.digest("hex");
}

// Only a folder this code unpacked and marked is reused, so a half-copied or foreign one never runs.
async function isVerified(
	dir: string,
	binary: string,
	sha256: string,
): Promise<boolean> {
	const marker = await readMarker(dir);
	if (marker?.sha256 !== sha256) return false;
	const info = await stat(binary).catch(() => undefined);
	if (!info) return false;
	if (marker.size === info.size && marker.mtimeMs === info.mtimeMs) return true;
	if ((await sha256File(binary)) !== sha256) return false;
	await writeMarker(dir, sha256, binary);
	return true;
}

async function readMarker(dir: string): Promise<Marker | undefined> {
	try {
		const value: unknown = JSON.parse(
			await readFile(join(dir, markerName), "utf8"),
		);
		if (typeof value !== "object" || value === null) return undefined;
		const { sha256, size, mtimeMs } = value as Record<string, unknown>;
		if (
			typeof sha256 !== "string" ||
			typeof size !== "number" ||
			typeof mtimeMs !== "number"
		)
			return undefined;
		return { sha256, size, mtimeMs };
	} catch {
		return undefined;
	}
}

async function writeMarker(dir: string, sha256: string, binary: string) {
	const { size, mtimeMs } = await stat(binary);
	const marker: Marker = { sha256, size, mtimeMs };
	await writeFile(join(dir, markerName), JSON.stringify(marker));
}

async function install(dir: string, options: InstallOptions) {
	await mkdir(dirname(dir), { recursive: true });
	// unpacked beside its final place, so the move into place is one rename on the same disk
	const staging = await mkdtemp(`${dir}.staging-`);
	try {
		const archive = join(staging, options.asset.file);
		const sha256 = await download(
			options.url,
			archive,
			options.fetch ?? fetch,
			options.onProgress,
		);
		if (sha256 !== options.asset.archiveSha256)
			throw new PlainError(
				"The AI apps runtime didn't download correctly. Try again.",
			);
		const unpacked = join(staging, "runtime");
		await mkdir(unpacked);
		await untar(archive, unpacked);
		await rm(archive);
		const binary = join(unpacked, "t3");
		if ((await sha256File(binary)) !== options.asset.binarySha256)
			throw new PlainError(
				"The AI apps runtime didn't unpack correctly. Try again.",
			);
		await chmod(binary, 0o755);
		await writeMarker(unpacked, options.asset.binarySha256, binary);
		await rm(dir, { recursive: true, force: true });
		await rename(unpacked, dir);
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

async function download(
	url: string,
	file: string,
	fetchImpl: typeof fetch,
	onProgress: InstallOptions["onProgress"],
): Promise<string> {
	const response = await fetchImpl(url);
	if (!response.ok || !response.body)
		throw new PlainError(
			`Couldn't download the AI apps runtime (HTTP ${response.status}).`,
		);
	const total = Number(response.headers.get("content-length")) || 0;
	const hash = createHash("sha256");
	const out = await open(file, "w");
	const reader = response.body.getReader();
	let received = 0;
	let shown = -1;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			hash.update(value);
			await out.write(value);
			received += value.byteLength;
			// once per percent (or megabyte, size unknown), not per chunk: each one reaches the page
			const step = total
				? Math.floor((received * 100) / total)
				: Math.floor(received / 1_048_576);
			if (step !== shown) {
				shown = step;
				onProgress?.(total ? Math.min(received / total, 1) : undefined);
			}
		}
	} finally {
		await out.close();
	}
	return hash.digest("hex");
}

function untar(archive: string, into: string): Promise<void> {
	// the system's own tar, by path, so nothing earlier on PATH stands in for it
	const tar = process.platform === "darwin" ? "/usr/bin/tar" : "tar";
	return new Promise((resolve, reject) => {
		const child = spawn(
			tar,
			["-xzf", archive, "-C", into, "--strip-components=1"],
			{ stdio: "ignore" },
		);
		child.on("error", reject);
		child.on("exit", (code) =>
			code === 0
				? resolve()
				: reject(new Error("Couldn't unpack the AI apps runtime.")),
		);
	});
}
