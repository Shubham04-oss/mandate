/**
 * The PATH a person's own Terminal has. A Mac app opened from Finder gets only
 * /usr/bin:/bin:/usr/sbin:/sbin, so `claude` or `codex` installed with npm, Homebrew or a version
 * manager is not found. Read once from the login shell, then `launchctl`, then the installers'
 * usual folders, and merged ahead of the inherited PATH.
 *
 * Ported from T3 Code's packages/shared/src/shell.ts (MIT, Copyright (c) 2026 T3 Tools Inc.; see
 * src/third_party/t3code/LICENSE), as plain async code.
 */
import { execFile } from "node:child_process";
import { delimiter } from "node:path";

const START = "__MANDATE_PATH_START__";
const END = "__MANDATE_PATH_END__";
const SHELL_MS = 5_000;

type Run = (file: string, args: string[]) => Promise<string>;

const run: Run = (file, args) =>
	new Promise((resolve) => {
		execFile(
			file,
			args,
			{
				encoding: "utf8",
				timeout: SHELL_MS,
				killSignal: "SIGKILL",
			},
			(_err, stdout) => resolve(typeof stdout === "string" ? stdout : ""),
			// a login shell must never wait on the Mac app's stdin
		).stdin?.end();
	});

/** The text between the markers the shell printed, so profile chatter is ignored. */
export function between(output: string): string | undefined {
	const s = output.indexOf(START);
	const e = output.indexOf(END, s + START.length);
	if (s < 0 || e < 0) return undefined;
	const v = output.slice(s + START.length, e).trim();
	return v || undefined;
}

/** Joins PATH values in order, dropping empty and repeated entries. */
export function merge(...paths: (string | undefined)[]): string {
	const out: string[] = [];
	for (const p of paths)
		for (const d of (p ?? "").split(delimiter)) {
			const t = d.trim();
			if (t && !out.includes(t)) out.push(t);
		}
	return out.join(delimiter);
}

export async function shellPath(
	env: NodeJS.ProcessEnv,
	exec: Run = run,
): Promise<string> {
	const shell = env.SHELL?.startsWith("/") ? env.SHELL : "/bin/zsh";
	const fromShell = between(
		await exec(shell, [
			"-ilc",
			`printf '%s' '${START}'; printenv PATH; printf '%s' '${END}'`,
		]),
	);
	const fromLaunchctl = fromShell
		? undefined
		: (await exec("/bin/launchctl", ["getenv", "PATH"])).trim() || undefined;
	const home = env.HOME;
	const usual = [
		"/opt/homebrew/bin",
		"/usr/local/bin",
		...(home ? [`${home}/.local/bin`] : []),
	].join(delimiter);
	return merge(fromShell ?? fromLaunchctl, env.PATH, usual);
}
