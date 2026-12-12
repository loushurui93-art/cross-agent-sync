/**
 * Agent onboarding IPC: adapters for ZCode, Codex, Claude Code, Antigravity &
 * DeepSeek Harness, preview/apply with content-hash confirmation (the UI
 * previews a plan; apply re-plans and refuses when the file changed in between).
 *
 * Stage 1: MCP runs as a single global `cross-agent-sync` server per agent
 * (no `projectId` required); rules files (`AGENTS.md` / `CLAUDE.md`) stay
 * per-project.
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { app } from 'electron'
import { join } from 'node:path'
import {
  applyWrite,
  planWrite,
  type AgentAdapter,
  type WritePlan
} from '@cross-agent-sync/adapter-common'
import { createZcodeAdapter } from '@cross-agent-sync/adapter-zcode'
import { createCodexAdapter } from '@cross-agent-sync/adapter-codex'
import { createClaudeCodeAdapter } from '@cross-agent-sync/adapter-claude-code'
import { createAntigravityAdapter } from '@cross-agent-sync/adapter-antigravity'
import { createDeepSeekHarnessAdapter } from '@cross-agent-sync/adapter-deepseek-harness'
import * as core from '@cross-agent-sync/core'
import { appError, type AgentKind } from '@cross-agent-sync/shared'
import { db } from './services'

export const adapters: Record<AgentKind, AgentAdapter> = {
  zcode: createZcodeAdapter(),
  codex: createCodexAdapter(),
  'claude-code': createClaudeCodeAdapter(),
  antigravity: createAntigravityAdapter(),
  'deepseek-harness': createDeepSeekHarnessAdapter()
}

/** Absolute entry of the bundled MCP server. */
export function serverEntry(): string {
  if (app.isPackaged) {
    return join(process.resourcesPath, 'mcp-server', 'start.js')
  }
  const root = join(app.getAppPath(), '..', '..')
  return join(root, 'packages', 'mcp-server', 'dist', 'start.js')
}

/** Build the global MCP server launch config for an agent (used by onboarding + doctor). */
export function mcpConfigFor(agentId: AgentKind): Parameters<AgentAdapter['planMcpConfig']>[1] {
  return {
    dbPath: join(app.getPath('userData'), 'cross-agent-sync.db'),
    agentId,
    serverEntry: serverEntry(),
    // process.execPath is electron.exe in dev AND packaged — always run the
    // MCP server in plain-Node mode, never as a full Electron app
    nodePath: process.execPath,
    extraEnv: { ELECTRON_RUN_AS_NODE: '1' }
  }
}

export function agentsStatus(projectId?: string): unknown {
  const p = projectId ? core.getProject(db(), projectId) : null
  return {
    project: p ? { id: p.id, name: p.name, rootPath: p.rootPath } : null,
    agents: (Object.keys(adapters) as AgentKind[]).map((id) => {
      const a = adapters[id]
      const rulesPath = p ? a.rulesFile(p.rootPath).path : ''
      return {
        id,
        displayName: a.displayName,
        installed: a.detectInstallation(),
        rulesPath,
        rulesWritten: rulesPath ? existsSync(rulesPath) : false,
        mcp: a.mcpConfigStatus(p?.rootPath, p?.id)
      }
    })
  }
}

/** Remove legacy per-project MCP entries (global server remains intact). */
export function cleanupMcpConfigs(projectId: string, rootPath = ''): void {
  if (!rootPath) {
    try {
      rootPath = core.getProject(db(), projectId).rootPath
    } catch {
      /* project already gone — user-level adapters still clean legacy keys */
    }
  }
  for (const a of Object.values(adapters)) {
    try {
      a.removeMcpConfig(rootPath, projectId)
    } catch (e) {
      console.warn(`[agents] mcp cleanup failed for ${a.id}:`, e)
    }
  }
}

/** ZCode, Codex, Antigravity and DeepSeek Harness read root `AGENTS.md`; Claude Code reads `CLAUDE.md` (`@AGENTS.md`). */
export function planRules(projectId: string, agentId?: AgentKind): WritePlan {
  const p = core.getProject(db(), projectId)
  const file =
    agentId === 'claude-code'
      ? adapters['claude-code'].rulesFile(p.rootPath)
      : adapters.zcode.rulesFile(p.rootPath)
  return planWrite(file)
}

export function applyRules(projectId: string, expectedHash: string, agentId?: AgentKind): unknown {
  const plan = planRules(projectId, agentId)
  if (hash(plan.next) !== expectedHash) {
    throw appError('INVALID_INPUT', 'file changed since preview; review the new diff')
  }
  const res = applyWrite(plan)
  core.logAudit(db(), {
    projectId,
    actorType: 'user',
    action: 'agent.rulesWritten',
    targetType: 'file',
    targetId: plan.target,
    details: { agent: agentId ?? 'shared', backup: res.backupPath }
  })
  return res
}

export function planMcp(agentId: AgentKind, projectId?: string): WritePlan {
  const rootPath = projectId ? core.getProject(db(), projectId).rootPath : ''
  return adapters[agentId].planMcpConfig(rootPath, mcpConfigFor(agentId))
}

export function applyMcp(agentId: AgentKind, expectedHash: string, projectId?: string): unknown {
  const plan = planMcp(agentId, projectId)
  if (hash(plan.next) !== expectedHash) {
    throw appError('INVALID_INPUT', 'config changed since preview; review the new diff')
  }
  const res = applyWrite(plan)
  core.logAudit(db(), {
    projectId: projectId ?? undefined,
    actorType: 'user',
    action: 'agent.mcpConfigured',
    targetType: 'file',
    targetId: plan.target,
    details: { agent: agentId, scope: 'global', backup: res.backupPath }
  })
  return res
}

function hash(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}
