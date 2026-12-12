/**
 * Antigravity conversation source — reads `~/.gemini/antigravity/`
 * strictly read-only:
 * - Index metadata from `conversation_summaries.db` (`conversation_summaries` table;
 *   explicit columns only — never `SELECT *` from `conversations_fts` whose
 *   nanosecond timestamps exceed `Number.MAX_SAFE_INTEGER`).
 * - Full transcript lines from `brain/<id>/.system_generated/logs/transcript_full.jsonl`
 *   (falling back to `transcript.jsonl`).
 * - Subagent conversations (`parent_conversation_id` non-empty, `nesting_depth > 0`,
 *   or starting directly with `SYSTEM_MESSAGE`) are skipped.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import type { NormalizedConversation, NormalizedMessage, NormalizedPart, SourceSummary } from '../model'
import { makeTitle, normalizePath, type ScanCache } from './codex'

interface SummaryMeta {
  title: string
  cwd: string
  updatedAt: number
  isSubagent: boolean
}

interface AgyLine {
  source?: string
  type?: string
  created_at?: string
  content?: string
  tool_calls?: Array<{ name?: string; args?: unknown }>
}

function decodeWorkspaceUri(rawUris: string): string {
  try {
    const arr = JSON.parse(rawUris) as unknown
    if (!Array.isArray(arr)) return ''
    for (const item of arr) {
      if (typeof item !== 'string' || !item.startsWith('file://')) continue
      try {
        return fileURLToPath(item)
      } catch {
        continue
      }
    }
  } catch {
    /* ignore malformed JSON */
  }
  return ''
}

function parseIsoMs(raw: string): number {
  if (!raw) return 0
  const normalized = raw.includes(' ') && !raw.includes('T') ? raw.replace(' ', 'T') : raw
  return Date.parse(normalized) || 0
}

function readSummariesMeta(dbPath: string): Map<string, SummaryMeta> {
  const map = new Map<string, SummaryMeta>()
  if (!existsSync(dbPath)) return map
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const rows = db
      .prepare(
        'SELECT conversation_id, title, workspace_uris, last_modified_time, parent_conversation_id, nesting_depth FROM conversation_summaries'
      )
      .all() as Array<Record<string, unknown>>
    for (const r of rows) {
      const id = String(r.conversation_id ?? '')
      if (!id) continue
      const parent = String(r.parent_conversation_id ?? '').trim()
      const depth = Number(r.nesting_depth ?? 0)
      map.set(id, {
        title: String(r.title ?? '').trim(),
        cwd: decodeWorkspaceUri(String(r.workspace_uris ?? '')),
        updatedAt: parseIsoMs(String(r.last_modified_time ?? '')),
        isSubagent: Boolean(parent) || depth > 0
      })
    }
  } catch {
    /* summaries db missing or locked: continue with filesystem-only discovery */
  } finally {
    try {
      db?.close()
    } catch {
      /* ignore */
    }
  }
  return map
}

function firstLineType(transcriptPath: string): string {
  try {
    const buf = readFileSync(transcriptPath)
    const head = new TextDecoder().decode(buf.subarray(0, 16_384))
    const firstLine = head.split(/\r?\n/).find((l) => l.trim().length > 0)
    if (!firstLine) return ''
    const parsed = JSON.parse(firstLine) as { type?: string }
    return String(parsed.type ?? '')
  } catch {
    return ''
  }
}

export function listAntigravitySessions(
  agyHome: string,
  cwd?: string,
  cache?: ScanCache
): SourceSummary[] {
  const brainDir = join(agyHome, 'brain')
  if (!existsSync(brainDir)) return []

  const metaMap = readSummariesMeta(join(agyHome, 'conversation_summaries.db'))
  const out: SourceSummary[] = []
  const wantCwd = cwd ? normalizePath(cwd) : ''

  for (const entry of readdirSync(brainDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const cid = entry.name
    const meta = metaMap.get(cid)
    if (meta?.isSubagent) continue

    const logsDir = join(brainDir, cid, '.system_generated', 'logs')
    const fullPath = join(logsDir, 'transcript_full.jsonl')
    const compactPath = join(logsDir, 'transcript.jsonl')
    const transcriptPath = existsSync(fullPath)
      ? fullPath
      : existsSync(compactPath)
        ? compactPath
        : ''
    if (!transcriptPath) continue

    let stMtime = 0
    let stSize = 0
    try {
      const st = statSync(transcriptPath)
      stMtime = st.mtimeMs
      stSize = st.size
    } catch {
      continue
    }

    let resolvedCwd = meta?.cwd ?? ''
    const hit = cache?.[transcriptPath]
    if (!meta && !(hit && hit.mtimeMs === stMtime && hit.size === stSize)) {
      if (firstLineType(transcriptPath) === 'SYSTEM_MESSAGE') continue
    } else if (!resolvedCwd && hit && hit.mtimeMs === stMtime && hit.size === stSize) {
      resolvedCwd = hit.cwd
    }

    if (cache) {
      cache[transcriptPath] = { mtimeMs: stMtime, size: stSize, cwd: resolvedCwd }
    }

    if (wantCwd && (!resolvedCwd || normalizePath(resolvedCwd) !== wantCwd)) continue

    out.push({
      externalId: cid,
      title: meta?.title ?? '',
      sourcePath: transcriptPath,
      cwd: resolvedCwd,
      updatedAt: Math.max(meta?.updatedAt ?? 0, stMtime)
    })
  }

  out.sort((a, b) => b.updatedAt - a.updatedAt)
  return out
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

export function cleanAntigravityUserText(raw: string): string {
  const m = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i)
  if (m) return m[1].trim()
  let t = raw
  for (const tag of ['ADDITIONAL_METADATA', 'USER_SETTINGS_CHANGE', 'CONTEXT_SUMMARY', 'SYSTEM_MESSAGE']) {
    t = t.replace(new RegExp(`<${tag}>[\\s\\S]*?<\\/${tag}>`, 'gi'), '')
  }
  return t.trim()
}

function cleanGenericToolOutput(raw: string): string {
  const lines = raw.split(/\r?\n/)
  let i = 0
  while (i < lines.length && /^(?:Created At|Completed At):/i.test(lines[i].trim())) {
    i++
  }
  return oneLine(lines.slice(i).join(' '))
}

function cidFromTranscriptPath(transcriptPath: string): string {
  const m = transcriptPath.match(/[/\\]brain[/\\]([^/\\]+)[/\\]\.system_generated[/\\]logs[/\\]/i)
  return m?.[1] ?? transcriptPath
}

export function loadAntigravitySession(
  transcriptPath: string,
  meta?: { externalId?: string; title?: string; cwd?: string }
): NormalizedConversation {
  const text = readFileSync(transcriptPath, 'utf8')
  const messages: NormalizedMessage[] = []
  let startedAt = 0
  let updatedAt = 0

  let buf: NormalizedPart[] = []
  let bufTs = 0
  const flushAssistant = (): void => {
    if (buf.length === 0) return
    messages.push({ role: 'assistant', parts: buf, timestamp: bufTs, sequence: messages.length })
    buf = []
    bufTs = 0
  }

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let obj: AgyLine
    try {
      obj = JSON.parse(line) as AgyLine
    } catch {
      continue
    }
    const ts = obj.created_at ? Date.parse(obj.created_at) || 0 : 0
    if (ts && !startedAt) startedAt = ts
    if (ts > updatedAt) updatedAt = ts

    if (obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT') {
      const cleaned = cleanAntigravityUserText(String(obj.content ?? ''))
      if (!cleaned) continue
      flushAssistant()
      messages.push({
        role: 'user',
        parts: [{ type: 'text', text: cleaned }],
        timestamp: ts,
        sequence: messages.length
      })
      continue
    }

    if (obj.type === 'PLANNER_RESPONSE' && obj.source === 'MODEL') {
      const replyText = typeof obj.content === 'string' ? obj.content.trim() : ''
      if (replyText) {
        if (buf.some((p) => p.type === 'text')) flushAssistant()
        bufTs = bufTs || ts
        buf.push({ type: 'text', text: replyText })
      }
      if (Array.isArray(obj.tool_calls)) {
        for (const tc of obj.tool_calls) {
          const name = String(tc?.name ?? 'tool')
          const argsStr = oneLine(JSON.stringify(tc?.args ?? {})).slice(0, 200)
          bufTs = bufTs || ts
          buf.push({
            type: 'tool-call',
            toolName: name,
            text: `[tool ${name}] ${argsStr}`
          })
        }
      }
      continue
    }

    if (obj.type === 'GENERIC' && obj.source === 'MODEL') {
      const cleaned = cleanGenericToolOutput(String(obj.content ?? ''))
      if (!cleaned) continue
      bufTs = bufTs || ts
      buf.push({
        type: 'tool-result',
        text: `→ ${cleaned.slice(0, 400)}`
      })
    }
  }
  flushAssistant()

  let mtime = 0
  try {
    mtime = statSync(transcriptPath).mtimeMs
  } catch {
    /* ignore */
  }
  const firstUser =
    messages.find((m) => m.role === 'user')?.parts?.find((p) => p.type === 'text')?.text ?? ''

  return {
    externalId: meta?.externalId || cidFromTranscriptPath(transcriptPath),
    title: makeTitle(meta?.title || firstUser),
    sourcePath: transcriptPath,
    cwd: meta?.cwd || undefined,
    startedAt,
    updatedAt: updatedAt || mtime,
    messages
  }
}
