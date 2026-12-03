import { cn } from "cn";
import type { CSSProperties } from "react";
import { Icon, type IconName } from "#/components/icons/icon.tsx";

export type Mark =
	| "working"
	| "needs-you"
	| "done"
	| "failed"
	| "idle"
	| "stopped"
	| "denied"
	| "info"
	| "error"
	| "lost";

const glyphs: Record<Mark, IconName> = {
	working: "status-working",
	"needs-you": "status-needs-you",
	done: "status-done",
	failed: "status-failed",
	idle: "status-idle",
	stopped: "status-stopped",
	denied: "status-denied",
	info: "status-info",
	error: "status-error",
	lost: "status-lost",
};

const sea = { tone: "text-sea-solid", ink: "var(--sea-ink)" };
const muted = { tone: "text-muted-foreground", ink: "var(--background)" };

/** Each mark's disc (a role's solid) and the ink its sign is drawn in (the same role's ink). */
const tones: Record<Mark, { tone: string; ink: string }> = {
	working: sea,
	// the orange belongs to what needs the person, nothing else
	"needs-you": { tone: "text-gold-solid", ink: "var(--gold-ink)" },
	done: { tone: "text-ok-solid", ink: "var(--ok-ink)" },
	failed: { tone: "text-danger-solid", ink: "var(--danger-ink)" },
	idle: muted,
	stopped: muted,
	denied: muted,
	info: sea,
	error: { tone: "text-danger-solid", ink: "var(--danger-ink)" },
	lost: muted,
};

/**
 * A status as a small mark, after Linear's: open ones are a ring (empty when idle, half filled
 * while working, three quarters in gold when it waits on you); finished ones are a full disc in the
 * status's colour with its sign drawn on it. Named for screen readers when given a label.
 */
export function StatusMark({
	mark,
	label,
	size = 18,
	className,
}: {
	mark: Mark;
	label?: string;
	size?: number;
	className?: string;
}) {
	const { tone, ink } = tones[mark];
	const svg = (
		<Icon
			name={glyphs[mark]}
			size={size}
			strokeWidth={size <= 15 ? 2.4 : 2.2}
			data-mark={mark}
			style={{ "--status-ink": ink } as CSSProperties}
			className={cn("flex-none", tone, className)}
		/>
	);
	if (!label) return svg;
	return (
		<span role="img" aria-label={label} className="inline-flex flex-none">
			{svg}
		</span>
	);
}
