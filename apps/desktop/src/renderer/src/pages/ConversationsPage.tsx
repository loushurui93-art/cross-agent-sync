import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ProjectRow } from '@cross-agent-sync/core'
import { GLOBAL_PROJECT_ID } from '@cross-agent-sync/shared'
import {
  api,
  ApiError,
  type ConvProgress,
  type ConversationRow,
  type MessageRow,
  type ResumePackResult,
  type SearchHit
} from '../lib/api'
import MarkdownView from '../components/MarkdownView'

function agentBadgeClass(agentId: string): string {
  switch (agentId) {
    case 'zcode':
      return 'bg-emerald-950/80 text-emerald-300 border-emerald-800/60'
    case 'codex':
      return 'bg-sky-950/80 text-sky-300 border-sky-800/60'
    case 'claude-code':
      return 'bg-violet-950/80 text-violet-300 border-violet-800/60'
    case 'antigravity':
      return 'bg-amber-950/80 text-amber-300 border-amber-800/60'
    case 'deepseek-harness':
      return 'bg-cyan-950/80 text-cyan-300 border-cyan-800/60'
    default:
      return 'bg-neutral-800 text-neutral-300 border-neutral-700'
  }
}

export default function ConversationsPage({
  active,
  projects
}: {
  active: ProjectRow | null
  projects: ProjectRow[]
}): React.ReactElement {
  const [scope, setScope] = useState<'global' | 'project'>(() => (active ? 'project' : 'global'))
  const [rows, setRows] = useState<ConversationRow[]>([])
  const [busy, setBusy] = useState(false)
  const [summary, setSummary] = useState<string | null>(null)
  const [open, setOpen] = useState<{ conv: ConversationRow; messages: MessageRow[] } | null>(null)
  const [expandTools, setExpandTools] = useState(false)
  const [resumePack, setResumePack] = useState<ResumePackResult | null>(null)
  const [packIncludeTools, setPackIncludeTools] = useState(false)
  const [query, setQuery] = useState('')
  const [agentFilter, setAgentFilter] = useState('all')
  const [sinceDays, setSinceDays] = useState<number | null>(null)
  const [hits, setHits] = useState<SearchHit[] | null>(null)
  const [progress, setProgress] = useState<ConvProgress | null>(null)
  const [extraDirs, setExtraDirs] = useState('')
  const [keywords, setKeywords] = useState('')
  const [allHistory, setAllHistory] = useState(false)
  const [showAdvanced, setShowAdvanced] = useState(false)

  const effectiveScope: 'global' | 'project' = active && scope === 'project' ? 'project' : 'global'

  const projectNames = useMemo(() => {
    const m = new Map<string, string>()
    for (const p of projects) m.set(p.id, p.name)
    return m
  }, [projects])

  const refresh = useCallback(async (): Promise<void> => {
    const list =
      effectiveScope === 'project' && active
        ? await api.conv.list({ projectId: active.id, limit: 300 })
        : await api.conv.list({ limit: 300 })
    setRows(list)
  }, [effectiveScope, active])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const list =
          effectiveScope === 'project' && active
            ? await api.conv.list({ projectId: active.id, limit: 300 })
            : await api.conv.list({ limit: 300 })
        if (!cancelled) setRows(list)
      } catch {
        /* ignore */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [effectiveScope, active])

  // live import progress: refresh the list whenever an import/sync finishes
  useEffect(() => {
    const off = api.conv.onProgress((p) => {
      if (p.phase === 'done') {
        setProgress(null)
        setBusy(false)
        void refresh()
        setSummary('会话索引已同步更新。')
        return
      }
      setProgress(p)
      if (p.done !== undefined && p.total !== undefined && p.done >= p.total) {
        setProgress(null)
        void refresh()
      }
    })
    return off
  }, [refresh])

  const filteredRows = useMemo(() => {
    // eslint-disable-next-line react-hooks/purity -- relative cutoff needs now()
    const cutoff = sinceDays === null ? 0 : Date.now() - sinceDays * 86_400_000
    return rows.filter((c) => {
      if (agentFilter !== 'all' && c.agentId !== agentFilter) return false
      if (cutoff) {
        const raw = c.updatedAt || c.startedAt || c.importedAt
        const t = raw ? new Date(raw).getTime() : 0
        if (t < cutoff) return false
      }
      return true
    })
  }, [rows, agentFilter, sinceDays])

  const doGlobalSync = async (force = false): Promise<void> => {
    setBusy(true)
    setSummary(null)
    try {
      const s = await api.conv.syncAll({ force, limit: 300 })
      if ('busy' in s) {
        setSummary('已有同步正在进行中，请稍候。')
        return
      }
      setSummary(
        `全局同步完成：新增 ${s.imported} · 更新 ${s.updated} · 跳过未变 ${s.skipped}${s.errors > 0 ? ` · 异常 ${s.errors}` : ''}`
      )
      await refresh()
    } catch (e) {
      setSummary(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e))
    } finally {
      setBusy(false)
    }
  }

  const doProjectImport = async (): Promise<void> => {
    if (!active) return
    setBusy(true)
    setSummary(null)
    try {
      const extra = extraDirs
        .split(/[;,\n]/)
        .map((d) => d.trim())
        .filter(Boolean)
      const kws = keywords
        .split(/[;,\s]/)
        .map((k) => k.trim())
        .filter(Boolean)
      const s = await api.conv.import(active.id, {
        force: true,
        allHistory,
        matchDirs: allHistory ? undefined : extra.length > 0 ? extra : undefined,
        titleKeywords: kws.length > 0 ? kws : undefined
      })
      if ('busy' in s) {
        setSummary('已有导入在进行中（可能是后台自动同步），请稍候。')
        return
      }
      const fmt = (
        n: { imported: number; updated: number; alreadyImported: number },
        found: number
      ): string =>
        `新导入 ${n.imported} · 更新 ${n.updated} / 共 ${found}（未变 ${n.alreadyImported}）`
      setSummary(
        `ZCode：${fmt(s.zcode, s.found.zcode)} · Codex：${fmt(s.codex, s.found.codex)} · Claude Code：${fmt(s.claudeCode, s.found.claudeCode)} · Antigravity：${fmt(s.antigravity, s.found.antigravity)} · DeepSeek Harness：${fmt(s.deepseekHarness, s.found.deepseekHarness)}`
      )
      await refresh()
    } catch (e) {
      setSummary(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e))
    } finally {
      setBusy(false)
    }
  }

  const openConversation = async (c: ConversationRow): Promise<void> => {
    const messages = await api.conv.messages(c.id)
    setResumePack(null)
    setOpen({ conv: c, messages })
  }

  const openById = async (conversationId: string): Promise<void> => {
    const existing = rows.find((r) => r.id === conversationId)
    if (existing) {
      await openConversation(existing)
      return
    }
    const messages = await api.conv.messages(conversationId)
    setResumePack(null)
    setOpen({
      conv: {
        id: conversationId,
        projectId: GLOBAL_PROJECT_ID,
        agentId: 'unknown',
        externalId: null,
        title: '(conversation)',
        sourcePath: null,
        cwd: null,
        startedAt: null,
        updatedAt: null,
        importedAt: new Date().toISOString(),
        messageCount: messages.length
      },
      messages
    })
  }

  const doSearch = async (): Promise<void> => {
    if (!query.trim()) {
      setHits(null)
      return
    }
    try {
      setHits(
        await api.conv.search({
          query,
          projectId: effectiveScope === 'project' && active ? active.id : undefined,
          agentId: agentFilter === 'all' ? undefined : agentFilter,
          sinceDays: sinceDays ?? undefined
        })
      )
    } catch {
      setHits([])
    }
  }

  const copyResumePack = async (
    c: ConversationRow,
    includeTools = packIncludeTools
  ): Promise<void> => {
    try {
      const pack = await api.conv.buildResumePack({
        conversationId: c.id,
        projectId: c.projectId !== GLOBAL_PROJECT_ID ? c.projectId : active?.id,
        includeTools
      })
      await navigator.clipboard?.writeText(pack.markdown)
      setResumePack(pack)
      setSummary(
        `已复制「${pack.conversationTitle}」续聊上下文包（${pack.includedMessages}/${pack.totalMessages} 条消息，${pack.charCount} 字符）到剪贴板。`
      )
    } catch (e) {
      setSummary(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e))
    }
  }

  const previewResumePack = async (
    c: ConversationRow,
    includeTools = packIncludeTools
  ): Promise<void> => {
    try {
      const pack = await api.conv.buildResumePack({
        conversationId: c.id,
        projectId: c.projectId !== GLOBAL_PROJECT_ID ? c.projectId : active?.id,
        includeTools
      })
      setResumePack(pack)
    } catch (e) {
      setSummary(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e))
    }
  }

  const assignToProject = async (conversationId: string, projectId: string): Promise<void> => {
    try {
      const updated = await api.conv.assignProject(conversationId, projectId)
      setOpen((prev) => (prev ? { ...prev, conv: updated } : null))
      await refresh()
      const label =
        projectId === GLOBAL_PROJECT_ID ? '未归属项目' : (projectNames.get(projectId) ?? projectId)
      setSummary(`已将会话归属到「${label}」。`)
    } catch (e) {
      setSummary(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e))
    }
  }

  const writeHandoffFromConv = async (c: ConversationRow): Promise<void> => {
    const targetPid = c.projectId !== GLOBAL_PROJECT_ID ? c.projectId : active?.id
    if (!targetPid) {
      setSummary('请先将该会话归属到一个已管理项目，再写入项目交接。')
      return
    }
    try {
      await api.conv.createHandoff({ conversationId: c.id, projectId: targetPid })
      const pName = projectNames.get(targetPid) ?? '项目'
      setSummary(
        `已从会话生成交接记录并写入「${pName}」，其他 Agent 可通过 get_latest_handoff 读取。`
      )
    } catch (e) {
      setSummary(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e))
    }
  }

  return (
    <div className="p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="text-xl font-semibold">会话</h1>
          <div className="flex rounded-lg border border-neutral-800 bg-neutral-900/60 p-0.5 text-xs">
            <button
              onClick={() => {
                setScope('global')
                setHits(null)
              }}
              className={`rounded px-3 py-1 ${
                effectiveScope === 'global'
                  ? 'bg-neutral-800 font-medium text-white'
                  : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              全部历史流
            </button>
            <button
              disabled={!active}
              onClick={() => {
                setScope('project')
                setHits(null)
              }}
              className={`rounded px-3 py-1 disabled:opacity-40 ${
                effectiveScope === 'project'
                  ? 'bg-neutral-800 font-medium text-white'
                  : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              {active ? `当前项目：${active.name}` : '当前项目（未选）'}
            </button>
          </div>
        </div>

        {effectiveScope === 'global' ? (
          <div className="flex gap-2">
            <button
              onClick={() => doGlobalSync(false)}
              disabled={busy}
              className="rounded bg-blue-600 px-4 py-2 text-sm font-medium hover:bg-blue-500 disabled:opacity-50"
            >
              {busy ? '同步中…' : '同步全部本地会话'}
            </button>
            <button
              onClick={() => doGlobalSync(true)}
              disabled={busy}
              className="rounded bg-neutral-800 px-3 py-2 text-xs text-neutral-300 hover:bg-neutral-700 disabled:opacity-50"
              title="重新解析最近会话并刷新标题/正文"
            >
              全量刷新
            </button>
          </div>
        ) : (
          <button
            onClick={doProjectImport}
            disabled={busy}
            className="rounded bg-blue-600 px-4 py-2 text-sm font-medium hover:bg-blue-500 disabled:opacity-50"
          >
            {busy ? '导入中…' : '导入本项目会话（5 大 Agent）'}
          </button>
        )}
      </div>

      <p className="mb-3 text-xs text-neutral-500">
        {effectiveScope === 'global'
          ? '免建项目即可浏览和搜索 ZCode、Codex、Claude Code、Antigravity、DeepSeek Harness 的全部本地会话，支持一键生成续聊包或归属到指定项目（只读源，绝不修改原数据）。'
          : `只读扫描各家本地会话记录中属于「${active?.name}」目录的部分，导入统一索引供搜索（不修改任何源数据）。`}
      </p>

      {effectiveScope === 'project' && active && (
        <>
          <button
            onClick={() => setShowAdvanced((v) => !v)}
            className="mb-3 flex w-full items-center justify-between rounded border border-neutral-700 bg-neutral-900/60 px-4 py-2.5 text-sm text-neutral-200 hover:border-neutral-500"
          >
            <span>高级导入选项 —— 会话散落在其他目录 / 导入全部历史</span>
            <span className="text-xs text-neutral-500">{showAdvanced ? '收起 ▾' : '展开 ▸'}</span>
          </button>
          {showAdvanced && (
            <div className="mb-3 space-y-2">
              <label className="flex items-center gap-2 text-xs text-neutral-300">
                <input
                  type="checkbox"
                  checked={allHistory}
                  onChange={(e) => setAllHistory(e.target.checked)}
                  className="accent-blue-500"
                />
                导入全部历史（不限目录）——把所有已接入 Agent 的全部会话都收进这个项目的索引
              </label>
              {!allHistory && (
                <div className="grid grid-cols-2 gap-2">
                  <input
                    value={extraDirs}
                    onChange={(e) => setExtraDirs(e.target.value)}
                    placeholder="额外扫描目录（分号分隔），如 C:\Users\LSR\Downloads"
                    className="rounded border border-neutral-700 bg-neutral-900 px-3 py-2 text-xs outline-none focus:border-neutral-500"
                  />
                  <input
                    value={keywords}
                    onChange={(e) => setKeywords(e.target.value)}
                    placeholder="只要标题/首条包含的关键词（空格分隔），如 实验"
                    className="rounded border border-neutral-700 bg-neutral-900 px-3 py-2 text-xs outline-none focus:border-neutral-500"
                  />
                </div>
              )}
            </div>
          )}
        </>
      )}

      {progress && progress.done !== undefined && progress.total !== undefined && (
        <div className="mb-4 rounded border border-neutral-700 bg-neutral-900/60 px-4 py-3">
          <div className="mb-2 flex items-center justify-between text-xs text-neutral-300">
            <span>
              正在同步{progress.projectName ? `「${progress.projectName}」` : ''}
              {progress.agent ? ` · ${progress.agent}` : ''}
            </span>
            <span className="text-neutral-500">
              {progress.done}/{progress.total}
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded bg-neutral-800">
            <div
              className="h-full bg-blue-500 transition-all"
              style={{
                width: `${Math.round((progress.done / Math.max(progress.total, 1)) * 100)}%`
              }}
            />
          </div>
        </div>
      )}

      {summary && (
        <div className="mb-4 rounded border border-neutral-700 bg-neutral-900/60 px-4 py-2 text-xs text-neutral-300">
          {summary}
        </div>
      )}

      <div className="mb-5 flex gap-2">
        <select
          value={agentFilter}
          onChange={(e) => setAgentFilter(e.target.value)}
          className="rounded border border-neutral-700 bg-neutral-900 px-2 py-2 text-sm"
        >
          <option value="all">全部来源</option>
          <option value="zcode">ZCode</option>
          <option value="codex">Codex</option>
          <option value="claude-code">Claude Code</option>
          <option value="antigravity">Antigravity</option>
          <option value="deepseek-harness">DeepSeek Harness</option>
        </select>
        <select
          value={sinceDays ?? ''}
          onChange={(e) => setSinceDays(e.target.value ? Number(e.target.value) : null)}
          className="rounded border border-neutral-700 bg-neutral-900 px-2 py-2 text-sm"
        >
          <option value="">全部时间</option>
          <option value="7">最近 7 天</option>
          <option value="30">最近 30 天</option>
          <option value="90">最近 90 天</option>
        </select>
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && doSearch()}
          placeholder={
            effectiveScope === 'global' ? '全文搜索全部本地会话…' : '全文搜索当前项目会话…'
          }
          className="min-w-0 flex-1 rounded border border-neutral-700 bg-neutral-900 px-3 py-2 text-sm outline-none focus:border-neutral-500"
        />
        <button
          onClick={doSearch}
          className="rounded bg-neutral-800 px-4 py-2 text-sm hover:bg-neutral-700"
        >
          搜索
        </button>
      </div>

      {hits && (
        <div className="mb-5 space-y-2">
          <div className="text-xs text-neutral-500">{hits.length} 条命中</div>
          {hits.map((h, i) => (
            <button
              key={i}
              onClick={() => openById(h.conversationId)}
              className="block w-full rounded border border-neutral-800 bg-neutral-900/40 p-3 text-left hover:border-neutral-600"
            >
              <div className="mb-1 text-xs text-neutral-500">
                [{h.agentId}] {h.conversationTitle} · {h.role}
                {h.timestamp ? ` · ${new Date(h.timestamp).toLocaleString()}` : ''}
              </div>
              <div className="text-sm text-neutral-200">
                <SnippetText snippet={h.snippet} />
              </div>
            </button>
          ))}
        </div>
      )}

      <div className="mb-2 text-xs text-neutral-500">
        {filteredRows.length} / {rows.length} 个会话
        {agentFilter !== 'all' || sinceDays !== null ? '（已按来源/时间筛选）' : ''}
      </div>
      <div className="space-y-2">
        {filteredRows.map((c) => {
          const pName =
            c.projectId === GLOBAL_PROJECT_ID ? null : (projectNames.get(c.projectId) ?? null)
          const activeTime = c.updatedAt || c.startedAt || c.importedAt
          return (
            <div
              key={c.id}
              className="flex items-center justify-between gap-3 rounded-lg border border-neutral-800 bg-neutral-900/40 p-3 hover:border-neutral-600"
            >
              <button onClick={() => openConversation(c)} className="min-w-0 flex-1 text-left">
                <div className="flex items-center gap-2">
                  <span
                    className={`shrink-0 rounded border px-1.5 py-0.5 text-[11px] font-medium ${agentBadgeClass(c.agentId)}`}
                  >
                    {c.agentId}
                  </span>
                  <span className="truncate text-sm font-medium">{c.title || '(untitled)'}</span>
                  {pName ? (
                    <span className="shrink-0 rounded bg-neutral-800 px-1.5 py-0.5 text-[11px] text-neutral-300">
                      {pName}
                    </span>
                  ) : (
                    <span className="shrink-0 rounded border border-dashed border-neutral-700 px-1.5 py-0.5 text-[11px] text-neutral-500">
                      未归属
                    </span>
                  )}
                </div>
                <div
                  className="mt-1 truncate text-xs text-neutral-500"
                  title={c.cwd ?? c.sourcePath ?? ''}
                >
                  {c.messageCount} 条消息 · {new Date(activeTime).toLocaleString()}
                  {c.cwd ? ` · ${c.cwd}` : ''}
                </div>
              </button>
              <button
                onClick={() => copyResumePack(c)}
                className="shrink-0 rounded bg-neutral-800 px-2.5 py-1.5 text-xs text-neutral-200 hover:bg-neutral-700"
                title="生成并复制跨 Agent 续聊上下文包"
              >
                📋 续聊包
              </button>
            </div>
          )
        })}
        {filteredRows.length === 0 && (
          <div className="rounded-lg border border-dashed border-neutral-800 p-6 text-center text-sm text-neutral-500">
            {rows.length === 0
              ? '还没有会话索引。点击右上角同步按钮立即扫描本地记录。'
              : '当前筛选条件下没有会话。'}
          </div>
        )}
      </div>

      {open && (
        <div className="fixed inset-0 z-10 flex items-center justify-center bg-black/60 p-6">
          <div className="flex max-h-[86vh] w-full max-w-4xl flex-col rounded-lg border border-neutral-700 bg-neutral-900">
            <div className="border-b border-neutral-800 px-5 py-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className={`shrink-0 rounded border px-1.5 py-0.5 text-[11px] font-medium ${agentBadgeClass(open.conv.agentId)}`}
                  >
                    {open.conv.agentId}
                  </span>
                  <div className="truncate text-sm font-medium">
                    {open.conv.title || '(untitled)'}
                  </div>
                </div>
                <button
                  onClick={() => {
                    setOpen(null)
                    setResumePack(null)
                  }}
                  className="shrink-0 rounded bg-neutral-800 px-3 py-1 text-xs hover:bg-neutral-700"
                >
                  关闭
                </button>
              </div>
              <div className="mt-1 truncate text-xs text-neutral-500" title={open.conv.cwd ?? ''}>
                {open.conv.cwd ? `目录：${open.conv.cwd} · ` : ''}
                {open.messages.length} 条消息
              </div>
              <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs">
                <label className="flex items-center gap-1.5 text-neutral-400">
                  归属项目：
                  <select
                    value={open.conv.projectId}
                    onChange={(e) => assignToProject(open.conv.id, e.target.value)}
                    className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-200"
                  >
                    <option value={GLOBAL_PROJECT_ID}>未归属项目（全局流）</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  onClick={() => copyResumePack(open.conv)}
                  className="rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-500"
                >
                  📋 复制续聊包
                </button>
                <button
                  onClick={() => (resumePack ? setResumePack(null) : previewResumePack(open.conv))}
                  className="rounded bg-neutral-800 px-2.5 py-1 text-xs text-neutral-200 hover:bg-neutral-700"
                >
                  {resumePack ? '隐藏预览' : '👁 预览续聊包'}
                </button>
                <button
                  disabled={open.conv.projectId === GLOBAL_PROJECT_ID && !active}
                  onClick={() => writeHandoffFromConv(open.conv)}
                  className="rounded bg-neutral-800 px-2.5 py-1 text-xs text-neutral-200 hover:bg-neutral-700 disabled:opacity-40"
                >
                  🤝 写入项目交接
                </button>
                <button
                  onClick={() => setExpandTools((v) => !v)}
                  className="ml-auto rounded bg-neutral-800 px-2.5 py-1 text-xs text-neutral-300 hover:bg-neutral-700"
                >
                  {expandTools ? '折叠工具调用' : '展开工具调用'}
                </button>
              </div>
            </div>

            {resumePack && (
              <div className="border-b border-neutral-800 bg-neutral-950/70 px-5 py-3">
                <div className="mb-2 flex items-center justify-between gap-3 text-xs">
                  <span className="text-neutral-300">
                    续聊包预览 · {resumePack.includedMessages}/{resumePack.totalMessages} 条消息 ·{' '}
                    {resumePack.charCount} 字符
                    {resumePack.projectName ? ` · 含项目「${resumePack.projectName}」状态` : ''}
                  </span>
                  <div className="flex items-center gap-3">
                    <label className="flex items-center gap-1 text-neutral-400">
                      <input
                        type="checkbox"
                        checked={packIncludeTools}
                        onChange={(e) => {
                          const next = e.target.checked
                          setPackIncludeTools(next)
                          void previewResumePack(open.conv, next)
                        }}
                        className="accent-blue-500"
                      />
                      含工具调用
                    </label>
                    <button
                      onClick={() => {
                        void navigator.clipboard?.writeText(resumePack.markdown)
                        setSummary('已复制续聊上下文包到剪贴板。')
                      }}
                      className="rounded bg-blue-600 px-2.5 py-1 text-xs font-medium hover:bg-blue-500"
                    >
                      复制全文
                    </button>
                  </div>
                </div>
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded border border-neutral-800 bg-neutral-900 p-3 font-mono text-xs text-neutral-300">
                  {resumePack.markdown}
                </pre>
              </div>
            )}

            <div className="border-b border-amber-900/40 bg-amber-950/20 px-5 py-1.5 text-[11px] text-amber-300/80">
              历史会话内容来自外部 Agent 日志，按不可信参考数据只读展示。
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-auto p-4">
              {open.messages.map((m) => (
                <div
                  key={m.id}
                  className={`rounded border p-3 ${
                    m.role === 'user'
                      ? 'border-blue-900/60 bg-blue-950/20'
                      : 'border-neutral-800 bg-neutral-950/40'
                  }`}
                >
                  <div className="mb-1.5 flex items-center gap-2 text-xs text-neutral-500">
                    <span
                      className={`rounded px-1.5 py-0.5 ${
                        m.role === 'user'
                          ? 'bg-blue-900/60 text-blue-300'
                          : 'bg-neutral-800 text-neutral-300'
                      }`}
                    >
                      {m.role === 'user' ? '用户' : '助手'}
                    </span>
                    {m.timestamp ? new Date(m.timestamp).toLocaleString() : ''}
                  </div>
                  <MarkdownView content={m.content ?? ''} defaultToolsExpanded={expandTools} />
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/** Pure-JSX snippet highlighter (replaces dangerouslySetInnerHTML). */
function SnippetText({ snippet }: { snippet: string }): React.ReactElement {
  const parts = snippet.split(/(\[[^\]]+\])/g)
  return (
    <>
      {parts.map((part, i) =>
        part.startsWith('[') && part.endsWith(']') && part.length >= 2 ? (
          <span key={i} className="font-medium text-amber-300">
            {part.slice(1, -1)}
          </span>
        ) : (
          <span key={i}>{part}</span>
        )
      )}
    </>
  )
}
