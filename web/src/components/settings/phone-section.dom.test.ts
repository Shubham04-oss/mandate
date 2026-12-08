// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Channel } from "#/lib/api/index.ts";
import { resetServed } from "#/lib/served.ts";

const api = vi.hoisted(() => ({
	list: vi.fn(),
	enable: vi.fn(),
	remove: vi.fn(),
	linkPhone: vi.fn(),
	verifyPhone: vi.fn(),
	unlink: vi.fn(),
}));
const who = vi.hoisted(() => ({ admin: false }));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return { ...mod, api: { channels: api } };
});
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	getRouteApi: () => ({
		useLoaderData: () => ({
			me: { person: { id: "ann" }, is_admin: who.admin },
		}),
	}),
}));

const { PhoneSection } = await import("./phone-section.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;

const channels = (over: Partial<Record<string, Partial<Channel>>> = {}) => ({
	channels: (["slack", "whatsapp", "sms"] as const).map((kind) => ({
		kind,
		enabled: false,
		linked: false,
		...over[kind],
	})),
});

beforeEach(() => {
	for (const f of Object.values(api)) f.mockReset();
	resetServed();
	who.admin = false;
	sessionStorage.clear();
	localStorage.clear();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
});

const settle = () =>
	act(async () => {
		await new Promise((r) => setTimeout(r, 20));
	});

const shown = async () => {
	await act(async () => root.render(createElement(PhoneSection)));
	await settle();
	return host.textContent ?? "";
};

const button = (label: string) => {
	const b = [...host.querySelectorAll("button")].find(
		(el) => el.textContent === label,
	);
	expect(b, label).toBeDefined();
	return b as HTMLButtonElement;
};

const click = async (label: string) => {
	await act(async () => button(label).click());
	await settle();
};

const type = async (input: HTMLInputElement, value: string) => {
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
};

const phoneField = () =>
	host.querySelector<HTMLInputElement>("#whatsapp-phone") as HTMLInputElement;
const codeField = () =>
	host.querySelector<HTMLInputElement>("#whatsapp-code") as HTMLInputElement;
const alertText = () => host.querySelector("[role=alert]")?.textContent;

/** Opens the WhatsApp form and asks for a code to +1 555 123 4567. */
async function sendCode() {
	await click("Link number");
	await type(phoneField(), "+1 555 123 4567");
	await click("Send code");
}

describe("Settings › WhatsApp and SMS when the channel list doesn't load", () => {
	it("says it isn't set up when the core has no channel routes (404)", async () => {
		api.list.mockRejectedValue(new ApiError("not_found", "Not found.", 404));
		const text = await shown();
		expect(text).toContain("WhatsApp and SMS aren't set up for oryxa yet.");
		expect(text).not.toContain("couldn't be loaded");
	});

	it("keeps the error, with a retry, for a request that got no answer", async () => {
		api.list.mockRejectedValueOnce(
			new ApiError("unreachable", "Can't reach oryxa right now.", 0),
		);
		api.list.mockResolvedValueOnce(channels({ whatsapp: { enabled: true } }));
		expect(await shown()).toContain("couldn't be loaded");
		await click("Try again");
		expect(host.textContent).toContain("Your WhatsApp number");
	});
});

describe("Settings › WhatsApp and SMS for an admin", () => {
	it("turns a channel on, and off again", async () => {
		who.admin = true;
		api.list.mockResolvedValueOnce(channels());
		api.list.mockResolvedValue(
			channels({
				whatsapp: {
					enabled: true,
					installation: { id: "ins_wa", agent: null },
				},
			}),
		);
		api.enable.mockResolvedValue({ installation: "ins_wa" });
		api.remove.mockResolvedValue(undefined);
		await shown();
		await act(async () =>
			host
				.querySelector<HTMLButtonElement>("[aria-label='Turn on WhatsApp']")
				?.click(),
		);
		await settle();
		expect(api.enable).toHaveBeenCalledWith("whatsapp");
		await act(async () =>
			host
				.querySelector<HTMLButtonElement>("[aria-label='Turn off WhatsApp']")
				?.click(),
		);
		await settle();
		expect(api.remove).toHaveBeenCalledWith("ins_wa");
	});

	it("shows a member no switches", async () => {
		api.list.mockResolvedValue(channels());
		const text = await shown();
		expect(text).toContain("An org admin turns WhatsApp on first.");
		expect(host.querySelector("[aria-label='Turn on WhatsApp']")).toBeNull();
	});
});

describe("Settings › WhatsApp and SMS linking a number", () => {
	beforeEach(() => {
		api.list.mockResolvedValue(channels({ whatsapp: { enabled: true } }));
		api.linkPhone.mockResolvedValue({ pending: "pnd_1" });
	});

	it("sends a code to the number in international form, then links with it", async () => {
		api.verifyPhone.mockResolvedValue(undefined);
		await shown();
		await sendCode();
		expect(api.linkPhone).toHaveBeenCalledWith("whatsapp", "+15551234567");
		expect(host.textContent).toContain("the number ending 4567");

		api.list.mockResolvedValue(
			channels({ whatsapp: { enabled: true, linked: true, ending: "4567" } }),
		);
		// the sixth digit sends it, as on sign-in
		await type(codeField(), "123456");
		await settle();
		expect(api.verifyPhone).toHaveBeenCalledWith("whatsapp", "pnd_1", "123456");
		expect(host.textContent).toContain(
			"Your WhatsApp number ending 4567 is linked.",
		);
		expect(host.textContent).not.toContain("+15551234567");
		// the number and code live only in the page's memory
		expect(sessionStorage.length).toBe(0);
		expect(localStorage.length).toBe(0);
	});

	it("checks the number before asking the core", async () => {
		await shown();
		await click("Link number");
		await type(phoneField(), "07700 900123");
		await click("Send code");
		expect(api.linkPhone).not.toHaveBeenCalled();
		expect(alertText()).toBe(
			"Enter the number with its country code, like +44 7700 900123.",
		);
		expect(phoneField().getAttribute("aria-invalid")).toBe("true");
	});

	it("says a wrong or expired code plainly and keeps the code step", async () => {
		api.verifyPhone.mockRejectedValue(
			new ApiError("wrong_code", "That code is wrong or has expired.", 400),
		);
		await shown();
		await sendCode();
		await type(codeField(), "000000");
		await settle();
		expect(alertText()).toBe(
			"That code is wrong or has expired. Check it, or send a new code.",
		);
		expect(codeField()).not.toBeNull();
	});

	it("asks for all six digits before Verify asks the core", async () => {
		await shown();
		await sendCode();
		await type(codeField(), "12345");
		await click("Verify");
		expect(api.verifyPhone).not.toHaveBeenCalled();
		expect(alertText()).toBe("Enter the 6-digit code.");
	});

	it("sends a new code to the same number, with the wells emptied", async () => {
		api.verifyPhone.mockRejectedValue(
			new ApiError("wrong_code", "That code is wrong or has expired.", 400),
		);
		await shown();
		await sendCode();
		await type(codeField(), "000000");
		await settle();
		api.linkPhone.mockResolvedValue({ pending: "pnd_2" });
		await click("Send a new code");
		expect(api.linkPhone).toHaveBeenLastCalledWith("whatsapp", "+15551234567");
		expect(host.textContent).toContain("We sent a new code.");
		expect(codeField().value).toBe("");
	});

	it("goes back to the number when it's someone else's", async () => {
		api.verifyPhone.mockRejectedValue(new ApiError("taken", "x", 409));
		await shown();
		await sendCode();
		await type(codeField(), "123456");
		await settle();
		expect(codeField()).toBeNull();
		expect(phoneField()).not.toBeNull();
		expect(alertText()).toBe(
			"This number is already linked to someone else. Use another number.",
		);
	});

	it("says the channel isn't set up when the core has no link route (404)", async () => {
		api.linkPhone.mockRejectedValue(
			new ApiError("not_found", "Not found.", 404),
		);
		await shown();
		await sendCode();
		expect(host.textContent).toContain("WhatsApp isn't set up for oryxa yet.");
		expect(phoneField()).toBeNull();
	});

	it("names a linked number by the ending the core gives, after a reload too", async () => {
		api.list.mockResolvedValue(
			channels({ whatsapp: { enabled: true, linked: true, ending: "4567" } }),
		);
		expect(await shown()).toContain(
			"Linked to the number ending 4567. Messages from it run as you.",
		);
	});

	it("says only Linked when the core names no ending", async () => {
		api.list.mockResolvedValue(
			channels({ whatsapp: { enabled: true, linked: true } }),
		);
		const text = await shown();
		expect(text).toContain("Linked. Messages from your number run as you.");
		expect(text).not.toContain("ending");
	});

	it("unlinks a linked number", async () => {
		api.list.mockResolvedValue(
			channels({ whatsapp: { enabled: true, linked: true } }),
		);
		api.unlink.mockResolvedValue(undefined);
		await shown();
		api.list.mockResolvedValue(channels({ whatsapp: { enabled: true } }));
		await click("Unlink");
		expect(api.unlink).toHaveBeenCalledWith("whatsapp");
		expect(button("Link number")).toBeDefined();
	});
});
