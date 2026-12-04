// Workflow runs stuck in an unfinished state (ORY-275). eve's durable jobs live in the Postgres
// workflow world, outside Mandate's event spine: no DLQ, no age alarm. Every five minutes this
// counts the runs that should be moving but have not for N minutes, and prints the count as one
// CloudWatch Embedded Metric Format line (eve has no metrics pipeline). Counts only: no run id,
// name, input or error leaves the database.

import { defineInstrumentation, disableInstrumentation } from "eve/instrumentation";
import pg from "pg";

export const DEFAULT_STUCK_MINUTES = 30;
export const CHECK_INTERVAL_MS = 5 * 60_000;
const STUCK_MINUTES_ENV = "MANDATE_STUCK_RUN_MINUTES";

/**
 * Unfinished runs with no progress (run row, newest event, newest step) for `$1` minutes. A run
 * parked on a hook or a future wait with nothing owed is idle, not stuck: every open eve session
 * waits that way between turns. "Parked" follows the world's createRecoverableRunsList in
 * @workflow/world-postgres, without its spec-version clause, so old idle runs never alarm.
 */
// ponytail: max(created_at) scans every event of each unfinished run; filter parked runs first
// if the check starts timing out as sessions grow.
export const STUCK_RUNS_SQL = `
SELECT count(*)::int AS stuck
FROM workflow.workflow_runs r
WHERE r.status IN ('pending', 'running')
  AND greatest(
        r.updated_at,
        (SELECT max(e.created_at) FROM workflow.workflow_events e WHERE e.run_id = r.id),
        (SELECT max(s.updated_at) FROM workflow.workflow_steps s WHERE s.run_id = r.id)
      ) < now() - make_interval(mins => $1)
  AND NOT EXISTS (
        SELECT 1 FROM workflow.workflow_steps s
        WHERE s.run_id = r.id AND s.status IN ('pending', 'running') AND s.retry_after > now())
  AND NOT (
        r.status = 'running'
        AND NOT r.wake_pending
        AND (EXISTS (SELECT 1 FROM workflow.workflow_hooks h WHERE h.run_id = r.id)
          OR EXISTS (SELECT 1 FROM workflow.workflow_waits w
                     WHERE w.run_id = r.id AND w.status = 'waiting'))
        AND NOT EXISTS (SELECT 1 FROM workflow.workflow_steps s
                        WHERE s.run_id = r.id AND s.status IN ('pending', 'running'))
        AND NOT EXISTS (SELECT 1 FROM workflow.workflow_waits w
                        WHERE w.run_id = r.id AND w.status = 'waiting' AND w.resume_at <= now()))`;

/** The age in whole minutes past which an unfinished run counts as stuck, or null if invalid. */
export function stuckMinutes(env: NodeJS.ProcessEnv): number | null {
  const raw = env[STUCK_MINUTES_ENV];
  if (raw === undefined || raw === "") return DEFAULT_STUCK_MINUTES;
  if (!/^[1-9]\d{0,4}$/.test(raw)) return null;
  return Number(raw);
}

/** One EMF line: CloudWatch Logs turns it into `Mandate/StuckWorkflowRuns{Service=eve}`. */
export function emfLine(count: number, nowMs: number): string {
  return JSON.stringify({
    _aws: {
      Timestamp: nowMs,
      CloudWatchMetrics: [
        {
          Namespace: "Mandate",
          Dimensions: [["Service"]],
          Metrics: [{ Name: "StuckWorkflowRuns", Unit: "Count" }],
        },
      ],
    },
    Service: "eve",
    StuckWorkflowRuns: count,
  });
}

/** Runs the count in a read-only transaction on its own short-lived connection. */
export async function countStuckRuns(connectionString: string, minutes: number): Promise<number> {
  const client = new pg.Client({
    connectionString,
    application_name: "eve-stuck-runs",
    connectionTimeoutMillis: 10_000,
    statement_timeout: 10_000,
    // A half-open connection never sees statement_timeout; without these the check hangs silently.
    query_timeout: 15_000,
    keepAlive: true,
  });
  // A dropped connection emits `error`; unhandled, that would end the process.
  client.on("error", () => {});
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    const { rows } = await client.query<{ stuck: number }>(STUCK_RUNS_SQL, [minutes]);
    await client.query("COMMIT");
    return rows[0]?.stuck ?? 0;
  } finally {
    await client.end().catch(() => {});
  }
}

export interface ReporterDeps {
  count: () => Promise<number>;
  write: (line: string) => void;
  warn: (line: string) => void;
  now: () => number;
}

/**
 * One check: an EMF line with the count, or a fixed warning when the count fails. A failed check
 * writes no datapoint; the warning line, not the alarm, says the check itself is broken.
 */
export function stuckRunReporter(deps: ReporterDeps): () => Promise<void> {
  let running = false;
  return async () => {
    // A slow database never stacks checks.
    if (running) return;
    running = true;
    try {
      deps.write(emfLine(await deps.count(), deps.now()));
    } catch (error) {
      // The code only: a driver message can name the host or the statement.
      const code = (error as { code?: unknown } | null)?.code;
      const safe = typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "unknown";
      deps.warn(`[eve:stuck-runs] the stuck workflow run check failed (${safe})`);
    } finally {
      running = false;
    }
  };
}

/** The periodic check, on the eve process's own boot and shutdown; off without the Postgres world. */
export function stuckRunCheck(env: NodeJS.ProcessEnv) {
  const url = env.WORKFLOW_POSTGRES_URL;
  const minutes = stuckMinutes(env);
  if (!url || minutes === null) return disableInstrumentation();
  const check = stuckRunReporter({
    count: () => countStuckRuns(url, minutes),
    write: (line) => process.stdout.write(`${line}\n`),
    warn: (line) => console.warn(line),
    now: Date.now,
  });
  let timer: NodeJS.Timeout | undefined;
  return defineInstrumentation({
    // This file needs no trace: it reads the database, not the session.
    tracePolicy: () => ({ emit: false }),
    setup: () => {
      timer = setInterval(() => void check(), CHECK_INTERVAL_MS);
      // The check never keeps the process alive.
      timer.unref();
    },
    shutdown: () => clearInterval(timer),
  });
}
