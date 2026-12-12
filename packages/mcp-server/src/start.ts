/**
 * STDIO entry point. Spawned by each agent's MCP config, e.g.:
 *
 *   command: node
 *   args: [<repo>/packages/mcp-server/dist/start.js]
 *   env:   CAS_DB_PATH=<userData>/cross-agent-sync.db
 *          CAS_AGENT_ID=zcode|codex|claude-code|antigravity|deepseek-harness
 *          CAS_PROJECT_ID=<optional legacy single-project binding>
 *
 * When CAS_PROJECT_ID is omitted, the server runs in global multi-project mode:
 * agents connect once globally and target projects by `project_path` or
 * `project_id`, while also querying cross-agent conversations on demand.
 */

import { dirname, join } from 'node:path'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createDatabase } from '@cross-agent-sync/database'
import { buildServer } from './index'

async function main(): Promise<void> {
  const dbPath = process.env.CAS_DB_PATH
  const projectId = process.env.CAS_PROJECT_ID?.trim() || undefined
  const agentId = process.env.CAS_AGENT_ID?.trim() || 'unknown'
  if (!dbPath) {
    console.error('cas-mcp: CAS_DB_PATH is required')
    process.exit(2)
  }
  const db = createDatabase(dbPath)
  const server = buildServer({
    db,
    projectId,
    agentId,
    liveSync: {
      scanCachePath: join(dirname(dbPath), 'codex-scan-cache.json'),
      zcodeHome: process.env.CAS_ZCODE_HOME || undefined,
      codexHome: process.env.CAS_CODEX_HOME || undefined,
      claudeHome: process.env.CAS_CLAUDE_HOME || undefined,
      antigravityHome: process.env.CAS_ANTIGRAVITY_HOME || undefined,
      deepseekHarnessHome: process.env.CAS_DSH_HOME || undefined
    }
  })
  await server.connect(new StdioServerTransport())
}

main().catch((e) => {
  console.error('cas-mcp failed:', e)
  process.exit(1)
})
