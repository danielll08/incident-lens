# Incident Lens

## User and problem

An on-call engineer at a small software team needs to decide what to mitigate first during an outage. Logs show timeouts, the database dashboard shows saturation, and the release notes show a canary. The engineer has to determine which signal started the failure and explain the decision in the handoff.

## The moment it clicks

Click **Run parallel investigation** on the synthetic checkout incident. Four hypothesis cards gather evidence from the same bundle. The database hypothesis finds genuine pool exhaustion. The deploy hypothesis finds the canary and a payment-service line where the new settlement path skips releasing a connection. The final timeline puts these findings in order and gives the engineer a cited reason to disable the flag or roll back before checking recovery.

## What runs

The demo generates fixture files, searches their contents, scores competing hypotheses, and assembles a timeline and remediation runbook. The cited paths and line numbers make the result inspectable. The mock adapter runs locally and simulates checkpoint, branch, and diff operations. The Archil adapter uses copy-on-write branches as artifact mirrors and searches the root evidence; the first approved live smoke verified object writes, grep, checkpoints, branch mirrors, and the root diff on 2026-12-11 UTC.

Deterministic rules drive the searches and render the published causal facts and remediation. The optional Gemini reconciler validates citation, temporal, stage-order, remediation-direction structure, and exact machine-checkable causal agreement; unsupported or unavailable model output falls back without affecting the rendered facts.
