/**
 * Import pipeline (guide §11.3): normalize → dedupe (agent + external id,
 * guarded by source hash) → transactional write → FTS via triggers.
 * Failures never delete or touch the source files.
 */

import { createHash, randomUUID } from 'node:crypto'
import type { Db } from '@cross-agent-sync/database'
import { AGENT_KINDS, GLOBAL_PROJECT_ID, nowIso, type AgentKind } from '@cross-agent-sync/shared'
import { messagePlainText, PARSER_VERSION, type NormalizedConversation } from './model'

export const AGENT_IDS = AGENT_KINDS
export type AgentId = AgentKind

/** Seed the known agents (id = kind). */
export function ensureAgents(db: Db): void {
  const now = nowIso()
  const names: Record<AgentId, string> = {
    zcode: 'ZCode',
    codex: 'Codex',
    'claude-code': 'Claude Code',
    antigravity: 'Antigravity',
    'deepseek-harness': 'DeepSeek Harness'
  }
  for (const id of AGENT_IDS) {
    db.run(
      'INSERT INTO agents (id, type, display_name, enabled, created_at, updated_at) ' +
        'VALUES (?, ?, ?, 1, ?, ?) ON CONFLICT(id) DO NOTHING',
      [id, id, names[id], now, now]
    )
  }
}

export function sourceHash(conv: NormalizedConversation): string {
  return createHash('sha256')
    .update(conv.externalId)
    .update('\u0000')
    .update(String(conv.messages.length))
    .update('\u0000')
    .update(conv.messages.map(messagePlainText).join('\u0001'))
    .digest('hex')
}

export interface ImportOutcome {
  imported: boolean
  /** true when an existing conversation was replaced with fresher content */
  updated?: boolean
  conversationId?: string
  reason?: 'already-imported' | 'updated' | 'empty'
}

function updatedAtIso(conv: NormalizedConversation): string {
  let ms = conv.updatedAt ?? 0
  for (const m of conv.messages) {
    if (m.timestamp && m.timestamp > ms) ms = m.timestamp
  }
  if (!ms && conv.startedAt) ms = conv.startedAt
  return ms ? new Date(ms).toISOString() : nowIso()
}

export function importConversation(
  db: Db,
  projectId: string,
  agentId: AgentId,
  conv: NormalizedConversation
): ImportOutcome {
  ensureAgents(db)
  if (conv.messages.length === 0) return { imported: false, reason: 'empty' }

  const hash = sourceHash(conv)
  const updatedIso = updatedAtIso(conv)
  const existing = db.get<{
    id: string
    projectId: string
    sourceHash: string | null
    cwd: string | null
    updatedAt: string | null
  }>(
    'SELECT id, project_id AS "projectId", source_hash AS "sourceHash", cwd, updated_at AS "updatedAt" ' +
      'FROM conversations WHERE agent_id = ? AND external_id = ?',
    [agentId, conv.externalId]
  )
  const nextProjectId =
    existing && existing.projectId !== GLOBAL_PROJECT_ID ? existing.projectId : projectId

  if (existing) {
    if (existing.sourceHash === hash) {
      if (existing.projectId !== nextProjectId || (!existing.cwd && conv.cwd) || !existing.updatedAt) {
        db.run(
          'UPDATE conversations SET project_id = ?, cwd = COALESCE(?, cwd), updated_at = COALESCE(?, updated_at) WHERE id = ?',
          [nextProjectId, conv.cwd ?? null, updatedIso, existing.id]
        )
      }
      return { imported: false, reason: 'already-imported', conversationId: existing.id }
    }
    // source grew since the last import (sessions are append-only): replace
    replaceConversationRows(db, existing.id, nextProjectId, conv, hash, updatedIso)
    return { imported: true, updated: true, reason: 'updated', conversationId: existing.id }
  }

  const conversationId = randomUUID()
  db.transaction(() => {
    db.run(
      'INSERT INTO conversations (id, project_id, agent_id, external_id, title, source_path, cwd, started_at, updated_at, imported_at, source_hash) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        conversationId,
        projectId,
        agentId,
        conv.externalId,
        conv.title ?? null,
        conv.sourcePath,
        conv.cwd ?? null,
        conv.startedAt ? new Date(conv.startedAt).toISOString() : null,
        updatedIso,
        nowIso(),
        hash
      ]
    )
    insertMessages(db, conversationId, conv)
  })
  return { imported: true, conversationId }
}

function replaceConversationRows(
  db: Db,
  conversationId: string,
  projectId: string,
  conv: NormalizedConversation,
  hash: string,
  updatedIso: string
): void {
  db.transaction(() => {
    db.run('DELETE FROM messages WHERE conversation_id = ?', [conversationId])
    db.run(
      'UPDATE conversations SET project_id = ?, title = ?, cwd = COALESCE(?, cwd), source_hash = ?, imported_at = ?, started_at = ?, updated_at = ? WHERE id = ?',
      [
        projectId,
        conv.title ?? null,
        conv.cwd ?? null,
        hash,
        nowIso(),
        conv.startedAt ? new Date(conv.startedAt).toISOString() : null,
        updatedIso,
        conversationId
      ]
    )
    insertMessages(db, conversationId, conv)
  })
}

function insertMessages(db: Db, conversationId: string, conv: NormalizedConversation): void {
  for (const m of conv.messages) {
    const text = messagePlainText(m)
    db.run(
      'INSERT INTO messages (id, conversation_id, external_id, role, content, content_json, sequence, timestamp) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [
        randomUUID(),
        conversationId,
        m.externalId ?? null,
        m.role,
        text || null,
        m.parts ? JSON.stringify({ parts: m.parts, parser: PARSER_VERSION }) : null,
        m.sequence,
        m.timestamp ? new Date(m.timestamp).toISOString() : null
      ]
    )
  }
}

export interface ImportSummary {
  imported: number
  updated: number
  alreadyImported: number
  changedSkipped: number
  empty: number
}

export function importMany(
  db: Db,
  projectId: string,
  agentId: AgentId,
  convs: NormalizedConversation[]
): ImportSummary {
  const s: ImportSummary = {
    imported: 0,
    updated: 0,
    alreadyImported: 0,
    changedSkipped: 0,
    empty: 0
  }
  for (const c of convs) {
    const r = importConversation(db, projectId, agentId, c)
    if (r.updated) s.updated++
    else if (r.imported) s.imported++
    else if (r.reason === 'already-imported') s.alreadyImported++
    else s.empty++
  }
  return s
}
