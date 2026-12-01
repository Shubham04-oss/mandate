import { cn } from "cn";
import type { CSSProperties } from "react";

/**
 * Words with a light passing over them, for something under way ("Searching the web"). The band
 * is sized to the words, so short and long labels sweep alike; calm motion leaves them plain.
 */
export function Shimmer({
	children,
	className,
}: {
	children: string;
	className?: string;
}) {
	return (
		<span
			className={cn("shimmer", className)}
			style={{ "--shimmer-len": children.length } as CSSProperties}
		>
			{children}
		</span>
	);
}
