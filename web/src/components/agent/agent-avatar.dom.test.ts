// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	AgentAvatar,
	agentAvatarState,
	avatarName,
	parseArt,
	scopeCss,
} from "./agent-avatar.tsx";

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

type Props = Parameters<typeof AgentAvatar>[0];
const render = async (...avatars: Props[]) => {
	await act(async () =>
		root.render(
			createElement(
				Fragment,
				null,
				...avatars.map((p, i) => createElement(AgentAvatar, { key: i, ...p })),
			),
		),
	);
	// the drawing loads on demand
	await act(async () => {
		await new Promise((r) => setTimeout(r, 50));
	});
};
const drawings = () => [
	...host.querySelectorAll<SVGSVGElement>("svg[viewBox='0 0 64 64']"),
];

describe("AgentAvatar", () => {
	it("draws the character with the state as its root class", async () => {
		await render({ character: "moon-fox", state: "working" });
		const [svg] = drawings();
		expect(svg.classList.contains("aa-moon-fox")).toBe(true);
		expect(svg.classList.contains("working")).toBe(true);
		expect(svg.querySelector(".bob")).not.toBeNull();
		expect(host.querySelector("[data-check]")).toBeNull();
	});

	it("holds a small drawing still unless it is working; hero sizes move", async () => {
		await render(
			{ character: "moon-fox", state: "idle", size: 32 },
			{ character: "moon-fox", state: "sleeping", size: 47 },
			{ character: "moon-fox", state: "working", size: 32 },
			{ character: "moon-fox", state: "idle", size: 48 },
		);
		expect(drawings().map((svg) => svg.classList.contains("still"))).toEqual([
			true,
			true,
			false,
			false,
		]);
	});

	it("draws done as idle with a check", async () => {
		await render({ character: "lunar-owl", state: "done" });
		expect(drawings()[0].classList.contains("idle")).toBe(true);
		expect(host.querySelector("[data-check]")).not.toBeNull();
	});

	it("is an image named by its label, else hidden from assistive tech", async () => {
		await render(
			{ character: "rocket", label: "Atlas, working" },
			{ character: "rocket" },
		);
		const [named, plain] = [...host.children];
		expect(named.getAttribute("role")).toBe("img");
		expect(named.getAttribute("aria-label")).toBe("Atlas, working");
		expect(named.hasAttribute("aria-hidden")).toBe(false);
		expect(plain.getAttribute("aria-hidden")).toBe("true");
		expect(plain.hasAttribute("role")).toBe(false);
	});

	it("gives two drawings on one page their own ids, each referenced by its own", async () => {
		await render({ character: "star-kid" }, { character: "star-kid" });
		const ids = [...host.querySelectorAll("[id]")].map((e) => e.id);
		expect(ids).toHaveLength(2);
		expect(new Set(ids).size).toBe(2);
		for (const svg of drawings()) {
			const id = svg.querySelector("[id]")?.id;
			for (const use of svg.querySelectorAll("use"))
				expect(use.getAttribute("href")).toBe(`#${id}`);
		}
	});

	it("puts each character's stylesheet in once, scoped to that character", async () => {
		await render({ character: "rocket" }, { character: "rocket" });
		const sheets = document.head.querySelectorAll(
			"style[data-href='aa-rocket']",
		);
		expect(sheets).toHaveLength(1);
		expect(sheets[0].textContent).toContain(".aa-rocket.working .bob{");
	});
});

describe("scopeCss", () => {
	const css =
		".bob,.eo{transform-box:fill-box}.idle .bob{animation:float 3s infinite}" +
		"@keyframes float{50%{transform:translateY(-4px)}}" +
		"@media (prefers-reduced-motion:reduce){*{animation:none!important}}";

	it("puts state classes on the root, the rest inside it, and renames keyframes", () => {
		expect(scopeCss(css, "aa-x")).toBe(
			".aa-x .bob,.aa-x .eo{transform-box:fill-box}" +
				".aa-x.idle .bob{animation:aa-float 3s infinite}" +
				"@keyframes aa-float{50%{transform:translateY(-4px)}}" +
				"@media (prefers-reduced-motion:reduce){.aa-x *{animation:none!important}}",
		);
	});

	it("keeps reduced motion stopping every animation in the real drawings", async () => {
		await render({ character: "moon-mech", state: "working" });
		const sheet =
			document.head.querySelector("style[data-href='aa-moon-mech']")
				?.textContent ?? "";
		expect(sheet).toContain(
			"@media (prefers-reduced-motion:reduce){.aa-moon-mech *{animation:none!important}}",
		);
	});
});

describe("parseArt", () => {
	it("drops the root element and the style, and lists the ids", () => {
		const art = parseArt(
			'<svg viewBox="0 0 64 64" class="idle"><style>.a{b:c}</style><defs><path id="S"/></defs><use href="#S"/></svg>',
			"aa-x",
		);
		expect(art.body).toBe('<defs><path id="S"/></defs><use href="#S"/>');
		expect(art.ids).toEqual(["S"]);
		expect(art.css).toBe(".aa-x .a{b:c}");
	});

	it("hides a sleeping drawing's z z text from assistive tech", () => {
		const art = parseArt(
			'<svg viewBox="0 0 64 64"><g class="zz"><text x="8" y="12" font-size="10">z</text></g></svg>',
			"aa-x",
		);
		expect(art.body).toBe(
			'<g class="zz"><text aria-hidden="true" x="8" y="12" font-size="10">z</text></g>',
		);
	});
});

describe("agentAvatarState", () => {
	it.each([
		["running", "working"],
		["waiting", "idle"],
		["idle", "idle"],
		["paused", "sleeping"],
		["disabled", "sleeping"],
		["done", "done"],
		["waiting-you", "idle"],
		["waiting-others", "idle"],
		["failed", "idle"],
		["stopped", "idle"],
	] as const)("%s is %s", (status, state) => {
		expect(agentAvatarState(status)).toBe(state);
	});
});

describe("avatarName", () => {
	it("title-cases the id, with UFO in capitals", () => {
		expect(avatarName("stargazer-penguin")).toBe("Stargazer Penguin");
		expect(avatarName("ufo-pal")).toBe("UFO Pal");
	});
});
