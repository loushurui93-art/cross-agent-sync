/**
 * Conversation IPC: import from all agents' local stores (read-only sources),
 * global feed sync, project assignment, FTS search, and Resume Context Packs.
 *
 * - Startup auto-import runs global incremental sync across all three agents.
 * - A process-wide mutex keeps manual and automatic imports from racing.
 * - Progress is broadcast to all windows so the UI can show live status.
 */

import { join } from 'node:path'
import { app, webContents } from 'electron'
import type { Db } from '@cross-agent-sync/database'
import {
  assignConversationProject,
  buildResumeContextPack,
  createHandoffFromConversation,
  getConversation,
  importProjectConversations,
  listMessages,
  listRecentConversations,
  searchMessages,
  syncAllConversationsAsync,
  type GitSummaryInput
} from '@cross-agent-sync/conversation'
import * as core from '@cross-agent-sync/core'
import { GLOBAL_PROJECT_ID } from '@cross-agent-sync/shared'
import * as filesMod from './files'

function scanCachePath(): string {
  return join(app.getPath('userData'), 'codex-scan-cache.json')
}

let importRunning = false

function broadcastProgress(p: unknown): void {
  for (const wc of webContents.getAllWebContents()) {
    if (!wc.isDestroyed()) wc.send('conv:progress', p)
  }
}

export async function importForProject(
  db: Db,
  projectId: string,
  opts: {
    force?: boolean
    matchDirs?: string[]
    titleKeywords?: string[]
    allHistory?: boolean
  } = {}
): Promise<unknown> {
  if (importRunning) return { busy: true }
  const p = core.getProject(db, projectId)
  importRunning = true
  try {
    const summary = await importProjectConversations(
      db,
      { id: p.id, rootPath: p.rootPath },
      {
        force: opts.force,
        matchDirs: opts.matchDirs,
        titleKeywords: opts.titleKeywords,
        allHistory: opts.allHistory,
        scanCachePath: scanCachePath(),
        onProgress: (prog) => broadcastProgress({ ...prog, projectName: p.name })
      }
    )
    core.logAudit(db, {
      projectId,
      actorType: 'user',
      action: opts.force ? 'conversations.imported' : 'conversations.autoImported',
      targetType: 'project',
      targetId: projectId,
      details: summary as unknown as Record<string, unknown>
    })
    broadcastProgress({ phase: 'done', projectName: p.name })
    return summary
  } finally {
    importRunning = false
  }
}

export async function syncAllGlobal(
  db: Db,
  opts: { force?: boolean; limit?: number } = {}
): Promise<unknown> {
  if (importRunning) return { busy: true }
  importRunning = true
  try {
    const summary = await syncAllConversationsAsync(db, {
      force: opts.force,
      maxParsePerSync: opts.limit ?? 200,
      scanCachePath: scanCachePath(),
      onProgress: (prog) => broadcastProgress({ ...prog, projectName: '全部本地会话' })
    })
    core.logAudit(db, {
      actorType: 'user',
      action: 'conversations.globalSynced',
      targetType: 'conversations',
      details: summary as unknown as Record<string, unknown>
    })
    broadcastProgress({ phase: 'done', projectName: '全部本地会话' })
    return summary
  } finally {
    importRunning = false
  }
}

/** Startup hook: global incremental sync across all three agents (cheap scan-cache mode). */
export async function autoImportAll(getDb: () => Db): Promise<void> {
  if (importRunning) return
  importRunning = true
  try {
    const s = await syncAllConversationsAsync(getDb(), {
      force: false,
      maxParsePerSync: 100,
      scanCachePath: scanCachePath(),
      onProgress: (prog) => broadcastProgress({ ...prog, projectName: '全部本地会话' })
    })
    const n = s.imported + s.updated
    if (n > 0) {
      console.log(`[main] auto-import global: +${s.imported} new, ${s.updated} updated`)
      broadcastProgress({ phase: 'done', projectName: '全部本地会话' })
    }
  } catch (e) {
    console.warn('[main] global auto-import failed:', e)
  } finally {
    importRunning = false
  }
}

export function listRecent(
  db: Db,
  opts: {
    projectId?: string
    agentId?: string
    sinceDays?: number
    query?: string
    limit?: number
  } = {}
): unknown {
  return listRecentConversations(db, { ...opts, limit: opts.limit ?? 300 })
}

export function messagesOf(db: Db, conversationId: string): unknown {
  return listMessages(db, conversationId)
}

export function search(
  db: Db,
  q: { query: string; projectId?: string; agentId?: string; sinceDays?: number; limit?: number }
): unknown {
  return searchMessages(db, q)
}

export function assignProject(db: Db, conversationId: string, projectId: string): unknown {
  const row = assignConversationProject(db, conversationId, projectId)
  core.logAudit(db, {
    projectId: projectId === GLOBAL_PROJECT_ID ? undefined : projectId,
    actorType: 'user',
    action: 'conversations.assigned',
    targetType: 'conversation',
    targetId: row.id,
    details: { projectId }
  })
  return row
}

export async function buildResumePack(
  db: Db,
  opts: {
    conversationId: string
    projectId?: string
    maxMessages?: number
    includeTools?: boolean
    includeProjectContext?: boolean
  }
): Promise<unknown> {
  const conv = getConversation(db, opts.conversationId)
  const targetPid =
    opts.projectId && opts.projectId !== GLOBAL_PROJECT_ID
      ? opts.projectId
      : conv && conv.projectId !== GLOBAL_PROJECT_ID
        ? conv.projectId
        : undefined

  let gitSummary: GitSummaryInput | undefined
  if (targetPid) {
    try {
      const p = core.getProject(db, targetPid)
      gitSummary = (await filesMod.gitStatus(p.rootPath)) as GitSummaryInput
    } catch {
      /* optional git status */
    }
  }
  return buildResumeContextPack(db, { ...opts, gitSummary })
}

export function createHandoffFromConv(
  db: Db,
  opts: { conversationId: string; projectId: string; toAgent?: string }
): unknown {
  return createHandoffFromConversation(db, opts)
}
