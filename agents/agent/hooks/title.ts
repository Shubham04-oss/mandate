// After a web chat's first reply, eve suggests its title (ORY-177, lib/title.ts).
import { defineState } from "eve/context";
import { deliveries, reply } from "eve/events";
import { defineHook } from "eve/hooks";
import { coreKey } from "#lib/assertion.ts";
import { identityOf } from "#lib/caller.ts";
import { corePrivateUrl } from "#lib/core.ts";
import { gatewayModel, testModel, withMetadata } from "#lib/model.ts";
import { turnGrant } from "#lib/state.ts";
import { sendTitle, suggestTitle, titleGrant } from "#lib/title.ts";

/** Tried once per session, whatever came of it: a title is worth one model call, not one a turn. */
const tried = defineState<boolean>("mandate.titled", () => false);
const TIMEOUT_MS = 15_000;

export default defineHook({
  events: {
    async "turn.settled"(event, ctx) {
      if (event.data.outcome !== "completed" || tried.get()) return;
      const current = ctx.session.auth.current;
      const caller = identityOf(current, coreKey());
      const now = Math.floor(Date.now() / 1000);
      const grant = titleGrant(caller, current?.attributes.channel, turnGrant.get(), now);
      if (!grant || !caller) return;
      tried.update(() => true);
      const turnId = event.data.turnId;
      const ask = deliveries(ctx.view, { turnId })
        .flatMap((d) => d.parts ?? [])
        .flatMap((p) => (p.kind === "text" ? [p.text] : []))
        .join("\n");
      const answer = reply(ctx.view, turnId)
        .flatMap((p) => (p.kind === "text" && typeof p.value === "string" ? [p.value] : []))
        .join("");
      if (!ask.trim() || !answer.trim()) return;
      try {
        const env = process.env;
        const ids = { tenant: caller.tenant, agent: caller.agent, session: ctx.session.id };
        const model =
          testModel(env) ??
          gatewayModel(
            env.MANDATE_AI_GATEWAY_URL ?? "",
            env.MANDATE_AI_GATEWAY_KEY ?? "",
            env.MANDATE_MODEL_DEFAULT ?? "",
            withMetadata(fetch, ids),
          );
        const title = await suggestTitle(model, ask, answer, AbortSignal.timeout(TIMEOUT_MS));
        if (title) await sendTitle(corePrivateUrl(), grant.token, title);
      } catch (e) {
        // A title is never worth failing a turn: the chat keeps the one it has. The name only.
        console.warn("[mandate:title] chat title not suggested", e instanceof Error ? e.name : "");
      }
    },
  },
});
