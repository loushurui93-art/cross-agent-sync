/**
 * DeepSeek Harness (`dsh`) conversation source — reads `~/.dsh/sessions/`
 * and optional `~/.dsh/storages/session_projcache.json` strictly read-only.
 *
 * Verified facts (`@deepseek-ai/dsh-session-persistence-jsonl` on this machine):
 * - Logs live under `~/.dsh/sessions/<encoded-cwd>/<session-id>/session(.vN)?.jsonl(.zstd)?`
 *   using concatenated independent RFC 8878 Zstandard frames (so streaming
 *   `createZstdDecompress()` stops after frame 0 — each frame must be scanned
 *   and decompressed individually).
 * - Header event (`type: 'session'`) carries `id`, `cwd`, `delegationDepth`,
 *   `createdAt`. Subagent sessions (`delegationDepth > 0`) are skipped.
 * - Real user prompts are `type: 'user/message'` with `data.source.kind === 'user'`.
 * - Assistant text comes from `type: 'assistant/message'` (`type: 'text'` blocks;
 *   `reasoning` and inline `tool-call` summary blocks are excluded in favor of
 *   the structured `tool/call` and `tool/result` events).
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { decompress as fzstdDecompress } from 'fzstd'
import type { NormalizedConversation, NormalizedMessage, NormalizedPart, SourceSummary } from '../model'
import { makeTitle, normalizePath, type ScanCache } from './codex'

const ZSTD_MAGIC = 0xfd2fb528
const SKIPPABLE_MIN = 0x184d2a50
const SKIPPABLE_MAX = 0x184d2a5f

export interface ZstdFrameRange {
  start: number
  end: number
}

/**
 * Scan concatenated RFC 8878 Zstandard frames without decompressing payload
 * blocks. Stops gracefully when encountering a torn/incomplete final frame.
 */
export function scanZstdFrames(
  buf: Buffer,
  maxFrames = Number.POSITIVE_INFINITY
): ZstdFrameRange[] {
  const frames: ZstdFrameRange[] = []
  let off = 0
  while (off + 4 <= buf.length && frames.length < maxFrames) {
    const start = off
    const magic = buf.readUInt32LE(off)
    off += 4
    if (magic >= SKIPPABLE_MIN && magic <= SKIPPABLE_MAX) {
      if (off + 4 > buf.length) break
      const size = buf.readUInt32LE(off)
      if (off + 4 + size > buf.length) break
      off += 4 + size
      continue
    }
    if (magic !== ZSTD_MAGIC || off >= buf.length) break

    const fhd = buf[off++]
    if ((fhd & 0x18) !== 0) break // reserved bits must be zero
    const singleSegment = (fhd & 0x20) !== 0
    const hasChecksum = (fhd & 0x04) !== 0
    const dictFlag = fhd & 0x03
    const fcsFlag = (fhd >> 6) & 0x03

    if (!singleSegment) off += 1
    const dictBytes = dictFlag === 0 ? 0 : dictFlag === 1 ? 1 : dictFlag === 2 ? 2 : 4
    const fcsBytes =
      fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8
    off += dictBytes + fcsBytes
    if (off > buf.length) break

    let ok = true
    while (true) {
      if (off + 3 > buf.length) {
        ok = false
        break
      }
      const h = buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16)
      off += 3
      const last = (h & 1) !== 0
      const bt = (h >> 1) & 3
      const bs = h >> 3
      if (bt === 3) {
        ok = false
        break
      }
      // RLE block payload is 1 byte; Raw/Compressed blocks use `blockSize` bytes
      off += bt === 1 ? 1 : bs
      if (off > buf.length) {
        ok = false
        break
      }
      if (last) break
    }
    if (!ok) break

    if (hasChecksum) {
      off += 4
      if (off > buf.length) break
    }
    frames.push({ start, end: off })
  }
  return frames
}

function decompressZstdSlice(slice: Buffer): Buffer {
  const nodeZstd = (zlib as unknown as { zstdDecompressSync?: (input: Uint8Array) => Buffer })
    .zstdDecompressSync
  if (typeof nodeZstd === 'function') {
    return nodeZstd(slice)
  }
  return Buffer.from(fzstdDecompress(new Uint8Array(slice)))
}

export function readDshLogText(abs: string, maxFrames = Number.POSITIVE_INFINITY): string {
  const bytes = readFileSync(abs)
  if (!abs.endsWith('.zstd')) {
    const slice =
      maxFrames === 1 && bytes.length > 65_536 ? bytes.subarray(0, 65_536) : bytes
    return slice.toString('utf8')
  }
  const frames = scanZstdFrames(bytes, maxFrames)
  if (frames.length === 0) return ''
  const parts: Buffer[] = []
  for (const frame of frames) {
    try {
      parts.push(decompressZstdSlice(bytes.subarray(frame.start, frame.end)))
    } catch {
      break
    }
  }
  return Buffer.concat(parts).toString('utf8')
}

interface ProjCacheMeta {
  title: string
  cwd: string
  lastPromptAt: number
}

function readProjCache(dshHome: string): Map<string, ProjCacheMeta> {
  const map = new Map<string, ProjCacheMeta>()
  const p = join(dshHome, 'storages', 'session_projcache.json')
  if (!existsSync(p)) return map
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as {
      tables?: {
        sessions?: Record<
          string,
          {
            identity?: { cwd?: string }
            rows?: {
              title?: { val?: string | null }
              sessionListMetadata?: { val?: { lastPromptAt?: number } }
            }
          }
        >
      }
    }
    const sessions = parsed?.tables?.sessions ?? {}
    for (const [id, entry] of Object.entries(sessions)) {
      map.set(id, {
        title: String(entry.rows?.title?.val ?? '').trim(),
        cwd: String(entry.identity?.cwd ?? '').trim(),
        lastPromptAt: Number(entry.rows?.sessionListMetadata?.val?.lastPromptAt ?? 0) || 0
      })
    }
  } catch {
    /* ignore missing or unreadable projcache */
  }
  return map
}

function pickHighestGenerationFile(sessionDir: string): string | null {
  let bestPath: string | null = null
  let bestVer = -1
  let bestMtime = -1

  for (const entry of readdirSync(sessionDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const m = entry.name.match(/^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/)
    if (!m) continue
    const ver = m[1] ? Number(m[1]) : 0
    const abs = join(sessionDir, entry.name)
    let mtime = 0
    try {
      mtime = statSync(abs).mtimeMs
    } catch {
      continue
    }
    if (ver > bestVer || (ver === bestVer && mtime > bestMtime)) {
      bestVer = ver
      bestMtime = mtime
      bestPath = abs
    }
  }
  return bestPath
}

interface SessionHeader {
  id: string
  cwd: string
  delegationDepth: number
  createdAt: number
}

function readDshHeader(abs: string): SessionHeader | null {
  try {
    const text = readDshLogText(abs, 1)
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      const obj = JSON.parse(line) as {
        type?: string
        id?: string
        cwd?: string
        delegationDepth?: number
        createdAt?: number
      }
      if (obj.type === 'session') {
        return {
          id: String(obj.id ?? ''),
          cwd: String(obj.cwd ?? ''),
          delegationDepth: Number(obj.delegationDepth ?? 0) || 0,
          createdAt: Number(obj.createdAt ?? 0) || 0
        }
      }
    }
  } catch {
    /* ignore corrupt frame */
  }
  return null
}

export function listDeepSeekHarnessSessions(
  dshHome: string,
  cwd?: string,
  cache?: ScanCache
): SourceSummary[] {
  const sessionsRoot = join(dshHome, 'sessions')
  if (!existsSync(sessionsRoot)) return []

  const projCache = readProjCache(dshHome)
  const wantCwd = cwd ? normalizePath(cwd) : ''
  const out: SourceSummary[] = []

  for (const cwdDir of readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!cwdDir.isDirectory()) continue
    const cwdPath = join(sessionsRoot, cwdDir.name)
    for (const sDir of readdirSync(cwdPath, { withFileTypes: true })) {
      if (!sDir.isDirectory()) continue
      const best = pickHighestGenerationFile(join(cwdPath, sDir.name))
      if (!best) continue

      let stMtime = 0
      let stSize = 0
      try {
        const st = statSync(best)
        stMtime = st.mtimeMs
        stSize = st.size
      } catch {
        continue
      }

      const cachedProj = projCache.get(sDir.name)
      let sessionId = sDir.name
      let resolvedCwd = cachedProj?.cwd ?? ''

      const hit = cache?.[best]
      if (hit && hit.mtimeMs === stMtime && hit.size === stSize) {
        if (!resolvedCwd) resolvedCwd = hit.cwd
      } else {
        const header = readDshHeader(best)
        if (!header) continue
        if (header.delegationDepth > 0) continue
        if (header.id) sessionId = header.id
        if (!resolvedCwd) resolvedCwd = header.cwd
        if (cache) {
          cache[best] = { mtimeMs: stMtime, size: stSize, cwd: resolvedCwd }
        }
      }

      const finalMeta = projCache.get(sessionId) ?? cachedProj
      const updatedAt = Math.max(stMtime, finalMeta?.lastPromptAt ?? 0)

      if (wantCwd && (!resolvedCwd || normalizePath(resolvedCwd) !== wantCwd)) continue

      out.push({
        externalId: sessionId,
        title: finalMeta?.title ?? '',
        sourcePath: best,
        cwd: resolvedCwd,
        updatedAt
      })
    }
  }

  out.sort((a, b) => b.updatedAt - a.updatedAt)
  return out
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

function extractTextBlocks(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return (content as Array<{ type?: string; text?: string }>)
    .filter((b) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim())
    .map((b) => b.text!.trim())
    .join('\n')
}

export function loadDeepSeekHarnessSession(
  abs: string,
  meta?: { title?: string; cwd?: string }
): NormalizedConversation {
  const text = readDshLogText(abs)
  const messages: NormalizedMessage[] = []
  let externalId = ''
  let cwd = meta?.cwd ?? ''
  let title = ''
  let startedAt = 0
  let updatedAt = 0
  let isSubagent = false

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
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }

    const type = String(obj.type ?? '')
    const ts = Number(obj.time ?? obj.createdAt ?? 0) || 0
    if (ts > updatedAt) updatedAt = ts

    if (type === 'session') {
      if (obj.id) externalId = String(obj.id)
      if (!cwd && obj.cwd) cwd = String(obj.cwd)
      if (Number(obj.createdAt ?? 0) > 0) startedAt = Number(obj.createdAt)
      if (Number(obj.delegationDepth ?? 0) > 0) {
        isSubagent = true
        break
      }
      continue
    }

    const data = obj.data as Record<string, unknown> | undefined
    if (!data) continue

    if (type === 'session/title') {
      const t = String(data.title ?? '').trim()
      if (t) title = t
      continue
    }

    if (type === 'user/message') {
      const source = data.source as Record<string, unknown> | undefined
      if (source?.kind !== 'user') continue
      const userText = extractTextBlocks(data.content)
      if (!userText) continue
      flushAssistant()
      messages.push({
        role: 'user',
        parts: [{ type: 'text', text: userText }],
        timestamp: ts,
        sequence: messages.length
      })
      continue
    }

    if (type === 'assistant/message') {
      const msg = data.message as Record<string, unknown> | undefined
      const assistantText = extractTextBlocks(msg?.content)
      if (!assistantText) continue
      if (buf.some((p) => p.type === 'text')) flushAssistant()
      bufTs = bufTs || ts
      buf.push({ type: 'text', text: assistantText })
      continue
    }

    if (type === 'tool/call') {
      const name = String(data.name ?? 'tool')
      const args = oneLine(
        typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {})
      ).slice(0, 200)
      bufTs = bufTs || ts
      buf.push({
        type: 'tool-call',
        toolName: name,
        text: `[tool ${name}] ${args}`
      })
      continue
    }

    if (type === 'tool/result') {
      const msg = data.message as Record<string, unknown> | undefined
      const resText = oneLine(extractTextBlocks(msg?.content))
      if (!resText) continue
      bufTs = bufTs || ts
      buf.push({
        type: 'tool-result',
        text: `→ ${resText.slice(0, 400)}`
      })
    }
  }
  flushAssistant()

  let mtime = 0
  try {
    mtime = statSync(abs).mtimeMs
  } catch {
    /* ignore */
  }
  const fallbackId = abs.split(/[\\/]/).slice(-2, -1)[0] || abs
  const firstUser =
    messages.find((m) => m.role === 'user')?.parts?.find((p) => p.type === 'text')?.text ?? ''

  return {
    externalId: externalId || fallbackId,
    title: makeTitle(title || meta?.title || firstUser),
    sourcePath: abs,
    cwd: cwd || undefined,
    startedAt,
    updatedAt: updatedAt || mtime,
    messages: isSubagent ? [] : messages
  }
}
