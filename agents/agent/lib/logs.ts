// What eve's console lines print to stdout, and so to CloudWatch (ORY-247). eve's logger prints an
// error as `util.inspect` of it, and an AI SDK error holds the whole model request: the system
// prompt and the person's message. Every line's errors print as ids, names, statuses and code
// frames only, telemetry or not (docs/security.md, Telemetry).
import { defineInstrumentation } from "eve/instrumentation";
import { parseFrames } from "./posthog.ts";

type Fields = Record<string, unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ERROR_TYPE = /^[A-Za-z_$][\w$.]{0,63}$/;
// Id- and enum-shaped only, so free text never passes as one.
const TOKEN = /^[A-Za-z0-9_.:-]{1,128}$/;
// The status `util.inspect` shows for the error (or, failing that, its cause).
const INSPECTED_STATUS = /^ +statusCode: (\d{3}),?$/m;
// eve's model-error details that are statuses, ids or enums; its message and body fields are text.
const DETAIL_KEYS = [
  "statusCode",
  "upstreamStatusCode",
  "generationId",
  "gatewayName",
  "gatewayType",
  "upstreamType",
  "finishReason",
];
const LEVELS = ["debug", "log", "info", "warn", "error"] as const;

export interface PrintedError {
  errorId?: string;
  name: string;
  statusCode?: number;
  detail: string;
}

function isPlain(v: unknown): v is Fields {
  if (typeof v !== "object" || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isStatus(v: unknown): v is number {
  return Number.isInteger(v) && (v as number) >= 100 && (v as number) <= 599;
}

/** An error as a line may print it: its id, name, status and code frames, never its text. */
export function printedError(e: Fields): PrintedError {
  const name = typeof e.name === "string" && ERROR_TYPE.test(e.name) ? e.name : "Error";
  // eve's rendering keeps the inspected error in `detail`; a raw Error has its stack.
  const stack =
    typeof e.detail === "string" ? e.detail : typeof e.stack === "string" ? e.stack : "";
  const message = typeof e.message === "string" ? e.message : "";
  const status = e.statusCode ?? Number(INSPECTED_STATUS.exec(stack)?.[1]);
  const frames = parseFrames(stack, message)
    .reverse()
    .map((f) => `    at ${f.function} (${f.filename}:${f.lineno}:${f.colno})`);
  return {
    ...(typeof e.errorId === "string" && UUID.test(e.errorId) ? { errorId: e.errorId } : {}),
    name,
    ...(isStatus(status) ? { statusCode: status } : {}),
    // Laid out as a stack, so the PostHog forwarder still reads its frames from `detail`.
    detail: [name, ...frames].join("\n"),
  };
}

function modelErrorDetails(details: Fields): Fields {
  const out: Fields = {};
  for (const key of DETAIL_KEYS) {
    const v = details[key];
    if (isStatus(v) || (typeof v === "string" && TOKEN.test(v))) out[key] = v;
  }
  return out;
}

// eve renders every Error field as `{ errorId, message, name?, detail }`; `error` is always one.
function isError(key: string, v: unknown): v is Fields {
  if (v instanceof Error) return true;
  return isPlain(v) && (key === "error" || (typeof v.errorId === "string" && "detail" in v));
}

/** One console call's arguments as they may print. eve's fields are one level deep. */
export function scrubLogArgs(args: readonly unknown[]): unknown[] {
  return args.map((arg) => {
    if (arg instanceof Error) return printedError(arg as unknown as Fields);
    if (!isPlain(arg)) return arg;
    const out: Fields = {};
    for (const [key, v] of Object.entries(arg)) {
      if (isError(key, v)) out[key] = printedError(v);
      else if (key === "details" && isPlain(v)) out[key] = modelErrorDetails(v);
      else out[key] = v;
    }
    return out;
  });
}

/** Every console line prints scrubbed; wrapped in place, as `forwardWarnings` does. */
export function scrubConsole(target: Pick<Console, (typeof LEVELS)[number]> = console): void {
  for (const level of LEVELS) {
    const print = target[level];
    target[level] = (...args: unknown[]) => {
      let safe: unknown[];
      try {
        safe = scrubLogArgs(args);
      } catch {
        // A line that can't be scrubbed keeps only its message, never its raw fields.
        safe = typeof args[0] === "string" ? [args[0]] : [];
      }
      print.apply(target, safe);
    };
  }
}

/** For `agent/instrumentation/scrub-logs.ts`: always on. */
export function logScrub() {
  return defineInstrumentation({
    // This file needs no trace, and must not widen what the AI SDK records.
    tracePolicy: () => ({ emit: false }),
    setup: () => scrubConsole(),
  });
}
