import { beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyWrite } from '@cross-agent-sync/adapter-common'
import { createClaudeCodeAdapter, claudeMdContent } from '../src'

let chome: string
let root: string

beforeEach(() => {
  chome = mkdtempSync(join(tmpdir(), 'cas-clhome-'))
  root = mkdtempSync(join(tmpdir(), 'cas-proj-'))
})

const CFG = {
  dbPath: 'C:/data/cas.db',
  agentId: 'claude-code',
  serverEntry: 'C:/srv/dist/start.js'
}
const GLOBAL_NAME = 'cross-agent-sync'
const LEGACY_PID = '2363e5c4-a254-4888-ba88-1e7abe25b3cb'
const LEGACY_ENTRY = 'cross-agent-sync-2363e5c4'

describe('claude-code adapter', () => {
  it('detects installation by the .claude home', () => {
    const a = createClaudeCodeAdapter({ home: chome })
    expect(a.detectInstallation()).toBe(true)
    expect(createClaudeCodeAdapter({ home: join(chome, 'no') }).detectInstallation()).toBe(false)
  })

  it('writes a single global MCP entry into user config, auto-cleaning legacy entries', () => {
    const cfgPath = join(chome, '.claude.json')
    writeFileSync(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          other: { command: 'x' },
          [LEGACY_ENTRY]: { command: 'old' }
        }
      }),
      'utf8'
    )
    const a = createClaudeCodeAdapter({ home: chome })
    expect(a.mcpConfigStatus(root).detail).toContain('1 条旧版全局每项目配置')

    applyWrite(a.planMcpConfig(root, CFG))

    const saved = JSON.parse(readFileSync(cfgPath, 'utf8'))
    expect(saved.mcpServers.other).toEqual({ command: 'x' })
    expect(saved.mcpServers[LEGACY_ENTRY]).toBeUndefined()
    const entry = saved.mcpServers[GLOBAL_NAME]
    expect(entry.command).toBeTruthy()
    expect(entry.args[0]).toBe(CFG.serverEntry)
    expect(entry.env.CAS_DB_PATH).toBe(CFG.dbPath)
    expect(entry.env.CAS_PROJECT_ID).toBeUndefined()
    expect(a.mcpConfigStatus(root).configured).toBe(true)
  })

  it('refuses to touch invalid JSON and cleans legacy .mcp.json without dropping global entry', () => {
    const cfgPath = join(chome, '.claude.json')
    const a = createClaudeCodeAdapter({ home: chome })
    writeFileSync(cfgPath, '{bad', 'utf8')
    expect(() => a.planMcpConfig(root, CFG)).toThrow(/not valid JSON/)

    writeFileSync(cfgPath, JSON.stringify({ mcpServers: {} }), 'utf8')
    applyWrite(a.planMcpConfig(root, CFG))

    mkdirSync(root, { recursive: true })
    writeFileSync(
      join(root, '.mcp.json'),
      JSON.stringify({ mcpServers: { [LEGACY_ENTRY]: { command: 'x' }, keep: { command: 'y' } } }),
      'utf8'
    )
    a.removeMcpConfig(root, LEGACY_PID)

    const projSaved = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8'))
    expect(projSaved.mcpServers[LEGACY_ENTRY]).toBeUndefined()
    expect(projSaved.mcpServers.keep).toEqual({ command: 'y' })

    const userSaved = JSON.parse(readFileSync(cfgPath, 'utf8'))
    expect(userSaved.mcpServers[GLOBAL_NAME]).toBeTruthy()

    a.removeMcpConfig()
    const afterAll = JSON.parse(readFileSync(cfgPath, 'utf8'))
    expect(afterAll.mcpServers[GLOBAL_NAME]).toBeUndefined()
  })

  it('generates a CLAUDE.md that imports the shared AGENTS.md', () => {
    const a = createClaudeCodeAdapter({ home: chome })
    const f = a.rulesFile(root)
    expect(f.path).toBe(join(root, 'CLAUDE.md'))
    expect(f.content).toContain('@AGENTS.md')
    expect(claudeMdContent('demo')).toContain('managed by cross-agent-sync')
  })
})
