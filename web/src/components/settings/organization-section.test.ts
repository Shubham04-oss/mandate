import { describe, expect, it } from "vitest";
import {
	memoryPreset,
	schedulePreset,
	toolOn,
} from "./organization-section.tsx";

describe("toolOn", () => {
	const threads = { name: "tools.agent_threads", fallback: "off" as const };
	it("follows the saved value", () => {
		expect(toolOn({ "tools.agent_threads": "on" }, threads)).toBe(true);
		expect(
			toolOn({ "tools.web_search": "off" }, { name: "tools.web_search" }),
		).toBe(false);
	});
	it("falls back to the core's default: on, unless the tool says off", () => {
		expect(toolOn({}, { name: "tools.web_search" })).toBe(true);
		expect(toolOn({}, threads)).toBe(false);
		expect(toolOn(null, threads)).toBe(false);
	});
});

describe("memoryPreset", () => {
	it("is off when memory is off, whatever spaces say", () => {
		expect(memoryPreset({ "tools.memory": "off", "memory.spaces": "on" })).toBe(
			"off",
		);
	});
	it("is personal when spaces are off", () => {
		expect(memoryPreset({ "tools.memory": "on", "memory.spaces": "off" })).toBe(
			"personal",
		);
	});
	it("is shared when both are on or unset (the core's defaults)", () => {
		expect(memoryPreset({})).toBe("shared");
	});
});

describe("schedulePreset", () => {
	it("is off when schedules are off", () => {
		expect(
			schedulePreset({ "tools.schedules": "off", "schedules.creation": "run" }),
		).toBe("off");
	});
	it("runs on their own only when creation is run", () => {
		expect(schedulePreset({ "schedules.creation": "run" })).toBe("run");
		expect(schedulePreset({ "schedules.creation": "ask" })).toBe("ask");
		expect(schedulePreset({})).toBe("ask");
	});
});
