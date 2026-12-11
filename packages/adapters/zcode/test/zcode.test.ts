import { beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyWrite } from '@cross-agent-sync/adapter-common'
import { createZcodeAdapter } from '../src'

let zhome: string
let root: string

beforeEach(() => {
  zhome = mkdtempSync(join(tmpdir(), 'cas-zhome-'))
  root = mkdtempSync(join(tmpdir(), 'cas-proj-'))
})

const CFG = {
  dbPath: 'C:/data/cas.db',
  agentId: 'zcode',
  serverEntry: 'C:/srv/dist/start.js'
}

const USER_CONFIG = (home: string): string => join(home, 'cli', 'config.json')
const GLOBAL_NAME = 'cross-agent-sync'
const LEGACY_PID = '2363e5c4-a254-4888-ba88-1e7abe25b3cb'
const LEGACY_ENTRY = 'cross-agent-sync-2363e5c4'

describe('zcode adapter', () => {
  it('detects installation by the .zcode home', () => {
    const a = createZcodeAdapter({ home: zhome })
    expect(a.detectInstallation()).toBe(true)
    expect(createZcodeAdapter({ home: join(zhome, 'missing') }).detectInstallation()).toBe(false)
  })

  it('writes a single global entry into USER-level config, preserving existing keys', () => {
    mkdirSync(join(zhome, 'cli'), { recursive: true })
    writeFileSync(
      USER_CONFIG(zhome),
      JSON.stringify({ plugins: { keep: true }, mcp: { servers: { other: { command: 'x' } } } }),
      'utf8'
    )
    const a = createZcodeAdapter({ home: zhome })
    applyWrite(a.planMcpConfig(root, CFG))

    const saved = JSON.parse(readFileSync(USER_CONFIG(zhome), 'utf8'))
    expect(saved.plugins.keep).toBe(true)
    expect(saved.mcp.servers.other).toEqual({ command: 'x' })
    const entry = saved.mcp.servers[GLOBAL_NAME]
    expect(entry.type).toBe('stdio')
    expect(entry.args[0]).toBe(CFG.serverEntry)
    expect(entry.env.CAS_DB_PATH).toBe(CFG.dbPath)
    expect(entry.env.CAS_PROJECT_ID).toBeUndefined()
    // strict schema: no unknown keys
    expect(Object.keys(entry).sort()).toEqual(['args', 'command', 'env', 'type'])
    expect(a.mcpConfigStatus(root).configured).toBe(true)
  })

  it('auto-cleans legacy per-project entries while upgrading to global entry', () => {
    mkdirSync(join(zhome, 'cli'), { recursive: true })
    writeFileSync(
      USER_CONFIG(zhome),
      JSON.stringify({
        mcp: {
          servers: {
            [LEGACY_ENTRY]: { command: 'old' },
            'cross-agent-sync-99aaaaaa': { command: 'old2' },
            keepOther: { command: 'z' }
          }
        }
      }),
      'utf8'
    )
    const a = createZcodeAdapter({ home: zhome })
    expect(a.mcpConfigStatus(root).detail).toContain('2 条旧版每项目配置')

    applyWrite(a.planMcpConfig(root, CFG))
    const saved = JSON.parse(readFileSync(USER_CONFIG(zhome), 'utf8'))
    expect(saved.mcp.servers[LEGACY_ENTRY]).toBeUndefined()
    expect(saved.mcp.servers['cross-agent-sync-99aaaaaa']).toBeUndefined()
    expect(saved.mcp.servers.keepOther).toEqual({ command: 'z' })
    expect(saved.mcp.servers[GLOBAL_NAME]).toBeTruthy()
    expect(a.mcpConfigStatus(root).detail).toBeUndefined()
  })

  it('refuses to touch an invalid JSON config', () => {
    mkdirSync(join(zhome, 'cli'), { recursive: true })
    writeFileSync(USER_CONFIG(zhome), '{broken', 'utf8')
    const a = createZcodeAdapter({ home: zhome })
    expect(() => a.planMcpConfig(root, CFG)).toThrow(/not valid JSON/)
  })

  it('removeMcpConfig with projectId removes only legacy entry and keeps global server intact', () => {
    mkdirSync(join(zhome, 'cli'), { recursive: true })
    const a = createZcodeAdapter({ home: zhome })
    applyWrite(a.planMcpConfig(root, CFG))
    const parsed = JSON.parse(readFileSync(USER_CONFIG(zhome), 'utf8'))
    parsed.mcp.servers[LEGACY_ENTRY] = { command: 'legacy' }
    writeFileSync(USER_CONFIG(zhome), JSON.stringify(parsed), 'utf8')

    a.removeMcpConfig(root, LEGACY_PID)
    const afterProj = JSON.parse(readFileSync(USER_CONFIG(zhome), 'utf8'))
    expect(afterProj.mcp.servers[LEGACY_ENTRY]).toBeUndefined()
    expect(afterProj.mcp.servers[GLOBAL_NAME]).toBeTruthy()

    // Removing without projectId cleans the global entry too
    a.removeMcpConfig()
    const afterAll = JSON.parse(readFileSync(USER_CONFIG(zhome), 'utf8'))
    expect(afterAll.mcp.servers[GLOBAL_NAME]).toBeUndefined()
    expect(existsSync(USER_CONFIG(zhome))).toBe(true)
  })

  it('generates an AGENTS.md rules file', () => {
    const a = createZcodeAdapter({ home: zhome })
    const f = a.rulesFile(root)
    expect(f.path).toBe(join(root, 'AGENTS.md'))
    expect(f.content).toContain('cross-agent-sync')
    expect(f.content).toContain('list_recent_conversations')
  })
})
