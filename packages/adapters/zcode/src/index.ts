/**
 * ZCode adapter (Stage 1 Global MCP Hub).
 *
 * Verified facts (desktop 3.18.x, zcode-guide/diagnosing-mcp + real-machine
 * testing 2026-11-16):
 * - Writes a SINGLE global `cross-agent-sync` entry into user-level
 *   `~/.zcode/cli/config.json` (`mcp.servers`), auto-cleaning any legacy
 *   per-project `cross-agent-sync-<pid8>` entries.
 * - Strict schema: unknown keys drop the whole server entry; stdio takes
 *   `command` (string) + `args[]` + `env`; no `${...}` expansion →
 *   absolute paths only.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  AGENTS_MD_MARKER,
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

export interface ZcodePaths {
  /** ZCode home, defaults to ~/.zcode (tests inject a temp dir). */
  home?: string
}

function safeParseJson(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text)
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function userConfigPath(home: string): string {
  return join(home, 'cli', 'config.json')
}

function readServers(configPath: string): Record<string, unknown> | undefined {
  if (!existsSync(configPath)) return undefined
  const parsed = safeParseJson(readFileSync(configPath, 'utf8'))
  return (parsed?.mcp as Record<string, unknown> | undefined)?.servers as
    | Record<string, unknown>
    | undefined
}

export function createZcodeAdapter(paths: ZcodePaths = {}): AgentAdapter {
  const home = paths.home ?? join(homedir(), '.zcode')

  return {
    id: 'zcode',
    displayName: 'ZCode',

    detectInstallation(): boolean {
      return existsSync(home)
    },

    rulesFile(projectRoot: string): GeneratedFile {
      return {
        path: join(projectRoot, 'AGENTS.md'),
        content: agentsMdContent(projectRoot.split(/[\\/]/).pop() || 'project'),
        description: 'Shared agent rules (ZCode reads AGENTS.md natively)'
      }
    },

    mcpConfigStatus(): McpConfigStatus {
      const p = userConfigPath(home)
      const servers = readServers(p)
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
        path: p,
        shadowed: false,
        detail
      }
    },

    planMcpConfig(_projectRoot: string, cfg: McpServerConfig): WritePlan {
      const abs = userConfigPath(home)
      const current = existsSync(abs) ? readFileSync(abs, 'utf8') : null
      const parsed = current !== null ? safeParseJson(current) : null
      if (current !== null && parsed === null) {
        // Guide §9.3: parse failure → refuse to touch the file.
        throw new Error(
          `${abs} is not valid JSON; fix or remove it manually before configuring MCP`
        )
      }

      const root = parsed ?? {}
      const mcp = (root.mcp as Record<string, unknown> | undefined) ?? {}
      const servers = { ...((mcp.servers as Record<string, unknown> | undefined) ?? {}) }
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
        type: 'stdio',
        command: cfg.nodePath ?? process.execPath,
        args: [cfg.serverEntry],
        env
      }

      const next = { ...root, mcp: { ...mcp, servers } }
      return planWrite({
        path: abs,
        content: `${JSON.stringify(next, null, 2)}\n`,
        description: 'ZCode global MCP config (~/.zcode/cli/config.json)'
      })
    },

    removeMcpConfig(_projectRoot?: string, projectId?: string): void {
      const abs = userConfigPath(home)
      if (!existsSync(abs)) return
      const parsed = safeParseJson(readFileSync(abs, 'utf8'))
      if (!parsed) return
      const mcp = parsed.mcp as Record<string, unknown> | undefined
      const servers = mcp?.servers as Record<string, unknown> | undefined
      if (!servers) return

      const nextServers = { ...servers }
      let changed = false
      if (projectId) {
        // Only remove legacy per-project entry; keep the shared global server intact.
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

      const plan = planWrite({
        path: abs,
        content: `${JSON.stringify({ ...parsed, mcp: { ...mcp, servers: nextServers } }, null, 2)}\n`,
        description: 'remove cross-agent-sync entries'
      })
      applyWrite(plan)
    }
  }
}

export { AGENTS_MD_MARKER }
