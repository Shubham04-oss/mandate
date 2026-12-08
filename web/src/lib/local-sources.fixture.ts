import { vi } from "vitest";
import type { LocalEvent, LocalSource, LocalSources } from "./local-sources.ts";

/** Test fixture: an app as the Mac app's bridge reports it, ready unless told otherwise. */
export const source = (over: Partial<LocalSource> = {}): LocalSource => ({
	kind: "claude",
	displayName: "Claude Code",
	status: "ready",
	installed: true,
	version: "2.1.0",
	auth: "signed_in",
	models: [{ id: "sonnet", label: "Sonnet" }],
	modelsRetained: true,
	checkedAt: "2026-12-08T10:00:00Z",
	...over,
});

/** Test fixture: a bridge whose calls are spies; `emit` plays an event to its listeners. */
export function fakeBridge(sources: LocalSource[] = []) {
	const listeners = new Set<(e: LocalEvent) => void>();
	const bridge = {
		list: vi.fn(async () => sources),
		runTurn: vi.fn(),
		cancel: vi.fn(async () => {}),
		acknowledgeBeta: vi.fn(async () => true),
		setEnabled: vi.fn(async () => true),
		onEvent: vi.fn((fn: (e: LocalEvent) => void) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		}),
		signIn: vi.fn(async () => ({ ok: true as const })),
		cancelSignIn: vi.fn(async () => {}),
		signOut: vi.fn(async () => ({ ok: true as const })),
	} satisfies LocalSources;
	const emit = (e: LocalEvent) => {
		for (const fn of listeners) fn(e);
	};
	return { bridge, emit };
}

/** Test fixture: puts the page inside the Mac app with this bridge, or takes it out (undefined). */
export function inMacApp(bridge: LocalSources | undefined) {
	Object.defineProperty(navigator, "userAgent", {
		configurable: true,
		value: bridge
			? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) MandateDesktop/1.0"
			: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
	});
	(window as { mandateDesktop?: unknown }).mandateDesktop = bridge
		? { localSources: bridge }
		: undefined;
}
