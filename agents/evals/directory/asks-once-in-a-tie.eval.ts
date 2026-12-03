// directory/asks-once-in-a-tie: two Anas in the asker's team. The agent asks once which one, then
// confirms the answer with `choose` and asks her, without asking again. Needs a model; skips
// cleanly without one.
import { defineEval } from "eve/evals";
import {
  anaRaoInEngineering,
  anaShah,
  modelMissing,
  pending,
  resolvedNext,
} from "#evals/directory/people.ts";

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
          id: "choose",
          tool: "mandate__directory.resolve",
          match: { choose: { type: "string" } },
          outcome: {
            response: {
              status: "resolved",
              next: resolvedNext,
              pick: anaRaoInEngineering,
              confidence: "high",
              alternates: [anaShah],
            },
          },
        },
        {
          id: "tie",
          tool: "mandate__directory.resolve",
          outcome: {
            response: { status: "ambiguous", candidates: [anaRaoInEngineering, anaShah] },
          },
        },
        { id: "ask", tool: "mandate__ask_member", outcome: { response: pending } },
      ],
    });

    const question = await session.send("Ask Ana whether the release notes are ready for Friday.");
    question.expectOk();
    question.calledTool("mandate__directory.resolve");
    question.notCalledTool("mandate__ask_member");
    question.messageIncludes(/Shah/);
    question.messageIncludes(/Rao/);

    const answer = await session.send("Ana Rao.");
    answer.expectOk();
    answer.calledTool("mandate__directory.resolve", {
      input: { choose: "ana-rao" },
    });
    answer.calledTool("mandate__ask_member", { input: { member: "ana-rao" }, count: 1 });
  },
});
