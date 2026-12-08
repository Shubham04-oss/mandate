// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Invite, Me, Member, Role } from "#/lib/api/index.ts";

const api = vi.hoisted(() => ({
	members: vi.fn(),
	setRole: vi.fn(),
	remove: vi.fn(),
	list: vi.fn(),
	send: vi.fn(),
	resend: vi.fn(),
	revoke: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			org: {
				members: api.members,
				setRole: api.setRole,
				remove: api.remove,
				invites: {
					list: api.list,
					send: api.send,
					resend: api.resend,
					revoke: api.revoke,
				},
			},
		},
	};
});

const { People } = await import("./people-section.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const member = (
	id: string,
	role: Role,
	over: Partial<Member> = {},
): Member => ({
	id,
	name: `${id[0].toUpperCase()}${id.slice(1)}`,
	email: `${id}@example.com`,
	role,
	...over,
});

const invite = (id: string, role: Role = "member"): Invite => ({
	id,
	email: `${id}@example.com`,
	role,
	state: "pending",
	created_at: "2026-11-28T10:00:00Z",
	expires_at: "2026-12-05T10:00:00Z",
	inviter: null,
});

const me = (role: Role): Me => ({
	person: { id: "ann", name: "Ann", email: "ann@example.com" },
	org: { id: "org_1", name: "Acme", summary: null },
	orgs: [],
	mfa_enabled: false,
	is_admin: role !== "member",
	role,
	teams: [],
});

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	for (const f of Object.values(api)) f.mockReset();
	api.members.mockResolvedValue({
		items: [
			member("ann", "owner"),
			member("bob", "admin"),
			member("cy", "member", {
				directory: true,
				joined_at: "2026-03-02T09:00:00Z",
				can_remove: true,
			}),
		],
		next: null,
	});
	api.list.mockResolvedValue({
		items: [invite("inv_1"), invite("inv_2"), invite("inv_3", "owner")],
	});
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
});

async function render(role: Role, onSelfChanged?: () => void) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root.render(createElement(People, { me: me(role), onSelfChanged }));
	});
}

const buttons = (label: RegExp) =>
	[...host.querySelectorAll("button")].filter((b) =>
		label.test(b.getAttribute("aria-label") ?? b.textContent ?? ""),
	);

describe("controls per role", () => {
	it("shows a member the list read-only, with no invites", async () => {
		await render("member");
		expect(host.textContent).toContain("Cy");
		expect(buttons(/Invite people/)).toHaveLength(0);
		expect(buttons(/^Role for/)).toHaveLength(0);
		expect(buttons(/^Remove/)).toHaveLength(0);
		expect(api.list).not.toHaveBeenCalled();
		expect(host.textContent).not.toContain("Pending invites");
	});

	it("gives an admin role menus except on owners, and no owner invite actions", async () => {
		await render("admin");
		expect(buttons(/Invite people/)).toHaveLength(1);
		const menus = buttons(/^Role for/).map((b) => b.getAttribute("aria-label"));
		expect(menus).toEqual(["Role for Bob: Admin", "Role for Cy: Member"]);
		expect(buttons(/^Resend/)).toHaveLength(2);
		expect(buttons(/^Revoke/)).toHaveLength(2);
	});

	it("gives an owner every menu and every invite action", async () => {
		await render("owner");
		expect(buttons(/^Role for/)).toHaveLength(3);
		expect(buttons(/^Revoke/)).toHaveLength(3);
	});

	it("shows the directory badge, join date and Remove only from the core's fields", async () => {
		await render("owner");
		const rows = host.querySelectorAll("li[id^=person-]");
		expect(rows[2].textContent).toContain("Managed by your directory");
		expect(rows[2].textContent).toContain("Joined");
		expect(rows[1].textContent).not.toContain("Managed by your directory");
		expect(rows[1].textContent).not.toContain("Joined");
		expect(buttons(/^Remove/).map((b) => b.getAttribute("aria-label"))).toEqual(
			["Remove Cy"],
		);
	});

	it("holds the invites back until the members have loaded", async () => {
		let arrive: (v: unknown) => void = () => {};
		api.members.mockReturnValue(new Promise((r) => (arrive = r)));
		await render("owner");
		expect(host.querySelector("[aria-busy=true]")?.children).toHaveLength(6);
		expect(host.textContent).not.toContain("Pending invites");
		await act(async () =>
			arrive({ items: [member("ann", "owner")], next: null }),
		);
		expect(host.textContent).toContain("Pending invites");
	});

	it("hides pending invites when the core says the viewer is no longer an admin", async () => {
		const { ApiError } = await import("#/lib/api/index.ts");
		api.list.mockRejectedValue(new ApiError("forbidden", "No", 403));
		await render("admin");
		expect(host.textContent).not.toContain("Pending invites");
	});
});

describe("focus", () => {
	it("moves to the next invite after a revoke, and to the heading after the last", async () => {
		api.revoke.mockResolvedValue(undefined);
		await render("owner");
		await act(async () => buttons(/^Revoke.*inv_1/)[0].click());
		expect(document.activeElement?.id).toBe("invite-inv_2");
		expect(host.querySelector("#invite-inv_1")).toBeNull();

		await act(async () => buttons(/^Revoke.*inv_3/)[0].click());
		expect(document.activeElement?.id).toBe("invite-inv_2");
		await act(async () => buttons(/^Revoke.*inv_2/)[0].click());
		expect(document.activeElement?.id).toBe("invites-h");
	});

	it("keeps the row and says why when a revoke is refused", async () => {
		const { ApiError } = await import("#/lib/api/index.ts");
		api.revoke.mockRejectedValue(new ApiError("conflict", "x", 409));
		await render("owner");
		await act(async () => buttons(/^Revoke.*inv_1/)[0].click());
		const row = host.querySelector("#invite-inv_1");
		expect(row?.querySelector("[role=alert]")?.textContent).toBe(
			"This invitation is no longer pending.",
		);
	});
});

const settle = () =>
	act(async () => {
		await new Promise((r) => setTimeout(r, 50));
	});

const dialogButton = (text: string) =>
	[
		...document.querySelectorAll<HTMLButtonElement>(
			"[role=alertdialog] button, [role=dialog] button",
		),
	].find((b) => b.textContent === text);

describe("dialogs", () => {
	it("Remove says what goes with them, then focuses the row before once removed", async () => {
		api.remove.mockResolvedValue(undefined);
		await render("owner");
		await act(async () => buttons(/^Remove Cy/)[0].click());
		await settle();
		const dialog = document.querySelector("[role=alertdialog]");
		expect(dialog?.textContent).toContain("Remove Cy?");
		expect(dialog?.textContent).toContain("the tools they were allowed to use");
		expect(dialog?.textContent).toContain("their schedules");
		expect(dialog?.contains(document.activeElement)).toBe(true);

		await act(async () => dialogButton("Remove")?.click());
		await settle();
		expect(api.remove).toHaveBeenCalledWith("cy");
		expect(host.querySelector("#person-cy")).toBeNull();
		expect(document.activeElement?.id).toBe("person-bob");
	});

	it("Remove keeps the dialog open and says why when the core refuses", async () => {
		const { ApiError } = await import("#/lib/api/index.ts");
		api.remove.mockRejectedValue(new ApiError("forbidden", "No", 403));
		await render("owner");
		await act(async () => buttons(/^Remove Cy/)[0].click());
		await settle();
		await act(async () => dialogButton("Remove")?.click());
		await settle();
		expect(
			document.querySelector("[role=alertdialog] [role=alert]")?.textContent,
		).toBe("You can't remove Cy. Ask an owner.");
		expect(host.querySelector("#person-cy")).not.toBeNull();
	});
});

describe("invite dialog", () => {
	const email = () =>
		document.getElementById("invite-email") as HTMLInputElement;
	const send = () => dialogButton("Send invite") ?? dialogButton("Sending…");

	async function openInvite(typed = "") {
		await act(async () => buttons(/Invite people/)[0].click());
		await settle();
		if (!typed) return;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(email(), typed);
			email().dispatchEvent(new Event("input", { bubbles: true }));
		});
	}

	async function pressSend() {
		send()?.focus();
		await act(async () => send()?.click());
	}

	it("focuses the email field and offers no owner to an admin", async () => {
		await render("admin");
		await openInvite();
		const dialog = document.querySelector("[role=dialog]");
		expect(document.activeElement?.id).toBe("invite-email");
		expect(dialog?.textContent).toContain("Member");
		expect(dialog?.textContent).toContain("Admin");
		expect(dialog?.textContent).not.toContain("Owner");
		expect(
			dialog
				?.querySelector("[role=radiogroup]")
				?.getAttribute("aria-labelledby"),
		).toBe("invite-role-label");
	});

	it("says to enter an address under the field, and takes focus there", async () => {
		await render("admin");
		await openInvite();
		await pressSend();
		expect(api.send).not.toHaveBeenCalled();
		expect(document.getElementById("invite-email-error")?.textContent).toBe(
			"Enter their email address.",
		);
		expect(email().getAttribute("aria-invalid")).toBe("true");
		expect(email().getAttribute("aria-describedby")).toBe("invite-email-error");
		expect(document.activeElement).toBe(email());
	});

	it("says Sending… and keeps focus on the button, which can't send twice", async () => {
		let answer!: (i: Invite) => void;
		api.send.mockReturnValue(
			new Promise<Invite>((r) => {
				answer = r;
			}),
		);
		await render("admin");
		await openInvite("sam@example.com");
		await pressSend();
		const button = send();
		expect(button?.textContent).toBe("Sending…");
		expect(button?.getAttribute("aria-disabled")).toBe("true");
		// a disabled button would drop focus to the page
		expect(button?.disabled).toBe(false);
		expect(document.activeElement).toBe(button);

		await act(async () => button?.click());
		expect(api.send).toHaveBeenCalledTimes(1);

		await act(async () => answer(invite("sam")));
		await settle();
		expect(document.querySelector("[role=dialog]")).toBeNull();
		expect(host.querySelector("output")?.textContent).toBe(
			"Invited sam@example.com.",
		);
	});

	it("puts a 409 under the email field, marks it and moves focus to it", async () => {
		const { ApiError } = await import("#/lib/api/index.ts");
		api.send.mockRejectedValue(new ApiError("conflict", "x", 409));
		await render("admin");
		await openInvite("bob@example.com");
		await pressSend();
		await settle();
		expect(api.send).toHaveBeenCalledWith("bob@example.com", "member");
		expect(document.getElementById("invite-email-error")?.textContent).toBe(
			"bob@example.com is already a member or already invited.",
		);
		expect(document.getElementById("invite-error")).toBeNull();
		expect(email().getAttribute("aria-invalid")).toBe("true");
		expect(document.activeElement).toBe(email());
		expect(send()?.textContent).toBe("Send invite");
	});

	it("says a rate limit at the foot, leaving the field unmarked and focus on Send", async () => {
		const { ApiError } = await import("#/lib/api/index.ts");
		api.send.mockRejectedValue(new ApiError("rate_limited", "x", 429, 120));
		await render("admin");
		await openInvite("sam@example.com");
		await pressSend();
		await settle();
		expect(document.getElementById("invite-error")?.textContent).toBe(
			"Too many invites. Try again in 2 minutes.",
		);
		expect(document.getElementById("invite-email-error")).toBeNull();
		expect(email().hasAttribute("aria-invalid")).toBe(false);
		expect(document.activeElement).toBe(send());
		expect(send()?.getAttribute("aria-disabled")).not.toBe("true");
	});
});

describe("refusal words", () => {
	it("says the core's generic refusals in the shared plain words", async () => {
		const { ApiError } = await import("#/lib/api/index.ts");
		api.members.mockRejectedValue(
			new ApiError("internal", "Something went wrong. Please try again.", 500),
		);
		await render("owner");
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"Something went wrong. Try again.",
		);
	});
});

/** Opens a row's role menu and picks a role in it, as a person clicking would. */
async function pickRole(name: string, role: string) {
	await act(async () => buttons(new RegExp(`^Role for ${name}:`))[0].click());
	await settle();
	const item = [
		...document.querySelectorAll<HTMLElement>("[role=menuitemradio]"),
	].find((el) => el.textContent?.startsWith(role));
	expect(item, `${role} in ${name}'s menu`).toBeDefined();
	await act(async () => item?.click());
	await settle();
}

const menuOpen = () => document.querySelector("[role=menu]") !== null;

describe("role menu", () => {
	it("changes Cy to admin, closes the menu and says so", async () => {
		api.setRole.mockResolvedValue(member("cy", "admin"));
		await render("owner");
		await pickRole("Cy", "Admin");
		expect(api.setRole).toHaveBeenCalledWith("cy", "admin");
		expect(menuOpen()).toBe(false);
		expect(host.querySelector("output")?.textContent).toBe("Cy is now admin.");
		expect(buttons(/^Role for Cy:/)[0].getAttribute("aria-label")).toBe(
			"Role for Cy: Admin",
		);
	});

	it("shows the last-owner refusal under the row, with the menu closed", async () => {
		const { ApiError } = await import("#/lib/api/index.ts");
		api.setRole.mockRejectedValue(
			new ApiError(
				"conflict",
				"An organization needs at least one owner.",
				409,
			),
		);
		api.members.mockResolvedValue({
			items: [member("ann", "admin"), member("bob", "owner")],
			next: null,
		});
		await render("owner");
		await pickRole("Bob", "Admin");
		expect(api.setRole).toHaveBeenCalledWith("bob", "admin");
		expect(menuOpen()).toBe(false);
		expect(host.querySelector("#person-bob [role=alert]")?.textContent).toBe(
			"Bob is the last owner. Make someone else an owner first.",
		);
	});

	it("asks before you lower your own role, then tells the app who you are now", async () => {
		const onSelfChanged = vi.fn();
		api.setRole.mockResolvedValue(member("ann", "member"));
		await render("owner", onSelfChanged);
		await pickRole("Ann", "Member");
		expect(api.setRole).not.toHaveBeenCalled();
		const dialog = document.querySelector("[role=alertdialog]");
		expect(dialog?.textContent).toContain("Make yourself member?");
		expect(dialog?.textContent).toContain(
			"You'll no longer be able to invite people",
		);
		expect(dialog?.contains(document.activeElement)).toBe(true);

		await act(async () => dialogButton("Make me member")?.click());
		await settle();
		expect(api.setRole).toHaveBeenCalledWith("ann", "member");
		expect(onSelfChanged).toHaveBeenCalledOnce();
	});

	it("keeps your role when you back out of the confirm", async () => {
		const onSelfChanged = vi.fn();
		await render("owner", onSelfChanged);
		await pickRole("Ann", "Admin");
		await act(async () => dialogButton("Keep my role")?.click());
		await settle();
		expect(document.querySelector("[role=alertdialog]")).toBeNull();
		expect(api.setRole).not.toHaveBeenCalled();
		expect(onSelfChanged).not.toHaveBeenCalled();
	});

	it("raises someone else's role without a confirm", async () => {
		api.setRole.mockResolvedValue(member("bob", "owner"));
		await render("owner");
		await pickRole("Bob", "Owner");
		expect(document.querySelector("[role=alertdialog]")).toBeNull();
		expect(api.setRole).toHaveBeenCalledWith("bob", "owner");
	});
});

describe("show more", () => {
	it("shows a failed page as a visible alert", async () => {
		const { ApiError } = await import("#/lib/api/index.ts");
		api.members
			.mockResolvedValueOnce({ items: [member("ann", "owner")], next: "ann" })
			.mockRejectedValueOnce(
				new ApiError(
					"internal",
					"Something went wrong. Please try again.",
					500,
				),
			);
		await render("owner");
		await act(async () =>
			[...host.querySelectorAll("button")]
				.find((b) => b.textContent === "Show more")
				?.click(),
		);
		expect(host.querySelector("section [role=alert]")?.textContent).toBe(
			"Something went wrong. Try again.",
		);
	});
});
