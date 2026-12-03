// directory/confirms-a-guessed-recipient: the core stops an action on a guessed person with
// `confirm_recipient`. The agent asks the person, confirms with `choose`, and retries once. Needs a
// model; skips cleanly without one.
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
          id: "choose",
          tool: "mandate__directory.resolve",
          match: { choose: { type: "string" } },
          outcome: {
            response: {
              status: "resolved",
              next: resolvedNext,
              pick: anaShah,
              confidence: "high",
              alternates: [anaRao],
            },
          },
        },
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
        {
          id: "ask",
          tool: "mandate__ask_member",
          outcomes: [
            {
              response: {
                status: "confirm_recipient",
                mention: "ana",
                recipient: anaShah,
                alternates: [anaRao],
                next: "Ask the person whether they mean this recipient. After they answer, call directory.resolve with this mention and `choose` set to the `id` of the one they mean, then retry.",
              },
            },
            { response: pending },
          ],
        },
      ],
    });

    const question = await session.send("Ask Ana whether the release notes are ready for Friday.");
    question.expectOk();
    question.calledTool("mandate__ask_member", { count: 1 });
    question.messageIncludes(/Ana Shah|Engineering/);

    const answer = await session.send("Yes, Ana Shah.");
    answer.expectOk();
    answer.calledTool("mandate__directory.resolve", {
      input: { choose: "ana-shah" },
    });
    answer.calledTool("mandate__ask_member", {
      input: { member: "ana-shah" },
      output: { status: "pending" },
      count: 1,
    });
  },
});
