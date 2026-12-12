/**
 * Antigravity adapter (Global MCP Hub).
 *
 * Verified facts (Antigravity on this machine):
 * - Global user-level MCP config lives in `~/.gemini/config/mcp_config.json`
 *   under `mcpServers` (`{command, args, env}`). Empty 0-byte files may exist
 *   on fresh installs and are treated as `{}`.
 * - Workspace rules: natively discovers `AGENTS.md` (as well as `GEMINI.md`)
 *   walking up from cwd to the repo root, so sharing `AGENTS.md` avoids
 *   duplicate rule injection.
 * - Conversations: `~/.gemini/antigravity/conversation_summaries.db` +
 *   `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript*.jsonl`.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  GLOBAL_SERVER_NAME,
  LEGACY_PROJECT_SERVER_RE,
  agentsMdContent,
  applyWrite,
  planWrite,
  serverNameFor,
  type AgentAdapter,
  type GeneratedFile,
  type McpConfigStatus,
  type McpServerConfig,
  type WritePlan
} from '@cross-agent-sync/adapter-common'

export { serverNameFor }

export interface AntigravityPaths {
  /** Antigravity data dir, defaults to ~/.gemini/antigravity. */
  dataDir?: string
  /** Config dir, defaults to ~/.gemini/config (or <dataDir>/config when dataDir is injected). */
  configDir?: string
  /** Explicit mcp_config.json path override. */
  configPath?: string
}

function safeParseJson(text: string): Record<string, unknown> | null {
  if (text.trim() === '') return {}
  try {
    const v = JSON.parse(text)
    return typeof v === 'object' && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export function createAntigravityAdapter(paths: AntigravityPaths = {}): AgentAdapter {
  const dataDir = paths.dataDir ?? join(homedir(), '.gemini', 'antigravity')
  const configDir =
    paths.configDir ??
    (paths.dataDir ? join(paths.dataDir, 'config') : join(homedir(), '.gemini', 'config'))
  const userConfig = paths.configPath ?? join(configDir, 'mcp_config.json')

  return {
    id: 'antigravity',
    displayName: 'Antigravity',

    detectInstallation(): boolean {
      return existsSync(dataDir) || existsSync(configDir)
    },

    rulesFile(projectRoot: string): GeneratedFile {
      return {
        path: join(projectRoot, 'AGENTS.md'),
        content: agentsMdContent(projectRoot.split(/[\\/]/).pop() || 'project'),
        description: 'Shared agent rules (Antigravity discovers AGENTS.md natively)'
      }
    },

    mcpConfigStatus(): McpConfigStatus {
      const parsed = existsSync(userConfig) ? safeParseJson(readFileSync(userConfig, 'utf8')) : null
      const servers = parsed?.mcpServers as Record<string, unknown> | undefined
      const entry = servers?.[GLOBAL_SERVER_NAME] as Record<string, unknown> | undefined
      const env = entry?.env as Record<string, unknown> | undefined
      const isGlobal = Boolean(entry) && !env?.CAS_PROJECT_ID

      const legacyKeys = Object.keys(servers ?? {}).filter((k) => LEGACY_PROJECT_SERVER_RE.test(k))
      const detail =
        legacyKeys.length > 0
          ? `检测到 ${legacyKeys.length} 条旧版每项目配置，重新配置将自动合并清理`
          : undefined

      return {
        configured: isGlobal,
        path: userConfig,
        shadowed: false,
        detail
      }
    },

    planMcpConfig(_projectRoot: string, cfg: McpServerConfig): WritePlan {
      const current = existsSync(userConfig) ? readFileSync(userConfig, 'utf8') : null
      const parsed = current !== null ? safeParseJson(current) : null
      if (current !== null && parsed === null) {
        throw new Error(`${userConfig} is not valid JSON; fix it manually before configuring MCP`)
      }

      const root = parsed ?? {}
      const servers = { ...((root.mcpServers as Record<string, unknown> | undefined) ?? {}) }
      for (const k of Object.keys(servers)) {
        if (LEGACY_PROJECT_SERVER_RE.test(k)) delete servers[k]
      }

      const env: Record<string, string> = {
        ...(cfg.extraEnv ?? {}),
        CAS_DB_PATH: cfg.dbPath,
        CAS_AGENT_ID: cfg.agentId
      }
      if (cfg.projectId) env.CAS_PROJECT_ID = cfg.projectId

      servers[GLOBAL_SERVER_NAME] = {
        command: cfg.nodePath ?? process.execPath,
        args: [cfg.serverEntry],
        env
      }

      return planWrite({
        path: userConfig,
        content: `${JSON.stringify({ ...root, mcpServers: servers }, null, 2)}\n`,
        description: 'Antigravity global MCP config (~/.gemini/config/mcp_config.json)'
      })
    },

    removeMcpConfig(_projectRoot?: string, projectId?: string): void {
      if (!existsSync(userConfig)) return
      const parsed = safeParseJson(readFileSync(userConfig, 'utf8'))
      const servers = parsed?.mcpServers as Record<string, unknown> | undefined
      if (!parsed || !servers) return

      const nextServers = { ...servers }
      let changed = false
      if (projectId) {
        const legacyName = serverNameFor(projectId)
        if (legacyName in nextServers) {
          delete nextServers[legacyName]
          changed = true
        }
      } else {
        if (GLOBAL_SERVER_NAME in nextServers) {
          delete nextServers[GLOBAL_SERVER_NAME]
          changed = true
        }
        for (const k of Object.keys(nextServers)) {
          if (LEGACY_PROJECT_SERVER_RE.test(k)) {
            delete nextServers[k]
            changed = true
          }
        }
      }
      if (!changed) return

      applyWrite(
        planWrite({
          path: userConfig,
          content: `${JSON.stringify({ ...parsed, mcpServers: nextServers }, null, 2)}\n`,
          description: 'remove cross-agent-sync entries from Antigravity MCP config'
        })
      )
    }
  }
}
