import { TanStackDevtools } from "@tanstack/react-devtools";
import { createRootRoute, HeadContent, Scripts } from "@tanstack/react-router";
import { TanStackRouterDevtoolsPanel } from "@tanstack/react-router-devtools";
import { Analytics } from "#/components/app/analytics.tsx";
import { Toaster } from "#/components/ui/sonner.tsx";
import { desktopShellScript } from "#/lib/desktop-shell.ts";
import { motionScript } from "#/lib/preferences.ts";
import { themeScript } from "#/lib/theme.ts";

import appCss from "../styles.css?url";

export const Route = createRootRoute({
	head: () => ({
		meta: [
			{
				charSet: "utf-8",
			},
			{
				name: "viewport",
				// edge to edge under a notch (the layouts pad by the safe areas), and an on-screen
				// keyboard shrinks the page instead of covering the composer
				content:
					"width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content",
			},
			{
				title: "oryxa",
			},
		],
		links: [
			{
				rel: "stylesheet",
				href: appCss,
			},
			// the app mark from the Oryxa Website Language logos
			{ rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
			// for browsers without SVG icons, and home screens (iOS rounds the square tile itself)
			{ rel: "icon", href: "/favicon.ico", sizes: "48x48" },
			{ rel: "apple-touch-icon", href: "/apple-touch-icon.png" },
		],
		// Runs before the first paint, so the page never flashes the other theme.
		scripts: [
			{ children: themeScript },
			{ children: motionScript },
			{ children: desktopShellScript },
		],
	}),
	shellComponent: RootDocument,
});

function RootDocument({ children }: { children: React.ReactNode }) {
	return (
		// The theme class is set by the script above before React starts.
		<html lang="en" suppressHydrationWarning>
			<head>
				<HeadContent />
			</head>
			<body>
				{children}
				<TanStackDevtools
					config={{
						position: "bottom-right",
					}}
					plugins={[
						{
							name: "Tanstack Router",
							render: <TanStackRouterDevtoolsPanel />,
						},
					]}
				/>
				<Toaster />
				<Analytics />
				<Scripts />
			</body>
		</html>
	);
}
