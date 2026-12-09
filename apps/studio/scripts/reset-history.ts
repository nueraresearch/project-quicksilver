/**
 * Reset history in the native demo tenant.
 *
 *   npm run reset:history              # dry run
 *   npm run reset:history -- --confirm # delete and re-seed
 *
 * Native is the default. The old Sanity reset is reachable only when
 * `QUICKSILVER_DECISION_SOURCE=sanity` names it, and then this script hands
 * off to `reset-history-sanity.ts`. No Sanity client, GROQ or write token is
 * imported on the default path.
 */
async function main(): Promise<void> {
  const source = (process.env.QUICKSILVER_DECISION_SOURCE ?? '').trim().toLowerCase()
  if (source === 'sanity') {
    await import('./reset-history-sanity.ts')
    return
  }
  await import('./demo-reset.ts')
}

main().catch((error) => {
  console.error(`Reset failed: ${error instanceof Error ? error.message : 'UnknownError'}.`)
  process.exit(1)
})
