// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "#/lib/api/index.ts";

const api = vi.hoisted(() => ({ setup: vi.fn(), enable: vi.fn() }));
const viewer = vi.hoisted(() => ({ mfa_enabled: false }));
const invalidate = vi.hoisted(() => vi.fn());
const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: { auth: { mfaSetup: api.setup, mfaEnable: api.enable } },
	};
});
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	useRouter: () => ({ invalidate }),
	getRouteApi: () => ({
		useLoaderData: () => ({
			me: {
				person: { id: "ann", name: "Ann", email: "ann@example.com" },
				role: "member",
				org: { name: "Northstar" },
				mfa_enabled: viewer.mfa_enabled,
			},
		}),
	}),
}));

const { AccountSection } = await import("./account-section.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const factor = {
	qr_svg: "<svg/>",
	secret: "JBSWY3DPEHPK3PXP",
	challenge: "chl_1",
};

let host: HTMLElement;
let root: Root;

const settle = () =>
	act(async () => {
		await new Promise((r) => setTimeout(r, 20));
	});

const render = async () => {
	await act(async () => root.render(createElement(AccountSection)));
	await settle();
};

beforeEach(async () => {
	api.setup.mockReset().mockResolvedValue(factor);
	api.enable.mockReset();
	invalidate.mockReset();
	toast.mockReset();
	viewer.mfa_enabled = false;
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await render();
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
});

const twoStepRow = () =>
	[...host.querySelectorAll("li")].find((li) =>
		li.textContent?.includes("Two-step sign-in"),
	);
const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");
const dialogButton = (text: string) =>
	[...(dialog()?.querySelectorAll("button") ?? [])].find(
		(b) => b.textContent === text,
	);
const alert = () => dialog()?.querySelector("[role=alert]")?.textContent;

const openSetup = async () => {
	const button = [...(twoStepRow()?.querySelectorAll("button") ?? [])].find(
		(b) => b.textContent === "Set up",
	);
	await act(async () => button?.click());
	await settle();
};

/** Types a code into the six wells; the sixth digit sends the form, a shorter code is sent by hand. */
const enter = async (code: string) => {
	const input = dialog()?.querySelector<HTMLInputElement>("input[name=code]");
	if (!input) throw new Error("no code field");
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(input, code);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	if (code.length < 6) await act(async () => input.form?.requestSubmit());
	await settle();
};

describe("two-step sign-in in Account", () => {
	it("reads On with nothing to set up when it's already on", async () => {
		viewer.mfa_enabled = true;
		await act(async () => root.unmount());
		root = createRoot(host);
		await render();
		expect(twoStepRow()?.textContent).toContain("On");
		expect(twoStepRow()?.querySelector("button")).toBeNull();
	});

	it("shows the QR and its key, then turns on with the code and says so", async () => {
		await openSetup();
		expect(api.setup).toHaveBeenCalledExactlyOnceWith();
		expect(dialog()?.querySelector("img")?.getAttribute("alt")).toBe(
			"QR code for your authenticator app",
		);
		expect(dialog()?.textContent).toContain("JBSW Y3DP EHPK 3PXP");
		api.enable.mockResolvedValue(undefined);
		await enter("123456");
		expect(api.enable).toHaveBeenCalledExactlyOnceWith({
			challenge: "chl_1",
			code: "123456",
		});
		expect(twoStepRow()?.textContent).toContain("On");
		expect(toast).toHaveBeenCalledOnce();
		expect(invalidate).toHaveBeenCalled();
		// "Set up" is gone, so focus lands on the "On" that replaced it
		expect(document.activeElement?.textContent).toBe("On");
	});

	it("copies the key", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", {
			value: { writeText },
			configurable: true,
		});
		await openSetup();
		const copy = dialog()?.querySelector<HTMLButtonElement>(
			"[aria-label='Copy key']",
		);
		await act(async () => copy?.click());
		expect(writeText).toHaveBeenCalledWith("JBSWY3DPEHPK3PXP");
		expect(dialog()?.textContent).toContain("Copied to clipboard");
	});

	it("asks for all six digits before sending", async () => {
		await openSetup();
		await enter("123");
		expect(api.enable).not.toHaveBeenCalled();
		expect(alert()).toBe("Enter the 6-digit code your app shows.");
	});

	it("says a wrong code isn't right and stays open to try again", async () => {
		await openSetup();
		api.enable.mockRejectedValue(
			new ApiError("code_invalid", "That code isn't right.", 400),
		);
		await enter("000000");
		expect(alert()).toBe(
			"That code isn't right. Enter the one your app shows now.",
		);
		expect(dialog()).not.toBeNull();
		expect(twoStepRow()?.textContent).toContain("Set up");
	});

	it("gets a new QR when the setup timed out", async () => {
		await openSetup();
		api.enable.mockRejectedValue(
			new ApiError("pending_expired", "Start again.", 400),
		);
		await enter("123456");
		expect(alert()).toBe(
			"This setup timed out. Try again to get a new QR code.",
		);
		expect(dialog()?.querySelector("img")).toBeNull();
		await act(async () => dialogButton("Try again")?.click());
		await settle();
		expect(api.setup).toHaveBeenCalledTimes(2);
		expect(dialog()?.querySelector("img")).not.toBeNull();
	});

	it("says why the QR couldn't load, and tries again", async () => {
		api.setup.mockRejectedValueOnce(new ApiError("internal", "", 500));
		await openSetup();
		expect(alert()).toBe("Something went wrong. Try again.");
		expect(dialogButton("Turn on")?.getAttribute("aria-disabled")).toBe("true");
		await act(async () => dialogButton("Try again")?.click());
		await settle();
		expect(dialog()?.querySelector("img")).not.toBeNull();
		expect(alert()).toBeUndefined();
	});
});
