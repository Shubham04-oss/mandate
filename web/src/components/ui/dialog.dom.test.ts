// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Dialog, DialogContent, DialogTitle } from "./dialog.tsx";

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
});

/** The popup's and the scrim's classes, with the dialog open. */
const open = async (instant?: boolean) => {
	await act(async () =>
		root.render(
			createElement(
				Dialog,
				{ open: true },
				createElement(
					DialogContent,
					{ instant },
					createElement(DialogTitle, null, "Search"),
				),
			),
		),
	);
	return ["dialog-content", "dialog-overlay"].map(
		(slot) => document.querySelector(`[data-slot=${slot}]`)?.className ?? "",
	);
};

describe("DialogContent", () => {
	it("animates in by default", async () => {
		for (const cls of await open()) {
			expect(cls).toContain("data-open:animate-in");
			expect(cls).not.toContain("animate-none");
		}
	});

	it("opens and closes with no motion when instant, scrim included", async () => {
		for (const cls of await open(true)) {
			expect(cls).toContain("data-open:animate-none");
			expect(cls).toContain("data-closed:animate-none");
		}
	});
});
