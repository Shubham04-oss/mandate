import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import { api, type ChannelKind, type Conversation } from "#/lib/api/index.ts";
import {
	type ContinueFailure,
	type ContinueReason,
	channelName,
	continuedFrom,
	continueError,
} from "#/lib/conversation.ts";

/** What the panel says about a conversation that can't take a reply from here. */
function why(reason: ContinueReason, channel: ChannelKind): string {
	if (reason === "channel" && channel !== "web")
		return `This conversation is in ${channelName(channel)}. To reply, continue it here in a new chat with your agent.`;
	if (reason === "ended")
		return "This conversation has ended. Continue it in a new chat that starts from what was said here.";
	return "Or continue it in a new chat that starts from what was said here.";
}

// Words a reply into an ended chat couldn't send, waiting for the new chat's reply box. In memory
// only, so a message never lands in browser storage.
const carried = new Map<string, string>();

/** The words carried into conversation `id`'s reply box, once. */
export function takeCarried(id: string): string {
	const words = carried.get(id) ?? "";
	carried.delete(id);
	return words;
}

/**
 * Continue here, in place of the reply box: a new web chat with your own agent that starts from
 * this one. The core decides who may; a refusal leaves no button to press again.
 */
export function ContinueHere({
	conversation,
	reason,
	unsent,
	onStop,
}: {
	conversation: Pick<Conversation, "id" | "channel">;
	reason: ContinueReason;
	/** A reply the ended chat refused: it goes to the new chat's reply box, not lost. */
	unsent?: string;
	/** Set while there's a turn to stop, which the reply box would otherwise offer. */
	onStop?: () => void;
}) {
	const navigate = useNavigate();
	const router = useRouter();
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<ContinueFailure | null>(null);

	const go = async () => {
		setBusy(true);
		setFailure(null);
		try {
			const { conversation: id } = await api.conversations.continue(
				conversation.id,
			);
			if (unsent) carried.set(id, unsent);
			await navigate({
				to: "/agent/$conversationId",
				params: { conversationId: id },
			});
		} catch (e) {
			setFailure(continueError(e));
			// a new chat that couldn't start still shows in the list, failed
			void router.invalidate();
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="flex flex-wrap items-center gap-3 rounded-[22px] g2 surface-card py-3 pr-3 pl-5 [&_[data-slot=button]]:h-[38px] [&_[data-slot=button]]:rounded-[16px]">
			<div className="flex min-w-0 flex-1 basis-48 flex-col gap-1">
				<span className="text-ui text-soft-foreground leading-normal">
					{why(reason, conversation.channel)}
				</span>
				{unsent ? (
					<span className="text-meta text-muted-foreground leading-normal">
						Your message wasn't sent. It will be waiting in the new chat.
					</span>
				) : null}
				{failure ? (
					<span
						role="alert"
						className="text-meta text-danger-foreground leading-normal"
					>
						{failure.text}
					</span>
				) : null}
			</div>
			{onStop ? (
				<Button variant="outline" onClick={onStop}>
					Stop
				</Button>
			) : null}
			{failure?.unavailable ? null : (
				<Button onClick={go} disabled={busy}>
					{busy
						? "Continuing…"
						: reason === "channel"
							? "Continue here"
							: "Continue in a new chat"}
				</Button>
			)}
		</div>
	);
}

/** A small link back to the conversation this chat continues. */
export function ContinuedFrom({
	from,
}: {
	from: NonNullable<Conversation["continued_from"]>;
}) {
	return (
		<Link
			to="/agent/$conversationId"
			params={{ conversationId: from.id }}
			className="tap-target relative self-start text-ui text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
		>
			{continuedFrom(from.channel)}
		</Link>
	);
}
