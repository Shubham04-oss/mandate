import { type ChildProcess, spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Runs against the production build (npm run build first), served by the Worker runtime.
const port = 4319;
const origin = `http://localhost:${port}`;
let preview: ChildProcess;

beforeAll(async () => {
	// Its own process group, so afterAll stops vite as well as npx and no stale server lingers.
	preview = spawn("npx", ["vite", "preview", "--port", String(port), "--strictPort"], {
		stdio: "ignore",
		detached: true,
	});
	for (let i = 0; i < 60; i++) {
		try {
			await fetch(origin);
			return;
		} catch {
			await new Promise((r) => setTimeout(r, 500));
		}
	}
	throw new Error("vite preview did not start");
}, 40_000);

afterAll(() => {
	if (preview?.pid) process.kill(-preview.pid, "SIGTERM");
});

describe("a server-rendered page", () => {
	it("carries the security headers, and its scripts carry the CSP's nonce", async () => {
		const res = await fetch(`${origin}/sign-in`, {
			headers: { Accept: "text/html" },
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("referrer-policy")).toBe(
			"strict-origin-when-cross-origin",
		);
		expect(res.headers.get("strict-transport-security")).toBe(
			"max-age=31536000",
		);

		const csp = res.headers.get("content-security-policy") ?? "";
		const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
		expect(nonce).toBeTruthy();
		expect(csp).toContain("frame-ancestors 'none'");

		const html = await res.text();
		const scripts = html.match(/<script\b[^>]*>/g) ?? [];
		expect(scripts.length).toBeGreaterThan(1);
		for (const tag of scripts) expect(tag).toContain(`nonce="${nonce}"`);
	});

	it("leaves static files with their security headers too (public/_headers)", async () => {
		const res = await fetch(`${origin}/favicon.svg`);
		expect(res.status).toBe(200);
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("referrer-policy")).toBe(
			"strict-origin-when-cross-origin",
		);
		expect(res.headers.get("strict-transport-security")).toBe(
			"max-age=31536000",
		);
	});

	it("uses a new nonce for each response", async () => {
		const nonceOf = async () =>
			/'nonce-([^']+)'/.exec(
				(await fetch(`${origin}/sign-in`, { headers: { Accept: "text/html" } }))
					.headers.get("content-security-policy") ?? "",
			)?.[1];
		expect(await nonceOf()).not.toBe(await nonceOf());
	});

	// CI builds without a key; a build with one forwards /ingest to PostHog instead.
	it.skipIf(process.env.VITE_POSTHOG_KEY)("has no /ingest when the build has no PostHog key", async () => {
		const res = await fetch(`${origin}/ingest/e/`, { method: "POST", body: "{}" });
		expect(res.status).toBe(404);
		expect(res.headers.get("set-cookie")).toBeNull();
	});
});

describe("caching", () => {
	const page = () =>
		fetch(`${origin}/sign-in`, { headers: { Accept: "text/html" } });
	const cacheControl = async (path: string) => {
		const res = await fetch(`${origin}${path}`);
		expect(res.status, path).toBe(200);
		return res.headers.get("cache-control");
	};

	it("revalidates every page, so a deploy shows at once, and keeps it out of shared caches", async () => {
		expect((await page()).headers.get("cache-control")).toBe("private, no-cache");
	});

	it("keeps the hashed build files for a year: scripts, styles, fonts and pictures", async () => {
		const files = readdirSync("dist/client/assets");
		for (const ext of [".js", ".css", ".woff2", ".webp"]) {
			const file = files.find((f) => f.endsWith(ext));
			expect(file, ext).toBeTruthy();
			expect(await cacheControl(`/assets/${file}`)).toBe(
				"public, max-age=31536000, immutable",
			);
		}
	});

	it("serves the page's own scripts and styles from the hashed files", async () => {
		const html = await (await page()).text();
		const local = [...html.matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css))"/g)].map(
			(m) => m[1],
		);
		expect(local.length).toBeGreaterThan(0);
		for (const path of local) expect(path).toMatch(/^\/assets\//);
	});

	it("checks the files at fixed addresses (icons, email logos) again after a day", async () => {
		for (const path of [
			"/favicon.svg",
			"/favicon.ico",
			"/apple-touch-icon.png",
			"/email/oryxa-mark-light.png",
		])
			expect(await cacheControl(path), path).toBe(
				"public, max-age=86400, stale-while-revalidate=604800",
			);
	});

	it("never keeps what /ingest relays", async () => {
		const res = await fetch(`${origin}/ingest/e/`, { method: "POST", body: "{}" });
		expect(res.headers.get("cache-control")).toBe("no-store");
	});
});
