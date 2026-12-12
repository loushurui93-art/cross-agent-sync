/**
 * Fast on-demand incremental sync from all local agent stores (ZCode, Codex,
 * Claude Code, Antigravity, DeepSeek Harness) for MCP tool calls. Only parses
 * sessions that are missing from the database or whose source timestamp is
 * newer than the indexed `updated_at`.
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
import { listAntigravitySessions, loadAntigravitySession } from './sources/antigravity'
import {
  listDeepSeekHarnessSessions,
  loadDeepSeekHarnessSession
} from './sources/deepseek-harness'

export interface LiveSyncOptions {
  zcodeHome?: string
  codexHome?: string
  claudeHome?: string
  antigravityHome?: string
  deepseekHarnessHome?: string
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

interface EnumeratedSources {
  zDbPath: string
  chome: string
  byAgent: Record<AgentId, SourceSummary[]>
  errors: number
}

function enumerateAllSources(
  opts: LiveSyncOptions,
  cache: ScanCache | undefined,
  logTag: string
): EnumeratedSources {
  const zhome = opts.zcodeHome ?? join(homedir(), '.zcode')
  const chome = opts.codexHome ?? join(homedir(), '.codex')
  const claudeHome = opts.claudeHome ?? join(homedir(), '.claude')
  const agyHome = opts.antigravityHome ?? join(homedir(), '.gemini', 'antigravity')
  const dshHome = opts.deepseekHarnessHome ?? (process.env.DSH_HOME || join(homedir(), '.dsh'))
  const zDbPath = join(zhome, 'cli', 'db', 'db.sqlite')

  let errors = 0
  const safeList = (agent: AgentId, fn: () => SourceSummary[]): SourceSummary[] => {
    try {
      return fn()
    } catch (e) {
      errors++
      console.error(`${logTag} ${agent} list failed:`, e)
      return []
    }
  }

  const byAgent: Record<AgentId, SourceSummary[]> = {
    zcode: safeList('zcode', () => listZcodeSessions(zDbPath)),
    codex: safeList('codex', () => listCodexThreads(join(chome, 'sessions'), undefined, cache)),
    'claude-code': safeList('claude-code', () => listClaudeSessions(claudeHome, undefined, cache)),
    antigravity: safeList('antigravity', () =>
      listAntigravitySessions(agyHome, undefined, cache)
    ),
    'deepseek-harness': safeList('deepseek-harness', () =>
      listDeepSeekHarnessSessions(dshHome, undefined, cache)
    )
  }

  if (opts.scanCachePath && cache) {
    const alive = new Set(
      [
        ...byAgent.codex,
        ...byAgent['claude-code'],
        ...byAgent.antigravity,
        ...byAgent['deepseek-harness']
      ].map((t) => t.sourcePath)
    )
    for (const p of Object.keys(cache)) {
      if (!alive.has(p)) delete cache[p]
    }
    saveScanCacheFile(opts.scanCachePath, cache)
  }

  return { zDbPath, chome, byAgent, errors }
}

function loadSourceItem(
  agentId: AgentId,
  summary: SourceSummary,
  zDbPath: string,
  cTitles: Map<string, string> | null
): NormalizedConversation {
  switch (agentId) {
    case 'zcode':
      return loadZcodeSession(zDbPath, summary.externalId)
    case 'codex':
      return loadCodexThread(summary.sourcePath, cTitles?.get(summary.externalId))
    case 'claude-code':
      return loadClaudeSession(summary.sourcePath)
    case 'antigravity':
      return loadAntigravitySession(summary.sourcePath, {
        externalId: summary.externalId,
        title: summary.title || undefined,
        cwd: summary.cwd || undefined
      })
    case 'deepseek-harness':
      return loadDeepSeekHarnessSession(summary.sourcePath, {
        title: summary.title || undefined,
        cwd: summary.cwd || undefined
      })
  }
}

/**
 * Chunked async global sync for the desktop UI: scans all supported agents
 * without requiring a project directory, yielding between parses so the
 * Electron main thread and renderer stay responsive.
 */
export async function syncAllConversationsAsync(
  db: Db,
  opts: AsyncGlobalSyncOptions = {}
): Promise<LiveSyncResult> {
  const maxParse = opts.maxParsePerSync ?? 200
  let cache: ScanCache | undefined
  if (opts.scanCachePath) {
    cache = loadScanCacheFile(opts.scanCachePath)
  }

  const enumerated = enumerateAllSources(opts, cache, '[conv] global-sync')
  let errors = enumerated.errors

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
  for (const agentId of Object.keys(enumerated.byAgent) as AgentId[]) {
    for (const s of enumerated.byAgent[agentId]) {
      const existingMs = existingMap.get(`${agentId}:${s.externalId}`)
      if (existingMs !== undefined && !opts.force && s.updatedAt <= existingMs + 1000) {
        skipped++
        continue
      }
      candidates.push({ agentId, summary: s })
    }
  }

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
      cTitles = codexRegistryTitles(join(enumerated.chome, 'state_5.sqlite'))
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
      const conv = loadSourceItem(item.agentId, item.summary, enumerated.zDbPath, cTitles)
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

  let cache: ScanCache | undefined
  if (opts.scanCachePath) {
    cache = loadScanCacheFile(opts.scanCachePath)
  }

  const enumerated = enumerateAllSources(opts, cache, '[cas-mcp] live-sync')
  let errors = enumerated.errors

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
  for (const agentId of Object.keys(enumerated.byAgent) as AgentId[]) {
    for (const s of enumerated.byAgent[agentId]) {
      const existingMs = existingMap.get(`${agentId}:${s.externalId}`)
      if (existingMs !== undefined && !opts.force && s.updatedAt <= existingMs + 1000) {
        skipped++
        continue
      }
      candidates.push({ agentId, summary: s })
    }
  }

  candidates.sort((a, b) => b.summary.updatedAt - a.summary.updatedAt)
  const todo = candidates.slice(0, maxParse)
  skipped += Math.max(0, candidates.length - todo.length)

  const needsCodexTitles = todo.some((c) => c.agentId === 'codex')
  let cTitles: Map<string, string> | null = null
  if (needsCodexTitles) {
    try {
      cTitles = codexRegistryTitles(join(enumerated.chome, 'state_5.sqlite'))
    } catch (e) {
      console.error('[cas-mcp] live-sync codex titles failed:', e)
      cTitles = new Map()
    }
  }

  let imported = 0
  let updated = 0

  for (const item of todo) {
    try {
      const conv = loadSourceItem(item.agentId, item.summary, enumerated.zDbPath, cTitles)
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
