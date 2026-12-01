import { useNavigate, useRouter } from "@tanstack/react-router";
import { useId, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { ApiError, api, type MemberRequest } from "#/lib/api/index.ts";
import { MAX_ANSWER, nameOf } from "#/lib/requests.ts";

/**
 * A quick answer to a teammate's question, for the tray: a line to write back, or hand it to your
 * agent, or say no. Only the asker sees a quick answer; the Requests page offers the thread too.
 */
export function RequestReply({
	request: r,
	onDone,
}: {
	request: MemberRequest;
	/** Told what was said once it holds, e.g. to move focus when this row goes. */
	onDone?: (outcome: string) => void;
}) {
	const router = useRouter();
	const navigate = useNavigate();
	const asker = nameOf(r.from);
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const fieldId = useId();
	const run = async (act: () => Promise<string>) => {
		setBusy(true);
		setError(null);
		try {
			const outcome = await act();
			onDone?.(outcome);
			// the badge, the tray and the Requests page all need the inbox again
			void router.invalidate();
		} catch (e) {
			// the core says why: settled already, or the answer looked like instructions
			setError(
				e instanceof ApiError ? e.message : "Something went wrong. Try again.",
			);
		} finally {
			setBusy(false);
		}
	};
	const trimmed = text.trim();
	const send = () =>
		run(async () => {
			await api.requests.answer(r.id, trimmed, "asker");
			return `You answered ${asker}.`;
		});
	return (
		<div className="flex flex-col gap-2">
			<form
				className="flex gap-2"
				onSubmit={(e) => {
					e.preventDefault();
					if (trimmed && !busy) void send();
				}}
			>
				<label htmlFor={fieldId} className="sr-only">
					Answer {asker}
				</label>
				<Input
					id={fieldId}
					value={text}
					maxLength={MAX_ANSWER}
					onChange={(e) => setText(e.target.value)}
					placeholder={`Reply to ${asker}`}
					className="h-8 flex-1 text-ui max-md:text-[16px]"
				/>
				<Button type="submit" size="sm" disabled={busy || !trimmed}>
					Send
				</Button>
			</form>
			<div className="flex flex-wrap items-center gap-x-1.5 text-meta text-muted-foreground">
				<button
					type="button"
					disabled={busy}
					onClick={() =>
						run(async () => {
							const { conversation } = await api.requests.delegate(r.id);
							await navigate({
								to: "/agent/$conversationId",
								params: { conversationId: conversation },
							});
							return "Your agent is drafting an answer.";
						})
					}
					className="cursor-pointer border-0 bg-transparent p-0 text-soft-foreground underline-offset-2 transition-[color] duration-120 ease-finish hover:text-foreground hover:underline disabled:cursor-default"
				>
					Let my agent draft it
				</button>
				<span aria-hidden="true">·</span>
				<button
					type="button"
					disabled={busy}
					onClick={() =>
						run(async () => {
							await api.requests.decline(r.id);
							return `You declined ${asker}'s request.`;
						})
					}
					className="cursor-pointer border-0 bg-transparent p-0 text-soft-foreground underline-offset-2 transition-[color] duration-120 ease-finish hover:text-foreground hover:underline disabled:cursor-default"
				>
					Decline
				</button>
				<span aria-hidden="true">·</span>
				<span>Only {asker} sees it</span>
			</div>
			{error ? (
				<p role="alert" className="m-0 text-danger-text text-ui">
					{error}
				</p>
			) : null}
		</div>
	);
}
