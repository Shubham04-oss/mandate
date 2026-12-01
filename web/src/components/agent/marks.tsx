import { runMarks } from "#/components/app/run-state-badge.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import type { ConversationState } from "#/lib/api/index.ts";
import { runState } from "#/lib/run-state.ts";

/** Where a conversation stands, in the run-state words. Nothing once it's done: lists stay quiet. */
export function StateMark({ state }: { state: ConversationState }) {
	const s = runState(state);
	if (s.state === "done") return null;
	return <StatusMark mark={runMarks[s.state]} label={s.label} size={14} />;
}
