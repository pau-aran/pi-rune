# Wave 3: shared rules

Wave 2 is merged: prompts stream, sessions reload, and every boot or session-open request has a deliberate answer. Read `HANDOFF.md`, `docs/translation.md`, `src/runtime.ts` and `contract/endpoints.md` before you start. Wave 2's rules in `tasks/_wave2-common.md` still apply.

- **Parallel units:** `extension-ui`, `seam` and `parity` run at the same time. `src/runtime.ts` is shared: put your logic in your own files and change `runtime.ts` only by the few lines that call into them. Report any other change you need there.
- **Pi's extension UI protocol:** `docs/rpc-extension-ui.md` in Pi's docs (`$(dirname $(readlink -f $(which pi)))/../docs`, or `~/.local/share/mise/installs/pi/latest/pi/docs`).
- **A test extension:** a Pi extension that calls the UI methods you need lives in your scratch directory and is passed to Pi with its normal extension option; it never goes into the user's Pi config.
- **Model calls:** use the user's default model and keep live turns to the few the criteria need.
- **Daisy Bloom binary:** `../target/dev-fast/opencode-desktop` (shared; do not rebuild it unless your brief says so). Use only your brief's port, direct mode (`--server http://127.0.0.1:<port>`), and `RUNE_DIRS_ROOT=/tmp/daisy-bloom-<unit>`. Port `3084` (isolated mode) is not available in this wave.
