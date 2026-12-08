/**
 * The CMS content sections, derived from the store catalog.
 *
 * The Studio used to be the only place that grouped content into navigable
 * sections. The native module owns that grouping now: every section names real
 * C1 stores, and `contentSections()` refuses a section that names a store the
 * catalog does not define or that leaves a store ungrouped. The host serves the
 * result, so a console or an editor does not need a Studio deployment to learn
 * what content exists.
 */
import { C1_STORES, EXCLUDED_AUTH_STORES } from './catalog.ts'

export interface ContentSection {
  id: string
  title: string
  /** Store names from the C1 catalog, in the order the section shows them. */
  stores: string[]
}

const SECTION_SOURCE: readonly ContentSection[] = [
  {
    id: 'organization',
    title: 'Organization',
    stores: ['qs_organizations', 'qs_departments', 'qs_entities', 'qs_capabilities'],
  },
  {
    id: 'governance',
    title: 'Governance',
    stores: ['qs_policies', 'qs_objectives', 'qs_evidence', 'qs_playbooks'],
  },
  {
    id: 'decisions',
    title: 'Decisions',
    stores: ['qs_decisions', 'qs_metrics'],
  },
  {
    id: 'agents',
    title: 'Agents',
    stores: ['qs_agent_definitions', 'qs_agent_publication_heads', 'qs_agent_publication_audits', 'qs_evaluation_records'],
  },
  {
    id: 'workflows',
    title: 'Workflows',
    stores: [
      'qs_workflows',
      'qs_automation_workflows',
      'qs_workflow_publication_heads',
      'qs_workflow_publication_audits',
      'qs_workflow_executions',
    ],
  },
  {
    id: 'operations',
    title: 'Operations',
    stores: ['qs_commitments', 'qs_contacts', 'qs_scheduled_items', 'qs_drafted_communications', 'qs_reviews', 'qs_content_reviews'],
  },
  {
    id: 'finance',
    title: 'Finance and experiments',
    stores: ['qs_money_entries', 'qs_experiment_records'],
  },
  {
    id: 'telemetry',
    title: 'Telemetry and intent',
    stores: [
      'qs_intent_graphs',
      'qs_intent_ledger_entries',
      'qs_shadow_recommendations',
      'qs_aura_verdict_learners',
      'qs_telemetry_trace_spans',
      'qs_authorization_decision_audits',
      'qs_department_execution_audits',
    ],
  },
] as const

/** The catalog's sections, validated against the store freeze. */
export function contentSections(): ContentSection[] {
  const known = new Set(C1_STORES.map((store) => store.name))
  const seen = new Set<string>()
  const sections = SECTION_SOURCE.map((section) => {
    for (const name of section.stores) {
      if (!known.has(name)) throw new Error(`Content section ${section.id} names unknown store ${name}.`)
      if (seen.has(name)) throw new Error(`Content store ${name} appears in more than one section.`)
      seen.add(name)
    }
    return { id: section.id, title: section.title, stores: [...section.stores] }
  })
  const missing = [...known].filter((name) => !seen.has(name))
  if (missing.length > 0) throw new Error(`Content stores are not in any section: ${missing.join(', ')}.`)
  return sections
}

/** The two auth-plane adapters, which are never content sections. */
export const EXCLUDED_CONTENT_STORES: readonly string[] = EXCLUDED_AUTH_STORES
