import { starters } from "#/components/agent/starters.ts";
import { Icon } from "#/components/icons/icon.tsx";

/** A few ways to begin a new chat; one puts its words in the box to finish, never sends them. */
export function StarterPrompts({
	onPick,
}: {
	onPick: (prompt: string) => void;
}) {
	return (
		<ul
			aria-label="Ways to start"
			className="m-0 mt-5 flex max-w-[520px] list-none flex-wrap justify-center gap-2 p-0"
		>
			{starters.map((s) => (
				<li key={s.title}>
					<button
						type="button"
						onClick={() => onPick(s.prompt)}
						className="flex h-9 cursor-pointer items-center gap-2 rounded-[12px] g2 border-0 bg-transparent px-3 text-muted-foreground text-ui shadow-hair outline-none transition-[background-color,color] duration-140 ease-finish hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
					>
						<Icon name={s.icon} size={15} strokeWidth={1.5} />
						{s.title}
					</button>
				</li>
			))}
		</ul>
	);
}
