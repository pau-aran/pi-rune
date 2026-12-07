# The `pi.*` event contract

A Pi extension and a Daisy Bloom plugin form a pair: the extension writes through Pi's extension API, the bridge forwards what it wrote on `/api/event`, and the plugin draws it. The bridge passes the extension's data through unchanged and keeps only the latest widgets and title per session, to replay them (below). Code: `src/translate/extension-events.ts`; example plugin: `../plugins/pi-widget/`.

## Frame

`pi.*` events are outside OpenCode's `V2Event` union. `EventBus.publishExtension` sends them in the usual SSE frame, without `location` or `durable`:

```json
data: {"id":"evt_…","created":1796104405017,"type":"pi.widget","data":{…}}
```

- `sessionID` is the OpenCode session ID Daisy Bloom uses (`ses_…`), not the raw Pi ID.
- A plugin receives them with `Server.OnEvent("pi.")` (or a full type such as `"pi.widget"`); `event.data` is the object below. JSON `null` arrives as `null`.

## Replay

Each new `GET /api/event` connection receives, right after `server.connected`, the current extension state in the same frames as the live events, with fresh `id` and `created`: for each session, one `pi.widget` per widget that is set (never a clear), then its latest `pi.title`. A client that connects late, reconnects or restarts thus draws what a connected client draws.

- **Widgets** are kept by session and key, and removed when the extension clears them (`lines: null`).
- **Titles** are kept per session; Pi has no clear for them.
- **`pi.message` and `pi.session.open` are not replayed.** Each is a one-time action or log entry with no "current" state: replaying would repeat tab opens or one-time reactions on every reconnect. Pi keeps custom messages in the session file, which is where history belongs.

Lifetime:

- In RPC mode Pi keeps no widget state: `setWidget` and `setTitle` are written to stdout and forgotten. When a Pi process ends (idle eviction, crash, extension shutdown) and the session's next process starts, Pi reloads its extensions and fires `session_start`, where an extension sets its widgets again; Pi's TUI likewise resets all extension UI when it rebinds a session (`resetExtensionUI`).
- So the bridge keeps a session's state while its process is gone: Daisy Bloom still shows the widget of an evicted session after a reconnect. The first event from the session's next Pi process replaces the state: the bridge sends a clear for each old widget, then forwards what the new process sets.
- Deleting the session drops its state. Nothing else ends a session for good; the state is in memory and ends with the bridge.

## Events

| Event | From Pi / bridge | `data` |
|---|---|---|
| `pi.widget` | `ctx.ui.setWidget(key, lines, { placement })`, which RPC mode sends as `extension_ui_request` `setWidget` | `{ sessionID, key, lines, placement }` |
| `pi.title` | `ctx.ui.setTitle(title)`, sent as `extension_ui_request` `setTitle` | `{ sessionID, title }` |
| `pi.message` | `pi.sendMessage({ customType, … })`: the `message_end` of a `custom` message | `{ sessionID, customType, content, display, details }` |
| `pi.session.open` | `POST /api/pi/sessions/:sessionID/open` (called by `daisy-bloom session new` / `daisy-bloom session open`) | `{ sessionID, parentID, directory, focus }` |

### `pi.widget`

| Field | Type | Meaning |
|---|---|---|
| `sessionID` | `string` | The session whose Pi process sent it. |
| `key` | `string` | The extension's widget key. A later event with the same key replaces the widget. |
| `lines` | `string[] \| null` | The widget's text lines; `null` clears the widget. RPC mode supports only string arrays: component factories never reach the bridge. |
| `placement` | `"aboveEditor" \| "belowEditor"` | Where Pi's TUI draws it; `"aboveEditor"` when the extension gave none. |

### `pi.title`

| Field | Type | Meaning |
|---|---|---|
| `sessionID` | `string` | The session whose Pi process sent it. |
| `title` | `string` | The terminal title the extension asked for. It is not the session's name (that is `session.renamed`). |

### `pi.message`

Sent on the `message_end` that Pi emits for each custom message it adds to the session. The message is also in Pi's session file, but the bridge does not show custom messages in Daisy Bloom's transcript (`docs/translation.md`).

| Field | Type | Meaning |
|---|---|---|
| `sessionID` | `string` | The session it was added to. |
| `customType` | `string` | The extension's key for the message kind; a plugin filters on it. |
| `content` | `string \| (TextContent \| ImageContent)[]` | Pi's message content, unchanged. |
| `display` | `boolean` | Whether Pi's TUI shows the message. |
| `details` | `unknown` | The extension's own data, or `null` when it gave none. |

### `pi.session.open`

Published by the bridge when a caller asks to open a session as a Daisy Bloom tab (`daisy-bloom session new` unless `--no-open`, or `daisy-bloom session open`). Not replayed on reconnect.

| Field | Type | Meaning |
|---|---|---|
| `sessionID` | `string` | The OpenCode session ID to open as a tab. |
| `parentID` | `string \| null` | The session's parent ID, or `null` for a root session. |
| `directory` | `string` | The session's working directory. |
| `focus` | `boolean` | Whether to focus the tab (`false` by default so background spawns leave user focus untouched). |

## Built-in plugins

- `../plugins/pi-widget/` keeps the latest lines per session and widget key and draws the open session's widgets in the `window.bottom` slot: above-editor widgets first, then below-editor ones, by key. Daisy Bloom's plugin contract has no slot beside the composer, so both placements draw at the window's foot. On each `server.connected` it forgets every widget, so the replay that follows rebuilds exactly the bridge's state, without a widget cleared while Daisy Bloom was disconnected.
- `../plugins/pi-sessions/` subscribes to `pi.session.open` across connected servers and calls `Tabs:Open` with `focus = data.focus == true`.

## Not forwarded here

`notify` and the dialog methods (`select`, `confirm`, `input`, `editor`) use Daisy Bloom's toasts and forms, not `pi.*` events. `setStatus` and `set_editor_text` are dropped. See [the translation table](translation.md).
