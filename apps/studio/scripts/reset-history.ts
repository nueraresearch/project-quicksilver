/**
 * Reset history in the native demo tenant.
 *
 *   npm run reset:history              # dry run
 *   npm run reset:history -- --confirm # delete and re-seed
 *
 * The reset is native only. The Sanity reset script is deleted; any legacy
 * Sanity source or store selection refuses in `demo-reset.ts` instead of
 * handing off to it.
 */
async function main(): Promise<void> {
  await import('./demo-reset.ts')
}

main().catch((error) => {
  console.error(`Reset failed: ${error instanceof Error ? error.message : 'UnknownError'}.`)
  process.exit(1)
})
