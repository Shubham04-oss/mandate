// Which model an eval run tests (ORY-245): a tier eve already reads from its environment, or any
// gateway model id, so one command compares candidates.

/** Tier names and the variables eve reads them from (agent/lib/model.ts). */
export const TIERS = {
  default: "MANDATE_MODEL_DEFAULT",
  fallback: "MANDATE_MODEL_FALLBACK",
  fast: "MANDATE_MODEL_FAST",
  fast_fallback: "MANDATE_MODEL_FAST_FALLBACK",
} as const;

/** The gateway model id for `choice`: a tier's id from `env`, else `choice` itself as an id. */
export function modelId(env: NodeJS.ProcessEnv, choice: string): string | undefined {
  const tier = TIERS[choice as keyof typeof TIERS];
  return tier === undefined ? choice || undefined : env[tier] || undefined;
}

/**
 * The model variables for a run of `choice` alone: it becomes the default tier, and every other
 * tier is cleared, so no fallback answers for it and chat titles run on it too.
 */
export function modelEnv(
  env: NodeJS.ProcessEnv,
  choice: string,
): Record<string, string | undefined> {
  const id = modelId(env, choice);
  return {
    ...Object.fromEntries(Object.values(TIERS).map((v) => [v, undefined])),
    MANDATE_MODEL_DEFAULT: id,
  };
}
