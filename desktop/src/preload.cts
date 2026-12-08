/**
 * The page's only door to the Mac app: `window.mandateDesktop.localSources`. Exposed only to
 * Mandate's own page (main.ts checks every call again); it carries chat text and source records,
 * never Node, file paths or tokens. Sandboxed, so it stands alone: no imports but electron.
 */
import electron = require("electron");

const { contextBridge, ipcRenderer } = electron;

const flag = "--mandate-origin=";
const origin = process.argv.find((a) => a.startsWith(flag))?.slice(flag.length);

if (origin && window.location.origin === origin && window.top === window) {
	contextBridge.exposeInMainWorld("mandateDesktop", {
		localSources: {
			/** Every local source's record; `fresh` checks again instead of using the kept one. */
			list: (fresh = false) =>
				ipcRenderer.invoke("local-sources:list", fresh === true),
			/** Runs one turn: `{ source, message, conversation?, agent?, model? }`. */
			runTurn: (request: unknown) =>
				ipcRenderer.invoke("local-sources:run-turn", request),
			/** Records that the person accepted a beta source's warning (`"agy"`). */
			acknowledgeBeta: (source: unknown) =>
				ipcRenderer.invoke("local-sources:acknowledge-beta", source),
			/** Switches a beta source on or off on this Mac; off, it is never started. */
			setEnabled: (source: unknown, on: unknown) =>
				ipcRenderer.invoke("local-sources:set-enabled", source, on),
			/** Opens the AI app's sign-in in the browser (`"claude"`, `"codex"`); resolves when done. */
			signIn: (source: unknown) =>
				ipcRenderer.invoke("local-sources:sign-in", source),
			/** Stops a sign-in that is waiting on the browser. */
			cancelSignIn: () => ipcRenderer.invoke("local-sources:cancel-sign-in"),
			/** Signs the AI app out on this Mac, as its own sign-out does. */
			signOut: (source: unknown) =>
				ipcRenderer.invoke("local-sources:sign-out", source),
			/** Stops the running turn. */
			cancel: () => ipcRenderer.invoke("local-sources:cancel"),
			/** `started`, `text` and `ended` events of the running turn; returns an unsubscribe. */
			onEvent: (listener: (event: unknown) => void) => {
				const handler = (_e: unknown, event: unknown) => listener(event);
				ipcRenderer.on("local-sources:event", handler);
				return () => {
					ipcRenderer.removeListener("local-sources:event", handler);
				};
			},
		},
	});
}
