import { Fragment, useState } from 'react'

type Block =
  | { type: 'code'; lang: string; code: string }
  | { type: 'tools'; lines: string[] }
  | { type: 'heading'; level: number; text: string }
  | { type: 'hr' }
  | { type: 'quote'; lines: string[] }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'paragraph'; lines: string[] }

function isToolLine(line: string): boolean {
  const t = line.trim()
  return /^\[tool\s+.+?\]/.test(t) || /^→\s/.test(t) || t === '→'
}

function isTableDivider(line: string): boolean {
  const t = line.trim()
  if (!t.includes('|')) return false
  const cells = splitTableRow(t)
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c))
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map((c) => c.trim())
}

function parseBlocks(content: string): Block[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const blocks: Block[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!trimmed) {
      i++
      continue
    }

    // Fenced code block
    const fence = trimmed.match(/^```([a-zA-Z0-9_+-]*)/)
    if (fence) {
      const lang = fence[1] ?? ''
      i++
      const codeLines: string[] = []
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++ // consume closing ```
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') })
      continue
    }

    // Consecutive tool-call / tool-output lines
    if (isToolLine(line)) {
      const toolLines: string[] = []
      while (i < lines.length && isToolLine(lines[i])) {
        toolLines.push(lines[i].trim())
        i++
      }
      blocks.push({ type: 'tools', lines: toolLines })
      continue
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: 'hr' })
      i++
      continue
    }

    // Heading (# .. ####)
    const heading = trimmed.match(/^(#{1,4})\s+(.+)$/)
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] })
      i++
      continue
    }

    // GFM table
    if (line.includes('|') && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
      const headers = splitTableRow(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        rows.push(splitTableRow(lines[i]))
        i++
      }
      blocks.push({ type: 'table', headers, rows })
      continue
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i++
      }
      blocks.push({ type: 'quote', lines: quoteLines })
      continue
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*+]\s+/, ''))
        i++
      }
      blocks.push({ type: 'ul', items })
      continue
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ''))
        i++
      }
      blocks.push({ type: 'ol', items })
      continue
    }

    // Plain paragraph (until blank line or block boundary)
    const para: string[] = []
    while (i < lines.length) {
      const cur = lines[i]
      const ct = cur.trim()
      if (!ct) break
      if (
        ct.startsWith('```') ||
        isToolLine(cur) ||
        /^#{1,4}\s+/.test(ct) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(ct) ||
        ct.startsWith('>') ||
        /^[-*+]\s+/.test(ct) ||
        /^\d+\.\s+/.test(ct) ||
        (cur.includes('|') && i + 1 < lines.length && isTableDivider(lines[i + 1]))
      ) {
        break
      }
      para.push(cur)
      i++
    }
    if (para.length > 0) {
      blocks.push({ type: 'paragraph', lines: para })
    } else {
      i++
    }
  }

  return blocks
}

const INLINE_RE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\s]+\))/g

function renderInline(text: string): React.ReactNode[] {
  const parts = text.split(INLINE_RE)
  return parts.map((part, idx) => {
    if (!part) return null
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return (
        <code
          key={idx}
          className="rounded bg-neutral-800/90 px-1.5 py-0.5 font-mono text-xs text-amber-200"
        >
          {part.slice(1, -1)}
        </code>
      )
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
      return (
        <strong key={idx} className="font-semibold text-neutral-100">
          {part.slice(2, -2)}
        </strong>
      )
    }
    if (part.startsWith('*') && part.endsWith('*') && part.length >= 2) {
      return (
        <em key={idx} className="italic text-neutral-200">
          {part.slice(1, -1)}
        </em>
      )
    }
    if (part.startsWith('~~') && part.endsWith('~~') && part.length >= 4) {
      return (
        <del key={idx} className="line-through text-neutral-500">
          {part.slice(2, -2)}
        </del>
      )
    }
    const link = part.match(/^\[([^\]\n]+)\]\(([^)\s]+)\)$/)
    if (link) {
      const label = link[1]
      const url = link[2]
      if (/^https?:\/\//i.test(url)) {
        return (
          <a
            key={idx}
            href={url}
            target="_blank"
            rel="noreferrer"
            className="text-blue-400 underline hover:text-blue-300"
          >
            {label}
          </a>
        )
      }
      return <span key={idx}>{part}</span>
    }
    return <Fragment key={idx}>{part}</Fragment>
  })
}

function CodeBlock({ lang, code }: { lang: string; code: string }): React.ReactElement {
  const [copied, setCopied] = useState(false)
  const copy = (): void => {
    void navigator.clipboard?.writeText(code)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }
  return (
    <div className="overflow-hidden rounded border border-neutral-800 bg-neutral-950/90">
      <div className="flex items-center justify-between border-b border-neutral-800/80 bg-neutral-900/70 px-3 py-1 text-[11px] text-neutral-400">
        <span className="font-mono">{lang || 'code'}</span>
        <button
          type="button"
          onClick={copy}
          className="rounded px-1.5 py-0.5 text-[11px] text-neutral-400 hover:bg-neutral-800 hover:text-neutral-200"
        >
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed text-neutral-200">
        <code>{code}</code>
      </pre>
    </div>
  )
}

function ToolGroup({
  lines,
  defaultExpanded
}: {
  lines: string[]
  defaultExpanded: boolean
}): React.ReactElement {
  const [open, setOpen] = useState(defaultExpanded)
  return (
    <div className="rounded border border-neutral-800/80 bg-neutral-900/50 text-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between px-2.5 py-1.5 text-left text-neutral-400 hover:text-neutral-200"
      >
        <span className="truncate font-mono">
          🔧 工具调用（{lines.length} 条）
          {!open && lines[0] ? ` · ${lines[0].slice(0, 70)}` : ''}
        </span>
        <span className="ml-2 shrink-0 text-[11px] text-neutral-500">
          {open ? '收起 ▾' : '展开 ▸'}
        </span>
      </button>
      {open && (
        <div className="space-y-1 border-t border-neutral-800/80 px-2.5 py-2 font-mono text-[11px] text-neutral-400">
          {lines.map((l, i) => (
            <div key={i} className="whitespace-pre-wrap break-all">
              {l}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export default function MarkdownView({
  content,
  defaultToolsExpanded = false
}: {
  content: string
  defaultToolsExpanded?: boolean
}): React.ReactElement {
  const blocks = parseBlocks(content)
  return (
    <div className="space-y-2 text-sm leading-relaxed text-neutral-200">
      {blocks.map((b, i) => {
        switch (b.type) {
          case 'code':
            return <CodeBlock key={i} lang={b.lang} code={b.code} />
          case 'tools':
            return (
              <ToolGroup
                key={`${i}-${String(defaultToolsExpanded)}`}
                lines={b.lines}
                defaultExpanded={defaultToolsExpanded}
              />
            )
          case 'hr':
            return <hr key={i} className="border-neutral-800" />
          case 'heading': {
            const cls =
              b.level === 1
                ? 'text-base font-bold text-neutral-100'
                : b.level === 2
                  ? 'text-sm font-semibold text-neutral-100'
                  : 'text-sm font-medium text-neutral-200'
            return (
              <div key={i} className={cls}>
                {renderInline(b.text)}
              </div>
            )
          }
          case 'quote':
            return (
              <blockquote key={i} className="border-l-2 border-neutral-700 pl-3 text-neutral-400">
                {b.lines.map((l, j) => (
                  <p key={j} className="whitespace-pre-wrap break-words">
                    {renderInline(l)}
                  </p>
                ))}
              </blockquote>
            )
          case 'ul':
            return (
              <ul key={i} className="list-disc space-y-1 pl-5">
                {b.items.map((item, j) => (
                  <li key={j} className="break-words">
                    {renderInline(item)}
                  </li>
                ))}
              </ul>
            )
          case 'ol':
            return (
              <ol key={i} className="list-decimal space-y-1 pl-5">
                {b.items.map((item, j) => (
                  <li key={j} className="break-words">
                    {renderInline(item)}
                  </li>
                ))}
              </ol>
            )
          case 'table':
            return (
              <div key={i} className="overflow-x-auto rounded border border-neutral-800">
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="bg-neutral-900 text-neutral-300">
                    <tr>
                      {b.headers.map((h, j) => (
                        <th key={j} className="border-b border-neutral-800 px-3 py-1.5 font-medium">
                          {renderInline(h)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((row, r) => (
                      <tr key={r} className="border-b border-neutral-800/60 last:border-b-0">
                        {b.headers.map((_, c) => (
                          <td key={c} className="px-3 py-1.5 text-neutral-300">
                            {renderInline(row[c] ?? '')}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          case 'paragraph':
            return (
              <p key={i} className="whitespace-pre-wrap break-words">
                {b.lines.map((l, j) => (
                  <Fragment key={j}>
                    {j > 0 && '\n'}
                    {renderInline(l)}
                  </Fragment>
                ))}
              </p>
            )
        }
      })}
    </div>
  )
}
