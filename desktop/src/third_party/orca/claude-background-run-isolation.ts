// Adapted from Orca (https://github.com/stablyai/orca) at commit 0298197:
// src/shared/text-generation/launch/claude-background-run-isolation.ts
// Copyright (c) 2026 Lovecast Inc. MIT License, see ./LICENSE in this folder.
// Kept: the enterprise refusal check and the hooks-off settings. The flags themselves are passed
// as Agent SDK options (local/claude.ts), and the text-generation tool lists are not used.

const ENTERPRISE_REFUSAL =
	"You cannot use --strict-mcp-config when an enterprise MCP config is present";

/** Settings that keep the person's own hooks from running inside a Mandate turn. */
export const CLAUDE_HOOKS_OFF = { disableAllHooks: true } as const;

/** Claude refused strict MCP because an enterprise MCP config is present; retry once without it. */
export function isEnterpriseRefusal(stderr: string): boolean {
	return stderr.includes(ENTERPRISE_REFUSAL);
}
