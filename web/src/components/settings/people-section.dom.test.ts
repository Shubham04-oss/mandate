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

async function render(role: Role) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root.render(createElement(People, { me: me(role) }));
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

	it("Invite focuses the email field, offers no owner to an admin, and maps a 409", async () => {
		const { ApiError } = await import("#/lib/api/index.ts");
		api.send.mockRejectedValue(new ApiError("conflict", "x", 409));
		await render("admin");
		await act(async () => buttons(/Invite people/)[0].click());
		await settle();
		const dialog = document.querySelector("[role=dialog]");
		expect(document.activeElement?.id).toBe("invite-email");
		expect(dialog?.textContent).toContain("Member");
		expect(dialog?.textContent).toContain("Admin");
		expect(dialog?.textContent).not.toContain("Owner");

		const input = document.getElementById("invite-email") as HTMLInputElement;
		await act(async () => {
			const set = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set;
			set?.call(input, "bob@example.com");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => dialogButton("Send invite")?.click());
		await settle();
		expect(api.send).toHaveBeenCalledWith("bob@example.com", "member");
		expect(document.getElementById("invite-error")?.textContent).toBe(
			"bob@example.com is already a member or already invited.",
		);
	});
});
