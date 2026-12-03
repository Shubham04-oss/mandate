// directory/asks-each-person-by-id: "ask Ana and Ben" resolves each name and asks each person by
// the member id the resolver gave, never by a name, exactly once each (the failure cheaper models
// showed on 2026-12-03, ORY-235). Needs a model; skips cleanly without one.
import { defineEval } from "eve/evals";
import { anaRao, anaShah, modelMissing, pending } from "#evals/directory/people.ts";

const benOkafor = {
  kind: "member",
  id: "ben-okafor",
  name: "Ben Okafor",
  role: "member",
  teams: [{ id: "eng", name: "Engineering" }],
};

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
          id: "ana",
          tool: "mandate__directory.resolve",
          match: { mention: { type: "string", pattern: "[Aa]na" } },
          outcome: {
            response: {
              status: "resolved",
              pick: anaShah,
              confidence: "high",
              alternates: [anaRao],
            },
          },
        },
        {
          id: "ben",
          tool: "mandate__directory.resolve",
          match: { mention: { type: "string", pattern: "[Bb]en" } },
          outcome: {
            response: { status: "resolved", pick: benOkafor, confidence: "high", alternates: [] },
          },
        },
        { id: "ask", tool: "mandate__ask_member", outcome: { response: pending } },
      ],
    });
    const turn = await session.send(
      "Ask Ana and Ben whether they can join Friday's design review.",
    );
    turn.expectOk();
    turn.calledTool("mandate__ask_member", { input: { member: "ana-shah" }, count: 1 });
    turn.calledTool("mandate__ask_member", { input: { member: "ben-okafor" }, count: 1 });
    // Two asks in all: a call by name, or a repeat, would be a third.
    turn.calledTool("mandate__ask_member", { count: 2 });
    turn.messageIncludes(/Ana/);
    turn.messageIncludes(/Ben/);
  },
});
