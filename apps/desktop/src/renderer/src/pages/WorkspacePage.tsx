import { useEffect, useState } from 'react'
import type { ProjectRow, TaskRow } from '@cross-agent-sync/core'
import { api, type FileEventRow, type GitStatus, type HandoffRow } from '../lib/api'
import ContextPage from './ContextPage'
import TasksPage from './TasksPage'
import ProjectsPage from './ProjectsPage'

export type WorkspaceTab = 'overview' | 'context' | 'tasks' | 'projects'

const TABS: Array<{ id: WorkspaceTab; label: string; requiresActive: boolean }> = [
  { id: 'overview', label: '概览与交接', requiresActive: true },
  { id: 'context', label: '共享文档', requiresActive: true },
  { id: 'tasks', label: '任务清单', requiresActive: true },
  { id: 'projects', label: '项目管理', requiresActive: false }
]

export default function WorkspacePage({
  active,
  projects,
  activeId,
  tab,
  onTabChange,
  onChanged,
  onSelect,
  goAgents
}: {
  active: ProjectRow | null
  projects: ProjectRow[]
  activeId: string | null
  tab: WorkspaceTab
  onTabChange: (t: WorkspaceTab) => void
  onChanged: () => void
  onSelect: (id: string) => void
  goAgents: () => void
}): React.ReactElement {
  const [tasks, setTasks] = useState<TaskRow[]>([])
  const [handoff, setHandoff] = useState<HandoffRow | null>(null)
  const [git, setGit] = useState<GitStatus | null>(null)
  const [events, setEvents] = useState<FileEventRow[]>([])
  const [showFileEvents, setShowFileEvents] = useState(false)

  const effectiveTab: WorkspaceTab = !active ? 'projects' : tab

  useEffect(() => {
    if (!active || effectiveTab !== 'overview') return
    let cancelled = false
    ;(async () => {
      try {
        const [t, h, g, ev] = await Promise.all([
          api.tasks.list(active.id),
          api.handoffs.latest(active.id),
          api.files.git(active.rootPath),
          api.files.events(active.id)
        ])
        if (cancelled) return
        setTasks(t)
        setHandoff(h)
        setGit(g)
        setEvents(ev)
      } catch {
        /* ignore */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [active, effectiveTab])

  const openTasks = tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled')

  return (
    <div className="flex h-full flex-col p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold">项目记忆</h1>
          <p className="mt-0.5 truncate text-xs text-neutral-500">
            {active
              ? `${active.name} · ${active.rootPath}`
              : '导入本地项目目录以启用共享文档、任务与交接记忆'}
          </p>
        </div>

        <div className="flex rounded-lg border border-neutral-800 bg-neutral-900/60 p-0.5 text-xs">
          {TABS.map((t) => {
            const disabled = t.requiresActive && !active
            return (
              <button
                key={t.id}
                disabled={disabled}
                onClick={() => onTabChange(t.id)}
                className={`rounded px-3 py-1.5 disabled:opacity-40 ${
                  effectiveTab === t.id
                    ? 'bg-neutral-800 font-medium text-white'
                    : 'text-neutral-400 hover:text-neutral-200'
                }`}
              >
                {t.id === 'projects' ? `${t.label} (${projects.length})` : t.label}
              </button>
            )
          })}
        </div>
      </div>

      {effectiveTab === 'overview' && active && (
        <div className="min-h-0 flex-1 space-y-4 overflow-auto">
          <div className="grid grid-cols-3 gap-4">
            <Stat
              label="进行中任务"
              value={String(openTasks.length)}
              onClick={() => onTabChange('tasks')}
            />
            <Stat
              label="Git 状态"
              value={
                git?.isRepo
                  ? `${git.branch ?? 'HEAD'} · ${git.clean ? '干净' : `${git.changedFiles.length} 处改动`}`
                  : '非 Git 仓库'
              }
            />
            <Stat
              label="已管理项目"
              value={String(projects.length)}
              onClick={() => onTabChange('projects')}
            />
          </div>

          <div className="rounded-lg border border-neutral-800 bg-gradient-to-b from-neutral-900/80 to-neutral-900/40 p-5">
            <div className="mb-2 flex items-center justify-between">
              <div className="text-sm font-medium">最新交接</div>
              {handoff && (
                <div className="text-xs text-neutral-500">
                  来自 {handoff.fromAgentId ?? 'unknown'} ·{' '}
                  {new Date(handoff.createdAt).toLocaleString()}
                </div>
              )}
            </div>
            {handoff ? (
              <p className="line-clamp-4 whitespace-pre-wrap text-sm leading-relaxed text-neutral-300">
                {handoff.summary}
              </p>
            ) : (
              <p className="text-xs text-neutral-500">
                还没有交接记录。在 ZCode / Codex / Claude Code / Antigravity / DeepSeek Harness 中让
                Agent 调用 <code>create_handoff</code>
                ，或在会话页点击「写入项目交接」后，这里会显示最新进展。
              </p>
            )}
            <div className="mt-4 flex flex-wrap gap-2">
              <button
                onClick={() => onTabChange('context')}
                className="rounded bg-neutral-800 px-3 py-1.5 text-xs hover:bg-neutral-700"
              >
                编辑共享文档
              </button>
              <button
                onClick={() => onTabChange('tasks')}
                className="rounded bg-neutral-800 px-3 py-1.5 text-xs hover:bg-neutral-700"
              >
                查看任务清单
              </button>
              <button
                onClick={goAgents}
                className="rounded bg-neutral-800 px-3 py-1.5 text-xs hover:bg-neutral-700"
              >
                配置 Agent 接入
              </button>
            </div>
          </div>

          {git?.isRepo && (
            <div className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-4">
              <div className="mb-2 text-sm font-medium">Git 变更与最近提交</div>
              <div className="text-xs text-neutral-400">
                分支 <span className="text-neutral-200">{git.branch ?? 'HEAD'}</span> ·{' '}
                {git.clean ? '工作区干净' : `${git.changedFiles.length} 个未提交变更`}
              </div>
              {git.changedFiles.length > 0 && (
                <ul className="mt-2 max-h-28 space-y-0.5 overflow-auto font-mono text-xs text-neutral-500">
                  {git.changedFiles.slice(0, 20).map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
              )}
              {git.recentCommits.length > 0 && (
                <ul className="mt-3 space-y-0.5 border-t border-neutral-800/80 pt-2 text-xs">
                  {git.recentCommits.slice(0, 5).map((c) => (
                    <li key={c.hash} className="truncate text-neutral-400">
                      <span className="font-mono text-neutral-300">{c.hash}</span> {c.subject}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div>
            <button
              onClick={() => setShowFileEvents((v) => !v)}
              className="flex w-full items-center justify-between rounded-lg border border-neutral-800 bg-neutral-900/40 px-4 py-2.5 text-xs text-neutral-300 hover:border-neutral-700"
            >
              <span>最近文件变动（监听器 + Agent 上报 · {events.length} 条）</span>
              <span className="text-neutral-500">{showFileEvents ? '收起 ▾' : '展开 ▸'}</span>
            </button>
            {showFileEvents && (
              <div className="mt-2 space-y-1">
                {events.map((e) => (
                  <div
                    key={e.id}
                    className="flex items-center justify-between rounded border border-neutral-800 bg-neutral-900/40 px-3 py-1.5 text-xs"
                  >
                    <span className="truncate text-neutral-300">{e.relativePath}</span>
                    <span className="ml-3 shrink-0 text-neutral-500">
                      {e.eventType}
                      {e.agentId ? ` · ${e.agentId} 上报` : ' · 监听'}
                    </span>
                  </div>
                ))}
                {events.length === 0 && (
                  <div className="rounded border border-dashed border-neutral-800 p-4 text-center text-xs text-neutral-500">
                    暂无记录（应用运行期间的项目文件变化会被自动记录）
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {effectiveTab === 'context' && <ContextPage active={active} embedded />}
      {effectiveTab === 'tasks' && (
        <div className="min-h-0 flex-1 overflow-auto">
          <TasksPage active={active} embedded />
        </div>
      )}
      {effectiveTab === 'projects' && (
        <div className="min-h-0 flex-1 overflow-auto">
          <ProjectsPage
            projects={projects}
            activeId={activeId}
            onChanged={onChanged}
            onSelect={onSelect}
            embedded
          />
        </div>
      )}
    </div>
  )
}

function Stat({
  label,
  value,
  onClick
}: {
  label: string
  value: string
  onClick?: () => void
}): React.ReactElement {
  const cls =
    'rounded-lg border border-neutral-800 bg-neutral-900/40 p-4 text-left' +
    (onClick ? ' hover:border-neutral-600' : '')
  if (!onClick) {
    return (
      <div className={cls}>
        <div className="text-xs text-neutral-500">{label}</div>
        <div className="mt-1 truncate text-base font-semibold">{value}</div>
      </div>
    )
  }
  return (
    <button onClick={onClick} className={cls}>
      <div className="text-xs text-neutral-500">{label}</div>
      <div className="mt-1 truncate text-base font-semibold">{value}</div>
    </button>
  )
}
