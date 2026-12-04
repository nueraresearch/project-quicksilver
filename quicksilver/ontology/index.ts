import capability from './capability/schema.json' with { type: 'json' }
import decision from './decision/schema.json' with { type: 'json' }
import department from './department/schema.json' with { type: 'json' }
import entity from './entity/schema.json' with { type: 'json' }
import evidence from './evidence/schema.json' with { type: 'json' }
import metric from './metric/schema.json' with { type: 'json' }
import objective from './objective/schema.json' with { type: 'json' }
import organization from './organization/schema.json' with { type: 'json' }
import policy from './policy/schema.json' with { type: 'json' }
import workflow from './workflow/schema.json' with { type: 'json' }

export const ontologySchemas = {
  organization,
  department,
  entity,
  capability,
  policy,
  objective,
  workflow,
  evidence,
  decision,
  metric,
} as const

export type OntologyContentType = keyof typeof ontologySchemas
