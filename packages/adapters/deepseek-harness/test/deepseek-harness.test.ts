import { beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyWrite } from '@cross-agent-sync/adapter-common'
import {
  createDeepSeekHarnessAdapter,
  extractCordisPatchBlock,
  removeCordisPatchBlock,
  upsertCordisPatchBlock
} from '../src'

let dshHome: string
let root: string

beforeEach(() => {
  dshHome = mkdtempSync(join(tmpdir(), 'cas-dshhome-'))
  mkdirSync(dshHome, { recursive: true })
  root = mkdtempSync(join(tmpdir(), 'cas-proj-'))
})

const CFG = {
  dbPath: 'C:\\data\\cas.db',
  agentId: 'deepseek-harness',
  serverEntry: 'C:\\srv\\dist\\start.js'
}

describe('deepseek-harness adapter', () => {
  it('detects installation by .dsh home directory', () => {
    expect(createDeepSeekHarnessAdapter({ home: dshHome }).detectInstallation()).toBe(true)
    expect(
      createDeepSeekHarnessAdapter({ home: join(dshHome, 'missing') }).detectInstallation()
    ).toBe(false)
  })

  it('writes fenced MCP block into missing or empty-array cordis.patch.yml and updates idempotently', () => {
    const a = createDeepSeekHarnessAdapter({ home: dshHome })
    const patchPath = join(dshHome, 'cordis.patch.yml')

    // Missing file
    expect(a.mcpConfigStatus().configured).toBe(false)
    applyWrite(a.planMcpConfig(root, CFG))
    expect(a.mcpConfigStatus().configured).toBe(true)
    const first = readFileSync(patchPath, 'utf8')
    expect(first).toContain('@deepseek-ai/dsh-mcp-client')
    expect(first).toContain('serverName: "cross-agent-sync"')
    expect(first).toContain('C:\\\\data\\\\cas.db')

    // Idempotent second write updates in place without duplicating markers
    applyWrite(a.planMcpConfig(root, { ...CFG, extraEnv: { ELECTRON_RUN_AS_NODE: '1' } }))
    const second = readFileSync(patchPath, 'utf8')
    expect(second.match(/# cross-agent-sync:start/g)).toHaveLength(1)
    expect(second).toContain('ELECTRON_RUN_AS_NODE: "1"')

    // Leading comments + [] placeholder
    writeFileSync(patchPath, '# user header\n[]\n', 'utf8')
    applyWrite(a.planMcpConfig(root, CFG))
    const replacedEmpty = readFileSync(patchPath, 'utf8')
    expect(replacedEmpty).toContain('# user header')
    expect(replacedEmpty).not.toMatch(/^\[\]$/m)
    expect(extractCordisPatchBlock(replacedEmpty)).not.toBeNull()
  })

  it('preserves user entries including !!js expressions and rejects invalid YAML structure', () => {
    const patchPath = join(dshHome, 'cordis.patch.yml')
    const a = createDeepSeekHarnessAdapter({ home: dshHome })

    writeFileSync(patchPath, 'not_a_list: true\n', 'utf8')
    expect(() => a.planMcpConfig(root, CFG)).toThrow(/not a standard YAML patch array/)

    const userYaml = [
      '# machine patches',
      '- insert:',
      '    - id: mcp-github',
      '      name: "@deepseek-ai/dsh-mcp-client"',
      '      config:',
      '        serverName: github',
      '        transport: stdio',
      '        command: npx',
      '        env:',
      '          GITHUB_TOKEN: !!js process.env.GITHUB_TOKEN',
      ''
    ].join('\n')
    writeFileSync(patchPath, userYaml, 'utf8')

    applyWrite(a.planMcpConfig(root, CFG))
    const combined = readFileSync(patchPath, 'utf8')
    expect(combined).toContain('GITHUB_TOKEN: !!js process.env.GITHUB_TOKEN')
    expect(combined).toContain('serverName: "cross-agent-sync"')

    // Removal with projectId keeps global server intact
    a.removeMcpConfig(root, '2363e5c4-a254-4888-ba88-1e7abe25b3cb')
    expect(a.mcpConfigStatus().configured).toBe(true)

    // Full removal preserves user !!js entry verbatim
    a.removeMcpConfig()
    const afterRemove = readFileSync(patchPath, 'utf8')
    expect(afterRemove).toContain('GITHUB_TOKEN: !!js process.env.GITHUB_TOKEN')
    expect(extractCordisPatchBlock(afterRemove)).toBeNull()
  })

  it('emits [] when removing the only entry so DSH boot validation never sees an empty file', () => {
    const patchPath = join(dshHome, 'cordis.patch.yml')
    const a = createDeepSeekHarnessAdapter({ home: dshHome })
    writeFileSync(patchPath, '# keep comment\n[]\n', 'utf8')
    applyWrite(a.planMcpConfig(root, CFG))
    a.removeMcpConfig()

    const after = readFileSync(patchPath, 'utf8')
    expect(after).toBe('# keep comment\n[]\n')
    expect(removeCordisPatchBlock(upsertCordisPatchBlock('', '# cross-agent-sync:start\n- insert: []\n# cross-agent-sync:end'))).toBe('[]\n')
  })

  it('writes shared AGENTS.md rules file', () => {
    const a = createDeepSeekHarnessAdapter({ home: dshHome })
    const f = a.rulesFile(root)
    expect(f.path).toBe(join(root, 'AGENTS.md'))
    expect(f.content).toContain('managed by cross-agent-sync')
  })
})
