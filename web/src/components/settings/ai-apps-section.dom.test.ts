// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fakeBridge, inMacApp, source } from "#/lib/local-sources.fixture.ts";
import { refreshSources } from "#/lib/local-sources.ts";
import { AiAppsSection } from "./ai-apps-section.tsx";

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
	await refreshSources(fakeBridge().bridge);
});

const apps = [
	source({
		version: "2.1.0",
		account: { email: "ann@example.com", plan: "Max" },
	}),
	source({
		kind: "codex",
		displayName: "Codex",
		version: "0.9.1",
		auth: "signed_out",
		status: "warning",
		unavailableReason: "signed_out",
	}),
	source({
		kind: "agy",
		displayName: "Antigravity",
		beta: true,
		installed: false,
		version: undefined,
		auth: "unknown",
		status: "error",
		unavailableReason: "not_installed",
	}),
];

const flush = () =>
	act(async () => {
		await new Promise((r) => setTimeout(r, 10));
	});
const show = async () => {
	await act(async () => root.render(createElement(AiAppsSection)));
	await flush();
};
const rowOf = (name: string) =>
	[...host.querySelectorAll("li")].find((l) => l.textContent?.includes(name));
const buttonIn = (el: Element | undefined, text: string) =>
	[...(el?.querySelectorAll("button") ?? [])].find(
		(b) => b.textContent === text,
	);

describe("Settings › AI apps", () => {
	it("says the apps live in the Mac app anywhere else", async () => {
		inMacApp(undefined);
		await show();
		expect(host.textContent).toContain("AI apps are managed in");
		expect(host.querySelector("li")).toBeNull();
	});

	it("shows each app's state and its one step", async () => {
		const { bridge } = fakeBridge(apps);
		inMacApp(bridge);
		await show();
		const claude = rowOf("Claude Code");
		expect(claude?.textContent).toContain("2.1.0 · ann@example.com · Max");
		expect(buttonIn(claude, "Sign out")).toBeTruthy();
		const codex = rowOf("Codex");
		expect(codex?.textContent).toContain("Signed out · 0.9.1");
		expect(buttonIn(codex, "Sign in")).toBeTruthy();
		const agy = rowOf("Antigravity");
		expect(agy?.textContent).toContain("Beta");
		expect(agy?.textContent).toContain("Not installed");
		expect(agy?.querySelector("a")?.getAttribute("href")).toBe(
			"https://antigravity.google",
		);
		expect(buttonIn(agy, "Check again")).toBeTruthy();
	});

	it("signs in through the browser, can cancel, then checks again", async () => {
		const { bridge } = fakeBridge(apps);
		let finish = (_: { ok: true }) => {};
		bridge.signIn.mockImplementation(
			() =>
				new Promise((r) => {
					finish = r;
				}),
		);
		inMacApp(bridge);
		await show();
		await act(async () => buttonIn(rowOf("Codex"), "Sign in")?.click());
		expect(bridge.signIn).toHaveBeenCalledWith("codex");
		expect(rowOf("Codex")?.textContent).toContain("Finish in your browser…");
		await act(async () => buttonIn(rowOf("Codex"), "Cancel")?.click());
		expect(bridge.cancelSignIn).toHaveBeenCalled();
		await act(async () => finish({ ok: true }));
		await flush();
		expect(bridge.list).toHaveBeenLastCalledWith(true);
		expect(rowOf("Codex")?.textContent).not.toContain("Finish in your browser");
	});

	it("signs out only once confirmed", async () => {
		const { bridge } = fakeBridge(apps);
		inMacApp(bridge);
		await show();
		await act(async () => buttonIn(rowOf("Claude Code"), "Sign out")?.click());
		const dialog = document.querySelector("[role=alertdialog]");
		expect(dialog?.textContent).toContain(
			"This signs Claude Code out on this Mac, in Terminal too.",
		);
		expect(bridge.signOut).not.toHaveBeenCalled();
		await act(async () => buttonIn(dialog ?? undefined, "Sign out")?.click());
		await flush();
		expect(bridge.signOut).toHaveBeenCalledWith("claude");
	});

	it("switches the beta app on and off, and says when its sign-in is its own", async () => {
		const { bridge } = fakeBridge([
			source({
				kind: "agy",
				displayName: "Antigravity",
				beta: true,
				auth: "signed_out",
				status: "warning",
				unavailableReason: "signed_out",
			}),
		]);
		inMacApp(bridge);
		await show();
		const agy = rowOf("Antigravity");
		expect(agy?.textContent).toContain("Sign in from the Antigravity app");
		expect(buttonIn(agy, "Sign in")).toBeUndefined();
		await act(async () =>
			agy
				?.querySelector<HTMLElement>('[aria-label="Use Antigravity"]')
				?.click(),
		);
		await flush();
		expect(bridge.setEnabled).toHaveBeenCalledWith("agy", false);
	});
});
