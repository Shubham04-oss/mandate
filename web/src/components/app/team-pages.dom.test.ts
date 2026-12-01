// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	Me,
	Role,
	Team,
	TeamDetail,
	TeamMember,
} from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({
	create: vi.fn(),
	invalidate: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return { ...mod, api: { org: { team: { create: mocks.create } } } };
});
// A link as the router would write its address, so the test reads where each one goes.
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	Link: ({
		to,
		params = {},
		search,
		children,
		...rest
	}: {
		to: string;
		params?: Record<string, string>;
		search?: unknown;
		children: ReactNode;
	}) =>
		createElement(
			"a",
			{
				...rest,
				href: Object.entries(params).reduce(
					(path, [k, v]) => path.replace(`$${k}`, v),
					to,
				),
				"data-search":
					typeof search === "function" ? JSON.stringify(search({})) : undefined,
			},
			children,
		),
	useRouter: () => ({ invalidate: mocks.invalidate }),
}));

const { TeamsList, TeamView, TeamUnavailable } = await import(
	"./team-pages.tsx"
);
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
	is_admin: false,
	can_manage: false,
	members: [person("ann", "admin", true), person("bob")],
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
	teams: [{ id: "eng", name: "Engineering" }],
});

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	mocks.create.mockReset();
	mocks.invalidate.mockReset();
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

async function render(node: ReactNode) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root.render(node));
}

const buttons = (label: RegExp) =>
	[...document.querySelectorAll("button")].filter((b) =>
		label.test(b.getAttribute("aria-label") ?? b.textContent ?? ""),
	);
const links = () =>
	[...host.querySelectorAll("a")].map((a) => [
		a.textContent,
		a.getAttribute("href"),
	]);

const ops = team({
	id: "ops",
	name: "Operations",
	source: "directory",
	approvals: "approvers",
	members: [person("dee")],
});

describe("the Teams page", () => {
	it("lists each team with its size and approvals rule, linking to its page", async () => {
		await render(
			createElement(TeamsList, {
				teams: [summary(team({ is_admin: true })), summary(ops)],
				me: me("member"),
				onCreated: () => {},
			}),
		);
		const rows = [...host.querySelectorAll("li")].map((li) => li.textContent);
		expect(rows[0]).toContain("2 members · Anyone in the team approves");
		expect(rows[0]).toContain("You're a team admin");
		expect(rows[1]).toContain("1 member · Only approvers approve");
		expect(rows[1]).toContain("Managed by your directory");
		expect(
			[...host.querySelectorAll("li a")].map((a) => a.getAttribute("href")),
		).toEqual(["/teams/eng", "/teams/ops"]);
	});

	it("says when there are no teams yet", async () => {
		await render(
			createElement(TeamsList, {
				teams: [],
				me: me("member"),
				onCreated: () => {},
			}),
		);
		expect(host.textContent).toContain("No teams yet.");
		expect(host.querySelector("li")).toBeNull();
	});

	it("offers New team only to org owners and admins", async () => {
		await render(
			createElement(TeamsList, {
				teams: [],
				me: me("member"),
				onCreated: () => {},
			}),
		);
		expect(buttons(/^New team$/)).toHaveLength(0);
		await act(async () => root.unmount());
		host.remove();
		await render(
			createElement(TeamsList, {
				teams: [],
				me: me("admin"),
				onCreated: () => {},
			}),
		);
		expect(buttons(/^New team$/)).toHaveLength(1);
	});

	async function createTeam(name: string) {
		await act(async () => buttons(/^New team$/)[0].click());
		await settle();
		const input = document.getElementById("team-name") as HTMLInputElement;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(input, name);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const submit = [
			...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button"),
		].find((b) => b.textContent === "Create team");
		await act(async () => submit?.click());
		await settle();
	}

	it("creates a team through the same dialog as Settings, then opens it", async () => {
		const made = team({ id: "design", name: "Design", members: [] });
		mocks.create.mockResolvedValue(made);
		const onCreated = vi.fn();
		await render(
			createElement(TeamsList, { teams: [], me: me("owner"), onCreated }),
		);
		await createTeam("Design");
		expect(mocks.create).toHaveBeenCalledWith("Design");
		expect(onCreated).toHaveBeenCalledWith(made);
	});

	it("hides New team once the core refuses it", async () => {
		mocks.create.mockRejectedValue(
			new ApiError("forbidden", "Forbidden.", 403),
		);
		const onCreated = vi.fn();
		await render(
			createElement(TeamsList, { teams: [], me: me("admin"), onCreated }),
		);
		await createTeam("Design");
		expect(document.getElementById("team-name-error")?.textContent).toBe(
			"Only org owners and admins create teams, and team admins rename their own.",
		);
		expect(
			[...host.querySelectorAll("button")].filter(
				(b) => b.textContent === "New team",
			),
		).toHaveLength(0);
		expect(onCreated).not.toHaveBeenCalled();
	});
});

describe("a team's page", () => {
	it("shows its members and who approves, with nothing to change", async () => {
		await render(createElement(TeamView, { team: team(), me: me("member") }));
		expect(host.querySelector("h2")?.textContent).toBe("Engineering");
		expect(host.textContent).toContain("2 members");
		const rows = [...host.querySelectorAll("li")].map((li) => li.textContent);
		expect(rows[0]).toContain("Ann");
		expect(rows[0]).toContain("You");
		expect(rows[0]).toContain("Team admin · Approver");
		expect(rows[1]).toContain("Bob");
		expect(rows[1]).toContain("bob@example.com");
		expect(rows[1]).toContain("Member");
		expect(host.textContent).toContain("Anyone in the team approves");
		expect(host.querySelectorAll("button")).toHaveLength(0);
		expect(host.querySelector("[role=switch]")).toBeNull();
		// someone who can't manage it isn't sent to change it
		expect(links()).toEqual([["Teams", "/teams"]]);
	});

	it("sends someone who manages it to Settings to make changes", async () => {
		await render(
			createElement(TeamView, {
				team: team({ can_manage: true }),
				me: me("member"),
			}),
		);
		const manage = [...host.querySelectorAll("a")].find(
			(a) => a.textContent === "Manage in Settings",
		);
		expect(manage?.getAttribute("data-search")).toBe(
			JSON.stringify({ settings: "teams" }),
		);
	});

	it("warns when only approvers approve and there are none", async () => {
		await render(
			createElement(TeamView, {
				team: team({
					approvals: "approvers",
					members: [person("ann"), person("bob")],
				}),
				me: me("member"),
			}),
		);
		expect(host.textContent).toContain("Only approvers approve");
		expect(host.textContent).toContain(
			"No one is an approver yet, so no one can approve this team's bots' requests.",
		);
	});

	it("says when no one is in it yet", async () => {
		await render(
			createElement(TeamView, {
				team: team({ members: [] }),
				me: me("member"),
			}),
		);
		expect(host.textContent).toContain("No members");
		expect(host.textContent).toContain("No one is in this team yet.");
		expect(host.querySelector("li")).toBeNull();
	});
});

describe("when a team can't be shown", () => {
	it("says so plainly for a team the core refuses or doesn't know", async () => {
		await render(
			createElement(TeamUnavailable, {
				error: new ApiError("forbidden", "Forbidden.", 403),
				what: "team",
			}),
		);
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"You don't have access to this team.",
		);
		expect(links()).toEqual([["All teams", "/teams"]]);
		// nothing to retry: the answer won't change
		expect(buttons(/^Try again$/)).toHaveLength(0);
		await act(async () => root.unmount());
		host.remove();
		await render(
			createElement(TeamUnavailable, {
				error: new ApiError("not_found", "Not found.", 404),
				what: "team",
			}),
		);
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"This team doesn't exist, or it was deleted.",
		);
	});

	it("offers to try again when the list didn't load", async () => {
		await render(
			createElement(TeamUnavailable, {
				error: new ApiError("internal", "Something broke.", 500),
				what: "list",
			}),
		);
		await act(async () => buttons(/^Try again$/)[0].click());
		expect(mocks.invalidate).toHaveBeenCalled();
		await act(async () => root.unmount());
		host.remove();
		await render(
			createElement(TeamUnavailable, {
				error: new ApiError("forbidden", "Forbidden.", 403),
				what: "list",
			}),
		);
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"You don't have access to the teams here.",
		);
		expect(links()).toEqual([]);
	});
});
