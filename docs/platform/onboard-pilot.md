# Onboard pilot runbook (M4)

The Onboard pilot runs Quicksilver on **Nuera itself**, on the founder's
computer, in **shadow mode**: it reads the business's records, asks about
gaps, back-tests its forecasts, and recommends. **It does not act.** A
department gets autonomy only when the founder grants it in the intent ledger.

Planned for Jan–Feb 2027 (Quicksilver 0.5.0 is released on the pilot's
evidence, not before).

## Boundaries

- **Read-only records.** Export a CSV from the bank or bookkeeping tool; the
  connector never writes back.
- **AMP is excluded.** Files whose names look like AMP patent material
  ("amp", "patent", "ppa", "provisional") are refused until PPA Rev 4.2 is
  filed. Keep AMP costs out of the export, too.
- **Local data.** Everything is written under `data/intent/` in the repo
  folder, which git ignores and the local host's intent API reads.
- The Sanity Challenge instance is not involved.

## Steps

```powershell
# 1. Start the Onboard intent (answers are recorded as yours).
npm run onboard -- start "Onboard Nuera: understand our costs and grant pipeline."
#    → prints the intent id (intent-…) and the first questions

# 2. Connect the ledger export (CSV with Date and Amount, or Debit/Credit, columns).
npm run onboard -- connect <intentId> path\to\ledger-export.csv

# 3. Answer only what Aura still asks.
npm run onboard -- status <intentId>
npm run onboard -- answer <intentId> <variableId> "your answer"

# 4. Back-test forecasts on the business's own history (needs 12+ months).
npm run onboard -- backtest <intentId>

# 5. Shadow mode: log each recommendation, then judge it (and later its outcome).
npm run onboard -- recommend <intentId> collections "Send a reminder on invoice 1042"
npm run onboard -- judge <intentId> rec-1 accepted|modified|rejected "note"
npm run onboard -- outcome <intentId> rec-1 good|neutral|bad "note"

# 6. Check where the playbook stands and which departments are ready.
npm run onboard -- status <intentId>

# 7. Hand over a department (your decision, recorded in the tamper-evident ledger).
npm run onboard -- company nuera "Brodi"
npm run onboard -- handover nuera collections act-with-approval "20 of 21 accepted in shadow mode"
```

## Playbook stages (deploy/playbooks/onboard.json)

| Stage | Moves on when |
|---|---|
| Connect | at least one connector is connected |
| Observe | at least one value is observed |
| Interview | no open questions remain |
| Back-test | passed (6+ months forecast, error ≤ 30%, 70%+ inside the 80% range); a failure goes back to the interview |
| Shadow | 20+ judged recommendations and 80%+ agreement |
| Graduate | **your decision**: hand over, keep shadowing, or stop |

## What the pilot measures

| Metric | Source |
|---|---|
| Back-test accuracy | `backtest` report (error and range coverage) |
| Shadow-mode agreement | share of recommendations you accept (modified counts half), per department |
| Outcomes | bad outcomes on accepted recommendations block hand-over |
| Human interventions | every verdict and hand-over is recorded with who and when |
| Audit completeness | every observed value names its source; every intent change is in the chained ledger |
| Aura verdict prediction | before each verdict, Aura records the chance you will accept. Scored predict-then-learn, this is the first **fresh** test of Aura's choice agreement (target 70%) |

## Shadow mode in the Onboard pilot

`npm run onboard` records recommendations and verdicts in the native
tenant-scoped host shadow store, the same store the web console uses. The
host no longer has intent-scoped shadow endpoints. Tenant shadow review is in
the web console at `/shadow`.

**Host console:** open `http://127.0.0.1:<port>/console` while the host runs
(`npm run host`). Sign in with your bearer token; it is kept only in that
browser tab. From the console you can:

- state objectives
- answer Aura's questions
- read a company's **intent ledger** (read-only): whether its hash chain
  verifies, the providers, goals with their horizons, weights and autonomy
  per goal, the decision rule, commitments and the recent entries
- follow the **Genesis run** when the host has one configured: what blocks
  it, capital used (compute included), what is left, revenue, net and return
  on capital, each experiment's thresholds and latest measurement, with
  buttons to start, measure, evaluate and decide, and a form that records
  money that already moved (it shows the kernel's reasons when a spend is
  refused or needs your confirmation). The section is hidden when the host
  has no Genesis run

The page itself holds no data: everything comes from the API, under your
own permissions.

A proposal carries:

- `department`, `description` and `reversible`
- `operationalImpact` and `uncertainty` (each 0–5)
- `financialExposure` and `customerFacing`, which are optional
- `evidence`: a list of `{id, title, confidence}`

What the host does with each one:

- **Kernel verdict.** The kernel judges every proposal as if that
  department had already been handed over. The verdict records what
  Quicksilver *would* have done:
  - Low-risk, reversible work with evidence shows `execute-autonomously`.
  - Anything without evidence is refused.
  - Large or irreversible exposure goes to a human.
- **Grounding.** The agent must cite facts from the intent graph. Citations
  that aren't in the graph are dropped, and so are proposals left with none.
- **Nothing executes.** Every record stays `executed: false`.

Aura's learner is derived from the judged native shadow records when read. It
is Aura's inference about you: it never writes to the intent ledger and grants
nothing. Hand-over is still your own `handover` entry.

## Persistence

The pilot uses the one native tenant-scoped host shadow store. Recommendations
are `qs_shadow_recommendations` rows; the verdict, outcome and note are
`qs_shadow_overlays` rows. The root uses the shared native priority
`QUICKSILVER_NATIVE_SHADOW_STORE_DIR`, else
`QUICKSILVER_NATIVE_OPERATOR_STORE_DIR`, else `QUICKSILVER_NATIVE_DATA_DIR`,
else `QUICKSILVER_DATA_DIR`; with none of those set, a local pilot falls back to
`<intent>/shadow-native`. The tenant is `QUICKSILVER_TENANT_ID` (default
`nuera`). The CLI, the host API, the host console and the web console all use
this store and root resolver. There is no per-intent file
log and no separate learner file. The Sanity shadow adapter and its env switch
are deleted.

Set `QUICKSILVER_COMPANY_ID` to the company id of your intent ledger (the one
created with `npm run onboard -- company`) to give the shadow-stage agent your
confirmed decision principles (`npm run onboard -- principles import`). They
are read from the ledger on every generate, so a retired principle stops
applying at once.

The native shadow rows live in the tenant-scoped host shadow store
(`qs_shadow_recommendations` and `qs_shadow_overlays`); the legacy Sanity
Studio schemas are deleted and no host or web process writes Sanity records.

## Feeding Aura

Aura learns best from many real decisions, made in their real context. Each
one is kept so it can be used twice: as a worked example Aura learns from,
and as a test of Aura's predictions.

### The daily 5-minute routine

1. **Judge pending verdicts (about 2 minutes).** In the web console, open
   `/shadow`. Pending records come first; tap accepted, modified or rejected.
   From the command line: `npm run onboard -- judge <intentId> <recId> accepted|modified|rejected "note"`.
2. **Dismiss bad questions (about 1 minute).** Under "Aura still needs to
   know", answer what matters and tap **Not worth asking** on the rest.
   Dismissals teach Aura's question order and count toward question quality.
3. **Log 1 to 3 real decisions (about 2 minutes).** Pick decisions you
   actually made that day, in the business or outside Quicksilver, where you
   had real alternatives. Use the console's **Log a decision** section
   (situation, 2 to 5 options, select the one you chose, and a short "why"),
   or:

   ```bash
   npm run onboard -- decide "A regular asked for 30-day terms on a large order" \
     "Say yes" "Decline and keep cash on delivery" "Offer 15-day terms instead" \
     --chose 3 --note "Good customer, but cash is tight" --category sales
   npm run onboard -- decisions          # recent decisions and the running accuracy
   ```

   Write the options you really considered, before you think about which
   one Aura would pick. The note matters most: it is what Aura learns *why*
   from.

### Where the decisions go

- **The journal:** `data/intent/decisions.jsonl` (git-ignored). The console
  (`POST /api/decisions`) and the CLI write to the same file. It is
  append-only: entries are never edited or removed. Only a human with
  `intent:provide` logs decisions; agents cannot. A logged decision is what
  you did, not stated intent: it never touches the intent ledger and grants
  nothing. (Sanity storage is not implemented for the journal yet.)
- **Shadow verdicts count too.** Every judged recommendation is also read
  as a decision between *accept*, *modify* and *reject* it, with your
  verdict note. These are derived from the native shadow store when read, not
  stored twice.

### How they become examples

```bash
npm run -s onboard -- decisions --export examples > data/aura/decision-examples.txt
npm run -s onboard -- decisions --export json     > data/aura/decisions.json
```

The examples text uses the same format as the `--examples` arm of
`npm run aura:choices:model`: each situation, its options, what you chose
and your note, oldest first. It is the in-context evidence for any later
test of Aura's choice predictions. Keep the honesty rule from the Aura
README: a decision used as an example is never also scored as a test item
in the same run.

### The running accuracy (baseline)

`npm run onboard -- decisions` reports a running accuracy over the Onboard
pilot's decisions and shadow verdicts. The host `GET /api/decisions` and the
host console score the decision journal only; the legacy host shadow log is
gone:

- Each decision is predicted **before** Aura learns from it, oldest first
  (predict-then-learn), with the existing learner (`learn.ts`).
- The features are deliberately simple: keyword flags for declining,
  delaying, compromise, asking, modifying and spending. Option position is
  excluded, and ties are credited 1/k, so the score cannot rise by learning
  "they usually pick b".
- It is shown next to chance (the mean of 1 / number of options), with the
  second-half accuracy and a breakdown by source.

This is a **baseline**, labeled as one everywhere it appears. It is the bar
any real Aura choice model has to beat on the same decisions, not a
measure of Aura itself.

## Sealed predictions on your own decisions (Aura)

Aura learns your intent from your own decisions, in your own business. For each
real decision you face:

```bash
npm run onboard -- predict "<situation>" "<option a>" "<option b>" [...up to 5] [--category pricing]
npm run onboard -- decide --pending <id> --chose <n> --note "<one-line reason>"
npm run onboard -- pending       # sealed decisions still waiting for you
npm run onboard -- decisions     # the journal and the running score
```

- `predict` asks the model 3 times (the v3 method: everything you have given,
  then each option against each goal, told plainly that it is your own
  decision) and seals the result in `data/intent/pending.json`. You do not see
  it until you decide.
- `decide --pending` records your choice and reason in the journal, then
  reveals and scores the prediction. A reason is required: reasons are what
  Aura learns most from.
- Ask when unsure: when the 3 votes disagree, Aura would have asked you
  instead of acting. The score shows agreement where it would act and how
  often it would ask, so the threshold (`--threshold`, default all votes) can
  be set from real data.
- Every logged decision becomes an example for the next prediction.
