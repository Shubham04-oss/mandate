/** The token the Mac app (desktop/) adds to its user agent; it changes only how the page looks. */
export const desktopToken = "MandateDesktop/";

/** "mac" when the page runs inside the Mac app, else nothing. */
export function shellFor(userAgent: string): "mac" | undefined {
	return userAgent.includes(desktopToken) && userAgent.includes("Macintosh")
		? "mac"
		: undefined;
}

/**
 * Runs before the first paint, as the theme script does: inside the Mac app <html> gets
 * data-shell="mac", which turns the sidebar see-through over the window's blur (styles.css).
 */
export const desktopShellScript = `(() => {
	const ua = navigator.userAgent;
	if (ua.includes(${JSON.stringify(desktopToken)}) && ua.includes("Macintosh")) document.documentElement.dataset.shell = "mac";
})();`;
