// Adapted from Orca (https://github.com/stablyai/orca) at commit 0298197:
// src/main/codex/structured/prompts/codex-structured-read-only.ts
// Copyright (c) 2026 Lovecast Inc. MIT License, see ./LICENSE in this folder.
// Kept: the reply-only features list, the thread config and turning every configured MCP server
// off. Dropped: the look-around shell allow-list (a Mandate turn allows no command at all).

type Connection = {
  request: (method: string, params: unknown) => Promise<unknown>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A reply-only run's tools and configured hooks, off for its thread. */
const REPLY_ONLY_FEATURES_OFF = Object.fromEntries(
  [
    'hooks',
    'shell_tool',
    'unified_exec',
    'view_image',
    'image_generation',
    'apps',
    'browser_use',
    'in_app_browser',
    'computer_use',
    'multi_agent',
    'memories'
  ].map((feature) => [`features.${feature}`, false])
)

/** Plugins, web search and every built-in tool off. MCP servers are turned off once the
 *  app-server says which it has (`codexReadOnlyMcpOff`). */
export function codexReadOnlyThreadConfig(): Record<string, unknown> {
  return {
    'features.plugins': false,
    web_search: 'disabled',
    ...REPLY_ONLY_FEATURES_OFF
  }
}

/** Layers Codex loads over a thread's own config, so a server they turn on stays on. */
const LAYERS_OVER_THREAD = new Set([
  'legacyManagedConfigTomlFromFile',
  'legacyManagedConfigTomlFromMdm'
])
const SERVER_NAME = /^[A-Za-z0-9_-]+$/

function layerType(origin: unknown): string | null {
  const name = isPlainObject(origin) ? origin.name : undefined
  return isPlainObject(name) && typeof name.type === 'string' ? name.type : null
}

/**
 * `enabled = false` for every MCP server in the effective config this app-server reads from `cwd`:
 * there is no one switch for all of them. Throws when that can't be read, or when a layer over the
 * thread's own config turns a server on, so the run doesn't start.
 */
export async function codexReadOnlyMcpOff(
  connection: Connection,
  cwd: string
): Promise<Record<string, false>> {
  const response = await connection.request('config/read', { cwd })
  const config = isPlainObject(response) ? response.config : undefined
  const origins = isPlainObject(response) ? response.origins : undefined
  if (!isPlainObject(config) || !isPlainObject(origins)) {
    throw new Error('Codex config unreadable')
  }
  const servers = config.mcp_servers ?? {}
  if (!isPlainObject(servers)) {
    throw new Error('Codex MCP servers unreadable')
  }
  const names = Object.keys(servers)
  if (
    names.some(
      (name) =>
        !SERVER_NAME.test(name) ||
        LAYERS_OVER_THREAD.has(layerType(origins[`mcp_servers.${name}.enabled`]) ?? '')
    )
  ) {
    throw new Error('Codex MCP servers cannot be turned off')
  }
  return Object.fromEntries(names.map((name) => [`mcp_servers.${name}.enabled`, false as const]))
}
