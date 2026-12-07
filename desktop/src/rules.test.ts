import { describe, expect, it } from "vitest";
import {
	apiOrigin,
	appOrigin,
	bridgeAllowed,
	defaultAppUrl,
	navigation,
	newWindow,
	permits,
	userAgent,
	windowTitle,
} from "./rules.ts";

const app = defaultAppUrl;

describe("the web app's origin", () => {
	it("is app.oryxa.in unless told otherwise", () => {
		expect(appOrigin(undefined)).toBe("https://app.oryxa.in");
		expect(appOrigin("")).toBe("https://app.oryxa.in");
	});

	it("takes an https address or a local web app, by origin only", () => {
		expect(appOrigin("https://staging.oryxa.in/chats?x=1")).toBe(
			"https://staging.oryxa.in",
		);
		expect(appOrigin("http://localhost:3000")).toBe("http://localhost:3000");
		expect(appOrigin("http://127.0.0.1:3000/")).toBe("http://127.0.0.1:3000");
	});

	it("refuses plain http across the network and anything that is not a web address", () => {
		expect(() => appOrigin("http://app.oryxa.in")).toThrow();
		expect(() => appOrigin("file:///tmp/index.html")).toThrow();
		expect(() => appOrigin("not a url")).toThrow();
	});
});

describe("navigation in the window", () => {
	const home = `${app}/agent/cnv_1`;
	const flow = "https://accounts.google.com/signin";

	it("keeps Mandate's pages", () => {
		expect(navigation(`${app}/needs-you`, app, home)).toBe("allow");
		expect(navigation(`${app}/agent`, app, flow)).toBe("allow");
	});

	it("starts sign-in and Slack install here, from a Mandate page", () => {
		for (const url of [
			"https://api.oryxa.in/v1/auth/sso/start",
			"https://api.workos.com/sso/authorize?x=1",
			"https://auth.workos.com/sso",
			"https://slack.com/oauth/v2/authorize",
		])
			expect(navigation(url, app, home), url).toBe("allow");
	});

	it("opens any other site from a Mandate page in the browser", () => {
		for (const url of [
			"https://www.notion.so/acme/Plan-123",
			// connecting an app finishes in the browser: the connection is made before it leaves
			"https://connect.composio.dev/link/ln_1",
			"https://backend.composio.dev/api/v3/s/abc",
			"https://acme.slack.com/archives/C1",
			"https://slack.com.evil.example/x",
			"https://connect.composio.dev.evil.example/x",
			"https://api.oryxa.in.evil.example/",
		])
			expect(navigation(url, app, home), url).toBe("browser");
	});

	it("lets a flow that has left Mandate go anywhere over https", () => {
		expect(
			navigation("https://api.notion.com/v1/oauth/authorize", app, flow),
		).toBe("allow");
		// a server's redirect is judged as part of a flow (main.ts passes no page)
		expect(navigation("https://login.okta.com/x", app, "")).toBe("allow");
	});

	it("sends mail links to the mail app", () => {
		expect(navigation("mailto:someone@example.com", app, home)).toBe("browser");
	});

	it("refuses plain http, local files, scripts and other apps' links, from anywhere", () => {
		for (const from of [home, flow])
			for (const url of [
				"http://example.com",
				"file:///etc/passwd",
				"javascript:alert(1)",
				"data:text/html,hi",
				"slack://open",
				"not a url",
			])
				expect(navigation(url, app, from), url).toBe("block");
	});

	it("treats a look-alike host as another site", () => {
		expect(newWindow("https://app.oryxa.in.evil.test/", app)).toBe("browser");
		expect(newWindow("http://app.oryxa.in/", app)).toBe("block");
	});
});

describe("new windows", () => {
	it("opens Mandate's own pages in the one window", () => {
		expect(newWindow(`${app}/approvals/abc`, app)).toBe("here");
	});

	it("opens other sites and mail in the default browser", () => {
		expect(newWindow("https://linear.app/oryxa", app)).toBe("browser");
		expect(newWindow("mailto:someone@example.com", app)).toBe("browser");
	});

	it("refuses everything else", () => {
		for (const url of [
			"http://example.com",
			"file:///Users",
			"javascript:alert(1)",
			"zoommtg://join",
			"",
		])
			expect(newWindow(url, app), url).toBe("block");
	});
});

describe("permissions", () => {
	it("gives Mandate notifications, copying and full screen", () => {
		for (const p of [
			"notifications",
			"clipboard-sanitized-write",
			"fullscreen",
		])
			expect(permits(p, `${app}/chats/1`, app), p).toBe(true);
	});

	it("refuses every other permission", () => {
		for (const p of [
			"media",
			"geolocation",
			"clipboard-read",
			"openExternal",
			"hid",
			"serial",
			"usb",
		])
			expect(permits(p, `${app}/`, app), p).toBe(false);
	});

	it("gives nothing to another site, even while it is in the window", () => {
		expect(permits("notifications", "https://accounts.google.com/", app)).toBe(
			false,
		);
	});
});

describe("the window's title", () => {
	it("is the page's own on Mandate", () => {
		expect(windowTitle("Needs you", `${app}/needs-you`, app)).toBe("Needs you");
		expect(windowTitle("", `${app}/`, app)).toBe("Mandate");
	});

	it("names the site everywhere else, whatever the page calls itself", () => {
		expect(
			windowTitle("Mandate sign-in", "https://login.example.com/sso", app),
		).toBe("Mandate · login.example.com");
	});
});

it("adds the Mac app's token to the user agent", () => {
	expect(userAgent("Mozilla/5.0 (Macintosh)", "0.1.0")).toBe(
		"Mozilla/5.0 (Macintosh) MandateDesktop/0.1.0",
	);
});

describe("the core's origin for local AI apps", () => {
	it("is api.oryxa.in for app.oryxa.in, and none for another web app unless told", () => {
		expect(apiOrigin(app, undefined)).toBe("https://api.oryxa.in");
		expect(apiOrigin("http://localhost:3000", undefined)).toBeUndefined();
		expect(apiOrigin("http://localhost:3000", "http://localhost:8080/x")).toBe(
			"http://localhost:8080",
		);
	});

	it("refuses plain http across the network", () => {
		expect(() => apiOrigin(app, "http://api.oryxa.in")).toThrow();
		expect(() => apiOrigin(app, "ftp://localhost")).toThrow();
	});
});

describe("the bridge to local AI apps", () => {
	it("answers only Mandate's own page in the top frame", () => {
		expect(bridgeAllowed(`${app}/chats/1`, true, app)).toBe(true);
		expect(bridgeAllowed(`${app}/chats/1`, false, app)).toBe(false);
		expect(bridgeAllowed("https://auth.workos.com/sso", true, app)).toBe(false);
		expect(bridgeAllowed("https://app.oryxa.in.evil.test/", true, app)).toBe(
			false,
		);
		expect(bridgeAllowed(undefined, true, app)).toBe(false);
	});
});
