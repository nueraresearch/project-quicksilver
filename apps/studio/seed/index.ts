/**
 * Seed registry — single import surface for the loader and the kernel test.
 *
 * Each seed file exports an array (or single object for organization).
 * Order matters: capabilities and entities are referenced by id from other docs,
 * so the loader pushes them in dependency order.
 */

import { organization } from './organization.ts'
import { departments } from './departments.ts'
import { capabilities } from './capabilities.ts'
import { entities } from './entities.ts'
import { policies } from './policies.ts'
import { objectives } from './objectives.ts'
import { workflows } from './workflows.ts'
import { evidence } from './evidence.ts'
import { decisions } from './decisions.ts'

export * from './types.ts'

export const seed = {
  organization,
  departments,
  capabilities,
  entities,
  policies,
  objectives,
  workflows,
  evidence,
  decisions,
}

/**
 * Dependency order — push these in sequence so refs resolve.
 */
export const seedOrder = [
  ['organization', [organization]],
  ['capabilities', capabilities],
  ['policies', policies],
  ['entities', entities],
  ['departments', departments],
  ['objectives', objectives],
  ['workflows', workflows],
  ['evidence', evidence],
  ['decisions', decisions],
] as const