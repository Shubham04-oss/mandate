import { useNavigate, useRouter } from "@tanstack/react-router";
import { toast } from "sonner";
import { lengthBucket, track } from "#/lib/analytics.ts";
import { ApiError, api } from "#/lib/api/index.ts";

/**
 * Starts a conversation with your agent, or with `agent` (a bot of one of your teams), and opens it;
 * resolves false when it couldn't start.
 */
export function useStartConversation() {
	const navigate = useNavigate();
	const router = useRouter();
	return async (message: string, agent?: string): Promise<boolean> => {
		try {
			const c = await api.conversations.start(message, agent);
			// The core counts the conversation; this counts the message, as its length only.
			track("message_sent", { length: lengthBucket(message), first: true });
			await navigate({
				to: "/agent/$conversationId",
				params: { conversationId: c.id },
			});
			return true;
		} catch (e) {
			toast(
				e instanceof ApiError
					? e.message
					: "Couldn't send your message. Try again.",
			);
			// A start that failed can still leave a failed conversation in the list.
			void router.invalidate();
			return false;
		}
	};
}
