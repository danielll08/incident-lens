# Incident Lens

Incident Lens helps on-call engineers reconstruct a checkout outage from an evidence bundle. It checks for a bad deploy, database saturation, a Redis failure, and a payment-provider failure in parallel. Each hypothesis comes with file-and-line citations. The final report explains what started the incident, what amplified it, and what to do next.

The interactive demo uses **INC-4711**, a synthetic checkout outage. Checkout timeouts and an exhausted Postgres pool are both visible. The deploy notes and payment-service logs connect the rollout of `SETTLEMENT_V2` to a skipped connection release. Pool saturation follows, which changes what the on-call engineer should address first. A second non-interactive regression corpus, **INC-5300**, inverts the trap: the deploy is innocent and sustained Redis checkout-session eviction is the real initiating cause.

![Parallel hypothesis fan-out with cited evidence and the verified Archil usage map](docs/incident-lens-fanout.jpg)

**Archil status.** The first approved live smoke passed on 2026-12-11 UTC in `aws-us-west-2`, and the smoke disk was deleted and verified gone after proof capture. The default quickstart still runs locally without credentials. Gemini is optional as a validation layer; deterministic rules always render the published causal facts and remediation.

## Architecture at a glance

```text
React console -> Node API -> investigation engine
                              |
                        EvidenceStore
                              |
                   synthetic corpus objects
                              v
                Archil root evidence disk
                              |
     +------------+-----------+-----------+------------+
     |            |           |           |            |
 bad-deploy   database    cache/Redis   payment-provider
 agent        saturation  agent         agent
     +------------+-----------+-----------+------------+
        parallel serverless evidence searches on the shared root

Lifecycle proof on the same disk:
  cp-base checkpoint -> four copy-on-write branches -> per-hypothesis mirrors
  root artifact writes -> cp-final checkpoint -> root diff (7 changed paths)
```

## Why Archil unlocks this

The investigation topology needs three things at once: many parallel readers over the same evidence, isolated per-hypothesis write namespaces, and a verifiable before/after record of what the investigation wrote. Recreating that with ordinary infrastructure means copying the bundle per agent or building snapshot, branch, search, and diff orchestration before the product idea can even be tested.

Archil collapses those primitives into the demo path: serverless grep fans out evidence searches without provisioning search workers; a base checkpoint freezes the evidence state; cheap copy-on-write branches give each hypothesis its own artifact mirror; and a final checkpoint diff makes the written artifacts auditable. Grep has no branch selector, so the searches intentionally read the shared root evidence while the branches prove isolated artifact writes.

## First live smoke proof

First approved smoke, 2026-12-11 UTC, `aws-us-west-2`:

| Claim | Verified result |
| --- | --- |
| Serverless grep searches | **12/12 completed** against the shared root evidence |
| Branch artifact mirrors | **4/4 read back byte-exact** |
| Evidence citations | **26/26 verified** against the synthetic corpus |
| Root checkpoint diff | **7 changed paths**, including the final report plus four hypothesis artifact JSON files |
| Investigation-side serverless usage | **14 calls / $0.0007** list-price estimate |
| Simulated storage/search primitives in the Archil usage map | **0** |

The 14-call in-app total excludes the separately captured preflight exec; including that preflight, estimated serverless usage was 15 calls / $0.00075 at list price before tiny storage/egress and billing rounding. Machine-readable proof is included in this repository: [readback verification](docs/demo-proof/readback-verify.json), [preflight](docs/demo-proof/preflight.json), [local API capture](docs/demo-proof/local-api-capture.json), [cleanup dry-run](docs/demo-proof/cleanup-dry-run.json), [cleanup deletion](docs/demo-proof/cleanup-delete.json), and [v2 recording metadata](docs/demo-proof/incident-lens-demo-archil-v2-voiced-recording-metadata.json).

## Validated on multiple incident types

The live Archil smoke above proves the storage/search lifecycle. Separately, the generalized reasoning engine was validated in mock mode against **two synthetic incident types with inverted correct answers**. The same unmodified `InvestigationService` ran both corpora. The probe asserts the expected outcomes externally and does not modify the engine; deterministic causal selection and remediation are evidence-derived rather than keyed to the incident ID. This validation is local-file/mock evidence reasoning, not a second Archil smoke.

| Incident | Correct answer the engine had to discover | Engine result | Score pattern | Citation-backed first action |
| --- | --- | --- | --- | --- |
| INC-4711 | `payments-service v2.18.0` enabled `SETTLEMENT_V2`; the settlement path skipped connection release, exhausted Postgres, and checkout 5xx followed | **Correct**: deploy-caused Postgres exhaustion, confidence **0.95** | bad-deploy **0.90**, database-saturation **0.80**, cache-failure **0.08**, provider-failure **0.00** | Disable `SETTLEMENT_V2` or roll back `payments-service` |
| INC-5300 | recommendations prefetch filled shared Redis; sustained maxmemory eviction removed live `checkout-session` keys and checkout failed closed | **Correct**: Redis cache eviction, confidence **0.93** | cache-failure **0.96**, bad-deploy **0.00**, database-saturation **0.05**, provider-failure **0.02** | Pause the recommendations prefetch and protect or scale the Redis checkout-session namespace |

Regression proof is machine-readable in [generality-mock-probe.json](docs/demo-proof/generality-mock-probe.json). On 2026-12-11 UTC the full source workspace verification passed: `npm run typecheck`, **116/116 tests**, `npm run build`, and `npm run probe:generality`. The curated public export intentionally omits scaffold-only wizard/deploy tests; its exact validation passed **91/91 tests**, typecheck, build, the generality probe, and a mock quickstart through the Vite proxy with 22 citations, 15 grep rows, and 7 explicitly simulated lifecycle rows. The regression suite also covers adversarial mutations for negated prefetch and operations, dry-run Redis evidence, success-only or 4xx responses, internal status codes masquerading as public impact, untimed evidence, disjoint eviction minutes, temporal inversion, missing mitigation, rollback-only deployment evidence, provider outages, duplicate exclusions, opposite model prose, unrelated remediation, and self-excluding causal verdicts.

## Quickstart

Use Node.js 22.19 or later. Run these commands from the directory containing this README and `package.json`.

```sh
npm ci
EVIDENCE_ADAPTER=mock INCIDENT_LENS_LLM=0 npm run dev
```

Open <http://localhost:5173> or the URL printed by Vite. Click **Run parallel investigation**. Watch the fan-out progress counters, click any citation card to open the inline **Evidence inspector** at the exact file line, then scroll to **Root cause report** for the causal timeline and remediation runbook. The server generates the same fixture files at each mock startup in `.tmp/incident-corpus/`.

## Mock and Archil behavior

| Operation | Mock mode (default) | Archil mode (first live smoke verified) |
| --- | --- | --- |
| Prepare evidence | Generate and read synthetic files locally. | Upload the same corpus as objects on an Archil disk. |
| Search and cite | Search actual fixture text and return matching paths, 1-based line numbers, and excerpts. | Run parallel Archil grep against the root disk, scoped to corpus paths, and cite the returned matches. |
| Preserve and branch | Show explicitly simulated checkpoint and branch rows. | Checkpoint the root evidence and create four copy-on-write branches from that checkpoint. Each branch serves as a best-effort mirror of its hypothesis JSON. |
| Record and compare outputs | Keep the report in run state and show an explicitly simulated diff row. | Write the report and four hypothesis JSON files on the root disk, then checkpoint and diff the root. Branch mirror failures fail strict smoke; otherwise they are reported separately in the diff details. |
| Reconcile findings | Deterministic evidence rules render the report; optional Gemini validates citation and timeline structure. | Same report logic and Gemini option. |

Archil grep has no branch selector, so all four hypotheses search the root evidence. The checkpoint diff compares the root before and after the investigation artifacts are written. It shows which files changed. Before writing, the adapter pins a hash of the local synthetic fixture revision in `incident-lens-fixture-version.json` and refuses to overwrite different existing corpus bytes on a shared disk. For credit hygiene, serverless grep is sent as one direct HTTP attempt per logical search rather than through SDK-hidden transient retries; a transient failure fails closed and the attempt is still counted conservatively in the local budget.

## How it works

1. The Vite/React console starts a run through the Node/TypeScript API and polls for progress.
2. The investigation engine runs four predefined hypothesis checks concurrently through the `EvidenceStore` interface. Each check searches relevant parts of the bundle, scores matches, records supporting citations, and reports per-hypothesis probe progress; a failed hypothesis degrades independently instead of discarding the other agents' evidence.
3. Deterministic evidence rules use those results to identify the likely initiating event, distinguish downstream effects, and build a cited timeline and remediation steps. Optional Gemini validates citation/timeline structure and a machine-checkable causal verdict but cannot overwrite the published causal facts. The operation log shows the run's storage and search steps.

| Area | Source |
| --- | --- |
| Evidence generation and adapters | [Corpus](src/server/evidence/corpus.ts), [local store](src/server/evidence/mockStore.ts), [Archil store](src/server/evidence/archilStore.ts) |
| Fan-out, scoring and report | [Investigation engine](src/server/investigation/engine.ts), [evidence signals](src/server/investigation/evidenceSignals.ts), [causal-chain evaluation](src/server/investigation/causalChains.ts), [citation validation](src/server/investigation/reconciler.ts) |
| UI and API | [Console](src/client/App.tsx), [evidence inspector](src/client/components/EvidenceInspector.tsx), [API](src/server/api.ts) |

### Optional Gemini validation

Set `INCIDENT_LENS_LLM=1` and configure a key to enable Gemini validation. Gemini receives the collected findings and allowed citation IDs and proposes a structured causal chain plus a machine-checkable causalVerdict. The server validates citation references, timestamps, stage-specific evidence use, causal ordering, exact structured causal agreement, and first remediation direction. The published root cause, timeline, and remediation are still rendered by deterministic evidence rules so unsupported model free text cannot override the evidence. If validation passes, the report is labeled `Gemini causal check · deterministic report`; that label means the model output passed citation/timeline checks and its structured causalVerdict exactly agreed with the deterministic evidence chain. It does not mean model free text was published or independently proves causation. If Gemini is disabled, unavailable, or ungrounded, the UI labels the deterministic path or fallback truthfully. The four hypothesis checks use predefined rules in both cases. [Gemini reconciler](src/server/ai/gemini.ts)

## Scripts and configuration

| Script | Purpose |
| --- | --- |
| `npm run dev` | Start Vite and the watched API server. |
| `npm run seed` | Regenerate the synthetic fixture files. The mock server also does this on startup. |
| `npm run typecheck` | Type-check the client, server and tests. |
| `npm test` | Compile and run the Node test suite. |
| `npm run build` | Build the server and client into `dist/`. |
| `npm run start` | Serve the built app and API together on the API port. |
| `npm run archil:preflight` | After explicit smoke approval, create/reuse the smoke disk and use one serverless exec call to prove the mounted checkpoint CLI path before the full investigation. |
| `npm run archil:verify -- --run-id <id>` | After the smoke, independently read back the fixture marker, report and hypothesis artifacts, byte-exact branch mirrors, citations, and checkpoint diff without printing credentials. |
| `npm run archil:cleanup` | Dry-run or explicitly delete a verified Incident Lens smoke disk after the approved smoke evidence has been captured. Deletion requires `--confirm-delete` and verifies the fixture revision marker first. |
| `npm run capture:run -- <output.json>` | Capture the local API health, overview, usage counters, and latest run JSON without credentials for smoke/demo evidence. |
| `npm run probe:generality` | Run the same engine against INC-4711 and INC-5300 in mock mode and write a machine-readable correctness artifact. |

| Variables | Behavior |
| --- | --- |
| `API_HOST`, `API_PORT`, `VITE_PORT` | Default to `127.0.0.1`, `3000`, and `5173`. Vite proxies API requests to the API port. |
| `INCIDENT_CORPUS_DIR` | Local fixture directory, default `.tmp/incident-corpus`. |
| `INVESTIGATION_TIME_SCALE` | Scales demo pacing delays. Default `1`. |
| `INCIDENT_LENS_LLM` | Set to `1` to opt into Gemini validation. The default is deterministic reconciliation. |
| `GEMINI_API_KEY`, `GEMINI_ENV_FILE` | Use the environment or an owner-only local file. The default file is `~/.config/ai-keys/gemini.env`. |
| `GEMINI_MODELS`, `GEMINI_MODEL` | Override the ordered model list (comma-separated) or select a single model. The list takes precedence. |
| `EVIDENCE_ADAPTER`, `ARCHIL_SMOKE_OPT_IN` | Default to mock. The real adapter requires `EVIDENCE_ADAPTER=archil`, `ARCHIL_SMOKE_OPT_IN=1`, and explicit approval for the run. |
| `ARCHIL_API_KEY`, `ARCHIL_REGION`, `ARCHIL_DISK_ID` | Configure credentials, the matching supported region, and an optional existing disk. Use the environment or `~/.config/incident-lens/archil.env` with owner-only permissions. |
| `ARCHIL_MAX_SMOKE_TOOL_CALLS` | Investigation-side serverless call cap. Default `19`, reserving one call for the separately captured preflight inside the total smoke cap of 20. |
| `ARCHIL_SMOKE_STRICT` | Set to `1` for the approved smoke so checkpoint, branch creation, artifact mirror, or root diff failures fail the run. |

## Verification

Run `npm run typecheck`, `npm test`, `npm run build`, and `npm run probe:generality` from this directory. The suite covers local file-and-line search, both synthetic incident outcomes, causal-chain temporal and provenance rules, structured causal Gemini validation and fallback, and offline Archil configuration and opt-in checks. For a manual mock check, expand a citation and compare its excerpt to the corresponding fixture line. Then confirm that the report separates the rollout from the downstream pool exhaustion and that the usage map marks checkpoint, branch, and diff as simulated.

Earlier local checks passed for the build, test suite, and mock browser flow. One historical live local Gemini run passed structured causal validation before the generality refactor while deterministic rules rendered the report. The current generalized validation path is covered by fixture-backed structured-output tests; no new provider call was part of the final export validation. The path is also covered by citation, temporal, causal-order, and adversarial remediation regression tests. The approved 2026-12-11 live smoke additionally read back the fixture marker, final report, four hypothesis artifacts, four byte-exact branch mirrors, 26/26 citations, and a base/final root diff with 7 changed paths, including all five investigation artifact JSON files.

## Safety and data boundaries

- All included logs, metrics, traces, deploy notes, and runbooks are synthetic. Use the demo corpus for optional provider calls.
- The default app run uses the local filesystem and deterministic rules. Enabling Gemini sends synthetic findings and excerpts for validation. Enabling Archil sends the synthetic corpus and investigation artifacts for storage and search.
- Keep credentials in the environment or an owner-only file outside the repository. Keep an approved Archil smoke on a local instance because the run action can trigger remote writes. After proof capture, clean up the smoke disk with `npm run archil:cleanup -- --name incident-lens-evidence --confirm-delete`; run it without `--confirm-delete` first for a dry run. Never delete a user-supplied `ARCHIL_DISK_ID` unless the user explicitly approves that exact disk.
- The remediation runbook is advisory. Incident Lens shows proposed actions for an engineer to review.
- Built during the Archil Holiday Hackathon with AI-assisted development and an existing application template.

## Verified boundaries

The first live smoke verifies object writes, root grep, checkpoints, branch creation, byte-exact branch artifact mirrors, and the root diff for the synthetic corpus. It does not prove branch-scoped grep, sandbox execution inside the investigation loop, production incident data, or autonomous model-generated hypothesis selection. The multi-incident validation is mock-mode evidence reasoning over synthetic corpora; it is not a second Archil smoke and does not prove arbitrary user-supplied evidence bundles. Archil grep reads the shared root evidence because the grep API has no branch selector. The cost figure is a local serverless list-price estimate and excludes tiny storage/egress and any billing-system rounding.
