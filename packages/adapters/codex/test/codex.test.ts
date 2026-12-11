import { beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyWrite } from '@cross-agent-sync/adapter-common'
import { createCodexAdapter, hasSection, removeSection, replaceOrAppendSection } from '../src'

let chome: string
let root: string

beforeEach(() => {
  chome = mkdtempSync(join(tmpdir(), 'cas-chome-'))
  root = mkdtempSync(join(tmpdir(), 'cas-proj-'))
})

const CFG = {
  dbPath: 'C:/data/cas.db',
  agentId: 'codex',
  serverEntry: 'C:/srv/dist/start.js'
}
const GLOBAL_SECTION = '[mcp_servers.cross-agent-sync]'
const LEGACY_PID = '2363e5c4-a254-4888-ba88-1e7abe25b3cb'

describe('codex adapter', () => {
  it('detects installation by the .codex home', () => {
    const a = createCodexAdapter({ home: chome })
    expect(a.detectInstallation()).toBe(true)
    expect(createCodexAdapter({ home: join(chome, 'missing') }).detectInstallation()).toBe(false)
  })

  it('appends a single global section, preserving everything else', () => {
    mkdirSync(chome, { recursive: true })
    const original =
      '# user comment\nmodel = "gpt-5.2"\n\n[mcp_servers.node_repl]\ncommand = "node"\nargs = ["x"]\n'
    writeFileSync(join(chome, 'config.toml'), original, 'utf8')

    const a = createCodexAdapter({ home: chome })
    applyWrite(a.planMcpConfig(root, CFG))

    const saved = readFileSync(join(chome, 'config.toml'), 'utf8')
    expect(saved).toContain('# user comment')
    expect(saved).toContain('model = "gpt-5.2"')
    expect(saved).toContain('[mcp_servers.node_repl]')
    expect(saved).toContain(GLOBAL_SECTION)
    expect(saved).toContain(`CAS_DB_PATH = "${CFG.dbPath}"`)
    expect(saved).not.toContain('CAS_PROJECT_ID')
    expect(a.mcpConfigStatus(root).configured).toBe(true)
  })

  it('replaces global section and auto-cleans legacy per-project sections', () => {
    mkdirSync(chome, { recursive: true })
    writeFileSync(
      join(chome, 'config.toml'),
      '[mcp_servers.cross-agent-sync-2363e5c4]\ncommand = "old"\n\n[mcp_servers.cross-agent-sync-99aaaaaa]\ncommand = "old2"\n\n[mcp_servers.other]\ncommand = "y"\n',
      'utf8'
    )
    const a = createCodexAdapter({ home: chome })
    expect(a.mcpConfigStatus(root).detail).toContain('2 条旧版每项目配置')

    const plan = a.planMcpConfig(root, { ...CFG, serverEntry: 'C:/new/start.js' })
    const res = applyWrite(plan)
    const saved = readFileSync(join(chome, 'config.toml'), 'utf8')
    expect(saved).toContain('C:/new/start.js')
    expect(saved).not.toContain('"old"')
    expect(saved).not.toContain('cross-agent-sync-2363e5c4')
    expect(saved).not.toContain('cross-agent-sync-99aaaaaa')
    expect(saved).toContain(GLOBAL_SECTION)
    expect(saved).toContain('[mcp_servers.other]')
    expect(readFileSync(res.backupPath!, 'utf8')).toContain('"old"')
  })

  it('removeMcpConfig with projectId keeps global section and removes only legacy section', () => {
    mkdirSync(chome, { recursive: true })
    const a = createCodexAdapter({ home: chome })
    applyWrite(a.planMcpConfig(root, CFG))
    const withLegacy =
      readFileSync(join(chome, 'config.toml'), 'utf8') +
      '\n[mcp_servers.cross-agent-sync-2363e5c4]\ncommand = "old"\n'
    writeFileSync(join(chome, 'config.toml'), withLegacy, 'utf8')

    a.removeMcpConfig(root, LEGACY_PID)
    const afterProj = readFileSync(join(chome, 'config.toml'), 'utf8')
    expect(hasSection(afterProj, 'mcp_servers.cross-agent-sync-2363e5c4')).toBe(false)
    expect(hasSection(afterProj, 'mcp_servers.cross-agent-sync')).toBe(true)

    a.removeMcpConfig()
    const afterAll = readFileSync(join(chome, 'config.toml'), 'utf8')
    expect(hasSection(afterAll, 'mcp_servers.cross-agent-sync')).toBe(false)
  })

  it('section primitives: replace/remove keep surrounding content', () => {
    const base = 'top = 1\n\n[a]\nx = 1\n\n[b]\ny = 2\n'
    const replaced = replaceOrAppendSection(base, 'a', '[a]\nx = 9')
    expect(replaced).toContain('top = 1')
    expect(replaced).toContain('[b]')
    expect(replaced).toContain('x = 9')
    const removed = removeSection(replaced, 'a')
    expect(removed).not.toContain('[a]')
    expect(removed).toContain('[b]')
    expect(removed).toContain('top = 1')
  })

  it('generates an AGENTS.md rules file at the project root', () => {
    const a = createCodexAdapter({ home: chome })
    expect(a.rulesFile(root).path).toBe(join(root, 'AGENTS.md'))
  })
})
