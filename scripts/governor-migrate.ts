#!/usr/bin/env node
/**
 * Gate 1 governor storage migration command.
 *
 * Loads the native host config named by QUICKSILVER_NATIVE_CONFIG, reads the
 * operator declaration at `<stateDir>/gate1-migration.input.json`, and runs
 * the non-destructive migration into `<operatorDataDir ?? dataDir>/governor-state`.
 *
 * Exit: 0 migration completed or the target was already migrated · 1 refused
 * or failed. Originals are never moved, deleted, overwritten, or discarded.
 */
import { readFile } from 'node:fs/promises'

import { migrateGovernorState } from '../quicksilver/governor/migration.ts'
import { parseNativeHostConfig } from '../quicksilver/host/config.ts'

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
  try {
    const config = parseNativeHostConfig(parsed)
    const result = await migrateGovernorState({ config })
    console.log(JSON.stringify({ status: result.status, wrote: result.wrote, receiptPath: result.receiptPath }))
  } catch (error) {
    console.error(`Governor migration refused or failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

await main()
