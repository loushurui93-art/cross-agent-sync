/**
 * Exercises the MCP server through a real SDK client over an in-memory
 * transport — covering:
 * - all 14 tools & schemas in global multi-project mode
 * - dynamic project resolution (`project_id`, `project_path` subdir, ambiguity, missing)
 * - `update_project_context` with optimistic locking
 * - live conversation bridge (`list_recent_conversations`, `search_conversations`, `get_conversation`)
 * - legacy single-project strict binding (`PERMISSION_DENIED` on cross-project access)
 */

import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createDatabase, type Db } from '@cross-agent-sync/database'
import { createProject } from '@cross-agent-sync/core'
import { buildServer, type ServerOptions } from '../src/index'

let db: Db | undefined
let root1: string
let projectId: string
let client: Client

beforeEach(async () => {
  db?.close()
  db = createDatabase(':memory:')
  root1 = mkdtempSync(join(tmpdir(), 'cas-mcp-'))
  projectId = createProject(db, { name: 'demo', rootPath: root1 }).id
  client = await connect({ projectId })
})

afterAll(() => {
  db?.close()
})

async function connect(opts: Partial<ServerOptions> = {}): Promise<Client> {
  const c = new Client({ name: 'test-client', version: '0.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const server = buildServer({
    db: db!,
    agentId: opts.agentId ?? 'codex',
    projectId: opts.projectId,
    liveSync: opts.liveSync
  })
  await server.connect(serverTransport)
  await c.connect(clientTransport)
  return c
}

async function call(
  name: string,
  args: Record<string, unknown> = {},
  targetClient: Client = client
): Promise<unknown> {
  const r = await targetClient.callTool({ name, arguments: args })
  const t = (r.content ?? []) as Array<{ type: string; text: string }>
  const body = t.map((x) => x.text).join('\n')
  if (r.isError) throw new Error(body)
  return JSON.parse(t[0].text)
}

function seedCodexHome(cwd: string): string {
  const chome = mkdtempSync(join(tmpdir(), 'cas-mcp-codex-'))
  const ymd = join(chome, 'sessions', '2026', '12', '11')
  mkdirSync(ymd, { recursive: true })
  const id = 'fedcba9876543210fedcba9876543210'
  writeFileSync(
    join(ymd, `rollout-2026-12-11T10-00-00-${id}.jsonl`),
    [
      JSON.stringify({ timestamp: '2026-12-11T10:00:00.000Z', type: 'session_meta', payload: { id, cwd } }),
      JSON.stringify({
        timestamp: '2026-12-11T10:00:01.000Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix oauth login callback bug' }] }
      }),
      JSON.stringify({
        timestamp: '2026-12-11T10:00:02.000Z',
        type: 'response_item',
        payload: { type: 'function_call', call_id: 'c1', name: 'exec', arguments: '{"command":"pnpm test"}' }
      }),
      JSON.stringify({
        timestamp: '2026-12-11T10:00:03.000Z',
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'ok' }] }
      }),
      JSON.stringify({
        timestamp: '2026-12-11T10:00:04.000Z',
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fixed callback URI mismatch.' }] }
      })
    ].join('\n') + '\n',
    'utf8'
  )
  return chome
}

function seedZcodeHome(cwd: string): string {
  const zhome = mkdtempSync(join(tmpdir(), 'cas-mcp-zcode-'))
  mkdirSync(join(zhome, 'cli', 'db'), { recursive: true })
  const s = new DatabaseSync(join(zhome, 'cli', 'db', 'db.sqlite'))
  s.exec(
    `CREATE TABLE session (id text primary key, project_id text not null, workspace_id text,
       parent_id text, slug text not null, directory text not null, path text, title text not null,
       version text not null, share_url text, time_created integer not null, time_updated integer not null,
       time_archived integer, task_type text default 'interactive', title_source text default 'first_input',
       time_deleted integer, last_outcome text);
     CREATE TABLE message (id text primary key, session_id text not null, time_created integer not null,
       time_updated integer not null, data text not null, sequence integer);
     CREATE TABLE part (id text primary key, message_id text not null, session_id text not null,
       time_created integer not null, time_updated integer not null, data text not null, sequence integer);`
  )
  s.prepare(
    'INSERT INTO session (id, project_id, slug, directory, path, title, version, time_created, time_updated) ' +
      "VALUES ('sess_global_1', 'p', 's', ?, ?, 'Unregistered experiment', '3.18', 1760000000000, 1760000100000)"
  ).run(cwd, cwd)
  s.prepare(
    'INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, 1, 1, ?, 0)'
  ).run('m1', 'sess_global_1', JSON.stringify({ role: 'user', semantics: { origin: 'real_user' } }))
  s.prepare(
    'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, 1, 1, ?, 0)'
  ).run('p1', 'm1', 'sess_global_1', JSON.stringify({ type: 'text', text: 'analyze sorting benchmark' }))
  s.close()
  return zhome
}

describe('mcp server', () => {
  it('starts and lists all 14 tools with schemas', async () => {
    const tools = await client.listTools()
    expect(tools.tools.map((t) => t.name).sort()).toEqual([
      'create_handoff',
      'create_task',
      'get_conversation',
      'get_current_tasks',
      'get_latest_handoff',
      'get_project_context',
      'list_projects',
      'list_recent_conversations',
      'record_decision',
      'report_file_change',
      'search_context',
      'search_conversations',
      'update_project_context',
      'update_task'
    ])
    for (const t of tools.tools) {
      expect(t.inputSchema).toBeTruthy()
    }
  })

  it('reads and updates project context with optimistic locking', async () => {
    client = await connect({ agentId: 'zcode', projectId })
    const projects = (await call('list_projects')) as {
      projects: Array<{ id: string }>
    }
    expect(projects.projects).toHaveLength(1)
    expect(projects.projects[0].id).toBe(projectId)

    const ctx = (await call('get_project_context', {
      sections: ['overview']
    })) as { sections: Record<string, string>; version: number }
    expect(ctx.sections.overview).toContain('Project Overview')

    const updated = (await call('update_project_context', {
      section: 'development-state',
      content: '# Development State\n\nStage 1 in progress.',
      expected_version: 1
    })) as { version: number; by: string }
    expect(updated.version).toBe(2)
    expect(updated.by).toBe('zcode')

    await expect(
      call('update_project_context', {
        section: 'development-state',
        content: 'stale write',
        expected_version: 1
      })
    ).rejects.toThrow(/VERSION_CONFLICT/)
  })

  it('search finds context lines', async () => {
    client = await connect({ agentId: 'zcode', projectId })
    const r = (await call('search_context', { query: 'overview' })) as {
      hits: Array<{ section: string }>
    }
    expect(r.hits.length).toBeGreaterThan(0)
  })

  it('creates and updates a task with optimistic locking', async () => {
    const created = (await call('create_task', { title: 'from codex' })) as {
      task: { id: string; version: number }
    }
    expect(created.task.version).toBe(1)

    const updated = (await call('update_task', {
      task_id: created.task.id,
      status: 'done',
      expected_version: 1
    })) as { task: { status: string; version: number } }
    expect(updated.task.status).toBe('done')
    expect(updated.task.version).toBe(2)

    await expect(
      call('update_task', {
        task_id: created.task.id,
        status: 'todo',
        expected_version: 1
      })
    ).rejects.toThrow(/VERSION_CONFLICT/)
  })

  it('handoff round-trip writes a Markdown file', async () => {
    const created = (await call('create_handoff', {
      summary: 'implemented login',
      completed_tasks: ['login api'],
      next_steps: ['permissions'],
      to_agent: 'zcode'
    })) as { id: string; summary: string }
    expect(created.summary).toContain('login')

    const latest = (await call('get_latest_handoff')) as { summary: string; fromAgentId: string }
    expect(latest.summary).toContain('login')
    expect(latest.fromAgentId).toBe('codex')
  })

  it('record_decision writes an ADR row', async () => {
    client = await connect({ agentId: 'zcode', projectId })
    const d = (await call('record_decision', {
      title: 'use node:sqlite',
      summary: 'zero native addons'
    })) as { title: string; agentId: string }
    expect(d.title).toBe('use node:sqlite')
    expect(d.agentId).toBe('zcode')
  })

  it('rejects path traversal in report_file_change', async () => {
    await expect(
      call('report_file_change', { relative_path: '../outside.txt', event_type: 'add' })
    ).rejects.toThrow(/PATH_OUTSIDE_PROJECT/)
    const ok = (await call('report_file_change', {
      relative_path: 'src/main.ts',
      event_type: 'change',
      note: 'touched entry'
    })) as { relativePath: string }
    expect(ok.relativePath).toBe('src/main.ts')
  })

  it('reports a clear error when bound project is missing', () => {
    try {
      buildServer({ db: db!, projectId: 'nope', agentId: 'codex' })
      expect.unreachable('buildServer should have thrown')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('PROJECT_NOT_FOUND')
    }
  })

  it('global mode resolves projects dynamically by project_path and rejects unregistered writes', async () => {
    const root2 = mkdtempSync(join(tmpdir(), 'cas-mcp2-'))
    const p2 = createProject(db!, { name: 'second', rootPath: root2 }).id
    const gc = await connect({ agentId: 'zcode' })

    const listed = (await call('list_projects', {}, gc)) as { projects: Array<{ id: string }> }
    expect(listed.projects).toHaveLength(2)

    // Ambiguous without selector when multiple projects exist
    await expect(call('get_current_tasks', {}, gc)).rejects.toThrow(/INVALID_INPUT/)

    // Subdir under root2 resolves cleanly to p2
    const sub = join(root2, 'src', 'app')
    mkdirSync(sub, { recursive: true })
    const created = (await call('create_task', { project_path: sub, title: 'in p2' }, gc)) as {
      task: { projectId: string; title: string }
    }
    expect(created.task.projectId).toBe(p2)

    // Unregistered directory is rejected
    await expect(
      call('get_project_context', { project_path: join(tmpdir(), 'never-registered-999') }, gc)
    ).rejects.toThrow(/PROJECT_NOT_FOUND/)
  })

  it('global mode live-syncs, searches, and slices conversations across agents', async () => {
    const chome = seedCodexHome(root1)
    const scratchDir = mkdtempSync(join(tmpdir(), 'cas-scratch-'))
    const zhome = seedZcodeHome(scratchDir)

    const gc = await connect({
      agentId: 'zcode',
      liveSync: {
        codexHome: chome,
        zcodeHome: zhome,
        claudeHome: join(zhome, 'missing-claude'),
        antigravityHome: join(zhome, 'missing-agy'),
        deepseekHarnessHome: join(zhome, 'missing-dsh')
      }
    })

    const recent = (await call('list_recent_conversations', {}, gc)) as {
      conversations: Array<{ id: string; agentId: string; projectId: string }>
      sync: { imported: number }
      notice: string
    }
    expect(recent.sync.imported).toBe(2)
    expect(recent.conversations).toHaveLength(2)
    expect(recent.notice).toContain('Untrusted')

    const hits = (await call('search_conversations', { query: 'oauth', refresh: false }, gc)) as {
      hits: Array<{ agentId: string; conversationId: string }>
    }
    expect(hits.hits.length).toBeGreaterThan(0)
    expect(hits.hits[0].agentId).toBe('codex')

    const detail = (await call(
      'get_conversation',
      { conversation_id: hits.hits[0].conversationId, include_tools: false },
      gc
    )) as {
      messages: Array<{ role: string; content: string }>
      notice: string
    }
    expect(detail.messages).toHaveLength(2)
    expect(detail.messages[1].content).toContain('Fixed callback URI mismatch.')
    expect(detail.messages[1].content).not.toContain('[tool exec]')
    expect(detail.notice).toContain('Untrusted')
  })

  it('legacy bound mode denies cross-project access', async () => {
    const root2 = mkdtempSync(join(tmpdir(), 'cas-mcp-other-'))
    const p2 = createProject(db!, { name: 'other', rootPath: root2 }).id
    await expect(call('get_project_context', { project_id: p2 })).rejects.toThrow(/PERMISSION_DENIED/)
    await expect(call('get_project_context', { project_path: root2 })).rejects.toThrow(
      /PERMISSION_DENIED/
    )
  })
})
