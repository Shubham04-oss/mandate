import { defineAgent } from "eve";
import { defineDynamic } from "eve/models";
import { coreKey } from "#lib/assertion.ts";
import { identityOf } from "#lib/caller.ts";
import { sessionApproval } from "#lib/connection.ts";
import { testModel, tierModel, withMetadata } from "#lib/model.ts";
import { rememberCaller, rememberFirstToken } from "#lib/posthog.ts";

export default defineAgent({
  // Model ids and the gateway come from the environment: nothing here names a provider or model.
  // Runs before every model call, so each call's gateway log names its caller's verified ids.
  model: defineDynamic(({ session }) => {
    const caller = identityOf(session.auth.current, coreKey());
    const ids = { tenant: caller?.tenant, agent: caller?.agent, session: session.id };
    // Model-call events carry only the session id; this is where its caller's ids are known.
    rememberCaller(session.id, caller ?? {});
    return {
      // ponytail: the core picks each turn's tier, but signs none until helpers land (ORY-229).
      model:
        testModel(process.env) ??
        tierModel(process.env, caller?.tier ?? "default", withMetadata(fetch, ids), (t) =>
          rememberFirstToken(session.id, t),
        ),
      modelContextWindowTokens: Number(process.env.MANDATE_MODEL_CONTEXT_TOKENS ?? 128000),
    };
  }),
  defaultTools: false,
  // Cards appear early; the core checks every call again at its MCP gate.
  approval: sessionApproval,
  experimental: {
    workflow: { world: "@workflow/world-postgres" },
  },
});
