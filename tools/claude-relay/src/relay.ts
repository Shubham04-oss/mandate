// claude-relay: Linear webhook -> the mandate-claude-auto routine's fire URL.
// It only says "go, ORY-N"; the routine re-checks the issue in Linear and decides everything else.

export interface Env {
  LINEAR_WEBHOOK_SECRET: string;
  ROUTINE_ID: string;
  ROUTINE_TOKEN: string;
  /** Linear project whose issues may be picked up (Mandate — v1 launch). */
  PROJECT_ID: string;
  LABEL?: string;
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

/** The issue id to fire for, or null: only when `label` was just put on an issue of the project. */
export function pick(e: IssueEvent, env: Pick<Env, "PROJECT_ID" | "LABEL">, now = Date.now()): string | null {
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
  return d.identifier;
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
    const id = pick(event, env);
    if (!id) return new Response(null, { status: 204 });
    const res = await fetch(`https://api.anthropic.com/v1/claude_code/routines/${encodeURIComponent(env.ROUTINE_ID)}/fire`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.ROUTINE_TOKEN}`,
        "anthropic-beta": "experimental-cc-routine-2026-04-01",
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: id }),
    });
    // Ids and status only: no tokens or issue text in logs.
    console.log(JSON.stringify({ fired: id, status: res.status }));
    // 502 makes Linear retry a failed fire; the routine's hourly run is the backstop.
    return new Response(null, { status: res.ok ? 202 : 502 });
  },
};
