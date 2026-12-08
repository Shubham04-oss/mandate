import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	claudeSignIn,
	claudeSignOut,
	codexSignIn,
	codexSignOut,
	signInUrl,
} from "./sign-in.ts";

async function fake(name: string, body: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "fake-sign-in-"));
	const bin = join(dir, name);
	await writeFile(bin, body);
	await chmod(bin, 0o755);
	return bin;
}

const CLAUDE_HOSTS = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/;

describe("a sign-in link", () => {
	it("opens only a plain https page on the app's own domain", () => {
		const ok = "https://claude.ai/oauth/authorize?code=true";
		expect(signInUrl(ok, CLAUDE_HOSTS)).toBe(ok);
		expect(signInUrl("http://claude.ai/x", CLAUDE_HOSTS)).toBeUndefined();
		expect(
			signInUrl("https://claude.ai.evil.com/x", CLAUDE_HOSTS),
		).toBeUndefined();
		expect(signInUrl("https://u:p@claude.ai/x", CLAUDE_HOSTS)).toBeUndefined();
		expect(signInUrl("https://claude.ai/a b", CLAUDE_HOSTS)).toBeUndefined();
	});
});

/** A stand-in `claude auth login`: hands a link to $BROWSER, then exits as FAKE_EXIT says. */
const CLAUDE = (link: string) => `#!/bin/sh
if [ "$1 $2" = "auth logout" ]; then exit \${FAKE_EXIT:-0}; fi
"$BROWSER" '${link}'
sleep 0.3
exit \${FAKE_EXIT:-0}
`;

describe("Claude Code sign-in", () => {
	it("opens the link the CLI wanted to open and succeeds when it exits cleanly", async () => {
		const bin = await fake(
			"claude",
			CLAUDE("https://claude.ai/oauth/authorize?x=1"),
		);
		const opened: string[] = [];
		const r = await claudeSignIn(
			bin,
			async (u) => {
				opened.push(u);
			},
			new AbortController().signal,
		);
		expect(r).toEqual({ ok: true });
		expect(opened).toEqual(["https://claude.ai/oauth/authorize?x=1"]);
	});

	it("never opens a page on another domain", async () => {
		const bin = await fake("claude", CLAUDE("https://evil.example/login"));
		process.env.FAKE_EXIT = "1";
		const opened: string[] = [];
		const r = await claudeSignIn(
			bin,
			async (u) => {
				opened.push(u);
			},
			new AbortController().signal,
		);
		delete process.env.FAKE_EXIT;
		expect(opened).toEqual([]);
		expect(r.ok).toBe(false);
	});

	it("stops when cancelled", async () => {
		const bin = await fake("claude", "#!/bin/sh\nsleep 30\n");
		const abort = new AbortController();
		setTimeout(() => abort.abort(), 100);
		const r = await claudeSignIn(bin, async () => undefined, abort.signal);
		expect(r).toEqual({ ok: false, message: "Sign-in stopped." });
	});

	it("signs out with the CLI's own command", async () => {
		const bin = await fake("claude", CLAUDE("https://claude.ai/x"));
		expect(await claudeSignOut(bin)).toEqual({ ok: true });
	});
});

/** A stand-in `codex app-server` for sign-in and sign-out. */
const CODEX = `#!/usr/bin/env node
let buf = "";
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) { const f = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); handle(f); }
});
function handle(f) {
  if (f.id === undefined) return;
  if (f.method === "initialize") return send({ id: f.id, result: {} });
  if (f.method === "account/logout") return send({ id: f.id, result: {} });
  if (f.method === "account/login/start") {
    send({ id: f.id, result: { type: "chatgpt", loginId: "L1", authUrl: process.env.FAKE_URL } });
    setTimeout(() => send({ method: "account/login/completed", params: { loginId: "L1", success: true, error: null } }), 100);
    return;
  }
  send({ id: f.id, error: { code: -32601, message: "nope" } });
}
`;

describe("Codex sign-in", () => {
	it("opens ChatGPT's sign-in page and waits for Codex to finish", async () => {
		const bin = await fake("codex", CODEX);
		process.env.FAKE_URL = "https://auth.openai.com/oauth/authorize?x=1";
		const opened: string[] = [];
		const r = await codexSignIn(
			bin,
			async (u) => {
				opened.push(u);
			},
			new AbortController().signal,
		);
		expect(r).toEqual({ ok: true });
		expect(opened).toEqual(["https://auth.openai.com/oauth/authorize?x=1"]);
	});

	it("refuses a link off OpenAI's domains", async () => {
		const bin = await fake("codex", CODEX);
		process.env.FAKE_URL = "https://evil.example/x";
		const opened: string[] = [];
		const r = await codexSignIn(
			bin,
			async (u) => {
				opened.push(u);
			},
			new AbortController().signal,
		);
		expect(r.ok).toBe(false);
		expect(opened).toEqual([]);
	});

	it("signs out through the app-server", async () => {
		expect(await codexSignOut(await fake("codex", CODEX))).toEqual({
			ok: true,
		});
	});
});
