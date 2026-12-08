import { describe, expect, it } from "vitest";
import { between, merge, shellPath } from "./shell-path.ts";

describe("the Terminal's PATH", () => {
	it("reads only what the shell printed between the markers", () => {
		expect(
			between(
				"Welcome back!\n__MANDATE_PATH_START__/a:/b\n__MANDATE_PATH_END__",
			),
		).toBe("/a:/b");
		expect(between("no markers")).toBeUndefined();
	});

	it("merges in order without repeats or blanks", () => {
		expect(merge("/a:/b", "/b::/c", undefined)).toBe("/a:/b:/c");
	});

	it("puts the login shell's PATH first, then the app's, then the usual folders", async () => {
		const calls: string[] = [];
		const p = await shellPath(
			{ SHELL: "/bin/zsh", HOME: "/Users/ann", PATH: "/usr/bin:/bin" },
			async (file) => {
				calls.push(file);
				return "__MANDATE_PATH_START__/Users/ann/.nvm/bin:/usr/bin__MANDATE_PATH_END__";
			},
		);
		expect(p).toBe(
			"/Users/ann/.nvm/bin:/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin:/Users/ann/.local/bin",
		);
		expect(calls).toEqual(["/bin/zsh"]);
	});

	it("asks launchctl when the shell says nothing", async () => {
		const p = await shellPath({ HOME: "/h", PATH: "/usr/bin" }, async (file) =>
			file === "/bin/launchctl" ? "/l/bin\n" : "",
		);
		expect(p.split(":").slice(0, 2)).toEqual(["/l/bin", "/usr/bin"]);
	});
});
