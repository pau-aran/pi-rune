# Pi drives the browser pane

Daisy Bloom's browser pane already speaks OpenCode's `experimental.browser` v4 protocol, the desktop side of upstream's `@opencode/plugin-browser` (`packages/plugin-browser/src/` at `contract/OPENCODE_REV`). The bridge serves the server side, and a Pi extension gives Pi upstream's browser tools. Code: `src/browser/`.

```
Pi (extension.ts) ──loopback HTTP, session token──▶ bridge (routes.ts, tools.ts)
                                                     │  machine.ts: one session's attachment and its commands
Daisy Bloom pane ◀── /api/event rpc.experimental.browser.control (attached, command, cancel)
Daisy Bloom pane ──▶ POST /api/rpc/experimental.browser/{attach,state,command,result}
```

## Protocol

- The desktop holds `attach` open while a session is open in a window. The bridge answers it with `"closed"` when the desktop detaches and `"replaced"` when another window attaches. There is no permission grant, so an attach is attached at once and the `attached` control goes out immediately.
- `state` publishes the session's tabs. A tool call fails with `[browser.tab_unavailable]` for a tab that isn't listed, and its command carries the tab's `generation`.
- A tool call becomes a pending command and a `command` control. The desktop fetches it with `command` and answers with `result`. A command that takes longer than 60 s fails with `[browser.timeout]`, and the desktop is told to `cancel` it. If the desktop detaches mid-command, the call fails with `[browser.disconnected]`.
- `tunnel.*` answers `unavailable` ("Browser stream tunnel is disabled."), as upstream does with streaming off. The desktop uses the tunnel only for remote servers, and a local sidecar session never opens it (`apps/desktop/src/surfaces/browser/rpc/tunnel.rs`).

`machine.ts` is the explicit state machine: `Attachment` is `detached | attached`, and `stepAttachment` returns effects. Timers (`start-timer`) and the end of a held `attach` come back into it as events.

## Tools

The 44 operations of upstream's `Browser.Operations` (`operations.ts`) keep upstream's descriptions, parameters and action JSON. Pi tool names cannot contain dots, so `browser.tabs.open` becomes `browser_tabs_open`, and text the model reads names the tools that way. `tools.ts` ports upstream's tool logic: aliases (`query`, `value`, `id`, `requestID`), URL checks, `evaluate`'s async wrapping, waits (`waitPlan`, element polling), workspace files (`tabs.open({ path })`, `navigate({ tabID, path })`), uploads, and captures. Image files come back to the model as image content. Every capture is also saved under `<state>/daisy-bloom/browser-exports/<sha256(session)>/`, and the result names its path. Upstream's permission rules and its browser skill are not ported, because Pi has no permission system. Three guideline bullets on `browser_tabs_list` stand in for the skill.

## Pi extension and IPC

`extension.ts` runs inside each Pi the bridge spawns (`--extension`, written to `<state>/daisy-bloom/extensions/` by a compiled bridge). It calls the bridge's `/daisy-bloom/browser/{tools,status,call}` over loopback HTTP:

- **Why HTTP.** The bridge is already an HTTP server on loopback, and Pi's stdio belongs to the RPC protocol. Pi's RPC mode offers no channel for an extension to call the bridge and wait up to a minute for an answer. HTTP also lets the extension's `fetch` abort a call when Pi aborts the tool: the bridge sees the request's `signal` and cancels the command on the desktop.
- **Why a token.** Each Pi gets `DAISY_BLOOM_BROWSER_TOKEN` = HMAC-SHA256(per-run secret, session ID) with `DAISY_BLOOM_SESSION_ID`. The bridge recomputes it, so a Pi can drive only its own session's pane, and Pi never sees the bridge's Basic-auth password. These routes skip that password check and check the token instead.

## Availability

As upstream, the tools are offered only while the session has an attached pane. The extension registers them inactive, asks `/daisy-bloom/browser/status` on `before_agent_start` and `turn_start`, and switches them on or off with `pi.setActiveTools`. Daisy Bloom attaches every session open in a window, as upstream's desktop does. A session not open in Daisy Bloom (prompted from the CLI, another project, or with the app closed) has no browser tools. If the pane detaches during a run, the next call fails with `[browser.not_attached] … Open a browser tab in this session in Daisy Bloom first.`, and `browser_tabs_list` answers `connected: false` without an error.
