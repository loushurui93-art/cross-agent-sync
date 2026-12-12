import { beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import zlib from 'node:zlib'
import { createDatabase, type Db } from '@cross-agent-sync/database'
import { createProject, createTask, createHandoff, saveContext, getLatestHandoff } from '@cross-agent-sync/core'
import { GLOBAL_PROJECT_ID } from '@cross-agent-sync/shared'
import {
  assignConversationProject,
  buildResumeContextPack,
  createHandoffFromConversation,
  getConversation,
  importConversation,
  importProjectConversations,
  listAntigravitySessions,
  listConversations,
  listDeepSeekHarnessSessions,
  listMessages,
  listMessagesSlice,
  listRecentConversations,
  loadAntigravitySession,
  loadClaudeSession,
  loadCodexThread,
  loadDeepSeekHarnessSession,
  loadZcodeSession,
  cleanCodexUserText,
  makeTitle,
  searchMessages,
  syncAllConversationsAsync,
  syncRecentFromSources
} from '../src'

let db: Db
let projectDir: string
let projectId: string

beforeEach(() => {
  db?.close()
  db = createDatabase(':memory:')
  projectDir = mkdtempSync(join(tmpdir(), 'cas-conv-'))
  projectId = createProject(db, { name: 'demo', rootPath: projectDir }).id
})

// ---------------------------------------------------------------- fixtures

function seedZcodeDb(path: string, cwd: string): string {
  const s = new DatabaseSync(path)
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
  const sid = 'sess_fix_0001'
  s.prepare(
    'INSERT INTO session (id, project_id, slug, directory, path, title, version, time_created, time_updated) ' +
      "VALUES (?, 'p', 's', ?, ?, '修复登录超时', '3.18', 1760000000000, 1760000100000)"
  ).run(sid, cwd, cwd)
  const msg = (id: string, data: unknown, seq: number): void => {
    s.prepare(
      'INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, 1760000001000, 1760000001000, ?, ?)'
    ).run(id, sid, JSON.stringify(data), seq)
  }
  const part = (id: string, mid: string, data: unknown, seq: number): void => {
    s.prepare(
      'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, 1760000001000, 1760000001000, ?, ?)'
    ).run(id, mid, sid, JSON.stringify(data), seq)
  }

  // genuine user prompt
  msg('m1', { role: 'user', semantics: { origin: 'real_user', kind: 'user_prompt' } }, 0)
  part('p1', 'm1', { type: 'text', text: '帮我修复登录超时问题' }, 0)
  // injected system reminder — must be filtered out
  msg('m2', { role: 'user', synthetic: true, semantics: { origin: 'agent_runtime' } }, 1)
  part('p2', 'm2', { type: 'text', text: 'system reminder' }, 0)
  // assistant with tool + text
  msg('m3', { role: 'assistant', modelId: 'GLM-5.3' }, 2)
  part('p3', 'm3', { type: 'tool', callID: 'c1', tool: 'Bash', state: { status: 'completed', input: { command: 'npm test' }, output: '2 passed' } }, 0)
  part('p4', 'm3', { type: 'text', text: '测试全部通过，问题已修复。' }, 1)
  s.close()
  return sid
}

function writeCodexRollout(dir: string, cwd: string): string {
  const ymd = join(dir, '2026', '11', '16')
  mkdirSync(ymd, { recursive: true })
  const id = '0123456789abcdef0123456789abcdef'
  const path = join(ymd, `rollout-2026-11-16T10-00-00-${id}.jsonl`)
  const lines = [
    { timestamp: '2026-11-16T10:00:00.000Z', type: 'session_meta', payload: { id, cwd, cli_version: '0.159.2' } },
    { timestamp: '2026-11-16T10:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'add a retry policy' }] } },
    { timestamp: '2026-11-16T10:00:02.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'call_x', name: 'exec', arguments: '{"command":"ls"}' } },
    { timestamp: '2026-11-16T10:00:03.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_x', output: [{ type: 'input_text', text: 'src/' }] } },
    { timestamp: '2026-11-16T10:00:04.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Added retry with backoff.' }] } }
  ]
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')
  return path
}

// ---------------------------------------------------------------- tests

describe('zcode source', () => {
  it('filters injected messages and keeps tool summaries', () => {
    const sid = seedZcodeDb(join(projectDir, 'zcode.db'), projectDir)
    const conv = loadZcodeSession(join(projectDir, 'zcode.db'), sid)
    expect(conv.title).toContain('登录超时')
    expect(conv.messages).toHaveLength(2) // m2 filtered
    expect(conv.messages[0]!.parts![0]!.text).toContain('修复登录超时')
    const tool = conv.messages[1]!.parts!.find((p) => p.type === 'tool-call')
    expect(tool?.text).toContain('npm test')
  })
})

describe('claude source', () => {
  it('skips sidechains and thinking blocks, keeps text + tool pairs', () => {
    const dir = join(projectDir, 'claude-proj')
    const encoded = 'C--Users-LSR-Desktop-test'
    mkdirSync(join(projectDir, '.claude-home', 'projects', encoded), { recursive: true })
    const path = join(projectDir, '.claude-home', 'projects', encoded, 'abc123.jsonl')
    const cwd = 'C:\\Users\\LSR\\Desktop\\test'
    const lines = [
      { type: 'ai-title', title: '修 bug', sessionId: 'abc123' },
      {
        type: 'user',
        cwd,
        timestamp: '2026-11-17T01:00:00.000Z',
        message: { role: 'user', content: 'why is login failing' }
      },
      { type: 'mode', mode: 'normal' },
      {
        type: 'assistant',
        isSidechain: true,
        message: { role: 'assistant', content: [{ type: 'text', text: 'internal sidechain noise' }] }
      },
      {
        type: 'assistant',
        timestamp: '2026-11-17T01:00:05.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hidden reasoning' },
            { type: 'tool_use', name: 'Bash', input: { command: 'grep -rn login src' } },
            { type: 'text', text: 'Found the null check bug.' }
          ]
        }
      },
      {
        type: 'user',
        cwd,
        message: { role: 'user', content: [{ type: 'tool_result', content: 'src/login.ts:1' }] }
      }
    ]
    writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')

    const conv = loadClaudeSession(path)
    expect(conv.title).toBe('修 bug')
    // sidechain skipped; tool_result folds into the assistant turn context
    expect(conv.messages.length).toBeGreaterThanOrEqual(2)
    expect(conv.messages[0]!.parts![0]!.text).toContain('login failing')
    const all = conv.messages.flatMap((m) => m.parts ?? [])
    expect(all.some((p) => p.text?.includes('Bash'))).toBe(true)
    expect(all.some((p) => p.text?.includes('null check'))).toBe(true)
    expect(all.every((p) => !p.text?.includes('hidden reasoning'))).toBe(true)
    expect(all.every((p) => !p.text?.includes('sidechain noise'))).toBe(true)
  })
})

describe('readability cleaning', () => {
  it('strips environment/instruction/attachment boilerplate from user text', () => {
    const dirty = [
      '# AGENTS.md instructions for C:\\proj\\demo',
      '',
      '<INSTRUCTIONS>',
      'Apply the following coding-agent behavioral guidelines...',
      '</INSTRUCTIONS>',
      '',
      '<environment_context>',
      '  <cwd>C:\\Users\\LSR\\Downloads</cwd>',
      '  <shell>powershell</shell>',
      '</environment_context>',
      '',
      '帮我分析实验数据'
    ].join('\n')
    expect(cleanCodexUserText(dirty)).toBe('帮我分析实验数据')
  })

  it('attachment headers keep the file list but drop the hashtag noise', () => {
    const dirty = [
      '# Files mentioned by the user:',
      '',
      '## 实验1-2026-09.pdf: C:/Users/LSR/Downloads/实验1.pdf',
      '总结一下要点'
    ].join('\n')
    const cleaned = cleanCodexUserText(dirty)
    expect(cleaned).toContain('实验1-2026-09.pdf')
    expect(cleaned).not.toContain('# Files mentioned')
    expect(cleaned).toContain('总结一下要点')
  })

  it('makeTitle collapses whitespace and caps length', () => {
    expect(makeTitle('  你好，\n\n世界  ')).toBe('你好， 世界')
    expect(makeTitle('x'.repeat(200)).length).toBe(80)
    expect(makeTitle('')).toBe('(untitled)')
  })
})

describe('codex source', () => {
  it('pairs tool calls with outputs and orders turns', () => {
    const path = writeCodexRollout(projectDir, projectDir)
    const conv = loadCodexThread(path)
    expect(conv.messages).toHaveLength(2) // user + assistant(with tool result)
    expect(conv.messages[0]!.parts![0]!.text).toContain('retry policy')
    const toolResult = conv.messages[1]!.parts!.find((p) => p.type === 'tool-result')
    expect(toolResult?.text).toContain('exec')
    expect(conv.messages[1]!.parts!.some((p) => p.text?.includes('backoff'))).toBe(true)
  })
})

describe('import + dedup + search', () => {
  it('imports once, skips duplicates, and FTS finds content', () => {
    const sid = seedZcodeDb(join(projectDir, 'zcode.db'), projectDir)
    const conv = loadZcodeSession(join(projectDir, 'zcode.db'), sid)

    const r1 = importConversation(db, projectId, 'zcode', conv)
    expect(r1.imported).toBe(true)

    const r2 = importConversation(db, projectId, 'zcode', conv)
    expect(r2.imported).toBe(false)
    expect(r2.reason).toBe('already-imported')

    const rows = listConversations(db, projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0].messageCount).toBe(2)
    expect(rows[0].agentId).toBe('zcode')

    const hits = searchMessages(db, { query: '登录超时' })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0].agentId).toBe('zcode')
    expect(hits[0].snippet).toBeTruthy()

    const none = searchMessages(db, { query: 'zzz_no_such_word' })
    expect(none).toHaveLength(0)

    const msgs = listMessages(db, rows[0].id)
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(rows[0].cwd).toBe(projectDir)
    expect(rows[0].updatedAt).toBeTruthy()
  })

  it('lists recent conversations, resolves by id/externalId, and slices/cleans messages', () => {
    const convId = importConversation(db, projectId, 'codex', {
      externalId: 'ext-slice-1',
      title: 'Slice Test',
      sourcePath: 'C:/tmp/rollout.jsonl',
      cwd: projectDir,
      startedAt: 1760000000000,
      updatedAt: 1760000050000,
      messages: [
        { role: 'user', parts: [{ type: 'text', text: 'first question' }], sequence: 0, timestamp: 1760000001000 },
        {
          role: 'assistant',
          parts: [
            { type: 'tool-call', text: '[tool Bash] ls -la' },
            { type: 'text', text: 'tool finished cleanly' }
          ],
          sequence: 1,
          timestamp: 1760000002000
        },
        { role: 'user', parts: [{ type: 'text', text: 'x'.repeat(500) }], sequence: 2, timestamp: 1760000003000 }
      ]
    }).conversationId!

    const found = getConversation(db, 'ext-slice-1')
    expect(found?.id).toBe(convId)
    expect(listRecentConversations(db, { cwdPrefix: projectDir })).toHaveLength(1)

    const tail = listMessagesSlice(db, convId, {
      mode: 'tail',
      limit: 2,
      includeTools: false,
      maxCharsPerMessage: 250
    })
    expect(tail.totalMessages).toBe(3)
    expect(tail.returnedCount).toBe(2)
    expect(tail.hasMoreBefore).toBe(true)
    expect(tail.hasMoreAfter).toBe(false)
    expect(tail.messages[0].content).not.toContain('[tool Bash]')
    expect(tail.messages[0].content).toContain('tool finished cleanly')
    expect(tail.messages[1].truncated).toBe(true)
    expect(tail.messages[1].content).toContain('original length 500 chars')
  })

  it('live-syncs incrementally across matched projects and __global__', () => {
    const zhome = mkdtempSync(join(tmpdir(), 'cas-lz-'))
    mkdirSync(join(zhome, 'cli', 'db'), { recursive: true })
    seedZcodeDb(join(zhome, 'cli', 'db', 'db.sqlite'), projectDir)
    seedOtherCwd(zhome) // D:/elsewhere -> __global__

    const chome = mkdtempSync(join(tmpdir(), 'cas-lc-'))
    writeCodexRolloutIn(chome, projectDir)

    const r1 = syncRecentFromSources(db, {
      zcodeHome: zhome,
      codexHome: chome,
      claudeHome: join(zhome, 'no-claude'),
      antigravityHome: join(zhome, 'no-agy'),
      deepseekHarnessHome: join(zhome, 'no-dsh')
    })
    expect(r1.throttled).toBe(false)
    expect(r1.imported).toBe(3)

    const globalConvs = listRecentConversations(db, { projectId: GLOBAL_PROJECT_ID })
    expect(globalConvs).toHaveLength(1)
    expect(globalConvs[0].cwd).toBe('D:/elsewhere')

    // Throttled inside minIntervalMs
    const r2 = syncRecentFromSources(db, {
      zcodeHome: zhome,
      codexHome: chome,
      claudeHome: join(zhome, 'no-claude'),
      antigravityHome: join(zhome, 'no-agy'),
      deepseekHarnessHome: join(zhome, 'no-dsh')
    })
    expect(r2.throttled).toBe(true)

    // Forced resync skips unchanged conversations
    const r3 = syncRecentFromSources(db, {
      zcodeHome: zhome,
      codexHome: chome,
      claudeHome: join(zhome, 'no-claude'),
      antigravityHome: join(zhome, 'no-agy'),
      deepseekHarnessHome: join(zhome, 'no-dsh'),
      force: true
    })
    expect(r3.throttled).toBe(false)
    expect(r3.imported).toBe(0)
    expect(r3.updated).toBe(0)
  })

  it('syncAllConversationsAsync reports progress and assigns projects', async () => {
    const zhome = mkdtempSync(join(tmpdir(), 'cas-az-'))
    mkdirSync(join(zhome, 'cli', 'db'), { recursive: true })
    seedZcodeDb(join(zhome, 'cli', 'db', 'db.sqlite'), projectDir)
    seedOtherCwd(zhome)

    const events: number[] = []
    const r1 = await syncAllConversationsAsync(db, {
      zcodeHome: zhome,
      codexHome: join(zhome, 'no-codex'),
      claudeHome: join(zhome, 'no-claude'),
      antigravityHome: join(zhome, 'no-agy'),
      deepseekHarnessHome: join(zhome, 'no-dsh'),
      onProgress: (p) => events.push(p.done)
    })
    expect(r1.imported).toBe(2)
    expect(events).toEqual([0, 1, 2])

    const globalRow = listRecentConversations(db, { projectId: GLOBAL_PROJECT_ID })[0]!
    const assigned = assignConversationProject(db, globalRow.id, projectId)
    expect(assigned.projectId).toBe(projectId)
    expect(() => assignConversationProject(db, globalRow.id, 'no-such-project')).toThrow()
    const unlinked = assignConversationProject(db, globalRow.id, GLOBAL_PROJECT_ID)
    expect(unlinked.projectId).toBe(GLOBAL_PROJECT_ID)
  })

  it('builds a token-budgeted Resume Context Pack and creates handoff from conversation', () => {
    saveContext(db, { projectId, type: 'overview', content: '# Demo\nCross-agent sync engine.' })
    createTask(db, { projectId, title: 'Finish Stage 2 UI' })
    createHandoff(db, { projectId, summary: 'Stage 1 shipped', fromAgent: 'codex' })

    const convId = importConversation(db, GLOBAL_PROJECT_ID, 'codex', {
      externalId: 'ext-pack-1',
      title: 'Fix auth redirect',
      sourcePath: 'C:/tmp/pack.jsonl',
      cwd: 'D:/scratch/exp',
      startedAt: 1760000000000,
      updatedAt: 1760000050000,
      messages: [
        { role: 'user', parts: [{ type: 'text', text: 'check oauth redirect' }], sequence: 0, timestamp: 1760000001000 },
        {
          role: 'assistant',
          parts: [
            { type: 'tool-call', text: '[tool Bash] grep oauth' },
            { type: 'text', text: 'Found redirect URI mismatch.' }
          ],
          sequence: 1,
          timestamp: 1760000002000
        }
      ]
    }).conversationId!

    // Unattached conversation pack works without project context
    const globalPack = buildResumeContextPack(db, { conversationId: convId })
    expect(globalPack.projectName).toBeNull()
    expect(globalPack.markdown).toContain(`会话 ID**：${convId}`)
    expect(globalPack.markdown).toContain('不可信历史参考数据')
    expect(globalPack.markdown).toContain('Found redirect URI mismatch.')
    expect(globalPack.markdown).not.toContain('[tool Bash]')
    expect(globalPack.markdown).toContain(
      '如果需要了解更早的讨论细节或工具执行输出，请用 cross-agent-sync 的 search_conversations / get_conversation 查询原会话的完整历史。'
    )

    // Project-attached pack includes overview, tasks, latest handoff & git info
    const projPack = buildResumeContextPack(db, {
      conversationId: convId,
      projectId,
      gitSummary: { isRepo: true, branch: 'main', clean: false, changedFiles: ['src/app.ts'] }
    })
    expect(projPack.projectName).toBe('demo')
    expect(projPack.markdown).toContain('Finish Stage 2 UI')
    expect(projPack.markdown).toContain('Stage 1 shipped')
    expect(projPack.markdown).toContain('Cross-agent sync engine.')
    expect(projPack.markdown).toContain('src/app.ts')

    // Converting global conversation to project handoff also links it to the project
    const h = createHandoffFromConversation(db, {
      conversationId: convId,
      projectId,
      toAgent: 'zcode'
    })
    expect(h.fromAgentId).toBe('codex')
    expect(getLatestHandoff(db, projectId)?.summary).toContain('Fix auth redirect')
    expect(getConversation(db, convId)?.projectId).toBe(projectId)
  })
})

describe('project import orchestration', () => {
  it('picks only sessions whose cwd belongs to the project', async () => {
    const zhome = mkdtempSync(join(tmpdir(), 'cas-zhome-'))
    mkdirSync(join(zhome, 'cli', 'db'), { recursive: true })
    seedZcodeDb(join(zhome, 'cli', 'db', 'db.sqlite'), projectDir) // matches
    seedOtherCwd(zhome)

    const chome = mkdtempSync(join(tmpdir(), 'cas-chome-'))
    writeCodexRolloutIn(chome, projectDir) // matches
    writeCodexRolloutIn(chome, 'D:/elsewhere') // must be filtered out

    const summary = await importProjectConversations(
      db,
      { id: projectId, rootPath: projectDir },
      {
        zcodeHome: zhome,
        codexHome: chome,
        claudeHome: join(zhome, 'no-claude'),
        antigravityHome: join(zhome, 'no-agy'),
        deepseekHarnessHome: join(zhome, 'no-dsh')
      }
    )
    expect(summary.found.zcode).toBe(1)
    expect(summary.found.codex).toBe(1)
    expect(summary.zcode.imported).toBe(1)
    expect(summary.codex.imported).toBe(1)

    const all = listConversations(db, projectId)
    expect(all).toHaveLength(2)
    expect(new Set(all.map((c) => c.agentId))).toEqual(new Set(['zcode', 'codex']))
  })
})

describe('antigravity & deepseek-harness sources', () => {
  it('lists and loads Antigravity transcripts, excluding subagents and extracting <USER_REQUEST>', () => {
    const agyHome = mkdtempSync(join(tmpdir(), 'cas-agysrc-'))
    const dbPath = join(agyHome, 'conversation_summaries.db')
    const sumDb = new DatabaseSync(dbPath)
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT "",
        workspace_uris TEXT NOT NULL,
        last_modified_time TEXT NOT NULL,
        parent_conversation_id TEXT NOT NULL DEFAULT "",
        nesting_depth INTEGER NOT NULL DEFAULT 0
      );
    `)

    const topId = '11111111-1111-1111-1111-111111111111'
    const subId = '22222222-2222-2222-2222-222222222222'
    const uri = pathToFileURL(projectDir).href
    sumDb
      .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)')
      .run(topId, 'Auth Refactor', JSON.stringify([uri]), '2026-12-10 08:00:31+00:00', '', 0)
    sumDb
      .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)')
      .run(subId, 'Subagent Task', JSON.stringify([uri]), '2026-12-10 08:05:00+00:00', topId, 1)
    sumDb.close()

    const writeLogs = (cid: string, lines: object[]): void => {
      const logs = join(agyHome, 'brain', cid, '.system_generated', 'logs')
      mkdirSync(logs, { recursive: true })
      writeFileSync(
        join(logs, 'transcript_full.jsonl'),
        lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
        'utf8'
      )
    }

    writeLogs(topId, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-10T08:00:00Z',
        content:
          '<USER_REQUEST>\nFix OAuth login callback\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nignore me\n</ADDITIONAL_METADATA>'
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-10T08:00:05Z',
        thinking: 'internal reasoning must be omitted',
        tool_calls: [{ name: 'read_file', args: { Path: 'src/auth.ts' } }]
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-10T08:00:06Z',
        content: 'Created At: 2026-12-10T16:00:06+08:00\nCompleted At: 2026-12-10T16:00:07+08:00\nCallback port mismatch on line 42'
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-10T08:00:10Z',
        content: 'Updated the OAuth callback port handling.'
      }
    ])
    writeLogs(subId, [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'subagent prompt' }
    ])

    const list = listAntigravitySessions(agyHome, projectDir)
    expect(list).toHaveLength(1)
    expect(list[0].externalId).toBe(topId)
    expect(list[0].title).toBe('Auth Refactor')

    const conv = loadAntigravitySession(list[0].sourcePath, list[0])
    expect(conv.messages).toHaveLength(2)
    expect(conv.messages[0].role).toBe('user')
    expect(conv.messages[0].parts?.[0].text).toBe('Fix OAuth login callback')
    const asstParts = conv.messages[1].parts ?? []
    expect(asstParts.some((p) => p.type === 'tool-call' && p.text?.includes('[tool read_file]'))).toBe(true)
    expect(asstParts.some((p) => p.type === 'tool-result' && p.text?.includes('→ Callback port mismatch'))).toBe(true)
    expect(asstParts.some((p) => p.type === 'text' && p.text === 'Updated the OAuth callback port handling.')).toBe(true)
  })

  it('decodes multi-frame zstd DeepSeek Harness logs and syncs both new agents', () => {
    const dshHome = mkdtempSync(join(tmpdir(), 'cas-dshsrc-'))
    const mainDir = join(dshHome, 'sessions', 'proj', 'session-main-1')
    const subDir = join(dshHome, 'sessions', 'proj', 'session-sub-1')
    mkdirSync(mainDir, { recursive: true })
    mkdirSync(subDir, { recursive: true })

    const frame1 = Buffer.from(
      JSON.stringify({
        type: 'session',
        version: 4,
        id: 'session-main-1',
        createdAt: 1760000000000,
        cwd: projectDir,
        delegationDepth: 0
      }) + '\n',
      'utf8'
    )
    const frame2 = Buffer.from(
      [
        JSON.stringify({
          type: 'user/message',
          time: 1760000001000,
          data: {
            source: { kind: 'runtime-context' },
            content: [{ type: 'text', text: 'injected runtime context' }]
          }
        }),
        JSON.stringify({
          type: 'user/message',
          time: 1760000002000,
          data: {
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'Build a healthcheck CLI' }]
          }
        }),
        JSON.stringify({
          type: 'session/title',
          time: 1760000003000,
          data: { title: 'Healthcheck CLI Setup' }
        }),
        JSON.stringify({
          type: 'assistant/message',
          time: 1760000004000,
          data: {
            message: {
              role: 'assistant',
              content: [
                { type: 'reasoning', text: 'internal thoughts omitted' },
                { type: 'text', text: 'Checking existing scripts:' }
              ]
            }
          }
        }),
        JSON.stringify({
          type: 'tool/call',
          time: 1760000005000,
          data: { name: 'bash', arguments: '{"cmd":"ls"}' }
        }),
        JSON.stringify({
          type: 'tool/result',
          time: 1760000006000,
          data: { message: { content: [{ type: 'text', text: 'package.json\nsrc/' }] } }
        }),
        JSON.stringify({
          type: 'assistant/message',
          time: 1760000007000,
          data: {
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'Healthcheck CLI is ready.' }]
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )

    const concat = Buffer.concat([zlib.zstdCompressSync(frame1), zlib.zstdCompressSync(frame2)])
    writeFileSync(join(mainDir, 'session.v4.jsonl.zstd'), concat)

    // Subagent session must be skipped
    const subFrame = Buffer.from(
      JSON.stringify({
        type: 'session',
        version: 4,
        id: 'session-sub-1',
        createdAt: 1760000000000,
        cwd: projectDir,
        delegationDepth: 1
      }) + '\n',
      'utf8'
    )
    writeFileSync(join(subDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(subFrame))

    const list = listDeepSeekHarnessSessions(dshHome, projectDir)
    expect(list).toHaveLength(1)
    expect(list[0].externalId).toBe('session-main-1')

    const conv = loadDeepSeekHarnessSession(list[0].sourcePath, list[0])
    expect(conv.title).toBe('Healthcheck CLI Setup')
    expect(conv.messages).toHaveLength(3)
    expect(conv.messages[0].parts?.[0].text).toBe('Build a healthcheck CLI')
    expect(conv.messages[1].parts?.map((p) => p.text).join('\n')).not.toContain('internal thoughts')
    expect(conv.messages[1].parts?.some((p) => p.text?.includes('[tool bash]'))).toBe(true)
    expect(conv.messages[2].parts?.[0].text).toBe('Healthcheck CLI is ready.')

    const synced = syncRecentFromSources(db, {
      zcodeHome: join(dshHome, 'no-z'),
      codexHome: join(dshHome, 'no-c'),
      claudeHome: join(dshHome, 'no-cl'),
      antigravityHome: join(dshHome, 'no-agy'),
      deepseekHarnessHome: dshHome
    })
    expect(synced.imported).toBe(1)
    const rows = listRecentConversations(db, { agentId: 'deepseek-harness' })
    expect(rows).toHaveLength(1)
    expect(rows[0].title).toBe('Healthcheck CLI Setup')
    expect(rows[0].projectId).toBe(projectId)
  })
})

function seedOtherCwd(zhome: string): void {
  // second session in a different cwd — must be ignored by project import
  const s = new DatabaseSync(join(zhome, 'cli', 'db', 'db.sqlite'))
  const sid = 'sess_other_02'
  s.prepare(
    'INSERT INTO session (id, project_id, slug, directory, path, title, version, time_created, time_updated) ' +
      "VALUES (?, 'p', 's', 'D:/elsewhere', 'D:/elsewhere', 'other', '3.18', 1760000000000, 1760000000000)"
  ).run(sid)
  s.prepare(
    'INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, 1, 1, ?, 0)'
  ).run('mo1', sid, JSON.stringify({ role: 'user', semantics: { origin: 'real_user' } }))
  s.prepare(
    'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, 1, 1, ?, 0)'
  ).run('po1', 'mo1', sid, JSON.stringify({ type: 'text', text: 'other cwd' }))
  s.close()
}

function writeCodexRolloutIn(chome: string, cwd: string): void {
  const ymd = join(chome, 'sessions', '2026', '11', '16')
  mkdirSync(ymd, { recursive: true })
  const id = `rollout-x-${cwd.length}${Date.now()}xxxxxxxxxxxxxxxxxxxxxxxx`.slice(0, 32)
  writeFileSync(
    join(ymd, `rollout-2026-11-16T11-00-00-${id}.jsonl`),
    [
      JSON.stringify({ timestamp: '2026-11-16T11:00:00.000Z', type: 'session_meta', payload: { id, cwd } }),
      JSON.stringify({
        timestamp: '2026-11-16T11:00:01.000Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `work in ${cwd}` }] }
      })
    ].join('\n') + '\n',
    'utf8'
  )
}
