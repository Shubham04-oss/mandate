import assert from "node:assert/strict";
import { test } from "node:test";
import { evalBrain, refuseInCi } from "../evals/local/brain.ts";
import { stubServer } from "../evals/local/harness.ts";
import { agentPrompt, claudeCandidates, evalOptions, LOCAL_NOTE } from "../evals/local/launch.ts";
import { caseIds, parseArgs } from "../evals/local/run.ts";
import {
  type Call,
  calledTool,
  inOrder,
  matches,
  Playback,
  schemaOk,
} from "../evals/local/stubs.ts";

test("the brain is the gateway unless MANDATE_EVAL_BRAIN names a local app", () => {
  assert.equal(evalBrain({}), "gateway");
  assert.equal(evalBrain({ MANDATE_EVAL_BRAIN: "gateway" }), "gateway");
  assert.equal(evalBrain({ MANDATE_EVAL_BRAIN: "claude-code" }), "claude-code");
  assert.throws(() => evalBrain({ MANDATE_EVAL_BRAIN: "codex" }), /not built yet \(ORY-307\)/);
  assert.throws(() => evalBrain({ MANDATE_EVAL_BRAIN: "gpt" }), /must be gateway or one of/);
});

test("a local brain never runs in CI, where it would spend someone's personal plan", () => {
  assert.throws(() => refuseInCi({ CI: "true" }), /never in CI/);
  assert.throws(() => refuseInCi({ CI: "1" }), /never in CI/);
  assert.throws(() => refuseInCi({ GITHUB_ACTIONS: "true" }), /never in CI/);
  assert.doesNotThrow(() => refuseInCi({}));
});

test("Claude Code is launched as the Mac app launches it: Mandate's MCP and nothing else", () => {
  const o = evalOptions({
    path: "/opt/homebrew/bin/claude",
    cwd: "/tmp/mandate-eval-x",
    mcpUrl: "http://127.0.0.1:5000/mcp",
    secret: "s",
    systemPrompt: "p",
  });
  assert.equal(o.strictMcpConfig, true);
  assert.deepEqual(Object.keys(o.mcpServers ?? {}), ["mandate"]);
  assert.deepEqual(o.mcpServers?.mandate, {
    type: "http",
    url: "http://127.0.0.1:5000/mcp",
    headers: { Authorization: "Bearer s" },
  });
  assert.deepEqual(o.tools, []);
  assert.deepEqual(o.allowedTools, ["mcp__mandate__*"]);
  assert.equal(o.permissionMode, "dontAsk");
  assert.deepEqual(o.settingSources, []);
  assert.deepEqual(o.settings, { disableAllHooks: true });
  assert.equal(o.persistSession, false);
  assert.equal(o.model, undefined);
});

test("the prompt is the core's: eve's instructions, the local-app note and the agent", () => {
  const p = agentPrompt("INSTRUCTIONS", "operator");
  assert.ok(p.startsWith("INSTRUCTIONS\n# In this app"));
  assert.ok(p.includes(LOCAL_NOTE));
  assert.ok(p.endsWith("# This agent\n\nName: operator\n"));
});

test("claude is found where the Mac app looks, or where MANDATE_EVAL_CLAUDE says", () => {
  assert.deepEqual(claudeCandidates({ MANDATE_EVAL_CLAUDE: "/x/claude" }, "/Users/s"), [
    "/x/claude",
  ]);
  const c = claudeCandidates({ PATH: "/usr/bin" }, "/Users/s");
  assert.equal(c[0], "/usr/bin/claude");
  assert.ok(c.includes("/Users/s/.local/bin/claude"));
});

test("stubs apply as eve applies them: first matching rule, outcomes in turn, last repeats", () => {
  const p = new Playback([
    {
      id: "pick",
      tool: "mandate__directory.resolve",
      match: { choose: { type: "string" } },
      outcome: { response: "picked" },
    },
    {
      id: "find",
      tool: "mandate__directory.resolve",
      outcomes: [{ response: "first" }, { response: "second" }],
    },
  ]);
  assert.deepEqual(p.outcome("mandate__directory.resolve", { mention: "ana" }), {
    response: "first",
  });
  assert.deepEqual(p.outcome("mandate__directory.resolve", { mention: "ana", choose: "a" }), {
    response: "picked",
  });
  assert.deepEqual(p.outcome("mandate__directory.resolve", {}), { response: "second" });
  assert.deepEqual(p.outcome("mandate__directory.resolve", {}), { response: "second" });
  assert.equal(p.outcome("mandate__ask_member", {}), undefined);
});

test("stub schemas: the keywords the cases use, and a loud refusal of any other", () => {
  assert.ok(schemaOk({ type: "string", pattern: "[Aa]na" }, "ask Ana"));
  assert.ok(!schemaOk({ type: "string", pattern: "[Aa]na" }, "Ben"));
  assert.ok(!schemaOk({ type: "string" }, 3));
  assert.ok(schemaOk({ enum: ["a", "b"] }, "b"));
  assert.ok(schemaOk(true, undefined));
  assert.throws(() => schemaOk({ minLength: 1 }, "x"), /not supported locally/);
});

test("call matchers follow eve's: partial-deep inputs, RegExp, exact counts, completed only", () => {
  const calls: Call[] = [
    {
      name: "mandate__ask_member",
      input: { member: "ana-shah", question: "q" },
      status: "completed",
      output: { status: "pending" },
    },
    { name: "mandate__web.read_page", input: { url: "https://x/notes" }, status: "failed" },
    { name: "mandate__ask_member", input: { member: "ben" }, status: "completed" },
  ];
  assert.ok(matches({ member: "ana-shah" }, calls[0]?.input));
  assert.ok(matches({ mention: /ana/i }, { mention: "Ana", kind: "member" }));
  assert.ok(!matches([1], [1, 2]));
  assert.ok(calledTool(calls, "mandate__ask_member", { count: 2 }));
  assert.ok(
    calledTool(calls, "mandate__ask_member", {
      input: { member: "ana-shah" },
      output: { status: "pending" },
      count: 1,
    }),
  );
  assert.ok(!calledTool(calls, "mandate__web.read_page"));
  assert.ok(calledTool(calls, "mandate__web.read_page", { status: "failed" }));
  assert.ok(inOrder(calls, ["mandate__ask_member", "mandate__ask_member"]));
  assert.ok(!inOrder(calls, ["mandate__web.read_page", "mandate__web.read_page"]));
});

test("the stub server lists the core's tools and answers only from the case's stubs", async () => {
  const calls: Call[] = [];
  const unstubbed: string[] = [];
  const s = await stubServer(
    [{ id: "r", tool: "mandate__web.read_page", outcome: { response: { title: "T" } } }],
    calls,
    unstubbed,
  );
  const rpc = (body: object, secret = s.secret) =>
    fetch(s.url, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
    });
  try {
    assert.equal((await rpc({ method: "tools/list" }, "wrong")).status, 401);
    const list = (await (await rpc({ method: "tools/list" })).json()) as {
      result: { tools: { name: string }[] };
    };
    const names = list.result.tools.map((t) => t.name);
    assert.ok(names.includes("directory.resolve"));
    assert.ok(!names.some((n) => n.startsWith("web.session.")));
    const hit = (await (
      await rpc({
        method: "tools/call",
        params: { name: "web.read_page", arguments: { url: "u" } },
      })
    ).json()) as { result: { content: { text: string }[]; isError?: boolean } };
    assert.deepEqual(JSON.parse(hit.result.content[0]?.text ?? ""), { title: "T" });
    const miss = (await (
      await rpc({ method: "tools/call", params: { name: "ask_member", arguments: {} } })
    ).json()) as { result: { isError?: boolean } };
    assert.equal(miss.result.isError, true);
    assert.deepEqual(
      calls.map((c) => [c.name, c.status]),
      [
        ["mandate__web.read_page", "completed"],
        ["mandate__ask_member", "failed"],
      ],
    );
    assert.deepEqual(unstubbed, ["ask_member"]);
  } finally {
    await s.close();
  }
});

test("the runner finds the cases by eve's ids and reads its arguments", () => {
  assert.deepEqual(
    caseIds(
      ["directory/asks-once-in-a-tie.eval.ts", "reply.ts", "waits-for-approval.eval.ts"],
      "dir",
    ),
    ["directory/asks-once-in-a-tie"],
  );
  assert.deepEqual(parseArgs(["directory", "--baseline", ".eve/evals/x"]), {
    prefix: "directory",
    baseline: ".eve/evals/x",
  });
});
