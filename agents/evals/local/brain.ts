// Which brain an eval run tests (ORY-308): Mandate's gateway model through eve (`npm run eval`), or
// an AI app signed in on this Mac (`npm run eval:local`), launched as the Mac app launches it.

/** The local AI apps the harness can drive. Codex joins with ORY-307. */
export const LOCAL_BRAINS = ["claude-code"] as const;
export type LocalBrain = (typeof LOCAL_BRAINS)[number];
/** Named so the choice reads plainly, but not built yet. */
const PLANNED: Record<string, string> = { codex: "ORY-307" };

export type Brain = "gateway" | LocalBrain;

/** The brain MANDATE_EVAL_BRAIN names; unset is the gateway, as before. */
export function evalBrain(env: NodeJS.ProcessEnv): Brain {
  const raw = env.MANDATE_EVAL_BRAIN?.trim() ?? "";
  if (raw === "" || raw === "gateway") return "gateway";
  if ((LOCAL_BRAINS as readonly string[]).includes(raw)) return raw as LocalBrain;
  const issue = PLANNED[raw];
  throw new Error(
    issue
      ? `MANDATE_EVAL_BRAIN=${raw} is not built yet (${issue}).`
      : `MANDATE_EVAL_BRAIN must be gateway or one of ${LOCAL_BRAINS.join(", ")}, not "${raw}".`,
  );
}

/**
 * A local brain runs on someone's personal plan and sign-in, so it never runs in CI: the evals of
 * a local app run on Shubham's Mac (docs/evals.md).
 */
export function refuseInCi(env: NodeJS.ProcessEnv): void {
  if (env.CI === "true" || env.CI === "1" || env.GITHUB_ACTIONS === "true") {
    throw new Error(
      "The local-app evals run on a Mac with the app signed in, never in CI: they would spend " +
        "someone's personal plan. Run them on Shubham's Mac (docs/evals.md).",
    );
  }
}
