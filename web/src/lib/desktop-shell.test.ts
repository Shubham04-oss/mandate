import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopShellScript, shellFor } from "./desktop-shell.ts";

const safari =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15";
const macApp =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Electron/45.6.1 Safari/537.36 MandateDesktop/0.1.0";
const windowsApp = macApp.replace(
	"Macintosh; Intel Mac OS X 10_15_7",
	"Windows NT 10.0; Win64; x64",
);

// Runs the inline script against a stand-in <html> and returns what it set.
function run(userAgent: string) {
	const dataset: Record<string, string> = {};
	vi.stubGlobal("navigator", { userAgent });
	vi.stubGlobal("document", { documentElement: { dataset } });
	new Function(desktopShellScript)();
	return dataset.shell;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("the Mac app shell", () => {
	it("is on only inside the Mac app", () => {
		expect(shellFor(macApp)).toBe("mac");
		expect(shellFor(safari)).toBeUndefined();
		expect(shellFor(windowsApp)).toBeUndefined();
	});

	it("marks <html> before the first paint, and only in the Mac app", () => {
		expect(run(macApp)).toBe("mac");
		expect(run(safari)).toBeUndefined();
		expect(run(windowsApp)).toBeUndefined();
	});
});
