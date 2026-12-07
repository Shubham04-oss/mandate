/**
 * Gives Mandate's page `window.mandateAgents` (types.ts): its AI apps, run by the background
 * runtime in the main process. Registered on the session (bridge.ts), so it runs beside any other
 * preload; CommonJS, as a sandboxed preload must be. Only Mandate's own top frame gets the API, and
 * the main process checks every call again.
 */
import electron = require("electron");

const { contextBridge, ipcRenderer } = electron;

// the names in ipc.ts; a sandboxed preload can't import them
const allowed = "mandate-agents:allowed";
const call = "mandate-agents:call";
const event = "mandate-agents:event";

async function invoke(method: string, ...args: unknown[]): Promise<unknown> {
	const reply: unknown = await ipcRenderer.invoke(call, method, ...args);
	const { ok, value, message } =
		typeof reply === "object" && reply !== null
			? (reply as { ok?: unknown; value?: unknown; message?: unknown })
			: {};
	if (ok !== true)
		throw new Error(
			typeof message === "string" ? message : "Something went wrong.",
		);
	return value;
}

if (ipcRenderer.sendSync(allowed) === true) {
	const listeners = new Set<(e: unknown) => void>();
	let watching = false;
	ipcRenderer.on(event, (_e, payload: unknown) => {
		for (const listener of listeners) listener(payload);
	});

	contextBridge.exposeInMainWorld("mandateAgents", {
		runtime: () => invoke("runtime"),
		start: () => invoke("start"),
		list: (fresh?: boolean) =>
			fresh === undefined ? invoke("list") : invoke("list", fresh),
		setEnabled: (id: string, enabled: boolean) =>
			invoke("setEnabled", id, enabled).then(() => undefined),
		install: (id: string) => invoke("install", id).then(() => undefined),
		signIn: (id: string) => invoke("signIn", id).then(() => undefined),
		signOut: (id: string) => invoke("signOut", id).then(() => undefined),
		search: (query: string) => invoke("search", query),
		add: (id: string) => invoke("add", id).then(() => undefined),
		remove: (id: string) => invoke("remove", id).then(() => undefined),
		onEvent: (listener: (e: unknown) => void) => {
			if (typeof listener !== "function")
				throw new TypeError("onEvent takes a function.");
			listeners.add(listener);
			// events reach this page only once it asks, so other pages never get them
			if (!watching) {
				watching = true;
				invoke("watch").catch(() => {
					watching = false;
				});
			}
			return () => {
				listeners.delete(listener);
			};
		},
	});
}
