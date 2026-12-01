import { cn } from "cn";
import { Icon } from "#/components/icons/icon.tsx";

/**
 * The agent wherever it stands for itself (a chat, a list, the ask box): the agent glyph on the
 * Oryxa agent tile, pale blue with the ring in sea. Nav rows use the bare glyph instead.
 */
export function AgentMark({
	size = 28,
	className,
}: {
	size?: number;
	className?: string;
}) {
	return (
		<span
			aria-hidden="true"
			className={cn(
				"grid flex-none place-items-center bg-sea-soft text-sea-text shadow-ring-sea",
				className,
			)}
			// the design system's tile: corners 0.3 of its size
			style={{
				width: size,
				height: size,
				borderRadius: Math.round(size * 0.3),
			}}
		>
			{/* a relative size, so buttons that size bare icons leave this one alone */}
			<Icon name="agent" strokeWidth={1.8} className="size-[62%]" />
		</span>
	);
}
