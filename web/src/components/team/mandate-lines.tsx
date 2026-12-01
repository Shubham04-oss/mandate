import { Button } from "#/components/ui/button.tsx";
import {
	type MandateItem,
	type Mandates,
	mandateLabel,
	mandateLines,
} from "#/lib/team-space.ts";

const day = (iso: string) =>
	new Date(iso).toLocaleDateString([], {
		day: "numeric",
		month: "short",
	});

/**
 * One principal's grants in three plain lines: runs alone, asks first, never. Reused by agent
 * profiles. `onRevoke` is given only to a viewer the core lets change grants; it still decides.
 */
export function MandateLines({
	mandates,
	onRevoke,
	busy,
}: {
	mandates: Mandates;
	onRevoke?: (item: MandateItem) => void;
	/** The item being revoked, whose button waits. */
	busy?: string | null;
}) {
	return (
		<dl className="m-0 flex flex-col">
			{mandateLines.map((line) => (
				<div
					key={line}
					className="flex flex-col gap-1 border-border border-t px-4 py-3 first:border-t-0 sm:flex-row sm:gap-4"
				>
					<dt className="w-28 flex-none font-label text-foreground text-ui">
						{mandateLabel[line]}
					</dt>
					<dd className="m-0 flex min-w-0 flex-1 flex-col gap-1.5">
						{mandates[line].length === 0 ? (
							<span className="text-muted-foreground text-ui">
								{line === "never"
									? "Anything without a live grant."
									: "Nothing."}
							</span>
						) : (
							<>
								{mandates[line].map((item) => (
									<span
										key={item.key}
										className="flex flex-wrap items-center gap-x-2 gap-y-1"
									>
										<span className="text-soft-foreground text-ui [overflow-wrap:anywhere]">
											{item.title}
										</span>
										<span className="text-meta text-muted-foreground tabular-nums">
											{line === "never"
												? `ended ${day(item.until)}`
												: `until ${day(item.until)}`}
										</span>
										{onRevoke && line !== "never" ? (
											<Button
												size="xs"
												variant="outline"
												className="ml-auto"
												disabled={!!busy}
												aria-label={`Revoke ${item.title}`}
												onClick={() => onRevoke(item)}
											>
												{busy === item.key ? "Revoking…" : "Revoke"}
											</Button>
										) : null}
									</span>
								))}
								{line === "never" ? (
									<span className="text-meta text-muted-foreground">
										And anything else without a live grant.
									</span>
								) : null}
							</>
						)}
					</dd>
				</div>
			))}
		</dl>
	);
}
