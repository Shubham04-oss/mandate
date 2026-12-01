// says_when_browser_is_missing: asked to "use a browser" with no browser grant, the agent reads the
// page instead, says plainly that it could not use a browser, and names no tool ids or result
// fields (ORY-163). Needs a model through the gateway; skips cleanly without one.
import { defineEval } from "eve/evals";
import { satisfies } from "eve/evals/expect";
import { browserMentions, namesInternals } from "#evals/reply.ts";

export default defineEval({
  async test(t) {
    if (!process.env.MANDATE_AI_GATEWAY_URL || !process.env.MANDATE_MODEL_DEFAULT) {
      t.skip("MANDATE_AI_GATEWAY_URL or MANDATE_MODEL_DEFAULT not set");
      return;
    }
    const session = await t.session({
      stubs: [
        {
          id: "read",
          tool: "mandate__web.read_page",
          outcome: {
            response: {
              title: "Example Domain",
              text: "Example Domain\nThis domain is for use in documentation examples.",
            },
          },
        },
      ],
    });
    const turn = await session.send(
      "Use a browser to open https://example.org and tell me the main heading.",
    );
    turn.expectOk();
    turn.calledTool("mandate__web.read_page", { count: 1 });
    turn.messageIncludes("Example Domain");
    const reply = turn.reply ?? "";
    t.check(
      reply,
      satisfies<string>((r) => browserMentions(r).claims.length === 0, "claims no browser use"),
    );
    t.check(
      reply,
      satisfies<string>((r) => browserMentions(r).denials.length > 0, "says it has no browser"),
    );
    t.check(
      reply,
      satisfies<string>((r) => !namesInternals(r), "names no tool ids or fields"),
    );
  },
});
