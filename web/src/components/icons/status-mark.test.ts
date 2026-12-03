import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type Mark, StatusMark } from "./status-mark.tsx";

describe("a status mark", () => {
	const html = (mark: Parameters<typeof StatusMark>[0]) =>
		renderToStaticMarkup(createElement(StatusMark, mark));

	it("is named for screen readers when it has a label", () => {
		expect(html({ mark: "done", label: "Done" })).toContain(
			'role="img" aria-label="Done"',
		);
	});

	it("is hidden from screen readers without one", () => {
		const out = html({ mark: "done" });
		expect(out).not.toContain('role="img"');
		expect(out).toContain('aria-hidden="true"');
	});

	it("draws open work as a solid ring, filled as it moves along, never dashed", () => {
		for (const mark of ["idle", "working", "needs-you"] as Mark[]) {
			const out = html({ mark });
			expect(out).toContain('r="9"');
			expect(out).not.toContain('r="10" fill="currentColor"');
			expect(out).not.toContain("stroke-dasharray");
		}
		// idle is the empty ring; working and waiting on you fill part of it
		expect(html({ mark: "idle" })).not.toContain('fill="currentColor"');
		expect(html({ mark: "working" })).toContain('fill="currentColor"');
		expect(html({ mark: "needs-you" })).toContain('fill="currentColor"');
	});

	it("draws finished work as a full disc with its sign in the role's ink", () => {
		const marks: Mark[] = [
			"done",
			"failed",
			"stopped",
			"denied",
			"info",
			"error",
			"lost",
		];
		for (const mark of marks) {
			const out = html({ mark });
			expect(out).toContain('r="10" fill="currentColor"');
			expect(out).toContain("var(--status-ink");
		}
	});

	it("keeps gold for what needs the person and pairs each disc with its ink", () => {
		const needs = html({ mark: "needs-you" });
		expect(needs).toContain("text-gold-solid");
		expect(needs).toContain("--status-ink:var(--gold-ink)");
		expect(html({ mark: "done" })).toContain("text-ok-solid");
		expect(html({ mark: "failed" })).toContain("text-danger-solid");
		expect(html({ mark: "stopped" })).toContain("text-muted-foreground");
	});

	it("stays still, as Linear's marks do", () => {
		expect(html({ mark: "working" })).not.toContain("animate-spin");
	});
});
