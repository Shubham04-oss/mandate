import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AuthForm, pickScene, sceneSets, sceneUrl } from "./auth-layout.tsx";

describe("auth scenes", () => {
	it("picks from the screen's own set, across the whole set", () => {
		expect(pickScene("sign-in", () => 0)).toBe("galaxy-tilted");
		expect(pickScene("sign-in", () => 0.99)).toBe("galaxy-tilted-close");
		expect(pickScene("sign-up", () => 0.5)).toBe("eclipse-corona");
	});

	it("stays in the set even at the top of the range", () => {
		expect(sceneSets["sign-up"]).toContain(pickScene("sign-up", () => 1));
	});

	it("points at the small copy of each plate, and a smaller one for phones", () => {
		expect(sceneUrl("nebula-ring")).toMatch(/\/nebula-ring-2048\.webp$/);
		expect(sceneUrl("nebula-ring", "narrow")).toMatch(
			/\/nebula-ring-1280\.webp$/,
		);
	});

	it("has both sizes of every plate", () => {
		for (const scene of [...sceneSets["sign-in"], ...sceneSets["sign-up"]]) {
			expect(sceneUrl(scene)).toBeTruthy();
			expect(sceneUrl(scene, "narrow")).toBeTruthy();
		}
	});
});

describe("auth form", () => {
	it("posts, so a submit before hydration never puts a password in the URL", () => {
		// called directly (it holds no hooks) so its required children stay typed
		const html = renderToStaticMarkup(
			AuthForm({ label: "Sign in", children: null }),
		);
		expect(html).toMatch(/<form[^>]* method="post"/);
	});
});
