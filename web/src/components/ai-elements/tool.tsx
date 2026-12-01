import type { DynamicToolUIPart } from "ai";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "#/components/ui/collapsible.tsx";
import type { ToolStatus } from "#/lib/api/index.ts";
import { stepLabel, toolTitle } from "#/lib/conversation.ts";

/** Where a tool part has got to, in the core's words, for the labels the chat already has. */
export function partStatus(part: DynamicToolUIPart): ToolStatus {
	switch (part.state) {
		case "input-streaming":
		case "approval-requested":
			return "requested";
		case "input-available":
		case "approval-responded":
			return "running";
		case "output-available":
			return "completed";
		case "output-error":
			return "failed";
		case "output-denied":
			return "denied";
	}
}

export const isOpenPart = (part: DynamicToolUIPart) =>
	partStatus(part) === "requested" || partStatus(part) === "running";

/** What a call was given, as plain rows: the page first, under a name people use. */
function inputRows(input: unknown): [string, string][] {
	if (typeof input !== "object" || input === null) return [];
	const shown = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
	return Object.entries(input)
		.map(([k, v]): [string, string] =>
			k === "url"
				? ["Page", shown(v).replace(/^https?:\/\//, "")]
				: [k, shown(v)],
		)
		.sort(([a], [b]) => (a === "Page" ? -1 : b === "Page" ? 1 : 0));
}

/**
 * After AI Elements' Tool: one thing your agent did, as one quiet line in the chat, that opens to
 * what it was given when there is something to show.
 */
export function Tool({
	part,
	unfinished,
	note,
}: {
	part: DynamicToolUIPart;
	/** The turn is over: a call still open never said how it ended. */
	unfinished: boolean;
	/** A word after the label, such as how its approval was decided. */
	note?: string;
}) {
	const status = partStatus(part);
	const cut = unfinished && isOpenPart(part);
	const rows = inputRows(part.input);
	const label = cut
		? `${toolTitle(part.toolName)} · didn't finish`
		: stepLabel({ tool: part.toolName, status });
	const line = (
		<>
			<span className="grid size-5 flex-none place-items-center">
				{cut ? (
					<StatusMark mark="lost" label="Didn't finish" size={15} />
				) : (
					<ToolMark status={status} />
				)}
			</span>
			<span className="text-soft-foreground">{label}</span>
			{note ? (
				<>
					<span aria-hidden="true">·</span>
					<span className="text-[12px]">{note}</span>
				</>
			) : null}
		</>
	);
	if (rows.length === 0)
		return (
			<div className="flex items-center gap-2 text-[12.5px] text-muted-foreground">
				{line}
			</div>
		);
	return (
		<Collapsible>
			<CollapsibleTrigger className="group flex cursor-pointer items-center gap-2 rounded-row border-0 bg-transparent p-0 text-left text-[12.5px] text-muted-foreground hover:text-foreground">
				{line}
				<Icon
					name="chevron-right"
					size={12}
					className="transition-transform duration-150 ease-finish group-data-[panel-open]:rotate-90"
				/>
			</CollapsibleTrigger>
			<CollapsibleContent>
				<dl className="m-0 mt-2 ml-7 grid grid-cols-[76px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[12.5px] leading-normal">
					{rows.map(([k, v]) => (
						<div key={k} className="contents">
							<dt className="text-muted-foreground">{k}</dt>
							<dd className="m-0 [overflow-wrap:anywhere]">{v}</dd>
						</div>
					))}
				</dl>
			</CollapsibleContent>
		</Collapsible>
	);
}

function ToolMark({ status }: { status: ToolStatus }) {
	if (status === "requested" || status === "running")
		return <StatusMark mark="working" label="Under way" size={15} />;
	if (status === "completed")
		return <StatusMark mark="done" label="Done" size={15} />;
	return (
		<StatusMark
			mark="failed"
			label={status === "denied" ? "Not done" : "Failed"}
			size={15}
			className="text-muted-foreground"
		/>
	);
}

/**
 * A run of tool calls as one line: the latest step in the place of the ones before it, so a busy
 * turn doesn't grow a list. With more than one, the count opens the whole run.
 */
export function ToolRun({
	parts,
	unfinished,
	noteFor,
}: {
	parts: DynamicToolUIPart[];
	unfinished: boolean;
	noteFor: (part: DynamicToolUIPart) => string | undefined;
}) {
	const latest = parts.at(-1);
	if (!latest) return null;
	if (parts.length === 1)
		return (
			<Tool part={latest} unfinished={unfinished} note={noteFor(latest)} />
		);
	return (
		<Collapsible>
			<div className="flex items-center gap-2">
				<div className="min-w-0">
					<Tool part={latest} unfinished={unfinished} note={noteFor(latest)} />
				</div>
				<CollapsibleTrigger className="group flex flex-none cursor-pointer items-center gap-1 rounded-full border-0 bg-hover px-2 py-0.5 text-[11.5px] text-muted-foreground tabular-nums hover:text-foreground">
					{parts.length} steps
					<Icon
						name="chevron-right"
						size={11}
						className="transition-transform duration-150 ease-finish group-data-[panel-open]:rotate-90"
					/>
				</CollapsibleTrigger>
			</div>
			<CollapsibleContent>
				<ol className="m-0 mt-2 ml-2.5 flex list-none flex-col gap-1.5 border-[var(--border-quiet)] border-l p-0 pl-3">
					{parts.map((p) => (
						<li key={p.toolCallId}>
							<Tool part={p} unfinished={unfinished} note={noteFor(p)} />
						</li>
					))}
				</ol>
			</CollapsibleContent>
		</Collapsible>
	);
}
