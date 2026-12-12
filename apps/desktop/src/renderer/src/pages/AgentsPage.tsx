import { useEffect, useState } from 'react'
import type { ProjectRow } from '@cross-agent-sync/core'
import { api, ApiError, type AgentsStatus, type DoctorFinding, type WritePlan } from '../lib/api'

interface PendingPlan {
  title: string
  plan: WritePlan
  hash: string
  /** null = global MCP config; string = agentId/shared for rules */
  kind: 'mcp' | 'rules'
  agentId?: string
}

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export default function AgentsPage({ active }: { active: ProjectRow | null }): React.ReactElement {
  const [status, setStatus] = useState<AgentsStatus | null>(null)
  const [pending, setPending] = useState<PendingPlan | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [testingMcp, setTestingMcp] = useState(false)
  const [mcpResults, setMcpResults] = useState<Record<string, DoctorFinding>>({})

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const s = await api.agents.status(active?.id)
        if (!cancelled) setStatus(s)
      } catch (e) {
        if (!cancelled) setMessage(String(e))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [active])

  const preview = async (
    title: string,
    plan: WritePlan,
    kind: 'mcp' | 'rules',
    agentId?: string
  ): Promise<void> => {
    setPending({ title, plan, hash: await sha256Hex(plan.next), kind, agentId })
  }

  const apply = async (): Promise<void> => {
    if (!pending) return
    try {
      const res =
        pending.kind === 'rules'
          ? await api.agents.applyRules(active!.id, pending.hash, pending.agentId)
          : await api.agents.applyMcp(pending.agentId!, pending.hash, active?.id)
      setMessage(`已写入 ${res.target}${res.backupPath ? `（原文件备份：${res.backupPath}）` : ''}`)
      setPending(null)
      setStatus(await api.agents.status(active?.id))
    } catch (e) {
      setMessage(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e))
      setPending(null)
    }
  }

  const runMcpConnectivityTest = async (): Promise<void> => {
    setTestingMcp(true)
    setMessage(null)
    try {
      const findings = await api.doctor.run()
      const next: Record<string, DoctorFinding> = {}
      const conn = findings.filter((f) => f.group === 'MCP 连通')
      if (status) {
        for (const a of status.agents) {
          const hit = conn.find((f) => f.name.startsWith(`${a.displayName} `))
          if (hit) next[a.displayName] = hit
        }
      }
      setMcpResults(next)
      if (conn.length === 0) {
        setMessage('尚未检测到已配置全局 MCP 的 Agent，请先点击下方按钮完成配置后再测试连通。')
      }
    } catch (e) {
      setMessage(String(e))
    } finally {
      setTestingMcp(false)
    }
  }

  return (
    <div className="p-6">
      <h1 className="mb-1 text-xl font-semibold">Agent 接入</h1>
      <p className="mb-5 text-xs text-neutral-500">
        全局 MCP 只需配置一次即可在所有项目中跨 Agent 同步上下文与历史对话；规则文件按项目生成。
        所有写入都会先预览差异，原文件自动备份。
      </p>

      {message && (
        <div className="mb-4 rounded border border-neutral-700 bg-neutral-900/60 px-4 py-2 text-xs text-neutral-300">
          {message}
        </div>
      )}

      <div className="mb-6">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="text-sm font-medium text-neutral-200">
            全局 MCP 接入（一次性配置，所有项目通用）
          </div>
          <button
            onClick={runMcpConnectivityTest}
            disabled={testingMcp}
            className="rounded bg-neutral-800 px-3 py-1 text-xs text-neutral-200 hover:bg-neutral-700 disabled:opacity-50"
          >
            {testingMcp ? '测试中…' : '测试 MCP 连通'}
          </button>
        </div>
        <div className="space-y-3">
          {status?.agents.map((a) => {
            const conn = mcpResults[a.displayName]
            return (
              <div
                key={a.id}
                className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-4"
              >
                <div className="flex items-center justify-between">
                  <div className="text-sm font-medium">{a.displayName}</div>
                  <div className="flex gap-2 text-xs">
                    <Badge ok={a.installed} label={a.installed ? '已安装' : '未检测到'} />
                    <Badge
                      ok={a.mcp.configured}
                      label={a.mcp.configured ? '全局 MCP 已配置' : '全局 MCP 未配置'}
                    />
                    {active && (
                      <Badge
                        ok={a.rulesWritten}
                        label={a.rulesWritten ? '规则已就绪' : '规则未写入'}
                      />
                    )}
                  </div>
                </div>
                <div className="mt-2 text-xs text-neutral-500">
                  MCP 配置文件：{a.mcp.path}
                  {a.mcp.detail && <div className="mt-1 text-amber-400">⚠ {a.mcp.detail}</div>}
                  {conn && (
                    <div
                      className={`mt-1 ${
                        conn.status === 'ok' ? 'text-emerald-400' : 'text-red-400'
                      }`}
                    >
                      {conn.status === 'ok' ? '✓ ' : '✕ '}
                      {conn.detail ?? conn.name}
                    </div>
                  )}
                </div>
                <button
                  disabled={!a.installed}
                  onClick={async () => {
                    try {
                      await preview(
                        `${a.displayName} 全局 MCP 配置`,
                        await api.agents.planMcp(a.id, active?.id),
                        'mcp',
                        a.id
                      )
                    } catch (e) {
                      setMessage(String(e))
                    }
                  }}
                  className="mt-3 rounded bg-neutral-800 px-3 py-1.5 text-xs hover:bg-neutral-700 disabled:opacity-40"
                >
                  配置 / 更新 {a.displayName} 全局 MCP
                </button>
              </div>
            )
          })}
        </div>
      </div>

      <div className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-4">
        <div className="mb-1 text-sm font-medium text-neutral-200">当前项目规则文件</div>
        {active ? (
          <>
            <p className="mb-3 text-xs text-neutral-500">
              为「{active.name}」（{active.rootPath}）生成共享工作规则：ZCode、Codex、Antigravity 与
              DeepSeek Harness 读取 <code>AGENTS.md</code>，Claude Code 读取 <code>CLAUDE.md</code>
              （通过 <code>@AGENTS.md</code> 自动引用）。
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                onClick={async () => {
                  try {
                    await preview(
                      'AGENTS.md（共享规则文件）',
                      await api.agents.planRules(active.id),
                      'rules'
                    )
                  } catch (e) {
                    setMessage(String(e))
                  }
                }}
                className="rounded bg-blue-600 px-4 py-2 text-sm font-medium hover:bg-blue-500"
              >
                生成 / 更新 AGENTS.md
              </button>
              <button
                onClick={async () => {
                  try {
                    await preview(
                      'CLAUDE.md（Claude Code 规则文件，引用 AGENTS.md）',
                      await api.agents.planRules(active.id, 'claude-code'),
                      'rules',
                      'claude-code'
                    )
                  } catch (e) {
                    setMessage(String(e))
                  }
                }}
                className="rounded bg-neutral-800 px-4 py-2 text-sm font-medium hover:bg-neutral-700"
              >
                生成 / 更新 CLAUDE.md
              </button>
            </div>
          </>
        ) : (
          <div className="text-xs text-neutral-500">
            先在项目页选择或导入一个项目，即可为该项目生成 AGENTS.md / CLAUDE.md。
          </div>
        )}
      </div>

      {pending && (
        <div className="fixed inset-0 z-10 flex items-center justify-center bg-black/60 p-8">
          <div className="flex max-h-[80vh] w-full max-w-3xl flex-col rounded-lg border border-neutral-700 bg-neutral-900">
            <div className="border-b border-neutral-800 px-5 py-3">
              <div className="text-sm font-medium">确认写入：{pending.title}</div>
              <div className="mt-0.5 text-xs text-neutral-500">
                目标 {pending.plan.target} · +{pending.plan.preview.added} / -
                {pending.plan.preview.removed} 行
                {pending.plan.backupPath ? ' · 将先备份原文件' : ' · 新文件'}
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-auto p-4">
              <DiffView current={pending.plan.current} next={pending.plan.next} />
            </div>
            <div className="flex justify-end gap-2 border-t border-neutral-800 px-5 py-3">
              <button
                onClick={() => setPending(null)}
                className="rounded bg-neutral-800 px-4 py-2 text-sm hover:bg-neutral-700"
              >
                取消
              </button>
              <button
                onClick={apply}
                className="rounded bg-blue-600 px-4 py-2 text-sm font-medium hover:bg-blue-500"
              >
                确认写入
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function Badge({ ok, label }: { ok: boolean; label: string }): React.ReactElement {
  return (
    <span
      className={`rounded px-2 py-0.5 ${
        ok ? 'bg-emerald-950 text-emerald-300' : 'bg-neutral-800 text-neutral-400'
      }`}
    >
      {label}
    </span>
  )
}

function DiffView({ current, next }: { current: string | null; next: string }): React.ReactElement {
  const cur = new Set((current ?? '').split('\n'))
  const nxt = new Set(next.split('\n'))
  return (
    <pre className="whitespace-pre-wrap font-mono text-xs leading-relaxed">
      {current !== null &&
        current
          .split('\n')
          .filter((l) => !nxt.has(l))
          .map((l, i) => (
            <div key={`d${i}`} className="text-red-400">
              - {l}
            </div>
          ))}
      {next
        .split('\n')
        .filter((l) => !cur.has(l))
        .map((l, i) => (
          <div key={`a${i}`} className="text-emerald-400">
            + {l}
          </div>
        ))}
    </pre>
  )
}
