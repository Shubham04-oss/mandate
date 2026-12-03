// Route auth: only the core reaches eve, and only with its signed assertion: a `turn` token for
// web turns, or an `answer` token that may only answer an approval.

import type { KeyObject } from "node:crypto";
import { extractBearerToken, UnauthenticatedError } from "eve/channels/auth";
import { defaultEveAuth, type EveMessageContext, eveChannel } from "eve/channels/eve";
import { coreKey, verifyAssertion } from "#lib/assertion.ts";
import { sessionAuth } from "#lib/caller.ts";

/** The session auth for a request carrying a valid `turn` or `answer` token, else null (401). */
export function mandateRouteAuth(request: Request, key: KeyObject, nowSecs: number) {
  const token = extractBearerToken(request.headers.get("authorization"));
  const a = token ? verifyAssertion(token, key, nowSecs) : null;
  if (!token || !a) return null;
  if (a.purpose !== "turn" && a.purpose !== "answer") return null;
  // A scheduled run's web token always names the conversation the core opened for it.
  if (a.principal === "agent" && a.conversation === undefined) return null;
  return sessionAuth(a, token, "web");
}

/**
 * What `eve eval` may do on top of a verified caller: replace tools with fixed answers and read the
 * agent's info. Only when eve's own local eval runner (`EVE_EVALUATION`) runs with the harness's
 * switch, both set by `evals/evals.config.ts`; a deployed eve refuses to start with either (env.ts).
 */
export function evalGrants(env: NodeJS.ProcessEnv): {
  allowToolStubs?: true;
  allowAgentInfo?: true;
} {
  return env.EVE_EVALUATION === "1" && env.MANDATE_EVAL_TOOL_STUBS === "1"
    ? { allowToolStubs: true, allowAgentInfo: true }
    : {};
}

/** A message needs a `turn` token: an `answer` token only answers (answers skip `onMessage`). */
export function mandateOnMessage(ctx: EveMessageContext) {
  if (ctx.eve.caller?.attributes.purpose !== "turn") throw new UnauthenticatedError();
  return { auth: defaultEveAuth(ctx) };
}

export default eveChannel({
  auth: [
    (request: Request) => {
      // A missing or bad key throws, and a throwing walk rejects the request: fail closed.
      const key: KeyObject = coreKey();
      const auth = mandateRouteAuth(request, key, Math.floor(Date.now() / 1000));
      return auth && { ...auth, ...evalGrants(process.env) };
    },
  ],
  onMessage: mandateOnMessage,
  // Another person's message waits and runs as its own turn; never "retain" (docs/channels.md §4).
  turnPolicy: { mode: "steer", principal: "match" },
});
