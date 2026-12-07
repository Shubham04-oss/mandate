// `npm run eval` (docs/evals.md): eve's evals against a fake core and a Postgres workflow world,
// with the model under test from MANDATE_EVAL_MODEL. No real core, accounts or tools are reached.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { defineEvalConfig } from "eve/evals";
import { evalBrain } from "#evals/local/brain.ts";
import { type FakeCore, startFakeCore } from "#evals/world/core.ts";
import { modelEnv } from "#evals/world/model.ts";

// eve runs this file from a bundle in its cache, so paths start at the app root it runs in.
const WORLD_SETUP = join(process.cwd(), "node_modules/@workflow/world-postgres/bin/setup.js");

let started: FakeCore | undefined;

function setEnv(vars: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

export default defineEvalConfig<FakeCore>({
  // A model can pass once and fail the next time; the pass bar counts 3 runs a case.
  repeat: 3,
  timeoutMs: 180_000,
  // Runs before eve's local server starts, in the same process, so the server reads this env.
  async setup() {
    // eve's runner tests the gateway model; a local AI app runs through its own harness (ORY-308).
    if (evalBrain(process.env) !== "gateway") {
      throw new Error("MANDATE_EVAL_BRAIN names a local AI app: run `npm run eval:local` instead");
    }
    // Named on purpose: the world would otherwise fall back to DATABASE_URL, the core's database.
    if (!process.env.WORKFLOW_POSTGRES_URL) {
      throw new Error("set WORKFLOW_POSTGRES_URL to a scratch database for eve's workflow world");
    }
    const core = await startFakeCore();
    setEnv({
      ...modelEnv(process.env, process.env.MANDATE_EVAL_MODEL ?? "default"),
      // The direct test key (lib/model.ts testModel) would answer instead of the model under test.
      MANDATE_TEST_ANTHROPIC_API_KEY: undefined,
      MANDATE_ASSERTION_PUBLIC_KEY: core.publicKeyPem,
      MANDATE_CORE_MCP_URL: `${core.url}/mcp`,
      MANDATE_CORE_PRIVATE_URL: core.url,
      // With eve's own EVE_EVALUATION, lets the eval caller stub tools (channels/eve.ts).
      MANDATE_EVAL_TOOL_STUBS: "1",
    });
    const world = spawnSync(process.execPath, [WORLD_SETUP], { stdio: "inherit" });
    if (world.status !== 0) {
      await core.close();
      throw new Error("could not set up the Postgres workflow world");
    }
    started = core;
    return core;
  },
  async teardown(core) {
    await core?.close();
    // The model reached for a tool its case did not stub; the fake core refused it.
    if (core && core.unstubbedCalls.length > 0) {
      console.warn(`tool calls without a stub: ${[...new Set(core.unstubbedCalls)].join(", ")}`);
    }
  },
  // Only the local server trusts the fake core's key; a remote target gets eve's default auth.
  targetAuth: ({ kind }) => (kind === "local" ? { bearer: () => turnToken() } : undefined),
});

function turnToken(): string {
  if (!started) throw new Error("the fake core has not started");
  return started.turnToken();
}
