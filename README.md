<div align="center">

# ⚡ Nuera Quicksilver

### Enterprise cognitive and automation subsystem for Nuera RDL

**An intent-driven company operating system: state an objective, and Quicksilver organizes, experiments, operates and learns under deterministic governance.**

**NQC Kernel governs. Quicksilver Engine evaluates. Nuera Quicksilver Agents do the work.**

![Next.js 16](https://img.shields.io/badge/Next.js-16-000000?logo=nextdotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Native CMS](https://img.shields.io/badge/CMS-Native_Tenant_Store-1f6feb?logoColor=white)
![AI SDK 6](https://img.shields.io/badge/AI_SDK-6-000000?logo=vercel&logoColor=white)
![CI](https://github.com/nueraresearch/project-quicksilver/actions/workflows/ci.yml/badge.svg)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

[**Docs**](./docs/README.md) ·
[**Product definition**](./docs/NUERA-QUICKSILVER-PRODUCT.md) ·
[**NQC Kernel**](./docs/nqc/README.md) ·
[**Platform**](./docs/platform/README.md) ·
[**Spec coverage**](./docs/NUERA-QUICKSILVER-SPEC-COVERAGE.md) ·
[**Roadmap**](./docs/NUERA-QUICKSILVER-ROADMAP.md) ·
[**Build log**](./BUILD-LOG.md)

</div>

> **Which repository is this?** This is **Nuera Quicksilver**, the intent-driven company operating system
> from Nuera RDL. The live app is https://project-quicksilver.vercel.app; it signs in through organization
> single sign-on with role-based access control. Start with the [documentation index](./docs/README.md).
> It grew out of an earlier prototype; see [Origins](#origins).

<p align="center">
  <img src="docs/images/architecture.png" alt="Agents propose, a kernel authorizes, a different human approves; every step is recorded in the native tenant store" width="900">
</p>

> **Current build status:** Nuera Quicksilver is a substantial, regression-tested platform foundation. Implemented surface includes NQC governance and Quicksilver Engine evaluation; a draft workflow builder and in-process runner; the Operator organization layer with queue, calendar, reviews, routines, commitments, contacts, and credential-free iCal sync; a durable run runtime with queues, retries, leases, dead letters, cron schedules, and signed webhooks; and a single-tenant host with management API, encrypted secrets vault, structured logs, and Prometheus metrics. Internal TypeScript, Python, and Go SDK foundations cover workflow validation, safe preview, and opt-in read-only runs. What is **not** claimed here is operational proof of every live provider path, multi-tenant hosting, or 1.0 readiness.
>
> Canonical product docs: [Product definition](./docs/NUERA-QUICKSILVER-PRODUCT.md) · [Documentation index](./docs/README.md) · [NQC Kernel](./docs/nqc/README.md) · [Platform](./docs/platform/README.md) · [Spec coverage](./docs/NUERA-QUICKSILVER-SPEC-COVERAGE.md) · [Roadmap](./docs/NUERA-QUICKSILVER-ROADMAP.md)

## Current status

> **Current status:** Browser OIDC sign-in/session coverage (P-108) is in place,
> the Operator Organization Layer is verified credential-free, and the
> single-tenant host has narrow live validation for health, readiness, and
> persistence wiring. This is still **not** a claim of multi-tenant readiness,
> live effectful-provider proof, or 1.0 operational maturity.
>
> The maintained source for what is built versus what is operationally proven is
> [docs/CURRENT-STATUS.md](./docs/CURRENT-STATUS.md). For the current state of
> `main`, read the repository's Actions page and open pull requests.
>
> **Where each piece runs:** the web console and API routes are on **Vercel**,
> the single-tenant hosted runtime is on **Render**, and **Azure** is documented
> as an alternative host but has not been provisioned. They are three separate
> layers, not three attempts at one deployment. The same table is in the
> [current status](./docs/CURRENT-STATUS.md).

The repository is a **tested platform foundation**, not a hosted production
service. It already includes substantial implementation across the kernel, host,
runtime, Aura, operator layer, web app, and internal SDKs. Its single-tenant
Render host is live only for narrow health, readiness, and persistence-wiring
validation; no effectful provider workflow has been operated, and it is not a
multi-tenant production service. The credential-free verification path covers
the kernel, agents, host, Aura, operator layer, web/security helpers, and
TypeScript packages; the latest CI signal is called out below. The web app uses the native tenant store and needs no Sanity configuration.
Studio schema tooling is optional and needs its own project configuration,
while live-agent paths also need model credentials.

| Area | Status | Evidence or next dependency |
|---|---|---|
| NQC Kernel, policy, capability, process and workflow governance | Built and tested | `npm run kernel:test` |
| Durable run queue, worker, triggers and stores | Built and tested | Kernel runtime and store-contract suites |
| Operator attention queue, reviews, in-app calendar, and routines | Built and tested | `npm run operator:test` |
| Single-tenant host, vault, management API, logs and metrics | Built; Render deployment wiring validated | `npm run host:test` and [Render evidence](./docs/platform/render-operational-evidence-2026-10-05.md) |
| Governed agent profiles and host memory API | Implemented and regression-tested; still partial for production resources and full memory recall | [Agent profiles](./docs/platform/agent-profiles.md), parity items P-017/P-018 |
| Aura intent and provenance layer | Built foundation and tested | `npm run aura:test` |
| Web console and API routes | Builds, auth/session flows are covered, and security/route regressions exist | `npm run build --workspace=@quicksilver/web` and seed/web route suites |
| Sanity Studio and schema deployment | Requires dedicated project configuration | `SANITY_STUDIO_PROJECT_ID` and Sanity auth |
| Native seed data | Writes the seed dataset and process definitions through the Quicksilver CMS store; no Sanity client, GROQ or write token | `npm run seed`, `npm run seed:processes`, `npm run seed:test` |
| Live Context MCP and model-backed planning | Requires external credentials | `npm run verify:mcp` and `npm run verify:llm` |
| Public hosting, browser OIDC and multi-tenant hosting | Render has narrow health/persistence evidence; browser OIDC sign-in and sessions are covered (P-108); multi-tenant hosting remains incomplete | [Current status](./docs/CURRENT-STATUS.md), parity items P-014, P-107 and P-108 |
| Effectful external actions (email, signed webhook) | Built behind human approval; dry run by default; never run against a live provider | [Approved actions](./docs/platform/approved-actions.md), parity item P-095 |

### What has not been proven

Stated plainly, because it is the part a cold reader most needs:

- **CI status was verified green on 2026-10-13** at merge commit `c8938d6`: all six
  CI jobs passed, with the full regression suite and type checks running on both
  Ubuntu and Windows. The credential-free suite (`npm run verify`) exercises 1,360
  tests across all eight npm workspaces without third-party API keys. Two limits on
  that claim: CI has no macOS runner, so "every platform" means Ubuntu and Windows;
  and Windows runs only `verify`, so the web build, dependency audit and the Go and
  Python SDK suites are Linux-only. This is a point-in-time signal — check GitHub
  Actions for later changes.
- **No real effectful provider workflow is operationally proven.** Approved-action
  adapters such as email and signed webhooks have only been exercised against
  fakes or dry runs, so there is no live provider evidence yet.
- **The decision loop's "Execute" remains a simulation in the core loop.** It
  records a state change and an observed metric; it does not act on the outside
  world. Real effects go through [approved actions](./docs/platform/approved-actions.md)
  instead.
- **The three operating modes are not operationally evidenced.** Genesis,
  Onboard, and Operate foundations exist, but the real-world evidence required
  for release completion does not.
- **WAES scoring has not been calibrated against a live model provider.**
- **Connectors (Stripe, HubSpot, QuickBooks) have not been run against real accounts.**
- **CI status is a point-in-time signal.** Check the current GitHub Actions
  status for later changes; a passing merge check does not prove live
  business-provider execution or 1.0.0 operational readiness.

The full list, with what each item needs, is in the
[parity matrix](./docs/platform/parity-tests.md).

For a credential-free health check, run `npm run verify`. For contributor setup
and package boundaries, read [CONTRIBUTING.md](./CONTRIBUTING.md). Project terms
are defined in the [glossary](./docs/GLOSSARY.md).

<p align="center">
  <img src="docs/images/console.png" alt="The Quicksilver console: a CEO intent box pre-filled with 'Reduce production downtime by 20% over the next 30 days without increasing OPEX.' and a Send to Quicksilver button" width="760"><br>
  <sub>The objective console, carried over from the challenge build.</sub>
</p>

---

Give Nuera Quicksilver an objective like *"Reduce production downtime by 20% without increasing OPEX."* Today, a **Nuera Quicksilver Agent** reads a structured company model stored in the native tenant store and proposes a plan. The **NQC Kernel** applies deterministic evaluation and decides what may happen. Each proposed action is auto-approved, sent to a human, or hard-blocked. Decisions, entities, operator reads and console data come from native storage; legacy Sanity selections fail closed instead of falling back. Sanity remains only for optional Studio schema deployment and Context MCP content reads.

> **Nuera Quicksilver Agents propose. The NQC Kernel authorizes. The company's playbook is content, and the kernel runs it.**

## What Nuera Quicksilver is building

The [product definition](./docs/NUERA-QUICKSILVER-PRODUCT.md) is the canonical
statement of where this repository is headed. It describes the target, not
current capability.

**Infrastructure direction:** the built-in console, host, CLI, decisions,
entities, operator reads and seeding use the Quicksilver native tenant store.
Sanity remains optional Studio schema/deploy tooling and Context MCP content
access, clearly separate from runtime storage. The customized Strapi chassis
remains an optional adapter path, not a runtime requirement. See the
[migration and parity plan](./docs/platform/native-local.md).

## Quicksilver CMS Module

Project Quicksilver runs on its native Quicksilver CMS module under
[`/quicksilver/`](./quicksilver/README.md), with the ontology, query layer,
contradiction/decision engine and deterministic context layer written as direct
native repositories. The Strapi chassis remains an optional adapter scaffold,
not a runtime dependency. A clean Quicksilver installation works without an
external Sanity project or Strapi service; Sanity stays limited to optional
Studio schema deployment and Context MCP content configuration.

Nuera Quicksilver is being built as an **intent-driven company operating
system**. A human states an objective and whatever constraints they know, from
"make money" to an exact process. Quicksilver works out what's still undecided,
builds the organization of agents it needs, and runs the company through
governed loops. Every action is proposed by an agent, authorized by the NQC
Kernel, and recorded.

### Layers

| Layer | What it does | Status |
|---|---|---|
| **Foundation:** platform runtime | Durable runs, triggers, agent manifests, governed memory, routing, SDKs | Substantial implementation; not fully operationally proven |
| **Layer 1:** NQC Kernel loop | Propose → evaluate → authorize → route → supervisor approval → execute and log, for every action | Core governance built and regression-tested |
| **Layer 2:** intent loop | Turns an objective into a decision graph whose values are tagged by provenance (`HUMAN_SPECIFIED`, `OBSERVED`, `AGENT_INFERRED`, `SYSTEM_CONSTRAINT`) | Implemented foundation; not yet fully integrated/proven end to end |
| **Layer 3:** playbook loops | Swappable business playbooks, stored as content: process stages that run workflow graphs | Building blocks implemented; pilots and operating evidence remain |

### Operating modes

- **Genesis:** starts a business from nothing, using experiments with paid signals and thresholds set in advance.
- **Onboard:** takes over an existing business: connect → interview → backtest → shadow mode → earn autonomy one department at a time.
- **Operate:** runs a validated business, optimizing and reinvesting within governance.

### Goals

1. **Governed autonomy:** every action passes through the NQC Kernel, and agents never hold authority.
2. **Any objective at any autonomy depth,** through a single intent entry point.
3. **Genesis, Onboard and Operate** on one core.
4. **Playbooks as content,** swappable without changing the core.
5. **Capital follows evidence,** through measured experiments.
6. **Accountability:** every decision traced to a human, observed data, an inference or a constraint.
7. **Wellbeing alignment,** with WAES review of every offer, claim and outbound message.
8. **Platform baseline parity,** proven by a pass/fail test for each baseline item.

**Verified milestone baseline:** **0.8.0**. In plain terms: M1–M7 implementation work is complete, and M7's four acceptance areas pass 89/89 focused tests. Quicksilver remains a **0.x** system because all three operating modes still require additional operational evidence before a 1.0 claim. The host runs on the founder's computer, and always-on hosting moves to M5. Later enterprise work remains on the M8–M9 path and does not represent a hosted 1.0 release. Following the Nuera RDL versioning standard, Nuera Quicksilver stays on 0.x until all three modes pass the
parity gate; M8 is the enterprise feature-complete 0.9.0 release candidate, and
M9 is the target for completing all new enterprise features and releasing 1.0.0
with operational evidence for every mode.

Milestones M1–M9, the versioning table and the success metrics are in the
[product definition](./docs/NUERA-QUICKSILVER-PRODUCT.md#8-goals). What
exists today is described below.

## How it works

```mermaid
flowchart LR
    CEO(["🎯 CEO objective"]) --> Agent

    subgraph Native["Quicksilver CMS: native tenant store"]
        Model[("Company model<br/>10 document types")]
        KB[("Optional Context MCP<br/>evidence + policies")]
        Proc[("Process definitions<br/>states · transitions · guards")]
    end

    Model -- "Context MCP (GROQ)" --> Agent
    KB -- "Context MCP (KB)" --> Agent

    Agent["🧠 Planner model<br/>proposes actions"] --> Kernel
    Agent --> Reviewer["🔍 Reviewer model<br/>advisory only"]
    Reviewer -.-> UI

    Kernel{"⚖️ NQC Kernel<br/>capability · authority<br/>risk · approval · evaluation"}
    Proc --> Kernel

    Kernel -- "risk ≤ 2, no conflicts" --> Auto["✅ Auto-approved"]
    Kernel -- "needs a human" --> UI["👤 Approval UI"]
    Kernel -- "hard block" --> Rej["⛔ Rejected"]

    Auto --> Exec["▶️ Execute (simulated in this loop)<br/>→ observe metric"]
    UI --> Exec
    Exec -- "metric moved the wrong way" --> RB["↩️ Rollback<br/>(always human)"]
    Exec --> Log[("📜 Decision record<br/>+ process history")]
    RB --> Log
```

## Why it isn't "just RAG"

A keyword search finds *"Engineering approval is required for parameter changes."* Quicksilver works out things a search can't, and it's clear about which part does what: the **kernel** is deterministic code, the **agent** is the LLM reading the native company model and, when configured, optional Context MCP sources.

| Question | Worked out by |
|---|---|
| Does this actor actually **hold the capability**, and is it granted? | Kernel, from `entity` → `capability` references |
| Which policies **apply**, which are **superseded**, which **conflict**? | Kernel: policy scope + `supersedes[]`; two live policies in the same scope are flagged as a conflict |
| Does any evidence **contradict** the plan, and how confidently? | Agent, from `evidence.contradicts[]` + confidence (GROQ) and the Knowledge Base's own contradiction detection |
| How **risky** is it: base risk, impact, reversibility, uncertainty? | Kernel, a deterministic formula, 0–5 |
| Who has to approve, and **what can happen next**? | Kernel, running the Decision Lifecycle process stored in the native tenant store |

The seed data includes a real dilemma. Operations Policy 17 and Emergency Policy 4 conflict in the same scope, and a historical incident (confidence 0.92) says the root cause is mechanical, not parameter drift. The agent has to reason through a conflict that is actually in the data, not a staged one.

## The playbook is content

Every decision moves through the **Decision Lifecycle**, a process definition stored as a native tenant record and run by the kernel. It has 8 states and 12 transitions. Its guards are structured data (`{ fact, op, value }`), never code strings.

```mermaid
stateDiagram-v2
    direction LR
    [*] --> proposed
    proposed --> rejected: kernel-reject (hard block)
    proposed --> approved: auto-approve (risk ≤ 2)
    proposed --> awaiting_approval: route-to-human
    awaiting_approval --> awaiting_approval: request-evidence 👤
    awaiting_approval --> approved: approve 👤
    awaiting_approval --> rejected: reject 👤
    approved --> executed: execute-succeeded
    approved --> failed: execute-failed
    executed --> rollback_proposed: propose-rollback 👤
    failed --> rollback_proposed: propose-rollback-after-failure 👤
    rollback_proposed --> rollback_proposed: retry-rollback 👤
    rollback_proposed --> rolled_back: complete-rollback
    rejected --> [*]
    rolled_back --> [*]
```

- **Tighten the autonomy ceiling in Studio** by changing one number, and the next decision follows it, with no redeploy.
- **Illegal jumps are refused** with a plain-English reason. Approve, reject and rollback always need a human click; the kernel and executor can never take them. (Per-person supervisor credentials and kernel RBAC are enforced when `QUICKSILVER_PRINCIPALS` is configured; otherwise a local instance falls back to a single supervisor token. SSO and browser sessions are on the roadmap.)
- **Every step is stamped** with the definition's version and `_rev`, so you can see exactly which rules were in force.
- **A broken definition stops the line.** If a state is unreachable or a guard is malformed, the kernel moves nothing rather than bypassing its own playbook.
- **Optimistic locking**: two simultaneous approvals give exactly one success and one clean `409`.

## Trying it

The live app is https://project-quicksilver.vercel.app. It signs the team in through single sign-on, so judges use an access token instead; the [judge guide](./docs/FOR-JUDGES.md) explains how. To run it yourself, see [Run it locally](#run-it-locally); then:

1. Open the console at `http://localhost:3000`. The objective is pre-filled.
2. Click **Send to Quicksilver**. A real plan takes about a minute.
3. Scroll to **Decisions**. Each card shows the kernel's risk and verdict and a **Process** line (where it is, what can happen next). Click **Show reasoning & evidence** for the policies, evidence and the dashed **Independent review** from the reviewer model.
4. **Approve** a card, **Execute** it (a simulation: nothing outside the console changes; real effects use [approved actions](./docs/platform/approved-actions.md)) and **Observe** the metric. If it moves the wrong way, **propose a rollback**.
5. Open `/decisions` to see every transition, who took it (kernel, human or executor) and when. Open `/workflows` for the draft workflow builder.
6. Open `/operator/queue`, `/operator/review`, or `/operator/calendar` to inspect the Operator Organization Layer that now sits alongside the core decision and workflow surfaces.

Local console, operator, decision and entity runs use the native store and need no Sanity credentials; model-backed planning needs model credentials. Optional Studio schema deployment and Context MCP use their own separate configuration. The earlier challenge build, with its own demo, lives in a separate repository:
[nuerainc/quicksilver-sanity-challenge](https://github.com/nuerainc/quicksilver-sanity-challenge).

## Tests

Run the complete credential-free regression and type-check path with:

```bash
npm run verify
```

The command prints the live test total instead of relying on a manually
maintained number. GitHub Actions runs this credential-free regression and
type-check path for pull requests and pushes to `main`. Live Context MCP and
model-provider checks remain separate because they require external credentials.
The credential-free path covers a large portion of the implemented platform
surface, including kernel, host, operator, Aura, web/security helpers, and
internal TypeScript packages; live-provider checks remain intentionally
separate.

> **Current CI note (2026-10-06):** PR #88 merged with failed Ubuntu and
> Windows matrix jobs in this path. The next priority is to reproduce and fix
> the shared `host:test` failure, then restore a green cross-platform baseline.

| Check | Command | Credentials |
|---|---|---|
| Kernel, agent, host, Aura, seed/web suites and type checks | `npm run verify` | No |
| Web console production build | `npm run build --workspace=@quicksilver/web` | No |
| Full workspace build | `npm run build` | No |
| Sanity Context MCP verification | `npm run verify:mcp` | Context MCP credentials |
| Model provider verification | `npm run verify:llm` | Model credentials |

Inherited from the challenge build, and run against that build's live
environment rather than this repository: a live governance stress test (lanes,
races, prompt injection, a broken definition, **17 / 17**) and an automated
live e2e (`npm run e2e:live`, **44 / 44**), both against Decision Lifecycle v2.
They have not been re-run against the dedicated Nuera Quicksilver project.

The challenge-era stress test found real bugs: a risk formula that scored nearly everything 5/5, a failed rollback that could strand a decision, and a strict-schema error on the query route. Each one is fixed and written up in the [build log](./BUILD-LOG.md).

## Stack

| Layer | Choice |
|---|---|
| App | Next.js 16 (App Router), TypeScript 7, Tailwind; the public app is deployed to Vercel with controlled access |
| Content & state | Native Quicksilver tenant store (decisions, entities, operator models, console data); no Sanity runtime project required. Optional Studio schema tooling uses project `f87t11g1` separately |
| Agent read path | Optional Sanity **Context MCP**, in both GROQ mode (live dataset) and Knowledge Base mode (cited, with contradiction detection) |
| Agent harness | AI SDK 6 + `@ai-sdk/mcp`, role-based models (planner + independent reviewer; Azure OpenAI in production) |
| Authority | **NQC Kernel**: deterministic TypeScript with no LLM, fail-closed |
| Evaluation | **Quicksilver Engine**: deterministic grounding, tool-failure, and brittleness signals |
| Worker agents | **Nuera Quicksilver Agents**: planner, reviewer, query, and proposal-oriented specialist surfaces under governed manifests; the NQC Kernel retains action authority and external effects stay bounded |
| Write path | Native tenant repositories with repository-generated ids, append-only audits and optimistic revisions |
| Workflow authoring | Draft graph builder, browser-local autosave, validated JSON import/export, immutable shared versions with independent review/publish/rollback, reviewer rationale, safety-aware version diffs, and native audit; published live runs resolve and pin the active version, verify its digest, and expose metadata-only execution history. Editable draft runs remain separate; live runs are opt-in/read-only and tools stay blocked |
| Workflow monitoring | Authenticated tenant-scoped dashboard for latest workflow outcomes, success rate, governance blocks, failures, median duration, and metadata-only run history; sample is capped at 100 records |
| Developer SDKs | Internal TypeScript, Python, and Go client foundations for workflow validation, safe preview, and gated read-only runs; not published or stable |
| Python CLI | Internal Python `qs` CLI for validation, safe preview, and gated read-only runs; not published |
| Run runtime | `@quicksilver/kernel/runtime`: durable run records, in-memory / journaled-file / PostgreSQL stores, governed priority queue with dead letters, and a worker ([details](./docs/platform/durable-runs.md)) |
| Triggers | `@quicksilver/kernel/triggers`: UTC cron scheduler and HMAC-signed webhooks, enqueued under the `trigger` role ([details](./docs/platform/triggers.md)) |
| Hosted runtime | `@quicksilver/host`: single-tenant worker host with management API, schedules, signed webhooks, secrets vault, JSON logs, and Prometheus metrics; Docker/Compose and narrow-scope Render validation exist, but this is not yet a multi-tenant production control plane ([details](./docs/platform/hosted-runtime.md)) |

## Repository layout

```
project-quicksilver/
├── apps/
│   ├── web/            Next.js app: Operator attention queue, in-app calendar, reviews, decision log, API routes
│   │   ├── app/operator/ queue · review · calendar
│   │   └── app/api/    plan · query · operator/{queue,reviews,calendar} · decisions/[id]/{action,audit,execute,observe,rollback,resume}
│   └── studio/         Nuera Quicksilver Studio: core schemas, graph schema, operator schemas, guarded seed scripts
├── packages/
│   ├── kernel/         Deterministic authority, NQC, workflows, run runtime (no LLM)
│   ├── agent/          Planner, reviewer, query agent, MCP bindings, model roles
│   ├── host/           Single-tenant host: worker, schedules, webhooks, API, vault, logs, metrics
│   ├── aura/           Aura intent layer: objective to decision graph, no authority
│   ├── operator/       Operator organization layer: attention queue, reviews, calendar, routines, communications, search, and governed channel/automation surfaces
│   ├── sdk/            Internal TypeScript API client
│   ├── sdk-python/     Internal Python SDK and `qs` CLI foundation
│   └── sdk-go/         Internal Go SDK foundation
├── deploy/             Dockerfile, Compose (Postgres + host), example host config
├── docs/               Canonical NQC/platform docs
├── ARCHITECTURE.md     Design and data model
├── CONTRIBUTING.md     Contributor setup, boundaries, and verification
├── SUBMISSION.md       Historical: the withdrawn challenge submission record
└── BUILD-LOG.md        Day-by-day build history across every environment
```

## Run it locally

```bash
npm ci
npm run verify             # no external credentials required
cp .env.example .env
# The console uses the native store; no Sanity runtime token is needed.
# Optional Studio schema deployment and Context MCP endpoints use their own settings.
npm run dev:studio
npm run dev:web
```

The console, operator reads, decisions and entities use the native tenant
store. Optional Studio schema tooling uses project `f87t11g1`; configure
`SANITY_STUDIO_PROJECT_ID` and `SANITY_STUDIO_DATASET` only for that tooling.
Context MCP content reads use `SANITY_CONTEXT_MCP_URL` and
`SANITY_CONTEXT_TOKEN` when configured. Set
`QUICKSILVER_PROCESS_ENGINE=on` to run the existing Decision Lifecycle process
engine from the native process definitions.

To run the hosted runtime (worker, schedules, webhooks, management API), see
[hosted runtime](./docs/platform/hosted-runtime.md):

```bash
cp deploy/quicksilver.host.example.json quicksilver.host.json
npm run host -- vault keygen    # set QUICKSILVER_VAULT_KEY
npm run host -- check
npm run host
```
## Origins

Project Quicksilver was built from **Quicksilver**, the Sanity Challenge entry
**[Sanity Challenge](https://dev.to/challenges)** (Sept 18 – Oct 4, 2026) that has since
been withdrawn. That submission lives in its own repository,
**[nuerainc/quicksilver-sanity-challenge](https://github.com/nuerainc/quicksilver-sanity-challenge)**,
with its live demo, and was entered in both paths:

- **Path One**, *Ship an Agent That Queries Real Content*: Quicksilver: An Autonomous Company Operating System
- **Path Two**, *Vibe-Code Something Strange*: Quicksilver: The Company That Operates Itself

Nuera Quicksilver is the entry in its place, in both challenge paths. Copies
of the challenge documents ([submission record](./SUBMISSION.md),
[Path One post](./docs/DEV-POST-PATH-ONE.md), [Path Two post](./docs/DEV-POST-PATH-TWO.md),
[demo script](./docs/DEMO-SCRIPT.md)) are kept here for history.

**MiniMax Agent** built the architecture through hardening. **Claude Code** (via Cowork) added the Knowledge Base integration, the live reviewer, the deployment, the process engine and the live testing. The manual work was done in **VS Code**. All of it is in one unified [build log](./BUILD-LOG.md), including every real error and how it was fixed. Later Nuera Quicksilver work (regression suites, the durable run runtime) was added with Claude in Cowork. Historical challenge documents are retained for context and do not define the current platform; see the [documentation index](./docs/README.md).

## License

[MIT](./LICENSE) © 2026 J.B.T. Beebe
