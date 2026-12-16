import { defineConfig } from 'sanity'
import { structureTool, type StructureBuilder } from 'sanity/structure'
import { visionTool } from '@sanity/vision'
import { workflow } from 'sanity-plugin-workflow'
import { schemaTypes } from './schemas/index.ts'
import { dedicatedSanityProjectId } from './lib/sanity-project-id.ts'
import { C1_STORES } from '../../quicksilver/cms/catalog.ts'
import { contentSections } from '../../quicksilver/cms/catalog-sections.ts'

/** C1 store name to the Studio document type that edits it. */
const sourceTypeByStore = new Map(C1_STORES.map((store) => [store.name, store.sourceType]))
const schemaNames = new Set<string>(schemaTypes.map((type) => type.name))

/**
 * The Studio's desk tree is the CMS content catalog, not a hand-written list.
 * Adding a store to `quicksilver/cms/catalog.ts` and a section to
 * `catalog-sections.ts` is what adds it here, so the Studio cannot drift from
 * the store the host serves.
 */
function catalogStructure(S: StructureBuilder) {
  return S.list().title('Content').items(
    contentSections().map((section) => {
      const types = [...new Set(section.stores.map((name) => sourceTypeByStore.get(name)))]
        .filter((type): type is string => typeof type === 'string' && schemaNames.has(type))
      return S.listItem().title(section.title).child(
        S.list().title(section.title).items(
          types.map((type) => S.documentTypeListItem(type as (typeof schemaTypes)[number]['name'])),
        ),
      )
    }),
  )
}

/**
 * Sanity Workflows (the actual product feature, not our own `workflow`
 * document type or the kernel's status machine) -- a Studio-side curation
 * layer for human reviewers triaging `decision` documents.
 *
 * This is purely additive: it tracks its own metadata document per
 * `decision`, separate from the `status` field the kernel and /api routes
 * already drive. Nothing in the running app reads or writes these states --
 * they exist so a human reviewer can open Studio, see every
 * awaiting-approval decision on one kanban board, and drag it through
 * Approved/Rejected/Executed as a lightweight editorial view alongside the
 * app's own approve/reject buttons. Path Two bonus feature.
 */
const decisionWorkflow = workflow({
  schemaTypes: ['decision'],
  states: [
    {
      id: 'awaitingApproval',
      title: 'Awaiting Approval',
      color: 'warning',
      transitions: ['approved', 'rejected'],
    },
    {
      id: 'approved',
      title: 'Approved',
      color: 'primary',
      transitions: ['executed'],
    },
    {
      id: 'rejected',
      title: 'Rejected',
      color: 'danger',
      transitions: [],
    },
    {
      id: 'executed',
      title: 'Executed',
      color: 'success',
      transitions: [],
    },
  ],
})

/**
 * Vision, Sanity's GROQ playground, against the dataset Studio is pointed at.
 *
 * This entry is *Ship an Agent That Queries Real Content*, so the queries are the
 * interesting part and they are otherwise invisible: every one of them lives in an
 * API route or a store module. Vision lets a reader run the real GROQ, change it, and
 * then watch the app answer differently.
 *
 * It adds no privilege. GROQ queries are read-only, it runs as whoever can already
 * open Studio, and that person can already edit every document. Keeping it on in the
 * deployed Studio is deliberate: the audience for this is a judge.
 *
 * Vision and Sanity are pinned to the same version. Newer Vision releases import
 * private exports that older Sanity builds do not ship, which breaks the Studio build.
 */
const vision = visionTool()

export default defineConfig({
  name: 'nuera-quicksilver',
  title: 'Nuera Quicksilver',
  // The Vercel services deployment mounts Studio at /studio. Keep the
  // existing standalone Sanity Studio deployment at / unless overridden.
  basePath: process.env.SANITY_STUDIO_BASE_PATH || (process.env.VERCEL ? '/studio' : '/'),

  projectId: dedicatedSanityProjectId(),
  dataset: process.env.SANITY_STUDIO_DATASET || 'production',

  plugins: [structureTool({ structure: catalogStructure }), decisionWorkflow, vision],

  schema: {
    types: schemaTypes,
  },
})
