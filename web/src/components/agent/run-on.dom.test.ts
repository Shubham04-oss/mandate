// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fakeBridge, inMacApp, source } from "#/lib/local-sources.fixture.ts";
import { refreshSources, runOn } from "#/lib/local-sources.ts";
import { readPref } from "#/lib/preferences.ts";
import { RunOnPicker } from "./run-on.tsx";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	inMacApp(undefined);
	window.localStorage.clear();
	// the shared list starts empty for the next test
	await refreshSources(fakeBridge().bridge);
});

const apps = [
	source(),
	source({
		kind: "codex",
		displayName: "Codex",
		auth: "signed_out",
		status: "warning",
		unavailableReason: "signed_out",
	}),
	source({
		kind: "agy",
		displayName: "Antigravity",
		beta: true,
		betaAcknowledged: false,
		models: [{ id: "g", label: "Gemini" }],
	}),
];

const show = async () => {
	await act(async () => root.render(createElement(RunOnPicker)));
	await act(async () => {
		await new Promise((r) => setTimeout(r, 10));
	});
};
const trigger = () =>
	host.querySelector<HTMLButtonElement>('button[aria-label^="Run on"]');
const row = (name: string) =>
	[...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")].find(
		(i) => i.textContent?.startsWith(name),
	);

describe("the Run on picker", () => {
	it("shows nothing outside the Mac app", async () => {
		inMacApp(undefined);
		await show();
		expect(host.innerHTML).toBe("");
	});

	it("shows nothing in the Mac app when no AI app is installed", async () => {
		const { bridge } = fakeBridge([
			source({ installed: false, unavailableReason: "not_installed" }),
		]);
		inMacApp(bridge);
		await show();
		expect(trigger()).toBeNull();
	});

	it("lists Mandate, then each app with its model or why it can't run", async () => {
		const { bridge } = fakeBridge(apps);
		inMacApp(bridge);
		await show();
		expect(trigger()?.textContent).toBe("Mandate");
		await act(async () => trigger()?.click());
		expect(row("Mandate")).toBeTruthy();
		expect(row("Claude Code")?.textContent).toContain("Sonnet");
		expect(row("Codex")?.textContent).toContain("Signed out");
		expect(row("Codex")?.getAttribute("aria-disabled")).toBe("true");
		expect(row("Antigravity")?.textContent).toContain("Beta");
		await act(async () => row("Claude Code")?.click());
		expect(readPref(runOn)).toBe("claude");
	});

	it("asks before a beta app's first chat, and remembers it once accepted", async () => {
		const { bridge } = fakeBridge(apps);
		inMacApp(bridge);
		await show();
		await act(async () => trigger()?.click());
		await act(async () => row("Antigravity")?.click());
		expect(readPref(runOn)).toBe("mandate");
		const dialog = document.querySelector("[role=alertdialog]");
		expect(dialog?.textContent).toContain("Antigravity is in beta");
		const use = [...(dialog?.querySelectorAll("button") ?? [])].find(
			(b) => b.textContent === "Use Antigravity",
		);
		await act(async () => use?.click());
		expect(bridge.acknowledgeBeta).toHaveBeenCalledWith("agy");
		expect(readPref(runOn)).toBe("agy");
	});
});
