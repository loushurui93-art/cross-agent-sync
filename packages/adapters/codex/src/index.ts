/**
 * Codex adapter (Stage 1 Global MCP Hub).
 *
 * Verified facts (cli 0.159.x on this machine, `codex mcp list` checked):
 * - Writes a SINGLE global `[mcp_servers.cross-agent-sync]` section in
 *   `~/.codex/config.toml` with `command`, `args`, `env`, and auto-cleans
 *   legacy `[mcp_servers.cross-agent-sync-<pid8>]` sections.
 * - Surgically replaces only our own sections and preserves all other TOML
 *   sections and comments byte-for-byte.
 * - Reads `AGENTS.md` at the project root.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  GLOBAL_SERVER_NAME,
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

const GLOBAL_SECTION = `mcp_servers.${GLOBAL_SERVER_NAME}`
const LEGACY_SECTION_RE = /^\[mcp_servers\.(cross-agent-sync-[0-9a-f]{8})\]$/i

export interface CodexPaths {
  /** Codex home, defaults to ~/.codex (tests inject a temp dir). */
  home?: string
}

function serverSection(cfg: McpServerConfig): string {
  const envEntries = [
    ...Object.entries(cfg.extraEnv ?? {}).map(([k, v]) => `${k} = ${tomlString(v)}`),
    `CAS_DB_PATH = ${tomlString(cfg.dbPath)}`,
    `CAS_AGENT_ID = ${tomlString(cfg.agentId)}`
  ]
  if (cfg.projectId) {
    envEntries.push(`CAS_PROJECT_ID = ${tomlString(cfg.projectId)}`)
  }
  return [
    `[${GLOBAL_SECTION}]`,
    '# managed by cross-agent-sync',
    `command = ${tomlString(cfg.nodePath ?? process.execPath)}`,
    `args = [${tomlString(cfg.serverEntry)}]`,
    `env = { ${envEntries.join(', ')} }`
  ].join('\n')
}

function tomlString(s: string): string {
  return JSON.stringify(s) // JSON string escaping is valid TOML basic-string escaping
}

function sectionBody(toml: string, section: string): string | null {
  const lines = toml.split('\n')
  const start = lines.findIndex((l) => l.trim() === `[${section}]`)
  if (start === -1) return null
  let end = start + 1
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end++
  return lines.slice(start, end).join('\n')
}

/** Replace only our section, keep everything else byte-for-byte. */
export function replaceOrAppendSection(toml: string, section: string, body: string): string {
  const lines = toml.split('\n')
  const start = lines.findIndex((l) => l.trim() === `[${section}]`)
  if (start === -1) {
    const prefix = toml.endsWith('\n') || toml === '' ? '' : '\n'
    return `${toml}${prefix}${body}\n`
  }
  let end = start + 1
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end++
  return [...lines.slice(0, start), ...body.split('\n'), ...lines.slice(end)].join('\n')
}

/** Remove a section (and its trailing blank lines) entirely. */
export function removeSection(toml: string, section: string): string {
  const lines = toml.split('\n')
  const start = lines.findIndex((l) => l.trim() === `[${section}]`)
  if (start === -1) return toml
  let end = start + 1
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end++
  while (end < lines.length && lines[end].trim() === '') end++
  const out = [...lines.slice(0, start), ...lines.slice(end)]
  while (out.length > 0 && out[out.length - 1].trim() === '') out.pop()
  return out.length === 0 ? '' : `${out.join('\n')}\n`
}

export function hasSection(toml: string, section: string): boolean {
  return sectionBody(toml, section) !== null
}

function listLegacySections(toml: string): string[] {
  const found: string[] = []
  for (const line of toml.split('\n')) {
    const m = line.trim().match(LEGACY_SECTION_RE)
    if (m) found.push(`mcp_servers.${m[1]}`)
  }
  return found
}

export function createCodexAdapter(paths: CodexPaths = {}): AgentAdapter {
  const home = paths.home ?? join(homedir(), '.codex')
  const configPath = (): string => join(home, 'config.toml')

  return {
    id: 'codex',
    displayName: 'Codex',

    detectInstallation(): boolean {
      return existsSync(home)
    },

    rulesFile(projectRoot: string): GeneratedFile {
      return {
        path: join(projectRoot, 'AGENTS.md'),
        content: agentsMdContent(projectRoot.split(/[\\/]/).pop() || 'project'),
        description: 'Shared agent rules (Codex reads AGENTS.md natively)'
      }
    },

    mcpConfigStatus(): McpConfigStatus {
      const p = configPath()
      const toml = existsSync(p) ? readFileSync(p, 'utf8') : ''
      const body = sectionBody(toml, GLOBAL_SECTION)
      const isGlobal = body !== null && !body.includes('CAS_PROJECT_ID')
      const legacy = listLegacySections(toml)
      return {
        configured: isGlobal,
        path: p,
        shadowed: false,
        detail:
          legacy.length > 0
            ? `检测到 ${legacy.length} 条旧版每项目配置，重新配置将自动合并清理`
            : undefined
      }
    },

    planMcpConfig(_projectRoot: string, cfg: McpServerConfig): WritePlan {
      const p = configPath()
      let current = existsSync(p) ? readFileSync(p, 'utf8') : null
      let working = current ?? ''
      for (const sec of listLegacySections(working)) {
        working = removeSection(working, sec)
      }
      const next = replaceOrAppendSection(working, GLOBAL_SECTION, serverSection(cfg))
      return planWrite({
        path: p,
        content: next,
        description: 'Codex global MCP config (~/.codex/config.toml)'
      })
    },

    removeMcpConfig(_projectRoot?: string, projectId?: string): void {
      const p = configPath()
      if (!existsSync(p)) return
      const toml = readFileSync(p, 'utf8')
      let next = toml
      if (projectId) {
        // Only remove legacy per-project section; keep global section intact.
        next = removeSection(next, `mcp_servers.${serverNameFor(projectId)}`)
      } else {
        next = removeSection(next, GLOBAL_SECTION)
        for (const sec of listLegacySections(next)) {
          next = removeSection(next, sec)
        }
      }
      if (next === toml) return
      applyWrite(
        planWrite({ path: p, content: next, description: 'remove cross-agent-sync section' })
      )
    }
  }
}
