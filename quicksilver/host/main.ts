/**
 * `npm run cms:host` — start the local native host.
 *
 * Configuration is a JSON file named by `QUICKSILVER_NATIVE_CONFIG`:
 *
 * {
 *   "dataDir": "data/native",
 *   "host": "127.0.0.1",
 *   "port": 8788,
 *   "tokens": [
 *     { "digest": "sha256:<64 hex>", "tenantId": "northforge", "principalId": "entity-founder", "human": true }
 *   ]
 * }
 *
 * Store only token digests. Generate one with:
 *   node -e "console.log('sha256:'+require('node:crypto').createHash('sha256').update(process.argv[1]).digest('hex'))" '<token>'
 *
 * The host is wired to the NQC Kernel through `createKernelAuthorizer`, so
 * approvals run through the kernel's own `authorize()` against the native
 * company model.
 */

import { readFile } from 'node:fs/promises'

import { FileStore, TenantRepository } from '../repository/index.ts'
import { parseNativeHostConfig } from './config.ts'
import { createKernelAuthorizer } from './kernel-authorize.ts'
import { createNativeHost } from './server.ts'

async function main(): Promise<void> {
  const configPath = process.env.QUICKSILVER_NATIVE_CONFIG?.trim()
  if (configPath === undefined || configPath === '') {
    console.error('QUICKSILVER_NATIVE_CONFIG is required: the path to the native host JSON config.')
    process.exitCode = 1
    return
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(configPath, 'utf8'))
  } catch (error) {
    console.error(`Could not read ${configPath}: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
    return
  }

  const portEnv = process.env.QUICKSILVER_NATIVE_PORT
  let port: number | undefined
  if (portEnv !== undefined && portEnv.trim() !== '') {
    port = Number(portEnv)
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      console.error('QUICKSILVER_NATIVE_PORT must be an integer between 0 and 65535.')
      process.exitCode = 1
      return
    }
  }

  try {
    const config = parseNativeHostConfig(parsed)
    const repository = new TenantRepository(new FileStore(config.dataDir))
    const host = createNativeHost({
      config,
      repository,
      authorize: createKernelAuthorizer({ repository }),
    })
    const { url } = await host.listen(port)
    console.log(`Quicksilver native host listening on ${url} (${host.contentTypes.length} content types, loopback by default).`)
  } catch (error) {
    console.error(`Could not start the native host: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

await main()
