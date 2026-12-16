# Sanity isolation and optional Context MCP setup

Nuera Quicksilver must use its own Sanity project for any optional Context MCP
read. The original Challenge project (`d280bqjc`) remains a protected reference;
the app APIs and agent package reject it.

The dedicated project has been created in the Nuera Ag Tech organization:
`Nuera Quicksilver` (`f87t11g1`). Its `production` dataset is now private. Do
not point any Quicksilver code or credentials at the original Challenge
project.

Runtime entity, decision, operator, shadow, content and seeding access is
native. Neither the host, the web app, the operator CLI, the content workspace
nor the seed/reset scripts need a Sanity project id, dataset or content token;
do not set `SANITY_READ_TOKEN`, `SANITY_WRITE_TOKEN` or the retired
`SANITY_AUTH_TOKEN` for them. Legacy Sanity source/store selections fail closed
before opening a store or writing seed data.

The legacy Sanity Studio authoring app, schemas, `sanity.config.ts`,
`sanity.cli.ts`, schema deploy wrapper and `scripts/dev-preflight.ts` are
deleted, and `apps/studio/package.json` declares no Sanity dependencies. Content
administration uses the native `/content` workspace and host C1 store; root
resolution is shared through `quicksilver/utils/store-root.ts`.

**Optional Context MCP reads must belong to this project.** On 2026-09-25 a
query confirmed `f87t11g1` held no agent contexts: the endpoints in use
(`…/mcp/quicksilver-agent`, `…/mcp/quicksilver-knowledge-base`, knowledge base
`kbxQPcFbgi6f`) read the challenge project. The agent package now refuses those
names and that knowledge base id, the same way the app refuses project
`d280bqjc`.

To create this project's own endpoints (Sanity Dashboard → Context):

1. **GROQ-mode endpoint:** new MCP named `nuera-quicksilver-agent`, source
   dataset `f87t11g1` / `production`. Names can't be changed later.
2. **Knowledge base:** new knowledge base (for example "Nuera Quicksilver
   evidence and policy"), source dataset `f87t11g1` / `production`, limited to
   `evidence` and `policy` documents. Build entries, wait for "Entries up to
   date", and review **Issues** (the seeded contradictions are expected).
3. **KB-mode endpoint:** new MCP named `nuera-quicksilver-kb` with that
   knowledge base as its only source (or `?mode=knowledge_base&knowledgeBases=<kb…id>`).
4. Update the root `.env`: `SANITY_CONTEXT_MCP_URL`,
   `SANITY_CONTEXT_KB_MCP_URL` and `SANITY_KNOWLEDGE_BASE_ID`. The existing
   org-level Context Viewer token (`SANITY_CONTEXT_TOKEN`) still works.
5. Run `npm run verify:mcp`. It must show the new knowledge base id.

**Status (2026-09-25):** done. Endpoints `nuera-quicksilver-agent` (dataset
`f87t11g1`/`production`) and `nuera-quicksilver-kb` (knowledge base
`kbzyKoLrbQiu`, 12 evidence and policy documents; its 2 flagged conflicts are
the seeded contradictions and are left open on purpose). Both report "Ready to
connect". The challenge endpoints were left unchanged.
