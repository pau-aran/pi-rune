# prune: what can we stop maintaining? (survey, no deletions yet)

Repo root. Read `tasks/_wave5-common.md`, root `ARCHITECTURE.md`, `bridge/contract/boot-requests.md`, `bridge/src/routes/declined.ts`.

## Goal
Daisy Bloom talks only to the daisy-bloom bridge. Much of the upstream app serves OpenCode-only features the bridge declines (automations, jobs, client MCP, integrations, plugins marketplace, pairing, usage, browser engine, office engine, Zen sign-in/connect, updater, dictation/Hex, goal, subagents, SSH/WSL remotes, web build, installer...). The user wants to know what code we could stop carrying.

## Work (report only; do not delete anything on `pi`)
1. For each feature crate (`features/*`), plugin (`plugins/*`), app (`apps/*`) and large crate, decide: **used by Daisy Bloom**, **dead with the bridge** (unreachable or hidden because the bridge answers 501/empty), or **unclear**. Back each verdict with evidence: the endpoint it needs and the bridge's answer, and a `--tree`/`--snap` look where useful.
2. For removable items, find the **cheapest removal mechanism with respect to upstream merges**. Deleting files makes every upstream edit to them a modify/delete conflict; options include Cargo feature flags off by default in our build, dropping from `default-members`/workspace, not registering a `Feature`, plugin exclusion lists, or real deletion. Estimate per item: lines no longer built, binary size and build time saved, and the merge cost of each mechanism (how often upstream touched it: `git log --since=60.days upstream/dev -- <path> | wc -l`).
3. Prototype the single best mechanism on your branch on 2–3 clearly dead items, build, measure binary size and clean build time before/after, and check the app still works (snapshot of the new-session page and a session). Push the branch; it will not be merged without the user's decision.

## Ports
Direct mode bridge on `4322`, `RUNE_DIRS_ROOT=/tmp/daisy-bloom-prune`.

## Done when
`bridge/docs/prune.md` on your branch: the table (item, verdict, evidence, mechanism, lines, upstream churn, risk), the prototype's measurements, and a recommended plan in order. Report a short summary.
