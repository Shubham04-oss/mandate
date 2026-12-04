import { cn } from "cn";
import { useState } from "react";
import { Steps } from "#/components/agent/tools-panel.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { Shimmer } from "#/components/ui/shimmer.tsx";
import { runSteps, runSummary, type ToolRun } from "#/lib/chat-messages.ts";
import { stepLabel } from "#/lib/conversation.ts";

/**
 * What the agent did between its words, as one quiet line in the chat: the step it's on while it
 * works, then what it did in a few words. It opens in place to the steps, as the panel shows them.
 */
export function ToolRunLine({ run }: { run: Pick<ToolRun, "parts"> }) {
	const [open, setOpen] = useState(false);
	const steps = runSteps(run);
	const current = [...steps].reverse().find((s) => s.status === "running");
	const failed = !current && steps.some((s) => s.status === "failed");
	return (
		<div className="-mx-2 my-0.5">
			<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen((o) => !o)}
				className="flex h-8 max-w-full cursor-pointer items-center gap-2 rounded-[10px] g2 border-0 bg-transparent px-2 text-left text-[13px] text-muted-foreground outline-none transition-[background-color,color] duration-140 ease-finish hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
			>
				<Icon
					name={failed ? "warning" : "route"}
					size={14}
					strokeWidth={1.6}
					className="flex-none"
				/>
				<span className="min-w-0 truncate">
					{current ? (
						<Shimmer>{stepLabel(current)}</Shimmer>
					) : (
						runSummary(steps)
					)}
				</span>
				<Icon
					name="chevron-right"
					size={13}
					strokeWidth={1.6}
					className={cn(
						"flex-none transition-transform duration-160 ease-finish motion-reduce:transition-none",
						open && "rotate-90",
					)}
				/>
			</button>
			{open ? (
				<div className="pt-1 pl-2">
					<Steps steps={steps} />
				</div>
			) : null}
		</div>
	);
}
