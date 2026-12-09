/**
 * Reset the public demo (Sanity Challenge edition) through Sanity.
 *
 * This is the explicit Sanity path. The default `demo:reset` is native; it
 * reaches this script only when `QUICKSILVER_DECISION_SOURCE=sanity` is set.
 */
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { demoModeProblems } from '../../web/lib/demo-mode.ts'
import { requireStudioSanityClient } from '../lib/sanity-client.ts'

const studioDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const confirm = process.argv.includes('--confirm')

const problems = demoModeProblems(process.env)
if (problems.length) {
  console.error(`Refusing to reset:\n- ${problems.join('\n- ')}`)
  process.exit(1)
}

const { client, config } = requireStudioSanityClient('write')

async function main(): Promise<void> {
  console.log(`Demo reset (Sanity): ${config.projectId}/${config.dataset} (${confirm ? 'LIVE RUN' : 'DRY RUN, add -- --confirm'})`)

  const ids = await client.fetch<string[]>('*[_type == "evaluationRecord"]._id')
  console.log(`Evaluation records to delete: ${ids.length}`)
  if (confirm && ids.length) {
    for (let i = 0; i < ids.length; i += 100) {
      const tx = client.transaction()
      for (const id of ids.slice(i, i + 100)) tx.delete(id)
      await tx.commit()
    }
  }

  const args = ['run', 'reset:history', '--', '--skip-backup', ...(confirm ? ['--confirm'] : [])]
  const r = spawnSync('npm', args, { cwd: studioDir, stdio: 'inherit', shell: true })
  process.exit(r.status ?? 1)
}

main().catch((error) => {
  console.error(`Demo reset failed: ${error instanceof Error ? error.name : 'UnknownError'}.`)
  process.exit(1)
})
