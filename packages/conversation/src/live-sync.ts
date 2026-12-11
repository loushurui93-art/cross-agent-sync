/**
 * Fast on-demand incremental sync from all local agent stores (ZCode, Codex,
 * Claude Code) for MCP tool calls. Only parses sessions that are missing from
 * the database or whose source timestamp is newer than the indexed `updated_at`.
 *
 * IMPORTANT: Never write to stdout (`console.log`) here — STDIO MCP transport
 * owns stdout for JSON-RPC framing. Log warnings via `console.error` only.
 */

import type { Db } from '@cross-agent-sync/database'
import { resolveProjectByPath } from '@cross-agent-sync/core'
import { GLOBAL_PROJECT_ID } from '@cross-agent-sync/shared'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { importConversation, type AgentId } from './import'
import type { NormalizedConversation, SourceSummary } from './model'
import type { ImportProgress } from './project-import'
import { listZcodeSessions, loadZcodeSession } from './sources/zcode'
import {
  codexRegistryTitles,
  listCodexThreads,
  loadCodexThread,
  loadScanCacheFile,
  saveScanCacheFile,
  type ScanCache
} from './sources/codex'
import { listClaudeSessions, loadClaudeSession } from './sources/claude'

export interface LiveSyncOptions {
  zcodeHome?: string
  codexHome?: string
  claudeHome?: string
  scanCachePath?: string
  maxParsePerSync?: number
  minIntervalMs?: number
  force?: boolean
}

export interface LiveSyncResult {
  imported: number
  updated: number
  skipped: number
  throttled: boolean
  errors: number
}

export interface AsyncGlobalSyncOptions extends LiveSyncOptions {
  onProgress?: (p: ImportProgress) => void
}

const yieldToEventLoop = (): Promise<void> => new Promise((r) => setImmediate(r))

/**
 * Chunked async global sync for the desktop UI: scans all three agents
 * without requiring a project directory, yielding between parses so the
 * Electron main thread and renderer stay responsive.
 */
export async function syncAllConversationsAsync(
  db: Db,
  opts: AsyncGlobalSyncOptions = {}
): Promise<LiveSyncResult> {
  const maxParse = opts.maxParsePerSync ?? 200
  const zhome = opts.zcodeHome ?? join(homedir(), '.zcode')
  const chome = opts.codexHome ?? join(homedir(), '.codex')
  const claudeHome = opts.claudeHome ?? join(homedir(), '.claude')
  const zDbPath = join(zhome, 'cli', 'db', 'db.sqlite')

  let cache: ScanCache | undefined
  if (opts.scanCachePath) {
    cache = loadScanCacheFile(opts.scanCachePath)
  }

  let zAll: SourceSummary[] = []
  let cAll: SourceSummary[] = []
  let kAll: SourceSummary[] = []
  let errors = 0

  try {
    zAll = listZcodeSessions(zDbPath)
  } catch (e) {
    errors++
    console.error('[conv] global-sync zcode list failed:', e)
  }
  try {
    cAll = listCodexThreads(join(chome, 'sessions'), undefined, cache)
  } catch (e) {
    errors++
    console.error('[conv] global-sync codex list failed:', e)
  }
  try {
    kAll = listClaudeSessions(claudeHome, undefined, cache)
  } catch (e) {
    errors++
    console.error('[conv] global-sync claude list failed:', e)
  }

  if (opts.scanCachePath && cache) {
    const alive = new Set([...cAll, ...kAll].map((t) => t.sourcePath))
    for (const p of Object.keys(cache)) {
      if (!alive.has(p)) delete cache[p]
    }
    saveScanCacheFile(opts.scanCachePath, cache)
  }

  const existingRows = db.all<{
    agentId: string
    externalId: string | null
    updatedAt: string | null
    importedAt: string
  }>(
    'SELECT agent_id AS "agentId", external_id AS "externalId", updated_at AS "updatedAt", imported_at AS "importedAt" FROM conversations'
  )
  const existingMap = new Map<string, number>()
  for (const r of existingRows) {
    if (!r.externalId) continue
    const ts = Date.parse(r.updatedAt ?? r.importedAt) || 0
    existingMap.set(`${r.agentId}:${r.externalId}`, ts)
  }

  const candidates: Array<{ agentId: AgentId; summary: SourceSummary }> = []
  let skipped = 0
  const collect = (agentId: AgentId, list: SourceSummary[]): void => {
    for (const s of list) {
      const existingMs = existingMap.get(`${agentId}:${s.externalId}`)
      if (existingMs !== undefined && !opts.force && s.updatedAt <= existingMs + 1000) {
        skipped++
        continue
      }
      candidates.push({ agentId, summary: s })
    }
  }
  collect('zcode', zAll)
  collect('codex', cAll)
  collect('claude-code', kAll)

  candidates.sort((a, b) => b.summary.updatedAt - a.summary.updatedAt)
  const todo = candidates.slice(0, maxParse)
  skipped += Math.max(0, candidates.length - todo.length)

  opts.onProgress?.({
    agent: 'all',
    done: 0,
    total: todo.length,
    title: '全部本地会话'
  })

  const needsCodexTitles = todo.some((c) => c.agentId === 'codex')
  let cTitles: Map<string, string> | null = null
  if (needsCodexTitles) {
    try {
      cTitles = codexRegistryTitles(join(chome, 'state_5.sqlite'))
    } catch (e) {
      console.error('[conv] global-sync codex titles failed:', e)
      cTitles = new Map()
    }
  }

  let imported = 0
  let updated = 0
  let done = 0

  for (const item of todo) {
    await yieldToEventLoop()
    try {
      let conv: NormalizedConversation
      if (item.agentId === 'zcode') {
        conv = loadZcodeSession(zDbPath, item.summary.externalId)
      } else if (item.agentId === 'codex') {
        conv = loadCodexThread(item.summary.sourcePath, cTitles?.get(item.summary.externalId))
      } else {
        conv = loadClaudeSession(item.summary.sourcePath)
      }

      const cwd = conv.cwd || item.summary.cwd
      const matched = cwd ? resolveProjectByPath(db, cwd) : null
      const targetProjectId = matched?.id ?? GLOBAL_PROJECT_ID

      const outcome = importConversation(db, targetProjectId, item.agentId, conv)
      if (outcome.updated) updated++
      else if (outcome.imported) imported++
      else skipped++
    } catch (e) {
      errors++
      console.error(`[conv] global-sync ${item.agentId}:${item.summary.externalId} failed:`, e)
    }
    done++
    opts.onProgress?.({
      agent: item.agentId,
      done,
      total: todo.length,
      title: item.summary.title || item.summary.externalId
    })
  }

  lastSyncByDb.set(db, Date.now())
  return { imported, updated, skipped, throttled: false, errors }
}

const lastSyncByDb = new WeakMap<Db, number>()

export function syncRecentFromSources(db: Db, opts: LiveSyncOptions = {}): LiveSyncResult {
  const minIntervalMs = opts.minIntervalMs ?? 5000
  const maxParse = opts.maxParsePerSync ?? 25
  const now = Date.now()
  const prev = lastSyncByDb.get(db) ?? 0
  if (!opts.force && minIntervalMs > 0 && now - prev < minIntervalMs) {
    return { imported: 0, updated: 0, skipped: 0, throttled: true, errors: 0 }
  }

  const zhome = opts.zcodeHome ?? join(homedir(), '.zcode')
  const chome = opts.codexHome ?? join(homedir(), '.codex')
  const claudeHome = opts.claudeHome ?? join(homedir(), '.claude')
  const zDbPath = join(zhome, 'cli', 'db', 'db.sqlite')

  let cache: ScanCache | undefined
  if (opts.scanCachePath) {
    cache = loadScanCacheFile(opts.scanCachePath)
  }

  let zAll: SourceSummary[] = []
  let cAll: SourceSummary[] = []
  let kAll: SourceSummary[] = []
  let errors = 0

  try {
    zAll = listZcodeSessions(zDbPath)
  } catch (e) {
    errors++
    console.error('[cas-mcp] live-sync zcode list failed:', e)
  }
  try {
    cAll = listCodexThreads(join(chome, 'sessions'), undefined, cache)
  } catch (e) {
    errors++
    console.error('[cas-mcp] live-sync codex list failed:', e)
  }
  try {
    kAll = listClaudeSessions(claudeHome, undefined, cache)
  } catch (e) {
    errors++
    console.error('[cas-mcp] live-sync claude list failed:', e)
  }

  if (opts.scanCachePath && cache) {
    const alive = new Set([...cAll, ...kAll].map((t) => t.sourcePath))
    for (const p of Object.keys(cache)) {
      if (!alive.has(p)) delete cache[p]
    }
    saveScanCacheFile(opts.scanCachePath, cache)
  }

  const existingRows = db.all<{
    agentId: string
    externalId: string | null
    updatedAt: string | null
    importedAt: string
  }>(
    'SELECT agent_id AS "agentId", external_id AS "externalId", updated_at AS "updatedAt", imported_at AS "importedAt" FROM conversations'
  )
  const existingMap = new Map<string, number>()
  for (const r of existingRows) {
    if (!r.externalId) continue
    const ts = Date.parse(r.updatedAt ?? r.importedAt) || 0
    existingMap.set(`${r.agentId}:${r.externalId}`, ts)
  }

  interface Candidate {
    agentId: AgentId
    summary: SourceSummary
  }

  const candidates: Candidate[] = []
  let skipped = 0

  const collect = (agentId: AgentId, list: SourceSummary[]): void => {
    for (const s of list) {
      const existingMs = existingMap.get(`${agentId}:${s.externalId}`)
      if (existingMs !== undefined && !opts.force) {
        if (s.updatedAt <= existingMs + 1000) {
          skipped++
          continue
        }
      }
      candidates.push({ agentId, summary: s })
    }
  }

  collect('zcode', zAll)
  collect('codex', cAll)
  collect('claude-code', kAll)

  candidates.sort((a, b) => b.summary.updatedAt - a.summary.updatedAt)
  const todo = candidates.slice(0, maxParse)
  skipped += Math.max(0, candidates.length - todo.length)

  const needsCodexTitles = todo.some((c) => c.agentId === 'codex')
  let cTitles: Map<string, string> | null = null
  if (needsCodexTitles) {
    try {
      cTitles = codexRegistryTitles(join(chome, 'state_5.sqlite'))
    } catch (e) {
      console.error('[cas-mcp] live-sync codex titles failed:', e)
      cTitles = new Map()
    }
  }

  let imported = 0
  let updated = 0

  for (const item of todo) {
    try {
      let conv: NormalizedConversation
      if (item.agentId === 'zcode') {
        conv = loadZcodeSession(zDbPath, item.summary.externalId)
      } else if (item.agentId === 'codex') {
        conv = loadCodexThread(
          item.summary.sourcePath,
          cTitles?.get(item.summary.externalId)
        )
      } else {
        conv = loadClaudeSession(item.summary.sourcePath)
      }

      const cwd = conv.cwd || item.summary.cwd
      const matched = cwd ? resolveProjectByPath(db, cwd) : null
      const targetProjectId = matched?.id ?? GLOBAL_PROJECT_ID

      const outcome = importConversation(db, targetProjectId, item.agentId, conv)
      if (outcome.updated) updated++
      else if (outcome.imported) imported++
      else skipped++
    } catch (e) {
      errors++
      console.error(`[cas-mcp] live-sync ${item.agentId}:${item.summary.externalId} failed:`, e)
    }
  }

  lastSyncByDb.set(db, Date.now())
  return { imported, updated, skipped, throttled: false, errors }
}
