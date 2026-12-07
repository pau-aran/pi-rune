# Pi providers and packages in Daisy Bloom

Audit of how Pi discovers, authenticates, and extends model providers, how the bridge handles them today, and the native flow in Daisy Bloom.

## Using providers

Open **Settings → Providers** and select **Show more providers** for the full list; the **+** beside the model picker's search opens the same Connect dialog. Providers that Pi gets from packages are installed under **Settings → Pi packages**.

- **API key:** Select **API key** and save it. Daisy Bloom uses the same Pi credentials as the terminal. To disconnect, remove the stored key from the provider's account menu. If the provider also gets credentials from the environment or `models.json`, those still work after removal.
- **Account sign-in:** Run `pi auth login <provider>` in a terminal, or add `--no-browser` for an alternative method where Pi offers one. Pi's prompts and callbacks do not have a structured CLI handoff to Daisy Bloom, so the bridge returns `501` for OAuth attempts. Use the terminal also for key methods that ask for more than a single key. Reopen Connect or Settings → Providers after the catalog cache expires (up to 60 seconds) to see changes made in the terminal.
- **Models:** Settings → Models shows the available Pi model catalog. Its switches save Daisy Bloom's picker visibility, not Pi's settings. Pi's scoped models (`enabledModels`) are the models the picker shows by default; the others stay in search and in Settings → Models. A switch you set in Daisy Bloom wins over Pi's scope; Daisy Bloom never edits `enabledModels`. See `pi-config.md`.
- **Custom providers:** Define them in Pi's `models.json` as usual. An extension-only provider can appear in the catalog even if `pi auth login` does not load the extension; use Pi's interactive `/login` for those providers.

## 1. Built-in providers vs package-only providers

### Built-in providers (`@earendil-works/pi-ai`)

`builtinProviders()` in `@earendil-works/pi-ai/providers/all` ships **43** built-in providers:

| Auth category | Count | Providers |
|---|---|---|
| Single API key / env var | 27 | `ant-ling`, `baseten`, `cerebras`, `deepseek`, `fireworks`, `google`, `groq`, `huggingface`, `minimax`, `minimax-cn`, `mistral`, `moonshotai`, `moonshotai-cn`, `nvidia`, `qwen-token-plan`, `qwen-token-plan-cn`, `qwen-token-plan-individual`, `qwen-token-plan-individual-cn`, `together`, `typesafe`, `vercel-ai-gateway`, `xiaomi`, `xiaomi-token-plan-ams`, `xiaomi-token-plan-cn`, `xiaomi-token-plan-sgp`, `zai`, `zai-coding-cn` (+ `opencode`, `opencode-go`, filtered out in Daisy Bloom) |
| API key + OAuth subscription | 8 | `anthropic`, `github-copilot`, `kimi-coding`, `meta`, `openai`, `openrouter`, `radius`, `xai` |
| OAuth-only (no API key login) | 1 | `openai-codex` |
| Multi-field / ambient cloud credentials | 5 | `amazon-bedrock` (method select + bearer token / AWS profile / credential chain), `azure` (API key + `AZURE_OPENAI_BASE_URL` or `AZURE_OPENAI_RESOURCE_NAME`), `cloudflare-ai-gateway` (API key + account ID + gateway ID), `cloudflare-workers-ai` (API key + account ID), `google-vertex` (method select + API key / ADC / service-account file + project/location) |

**OpenCode Zen / Go:** Pi includes `opencode` ("OpenCode Zen") and `opencode-go` ("OpenCode Go") in `builtinProviders()`. Daisy Bloom must not show OpenCode Zen or OpenCode Go anywhere, so the provider probe excludes both IDs from the catalog and Settings › Providers removes upstream's hard-coded Popular section.

### Providers available only via Pi packages or `models.json`

Many providers users rely on in Pi are not built in and come from **Pi packages** (installed with `pi install`, listed in `settings.json`, published on npm with keyword `pi-package` and browsable at `https://pi.dev/packages`) or static declarations in `~/.pi/agent/models.json`:

- **CLI / ACP / subscription bridges:** e.g. `git:github.com/dmmulroy/pi-claude-cli` (registers `pi-claude-cli`), `npm:pi-antigravity-acp-provider` (Gemini via Antigravity ACP), `npm:pi-claude-bridge`.
- **Gateways & local routers:** e.g. `npm:pi-provider-litellm`, `npm:pi-cliproxyapi-provider`.
- **Additional hosted APIs:** e.g. `npm:pi-provider-alibaba-bailian`, `npm:pi-commandcode-provider`, `npm:pi-coralbricks-provider`.
- **Custom OpenAI/Anthropic-compatible endpoints:** configured statically in `~/.pi/agent/models.json` (no package needed unless custom auth, discovery, or streaming is required).

## 2. How extension providers register and authenticate

Extensions register providers from their factory via `pi.registerProvider(...)` (Pi awaits async factories before startup and `pi --list-models` finish):

1. **Legacy config form (`pi.registerProvider(name, config)`):** passes a `ProviderConfigInput` (`baseUrl`, `api`, `apiKey`, `headers`, `models`, optional `oauth`, `refreshModels`, `streamSimple`). Pi composes this with any `models.json` overrides via `composeModelProvider()` in `core/provider-composer.js`.
2. **Native provider form (`pi.registerProvider(provider)`):** passes a complete `@earendil-works/pi-ai` `Provider` object owning its own `auth`, `getModels`, `refreshModels`, and `stream`/`streamSimple`.

Auth patterns used by extension providers:

| Pattern | How the extension registers it | `getProviderAuthStatus()` | What the user does |
|---|---|---|---|
| CLI / local / fallback key | Literal fallback `apiKey` (e.g. `"dummy"` or `"not-needed"`) or custom native `auth.check` | `{ configured: true, source: "fallback" }` | Works immediately after `pi install` (no extra login in Pi). |
| Environment variable | `apiKey: "$MY_PROVIDER_KEY"` | `{ configured: true, source: "environment", label }` when set; `{ configured: false }` otherwise | Export the env var or run interactive `/login` in Pi. |
| Stored API key | `apiKey` omitted or env var unset; `composeApiKeyAuth` synthesizes a prompt | `{ configured: true, source: "stored" }` once saved in `auth.json` | Run interactive `/login` in Pi (see CLI limitation below). |
| OAuth / custom login | `config.oauth` or native `provider.auth.oauth` | `{ configured: true, source: "stored" }` once logged in | Run interactive `/login` in Pi. |

## 3. How the bridge handles extension providers today

Inspecting `bridge/src/catalog/provider/*`, `bridge/src/routes/integration.ts`, and Pi's CLI (`@earendil-works/pi-coding-agent/dist/main.js`, `dist/cli/auth-login.js`, `dist/cli/auth-logout.js`, `dist/cli/auth-check.js`):

1. **Discovery (`probe.ts`):** Runs inside a real sessionless Pi RPC subprocess (`pi --no-session --extension probe.ts`), which **does** load installed Pi packages and extensions. It collects IDs from `builtinProviders()`, `models.json`, `modelRegistry.getAll()`, and `modelRegistry.getRegisteredProviderIds()`. Extension providers therefore appear in `/api/integration`, and once authenticated (including fallback/CLI auth), their models appear in `get_available_models` → `/api/provider` and `/api/model`.
2. **Gap 1 — OpenCode Zen / Go leak:** `probe.ts` previously forwarded every `builtinProviders()` entry, so `opencode` and `opencode-go` still appeared in `/api/integration` and Daisy Bloom's Connect dialog. **Fix:** exclude `opencode` and `opencode-go` in `probe.ts` and remove upstream's Popular section in `features/settings/src/pages/providers.rs`.
3. **Gap 2 — `pi auth login` and `pi auth check` do not load extensions:** Both `runAuthLoginCommand` (`dist/main.js`) and `createAuthCheckModelRuntime` (`dist/cli/auth-check.js`) call `ModelRuntime.create(...)` without loading extensions. Only built-in providers and `models.json` providers are known to `pi auth login <id> --api-key`. Calling `POST /api/integration/:id/connect/key` for an extension-only provider therefore fails with `Unknown provider` from Pi. (By contrast, `pi auth logout <id>` in `dist/cli/auth-logout.js` explicitly matches stored credentials by provider ID without loading extensions, so removing a stored credential works.) **Fix:** `probe.ts` marks extension-only providers (`extensionOnly: true`, i.e. neither built-in nor in `models.json`) and `integration.ts` returns a clear `501` instructing the user to run `/login` inside `pi` or set the provider's environment variable instead of a generic `400`.
4. **Gap 3 — No in-app package install/remove:** Users had to leave Daisy Bloom to run `pi install` / `pi remove` and wait up to 60 seconds for `CatalogStore`'s TTL before new providers and models appeared.

## 4. Recommended native flow in Daisy Bloom

1. **Settings › Providers:**
   - **Connected:** shows every provider whose models are available or that has a stored/env credential (including extension providers). Built-in and `models.json` providers support saving/removing API keys from the app; OAuth and multi-field providers point to `pi auth login <provider>` in a terminal.
   - **No Popular section / no OpenCode Zen or Go:** upstream's `POPULAR` list is removed.
   - **Get more providers:** a short card row linking straight to **Settings › Pi packages**, alongside **Show more providers** (which opens the Connect dialog for built-in and `models.json` providers).
2. **Settings › Pi packages (`plugins/pi-packages/` + `bridge/src/routes/packages.ts`):**
   - Lists installed packages from unmodified `pi list` (user and project scopes) with **Remove**.
   - Installs packages from any Pi source string (`npm:...`, `git:...`, URL, or local path) via unmodified `pi install <source>`.
   - Searches the npm `keywords:pi-package` registry (`https://registry.npmjs.org/-/v1/search?text=keywords:pi-package`) and links to `https://pi.dev/packages`.
   - Streams install/remove progress over SSE (`pi.packages`) and exposes status polling (`GET /api/pi/packages/status`).
   - On completion, invalidates `CatalogStore` and publishes `integration.updated`, `provider.updated`, `model.updated`, `agent.updated`, `command.updated`, and `skill.updated` so newly installed provider packages appear immediately in Settings › Providers and the model picker.

## 5. User & bridge wiring notes

- **API keys:** Open **Settings → Providers** → **Show more providers** (or **+** in the model picker), select a built-in or `models.json` provider, and save its API key. The bridge runs `pi auth login <provider> --api-key` in a private PTY, verifies with `pi auth check --provider <provider> --json --no-refresh`, and removes keys with `pi auth logout <provider>`. The bridge never writes `auth.json` directly or exposes secret values.
- **OAuth / multi-field / extension-only auth:** Run `pi auth login <provider>` (for built-in OAuth or multi-field providers like Bedrock, Vertex, Cloudflare) or `/login` inside interactive `pi` (for extension-only providers that require credentials).
- **Models:** **Settings → Models** switches save Daisy Bloom's picker visibility, not Pi's `enabledModels`.
- **Running sessions:** After a credential or package change, `CatalogStore` invalidates every cached and in-flight probe so new sessions and UI pickers see the updated catalog immediately. Already-running Pi subprocesses keep their startup extension/model snapshot until recycled.

## 6. Bridge wiring

The sessionless Pi RPC probe loads a temporary extension (not installed in the user's agent directory) for provider names, auth capabilities, and non-secret connection metadata. The extension asks the running Pi about its built-ins and registered providers, including ids in `models.json` that have no cached models yet. `/api/integration` lists both connected and unconnected providers, while `/api/provider` lists connected providers only; Daisy Bloom assumes every provider row is connected. Models still come from `get_available_models`.

The bridge uses `pi auth login <provider> --api-key` in a private PTY, `pi auth check --provider <provider> --json --no-refresh`, and `pi auth logout <provider>`. The bridge does not write `auth.json` itself or expose its contents. After a credential write it invalidates every cached and in-flight catalog and sends the global integration, provider, model, and agent update events. A Pi subprocess already running a session can have its own older model snapshot until it is recycled; a new session reads the new catalog.
