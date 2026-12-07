# eve's evals

Linear: ORY-245. A suite of conversations that checks what eve's model does with the core's tools:
picking people by id, asking once when a name is ambiguous, waiting for approvals, not inventing
tools, carrying a long task through. Every model switch is checked by it before it ships.

## What is real and what is faked

Real: eve (its agent, channel auth, approval policy, MCP connection, hooks), its Postgres workflow
world, and the model, through the AI Gateway.

Faked, by `agents/evals/world/core.ts`, started by `agents/evals/evals.config.ts` for each run:

- **The core.** A local server with an Ed25519 key made for the run. It signs the eval caller's
  turn tokens, answers the registry and renewals, and lists the core's tools over MCP, each as
  `run`. It runs no tool: a call that reaches it fails, and the run warns about it.
- **The caller's grants.** The eval caller has no browser grant, so the browser session tools
  (`web.session.*`) are not listed, as the core leaves out tools a caller may not use.
- **Tool answers.** Each case gives the answers it needs as eve tool stubs (`t.session({ stubs })`).
  A case that needs an approval stubs the core's `needs_approval` answer: the core's answer to a
  listed tool that this call's arguments need approval for. eve's own approval card, for a tool
  the core lists as `ask`, is not covered here.
- **The tool listing** is a hand copy of the core's (`agents/evals/world/tools.ts`). Update it
  when a core tool's description or schema changes.

Tool stubs are allowed only here. eve's channel grants them only when eve's own eval runner
(`EVE_EVALUATION`) runs with the harness's switch (`MANDATE_EVAL_TOOL_STUBS`), and a deployed eve
refuses to start with either variable set (`agents/agent/lib/env.ts`). The core still decides every
real call: no real core, account or tool is reached here.

## Run it

You need Node 24 or later, a scratch Postgres database for the workflow world, and a gateway token.

```bash
cd agents
export WORKFLOW_POSTGRES_URL=postgres://<user>:<pw>@localhost:5432/eve_evals
export MANDATE_AI_GATEWAY_URL=<the gateway's /compat base URL>
export MANDATE_AI_GATEWAY_KEY=<a gateway token>
export MANDATE_MODEL_DEFAULT=<the model id eve runs as its default>
npm run eval
```

- Each case runs 3 times. `npm run eval -- directory` runs only the cases under `evals/directory/`.
- `MANDATE_EVAL_MODEL` picks the model under test: a tier name (`default`, `fallback`, `fast`,
  `fast_fallback`, read from `MANDATE_MODEL_*`) or any gateway model id. It runs alone: no fallback
  answers for it, and chat titles use it too.
- `WORKFLOW_POSTGRES_URL` must be set: the world would otherwise use `DATABASE_URL`, which is the
  core's database in CI.
- Without a gateway URL and default model, every case skips.
- Results are written to `agents/.eve/evals/<time>/` (`summary.json`, `results.jsonl`).

## Compare models

```bash
npm run eval:compare -- default fast google-vertex-ai/<model id>
```

This runs every case 3 times for each model, then prints a table: a row per case, a column per
model, each cell showing attempts passed out of attempts run and the mean time. The first model is
the baseline, and each other model is checked against the pass bar. The report is also written to
`agents/.eve/evals/compare-<time>.md`. The command exits non-zero when a candidate misses the bar.

In CI, run the `evals` workflow from the Actions tab with the same model list. Its summary shows
the table. It needs the repository secrets `MANDATE_AI_GATEWAY_URL` and `MANDATE_AI_GATEWAY_KEY`,
and the variables `MANDATE_MODEL_DEFAULT`, `MANDATE_MODEL_FALLBACK` and `MANDATE_MODEL_FAST` set to
what dev runs.

## On a local AI app (ORY-308)

Before a local AI app (ORY-303) ships as a brain, the same cases must hold up on it. `npm run
eval:local` runs every case on Claude Code installed and signed in on the Mac, launched as the Mac
app launches it (`desktop/src/local/claude.ts`):
- Mandate's MCP is its only server, and only its tools are allowed.
- No settings, hooks, skills or built-in tools load, and it runs in an empty folder in `dontAsk`
  mode.
- The system prompt is the core's `agent` prompt: eve's instructions, the local-app note and the
  agent.

The tools are the core's listing over a loopback MCP server that answers from each case's stubs,
exactly as eve applies them. The cases' own assertions score the run. Each case runs 3 times.

**This runs only on Shubham's Mac, never in CI.** It spends the plan of whoever is signed in to
Claude Code, so it refuses to start when `CI` or `GITHUB_ACTIONS` is set, and no workflow runs it.

1. Install Claude Code (2.0.43 or later) and sign in (`claude`, then `/login`), with a Pro or Max
   plan.
2. Run:

   ```bash
   cd agents && npm ci
   MANDATE_EVAL_BRAIN=claude-code npm run eval:local -- --baseline .eve/evals/<gateway run>
   ```

   - `--baseline` names the folder of an `npm run eval` run of the gateway model. It adds the
     baseline's column to the table and checks the pass bar against it. Without a gateway run,
     compare by hand with the DeepSeek baseline of 2026-12-04: people cases (`directory/`) 23/24,
     browser wording (`says-when-browser-is-missing`) 4/6.
   - A case prefix runs some of the cases: `npm run eval:local -- directory`.
   - `MANDATE_EVAL_CLAUDE_MODEL` picks Claude Code's model (`opus`, `sonnet`…). Without it, Claude
     Code uses its own default.
   - `MANDATE_EVAL_CLAUDE` points at a `claude` that isn't on PATH.
3. The table and per-attempt results go to `agents/.eve/evals/local-claude-code-<time>/`
   (`report.md`, `results.jsonl`, with each failed check named).
4. Record each miss, and any change to eve's instructions it leads to, in a comment on ORY-303.

`MANDATE_EVAL_BRAIN=codex` is reserved for Codex (ORY-307), and is refused until it is built.
`npm run eval` refuses a local brain, since eve's runner tests the gateway model.

## The pass bar

A candidate model may replace a tier only when, compared against the tier's current model:

1. every case ran all 3 attempts (no skips), and
2. no case passes less often than it does for the current model.

A change of `model_default` or `model_tiers` in an environment's tfvars links, in its PR or Linear
comment, an `evals` workflow run (or a pasted `eval:compare` report) where the new model meets the
bar against the old one.

## When the evals run

On demand only, because every run makes real model calls: about 30 conversations per model.
Run them before any model switch, and on a PR that changes eve's instructions, the tool
descriptions in `tools.ts`, or how eve talks to the model. The harness itself (the fake core,
the stub switch, the comparison) is covered by `agents/test/evals.test.ts` on every PR.

## Add a case

Write `agents/evals/<name>.eval.ts` (or under a folder, to group it) with `defineEval`. Skip it
with `modelMissing()` when no model is set. Stub every tool the model may reach for, with the
response shape the core returns. Assert what the agent did (tool calls and their inputs, order,
count) more than how it worded the reply. See eve's docs in `agents/node_modules/eve/docs/evals/`.
