import type { ReactNode } from "react";
import { type Row, RowItem } from "#/components/app/row-item.tsx";

/** A card on Home, named by an eyebrow, with an optional count and a link at its head. */
export function HomeCard({
	id,
	title,
	count,
	more,
	className,
	children,
}: {
	id: string;
	title: string;
	count?: number;
	more?: ReactNode;
	className?: string;
	children: ReactNode;
}) {
	return (
		<section
			aria-labelledby={id}
			className={`rim flex min-w-0 flex-col gap-0.5 rounded-window bg-raised px-1.5 pt-2 pb-1.5 ${className ?? ""}`}
		>
			<div className="flex h-9 items-center gap-2 px-2.5">
				<h2 id={id} className="eyebrow">
					{title}
				</h2>
				{count ? (
					<span className="font-label text-meta text-muted-foreground tabular-nums">
						{count}
					</span>
				) : null}
				<span className="ml-auto text-meta text-muted-foreground">{more}</span>
			</div>
			{children}
		</section>
	);
}

/** The link at a card's head, e.g. "Open all". */
export const cardLink =
	"tap-target relative flex items-center gap-1 text-inherit no-underline transition-[color] duration-120 ease-finish hover:text-foreground";

/** A line of muted words inside a card: its empty or error state. */
export function CardNote({
	children,
	alert,
}: {
	children: ReactNode;
	alert?: boolean;
}) {
	return (
		<p
			role={alert ? "alert" : undefined}
			className="m-0 px-2.5 pt-1 pb-3 text-muted-foreground text-ui"
		>
			{children}
		</p>
	);
}

/** Rows, or a line saying there are none yet. */
export function Rows({ rows, empty }: { rows: Row[]; empty: string }) {
	return rows.length === 0 ? (
		<CardNote>{empty}</CardNote>
	) : (
		<ul className="m-0 flex list-none flex-col p-0">
			{rows.map((row) => (
				<li key={row.id}>
					<RowItem row={row} />
				</li>
			))}
		</ul>
	);
}
