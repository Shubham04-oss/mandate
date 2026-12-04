# eve's workflow runs: find, retry or cancel a stuck one

eve runs every session, subagent and workflow tool call as a durable run in the Postgres workflow
world (`@workflow/world-postgres`, the `workflow` and `graphile_worker` schemas in the `eve`
database). Those runs sit outside Mandate's event spine: no DLQ and no queue-age alarm. This page
covers the one signal they have and what to do when it fires (ORY-275).

## The signal

Every 5 minutes eve counts the runs that are unfinished (`pending` or `running`) and have shown no
progress (run row, newest event, newest step) for `MANDATE_STUCK_RUN_MINUTES` minutes (default 30),
and prints the count as one CloudWatch Embedded Metric Format line: `Mandate/StuckWorkflowRuns`,
dimension `Service=eve` (`agents/agent/lib/stuck-runs.ts`). The alarm
`mandate-dev-eve-stuck-workflow-runs` fires when it is above 0 for two 5-minute periods.

A run **parked** on a hook or a future wait with nothing owed is idle, not stuck, and is not
counted: every open conversation waits that way between turns, for days. "Parked" is the world's
own test (`createRecoverableRunsList`): `running`, `wake_pending` false, a hook or an open wait, no
`pending`/`running` step and no wait already due. A step waiting out a retry scheduled for later is
not counted either.

If the check itself fails (database unreachable), eve prints no datapoint and logs the warning
`[eve:stuck-runs] the stuck workflow run check failed (<code>)`; the alarm stays quiet.

## Running SQL against the eve database

The database is private. Run SQL in a one-off task: reuse the `db-bootstrap` task definition and
override its command so `psql` connects as `mandate_eve`, the owner of the workflow schemas (the
instance's master user does not own them and may have no rights on them). Its output goes to
`/mandate-dev/db-bootstrap`, so select ids, states and times only, never `input`, `output`,
`error`, `payload` or event data columns: they hold conversation content.

```sh
SQL=$(cat query.sql)
OVERRIDES=$(jq -n --arg sql "$SQL" '{containerOverrides: [{name: "db-bootstrap",
  command: ["sh", "-c", "printf \"%s\\n\" \"$RDS_CA_PEM\" > /tmp/rds-ca.pem && printf \"%s\\n\" \"$BOOTSTRAP_SQL\" | psql \"$EVE_DATABASE_URL\" -v ON_ERROR_STOP=1 -f -"],
  environment: [{name: "BOOTSTRAP_SQL", value: $sql}]}]}')
TASK=$(aws ecs run-task --cluster mandate-dev --launch-type FARGATE --task-definition mandate-dev-db-bootstrap \
  --network-configuration "$(tofu output -raw db_bootstrap_network_configuration)" \
  --overrides "$OVERRIDES" --query 'tasks[0].taskArn' --output text)
aws ecs wait tasks-stopped --cluster mandate-dev --tasks "$TASK"
aws logs tail /mandate-dev/db-bootstrap --since 15m
```

## Find

The runs the alarm counts, oldest first (`30` is the stuck age in minutes):

```sql
SELECT r.id, r.name, r.status, r.spec_version, r.wake_pending, r.created_at,
       greatest(r.updated_at,
                (SELECT max(e.created_at) FROM workflow.workflow_events e WHERE e.run_id = r.id),
                (SELECT max(s.updated_at) FROM workflow.workflow_steps s WHERE s.run_id = r.id)) AS last_progress
FROM workflow.workflow_runs r
WHERE r.status IN ('pending', 'running')
  AND NOT (r.status = 'running' AND NOT r.wake_pending
       AND (EXISTS (SELECT 1 FROM workflow.workflow_hooks h WHERE h.run_id = r.id)
         OR EXISTS (SELECT 1 FROM workflow.workflow_waits w WHERE w.run_id = r.id AND w.status = 'waiting'))
       AND NOT EXISTS (SELECT 1 FROM workflow.workflow_steps s WHERE s.run_id = r.id AND s.status IN ('pending', 'running'))
       AND NOT EXISTS (SELECT 1 FROM workflow.workflow_waits w WHERE w.run_id = r.id AND w.status = 'waiting' AND w.resume_at <= now()))
ORDER BY last_progress
LIMIT 50;
```

Keep only the rows whose `last_progress` is older than 30 minutes. Then, for one run, its steps,
its last events (types only) and its queue jobs:

```sql
\set run '''wrun_...'''
SELECT step_id, step_name, status, attempt, started_at, updated_at, retry_after
FROM workflow.workflow_steps WHERE run_id = :run ORDER BY created_at;

SELECT id, type, correlation_id, created_at
FROM workflow.workflow_events WHERE run_id = :run ORDER BY created_at DESC LIMIT 20;

-- A job's payload is base64 JSON naming its run; only the id is read out of it.
SELECT j.id, j.task_identifier, j.run_at, j.attempts, j.max_attempts, j.locked_at, j.key
FROM graphile_worker.jobs j
JOIN graphile_worker._private_jobs p ON p.id = j.id
WHERE convert_from(decode(p.payload->>'data', 'base64'), 'UTF8')::jsonb->>'runId' = :run;
```

How to read it:

- **No job at all**, run not parked: its wake was lost (a process died between the event and the
  enqueue, or a delivery was acknowledged without an outcome). Retry it.
- **A job with `run_at` hours ahead and `attempts` climbing**: the delivery keeps failing and
  Graphile backs off `exp(min(attempts, 10))` seconds, about 6 hours per attempt from the tenth on,
  up to 48 deliveries (about 10 days) before the runtime fails the run with
  `MAX_DELIVERIES_EXCEEDED`. eve's logs (`/mandate-dev/eve`, `[workflow]` error lines with the run
  id) say why. A failure that repeats on every delivery will not heal: cancel.
- **`attempts` = `max_attempts`**: Graphile gave up; nothing will drive the run again. Retry or cancel.
- **`locked_at` set and old**: a delivery whose process died. Graphile frees it after 4 hours (5
  minutes for a spec 9+ orchestrator job); restarting eve frees it at once.

## Retry

Least invasive first:

1. **Restart eve** (`aws ecs update-service --cluster mandate-dev --service eve --force-new-deployment`,
   about a minute with no eve). At startup the world re-enqueues every unfinished run that is not
   parked, one job per run (`startup-recovery:<run id>`). That covers a lost wake and an orphaned lock.
2. **Bring a backed-off job forward** without a restart:

   ```sql
   SELECT id, run_at, attempts FROM graphile_worker.reschedule_jobs(ARRAY[<job id>]::bigint[], run_at => now());
   ```

3. **A job Graphile gave up on**: the same call with `attempts => 0::smallint`. This resets the
   delivery count the runtime uses for its `MAX_DELIVERIES_EXCEEDED` cap, so only do it once the cause
   is fixed.

Retrying a run whose delivery fails the same way every time only spends another 10 days of backoff.

## Cancel

Cancel through the world, not with an `UPDATE`: the world moves the run to `cancelled`, deletes its
waits and unretained hooks and writes its `run_cancelled` event in one transaction. Run it in a one-off
eve task (the eve image has the world and `WORKFLOW_POSTGRES_URL`; `skipWorkers` keeps it from
taking jobs):

```sh
RUN_ID=wrun_...
SCRIPT='import { createWorld } from "@workflow/world-postgres";
const id = process.argv[1];
const world = createWorld({ skipWorkers: true });
const run = await world.runs.get(id, { resolveData: "none" });
await world.events.create(id, { eventType: "run_cancelled", specVersion: run.specVersion ?? 1 }, { inBand: false });
console.log(id, (await world.runs.get(id, { resolveData: "none" })).status);
await world.close();'
OVERRIDES=$(jq -n --arg s "$SCRIPT" --arg id "$RUN_ID" '{containerOverrides: [{name: "eve",
  command: ["sh", "-c", "printf \"%s\\n\" \"$RDS_CA_PEM\" > /tmp/rds-ca.pem && exec node --input-type=module -e \"$0\" \"$1\"", $s, $id]}]}')
aws ecs run-task --cluster mandate-dev --launch-type FARGATE --task-definition mandate-dev-eve \
  --network-configuration "$(aws ecs describe-services --cluster mandate-dev --services eve \
     --query 'services[0].networkConfiguration' --output json)" \
  --overrides "$OVERRIDES" --query 'tasks[0].taskArn' --output text
aws logs tail /mandate-dev/eve --since 10m   # "<run id> cancelled"
```

This is the world's own terminal write without the SDK's follow-ups (`cancelRun` in
`@workflow/core`): a parent run waiting on a cancelled child is not woken, and eve writes no
`session.ended` line to the session's stream. For a root session the next message to its channel
address starts a fresh session; a parent waiting on a cancelled subagent may need cancelling too.

Cancelling is irreversible: the run's work is lost and an approval waiting in it can never resume.
**Cancel a run in production only with the owner's OK.** Record what you found (run ids, the jobs'
attempts and the error class in eve's logs) on the Linear issue before acting.

A step that legitimately runs over the threshold without writing an event also counts as stuck;
raise `MANDATE_STUCK_RUN_MINUTES` if that becomes normal.
