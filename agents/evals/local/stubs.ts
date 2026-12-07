// eve's tool stubs and call matchers, as eve applies them (node_modules/eve/dist/src/tool-stubs/
// playback.js, evals/match.d.ts), so a case scores the same on a local brain as through eve.
import type { ToolStub, ToolStubOutcome } from "eve/evals";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** One tool call as a case's assertions see it. */
export interface Call {
  name: string;
  input: Record<string, unknown>;
  output?: unknown;
  status: "completed" | "failed";
}

// ponytail: the JSON Schema keywords the cases use; another keyword fails loudly rather than
// matching differently from eve.
const KNOWN = new Set(["type", "pattern", "const", "enum"]);

function typeOk(type: unknown, v: unknown): boolean {
  switch (type) {
    case "string":
      return typeof v === "string";
    case "number":
      return typeof v === "number";
    case "integer":
      return Number.isInteger(v);
    case "boolean":
      return typeof v === "boolean";
    case "array":
      return Array.isArray(v);
    case "object":
      return typeof v === "object" && v !== null && !Array.isArray(v);
    case "null":
      return v === null;
    default:
      return false;
  }
}

/** Whether `v` satisfies one stub `match` schema. */
export function schemaOk(schema: Record<string, Json> | boolean, v: unknown): boolean {
  if (typeof schema === "boolean") return schema;
  for (const k of Object.keys(schema)) {
    if (!KNOWN.has(k)) throw new Error(`stub match keyword "${k}" is not supported locally`);
  }
  if (schema.type !== undefined && !typeOk(schema.type, v)) return false;
  if (
    typeof schema.pattern === "string" &&
    !(typeof v === "string" && new RegExp(schema.pattern).test(v))
  )
    return false;
  if ("const" in schema && JSON.stringify(schema.const) !== JSON.stringify(v)) return false;
  if (
    Array.isArray(schema.enum) &&
    !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(v))
  )
    return false;
  return true;
}

/** A session's stubs: the first rule for the tool whose `match` holds; its outcomes in turn. */
export class Playback {
  private positions = new Map<string, number>();
  private readonly rules: readonly ToolStub[];
  constructor(rules: readonly ToolStub[]) {
    this.rules = rules;
  }

  /** The stub outcome for a call of `tool` (eve's name, `mandate__…`), or none: a real call. */
  outcome(tool: string, input: Record<string, unknown>): ToolStubOutcome | undefined {
    const rule = this.rules.find(
      (r) =>
        r.tool === tool &&
        Object.entries(r.match ?? {}).every(
          ([k, s]) =>
            Object.hasOwn(input, k) && schemaOk(s as Record<string, Json> | boolean, input[k]),
        ),
    );
    if (!rule) return undefined;
    const outcomes = rule.outcomes ?? [rule.outcome];
    const at = Math.min(this.positions.get(rule.id) ?? 0, outcomes.length - 1);
    this.positions.set(rule.id, at + 1);
    return outcomes[at];
  }
}

/** eve's value matcher: partial-deep objects, element-wise arrays, RegExp, predicate, Object.is. */
export function matches(matcher: unknown, value: unknown): boolean {
  if (matcher instanceof RegExp)
    return typeof value === "string" ? matcher.test(value) : matcher.test(JSON.stringify(value));
  if (typeof matcher === "function") return Boolean((matcher as (v: unknown) => unknown)(value));
  if (Array.isArray(matcher))
    return (
      Array.isArray(value) &&
      value.length === matcher.length &&
      matcher.every((m, i) => matches(m, value[i]))
    );
  if (typeof matcher === "object" && matcher !== null) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const v = value as Record<string, unknown>;
    return Object.entries(matcher).every(([k, m]) => matches(m, v[k]));
  }
  return Object.is(matcher, value);
}

export interface CallMatch {
  input?: unknown;
  output?: unknown;
  status?: Call["status"];
  count?: number | ((n: number) => boolean);
}

/** `calledTool`: matching calls (status defaults to completed), at least one unless `count`. */
export function calledTool(calls: readonly Call[], name: string, o: CallMatch = {}): boolean {
  const n = calls.filter(
    (c) =>
      c.name === name &&
      c.status === (o.status ?? "completed") &&
      (o.input === undefined || matches(o.input, c.input)) &&
      (o.output === undefined || matches(o.output, c.output)),
  ).length;
  if (o.count === undefined) return n >= 1;
  return typeof o.count === "number" ? n === o.count : o.count(n);
}

/** `toolOrder`: the names appear in this order, other calls allowed between. */
export function inOrder(calls: readonly Call[], names: readonly string[]): boolean {
  let i = 0;
  for (const c of calls) if (c.name === names[i]) i += 1;
  return i === names.length;
}
