// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	DirectoryNode,
	Me,
	Role,
	Team,
	TeamDetail,
	TeamMember,
} from "#/lib/api/index.ts";

const api = vi.hoisted(() => ({
	teams: vi.fn(),
	search: vi.fn(),
	get: vi.fn(),
	create: vi.fn(),
	update: vi.fn(),
	delete: vi.fn(),
	addMember: vi.fn(),
	setMember: vi.fn(),
	removeMember: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			directory: { search: api.search },
			org: {
				teams: api.teams,
				team: {
					get: api.get,
					create: api.create,
					update: api.update,
					delete: api.delete,
					addMember: api.addMember,
					setMember: api.setMember,
					removeMember: api.removeMember,
				},
			},
		},
	};
});

// A link as the router would write its address.
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	Link: ({ to, children, ...rest }: { to: string; children: ReactNode }) =>
		createElement("a", { ...rest, href: to }, children),
}));

const { Teams } = await import("./teams-section.tsx");
const { ApiError } = await import("#/lib/api/index.ts");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const person = (
	id: string,
	role: TeamMember["role"] = "member",
	approver = false,
): TeamMember => ({
	id,
	name: `${id[0].toUpperCase()}${id.slice(1)}`,
	email: `${id}@example.com`,
	role,
	approver,
});

const team = (over: Partial<TeamDetail> = {}): TeamDetail => ({
	id: "eng",
	name: "Engineering",
	source: "manual",
	approvals: "any_member",
	bots_answer_org: false,
	is_admin: false,
	can_manage: true,
	members: [person("ann", "admin"), person("bob"), person("cy")],
	...over,
});

const summary = (t: TeamDetail): Team => ({
	...t,
	members: t.members.length,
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

const eng = team();
const ops = team({
	id: "ops",
	name: "Operations",
	source: "directory",
	members: [person("ann"), person("dee")],
});

beforeEach(() => {
	for (const f of Object.values(api)) f.mockReset();
	api.teams.mockResolvedValue({ items: [summary(eng), summary(ops)] });
	api.get.mockImplementation(async (id: string) => (id === "ops" ? ops : eng));
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	document.body.innerHTML = "";
});

const settle = () =>
	act(async () => {
		await new Promise((r) => setTimeout(r, 50));
	});

async function render(role: Role) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root.render(createElement(Teams, { me: me(role) }));
	});
}

const buttons = (label: RegExp) =>
	[...document.querySelectorAll("button")].filter((b) =>
		label.test(b.getAttribute("aria-label") ?? b.textContent ?? ""),
	);
const switches = () =>
	[...host.querySelectorAll("[role=switch]")].map((s) =>
		s.getAttribute("aria-label"),
	);

async function openTeam(id: string) {
	await act(async () =>
		(host.querySelector(`#team-${id}`) as HTMLButtonElement).click(),
	);
	await settle();
}

async function pickTeamRole(name: string, role: string) {
	await act(async () =>
		buttons(new RegExp(`^Team role for ${name}:`))[0].click(),
	);
	await settle();
	const item = [
		...document.querySelectorAll<HTMLElement>("[role=menuitemradio]"),
	].find((el) => el.textContent?.startsWith(role));
	expect(item, `${role} in ${name}'s menu`).toBeDefined();
	await act(async () => item?.click());
	await settle();
}

const dialogButton = (text: string) =>
	[
		...document.querySelectorAll<HTMLButtonElement>(
			"[role=alertdialog] button, [role=dialog] button",
		),
	].find((b) => b.textContent === text);

describe("the list", () => {
	it("shows each team's source, size and approvals rule", async () => {
		await render("member");
		const rows = [...host.querySelectorAll("li")].map((li) => li.textContent);
		expect(rows[0]).toContain("Engineering");
		expect(rows[0]).toContain("3 members · Anyone in the team approves");
		expect(rows[0]).not.toContain("Managed by your directory");
		expect(rows[1]).toContain("Managed by your directory");
	});

	it("points to the teams' own pages", async () => {
		await render("member");
		const link = [...host.querySelectorAll("a")].find(
			(a) => a.textContent === "Teams now have their own pages",
		);
		expect(link?.getAttribute("href")).toBe("/teams");
	});

	it("offers Create team only to org owners and admins", async () => {
		await render("member");
		expect(buttons(/^Create team$/)).toHaveLength(0);
		await act(async () => root.unmount());
		host.remove();
		await render("admin");
		expect(buttons(/^Create team$/)).toHaveLength(1);
	});
});

describe("controls per viewer", () => {
	it("shows a team read-only to someone who can't manage it", async () => {
		api.get.mockResolvedValue(team({ can_manage: false }));
		await render("member");
		await openTeam("eng");
		expect(buttons(/^Team role for/)).toHaveLength(0);
		expect(switches()).toEqual([]);
		expect(buttons(/^(Rename|Delete|Add people)$/)).toHaveLength(0);
		expect(buttons(/^Remove /)).toHaveLength(0);
		expect(host.querySelector("[role=radiogroup]")).toBeNull();
		expect(host.textContent).toContain("Anyone in the team approves.");
		expect(host.textContent).toContain("Team admin");
		expect(host.textContent).toContain(
			"Only this team's members' agents can ask its bots.",
		);
		expect(host.textContent).toContain(
			"Only this team's admins and org admins can change this.",
		);
	});

	it("gives an org admin every control on a team made here", async () => {
		await render("admin");
		await openTeam("eng");
		expect(buttons(/^(Rename|Delete|Add people)$/)).toHaveLength(3);
		expect(buttons(/^Team role for/)).toHaveLength(3);
		expect(switches()).toEqual([
			"Team bots answer anyone in the org",
			"Approver: Ann",
			"Approver: Bob",
			"Approver: Cy",
		]);
		expect(buttons(/^Remove .* from Engineering$/)).toHaveLength(3);
	});

	it("gives a team admin everything but Delete", async () => {
		api.get.mockResolvedValue(team({ is_admin: true }));
		await render("member");
		await openTeam("eng");
		expect(buttons(/^Delete$/)).toHaveLength(0);
		expect(buttons(/^(Rename|Add people)$/)).toHaveLength(2);
		expect(switches()).toHaveLength(4);
	});

	it("keeps a directory team's name and members, but not its roles, read-only", async () => {
		await render("owner");
		await openTeam("ops");
		expect(host.textContent).toContain(
			"Its name and members come from your directory",
		);
		expect(buttons(/^(Rename|Delete|Add people)$/)).toHaveLength(0);
		expect(buttons(/^Remove /)).toHaveLength(0);
		expect(buttons(/^Team role for/)).toHaveLength(2);
		expect(switches()).toHaveLength(3);
		expect(host.querySelector("[role=radiogroup]")).not.toBeNull();
	});

	it("puts focus on the team's name when it opens, and back on its row after", async () => {
		await render("admin");
		await openTeam("eng");
		expect(document.activeElement?.id).toBe("team-h");
		await act(async () => buttons(/^All teams$/)[0].click());
		await settle();
		expect(document.activeElement?.id).toBe("team-eng");
	});
});

describe("team bots answering the org", () => {
	const answers = () =>
		host.querySelector<HTMLElement>(
			'[role=switch][aria-label="Team bots answer anyone in the org"]',
		);

	it("turns it on, says so, and shows the core's answer", async () => {
		api.update.mockResolvedValue(team({ bots_answer_org: true }));
		await render("admin");
		await openTeam("eng");
		expect(answers()?.getAttribute("aria-checked")).toBe("false");
		await act(async () => answers()?.click());
		await settle();
		expect(api.update).toHaveBeenCalledWith("eng", { bots_answer_org: true });
		expect(answers()?.getAttribute("aria-checked")).toBe("true");
		expect(host.textContent).toContain(
			"Anyone's agent in Acme can ask this team's bots.",
		);
		expect(host.textContent).toContain(
			"Engineering's bots now answer anyone in Acme.",
		);
	});

	it("says why when the core refuses", async () => {
		api.update.mockRejectedValue(new ApiError("forbidden", "No", 403));
		await render("admin");
		await openTeam("eng");
		await act(async () => answers()?.click());
		await settle();
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"Only this team's admins and org admins can change it.",
		);
		expect(answers()?.getAttribute("aria-checked")).toBe("false");
	});
});

describe("approver and role controls", () => {
	it("adds an approver on an approvers-only team without asking", async () => {
		api.get.mockResolvedValue(team({ approvals: "approvers" }));
		api.setMember.mockResolvedValue(person("cy", "member", true));
		await render("admin");
		await openTeam("eng");
		const cy = host.querySelector<HTMLElement>('[aria-label="Approver: Cy"]');
		await act(async () => cy?.click());
		await settle();
		expect(document.querySelector("[role=alertdialog]")).toBeNull();
		expect(api.setMember).toHaveBeenCalledWith("eng", "cy", {
			approver: true,
		});
		expect(api.get).toHaveBeenCalledTimes(2);
		expect(host.querySelector("output")?.textContent).toBe(
			"Cy can now approve for Engineering's bots.",
		);
	});

	it("warns before the first approver makes an any-member team approvers-only", async () => {
		const narrowed = team({
			approvals: "approvers",
			members: [
				person("ann", "admin"),
				person("bob"),
				person("cy", "member", true),
			],
		});
		api.get.mockResolvedValueOnce(eng).mockResolvedValue(narrowed);
		api.setMember.mockResolvedValue(person("cy", "member", true));
		await render("admin");
		await openTeam("eng");
		const cy = host.querySelector<HTMLElement>('[aria-label="Approver: Cy"]');
		await act(async () => cy?.click());
		await settle();
		// nothing changes until they agree
		expect(api.setMember).not.toHaveBeenCalled();
		const dialog = document.querySelector("[role=alertdialog]");
		expect(dialog?.textContent).toContain("Make Cy an approver?");
		expect(dialog?.textContent).toContain(
			"Only approvers will approve for Engineering's bots. Ann and Bob will no longer be able to approve.",
		);

		await act(async () => dialogButton("Only approvers")?.click());
		await settle();
		expect(api.setMember).toHaveBeenCalledWith("eng", "cy", {
			approver: true,
		});
		// the reloaded team shows what the core did: approvers only
		const checked = host.querySelector('[role=radio][aria-checked="true"]');
		expect(checked?.closest("label")?.textContent).toContain(
			"Only approvers approve",
		);
		expect(host.querySelector("output")?.textContent).toBe(
			"Cy is an approver. Only approvers approve for Engineering's bots now.",
		);
	});

	it("changes nothing when the warning is turned down", async () => {
		await render("admin");
		await openTeam("eng");
		const cy = host.querySelector<HTMLElement>('[aria-label="Approver: Cy"]');
		await act(async () => cy?.click());
		await settle();
		await act(async () => dialogButton("Keep it open to all")?.click());
		await settle();
		expect(api.setMember).not.toHaveBeenCalled();
		expect(cy?.getAttribute("aria-checked")).toBe("false");
	});

	it("says in the any-member option that an approver narrows it", async () => {
		await render("admin");
		await openTeam("eng");
		expect(host.textContent).toContain(
			"Marking anyone Approver switches the team to approvers only.",
		);
	});

	it("makes Bob a team admin with the menu closed", async () => {
		api.setMember.mockResolvedValue(person("bob", "admin"));
		await render("admin");
		await openTeam("eng");
		await pickTeamRole("Bob", "Team admin");
		expect(api.setMember).toHaveBeenCalledWith("eng", "bob", { role: "admin" });
		expect(document.querySelector("[role=menu]")).toBeNull();
	});

	it("shows a refusal under the row", async () => {
		api.setMember.mockRejectedValue(new ApiError("forbidden", "No", 403));
		await render("admin");
		await openTeam("eng");
		await pickTeamRole("Bob", "Team admin");
		expect(
			host.querySelector("#team-member-bob [role=alert]")?.textContent,
		).toBe("Only this team's admins and org admins can change it.");
	});

	it("asks a team admin before they step down, then steps down", async () => {
		api.get.mockResolvedValue(team({ is_admin: true }));
		api.setMember.mockResolvedValue(person("ann"));
		await render("member");
		await openTeam("eng");
		await pickTeamRole("Ann", "Member");
		expect(api.setMember).not.toHaveBeenCalled();
		const dialog = document.querySelector("[role=alertdialog]");
		expect(dialog?.textContent).toContain(
			"You'll no longer manage Engineering",
		);
		await act(async () => dialogButton("Step down")?.click());
		await settle();
		expect(api.setMember).toHaveBeenCalledWith("eng", "ann", {
			role: "member",
		});
	});

	it("doesn't ask an org admin, who keeps managing every team", async () => {
		api.setMember.mockResolvedValue(person("ann"));
		await render("admin");
		await openTeam("eng");
		await pickTeamRole("Ann", "Member");
		expect(document.querySelector("[role=alertdialog]")).toBeNull();
		expect(api.setMember).toHaveBeenCalledWith("eng", "ann", {
			role: "member",
		});
	});

	it("switches the approvals rule and warns when no one can approve", async () => {
		api.update.mockResolvedValue(team({ approvals: "approvers" }));
		await render("admin");
		await openTeam("eng");
		const radio = [...host.querySelectorAll<HTMLElement>("[role=radio]")].find(
			(r) =>
				r.closest("label")?.textContent?.startsWith("Only approvers approve"),
		);
		await act(async () => radio?.click());
		await settle();
		expect(api.update).toHaveBeenCalledWith("eng", { approvals: "approvers" });
		expect(host.textContent).toContain(
			"No one is an approver yet, so no one can approve",
		);
	});
});

describe("delete", () => {
	it("says the bots are disabled, then deletes and focuses the next team", async () => {
		api.delete.mockResolvedValue(undefined);
		await render("admin");
		await openTeam("eng");
		await act(async () => buttons(/^Delete$/)[0].click());
		await settle();
		const dialog = document.querySelector("[role=alertdialog]");
		expect(dialog?.textContent).toContain("Delete Engineering?");
		expect(dialog?.textContent).toContain(
			"Its bots are disabled, and their grants and unanswered approvals go with them. Access granted to the team goes too. The people in it stay in the organization.",
		);
		api.teams.mockResolvedValue({ items: [summary(ops)] });
		await act(async () => dialogButton("Delete team")?.click());
		await settle();
		expect(api.delete).toHaveBeenCalledWith("eng");
		expect(document.activeElement?.id).toBe("team-ops");
		expect(host.querySelector("output")?.textContent).toBe(
			"Engineering was deleted.",
		);
	});

	it("keeps the dialog open with the reason when refused", async () => {
		api.delete.mockRejectedValue(
			new ApiError(
				"conflict",
				"This team is managed by your directory; change it there.",
				409,
			),
		);
		await render("admin");
		await openTeam("eng");
		await act(async () => buttons(/^Delete$/)[0].click());
		await settle();
		await act(async () => dialogButton("Delete team")?.click());
		await settle();
		expect(
			document.querySelector("[role=alertdialog] [role=alert]")?.textContent,
		).toBe("This team is managed by your directory; change it there.");
	});
});

describe("create", () => {
	it("shows a taken name plainly", async () => {
		api.create.mockRejectedValue(
			new ApiError("conflict", "Another team already has this name.", 409),
		);
		await render("admin");
		await act(async () => buttons(/^Create team$/)[0].click());
		await settle();
		expect(document.activeElement?.id).toBe("team-name");
		const input = document.getElementById("team-name") as HTMLInputElement;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(input, "Engineering");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => dialogButton("Create team")?.click());
		await settle();
		expect(api.create).toHaveBeenCalledWith("Engineering");
		expect(document.getElementById("team-name-error")?.textContent).toBe(
			"Another team is already called “Engineering”.",
		);
	});
});

describe("add people", () => {
	const longSettle = () =>
		act(async () => {
			await new Promise((r) => setTimeout(r, 300));
		});

	const member = (id: string): DirectoryNode => ({
		kind: "member",
		id,
		name: `${id[0].toUpperCase()}${id.slice(1)}`,
		role: "member",
		teams: [],
	});

	async function search(text: string) {
		await act(async () => buttons(/^Add people$/)[0].click());
		await settle();
		await act(async () => {
			const input = document.querySelector<HTMLInputElement>(
				"[role=dialog] [role=combobox]",
			);
			if (!input) throw new Error("no search box");
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(input, text);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await longSettle();
	}

	it("finds people through the directory, leaves out who's in the team, and adds", async () => {
		api.search.mockResolvedValue({
			items: [member("bob"), member("zoe")],
		});
		api.addMember.mockResolvedValue({ ...person("zoe") });
		await render("admin");
		await openTeam("eng");
		await search("o");
		expect(api.search).toHaveBeenCalledWith("o", "member");
		const options = [
			...document.querySelectorAll<HTMLElement>("[role=dialog] [role=option]"),
		];
		// Bob is already in Engineering
		expect(options.map((o) => o.textContent)).toEqual(["ZoePerson"]);
		await act(async () => options[0].click());
		await act(async () => dialogButton("Add")?.click());
		await settle();
		expect(api.addMember).toHaveBeenCalledWith("eng", "zoe");
		expect(document.querySelector("[role=dialog]")).toBeNull();
	});

	it("says when everyone found is already in the team", async () => {
		api.search.mockResolvedValue({ items: [member("bob")] });
		await render("admin");
		await openTeam("eng");
		await search("bob");
		expect(document.querySelector("[role=dialog]")?.textContent).toContain(
			"No one else matches.",
		);
	});

	it("shows a failed search instead of Searching", async () => {
		api.search.mockRejectedValue(
			new ApiError("internal", "Something went wrong. Try again.", 500),
		);
		await render("admin");
		await openTeam("eng");
		await search("zoe");
		const dialog = document.querySelector("[role=dialog]");
		expect(dialog?.textContent).not.toContain("Searching");
		expect(dialog?.querySelector("[role=alert]")?.textContent).toBe(
			"Something went wrong. Try again.",
		);
	});
});
