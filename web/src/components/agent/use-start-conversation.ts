import { useNavigate, useRouter } from "@tanstack/react-router";
import { toast } from "sonner";
import { lengthBucket, track } from "#/lib/analytics.ts";
import { ApiError, api } from "#/lib/api/index.ts";
import { pickedSource } from "#/lib/local-sources.ts";
import { sendLocal } from "#/lib/local-turn.ts";

/**
 * Starts a conversation with your agent, or with `agent` (a bot of one of your teams), and opens it;
 * resolves false when it couldn't start. With `local`, it runs on the AI app picked on this Mac,
 * if any, and on Mandate's model when that app can't take it.
 */
export function useStartConversation({ local = false } = {}) {
	const navigate = useNavigate();
	const router = useRouter();
	const open = (conversationId: string) =>
		navigate({ to: "/agent/$conversationId", params: { conversationId } });
	const start = async (message: string, agent?: string): Promise<boolean> => {
		try {
			const c = await api.conversations.start(message, agent);
			// The core counts the conversation; this counts the message, as its length only.
			track("message_sent", { length: lengthBucket(message), first: true });
			await open(c.id);
			return true;
		} catch (e) {
			toast(
				e instanceof ApiError ? e.message : "Something went wrong. Try again.",
			);
			// A start that failed can still leave a failed conversation in the list.
			void router.invalidate();
			return false;
		}
	};
	return async (message: string, agent?: string): Promise<boolean> => {
		const picked = local ? pickedSource() : undefined;
		if (!picked) return start(message, agent);
		return sendLocal({
			...picked,
			message,
			agent,
			onStarted: async (id) => {
				track("message_sent", { length: lengthBucket(message), first: true });
				// the sidebar lists the chat the Mac app's turn just made
				void router.invalidate();
				await open(id);
			},
			fallback: () => start(message, agent),
			say: (text) => toast(text),
		});
	};
}
