import { fileURLToPath } from "node:url";
import {
	app,
	BrowserWindow,
	Menu,
	type MenuItemConstructorOptions,
	session,
	shell,
} from "electron";
import { installBridge } from "./local/bridge.ts";
import {
	apiOrigin,
	appOrigin,
	navigation,
	newWindow,
	permits,
	userAgent,
	windowTitle,
} from "./rules.ts";
import { registerAgents } from "./runtime/bridge.ts";

// a shipped app always shows app.oryxa.in; pointing it elsewhere is for development only
const origin = appOrigin(
	app.isPackaged ? undefined : process.env.MANDATE_APP_URL,
);
// the core a chat on this Mac's AI app talks to; none for a local web app unless MANDATE_API_URL
const api = apiOrigin(
	origin,
	app.isPackaged ? undefined : process.env.MANDATE_API_URL,
);
const mac = process.platform === "darwin";
const preload = fileURLToPath(new URL("./preload.cjs", import.meta.url));
const offlinePage = fileURLToPath(
	new URL("../static/offline.html", import.meta.url),
);
// Chromium's code for a load that another navigation replaced; not an error worth a page.
const aborted = -3;

let win: BrowserWindow | undefined;
let quitting = false;

function openInBrowser(url: string) {
	// rules.ts lets only https and mailto: reach here
	void shell.openExternal(url);
}

function createWindow(): BrowserWindow {
	const w = new BrowserWindow({
		width: 1280,
		height: 820,
		// wider than the web app's split point (800px), so the sidebar under the window buttons stays
		minWidth: 900,
		minHeight: 600,
		show: false,
		title: "Mandate",
		...(mac
			? {
					// the window's own blur behind a see-through page, as the Claude app does; the web app
					// clears the window buttons and makes its sidebar see-through (web/src/styles.css)
					titleBarStyle: "hiddenInset",
					trafficLightPosition: { x: 18, y: 16 },
					vibrancy: "sidebar",
					visualEffectState: "followWindow",
					backgroundColor: "#00000000",
				}
			: { backgroundColor: "#000000" }),
		webPreferences: {
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			webviewTag: false,
			navigateOnDragDrop: false,
			safeDialogs: true,
			spellcheck: true,
			// the localSources bridge, which shows itself only to Mandate's own page
			preload,
			additionalArguments: [`--mandate-origin=${origin}`],
		},
	});
	const page = w.webContents;

	page.setWindowOpenHandler(({ url }) => {
		const where = newWindow(url, origin);
		if (where === "here") void page.loadURL(url);
		if (where === "browser") openInBrowser(url);
		return { action: "deny" };
	});

	// a server's redirect continues a navigation already let through, so it is judged as a flow
	const guard = (
		event: { preventDefault(): void },
		url: string,
		redirect = false,
	) => {
		const decision = navigation(url, origin, redirect ? "" : page.getURL());
		if (decision === "allow") return;
		event.preventDefault();
		if (decision === "browser") openInBrowser(url);
	};
	page.on("will-navigate", (event) => guard(event, event.url));
	page.on("will-redirect", (event) => guard(event, event.url, true));
	page.on("will-frame-navigate", (event) => {
		if (!event.isMainFrame) return;
		guard(event, event.url);
	});

	// off Mandate the window has no address bar, so its title names the site
	page.on("page-title-updated", (event, title) => {
		event.preventDefault();
		w.setTitle(windowTitle(title, page.getURL(), origin));
	});
	page.on("did-navigate", (_event, url) =>
		w.setTitle(windowTitle(page.getTitle(), url, origin)),
	);

	page.on("did-fail-load", (_event, code, _description, url, isMainFrame) => {
		if (!isMainFrame || code === aborted || url.startsWith("file:")) return;
		void w.loadFile(offlinePage, { query: { to: origin } });
	});

	w.once("ready-to-show", () => w.show());
	// on a Mac, closing the window hides it, so a running chat and the session stay; Quit ends it
	w.on("close", (event) => {
		if (mac && !quitting) {
			event.preventDefault();
			w.hide();
		}
	});
	w.on("closed", () => {
		win = undefined;
	});

	void w.loadURL(origin);
	return w;
}

function menu(): Menu {
	const page = () => win?.webContents;
	const template: MenuItemConstructorOptions[] = [
		...(mac ? [{ role: "appMenu" } as const] : []),
		{ role: "fileMenu" },
		{ role: "editMenu" },
		{
			label: "View",
			submenu: [
				{
					label: "Back",
					accelerator: "CmdOrCtrl+[",
					click: () => page()?.navigationHistory.goBack(),
				},
				{
					label: "Forward",
					accelerator: "CmdOrCtrl+]",
					click: () => page()?.navigationHistory.goForward(),
				},
				{
					label: "Mandate Home",
					accelerator: "CmdOrCtrl+Shift+H",
					click: () => void page()?.loadURL(origin),
				},
				{ type: "separator" },
				{ role: "reload" },
				{ role: "forceReload" },
				// the page's code is the web app's; inspecting it is for building the app, not using it
				...(app.isPackaged ? [] : [{ role: "toggleDevTools" } as const]),
				{ type: "separator" },
				{ role: "resetZoom" },
				{ role: "zoomIn" },
				{ role: "zoomOut" },
				{ type: "separator" },
				{ role: "togglefullscreen" },
			],
		},
		{ role: "windowMenu" },
		{
			role: "help",
			submenu: [
				{
					label: "Open in Browser",
					click: () => {
						const url = page()?.getURL() ?? "";
						openInBrowser(url.startsWith(`${origin}/`) ? url : origin);
					},
				},
			],
		},
	];
	return Menu.buildFromTemplate(template);
}

function show() {
	if (!win) win = createWindow();
	if (win.isMinimized()) win.restore();
	win.show();
	win.focus();
}

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.enableSandbox();
	app.on("second-instance", show);
	app.on("activate", show);
	let bridge: { running(): boolean; stop(): Promise<void> } | undefined;
	let stopping = false;
	app.on("before-quit", (event) => {
		quitting = true;
		// a turn still running is stopped and reported first, so the chat isn't left busy
		if (bridge?.running() && !stopping) {
			event.preventDefault();
			stopping = true;
			// once only: a turn that outlives the wait doesn't hold the quit again
			void bridge.stop().finally(() => app.quit());
		}
	});
	app.on("window-all-closed", () => {
		if (!mac) app.quit();
	});

	// every page the app makes: no embedded views and no extra windows, whoever asks
	app.on("web-contents-created", (_event, contents) => {
		contents.on("will-attach-webview", (event) => event.preventDefault());
		contents.setWindowOpenHandler(({ url }) => {
			if (newWindow(url, origin) === "browser") openInBrowser(url);
			return { action: "deny" };
		});
	});

	void app.whenReady().then(() => {
		const s = session.defaultSession;
		s.setUserAgent(userAgent(s.getUserAgent(), app.getVersion()));
		s.setPermissionRequestHandler((_contents, permission, grant, details) =>
			grant(permits(permission, details.requestingUrl, origin)),
		);
		s.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
			permits(permission, requestingOrigin, origin),
		);
		s.setDevicePermissionHandler(() => false);
		bridge = installBridge(s, origin, api);
		// AI apps on this Mac, for Mandate's page; the runtime starts only once the page asks
		registerAgents(s, origin);
		Menu.setApplicationMenu(menu());
		show();
	});
}
