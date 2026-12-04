import assert from "node:assert/strict";
import { test } from "node:test";
import { disableInstrumentation } from "eve/instrumentation";
import pg from "pg";
import {
  countStuckRuns,
  DEFAULT_STUCK_MINUTES,
  emfLine,
  stuckMinutes,
  stuckRunCheck,
  stuckRunReporter,
} from "../agent/lib/stuck-runs.ts";

test("the stuck age defaults to 30 minutes and takes only whole minutes", () => {
  assert.equal(stuckMinutes({}), DEFAULT_STUCK_MINUTES);
  assert.equal(stuckMinutes({ MANDATE_STUCK_RUN_MINUTES: "" }), 30);
  assert.equal(stuckMinutes({ MANDATE_STUCK_RUN_MINUTES: "45" }), 45);
  for (const bad of ["0", "-5", "1.5", "30m", "100000", " 30", "1e3"]) {
    assert.equal(stuckMinutes({ MANDATE_STUCK_RUN_MINUTES: bad }), null, bad);
  }
});

test("the metric is one EMF line in the Mandate namespace", () => {
  const line = JSON.parse(emfLine(2, 1_700_000_000_000));
  assert.deepEqual(line._aws.CloudWatchMetrics, [
    {
      Namespace: "Mandate",
      Dimensions: [["Service"]],
      Metrics: [{ Name: "StuckWorkflowRuns", Unit: "Count" }],
    },
  ]);
  assert.equal(line._aws.Timestamp, 1_700_000_000_000);
  assert.equal(line.Service, "eve");
  assert.equal(line.StuckWorkflowRuns, 2);
});

function harness(count: () => Promise<number>) {
  const written: string[] = [];
  const warned: string[] = [];
  const check = stuckRunReporter({
    count,
    write: (l) => written.push(l),
    warn: (l) => warned.push(l),
    now: () => 0,
  });
  return { check, written, warned };
}

test("a check writes the count, zero included, so the alarm can clear", async () => {
  const { check, written, warned } = harness(async () => 0);
  await check();
  assert.equal(JSON.parse(written[0] ?? "").StuckWorkflowRuns, 0);
  assert.deepEqual(warned, []);
});

test("a failed check warns with the error code only and writes no datapoint", async () => {
  const secret = "connect to db.internal as mandate_eve failed: password=hunter2";
  const { check, written, warned } = harness(async () => {
    throw Object.assign(new Error(secret), { code: "ECONNREFUSED" });
  });
  await check();
  assert.deepEqual(written, []);
  assert.deepEqual(warned, ["[eve:stuck-runs] the stuck workflow run check failed (ECONNREFUSED)"]);
  // A code that is not a plain identifier is not echoed either.
  const odd = harness(async () => {
    throw Object.assign(new Error("x"), { code: secret });
  });
  await odd.check();
  assert.deepEqual(odd.warned, ["[eve:stuck-runs] the stuck workflow run check failed (unknown)"]);
});

test("a slow check never overlaps the next one", async () => {
  let release: (n: number) => void = () => {};
  let calls = 0;
  const { check, written } = harness(() => {
    calls++;
    return new Promise<number>((r) => {
      release = r;
    });
  });
  const first = check();
  await check();
  assert.equal(calls, 1);
  release(3);
  await first;
  assert.equal(written.length, 1);
});

test("no Postgres world or a bad age turns the check off", () => {
  assert.deepEqual(stuckRunCheck({}), disableInstrumentation());
  const url = "postgres://u@localhost:5432/eve";
  const bad = stuckRunCheck({ WORKFLOW_POSTGRES_URL: url, MANDATE_STUCK_RUN_MINUTES: "x" });
  assert.deepEqual(bad, disableInstrumentation());
  assert.notDeepEqual(stuckRunCheck({ WORKFLOW_POSTGRES_URL: url }), disableInstrumentation());
});

// The query against a real world schema: set MANDATE_TEST_WORKFLOW_POSTGRES_URL to a throwaway
// database that `node node_modules/@workflow/world-postgres/bin/setup.js` has bootstrapped.
const dbUrl = process.env.MANDATE_TEST_WORKFLOW_POSTGRES_URL;

test("only unfinished runs that are neither moving nor parked count", {
  skip: !dbUrl,
}, async () => {
  const db = new pg.Client({ connectionString: dbUrl });
  await db.connect();
  const ids: string[] = [];
  const run = async (id: string, status: string, ageMin: number, wakePending = false) => {
    ids.push(id);
    await db.query(
      `INSERT INTO workflow.workflow_runs (id, deployment_id, status, name, spec_version,
         wake_pending, created_at, updated_at)
       VALUES ($1, 'd', $2, 'wf', 10, $3, now() - make_interval(mins => $4),
         now() - make_interval(mins => $4))`,
      [id, status, wakePending, ageMin],
    );
  };
  const step = (runId: string, id: string, status: string, ageMin: number, retryInMin?: number) =>
    db.query(
      `INSERT INTO workflow.workflow_steps (run_id, step_id, step_name, status, attempt,
         created_at, updated_at, retry_after)
       VALUES ($1, $2, 's', $3, 1, now() - make_interval(mins => $4),
         now() - make_interval(mins => $4),
         CASE WHEN $5::int IS NULL THEN NULL ELSE now() + make_interval(mins => $5::int) END)`,
      [runId, id, status, ageMin, retryInMin ?? null],
    );
  const hook = (runId: string) =>
    db.query(
      `INSERT INTO workflow.workflow_hooks (run_id, hook_id, token, owner_id, project_id,
         environment) VALUES ($1::text, $1::text || '-h', $1::text || '-t', 'o', 'p', 'e')`,
      [runId],
    );
  const wait = (runId: string, resumeInMin: number) =>
    db.query(
      `INSERT INTO workflow.workflow_waits (wait_id, run_id, status, resume_at)
       VALUES ($1::text || '-w', $1::text, 'waiting', now() + make_interval(mins => $2))`,
      [runId, resumeInMin],
    );
  const p = `ory275-${process.pid}-`;
  try {
    await run(`${p}stuck-step`, "running", 120); // a step started and never finished
    await step(`${p}stuck-step`, `${p}s1`, "running", 120);
    await run(`${p}stuck-wake`, "running", 120, true); // a wake owed and never delivered
    await hook(`${p}stuck-wake`);
    await run(`${p}stuck-pending`, "pending", 120); // created, never started
    await run(`${p}parked-hook`, "running", 600); // an idle session between turns
    await hook(`${p}parked-hook`);
    await run(`${p}parked-sleep`, "running", 600); // a durable sleep not yet due
    await wait(`${p}parked-sleep`, 60);
    await run(`${p}due-sleep`, "running", 600); // a sleep due long ago and not resumed
    await wait(`${p}due-sleep`, -60);
    await run(`${p}backoff`, "running", 120); // a step retry scheduled for later
    await step(`${p}backoff`, `${p}s2`, "pending", 120, 30);
    await run(`${p}fresh`, "running", 5); // moving
    await run(`${p}moving`, "running", 120); // old run row, recent step
    await step(`${p}moving`, `${p}s3`, "running", 2);
    await run(`${p}done`, "completed", 600);
    await run(`${p}failed`, "failed", 600);
    assert.equal(await countStuckRuns(dbUrl ?? "", 30), 4);
    // Past the age, nothing counts.
    assert.equal(await countStuckRuns(dbUrl ?? "", 1000), 0);
  } finally {
    await db.query("DELETE FROM workflow.workflow_steps WHERE run_id = ANY($1)", [ids]);
    await db.query("DELETE FROM workflow.workflow_hooks WHERE run_id = ANY($1)", [ids]);
    await db.query("DELETE FROM workflow.workflow_waits WHERE run_id = ANY($1)", [ids]);
    await db.query("DELETE FROM workflow.workflow_runs WHERE id = ANY($1)", [ids]);
    await db.end();
  }
});
