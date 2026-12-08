import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { channels, errorReply, parseCall } from "./ipc.ts";

describe("calls from the page", () => {
	it("take the arguments the contract names", () => {
		expect(parseCall("runtime", [])).toEqual({ method: "runtime" });
		expect(parseCall("list", [])).toEqual({ method: "list", fresh: false });
		expect(parseCall("list", [true])).toEqual({ method: "list", fresh: true });
		expect(parseCall("setEnabled", ["codex", false])).toEqual({
			method: "setEnabled",
			id: "codex",
			enabled: false,
		});
		expect(parseCall("signIn", ["claudeAgent"])).toEqual({
			method: "signIn",
			id: "claudeAgent",
		});
		expect(parseCall("search", ["gemini"])).toEqual({
			method: "search",
			query: "gemini",
		});
	});

	it("refuse anything else", () => {
		expect(parseCall("exec", [])).toBeUndefined();
		expect(parseCall("toString", [])).toBeUndefined();
		expect(parseCall("start", ["extra"])).toBeUndefined();
		expect(parseCall("list", ["yes"])).toBeUndefined();
		expect(parseCall("setEnabled", ["codex", "true"])).toBeUndefined();
		expect(parseCall("install", ["../../bin/sh"])).toBeUndefined();
		expect(parseCall("install", [{ id: "codex" }])).toBeUndefined();
		expect(parseCall("add", ["a b"])).toBeUndefined();
		expect(parseCall("search", ["x".repeat(121)])).toBeUndefined();
		expect(parseCall("search", [42])).toBeUndefined();
	});
});

describe("errors to the page", () => {
	it("are words, without the runtime's name", () => {
		expect(errorReply(new Error("That AI app isn't available here."))).toEqual({
			ok: false,
			message: "That AI app isn't available here.",
		});
		expect(errorReply(new Error("T3 Code is busy"))).toEqual({
			ok: false,
			message: "Something went wrong with AI apps. Try again.",
		});
		expect(errorReply("boom")).toMatchObject({ ok: false });
	});
});

describe("the preload", () => {
	it("uses the same channel names as the main process", () => {
		const preload = readFileSync(
			new URL("./preload.cts", import.meta.url),
			"utf8",
		);
		for (const name of Object.values(channels))
			expect(preload).toContain(`"${name}"`);
		expect(preload).toContain('exposeInMainWorld("mandateAgents"');
	});
});
