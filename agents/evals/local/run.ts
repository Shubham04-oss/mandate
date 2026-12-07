// `npm run eval:local -- [<case prefix>] [--baseline <eve run dir>]` (docs/evals.md, ORY-308): runs
// every case 3 times on a local Claude Code, launched as the Mac app launches it, writes eve's
// results format and prints the comparison table against an eve run of the gateway model.
// Runs on a Mac with Claude Code signed in; refuses to run in CI.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { type Attempt, type ModelResult, shortfalls, summarize, table } from "#evals/compare.ts";
import { evalBrain, refuseInCi } from "#evals/local/brain.ts";
import { context, isSkip } from "#evals/local/harness.ts";
import { agentPrompt, claudeCandidates, findClaude } from "#evals/local/launch.ts";
import { EVAL_CALLER } from "#evals/world/core.ts";

// evals.config.ts `repeat` and `timeoutMs`.
const RUNS_PER_CASE = 3;
const TIMEOUT_MS = 180_000;
const ROOT = "evals";

/** Every case file under evals/, by eve's id (its path without `.eval.ts`). */
export function caseIds(files: readonly string[], prefix: string | undefined): string[] {
  return files
    .filter((f) => f.endsWith(".eval.ts"))
    .map((f) => f.replace(/\\/g, "/").replace(/\.eval\.ts$/, ""))
    .filter((id) => !prefix || id.startsWith(prefix))
    .sort();
}

/** The command line: an optional case prefix and an optional `--baseline <dir>`. */
export function parseArgs(argv: readonly string[]): { prefix?: string; baseline?: string } {
  const out: { prefix?: string; baseline?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--baseline") out.baseline = argv[++i];
    else out.prefix = argv[i];
  }
  return out;
}

function readAttempts(dir: string): Attempt[] {
  return readFileSync(join(dir, "results.jsonl"), "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Attempt);
}

async function main() {
  refuseInCi(process.env);
  const brain = evalBrain(process.env);
  if (brain === "gateway") {
    throw new Error("Set MANDATE_EVAL_BRAIN=claude-code, or run `npm run eval` for the gateway.");
  }
  const { prefix, baseline } = parseArgs(process.argv.slice(2));
  const path = await findClaude(claudeCandidates(process.env, homedir()));
  if (!path) throw new Error("Claude Code was not found: install it, or set MANDATE_EVAL_CLAUDE.");
  const instructions = readFileSync(join("agent", "instructions.md"), "utf8");
  const systemPrompt = agentPrompt(instructions, EVAL_CALLER.agent);
  // ponytail: the cases skip without a gateway model; mark one so they run on the local brain.
  process.env.MANDATE_AI_GATEWAY_URL ||= `local:${brain}`;
  process.env.MANDATE_MODEL_DEFAULT ||= process.env.MANDATE_EVAL_CLAUDE_MODEL || brain;

  const files = readdirSync(ROOT, { recursive: true }).map(String);
  const attempts: (Attempt & { failed?: string[]; reason?: string })[] = [];
  for (const id of caseIds(files, prefix)) {
    const mod = (await import(pathToFileURL(join(ROOT, `${id}.eval.ts`)).href)) as {
      default: { test(t: unknown): Promise<void> };
    };
    for (let run = 1; run <= RUNS_PER_CASE; run++) {
      const startedAt = new Date().toISOString();
      const model = process.env.MANDATE_EVAL_CLAUDE_MODEL;
      const c = context({ path, systemPrompt, ...(model ? { model } : {}) }, TIMEOUT_MS);
      let verdict = "passed";
      let reason: string | undefined;
      try {
        await mod.default.test(c.t);
      } catch (e) {
        verdict = isSkip(e) ? "skipped" : "errored";
        reason = e instanceof Error ? e.message : String(e);
      } finally {
        await c.finish();
      }
      const failed = c.checks.filter((k) => k.gate && !k.passed).map((k) => k.name);
      if (verdict === "passed" && failed.length > 0) verdict = "failed";
      if (c.unstubbed.length > 0) failed.push(`unstubbed: ${[...new Set(c.unstubbed)].join(", ")}`);
      const completedAt = new Date().toISOString();
      attempts.push({ id, verdict, startedAt, completedAt, failed, ...(reason ? { reason } : {}) });
      console.log(`${id} #${run}: ${verdict}${failed.length ? ` (${failed.join("; ")})` : ""}`);
    }
  }

  const dir = join(".eve", "evals", `local-${brain}-${startedStamp()}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "results.jsonl"),
    `${attempts.map((a) => JSON.stringify(a)).join("\n")}\n`,
  );
  const results: [string, ModelResult][] = [[brain, summarize(attempts)]];
  if (baseline)
    results.unshift([`baseline (${relative(".", baseline)})`, summarize(readAttempts(baseline))]);
  const misses = baseline
    ? shortfalls((results[0] as [string, ModelResult])[1], summarize(attempts), RUNS_PER_CASE)
    : [];
  const report = [
    `# Local evals: ${brain}, ${new Date().toISOString()}`,
    "",
    table(results),
    "",
    ...(baseline
      ? [
          misses.length === 0
            ? "- Meets the pass bar."
            : `- Misses the pass bar: ${misses.join("; ")}.`,
        ]
      : []),
  ].join("\n");
  console.log(`\n${report}`);
  writeFileSync(join(dir, "report.md"), `${report}\n`);
  console.log(`\nWritten to ${dir}`);
  if (misses.length > 0 || attempts.some((a) => a.verdict !== "passed")) process.exitCode = 1;
}

function startedStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

if (import.meta.main) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 2;
  });
}
