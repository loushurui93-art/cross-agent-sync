/**
 * Full-text search over imported messages (guide §7.4, §11). Results carry
 * the snippet, project, agent, conversation title, time and source file.
 *
 * The FTS5 index uses the trigram tokenizer (CJK-friendly); queries shorter
 * than three characters fall back to a LIKE scan, which is fine at the
 * message volumes a single machine produces.
 */

import type { Db } from '@cross-agent-sync/database'
import { getProject, normalizePathForMatch } from '@cross-agent-sync/core'
import { GLOBAL_PROJECT_ID, appError } from '@cross-agent-sync/shared'

export interface SearchHit {
  snippet: string
  role: string
  timestamp: string | null
  conversationId: string
  conversationTitle: string | null
  externalId: string | null
  agentId: string
  projectId: string
  sourcePath: string | null
}

const JOINED_COLUMNS = `m.role, m.timestamp,
         c.id AS conversationId, c.title AS conversationTitle,
         c.external_id AS externalId, c.agent_id AS agentId,
         c.project_id AS projectId, c.source_path AS sourcePath`

export interface SearchFilters {
  projectId?: string
  agentId?: string
  /** only messages newer than this many days */
  sinceDays?: number
  limit?: number
}

function filterClauses(
  opts: SearchFilters,
  ftsTable: boolean
): { where: string; params: (string | number)[] } {
  const conds: string[] = []
  const params: (string | number)[] = []
  const prefix = ftsTable ? 'c.' : 'c.'
  if (opts.projectId) {
    conds.push(`${prefix}project_id = ?`)
    params.push(opts.projectId)
  }
  if (opts.agentId) {
    conds.push(`${prefix}agent_id = ?`)
    params.push(opts.agentId)
  }
  if (opts.sinceDays) {
    const since = new Date(Date.now() - opts.sinceDays * 86_400_000).toISOString()
    conds.push(ftsTable ? 'm.timestamp >= ?' : 'm.timestamp >= ?')
    params.push(since)
  }
  return { where: conds.length ? `WHERE ${conds.join(' AND ')}` : '', params }
}

export function searchMessages(db: Db, opts: { query: string } & SearchFilters): SearchHit[] {
  const limit = Math.min(opts.limit ?? 50, 200)
  const q = opts.query.trim()
  if (!q) return []

  if ([...q].length >= 3) {
    // trigram MATCH: phrase-quote to avoid user syntax errors
    const phrase = `"${q.replace(/"/g, '""')}"`
    const { where, params } = filterClauses(opts, true)
    return db.all<SearchHit>(
      `SELECT snippet(messages_fts, 0, '[', ']', '…', 16) AS snippet, ${JOINED_COLUMNS}
       FROM messages_fts f
       JOIN messages m ON m.rowid = f.rowid
       JOIN conversations c ON c.id = m.conversation_id
       ${where ? `${where} AND messages_fts MATCH ?` : 'WHERE messages_fts MATCH ?'}
       ORDER BY rank
       LIMIT ?`,
      [...params, phrase, limit]
    )
  }

  // short-query fallback: LIKE scan with a hand-built snippet
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
  const { where, params } = filterClauses(opts, false)
  const likeWhere = where
    ? `${where} AND m.content LIKE ? ESCAPE '\\'`
    : `WHERE m.content LIKE ? ESCAPE '\\'`
  const rows = db.all<SearchHit & { content: string | null }>(
    `SELECT m.content, ${JOINED_COLUMNS}
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     ${likeWhere}
     ORDER BY m.timestamp DESC
     LIMIT ?`,
    [...params, like, limit]
  )
  return rows.map(({ content, ...r }) => ({ ...r, snippet: makeSnippet(content, q) }))
}

function makeSnippet(content: string | null, q: string): string {
  if (!content) return ''
  const idx = content.indexOf(q)
  if (idx < 0) return content.slice(0, 60)
  const start = Math.max(0, idx - 20)
  return `${start > 0 ? '…' : ''}${content.slice(start, idx + q.length + 40)}…`
}

export interface ConversationRow {
  id: string
  projectId: string
  agentId: string
  externalId: string | null
  title: string | null
  sourcePath: string | null
  cwd: string | null
  startedAt: string | null
  updatedAt: string | null
  importedAt: string
  messageCount: number
}

const CONVERSATION_SELECT = `SELECT c.id, c.project_id AS "projectId", c.agent_id AS "agentId",
            c.external_id AS "externalId", c.title, c.source_path AS "sourcePath",
            c.cwd, c.started_at AS "startedAt", c.updated_at AS "updatedAt",
            c.imported_at AS "importedAt",
            (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS messageCount
     FROM conversations c`

export function listConversations(db: Db, projectId: string): ConversationRow[] {
  return db.all<ConversationRow>(
    `${CONVERSATION_SELECT} WHERE c.project_id = ? ORDER BY COALESCE(c.updated_at, c.started_at, c.imported_at) DESC`,
    [projectId]
  )
}

export interface RecentConversationsFilter {
  projectId?: string
  cwdPrefix?: string
  agentId?: string
  query?: string
  sinceDays?: number
  limit?: number
}

export function listRecentConversations(
  db: Db,
  opts: RecentConversationsFilter = {}
): ConversationRow[] {
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 500)
  const conds: string[] = []
  const params: (string | number)[] = []

  if (opts.projectId) {
    conds.push('c.project_id = ?')
    params.push(opts.projectId)
  }
  if (opts.agentId) {
    conds.push('c.agent_id = ?')
    params.push(opts.agentId)
  }
  if (opts.sinceDays) {
    const since = new Date(Date.now() - opts.sinceDays * 86_400_000).toISOString()
    conds.push('COALESCE(c.updated_at, c.started_at, c.imported_at) >= ?')
    params.push(since)
  }

  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
  // Fetch a broader set when filtering in JS by normalized cwd or query.
  const sqlLimit = opts.cwdPrefix || opts.query ? Math.max(limit * 10, 500) : limit
  const rows = db.all<ConversationRow>(
    `${CONVERSATION_SELECT} ${where} ORDER BY COALESCE(c.updated_at, c.started_at, c.imported_at) DESC LIMIT ?`,
    [...params, sqlLimit]
  )

  const normPrefix = opts.cwdPrefix ? normalizePathForMatch(opts.cwdPrefix) : ''
  const q = opts.query?.trim().toLowerCase() ?? ''

  return rows
    .filter((r) => {
      if (normPrefix) {
        const c = normalizePathForMatch(r.cwd ?? '')
        if (!c || (c !== normPrefix && !c.startsWith(`${normPrefix}/`))) return false
      }
      if (q) {
        const hay = `${r.title ?? ''}\n${r.cwd ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
    .slice(0, limit)
}

export function getConversation(db: Db, idOrExternalId: string): ConversationRow | null {
  return (
    db.get<ConversationRow>(
      `${CONVERSATION_SELECT} WHERE c.id = ? OR c.external_id = ? LIMIT 1`,
      [idOrExternalId, idOrExternalId]
    ) ?? null
  )
}

/** Re-assign a conversation between `__global__` and a managed project. */
export function assignConversationProject(
  db: Db,
  conversationId: string,
  projectId: string
): ConversationRow {
  const conv = getConversation(db, conversationId)
  if (!conv) {
    throw appError('INVALID_INPUT', `conversation ${conversationId} not found`)
  }
  if (projectId !== GLOBAL_PROJECT_ID) {
    getProject(db, projectId)
  }
  db.run('UPDATE conversations SET project_id = ? WHERE id = ?', [projectId, conv.id])
  return getConversation(db, conv.id)!
}

export interface MessageRow {
  id: string
  role: string
  content: string | null
  sequence: number
  timestamp: string | null
}

export function listMessages(db: Db, conversationId: string): MessageRow[] {
  return db.all<MessageRow>(
    `SELECT id, role, content, sequence, timestamp
     FROM messages WHERE conversation_id = ? ORDER BY sequence`,
    [conversationId]
  )
}

export interface MessageSliceOptions {
  mode?: 'tail' | 'head'
  limit?: number
  offset?: number
  includeTools?: boolean
  maxCharsPerMessage?: number
}

export interface SlicedMessage {
  id: string
  role: string
  content: string
  sequence: number
  timestamp: string | null
  truncated?: boolean
}

export interface MessageSliceResult {
  totalMessages: number
  returnedCount: number
  hasMoreBefore: boolean
  hasMoreAfter: boolean
  messages: SlicedMessage[]
}

function stripToolLines(content: string): string {
  const kept = content
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      if (/^\[tool\s+.+?\]/.test(t)) return false
      if (/^→\s/.test(t) || t === '→') return false
      return true
    })
    .join('\n')
    .trim()
  return kept || '[tool calls omitted; pass include_tools=true to inspect]'
}

export function listMessagesSlice(
  db: Db,
  conversationId: string,
  opts: MessageSliceOptions = {}
): MessageSliceResult {
  const mode = opts.mode ?? 'tail'
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100)
  const offset = Math.max(opts.offset ?? 0, 0)
  const includeTools = opts.includeTools === true
  const maxChars = Math.min(Math.max(opts.maxCharsPerMessage ?? 4000, 200), 20_000)

  const totalRow = db.get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?',
    [conversationId]
  )
  const totalMessages = totalRow?.n ?? 0

  const rawRows = db.all<MessageRow>(
    `SELECT id, role, content, sequence, timestamp
     FROM messages WHERE conversation_id = ?
     ORDER BY sequence ${mode === 'tail' ? 'DESC' : 'ASC'}
     LIMIT ? OFFSET ?`,
    [conversationId, limit, offset]
  )
  const ordered = mode === 'tail' ? [...rawRows].reverse() : rawRows

  const messages: SlicedMessage[] = ordered.map((m) => {
    let text = m.content ?? ''
    if (!includeTools && text) {
      text = stripToolLines(text)
    }
    let truncated = false
    if (text.length > maxChars) {
      const origLen = text.length
      text = `${text.slice(0, maxChars)}\n… [truncated, original length ${origLen} chars]`
      truncated = true
    }
    return truncated
      ? { id: m.id, role: m.role, content: text, sequence: m.sequence, timestamp: m.timestamp, truncated }
      : { id: m.id, role: m.role, content: text, sequence: m.sequence, timestamp: m.timestamp }
  })

  const hasMoreBefore =
    mode === 'tail' ? offset + rawRows.length < totalMessages : offset > 0
  const hasMoreAfter =
    mode === 'tail' ? offset > 0 : offset + rawRows.length < totalMessages

  return {
    totalMessages,
    returnedCount: messages.length,
    hasMoreBefore,
    hasMoreAfter,
    messages
  }
}
