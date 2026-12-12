import { beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyWrite } from '@cross-agent-sync/adapter-common'
import { createAntigravityAdapter } from '../src'

let dataDir: string
let configDir: string
let root: string

beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), 'cas-agyhome-'))
  dataDir = join(base, 'antigravity')
  configDir = join(base, 'config')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(configDir, { recursive: true })
  root = mkdtempSync(join(tmpdir(), 'cas-proj-'))
})

const CFG = {
  dbPath: 'C:/data/cas.db',
  agentId: 'antigravity',
  serverEntry: 'C:/srv/dist/start.js'
}
const GLOBAL_NAME = 'cross-agent-sync'
const LEGACY_PID = '2363e5c4-a254-4888-ba88-1e7abe25b3cb'
const LEGACY_ENTRY = 'cross-agent-sync-2363e5c4'

describe('antigravity adapter', () => {
  it('detects installation by antigravity dataDir or configDir', () => {
    expect(createAntigravityAdapter({ dataDir, configDir }).detectInstallation()).toBe(true)
    expect(
      createAntigravityAdapter({
        dataDir: join(dataDir, 'missing'),
        configDir: join(configDir, 'missing')
      }).detectInstallation()
    ).toBe(false)
  })

  it('handles missing and 0-byte mcp_config.json cleanly', () => {
    const a = createAntigravityAdapter({ dataDir, configDir })
    const cfgPath = join(configDir, 'mcp_config.json')

    // Missing file
    expect(a.mcpConfigStatus().configured).toBe(false)
    applyWrite(a.planMcpConfig(root, CFG))
    expect(a.mcpConfigStatus().configured).toBe(true)

    // 0-byte / whitespace-only file (verified on fresh Antigravity installs)
    writeFileSync(cfgPath, '', 'utf8')
    expect(a.mcpConfigStatus().configured).toBe(false)
    applyWrite(a.planMcpConfig(root, CFG))
    const saved = JSON.parse(readFileSync(cfgPath, 'utf8'))
    expect(saved.mcpServers[GLOBAL_NAME].args[0]).toBe(CFG.serverEntry)
    expect(saved.mcpServers[GLOBAL_NAME].env.CAS_AGENT_ID).toBe('antigravity')

    writeFileSync(cfgPath, '   \n\t  ', 'utf8')
    applyWrite(a.planMcpConfig(root, CFG))
    expect(a.mcpConfigStatus().configured).toBe(true)
  })

  it('preserves existing servers, cleans legacy entries, and rejects malformed JSON', () => {
    const cfgPath = join(configDir, 'mcp_config.json')
    const a = createAntigravityAdapter({ dataDir, configDir })

    writeFileSync(cfgPath, '{bad json', 'utf8')
    expect(() => a.planMcpConfig(root, CFG)).toThrow(/not valid JSON/)

    writeFileSync(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          other: { command: 'node', args: ['other.js'] },
          [LEGACY_ENTRY]: { command: 'old' }
        }
      }),
      'utf8'
    )
    expect(a.mcpConfigStatus().detail).toContain('1 条旧版每项目配置')

    applyWrite(a.planMcpConfig(root, CFG))
    const saved = JSON.parse(readFileSync(cfgPath, 'utf8'))
    expect(saved.mcpServers.other).toEqual({ command: 'node', args: ['other.js'] })
    expect(saved.mcpServers[LEGACY_ENTRY]).toBeUndefined()
    expect(saved.mcpServers[GLOBAL_NAME].env.CAS_PROJECT_ID).toBeUndefined()

    // Per-project removal should not delete the global server
    a.removeMcpConfig(root, LEGACY_PID)
    expect(a.mcpConfigStatus().configured).toBe(true)

    // Global removal deletes it while keeping unrelated servers
    a.removeMcpConfig()
    const afterRemove = JSON.parse(readFileSync(cfgPath, 'utf8'))
    expect(afterRemove.mcpServers[GLOBAL_NAME]).toBeUndefined()
    expect(afterRemove.mcpServers.other).toEqual({ command: 'node', args: ['other.js'] })
  })

  it('writes shared AGENTS.md rules file', () => {
    const a = createAntigravityAdapter({ dataDir, configDir })
    const f = a.rulesFile(root)
    expect(f.path).toBe(join(root, 'AGENTS.md'))
    expect(f.content).toContain('managed by cross-agent-sync')
  })
})
