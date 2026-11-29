import { cn } from "cn";
import { useId } from "react";
import { brand } from "#/lib/brand.ts";

/** The Orbit logo expanded: the ring is the "o" of the name, the gold square its full stop. */
export function Wordmark({ className }: { className?: string }) {
	return (
		<span
			className={cn(
				"inline-flex items-baseline font-bold text-[22px] leading-none tracking-[-0.055em]",
				className,
			)}
			role="img"
			aria-label={brand.name}
		>
			{brand.name}
			{/* the Orbit full stop: a sharp gold-deep square that never rounds */}
			<i className="ml-[0.1em] inline-block size-[0.2em] bg-gold-deep" />
		</span>
	);
}

/**
 * The Orbit logo collapsed: the ring in the text colour with the gold square in a gap at its lower
 * right. Same shapes as the favicon, without its tile.
 */
export function OrbitMark({
	size = 22,
	className,
}: {
	size?: number;
	className?: string;
}) {
	const gap = useId();
	return (
		<svg
			width={size}
			height={size}
			viewBox="4.1 10.3 125 125"
			className={className}
			aria-hidden="true"
		>
			<mask
				id={gap}
				maskUnits="userSpaceOnUse"
				x="0"
				y="0"
				width="140"
				height="150"
			>
				<rect width="140" height="150" fill="#fff" />
				<circle cx="103.56" cy="103.81" r="31" fill="#000" />
			</mask>
			<circle
				cx="66.6"
				cy="72.8"
				r="48.25"
				fill="none"
				stroke="currentColor"
				strokeWidth="28.5"
				mask={`url(#${gap})`}
			/>
			<rect
				x="87.31"
				y="87.56"
				width="32.5"
				height="32.5"
				fill="var(--gold-deep)"
			/>
		</svg>
	);
}
