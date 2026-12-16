/**
 * Onboard pilot commands (M4), run on the founder's computer.
 *
 *   npm run onboard -- start "<objective>"
 *   npm run onboard -- answer <intentId> <variableId> "<your answer>"
 *   npm run onboard -- dismiss <intentId> <variableId>      (a question not worth asking)
 *   npm run onboard -- connect <intentId> <ledger.csv>
 *   npm run onboard -- connect-live <intentId> stripe|hubspot|quickbooks [--since YYYY-MM-DD]
 *   npm run onboard -- backtest <intentId>
 *   npm run onboard -- recommend <intentId> <department> "<what to do>" [--kernel execute-autonomously|request-approval|reject] [--risk 0-5]
 *   npm run onboard -- judge <intentId> <recommendationId> accepted|modified|rejected ["note"]
 *   npm run onboard -- outcome <intentId> <recommendationId> good|neutral|bad ["note"]
 *   npm run onboard -- status <intentId>
 *   npm run onboard -- company <companyId> "<your name>"
 *   npm run onboard -- handover <companyId> <department> advise|propose|act-with-approval|act-within-limits ["reason"]
 *   npm run onboard -- principles import <principles.json> <companyId>
 *   npm run onboard -- principles list <companyId>
 *   npm run onboard -- predict "<situation>" "<option a>" "<option b>" [...] [--category <tag>]   (Aura seals its prediction)
 *   npm run onboard -- pending
 *   npm run onboard -- decide --pending <id> --chose <n> --note "<one-line reason>"
 *
 * `principles import` reads the review page's export ({ principles: [{ id, text,
 * status: confirmed|edited|rejected, appliesTo?, examples? }] }) and records the
 * confirmed and edited ones as your stated intent (principle.set). Rejected ones
 * are listed as skipped and never recorded. Re-importing is a no-op for
 * principles whose text is unchanged; changed text is recorded as a new entry.
 *
 * Intent graphs and ledgers live in data/intent (git-ignored), the same place
 * the local host's intent API reads. Shadow recommendations and verdicts live
 * in the one native tenant-scoped host shadow store (`QUICKSILVER_NATIVE_SHADOW_STORE_DIR`,
 * else the native operator root, else `QUICKSILVER_NATIVE_DATA_DIR`, else
 * `QUICKSILVER_DATA_DIR`, else data/intent/shadow-native), the same root and
 * store the web console uses. There is no per-intent file log and no
 * separate learner file. Nothing here acts on the business: connectors only
 * read, and shadow mode only records recommendations and your verdicts.
 *
 * You act as QUICKSILVER_ONBOARD_ACTOR (default entity-founder).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
  applyBeliefUpdate,
  AUTONOMY_DEPTHS,
  backtestRevenue,
  FileLedgerStore,
  loadLedger,
  recordChange,
  replay,
  createIntent,
  FileIntentGraphStore,
  monthlyTotals,
  observeInto,
  readCsvLedger,
  scoreImpact,
  openQuestions,
  questionQuality,
  recordQuestionFeedback,
  learnFromAnswer,
  learnFromDismissal,
  newRanker,
  predictAccept,
  predictionAgreement,
  importPrinciples,
  listPrinciples,
  parsePrincipleExport,
  type Transaction,
} from '@quicksilver/aura'
import { decisionsAsExamples, FileDecisionStore, FilePendingStore, newDecisionId, predictionScoreboard, prequentialOnDecisions, recordDecision, resolvePending, validatePending, verdictsAsDecisions, type Decision, type SealedPrediction } from '@quicksilver/aura'
import { availableTransitions, nextAutomaticTransition, type Facts } from '@quicksilver/kernel/process'
import { validatePlaybook, type PlaybookDefinition } from '@quicksilver/kernel/playbooks'
import { fileRankerStore } from './ranker-store.ts'
import { connectLive, LIVE_PROVIDERS, type LiveProvider } from './live-connect.ts'
import { LiveConnectorError } from '@quicksilver/aura'
import { shadowFacts, shadowReport, type Outcome, type Verdict } from '@quicksilver/kernel/playbooks/shadow'
import { labConnectorPatterns, readLabBoundaries } from './lab-boundaries.ts'
import {
  createNativeShadowRecommendation,
  learnerFromShadowLog,
  readNativeShadowLog,
  updateNativeShadowOverlay,
} from './native-shadow-log.ts'
import { CLI_VALUE_FLAGS, parseCommandArgs } from './cli-args.ts'

const root = process.env.INIT_CWD ?? process.cwd()
const dir = resolve(root, process.env.QUICKSILVER_INTENT_DIR ?? 'data/intent')
const graphs = new FileIntentGraphStore(join(dir, 'graphs'))
const actorId = process.env.QUICKSILVER_ONBOARD_ACTOR || 'entity-founder'
const human = { id: actorId, kind: 'human' as const }
const tenantId = process.env.QUICKSILVER_TENANT_ID || 'nuera'
const ledgerStore = new FileLedgerStore(join(dir, 'ledger'))
// The provider's learned question order (train it with: npm run aura:rank -- train --out data/intent/ranker.json).
const rankerStore = fileRankerStore(join(dir, 'ranker.json'))
const ranker = await rankerStore.load()
// The local, trusted command line acts as the founder's principal.
const principal = { id: actorId, kind: 'human' as const, tenantId, roles: ['intent-provider'] }
const { command: cmd, args, flag, positional } = parseCommandArgs(process.argv.slice(2), { valueFlags: CLI_VALUE_FLAGS.onboard, skipValueAfterAnyFlag: true })

function fail(message: string): never { console.error(message); process.exit(1) }
const workDir = (id: string) => { if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) fail('Invalid intent id.'); return join(dir, 'onboard', id) }
async function readJsonFile<T>(path: string, fallback: T): Promise<T> {
  try { return JSON.parse(await readFile(path, 'utf8')) as T } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fallback; throw e }
}
async function writeJsonFile(path: string, value: unknown) {
  await mkdir(resolve(path, '..'), { recursive: true })
  await writeFile(path, JSON.stringify(value, null, 1), { mode: 0o600 })
}
async function graphOrFail(id: string) { const g = await graphs.get(id).catch(() => undefined); if (!g) fail(`No intent "${id}". Start one with: npm run onboard -- start "<objective>"`); return g }

switch (cmd) {
  case 'start': {
    const objective = positional[0]
    if (!objective) fail('Usage: start "<objective>"')
    const { graph } = await createIntent(objective, { requestedBy: actorId, tenantId, id: `intent-${Date.now().toString(36)}`, mode: 'onboard' })
    await graphs.put(graph)
    console.log(`Intent ${graph.id} (onboard).`)
    for (const q of openQuestions(graph, ranker).slice(0, 3)) console.log(`  ? ${q.variableId}: ${q.question}`)
    break
  }
  case 'answer': {
    const [id, variableId, answer] = positional
    if (!id || !variableId || !answer?.trim()) fail('Usage: answer <intentId> <variableId> "<your answer>"')
    const graph = await graphOrFail(id)
    const numeric = /^\s*\$?\s*-?\d[\d,]*(\.\d+)?\s*$/.test(answer) ? Number(answer.replace(/[$,\s]/g, '')) : undefined
    const fb = recordQuestionFeedback(graph, human, variableId, 'answered', new Date(), ranker)
    const openBefore = openQuestions(graph, ranker).map((q) => q.variableId)
    const r = applyBeliefUpdate(fb.ok ? fb.graph : graph, human, { variableId, value: numeric ?? answer.trim(), provenance: 'HUMAN_SPECIFIED', confidence: 1, sources: [{ type: 'human', ref: actorId, quote: answer.trim() }] })
    if (!r.accepted) fail(r.reasons.join(' '))
    await graphs.put(r.graph)
    if (fb.ok && ranker) await rankerStore.save(learnFromAnswer(ranker, graph, variableId, openBefore))
    console.log(`Recorded your answer for ${variableId}.`)
    for (const q of openQuestions(r.graph, ranker).slice(0, 3)) console.log(`  ? ${q.variableId}: ${q.question}`)
    break
  }
  case 'dismiss': {
    const [id, variableId] = positional
    if (!id || !variableId) fail('Usage: dismiss <intentId> <variableId>')
    const graph = await graphOrFail(id)
    const r = recordQuestionFeedback(graph, human, variableId, 'not-worth-asking', new Date(), ranker)
    if (!r.ok) fail(r.reason)
    await graphs.put(r.graph)
    const learned = learnFromDismissal(ranker ?? newRanker(), graph, variableId, openQuestions(graph, ranker).map((q) => q.variableId))
    await rankerStore.save(learned)
    console.log(`Noted: "${variableId}" was not worth asking (it was Aura's #${r.feedback.rank} of ${r.feedback.openQuestions}).`)
    for (const q of openQuestions(r.graph, learned).slice(0, 3)) console.log(`  ? ${q.variableId}: ${q.question}`)
    break
  }
  case 'connect': {
    const [id, file] = positional
    if (!id || !file) fail('Usage: connect <intentId> <ledger.csv>')
    const graph = await graphOrFail(id)
    const text = await readFile(resolve(root, file), 'utf8')
    const reading = readCsvLedger(text, { source: file.split(/[\\/]/).at(-1)!, blockedPatterns: labConnectorPatterns(readLabBoundaries(root)) })
    for (const w of reading.warnings) console.log(`  ! ${w}`)
    const result = observeInto(graph, reading)
    await graphs.put(result.graph)
    await writeJsonFile(join(workDir(id), 'transactions.json'), { source: reading.source, transactions: reading.transactions })
    await writeJsonFile(join(workDir(id), 'connectors.json'), { connected: [reading.source] })
    console.log(`Connected ${reading.source}: ${reading.transactions.length} transactions.`)
    for (const o of reading.observations) console.log(`  ${o.label}: ${o.value}${o.unit ? ` ${o.unit}` : ''}`)
    for (const r of result.refused) console.log(`  refused ${r.variableId}: ${r.reasons.join(' ')}`)
    break
  }
  case 'connect-live': {
    const [id, provider] = positional
    if (!id || !provider || !(LIVE_PROVIDERS as readonly string[]).includes(provider)) fail(`Usage: connect-live <intentId> ${LIVE_PROVIDERS.join('|')} [--since YYYY-MM-DD]`)
    const graph = await graphOrFail(id)
    const tokenPath = join(dir, 'connectors', 'quickbooks-refresh-token.json')
    let reading
    try {
      reading = await connectLive(provider as LiveProvider, {
        env: process.env,
        fetcher: (url, init) => fetch(url, init),
        refreshTokens: {
          load: async () => (await readJsonFile<{ token?: string }>(tokenPath, {})).token,
          save: (token) => writeJsonFile(tokenPath, { token, savedAt: new Date().toISOString() }),
        },
        ...(flag('--since') ? { since: flag('--since')! } : {}),
      })
    } catch (e) {
      if (e instanceof LiveConnectorError) fail(e.message)
      throw e
    }
    for (const w of reading.warnings) console.log(`  ! ${w}`)
    const result = observeInto(graph, reading)
    await graphs.put(result.graph)
    // Only a ledger feeds the revenue backtest, the same as `connect`.
    if (reading.kind === 'ledger') await writeJsonFile(join(workDir(id), 'transactions.json'), { source: reading.source, transactions: reading.transactions })
    const connectedPath = join(workDir(id), 'connectors.json')
    const connected = await readJsonFile<{ connected: string[] }>(connectedPath, { connected: [] })
    await writeJsonFile(connectedPath, { connected: [...new Set([...connected.connected, reading.source])] })
    console.log(`Connected ${reading.source}: ${reading.observations.length} observations, ${reading.transactions.length} transactions. Read only; nothing was changed in ${provider}.`)
    for (const o of reading.observations) console.log(`  ${o.label}: ${o.value}${o.unit ? ` ${o.unit}` : ''}`)
    for (const r of result.refused) console.log(`  refused ${r.variableId}: ${r.reasons.join(' ')}`)
    break
  }
  case 'backtest': {
    const [id] = positional
    if (!id) fail('Usage: backtest <intentId>')
    await graphOrFail(id)
    const { transactions } = await readJsonFile<{ transactions: Transaction[] }>(join(workDir(id), 'transactions.json'), { transactions: [] })
    if (!transactions.length) fail('Connect a ledger first.')
    const report = backtestRevenue(monthlyTotals(transactions))
    await writeJsonFile(join(workDir(id), 'backtest.json'), report)
    console.log(report.summary)
    for (const r of report.reasons) console.log(`  - ${r}`)
    break
  }
  case 'recommend': {
    const [id, department, description] = positional
    if (!id || !department || !description) fail('Usage: recommend <intentId> <department> "<what to do>"')
    await graphOrFail(id)
    const log = await readNativeShadowLog(dir, tenantId, id)
    const kernel = (flag('--kernel') ?? 'request-approval') as 'execute-autonomously' | 'request-approval' | 'reject'
    const draft = { department, kernel: { recommendation: kernel, riskLevel: Number(flag('--risk') ?? 1) } }
    const record = await createNativeShadowRecommendation(dir, {
      intentId: id,
      description,
      proposedAt: new Date().toISOString(),
      ...draft,
      prediction: predictAccept(learnerFromShadowLog(log), draft),
    }, actorId, tenantId)
    console.log(`Recorded ${record.id} for ${department}. Nothing was executed.`)
    break
  }
  case 'judge':
  case 'outcome': {
    const [id, recId, value, note] = positional
    const allowed = cmd === 'judge' ? ['accepted', 'modified', 'rejected'] : ['good', 'neutral', 'bad']
    if (!id || !recId || !allowed.includes(value ?? '')) fail(`Usage: ${cmd} <intentId> <recommendationId> ${allowed.join('|')} ["note"]`)
    const log = await readNativeShadowLog(dir, tenantId, id)
    const rec = log.recommendations.find((candidate) => candidate.id === recId)
    if (!rec) fail(`No recommendation "${recId}" for intent ${id}.`)
    if (cmd === 'judge' && rec.verdict) fail('This recommendation was already judged; verdicts are not rewritten.')
    if (cmd === 'outcome' && !rec.verdict) fail('Judge the recommendation before recording its outcome.')
    if (cmd === 'outcome' && rec.outcome) fail('The outcome was already recorded.')
    await updateNativeShadowOverlay(dir, recId, cmd === 'judge'
      ? { verdict: value as Verdict, ...(note ? { note } : {}) }
      : { outcome: value as Outcome, ...(note ? { note } : {}) }, actorId, tenantId)
    console.log(`Recorded ${cmd} for ${recId}: ${value}.`)
    break
  }
  case 'status': {
    const [id] = positional
    if (!id) fail('Usage: status <intentId>')
    const graph = await graphOrFail(id)
    const playbook = JSON.parse(await readFile(resolve(root, 'deploy/playbooks/onboard.json'), 'utf8')) as PlaybookDefinition
    const v = validatePlaybook(playbook)
    if (!v.valid) fail(`The Onboard playbook is invalid: ${v.errors.join(' ')}`)
    const connectors = await readJsonFile<{ connected: string[] }>(join(workDir(id), 'connectors.json'), { connected: [] })
    const backtest = await readJsonFile<{ passed?: boolean } | null>(join(workDir(id), 'backtest.json'), null)
    const shadow = await readNativeShadowLog(dir, tenantId, id)
    const facts: Facts = {
      'connectors.connected': connectors.connected.length,
      'observed.variables': graph.variables.filter((x) => x.provenance === 'OBSERVED').length,
      'aura.openQuestions': openQuestions(graph, ranker).length,
      ...(backtest ? { 'backtest.passed': backtest.passed === true } : {}),
      ...shadowFacts(shadow),
    }
    // Where the facts put this business in the playbook (automatic transitions only;
    // hand-over is always a human decision in the intent ledger).
    let stage = playbook.process.initialState
    const visited = new Set([stage])
    for (;;) {
      const next = nextAutomaticTransition(playbook.process, stage, facts)
      if (!next?.allowed || !next.to || visited.has(next.to)) break
      stage = next.to
      visited.add(stage)
    }
    console.log(`Intent ${id}: ${graph.objective}`)
    console.log(`Playbook stage: ${stage}`)
    console.log('Facts:', facts)
    const open = openQuestions(graph, ranker).slice(0, 3)
    const qq = questionQuality(await graphs.list())
    if (qq.scored) console.log(`Question quality: ${qq.answered}/${qq.scored} of Aura's top-3 questions answered rather than dismissed (target 80%).`)
    if (open.length) { console.log('Open questions (answer with: npm run onboard -- answer <intentId> <variableId> "..."):'); for (const q of open) console.log(`  ? ${q.variableId}: ${q.question}`) }
    const waiting = availableTransitions(playbook.process, stage, facts).filter((o) => !o.guard.passed || o.transition.requiresHumanApproval)
    for (const o of waiting) console.log(`  next: ${o.transition.label ?? o.transition.id}${o.transition.requiresHumanApproval ? ' (your decision)' : ''}${o.guard.results.length ? ` — ${o.guard.results.filter((r) => !r.passed).map((r) => r.explanation).join('; ')}` : ''}`)
    const agreement = predictionAgreement(shadow)
    if (agreement.scored) console.log(`Aura predicted your verdict ${agreement.agreed}/${agreement.scored} times (made before each verdict).`)
    const report = shadowReport(shadow)
    if (report.length) {
      console.log('Shadow mode by department:')
      for (const d of report) console.log(`  ${d.department}: ${d.judged}/${d.recommendations} judged, agreement ${d.agreement === null ? '—' : `${Math.round(d.agreement * 100)}%`}${d.readyForHandOver ? ' — ready to propose hand-over' : ` — ${d.reasons.join(' ')}`}`)
    }
    break
  }
  case 'company': {
    const [companyId, name] = positional
    if (!companyId || !name) fail('Usage: company <companyId> "<your name>"')
    const r = await recordChange(ledgerStore, companyId, principal, { type: 'company.create', companyId, tenantId, providers: [{ id: actorId, kind: 'person', name, authority: 1 }] })
    if (!r.ok) fail(r.reasons.join(' '))
    console.log(`Created the intent ledger for ${companyId}, with ${actorId} as its intent provider.`)
    break
  }
  case 'handover': {
    const [companyId, department, depth, reason] = positional
    if (!companyId || !department || !AUTONOMY_DEPTHS.includes(depth as never)) fail(`Usage: handover <companyId> <department> ${AUTONOMY_DEPTHS.join('|')} ["reason"]`)
    const goalId = `dept.${department}`
    const state = replay(await loadLedger(ledgerStore, companyId).catch((e) => fail((e as Error).message)))
    if (!state.goals[goalId]) {
      const g = await recordChange(ledgerStore, companyId, principal, { type: 'goal.set', goal: { id: goalId, label: `Run the ${department} department well`, horizon: 'year', serves: [] } })
      if (!g.ok) fail(g.reasons.join(' '))
    }
    const r = await recordChange(ledgerStore, companyId, principal, { type: 'autonomy.set', goalId, depth: depth as (typeof AUTONOMY_DEPTHS)[number] }, reason ? { reason } : {})
    if (!r.ok) fail(r.reasons.join(' '))
    console.log(`Recorded: ${department} may now ${depth}. Entry ${r.entry.seq}, hash ${r.entry.hash.slice(0, 12)}…`)
    break
  }
  case 'principles': {
    const [sub, ...rest] = positional
    if (sub === 'import') {
      const [file, companyId] = rest
      if (!file || !companyId) fail('Usage: principles import <principles.json> <companyId>')
      let exported
      try { exported = parsePrincipleExport(JSON.parse(await readFile(resolve(root, file), 'utf8'))) } catch (e) { fail(`Could not read ${file}: ${(e as Error).message}`) }
      const r = await importPrinciples(ledgerStore, companyId, principal, exported).catch((e) => fail((e as Error).message))
      for (const x of r.recorded) console.log(`  + ${x.id}${x.changed ? ' (new wording)' : ''} — entry ${x.seq}`)
      for (const id of r.unchanged) console.log(`  = ${id} (already recorded, unchanged)`)
      for (const id of r.skipped) console.log(`  - ${id} (rejected; not recorded)`)
      for (const x of r.invalid) console.log(`  ! entry ${x.index}${x.id ? ` (${x.id})` : ''}: ${x.reasons.join(' ')}`)
      for (const x of r.refused) console.log(`  ! ${x.id} refused: ${x.reasons.join(' ')}`)
      console.log(`Recorded ${r.recorded.length}, unchanged ${r.unchanged.length}, skipped ${r.skipped.length}${r.invalid.length ? `, invalid ${r.invalid.length}` : ''}${r.refused.length ? `, refused ${r.refused.length}` : ''}.`)
      if (r.refused.length) process.exit(1)
      break
    }
    if (sub === 'list') {
      const [companyId] = rest
      if (!companyId) fail('Usage: principles list <companyId>')
      const ledger = await loadLedger(ledgerStore, companyId).catch((e) => fail((e as Error).message))
      if (!ledger.entries.length) fail(`No intent ledger for ${companyId}. Create it with: npm run onboard -- company ${companyId} "<your name>"`)
      const list = listPrinciples(replay(ledger))
      if (!list.length) console.log('No principles recorded yet.')
      for (const p of list) console.log(`${p.id}${p.appliesTo.length ? ` [${p.appliesTo.join(', ')}]` : ''}: ${p.text}\n    set by ${p.setBy} at ${p.setAt}`)
      break
    }
    fail('Usage: principles import <principles.json> <companyId> | principles list <companyId>')
  }
  // ── Decision journal (Aura learns from real decisions) ─────────────────
  //   npm run onboard -- decide "<situation>" "<option a>" "<option b>" [...up to 5] --chose <n> [--note "..."] [--category <tag>]
  //   npm run onboard -- decisions [--export examples|json] [--no-shadow]
  // Journal: data/intent/decisions.jsonl (append-only). Judged shadow verdicts are included as decisions.
  // ── Sealed predictions on your own decisions ─────────────────────────
  //   npm run onboard -- predict "<situation>" "<option a>" "<option b>" [...up to 5] [--category <tag>] [--votes 3] [--threshold 1]
  //   npm run onboard -- pending
  //   npm run onboard -- decide --pending <id> --chose <n> --note "<one-line reason>"
  // Aura predicts before you decide and keeps the prediction sealed until you have.
  case 'predict': {
    const [situation, ...optionTexts] = positional
    const v = validatePending({ situation, options: optionTexts, category: flag('--category') })
    if (!v.ok) fail(`${v.error}\nUsage: predict "<situation>" "<option a>" "<option b>" [...up to 5] [--category <tag>]`)
    const { loadRepoEnv, founderContext, predictOwnDecision } = await import('@quicksilver/agent/decision-predictor')
    loadRepoEnv()
    const journal = await new FileDecisionStore(join(dir, 'decisions.jsonl')).list()
    const principlesPath = resolve(root, 'data/aura/principles.json')
    const ctx = founderContext({ principlesPath, journal })
    const votes = Number(flag('--votes') ?? 3), threshold = Number(flag('--threshold') ?? 1)
    const now = new Date()
    const prediction = await predictOwnDecision(ctx, v.value, { votes, threshold, now })
    if (!prediction) fail('The model did not answer; nothing was recorded. Check the model settings in .env and try again.')
    const id = `pend-${now.getTime().toString(36)}`
    await new FilePendingStore(join(dir, 'pending.json')).add({ id, at: now.toISOString(), by: actorId, ...v.value, prediction })
    console.log(`Aura has made its prediction and sealed it (${id}). It stays hidden until you decide.`)
    v.value.options.forEach((o, i) => console.log(`  ${i + 1}) ${o.text}`))
    console.log(`Now decide: npm run onboard -- decide --pending ${id} --chose <n> --note "<one-line reason>"`)
    break
  }
  case 'pending': {
    const open = await new FilePendingStore(join(dir, 'pending.json')).list()
    if (!open.length) { console.log('No sealed decisions waiting.'); break }
    for (const p of open) console.log(`  ${p.id}  ${p.at.slice(0, 10)}  ${p.situation.slice(0, 80)}${p.situation.length > 80 ? '…' : ''}\n      ${p.options.map((o, i) => `${i + 1}) ${o.text}`).join('  ')}`)
    break
  }
  case 'decide': {
    const pendingId = flag('--pending')
    if (pendingId) {
      const pstore = new FilePendingStore(join(dir, 'pending.json'))
      const p = await pstore.get(pendingId)
      if (!p) fail(`No sealed decision "${pendingId}". See: npm run onboard -- pending`)
      const chose = flag('--chose')
      if (!chose) fail('Usage: decide --pending <id> --chose <n> --note "<one-line reason>"')
      const now = new Date()
      const r = resolvePending(p, { chosen: /^\d+$/.test(chose) ? Number(chose) : chose, note: flag('--note') }, { id: newDecisionId(now), now, by: actorId })
      if (!r.ok) fail(r.error)
      const store = new FileDecisionStore(join(dir, 'decisions.jsonl'))
      await store.append(r.decision)
      await pstore.close(p.id)
      const text = (id: string) => `${id}) ${p.options.find((o) => o.id === id)?.text ?? ''}`
      const pr = r.decision.prediction
      console.log(`You chose ${text(r.decision.chosen)}`)
      console.log(`Aura predicted ${text(pr.pick)} (${Math.round(pr.confidence * 100)}% of ${pr.votes.length} votes; it would have ${pr.wouldAct ? 'acted' : 'asked you first'}).`)
      console.log(pr.pick === r.decision.chosen ? 'Match.' : `Miss.${pr.wouldAct ? '' : ' Asking was the right call.'}`)
      const sb = predictionScoreboard((await store.list()) as Array<Decision & { prediction?: SealedPrediction }>)
      console.log(`So far: ${sb.agreed}/${sb.predicted} predicted right; where Aura would act, ${sb.actedAgreed}/${sb.acted}; it would have asked on ${sb.asked}.`)
      break
    }
    const [situation, ...optionTexts] = positional
    const chose = flag('--chose')
    if (!situation || optionTexts.length < 2 || !chose) fail('Usage: decide "<situation>" "<option a>" "<option b>" [...up to 5] --chose <n> [--note "..."] [--category <tag>]')
    const store = new FileDecisionStore(join(dir, 'decisions.jsonl'))
    const now = new Date()
    const r = recordDecision(human, { situation, options: optionTexts, chosen: /^\d+$/.test(chose) ? Number(chose) : chose, note: flag('--note'), category: flag('--category'), source: 'journal' }, { id: newDecisionId(now), now })
    if (!r.ok) fail(r.reason)
    await store.append(r.decision)
    const all = await store.list()
    console.log(`Logged ${r.decision.id}: you chose ${r.decision.chosen}) ${r.decision.options.find((o) => o.id === r.decision.chosen)!.text}. ${all.length} decision(s) in your journal.`)
    break
  }
  case 'decisions': {
    const exportAs = flag('--export')
    if (exportAs !== undefined && exportAs !== 'examples' && exportAs !== 'json') fail('Usage: decisions [--export examples|json] [--no-shadow]')
    const journal = await new FileDecisionStore(join(dir, 'decisions.jsonl')).list()
    const shadow = args.includes('--no-shadow')
      ? []
      : verdictsAsDecisions(await readNativeShadowLog(dir, tenantId))
    const all = [...journal, ...shadow].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
    if (exportAs === 'examples') { console.log(decisionsAsExamples(all)); break }
    if (exportAs === 'json') { console.log(JSON.stringify({ decisions: all }, null, 1)); break }
    console.log(`${all.length} decision(s): ${journal.length} logged, ${shadow.length} from shadow verdicts.`)
    for (const d of all.slice(-10).reverse()) console.log(`  ${d.at.slice(0, 10)} [${d.source}${d.category ? `, ${d.category}` : ''}] ${d.situation.slice(0, 90)}${d.situation.length > 90 ? '…' : ''} → ${d.chosen}`)
    const sb = predictionScoreboard(journal as Array<Decision & { prediction?: SealedPrediction }>)
    if (sb.predicted) console.log(`Sealed predictions: ${sb.agreed}/${sb.predicted} right (${Math.round(100 * sb.agreed / sb.predicted)}%). Where Aura would act: ${sb.actedAgreed}/${sb.acted}${sb.acted ? ` (${Math.round(100 * sb.actedAgreed / sb.acted)}%)` : ''}. It would have asked on ${sb.asked}${sb.asked ? `, and ${sb.askedWouldMiss} of those it would have got wrong` : ''}.`)
    const b = prequentialOnDecisions(all)
    if (b.decisions) console.log(`Running accuracy (baseline, predict-then-learn): ${Math.round(b.accuracy! * 100)}% over ${b.decisions}; chance ${Math.round(b.chance! * 100)}%; second half ${Math.round(b.laterAccuracy! * 100)}%.`)
    console.log('Export for choice-eval: npm run -s onboard -- decisions --export examples > data/aura/decision-examples.txt')
    break
  }
  default:
    console.log('Commands: start, answer, dismiss, connect, backtest, recommend, judge, outcome, status, company, handover, principles, predict, pending, decide, decisions. See the header of packages/host/src/onboard-cli.ts.')
}
