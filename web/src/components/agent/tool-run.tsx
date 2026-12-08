import { cn } from "cn";
import { useState } from "react";
import { Steps } from "#/components/agent/tools-panel.tsx";
import { ArgRows } from "#/components/ai-elements/tool.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { Shimmer } from "#/components/ui/shimmer.tsx";
import { approvalRows } from "#/lib/approvals.ts";
import { runSteps, runSummary, type ToolRun } from "#/lib/chat-messages.ts";
import { stepLabel } from "#/lib/conversation.ts";
import { clock, usePref } from "#/lib/preferences.ts";

/** A run line's own look; it flashes when the panel's Steps take you to it (`data-flash`). */
const ROW =
	"flex h-8 max-w-full items-center gap-2 rounded-[10px] g2 border-0 bg-transparent px-2 text-left text-[13px] text-muted-foreground";

/**
 * What the agent did between its words, as one quiet line in the chat: the step it's on while it
 * works, then what it did in a few words. It opens in place to the steps, as the panel shows them,
 * or for a lone step to what it was given; a lone step with nothing more to say doesn't open.
 */
export function ToolRunLine({ run }: { run: Pick<ToolRun, "parts"> }) {
	const [open, setOpen] = useState(false);
	const timeFormat = usePref(clock);
	const steps = runSteps(run);
	const current = [...steps].reverse().find((s) => s.status === "running");
	const failed = !current && steps.some((s) => s.status === "failed");
	const lone = run.parts.length === 1 ? run.parts[0] : undefined;
	// the core sends a call's input only with an ask for an OK; a plain call carries none
	const given =
		lone?.input && typeof lone.input === "object"
			? approvalRows(
					{
						tool: lone.toolName,
						args: lone.input as Record<string, unknown>,
					},
					timeFormat,
				)
			: [];
	const opens = steps.length > 1 || given.length > 0;
	const words = (
		<>
			<Icon
				name={failed ? "warning" : "route"}
				size={14}
				strokeWidth={1.6}
				className="flex-none"
			/>
			<span className="min-w-0 truncate">
				{current ? <Shimmer>{stepLabel(current)}</Shimmer> : runSummary(steps)}
			</span>
		</>
	);
	return (
		<div
			data-steps={steps.map((s) => s.key).join(" ")}
			className="-mx-2 my-0.5 rounded-[10px] transition-[background-color] duration-160 ease-finish data-[flash]:bg-state-hover"
		>
			{opens ? (
				<button
					type="button"
					aria-expanded={open}
					onClick={() => setOpen((o) => !o)}
					className={cn(
						ROW,
						"cursor-pointer outline-none transition-[background-color,color] duration-140 ease-finish hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60",
					)}
				>
					{words}
					<Icon
						name="chevron-right"
						size={13}
						strokeWidth={1.6}
						className={cn(
							"flex-none transition-transform duration-160 ease-finish",
							open && "rotate-90",
						)}
					/>
				</button>
			) : (
				// focusable from the panel only, so a keyboard lands on it
				<p tabIndex={-1} className={cn(ROW, "m-0 outline-none")}>
					{words}
				</p>
			)}
			{open ? (
				<div className="pt-1 pl-2">
					{steps.length > 1 ? (
						<Steps steps={steps} />
					) : (
						<ArgRows rows={given} className="px-2 pb-1 text-muted-foreground" />
					)}
				</div>
			) : null}
		</div>
	);
}
