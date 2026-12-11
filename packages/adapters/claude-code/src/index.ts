/**
 * Claude Code adapter (Stage 1 Global MCP Hub).
 *
 * Verified facts (Claude Code on this machine):
 * - Global user-level MCP config lives in `~/.claude.json` under `mcpServers`
 *   (`{command, args, env}`). Writing one global `cross-agent-sync` entry
 *   works across all projects without duplicating per-project `.mcp.json`.
 * - Rules: `CLAUDE.md` at the project root supports `@path` imports, so we
 *   generate a thin CLAUDE.md importing the shared AGENTS.md (single source
 *   of truth across agents).
 * - Conversations: `~/.claude/projects/<encoded-path>/<uuid>.jsonl`.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  GLOBAL_SERVER_NAME,
  LEGACY_PROJECT_SERVER_RE,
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

export interface ClaudePaths {
  /** Claude home, defaults to ~/.claude (tests inject a temp dir). */
  home?: string
  /** User-level config file path, defaults to ~/.claude.json (or <home>/.claude.json in tests). */
  configPath?: string
}

const LEGACY_PROJECT_MCP_FILE = '.mcp.json'

function safeParseJson(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text)
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function claudeMdContent(projectName: string): string {
  return [
    `# ${projectName} — shared agent rules`,
    '',
    '<!-- managed by cross-agent-sync -->',
    '',
    'This project keeps its shared context in Cross-Agent Sync.',
    'The canonical rules live in AGENTS.md and are imported below — edit them there.',
    '',
    '@AGENTS.md',
    ''
  ].join('\n')
}

export function createClaudeCodeAdapter(paths: ClaudePaths = {}): AgentAdapter {
  const home = paths.home ?? join(homedir(), '.claude')
  const userConfig =
    paths.configPath ?? (paths.home ? join(paths.home, '.claude.json') : join(homedir(), '.claude.json'))

  return {
    id: 'claude-code',
    displayName: 'Claude Code',

    detectInstallation(): boolean {
      return existsSync(home)
    },

    rulesFile(projectRoot: string): GeneratedFile {
      return {
        path: join(projectRoot, 'CLAUDE.md'),
        content: claudeMdContent(projectRoot.split(/[\\/]/).pop() || 'project'),
        description: 'Claude Code rules (imports the shared AGENTS.md via @AGENTS.md)'
      }
    },

    mcpConfigStatus(projectRoot?: string, projectId?: string): McpConfigStatus {
      const parsed = existsSync(userConfig) ? safeParseJson(readFileSync(userConfig, 'utf8')) : null
      const servers = parsed?.mcpServers as Record<string, unknown> | undefined
      const entry = servers?.[GLOBAL_SERVER_NAME] as Record<string, unknown> | undefined
      const env = entry?.env as Record<string, unknown> | undefined
      const isGlobal = Boolean(entry) && !env?.CAS_PROJECT_ID

      const legacyUser = Object.keys(servers ?? {}).filter((k) => LEGACY_PROJECT_SERVER_RE.test(k))
      let legacyProject = false
      if (projectRoot && projectId) {
        const projMcp = join(projectRoot, LEGACY_PROJECT_MCP_FILE)
        const projParsed = existsSync(projMcp) ? safeParseJson(readFileSync(projMcp, 'utf8')) : null
        const projServers = projParsed?.mcpServers as Record<string, unknown> | undefined
        legacyProject = Boolean(projServers && serverNameFor(projectId) in projServers)
      }

      const hints: string[] = []
      if (legacyUser.length > 0) {
        hints.push(`检测到 ${legacyUser.length} 条旧版全局每项目配置，重新配置将自动合并清理`)
      }
      if (legacyProject) {
        hints.push('项目内仍存在旧版 .mcp.json 条目，可手动清理或移除项目时自动删除')
      }

      return {
        configured: isGlobal,
        path: userConfig,
        shadowed: false,
        detail: hints.join('；') || undefined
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
        description: 'Claude Code global MCP config (~/.claude.json)'
      })
    },

    removeMcpConfig(projectRoot?: string, projectId?: string): void {
      if (projectId) {
        if (projectRoot) {
          const projMcp = join(projectRoot, LEGACY_PROJECT_MCP_FILE)
          if (existsSync(projMcp)) {
            const parsed = safeParseJson(readFileSync(projMcp, 'utf8'))
            const servers = parsed?.mcpServers as Record<string, unknown> | undefined
            const name = serverNameFor(projectId)
            if (parsed && servers && name in servers) {
              const nextServers = { ...servers }
              delete nextServers[name]
              applyWrite(
                planWrite({
                  path: projMcp,
                  content: `${JSON.stringify({ ...parsed, mcpServers: nextServers }, null, 2)}\n`,
                  description: 'remove legacy cross-agent-sync entry from .mcp.json'
                })
              )
            }
          }
        }
        if (existsSync(userConfig)) {
          const parsed = safeParseJson(readFileSync(userConfig, 'utf8'))
          const servers = parsed?.mcpServers as Record<string, unknown> | undefined
          const name = serverNameFor(projectId)
          if (parsed && servers && name in servers) {
            const nextServers = { ...servers }
            delete nextServers[name]
            applyWrite(
              planWrite({
                path: userConfig,
                content: `${JSON.stringify({ ...parsed, mcpServers: nextServers }, null, 2)}\n`,
                description: 'remove legacy cross-agent-sync entry'
              })
            )
          }
        }
        return
      }

      if (!existsSync(userConfig)) return
      const parsed = safeParseJson(readFileSync(userConfig, 'utf8'))
      const servers = parsed?.mcpServers as Record<string, unknown> | undefined
      if (!parsed || !servers) return
      const nextServers = { ...servers }
      let changed = false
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
      if (!changed) return
      applyWrite(
        planWrite({
          path: userConfig,
          content: `${JSON.stringify({ ...parsed, mcpServers: nextServers }, null, 2)}\n`,
          description: 'remove cross-agent-sync entries'
        })
      )
    }
  }
}

export { claudeMdContent }
