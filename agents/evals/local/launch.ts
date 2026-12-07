// How the harness launches Claude Code: the Mac app's own lock-down (desktop/src/local/claude.ts
// `turnOptions`, ORY-305) and the prompt the core serves it (core/src/mcp.rs `agent_prompt`,
// ORY-304), so an eval scores what a person's chat on their own Claude Code would do.
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";

// ponytail: copied from core/src/mcp.rs LOCAL_NOTE; change both together until the core serves it
// to the harness too.
export const LOCAL_NOTE =
  "# In this app\n\nYou are running in the person's own AI app on their Mac, as their Mandate " +
  "agent. Your only tools are the `mandate` MCP server's tools: call them directly. Where these " +
  "instructions say `eve__search` or `eve__tool`, list and call the `mandate` tools instead. You " +
  "have no shell, files or web access of your own.";

/** The core's `agent` prompt for the eval caller's personal agent (no team, no description). */
export function agentPrompt(instructions: string, agentName: string): string {
  return `${instructions}\n${LOCAL_NOTE}\n\n# This agent\n\nName: ${agentName}\n`;
}

/**
 * The options for one eval session, as the Mac app builds them for a turn: Mandate's MCP as the
 * only server and its tools the only ones allowed, nothing of the person's own settings, hooks,
 * skills or tools, an empty folder.
 */
export function evalOptions(t: {
  path: string;
  cwd: string;
  mcpUrl: string;
  secret: string;
  systemPrompt: string;
  model?: string;
}): Options {
  return {
    pathToClaudeCodeExecutable: t.path,
    cwd: t.cwd,
    settingSources: [],
    settings: { disableAllHooks: true },
    tools: [],
    strictMcpConfig: true,
    persistSession: false,
    mcpServers: {
      mandate: { type: "http", url: t.mcpUrl, headers: { Authorization: `Bearer ${t.secret}` } },
    },
    allowedTools: ["mcp__mandate__*"],
    permissionMode: "dontAsk",
    systemPrompt: t.systemPrompt,
    maxTurns: 40,
    ...(t.model ? { model: t.model } : {}),
  };
}

/** Where `claude` lives: MANDATE_EVAL_CLAUDE, else PATH, else its installers' usual places. */
export function claudeCandidates(env: NodeJS.ProcessEnv, home: string): string[] {
  if (env.MANDATE_EVAL_CLAUDE) return [env.MANDATE_EVAL_CLAUDE];
  const fromPath = (env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => join(dir, "claude"));
  return [
    ...fromPath,
    join(home, ".local", "bin", "claude"),
    join(home, ".claude", "local", "claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ].filter((p, i, all) => all.indexOf(p) === i);
}

export async function findClaude(paths: readonly string[]): Promise<string | undefined> {
  for (const p of paths) {
    const ok = await access(p, constants.X_OK).then(
      () => true,
      () => false,
    );
    if (ok) return p;
  }
  return undefined;
}
