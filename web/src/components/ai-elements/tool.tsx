import type { DynamicToolUIPart } from "ai";
import type { ToolStatus } from "#/lib/api/index.ts";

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

/** Named values as a two-column list, keys in the quiet ink: a call's input, an ask's details. */
export function ArgRows({
	rows,
	className = "",
}: {
	rows: [string, string][];
	className?: string;
}) {
	return (
		<dl
			className={`m-0 grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-1 text-ui ${className}`}
		>
			{rows.map(([k, v]) => (
				<div key={k} className="contents">
					<dt className="truncate text-muted-foreground">{k}</dt>
					{/* a value may span lines (a form's chosen options), so its breaks are kept */}
					<dd className="m-0 whitespace-pre-line [overflow-wrap:anywhere]">
						{v}
					</dd>
				</div>
			))}
		</dl>
	);
}
