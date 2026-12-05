// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Me, Role, Team } from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({
	rename: vi.fn(),
	setAvatar: vi.fn(),
	updateBot: vi.fn(),
	agents: vi.fn(),
	byId: vi.fn(),
	teams: vi.fn(),
	invalidate: vi.fn(),
	reload: vi.fn(),
	done: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			agents: mocks.agents,
			directory: { byId: mocks.byId },
			agent: { rename: mocks.rename, setAvatar: mocks.setAvatar },
			org: {
				teams: mocks.teams,
				team: { agents: { update: mocks.updateBot } },
			},
		},
	};
});
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	useRouter: () => ({ invalidate: mocks.invalidate }),
}));
// the characters load their drawings; a plain mark is enough here
vi.mock("#/components/agent/agent-avatar.tsx", async (real) => ({
	...(await real<object>()),
	AgentAvatar: () => createElement("span"),
}));

const { AgentEdit, AgentSettingsView } = await import("./agent-edit.tsx");
const { ApiError } = await import("#/lib/api/index.ts");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ann = { id: "ann", name: "Ann", email: null };
const juno: Agent = {
	id: "agt_ann",
	name: "Juno",
	kind: "personal",
	owner: ann,
	enabled: true,
	avatar: "planet-pal",
};
const ops: Agent = {
	id: "agt_ops",
	name: "Ops bot",
	kind: "team",
	owner: { id: "eng", name: "Engineering" },
	enabled: true,
	avatar: "lunar-owl",
};
const me = (role: Role): Me => ({
	person: ann,
	org: { id: "org_1", name: "Acme", summary: null },
	orgs: [],
	mfa_enabled: false,
	is_admin: role !== "member",
	role,
	teams: [{ id: "eng", name: "Engineering" }],
});
const team = (can_manage: boolean): Team => ({
	id: "eng",
	name: "Engineering",
	source: "manual",
	members: 3,
	approvals: "any_member",
	is_admin: can_manage,
	can_manage,
});

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	for (const m of Object.values(mocks)) m.mockReset();
});
afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	document.body.innerHTML = "";
});

async function render(node: ReactNode) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root.render(node));
}

const edit = (
	agent: Agent,
	who = me("member"),
	teams: Team[] | null = null,
): ReactNode =>
	createElement(AgentEdit, {
		profile: { agent, teams },
		me: who,
		state: "idle",
		onDone: mocks.done,
		onReload: mocks.reload,
	});

const button = (text: string) =>
	[...host.querySelectorAll("button")].find((b) => b.textContent === text);
const field = (id: string) =>
	document.getElementById(id) as HTMLInputElement | null;
async function type(id: string, to: string) {
	const el = field(id);
	if (!el) throw new Error(`no ${id}`);
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(el, to);
		el.dispatchEvent(new Event("input", { bubbles: true }));
	});
}
const save = () => act(async () => host.querySelector("form")?.requestSubmit());
const character = (name: string) =>
	host.querySelector(`button[aria-label="${name}"]`) as HTMLButtonElement;

describe("the agent's settings", () => {
	it("shows the agent's name, a line under it and the 30 characters, the picked one pressed", async () => {
		await render(edit(juno));
		expect(host.querySelector("h2")?.textContent).toBe("Juno");
		expect(host.textContent).toContain(
			"Changes apply to new tasks right away.",
		);
		expect(field("agent-edit-name")?.value).toBe("Juno");
		expect(host.querySelectorAll("fieldset button[aria-pressed]")).toHaveLength(
			30,
		);
		expect(character("Planet Pal").getAttribute("aria-pressed")).toBe("true");
		// nothing changed yet: nothing to save
		expect(
			(button("Save changes") as HTMLButtonElement).getAttribute(
				"aria-disabled",
			),
		).toBe("true");
	});

	it("narrows the characters by name", async () => {
		await render(edit(juno));
		const search = host.querySelector(
			"input[aria-label='Search characters']",
		) as HTMLInputElement;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(search, "moon");
			search.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const names = [
			...host.querySelectorAll("fieldset button[aria-pressed]"),
		].map((b) => b.getAttribute("aria-label"));
		expect(names.length).toBeGreaterThan(0);
		for (const n of names) expect(n?.toLowerCase()).toContain("moon");
		// each named once: no title repeating its label
		expect(host.querySelector("fieldset button[title]")).toBeNull();
	});

	it("saves a new name and character through the API, then reloads", async () => {
		mocks.rename.mockResolvedValue({ ...juno, name: "Nova" });
		mocks.setAvatar.mockResolvedValue({ ...juno, avatar: "moon-fox" });
		await render(edit(juno));
		await type("agent-edit-name", "Nova");
		await act(async () => character("Moon Fox").click());
		expect(character("Moon Fox").getAttribute("aria-pressed")).toBe("true");
		await save();
		expect(mocks.rename).toHaveBeenCalledWith("agt_ann", "Nova");
		expect(mocks.setAvatar).toHaveBeenCalledWith("agt_ann", "moon-fox");
		expect(mocks.updateBot).not.toHaveBeenCalled();
		expect(host.querySelector("output")?.textContent).toBe("Saved.");
		expect(mocks.invalidate).toHaveBeenCalled();
		expect(mocks.reload).toHaveBeenCalled();
	});

	it("saves only what changed", async () => {
		mocks.setAvatar.mockResolvedValue({ ...juno, avatar: "rocket" });
		await render(edit(juno));
		await act(async () => character("Rocket").click());
		await save();
		expect(mocks.rename).not.toHaveBeenCalled();
		expect(mocks.setAvatar).toHaveBeenCalledWith("agt_ann", "rocket");
	});

	it("has no Job or Pause for a personal agent", async () => {
		await render(edit(juno));
		expect(field("agent-edit-job")).toBeNull();
		expect(button("Pause")).toBeUndefined();
	});

	it("gives a bot's team admin its Job and Pause, saving the job on the bot", async () => {
		mocks.updateBot.mockResolvedValue({ ...ops, description: "Ships it" });
		await render(edit(ops, me("member"), [team(true)]));
		expect(button("Pause")).toBeDefined();
		await type("agent-edit-job", "Ships it");
		await save();
		expect(mocks.updateBot).toHaveBeenCalledWith("eng", "agt_ops", {
			description: "Ships it",
		});
		// a team admin who isn't an org admin may not rename it or change its look
		expect(field("agent-edit-name")?.disabled).toBe(true);
		expect(mocks.rename).not.toHaveBeenCalled();
	});

	it("shows a plain member a bot's job read-only, with who can change it, and no Pause", async () => {
		await render(
			edit({ ...ops, description: "Ships the docs" }, me("member"), [
				team(false),
			]),
		);
		expect(host.textContent).toContain("Ships the docs");
		expect(field("agent-edit-job")?.disabled).toBe(true);
		expect(host.textContent).toContain("Only this team's admins");
		expect(button("Pause")).toBeUndefined();
		expect(button("Save changes")).toBeUndefined();
	});

	it("collapses on Done", async () => {
		await render(edit(juno));
		await act(async () => button("Done")?.click());
		expect(mocks.done).toHaveBeenCalled();
		expect(mocks.rename).not.toHaveBeenCalled();
	});
});

describe("the agent's settings refused", () => {
	it("says what's wrong with a name the core refuses, and keeps the field", async () => {
		mocks.rename.mockRejectedValue(new ApiError("invalid_input", "Bad.", 400));
		await render(edit(juno));
		await type("agent-edit-name", "x‮");
		await save();
		expect(
			document.getElementById("agent-edit-name-error")?.textContent,
		).toContain("1 to 40 characters");
		expect(field("agent-edit-name")?.disabled).toBe(false);
		expect(mocks.invalidate).not.toHaveBeenCalled();
	});

	it("says to wait after too many changes", async () => {
		mocks.setAvatar.mockRejectedValue(
			new ApiError("rate_limited", "Slow down.", 429),
		);
		await render(edit(juno));
		await act(async () => character("Rocket").click());
		await save();
		expect(host.querySelector("[role=alert]")?.textContent).toContain(
			"Too many changes. Try again",
		);
	});

	it("turns read-only once the core refuses with a 403, saying who may", async () => {
		mocks.rename.mockRejectedValue(new ApiError("forbidden", "No.", 403));
		// an admin is offered the form for a bot; the core has the last word
		await render(edit(ops, me("admin")));
		await type("agent-edit-name", "Ops");
		await save();
		expect(field("agent-edit-name")?.disabled).toBe(true);
		expect(host.textContent).toContain(
			"Only its owner, or an org owner or admin, can rename this agent.",
		);
		expect(host.querySelector("fieldset")).toBeNull();
	});
});

describe("the agent's settings loading", () => {
	const view = (id: string, name: string) =>
		createElement(AgentSettingsView, {
			id,
			name,
			state: "idle",
			me: me("member"),
			onDone: mocks.done,
		});

	it("says it's loading meanwhile", async () => {
		mocks.agents.mockReturnValue(new Promise(() => {}));
		await render(view("agt_ann", "Juno"));
		expect(host.textContent).toContain("Loading Juno…");
	});

	it("reads an agent the viewer can't use from the directory", async () => {
		mocks.agents.mockResolvedValue({ items: [] });
		mocks.byId.mockResolvedValue({
			status: "resolved",
			pick: {
				kind: "agent",
				id: "agt_x",
				name: "Helper",
				agent_kind: "personal",
				owner: { kind: "member", id: "bo", name: "Bo" },
			},
		});
		await render(view("agt_x", "Helper"));
		expect(mocks.byId).toHaveBeenCalledWith("agent", "agt_x");
		expect(host.querySelector("h2")?.textContent).toBe("Helper");
		// someone else's agent: nothing here to change
		expect(field("agent-edit-name")?.disabled).toBe(true);
	});

	it("says why it didn't load, and tries again", async () => {
		mocks.agents
			.mockRejectedValueOnce(new ApiError("internal", "Oops.", 500))
			.mockResolvedValue({ items: [juno] });
		await render(view("agt_ann", "Juno"));
		expect(host.querySelector("[role=alert]")).not.toBeNull();
		await act(async () => button("Try again")?.click());
		expect(mocks.agents).toHaveBeenCalledTimes(2);
		expect(host.querySelector("h2")?.textContent).toBe("Juno");
	});
});
