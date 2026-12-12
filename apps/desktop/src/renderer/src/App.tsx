import { useCallback, useEffect, useState } from 'react'
import type { ProjectRow } from '@cross-agent-sync/core'
import { api } from './lib/api'
import WorkspacePage, { type WorkspaceTab } from './pages/WorkspacePage'
import AgentsPage from './pages/AgentsPage'
import ConversationsPage from './pages/ConversationsPage'
import SettingsPage from './pages/SettingsPage'
import OnboardingWizard from './components/OnboardingWizard'

type Page = 'conversations' | 'workspace' | 'agents' | 'settings'

const PRIMARY_NAV: Array<{ id: Page; label: string; icon: string }> = [
  { id: 'conversations', label: '会话', icon: '💬' },
  { id: 'workspace', label: '项目记忆', icon: '📂' },
  { id: 'agents', label: 'Agent 接入', icon: '⚡' }
]

const ACTIVE_PROJECT_KEY = 'cas.activeProject'

export default function App(): React.ReactElement {
  const [page, setPage] = useState<Page>('conversations')
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>('overview')
  const [projects, setProjects] = useState<ProjectRow[]>([])
  const [activeId, setActiveId] = useState<string | null>(() =>
    localStorage.getItem(ACTIVE_PROJECT_KEY)
  )
  const [error, setError] = useState<string | null>(null)

  const refreshProjects = useCallback(async (): Promise<void> => {
    try {
      const list = await api.projects.list()
      setProjects(list)
      setError(null)
      if (list.length === 0) {
        setActiveId(null)
        localStorage.removeItem(ACTIVE_PROJECT_KEY)
      } else if (!list.some((p) => p.id === activeId)) {
        setActiveId(list[0].id)
        localStorage.setItem(ACTIVE_PROJECT_KEY, list[0].id)
      }
    } catch (e) {
      setError(String(e))
    }
    // activeId intentionally not a dependency: refresh uses latest via closure
  }, [activeId])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const list = await api.projects.list()
        if (cancelled) return
        setProjects(list)
        setError(null)
        if (list.length === 0) {
          setActiveId(null)
          localStorage.removeItem(ACTIVE_PROJECT_KEY)
        } else if (!list.some((p) => p.id === activeId)) {
          setActiveId(list[0].id)
          localStorage.setItem(ACTIVE_PROJECT_KEY, list[0].id)
        }
      } catch (e) {
        if (!cancelled) setError(String(e))
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const active = projects.find((p) => p.id === activeId) ?? null
  const selectProject = (id: string): void => {
    setActiveId(id)
    localStorage.setItem(ACTIVE_PROJECT_KEY, id)
  }

  // First-run onboarding: no projects yet, not dismissed before, not in E2E
  const showOnboarding =
    projects.length === 0 && !localStorage.getItem('cas.onboardingDone') && !api.appInfo.isE2E
  if (showOnboarding) {
    return (
      <OnboardingWizard
        onDone={() => {
          localStorage.setItem('cas.onboardingDone', '1')
          refreshProjects()
          setPage('conversations')
        }}
      />
    )
  }

  return (
    <div className="flex h-full">
      <aside className="flex w-52 shrink-0 flex-col border-r border-neutral-800 bg-neutral-900/60">
        <div className="border-b border-neutral-800 px-4 py-4">
          <div className="text-sm font-semibold tracking-wide">Cross-Agent Sync</div>
          <div className="mt-0.5 text-xs text-neutral-500">共享工作空间</div>
        </div>
        <nav className="flex-1 p-2">
          {PRIMARY_NAV.map((n) => (
            <button
              key={n.id}
              onClick={() => setPage(n.id)}
              className={`mb-1 flex w-full items-center gap-2 rounded px-3 py-2 text-left text-sm ${
                page === n.id
                  ? 'bg-neutral-800 text-white'
                  : 'text-neutral-400 hover:bg-neutral-800/50 hover:text-neutral-200'
              }`}
            >
              <span className="w-4 text-center opacity-70">{n.icon}</span>
              {n.label}
            </button>
          ))}
        </nav>
        <div className="border-t border-neutral-800/80 px-2 pt-2">
          <button
            onClick={() => setPage('settings')}
            className={`mb-2 flex w-full items-center gap-2 rounded px-3 py-2 text-left text-sm ${
              page === 'settings'
                ? 'bg-neutral-800 text-white'
                : 'text-neutral-400 hover:bg-neutral-800/50 hover:text-neutral-200'
            }`}
          >
            <span className="w-4 text-center opacity-70">⚙</span>
            设置
          </button>
        </div>
        <div className="border-t border-neutral-800 px-3 py-3 text-xs text-neutral-500">
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-[11px] font-medium text-neutral-400">当前项目</span>
            <button
              onClick={() => {
                setWorkspaceTab('projects')
                setPage('workspace')
              }}
              title="新建 / 管理项目"
              className="rounded px-1.5 py-0.5 text-xs text-neutral-400 hover:bg-neutral-800 hover:text-neutral-200"
            >
              ＋
            </button>
          </div>
          {projects.length > 0 ? (
            <>
              <select
                aria-label="当前项目"
                value={activeId ?? ''}
                onChange={(e) => selectProject(e.target.value)}
                className="w-full rounded border border-neutral-700 bg-neutral-900 px-2 py-1.5 text-xs text-neutral-200 outline-none focus:border-neutral-500"
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              {active && (
                <div
                  className="mt-1.5 truncate text-[11px] text-neutral-500"
                  title={active.rootPath}
                >
                  {active.rootPath}
                </div>
              )}
            </>
          ) : (
            <button
              onClick={() => {
                setWorkspaceTab('projects')
                setPage('workspace')
              }}
              className="w-full rounded border border-dashed border-neutral-700 px-2 py-1.5 text-left text-xs text-neutral-400 hover:border-neutral-500 hover:text-neutral-200"
            >
              ＋ 导入本地项目
            </button>
          )}
        </div>
      </aside>

      <main className="flex-1 overflow-auto">
        {error && (
          <div className="m-4 rounded border border-red-800 bg-red-950/50 px-4 py-2 text-sm text-red-300">
            {error}
          </div>
        )}
        {page === 'conversations' && <ConversationsPage active={active} projects={projects} />}
        {page === 'workspace' && (
          <WorkspacePage
            active={active}
            projects={projects}
            activeId={activeId}
            tab={workspaceTab}
            onTabChange={setWorkspaceTab}
            onChanged={refreshProjects}
            onSelect={selectProject}
            goAgents={() => setPage('agents')}
          />
        )}
        {page === 'agents' && <AgentsPage active={active} />}
        {page === 'settings' && <SettingsPage />}
      </main>
    </div>
  )
}
