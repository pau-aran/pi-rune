# Wave 2: shared rules

- **Required reading:** `contract/endpoints.md`, all of "Wire facts the OpenAPI schema does not say". It corrects `PLAN.md` 7.4 (see `PLAN.md` 10).
- **Ground truth:** `contract/capture/*.jsonl` and `contract/endpoints.md` are recordings of the client talking to a real OpenCode server, before it used the Pi bridge. Match the recorded response shapes and event order. Where the recording and the OpenAPI schema disagree, the recording wins; say so in your report.
- **Routes:** export your routes from your own file as an array in the shape `src/server.ts` already uses (`{ method, pattern, handle }`), and add one spread line for it in `src/server.ts`. That line is the only edit you make outside the files you own.
- **Stubs:** `src/routes/boot.ts` holds empty placeholder responses. Delete the placeholder for each endpoint you take over.
- **Pi layer:** use `src/pi/index.ts` as documented in `docs/pi-layer.md`. Report gaps instead of editing `src/pi/**`.
- **Commit and push as you go:** one commit per working step, `git push` after each. An unpushed branch is invisible to the orchestrator.
- **Scripted Daisy Bloom runs:** `tools/capture.sh` and `tools/scenarios/*.json` drive Daisy Bloom without a visible window; `--script` needs `--realtime --harness-writes` to send writes.
