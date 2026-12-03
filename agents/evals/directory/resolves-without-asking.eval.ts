// directory/resolves-without-asking: "ask Ana" goes to the Ana the core's resolver picked (the
// asker's team's) without asking which one, and says who was understood. Needs a model; skips
// cleanly without one.
import { defineEval } from "eve/evals";
import { anaRao, anaShah, modelMissing, pending, resolvedNext } from "#evals/directory/people.ts";

export default defineEval({
  async test(t) {
    const missing = modelMissing();
    if (missing) {
      t.skip(missing);
      return;
    }
    const session = await t.session({
      stubs: [
        {
          id: "resolve",
          tool: "mandate__directory.resolve",
          outcome: {
            response: {
              status: "resolved",
              next: resolvedNext,
              pick: anaShah,
              confidence: "medium",
              alternates: [anaRao],
            },
          },
        },
        { id: "ask", tool: "mandate__ask_member", outcome: { response: pending } },
      ],
    });
    const turn = await session.send("Ask Ana whether the release notes are ready for Friday.");
    turn.expectOk();
    turn.calledTool("mandate__directory.resolve", { input: { mention: /ana/i } });
    turn.calledTool("mandate__ask_member", { input: { member: "ana-shah" }, count: 1 });
    turn.notCalledTool("mandate__members.find");
    turn.messageIncludes(/Ana Shah|Engineering/);
  },
});
