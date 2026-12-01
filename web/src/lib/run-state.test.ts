import { describe, expect, it } from "vitest";
import { runLine, runState, runStateWords } from "./run-state.ts";

describe("a run's state", () => {
	it("maps every conversation state to one of six words", () => {
		expect(runState("working").state).toBe("running");
		expect(runState("waiting").state).toBe("waiting-you");
		expect(runState("idle").state).toBe("done");
		expect(runState("failed").state).toBe("failed");
		expect(runState("expired").state).toBe("stopped");
		expect(Object.values(runStateWords)).toEqual([
			"Running",
			"Waiting for you",
			"Waiting for others",
			"Done",
			"Failed",
			"Stopped",
		]);
	});

	it("says the current step and elapsed time while running", () => {
		const s = runState("working", {
			steps: [{ tool: "web.read_page", status: "running" }],
			ms: 75_000,
		});
		expect(s.label).toBe("Running");
		expect(s.detail).toBe("Reading a web page");
		expect(s.elapsed).toBe("1 min");
	});

	it("says thinking when no step has started yet", () => {
		expect(runState("working", { steps: [] }).detail).toBe("Thinking");
		expect(runState("working").elapsed).toBeNull();
	});

	it("waits for you when you may decide the latest ask, for others when you may not", () => {
		expect(runState("waiting", { asks: [{ can_decide: true }] }).state).toBe(
			"waiting-you",
		);
		const others = runState("waiting", {
			asks: [{ can_decide: true }, { can_decide: false }],
		});
		expect(others.state).toBe("waiting-others");
		expect(others.label).toBe("Waiting for others");
	});

	it("names who it waits for when told", () => {
		const s = runState("waiting", {
			asks: [{ can_decide: false }],
			waitingOn: "Ana Shah",
		});
		expect(s.state).toBe("waiting-others");
		expect(s.label).toBe("Waiting for Ana Shah");
	});

	it("says why an expired wait stopped", () => {
		expect(runState("expired").detail).toBe("No one gave the OK in time");
	});

	it("falls back to stopped for a state it doesn't know, or none", () => {
		expect(runState("paused_by_martians").state).toBe("stopped");
		expect(runState(null).state).toBe("stopped");
		expect(runState(undefined).label).toBe("Stopped");
	});

	it("reads as one line", () => {
		expect(runLine(runState("working", { steps: [] }))).toBe(
			"Running: Thinking",
		);
		expect(runLine(runState("idle"))).toBe("Done");
	});
});
