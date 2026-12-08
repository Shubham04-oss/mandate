import { describe, expect, it } from "vitest";
import { memoryPreset, schedulePreset } from "./organization-section.tsx";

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
