// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ApiError,
	type AuditDetail,
	type AuditEntry,
	type Me,
} from "#/lib/api/index.ts";

const api = vi.hoisted(() => ({
	list: vi.fn(),
	get: vi.fn(),
	csv: vi.fn(),
	members: vi.fn(),
	teams: vi.fn(),
	byId: vi.fn(),
	toast: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: api.toast }));
vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			audit: { list: api.list, get: api.get, csv: api.csv },
			org: { members: api.members, teams: api.teams },
			directory: { byId: api.byId },
		},
	};
});

const { Audit, auditFilter } = await import("./audit-section.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const me: Me = {
	person: { id: "mem_ada", name: "Ada", email: "ada@example.com" },
	org: { id: "org_1", name: "Acme", summary: null },
	orgs: [],
	mfa_enabled: false,
	is_admin: true,
	role: "owner",
	teams: [],
};

const entry = (id: string, over: Partial<AuditEntry> = {}): AuditEntry => ({
	id,
	at: "2026-12-01T10:00:00Z",
	agent: "agt_orbit",
	member: "mem_nikhil",
	principal_kind: "member",
	tool: "web.read_page",
	decision: "run",
	reason: null,
	approval_id: null,
	approved_by: null,
	space: null,
	run: null,
	...over,
});

const names: Record<string, string> = {
	"member:mem_ada": "Ada",
	"member:mem_nikhil": "Nikhil",
	"member:mem_kabir": "Kabir",
	"agent:agt_orbit": "Orbit",
	"agent:agt_sales": "Sales bot",
};

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	for (const f of Object.values(api)) f.mockReset();
	api.list.mockResolvedValue({
		items: [
			entry("3", {
				agent: "admin-console",
				member: "mem_ada",
				tool: "audit.read",
				decision: "audit_read",
			}),
			entry("2", {
				agent: "agt_sales",
				member: "mem_kabir",
				decision: "refuse",
				reason: "not in the allow list",
			}),
			entry("1", { approval_id: "apv_1", approved_by: "mem_ada" }),
		],
		next: null,
	});
	api.members.mockResolvedValue({
		items: [{ id: "mem_kabir", name: "Kabir", email: null, role: "member" }],
		next: null,
	});
	api.teams.mockResolvedValue({ items: [] });
	api.byId.mockImplementation(async (kind: string, id: string) =>
		names[`${kind}:${id}`]
			? { status: "resolved", pick: { kind, id, name: names[`${kind}:${id}`] } }
			: { status: "none" },
	);
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
});

async function render() {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root.render(createElement(Audit, { me }));
	});
}

const button = (label: RegExp, scope: ParentNode = document) =>
	[...scope.querySelectorAll("button")].find((b) =>
		label.test(b.getAttribute("aria-label") ?? b.textContent ?? ""),
	);

async function choose(trigger: string, option: string) {
	await act(async () => button(new RegExp(`^${trigger}$`))?.click());
	await act(async () => {
		await new Promise((r) => setTimeout(r, 50));
	});
	const item = [
		...document.querySelectorAll<HTMLElement>("[role=option]"),
	].find((o) => o.textContent === option);
	expect(item).toBeDefined();
	await act(async () => item?.click());
}

describe("Audit log", () => {
	it("shows a non-admin only that admins can see it", async () => {
		api.list.mockRejectedValue(new ApiError("forbidden", "No", 403));
		await render();
		expect(host.textContent).toContain("Only admins can see the audit log.");
		expect(button(/Export CSV/)).toBeUndefined();
		expect(host.querySelector("ul")).toBeNull();
	});

	it("says each record in plain words, with names and no ids", async () => {
		await render();
		const rows = [...host.querySelectorAll("li button")].map(
			(b) => b.textContent,
		);
		expect(rows[0]).toContain("Ada read the audit log");
		expect(rows[1]).toContain("Sales bot tried to read a page");
		expect(rows[1]).toContain("Refused · For Kabir");
		expect(rows[2]).toContain("Orbit read a page");
		expect(rows[2]).toContain("Approved by Ada · For Nikhil");
		expect(host.textContent).not.toContain("agt_");
		expect(host.textContent).not.toContain("mem_");
	});

	it("falls back to plain words for someone the directory doesn't know", async () => {
		api.list.mockResolvedValue({
			items: [entry("9", { agent: "agt_gone", member: "mem_gone" })],
			next: null,
		});
		await render();
		expect(host.textContent).toContain("An agent read a page");
		expect(host.textContent).toContain("For Someone");
	});

	it("pages with Show more from the core's cursor", async () => {
		api.list.mockResolvedValueOnce({ items: [entry("60")], next: "60" });
		api.list.mockResolvedValueOnce({ items: [entry("59")], next: null });
		await render();
		await act(async () => button(/^Show more$/)?.click());
		expect(api.list).toHaveBeenLastCalledWith({ cursor: "60" });
		expect(host.querySelectorAll("li button")).toHaveLength(2);
		expect(button(/^Show more$/)).toBeUndefined();
	});

	it("says what went wrong and tries again", async () => {
		api.list.mockRejectedValueOnce(new ApiError("internal", "Broke", 500));
		await render();
		expect(host.querySelector("[role=alert]")).not.toBeNull();
		await act(async () => button(/^Try again$/)?.click());
		expect(host.querySelectorAll("li button")).toHaveLength(3);
	});

	it("says when nothing is recorded yet", async () => {
		api.list.mockResolvedValue({ items: [], next: null });
		await render();
		expect(host.textContent).toContain("Nothing has been recorded yet.");
		expect(button(/Clear filters/)).toBeUndefined();
	});

	it("filters by what happened, and offers to clear a filter that matches nothing", async () => {
		await render();
		api.list.mockResolvedValue({ items: [], next: null });
		await choose("What happened", "Refused");
		expect(api.list).toHaveBeenLastCalledWith({ decision: "refuse" });
		expect(host.textContent).toContain("Nothing matches these filters.");
		await act(async () => button(/^Clear filters$/)?.click());
		expect(api.list).toHaveBeenLastCalledWith({});
	});

	it("filters by a person from the org", async () => {
		await render();
		await choose("Who", "Kabir");
		expect(api.list).toHaveBeenLastCalledWith({ person: "mem_kabir" });
	});

	it("exports the filtered log as a file and says so", async () => {
		const url = vi.fn(() => "blob:audit");
		URL.createObjectURL = url;
		URL.revokeObjectURL = vi.fn();
		const click = vi
			.spyOn(HTMLAnchorElement.prototype, "click")
			.mockImplementation(() => {});
		api.csv.mockResolvedValue({ csv: "id\n", truncated: false, cap: 50000 });
		await render();
		await act(async () => button(/Export CSV/)?.click());
		expect(api.csv).toHaveBeenCalledWith({});
		expect(url).toHaveBeenCalled();
		expect(click).toHaveBeenCalled();
		expect(api.toast).toHaveBeenCalledWith("Audit log downloaded.");

		api.csv.mockResolvedValue({ csv: "id\n", truncated: true, cap: 50000 });
		await act(async () => button(/Export CSV/)?.click());
		expect(api.toast).toHaveBeenLastCalledWith(
			`Downloaded the newest ${(50000).toLocaleString()} records. Narrow the filters to get the rest.`,
		);

		api.csv.mockRejectedValue(new ApiError("forbidden", "No", 403));
		await act(async () => button(/Export CSV/)?.click());
		expect(api.toast).toHaveBeenCalledTimes(3);
		click.mockRestore();
	});

	it("opens a record without an approval straight from the row", async () => {
		await render();
		await act(async () =>
			(host.querySelectorAll("li button")[1] as HTMLElement).click(),
		);
		const dialog = document.querySelector("[role=dialog]");
		expect(dialog?.textContent).toContain("Sales bot tried to read a page");
		expect(dialog?.textContent).toContain("not in the allow list");
		expect(api.get).not.toHaveBeenCalled();
	});

	it("shows how a record's approval went", async () => {
		const detail: AuditDetail = {
			...entry("1", { approval_id: "apv_1", approved_by: "mem_ada" }),
			approval: {
				id: "apv_1",
				agent: "agt_orbit",
				tool: "web.read_page",
				requested_by: "mem_nikhil",
				requested_at: "2026-12-01T09:00:00Z",
				approved_by: "mem_ada",
				approved_at: "2026-12-01T09:30:00Z",
				denied_by: null,
				denied_at: null,
				decided_via: "web",
				expires_at: "2026-12-02T09:00:00Z",
				used_at: "2026-12-01T10:00:00Z",
				expired_at: null,
				run: null,
			},
			chain: [],
		};
		api.get.mockResolvedValue(detail);
		await render();
		await act(async () =>
			(host.querySelectorAll("li button")[2] as HTMLElement).click(),
		);
		expect(api.get).toHaveBeenCalledWith("1");
		const text = document.querySelector("[role=dialog]")?.textContent;
		expect(text).toContain("Asked by Nikhil");
		expect(text).toContain("Approved by Ada");
		expect(text).toContain("Used");
		expect(text).not.toContain("Waiting");
	});
	it("says an approval is still waiting, or gone, and retries a failed read", async () => {
		const pending = {
			id: "apv_1",
			agent: "agt_orbit",
			tool: "web.read_page",
			requested_by: "mem_nikhil",
			requested_at: "2026-12-01T09:00:00Z",
			approved_by: null,
			approved_at: null,
			denied_by: null,
			denied_at: null,
			decided_via: null,
			expires_at: "2026-12-02T09:00:00Z",
			used_at: null,
			expired_at: null,
			run: null,
		};
		const base = entry("1", { decision: "ask", approval_id: "apv_1" });
		api.list.mockResolvedValue({ items: [base], next: null });
		api.get.mockRejectedValueOnce(new ApiError("internal", "Broke", 500));
		api.get.mockResolvedValueOnce({ ...base, approval: pending, chain: [] });
		await render();
		await act(async () =>
			(host.querySelector("li button") as HTMLElement).click(),
		);
		const dialog = () => document.querySelector("[role=dialog]");
		expect(dialog()?.querySelector("[role=alert]")).not.toBeNull();
		await act(async () => button(/^Try again$/, dialog() ?? document)?.click());
		expect(dialog()?.textContent).toContain("Waiting for an answer until");

		api.get.mockResolvedValue({ ...base, approval: null, chain: [] });
		await act(async () => button(/^Close$/, dialog() ?? document)?.click());
		await act(async () =>
			(host.querySelector("li button") as HTMLElement).click(),
		);
		expect(dialog()?.textContent).toContain(
			"The approval is no longer on record.",
		);
	});
});

describe("auditFilter", () => {
	it("turns the choices into the core's filter", () => {
		const now = new Date(2026, 11, 8, 15, 0);
		expect(auditFilter({ who: "any", what: "any", when: "any" }, now)).toEqual(
			{},
		);
		expect(
			auditFilter({ who: "team:tm_growth", what: "ask", when: "7" }, now),
		).toEqual({
			team: "tm_growth",
			decision: "ask",
			from: new Date(2026, 11, 2).toISOString(),
		});
		expect(
			auditFilter({ who: "member:mem_ada", what: "any", when: "1" }, now).from,
		).toBe(new Date(2026, 11, 8).toISOString());
	});
});
