import type { SVGProps } from "react";
import { pika } from "#/components/icons/pika.tsx";

// The status marks, after Linear's: a ring for what's open (a pie filling it as it moves along),
// a full disc with the sign drawn in its ink for what's finished.
const disc = (
	<circle cx="12" cy="12" r="10" fill="currentColor" stroke="none" />
);
const ring = <circle cx="12" cy="12" r="9" strokeWidth={2} />;
const ink = "var(--status-ink, var(--background))";

// Glyphs the Pika free set lacks, drawn as in the canvas boards.
// ponytail: replace with Pika equivalents once the full set is in.
const extra = {
	eye: (
		<>
			<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
			<circle cx="12" cy="12" r="3" />
		</>
	),
	"eye-off": (
		<>
			<path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" />
			<path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
			<path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
			<path d="m2 2 20 20" />
		</>
	),
	check: <path d="M20 6 9 17l-5-5" />,
	// from the Oryxa Website Language icons, drawn to the Pika rules
	moon: (
		<path d="M20.6 14.6C19.5 15.06 18.29 15.32 17.02 15.32C11.9 15.32 7.75 11.17 7.75 6.05C7.75 4.92 7.95 3.84 8.32 2.84C4.66 4.11 2 7.6 2 11.7C2 16.94 6.25 21.18 11.48 21.18C15.79 21.18 19.43 18.31 20.6 14.6Z" />
	),
	dot: <circle cx="12" cy="12" r="4" />,
	// the Pika sign-in door, with the arrow turned to lead out
	"sign-out": (
		<path d="M18.19 9c.99.74 1.88 1.6 2.65 2.56.11.13.16.29.16.44M18.19 15c.99-.74 1.88-1.6 2.65-2.56.11-.13.16-.29.16-.44M21 12H9M13 4.53A6 6 0 0 0 9 3a6 6 0 0 0-6 6v6a6 6 0 0 0 6 6c1.54 0 2.94-.58 4-1.53" />
	),
	// drawn to the Pika rules: the side rail, to widen or narrow it
	sidebar: (
		<>
			<rect x="3" y="4" width="18" height="16" rx="3" />
			<path d="M9 4v16" />
		</>
	),
	// the agent: the Orbit mark with a sharp, upright five-point star where the gold square sits
	agent: (
		<>
			{/* heavier than the set's lines, as the logo's ring is */}
			{/* always the agent's sea, so the mark reads the same in every place it shows */}
			<path
				d="M11.07 16.95A6.75 6.75 0 1 1 16.95 11.07"
				strokeWidth={3}
				stroke="var(--sea)"
			/>
			<path
				d="M18.00 13.00L19.26 16.26L22.76 16.45L20.04 18.66L20.94 22.05L18.00 20.15L15.06 22.05L15.96 18.66L13.24 16.45L16.74 16.26Z"
				// the brand's gold, as in the logo, whatever colour the ring takes
				fill="var(--gold-deep)"
				stroke="none"
			/>
		</>
	),
	// from the Oryxa Tools board: the web, for reading a page
	globe: (
		<>
			<circle cx="12" cy="12" r="9" />
			<path d="M3 12h18M12 3c2.5 2.5 3.8 5.5 3.8 9s-1.3 6.5-3.8 9c-2.5-2.5-3.8-5.5-3.8-9S9.5 5.5 12 3z" />
		</>
	),
	// drawn to the Pika rules: close
	close: (
		<>
			<path d="M7 7l10 10M17 7 7 17" />
		</>
	),
	// drawn to the Pika rules: add one more
	plus: (
		<>
			<path d="M12 5v14M5 12h14" />
		</>
	),
	// drawn to the Pika rules: a browser window, its top bar and two dots
	browser: (
		<>
			<rect x="3" y="4" width="18" height="16" rx="3" />
			<path d="M3 9h18M6.5 6.5h.01M9 6.5h.01" />
		</>
	),
	// the shell design's Pika-style glyphs (ORY-234): a conversation, a team, a folder
	chat: (
		<path d="M12 20C16.97 20 21 16.42 21 12S16.97 4 12 4 3 7.58 3 12C3 13.76 3.64 15.39 4.73 16.71L4 20.5L8.1 19.2C9.29 19.72 10.61 20 12 20ZM8 10.5H16M8 14H13" />
	),
	users: (
		<path d="M9 11C10.66 11 12 9.66 12 8S10.66 5 9 5 6 6.34 6 8 7.34 11 9 11ZM3 19C3 16.24 5.24 14 8 14H10C12.76 14 15 16.24 15 19M15.5 5.2C16.96 5.6 18 6.94 18 8.5S16.96 11.4 15.5 11.8M17.5 14.2C19.56 14.84 21 16.75 21 19" />
	),
	folder: (
		<path d="M3 7.5C3 6.12 4.12 5 5.5 5H9.17C9.7 5 10.21 5.21 10.59 5.59L11.91 6.91C12.29 7.29 12.8 7.5 13.33 7.5H18.5C19.88 7.5 21 8.62 21 10V16.5C21 17.88 19.88 19 18.5 19H5.5C4.12 19 3 17.88 3 16.5V7.5ZM3 10.5H21" />
	),
	// drawn to the Pika rules: a room (ORY-238)
	hash: <path d="M9.5 4 7.5 20M16.5 4l-2 16M4.5 9h15.5M4 15h15.5" />,
	// drawn to the Pika rules: a new conversation
	pencil: (
		<>
			<path d="M12 20h9" />
			<path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
		</>
	),
	// 2026-12-03 icon pass: replacements for lucide glyphs, drawn to the Pika rules (24 grid, round caps)
	// the Pika chevron, turned to point down and up
	"chevron-down": (
		<path d="M8.14 10c1.06 1.46 2.31 2.77 3.7 3.89a.7.7 0 0 0 .6 0c1.39-1.12 2.64-2.43 3.7-3.89" />
	),
	"chevron-up": (
		<path d="M8.14 14c1.06-1.46 2.31-2.77 3.7-3.89a.7.7 0 0 1 .6 0c1.39 1.12 2.64 2.43 3.7 3.89" />
	),
	"chevron-left": (
		<path d="M14 8.14c-1.46 1.06-2.77 2.31-3.89 3.7a.7.7 0 0 0 0 .6c1.12 1.39 2.43 2.64 3.89 3.7" />
	),
	// a choice that opens either way
	"chevrons-up-down": (
		<path d="M8.5 9.5c1-1.3 2.1-2.4 3.3-3.4a.4.4 0 0 1 .4 0c1.2 1 2.3 2.1 3.3 3.4M8.5 14.5c1 1.3 2.1 2.4 3.3 3.4a.4.4 0 0 0 .4 0c1.2-1 2.3-2.1 3.3-3.4" />
	),
	minus: <path d="M6 12h12" />,
	// the Pika arrow, turned to point up: send
	"arrow-up": (
		<path d="M6 9.83c1.56-2.1 3.37-4 5.41-5.62A.9.9 0 0 1 12 4m6 5.83c-1.56-2.1-3.37-4-5.41-5.62A.9.9 0 0 0 12 4m0 0v16" />
	),
	info: (
		<>
			<circle cx="12" cy="12" r="9.15" />
			<path d="M12 11v5.5M12 7.75h.01" />
		</>
	),
	warning: (
		<>
			<path d="M10.27 4.06a2 2 0 0 1 3.46 0l7.53 13.04A2 2 0 0 1 19.53 20H4.47a2 2 0 0 1-1.73-2.9z" />
			<path d="M12 9.5v4M12 16.75h.01" />
		</>
	),
	// three quarters of a ring, turned by `animate-spin`
	spinner: <path d="M21 12a9 9 0 1 1-6.22-8.56" />,
	// apps: four tiles, one set apart
	apps: (
		<>
			<rect x="3.5" y="3.5" width="7" height="7" rx="2" />
			<rect x="3.5" y="13.5" width="7" height="7" rx="2" />
			<rect x="13.5" y="13.5" width="7" height="7" rx="2" />
			<path d="M17 3.5v7M13.5 7h7" />
		</>
	),
	code: <path d="m8 7-5 5 5 5M16 7l5 5-5 5M13.5 4.5l-3 15" />,
	file: (
		<>
			<path d="M14 3H8a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3h8a3 3 0 0 0 3-3V8z" />
			<path d="M14 3v3.5A1.5 1.5 0 0 0 15.5 8H19M9 13h6M9 17h4" />
		</>
	),
	// steps: a numbered list
	list: (
		<path d="M10 6h10M10 12h10M10 18h10M4 5l1.5-1v4M4 13.5c0-.8.7-1.5 1.5-1.5S7 12.6 7 13.4c0 .9-3 2.1-3 2.6h3M4 18.5h1.5a1 1 0 0 1 0 2H4" />
	),
	maximize: <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />,
	minimize: <path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" />,
	// a route: two stops and the way between
	route: (
		<>
			<circle cx="6" cy="19" r="2.5" />
			<circle cx="18" cy="5" r="2.5" />
			<path d="M8.5 19H16a3.5 3.5 0 0 0 0-7H8a3.5 3.5 0 0 1 0-7h7.5" />
		</>
	),
	sparkles: (
		<>
			<path d="M10 3.5 11.6 8a3 3 0 0 0 1.9 1.9L18 11.5l-4.5 1.6a3 3 0 0 0-1.9 1.9L10 19.5 8.4 15a3 3 0 0 0-1.9-1.9L2 11.5l4.5-1.6A3 3 0 0 0 8.4 8z" />
			<path d="M19 3v4M21 5h-4" />
		</>
	),
	archive: (
		<>
			<rect x="3" y="4" width="18" height="5" rx="2" />
			<path d="M5 9v8a3 3 0 0 0 3 3h8a3 3 0 0 0 3-3V9M10 13h4" />
		</>
	),
	// an inbox tray: the way into Needs you and Activity
	inbox: (
		<path d="M3.5 13h4.75l1.5 2.5h4.5l1.5-2.5h4.75M3.5 13l2.3-6.3A2.5 2.5 0 0 1 8.15 5h7.7a2.5 2.5 0 0 1 2.35 1.7l2.3 6.3v3a4 4 0 0 1-4 4h-9a4 4 0 0 1-4-4z" />
	),
	ellipsis: <path d="M6 12h.01M12 12h.01M18 12h.01" strokeWidth={3} />,
	pin: (
		<path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
	),
	"pin-off": (
		<>
			<path d="M12 17v5M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89M2 2l20 20M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11" />
		</>
	),
	download: (
		<path d="M12 4v11m0 0c-1.6-1.2-3-2.6-4.2-4.2M12 15c1.6-1.2 3-2.6 4.2-4.2M4 15v1a4 4 0 0 0 4 4h8a4 4 0 0 0 4-4v-1" />
	),
	"external-link": (
		<path d="M14 4h6v6M20 4l-9 9M18 14v2a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4V10a4 4 0 0 1 4-4h2" />
	),
	// Status marks (2026-12-03): finished ones are a full disc in currentColor with the sign drawn
	// over it in --status-ink (the role's -ink token); open ones are a ring, filled as they progress.
	"status-done": (
		<>
			{disc}
			<path d="m8 12.4 2.7 2.7L16 9.4" stroke={ink} />
		</>
	),
	// under way: the ring half filled
	"status-working": (
		<>
			{ring}
			<path d="M12 7.5a4.5 4.5 0 0 1 0 9Z" fill="currentColor" stroke="none" />
		</>
	),
	// waiting on the person: the ring three quarters filled, in gold
	"status-needs-you": (
		<>
			{ring}
			<path
				d="M12 7.5a4.5 4.5 0 1 1-4.5 4.5H12Z"
				fill="currentColor"
				stroke="none"
			/>
		</>
	),
	"status-failed": (
		<>
			{disc}
			<path d="m9.2 9.2 5.6 5.6M14.8 9.2l-5.6 5.6" stroke={ink} />
		</>
	),
	"status-error": (
		<>
			{disc}
			<path d="M12 7.5v5M12 16.25h.01" stroke={ink} />
		</>
	),
	"status-info": (
		<>
			{disc}
			<path d="M12 11v5M12 7.75h.01" stroke={ink} />
		</>
	),
	// open, nothing happening yet: the empty ring
	"status-idle": ring,
	// stopped before it finished: a grey disc with a cross, as Linear's cancelled
	"status-stopped": (
		<>
			{disc}
			<path d="m9.2 9.2 5.6 5.6M14.8 9.2l-5.6 5.6" stroke={ink} />
		</>
	),
	"status-denied": (
		<>
			{disc}
			<path d="m8.8 15.2 6.4-6.4" stroke={ink} />
		</>
	),
	// lost touch: a line broken in the middle, its two ends pulled apart
	"status-lost": (
		<>
			{disc}
			<path d="M7.5 13.5 10 11M14 13l2.5-2.5M11 15.5l2-7" stroke={ink} />
		</>
	),
};

const glyphs = { ...pika, ...extra };

export type IconName = keyof typeof glyphs;

type IconProps = Omit<SVGProps<SVGSVGElement>, "name"> & {
	name: IconName;
	size?: number;
	/** Set when the icon carries meaning on its own; otherwise it is hidden from screen readers. */
	label?: string;
};

// The one place that knows the icon set, so swapping sets is a change here and in pika.tsx.
export function Icon({
	name,
	size = 16,
	strokeWidth = 2,
	label,
	...props
}: IconProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={strokeWidth}
			strokeLinecap="round"
			strokeLinejoin="round"
			role={label ? "img" : undefined}
			aria-label={label}
			aria-hidden={label ? undefined : true}
			{...props}
		>
			{glyphs[name]}
		</svg>
	);
}

export function GoogleMark({ size = 18 }: { size?: number }) {
	return (
		<svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
			<path
				fill="#4285F4"
				d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
			/>
			<path
				fill="#34A853"
				d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
			/>
			<path
				fill="#FBBC05"
				d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
			/>
			<path
				fill="#EA4335"
				d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
			/>
		</svg>
	);
}
