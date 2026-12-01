// claude-relay: Linear webhook -> one of several Mandate-Claude routines (one per Claude account).
// It only says "go, ORY-N"; the routine re-checks the issue in Linear and decides everything else.

export interface Env {
  LINEAR_WEBHOOK_SECRET: string;
  /** Linear project whose issues may be picked up (Mandate — v1 launch). */
  PROJECT_ID: string;
  LABEL?: string;
  /** Worker names in slot order, e.g. "1,2,3,4"; each has secrets W<name>_ID and W<name>_TOKEN. */
  WORKERS?: string;
  /** Issues that also carry this label go only to CORE_WORKER, so migrations and core/sql never race. */
  CORE_LABEL?: string;
  CORE_WORKER?: string;
  /** Single-routine setup from before WORKERS; used when WORKERS is unset. */
  ROUTINE_ID?: string;
  ROUTINE_TOKEN?: string;
  [secret: string]: string | undefined;
}

export interface Target {
  worker: string;
  id: string;
  token: string;
}

const MAX_AGE_MS = 60_000;
const ID = /^ORY-[0-9]+$/;

/** Constant-time check of Linear's `Linear-Signature`: hex HMAC-SHA256 of the raw body. */
export async function signed(body: string, signature: string | null, secret: string): Promise<boolean> {
  if (!signature || !/^[0-9a-f]{64}$/.test(signature) || !secret) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  const want = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

interface Label {
  id: string;
  name: string;
}
interface IssueEvent {
  type?: string;
  action?: string;
  webhookTimestamp?: number;
  data?: { identifier?: string; projectId?: string; labels?: Label[]; labelIds?: string[] };
  updatedFrom?: { labelIds?: string[] };
}

export interface Picked {
  issue: string;
  core: boolean;
}

/** The issue to fire for, or null: only when `label` was just put on an issue of the project. */
export function pick(e: IssueEvent, env: Pick<Env, "PROJECT_ID" | "LABEL" | "CORE_LABEL">, now = Date.now()): Picked | null {
  if (e.type !== "Issue" || (e.action !== "create" && e.action !== "update")) return null;
  // A replayed or delayed delivery is ignored; Linear signs the timestamp with the body.
  if (typeof e.webhookTimestamp !== "number" || Math.abs(now - e.webhookTimestamp) > MAX_AGE_MS) return null;
  const d = e.data;
  if (!d?.identifier || !ID.test(d.identifier) || d.projectId !== env.PROJECT_ID) return null;
  const name = (env.LABEL ?? "claude-auto").toLowerCase();
  const label = d.labels?.find((l) => l.name.toLowerCase() === name);
  if (!label) return null;
  // On an update, only the change that added the label counts, not every later edit.
  if (e.action === "update") {
    const before = e.updatedFrom?.labelIds;
    if (!before || before.includes(label.id)) return null;
  }
  const core = (env.CORE_LABEL ?? "claude-core").toLowerCase();
  return { issue: d.identifier, core: !!d.labels?.some((l) => l.name.toLowerCase() === core) };
}

/**
 * Routines to try, in order. An issue's home worker is its number mod the worker count, so a
 * re-labelled issue goes back to the same account; the rest follow as failover. Core issues go
 * only to CORE_WORKER. A worker whose secrets are missing is skipped.
 */
export function targets(p: Picked, env: Env): Target[] {
  if (!env.WORKERS) {
    return env.ROUTINE_ID && env.ROUTINE_TOKEN ? [{ worker: "default", id: env.ROUTINE_ID, token: env.ROUTINE_TOKEN }] : [];
  }
  const names = env.WORKERS.split(",").map((w) => w.trim()).filter((w) => /^[0-9A-Za-z]+$/.test(w));
  let order: string[];
  if (p.core && env.CORE_WORKER) {
    order = names.includes(env.CORE_WORKER) ? [env.CORE_WORKER] : [];
  } else {
    const home = Number(p.issue.slice(4)) % Math.max(names.length, 1);
    order = [...names.slice(home), ...names.slice(0, home)];
  }
  const out: Target[] = [];
  for (const worker of order) {
    // Worker 1 is the original routine, so it may keep its ROUTINE_ID/ROUTINE_TOKEN secrets.
    const id = env[`W${worker}_ID`] ?? (worker === "1" ? env.ROUTINE_ID : undefined);
    const token = env[`W${worker}_TOKEN`] ?? (worker === "1" ? env.ROUTINE_TOKEN : undefined);
    if (id && token) out.push({ worker, id, token });
  }
  return out;
}

async function fire(t: Target, issue: string): Promise<number> {
  try {
    const res = await fetch(`https://api.anthropic.com/v1/claude_code/routines/${encodeURIComponent(t.id)}/fire`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${t.token}`,
        "anthropic-beta": "experimental-cc-routine-2026-04-01",
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: issue }),
      // Linear gives up on a delivery after about 5 s; two workers must both fit inside that.
      signal: AbortSignal.timeout(2_000),
    });
    return res.status;
  } catch {
    return 0;
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const body = await req.text();
    if (!(await signed(body, req.headers.get("linear-signature"), env.LINEAR_WEBHOOK_SECRET))) {
      return new Response(null, { status: 401 });
    }
    let event: IssueEvent;
    try {
      event = JSON.parse(body);
    } catch {
      return new Response(null, { status: 400 });
    }
    const picked = pick(event, env);
    if (!picked) return new Response(null, { status: 204 });
    const list = targets(picked, env);
    if (list.length === 0) console.log(JSON.stringify({ fired: picked.issue, worker: null, status: "no worker configured" }));
    // Failover: a worker at its run limit or down hands the issue to the next one. A fire that
    // errors after starting a run can start a second one; the routines' Linear claim settles it.
    for (const t of list) {
      const status = await fire(t, picked.issue);
      // Ids and status only: no tokens or issue text in logs.
      console.log(JSON.stringify({ fired: picked.issue, worker: t.worker, status }));
      if (status >= 200 && status < 300) return new Response(null, { status: 202 });
    }
    // 502 makes Linear retry a failed fire; each worker's hourly run is the backstop.
    return new Response(null, { status: 502 });
  },
};
