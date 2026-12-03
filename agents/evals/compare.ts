// `npm run eval:compare -- <model> [<model>...]` (docs/evals.md): runs every eval for each model,
// prints each case's pass rate and time per model, and checks each candidate against the first.
// A model is a tier name (default, fallback, fast, fast_fallback) or a gateway model id.
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** One attempt of one eval, as eve writes it to `results.jsonl`. */
export interface Attempt {
  id: string;
  verdict: string;
  startedAt: string;
  completedAt: string;
}

/** One case for one model: attempts that passed of those that ran, and mean seconds. */
export interface CaseResult {
  passed: number;
  ran: number;
  skipped: number;
  seconds: number;
}

export type ModelResult = Map<string, CaseResult>;

/** Each case's pass rate and mean time; skipped and scored attempts count for neither rate. */
export function summarize(attempts: readonly Attempt[]): ModelResult {
  const out: ModelResult = new Map();
  const times = new Map<string, number[]>();
  for (const a of attempts) {
    const c = out.get(a.id) ?? { passed: 0, ran: 0, skipped: 0, seconds: 0 };
    out.set(a.id, c);
    if (a.verdict === "skipped") {
      c.skipped += 1;
      continue;
    }
    // An errored attempt ran and did not pass, as eve counts it toward the exit code.
    if (a.verdict === "passed" || a.verdict === "failed" || a.verdict === "errored") c.ran += 1;
    if (a.verdict === "passed") c.passed += 1;
    const ms = Date.parse(a.completedAt) - Date.parse(a.startedAt);
    if (Number.isFinite(ms)) times.set(a.id, [...(times.get(a.id) ?? []), ms]);
  }
  for (const [id, ms] of times) {
    const c = out.get(id);
    if (c) c.seconds = ms.reduce((s, n) => s + n, 0) / ms.length / 1000;
  }
  return out;
}

const rate = (c: CaseResult | undefined) => (c && c.ran > 0 ? c.passed / c.ran : 0);

/** Each case ran all `runs` attempts: a skip or a missing attempt is no evidence either way. */
const complete = (c: CaseResult | undefined, runs: number) =>
  c !== undefined && c.ran === runs && c.skipped === 0;

/** Where `candidate` misses the pass bar (docs/evals.md) against `baseline`, `runs` attempts each. */
export function shortfalls(baseline: ModelResult, candidate: ModelResult, runs: number): string[] {
  const out: string[] = [];
  const ids = new Set([...baseline.keys(), ...candidate.keys()]);
  for (const id of [...ids].sort()) {
    const b = baseline.get(id);
    const c = candidate.get(id);
    // An empty baseline (no model set) would let any candidate pass.
    if (!complete(b, runs)) out.push(`${id}: the baseline did not run every attempt`);
    else if (!complete(c, runs)) out.push(`${id}: did not run every attempt`);
    else if (rate(c) < rate(b)) out.push(`${id}: below the baseline`);
  }
  return out;
}

/** A Markdown table: a row per case, a column per model, each cell `passed/ran · seconds`. */
export function table(models: readonly [string, ModelResult][]): string {
  const ids = [...new Set(models.flatMap(([, r]) => [...r.keys()]))].sort();
  const cell = (c: CaseResult | undefined) =>
    c === undefined
      ? "–"
      : c.ran === 0
        ? "skipped"
        : `${c.passed}/${c.ran} · ${c.seconds.toFixed(1)}s`;
  const total = (r: ModelResult) => {
    const cs = [...r.values()].filter((c) => c.ran > 0);
    const passed = cs.reduce((s, c) => s + c.passed, 0);
    const ran = cs.reduce((s, c) => s + c.ran, 0);
    const secs = cs.reduce((s, c) => s + c.seconds, 0) / (cs.length || 1);
    return `**${passed}/${ran} · ${secs.toFixed(1)}s**`;
  };
  return [
    `| case | ${models.map(([m]) => `\`${m}\``).join(" | ")} |`,
    `| --- | ${models.map(() => "---").join(" | ")} |`,
    ...ids.map((id) => `| ${id} | ${models.map(([, r]) => cell(r.get(id))).join(" | ")} |`),
    `| all | ${models.map(([, r]) => total(r)).join(" | ")} |`,
  ].join("\n");
}

const RUNS = ".eve/evals";
// evals.config.ts `repeat`.
const RUNS_PER_CASE = 3;

function runDirs(): Set<string> {
  try {
    return new Set(readdirSync(RUNS));
  } catch {
    return new Set();
  }
}

/** Runs every eval for `model` and reads the attempts from the run's artifacts. */
function runModel(model: string): Attempt[] {
  const before = runDirs();
  // The exit code is ignored: a failing case is a result here, not an error.
  spawnSync(join("node_modules", ".bin", "eve"), ["eval"], {
    stdio: "inherit",
    env: { ...process.env, MANDATE_EVAL_MODEL: model },
  });
  const dir = [...runDirs()]
    .filter((d) => !before.has(d))
    .sort()
    .at(-1);
  if (!dir) throw new Error(`eve wrote no results for ${model}`);
  return readFileSync(join(RUNS, dir, "results.jsonl"), "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Attempt);
}

if (import.meta.main) {
  const models = process.argv.slice(2);
  if (models.length === 0) {
    console.error("usage: npm run eval:compare -- <baseline model> [<candidate model>...]");
    process.exit(2);
  }
  const results: [string, ModelResult][] = models.map((m) => [m, summarize(runModel(m))]);
  const [, baseline] = results[0] as [string, ModelResult];
  const misses = results
    .slice(1)
    .map(([m, r]) => [m, shortfalls(baseline, r, RUNS_PER_CASE)] as const);
  const report = [
    `# Eval comparison, ${new Date().toISOString()}`,
    "",
    `Baseline: \`${models[0]}\`. Each cell: attempts passed / attempts run · mean time.`,
    "",
    table(results),
    "",
    ...misses.map(([m, s]) =>
      s.length === 0
        ? `- \`${m}\` meets the pass bar.`
        : `- \`${m}\` misses the pass bar: ${s.join("; ")}.`,
    ),
  ].join("\n");
  console.log(`\n${report}`);
  mkdirSync(RUNS, { recursive: true });
  const file = join(RUNS, `compare-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
  writeFileSync(file, `${report}\n`);
  console.log(`\nWritten to ${file}`);
  if (misses.some(([, s]) => s.length > 0)) process.exitCode = 1;
}
