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

/**
 * Continue here, in place of the reply box: a new web chat with your own agent that starts from
 * this one. The core decides who may; a refusal leaves no button to press again.
 */
export function ContinueHere({
	conversation,
	reason,
	onStop,
}: {
	conversation: Pick<Conversation, "id" | "channel">;
	reason: ContinueReason;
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
		<div className="rim-lift flex flex-wrap items-center gap-3 rounded-window bg-raised py-3 pr-3 pl-[18px]">
			<div className="flex min-w-0 flex-1 basis-48 flex-col gap-1">
				<span className="text-[13px] text-soft-foreground leading-normal">
					{why(reason, conversation.channel)}
				</span>
				{failure ? (
					<span
						role="alert"
						className="text-[12px] text-danger-foreground leading-normal"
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
			className="tap-target relative self-start text-[12.5px] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
		>
			{continuedFrom(from.channel)}
		</Link>
	);
}
