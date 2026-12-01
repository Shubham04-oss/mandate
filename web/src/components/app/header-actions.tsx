import { getRouteApi, Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Decide } from "#/components/agent/decide.tsx";
import { PersonAvatar } from "#/components/auth/parts.tsx";
import { Icon, type IconName } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { AvatarGroup } from "#/components/ui/avatar.tsx";
import { buttonVariants } from "#/components/ui/button.tsx";
import { describeApproval } from "#/lib/activity.ts";
import { agentLabel } from "#/lib/agent-name.ts";
import type { Approval, MemberRequest, PendingItem } from "#/lib/api/index.ts";
import { timeLeft } from "#/lib/approvals.ts";
import { handoffs as takeable } from "#/lib/pending.ts";
import { clock, formatTime, usePref } from "#/lib/preferences.ts";
import { nameOf } from "#/lib/requests.ts";
import { RequestReply } from "./request-reply.tsx";

/** How many items the tray shows at once; the rest are a link away. */
export const PANEL_ASKS = 4;

const appRoute = getRouteApi("/_app");

/**
 * The header's actions, on its right: things that need the person (approvals now; notifications
 * and quick tools later). Each one is there only while it has something to say.
 */
export function HeaderActions({ children }: { children: ReactNode }) {
	return <div className="flex items-center gap-1">{children}</div>;
}

/**
 * One action: an icon in the header, with a count. It opens a panel in the header's own colour,
 * so the person can act there and carry on; Escape or a click elsewhere folds it back.
 */
export function HeaderAction({
	label,
	icon,
	count,
	children,
}: {
	/** What the icon says to screen readers and in its tooltip, e.g. "3 need you". */
	label: string;
	icon: IconName;
	count: number;
	children: ReactNode;
}) {
	const [open, setOpen] = useState(false);
	// What's inside mounts on first open, so an ask counts as shown only once someone opened it.
	const [opened, setOpened] = useState(false);
	const box = useRef<HTMLDivElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const panelId = useId();

	useEffect(() => {
		if (!open) return;
		const away = (e: PointerEvent) => {
			if (!box.current?.contains(e.target as Node)) setOpen(false);
		};
		const onEscape = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			setOpen(false);
			trigger.current?.focus();
		};
		document.addEventListener("pointerdown", away);
		document.addEventListener("keydown", onEscape);
		return () => {
			document.removeEventListener("pointerdown", away);
			document.removeEventListener("keydown", onEscape);
		};
	}, [open]);

	return (
		<div ref={box} className="relative">
			<button
				ref={trigger}
				type="button"
				aria-label={label}
				title={label}
				aria-expanded={open}
				aria-controls={panelId}
				onClick={() => {
					setOpen((o) => !o);
					setOpened(true);
				}}
				className="tap-target relative grid size-8 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted-foreground transition-[background-color,color] duration-120 ease-finish hover:bg-hover hover:text-foreground aria-expanded:bg-selected aria-expanded:text-foreground"
			>
				<Icon name={icon} size={18} strokeWidth={1.8} />
				<span
					aria-hidden="true"
					// gold is the colour of "needs you"; its ink reads at 7:1
					className="absolute -top-0.5 -right-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-gold-solid px-1 text-gold-ink text-micro tabular-nums leading-none shadow-[0_0_0_2px_var(--base)]"
				>
					{count}
				</span>
			</button>
			{/* grows from the icon: rows 0fr to 1fr reach the panel's own height without measuring it.
			    Below the split the icon sits inset from the edge, so the panel spans the screen instead. */}
			<div
				className={`fixed top-[calc(3.5rem+env(safe-area-inset-top))] right-[calc(0.75rem+env(safe-area-inset-right))] left-[calc(0.75rem+env(safe-area-inset-left))] z-30 grid origin-top-right split:absolute split:top-[calc(100%+8px)] split:right-0 split:left-auto split:w-[380px] rounded-card bg-background rim-glass transition-[grid-template-rows,opacity,scale] duration-160 ease-finish ${open ? "grid-rows-[1fr] opacity-100" : "pointer-events-none scale-[0.97] grid-rows-[0fr] opacity-0"}`}
			>
				<section
					id={panelId}
					aria-label={label}
					inert={!open}
					className="min-h-0 overflow-hidden"
				>
					<div className="flex max-h-[min(520px,70dvh)] flex-col overflow-y-auto px-4 pt-3 pb-3.5">
						{opened ? children : null}
					</div>
				</section>
			</div>
		</div>
	);
}

/** What waits on the person: asks to decide, browsers to take over, and questions to answer. */
type Item =
	| { kind: "approval"; approval: Approval }
	| { kind: "handoff"; handoff: PendingItem & { session: string } }
	| { kind: "request"; request: MemberRequest };

/** The agent an ask came through, named for the viewer (whose it is, when not theirs). */
function AgentLabel({ agent }: { agent: Approval["agent"] }) {
	return agentLabel(agent, appRoute.useLoaderData().me.person.id);
}

/**
 * Everything that needs the person, handled right from the header: Approve or Deny an ask, take
 * over a browser the agent handed them, or answer a teammate's question in a line. The full pages
 * are a link away, for history and detail.
 */
export function NeedsYouAction({
	waiting,
	requests = [],
	handoffs = [],
}: {
	/** Asks this person can decide. */
	waiting: Approval[];
	/** Teammates' questions waiting on this person's answer. */
	requests?: MemberRequest[];
	/** Browsers the person's agent handed them; any other pending item waits on someone else. */
	handoffs?: PendingItem[];
}) {
	const timeFormat = usePref(clock);
	const list = useRef<HTMLUListElement>(null);
	// where the handled item stood, so focus lands on the item now in its place
	const handled = useRef<number | null>(null);
	const [said, setSaid] = useState("");
	// Once the handled item leaves, focus goes to the item in its place, never to a button:
	// a second Enter must not approve an ask the person hasn't read.
	// biome-ignore lint/correctness/useExhaustiveDependencies: it must run when the list changes
	useEffect(() => {
		const at = handled.current;
		if (at === null) return;
		handled.current = null;
		const rows = list.current?.querySelectorAll<HTMLLIElement>(":scope > li");
		if (rows?.length) rows[Math.min(at, rows.length - 1)].focus();
	}, [waiting, requests, handoffs]);
	// a browser session lasts half an hour at most, so it comes before a day-long question
	const items: Item[] = [
		...waiting.map((approval) => ({ kind: "approval" as const, approval })),
		...takeable(handoffs).map((handoff) => ({
			kind: "handoff" as const,
			handoff,
		})),
		...requests.map((request) => ({ kind: "request" as const, request })),
	];
	if (items.length === 0) return null;
	const askers = [
		...new Map(
			waiting.map((a) => [a.requested_by.id, a.requested_by]),
		).values(),
	].slice(0, 3);
	const shown = items.slice(0, PANEL_ASKS);
	const more = items.length - shown.length;
	const done = (i: number) => (outcome: string) => {
		setSaid(outcome);
		handled.current = i;
	};
	return (
		<HeaderAction
			label={`${items.length} need you`}
			icon="shield-check"
			count={items.length}
		>
			<div className="flex h-8 items-center gap-2 pb-2 font-label text-foreground text-ui">
				<StatusMark mark="needs-you" size={14} />
				<span className="flex-1 tabular-nums">{items.length} need you</span>
				<AvatarGroup className="-space-x-1.5 *:data-[slot=avatar]:ring-background">
					{askers.map((person) => (
						<PersonAvatar key={person.id} person={person} className="size-5" />
					))}
				</AvatarGroup>
			</div>
			{/* outlives the item it came from, so what was done is still announced */}
			<output className="sr-only">{said}</output>
			<ul ref={list} className="m-0 flex list-none flex-col p-0">
				{shown.map((item, i) =>
					item.kind === "approval" ? (
						<li
							key={item.approval.id}
							tabIndex={-1}
							className="flex flex-col gap-3 border-border border-t py-3.5"
						>
							<div className="flex flex-col gap-0.5">
								<span className="font-label text-foreground text-ui">
									{describeApproval(item.approval)}
								</span>
								<span className="text-meta text-muted-foreground">
									<AgentLabel agent={item.approval.agent} /> · asked by{" "}
									{item.approval.requested_by.name} · waits until{" "}
									<span className="tabular-nums">
										{formatTime(item.approval.expires_at, timeFormat)}
									</span>
								</span>
							</div>
							<Decide approval={item.approval} onDecided={done(i)} />
						</li>
					) : item.kind === "handoff" ? (
						<li
							key={item.handoff.id}
							tabIndex={-1}
							className="flex flex-col gap-2.5 border-border border-t py-3.5"
						>
							<div className="flex flex-col gap-0.5">
								<span className="text-meta text-muted-foreground">
									{item.handoff.host || "A site"} ·{" "}
									{timeLeft(item.handoff.expires_at)}
								</span>
								<span className="font-semibold text-ui">
									Your agent handed you the browser
								</span>
							</div>
							<Link
								to="/browser/$sessionId"
								params={{ sessionId: item.handoff.session }}
								className={buttonVariants({ size: "sm", className: "w-fit" })}
							>
								Take over
							</Link>
						</li>
					) : (
						<li
							key={item.request.id}
							tabIndex={-1}
							className="flex flex-col gap-2.5 border-border border-t py-3.5"
						>
							<div className="flex flex-col gap-0.5">
								<span className="text-meta text-muted-foreground">
									{nameOf(item.request.from)} asks ·{" "}
									<span className="tabular-nums">
										{timeLeft(item.request.expires_at)}
									</span>
								</span>
								<span className="font-label text-foreground text-ui [overflow-wrap:anywhere]">
									{item.request.question}
								</span>
							</div>
							<RequestReply request={item.request} onDone={done(i)} />
						</li>
					),
				)}
			</ul>
			<div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-border border-t pt-3 text-meta">
				{more > 0 ? (
					<span className="text-muted-foreground tabular-nums">
						{more} more
					</span>
				) : null}
				<Link
					to="/approvals"
					className="tap-target relative flex items-center gap-1 text-muted-foreground no-underline transition-[color] duration-120 ease-finish hover:text-foreground"
				>
					Approvals
					<Icon name="chevron-right" size={14} />
				</Link>
				<Link
					to="/requests"
					className="tap-target relative flex items-center gap-1 text-muted-foreground no-underline transition-[color] duration-120 ease-finish hover:text-foreground"
				>
					Requests
					<Icon name="chevron-right" size={14} />
				</Link>
				<Link
					to="/pending"
					className="tap-target relative flex items-center gap-1 text-muted-foreground no-underline hover:text-foreground"
				>
					Pending
					<Icon name="chevron-right" size={13} />
				</Link>
			</div>
		</HeaderAction>
	);
}
