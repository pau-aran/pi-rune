# MCP catalog: Snowflake, BigQuery, Databricks

Researched 2026-12-04 from primary docs only. This note backs the bridge's built-in MCP catalog (`src/mcp/`).

The bridge holds one MCP client per connected server and hands the tools to Pi through a Pi extension. Credentials live in a bridge-owned file, not in Pi's `auth.json`.

## Protocol (modelcontextprotocol.io)

- **Transport.** All three servers are remote **Streamable HTTP** servers: one URL, JSON-RPC `POST` with `Accept: application/json, text/event-stream`, and the `MCP-Protocol-Version` header after `initialize`. Spec: <https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#streamable-http>. The bridge uses the official TypeScript SDK (`@modelcontextprotocol/sdk`, `StreamableHTTPClientTransport`).
- **Authorization.** The MCP spec's OAuth profile (Protected Resource Metadata (RFC 9728), authorization server metadata and Dynamic Client Registration) is in <https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization>. **None of the three servers support Dynamic Client Registration** (sources below). A client has to come with a client ID that the provider already knows. So the bridge does not use the SDK's discovery-based `auth()`. It runs the provider's documented authorization-code + PKCE flow against fixed endpoints and sends `Authorization: Bearer <token>` on every request through the transport's `fetch`.

## Snowflake: Snowflake-managed MCP server

Source: <https://docs.snowflake.com/en/user-guide/snowflake-cortex/cortex-agents-mcp>, <https://docs.snowflake.com/en/user-guide/oauth-custom>, <https://docs.snowflake.com/en/user-guide/oauth-local-applications>, <https://docs.snowflake.com/en/user-guide/programmatic-access-tokens>.

| | |
|---|---|
| Endpoint | `https://<account_url>/api/v2/databases/<db>/schemas/<schema>/mcp-servers/<name>`. Each MCP server is an object the customer creates (`CREATE MCP SERVER`), so there is no global URL. The docs warn to use hyphens, not underscores, in the account host. |
| Transport | Streamable HTTP. Supports `initialize`, `ping`, tools and `notifications/progress`. No resources, prompts, roots or sampling. `tools/call` times out after 15 min. |
| OAuth | Snowflake OAuth by default (or External OAuth bound to the server). **No Dynamic Client Registration.** Endpoints: `<account_url>/oauth/authorize` and `<account_url>/oauth/token-request`. PKCE is supported (`code_challenge`, `S256`). The docs' MCP setup has the admin create a security integration: `CONFIDENTIAL` with a secret, or `PUBLIC` with PKCE. The redirect must match `OAUTH_REDIRECT_URI` or an alternate URI exactly, and must be TLS unless `OAUTH_ALLOW_NON_TLS_REDIRECT_URI = TRUE`. Refresh tokens: `OAUTH_ISSUE_REFRESH_TOKENS`, validity set by `OAUTH_REFRESH_TOKEN_VALIDITY`. Access tokens last 10 min by default (60–3600 s). |
| Built-in public client | Every account is getting the built-in integration `SNOWFLAKE$LOCAL_APPLICATION` (rolling out since 2026-01-21). Its client ID is `LOCAL_APPLICATION`, it is a public client with no secret, **PKCE is required**, and the redirect must be `http://127.0.0.1[:port][/path]`. The CLI's example asks for scope `refresh_token`. |
| PAT | `Authorization: Bearer <PAT>` (+ optional `X-Snowflake-Authorization-Token-Type: PROGRAMMATIC_ACCESS_TOKEN`). The docs recommend it for "a client that can't use OAuth". |
| User types | The MCP server URL (account host + database/schema/server name). |

**Choice: OAuth with `LOCAL_APPLICATION` (PKCE, loopback `http://127.0.0.1:<ephemeral>/callback`), plus a PAT fallback.** The user pastes one URL and signs in in the browser. There is no security integration to create, no client ID or secret to copy, and no redirect URI to register. The PAT covers accounts where `SNOWFLAKE$LOCAL_APPLICATION` is not rolled out or is disabled. The MCP page doesn't say whether `LOCAL_APPLICATION` tokens are accepted on `/api/v2/.../mcp-servers/...`. It documents only custom integrations, and `ALLOWED_ROLES_LIST` there scopes roles. **Unverified against a real account.** If a real account rejects the tokens, the PAT method still works, and a customer-made public integration would be the next addition (a `client_id` field plus a registered loopback redirect). Label: the account host.

## BigQuery: BigQuery remote MCP server

Sources: <https://docs.cloud.google.com/bigquery/docs/use-bigquery-mcp>, <https://docs.cloud.google.com/bigquery/docs/reference/mcp>, <https://docs.cloud.google.com/mcp/authenticate-mcp>, <https://docs.cloud.google.com/mcp/set-up-authentication-mcp-servers>.

| | |
|---|---|
| Endpoint | `https://bigquery.googleapis.com/mcp` (global; enabled with the BigQuery API). |
| Transport | Streamable HTTP. |
| Roles | `roles/mcp.toolUser`, `roles/bigquery.jobUser`, `roles/bigquery.dataViewer` on the project. |
| OAuth | Google OAuth 2.0 with scope `https://www.googleapis.com/auth/bigquery`. **No Dynamic Client Registration or Client ID Metadata Documents.** The customer creates their own OAuth client: "Desktop" for apps on the user's machine, "Web" with an allow-listed redirect. Custom-scheme redirects are not supported. |
| ADC / CLI | Application Default Credentials. The docs' recipe is `gcloud auth application-default print-access-token`, sent as `Authorization: Bearer TOKEN` with `x-goog-user-project: PROJECT_ID`. Tokens last 1 h, so the client must refresh them. |
| API key | `X-Goog-Api-Key`, only for services that need no principal. Not usable for BigQuery data. |
| User types | The project ID (billing and quota project; `execute_sql*` takes `project_id`). |

**Choice: ADC through gcloud (`external` method "Use gcloud credentials", form: project ID).** Data people on GCP usually have `gcloud` and have already run `gcloud auth application-default login`. The bridge runs `gcloud auth application-default print-access-token` (gcloud refreshes the token and handles user, service-account and workload identities). It caches the token for 50 min, asks again on a 401, and sends `x-goog-user-project`. The OAuth route would make every user create a Desktop OAuth client in Cloud Console and paste its ID and secret, which is the opposite of native. No secret is stored. The credential is the project ID, and the label is the project ID.

## Databricks: managed MCP servers

Sources: <https://docs.databricks.com/aws/en/agents/mcp-tools/built-in-mcp-services>, <https://docs.databricks.com/aws/en/agents/mcp-tools/databricks-sql>, <https://docs.databricks.com/aws/en/dev-tools/auth/oauth-u2m>, <https://docs.databricks.com/aws/en/dev-tools/auth/pat>.

| | |
|---|---|
| Endpoints | Workspace (Public Preview; an admin enables **Managed MCP Servers** under Previews): `https://<workspace-host>/api/2.0/mcp/sql` (OAuth scope `sql`), `/api/2.0/mcp/genie/{id}` (`genie`), `/api/2.0/mcp/functions/{catalog}/{schema}/{fn}` (`unity-catalog`), `/api/2.0/mcp/ai-search/...` (`ai-search`). Unity Gateway (Beta; account preview): `https://<workspace-host>/ai-gateway/mcp-services/system.ai.dbsql` (scope `ai-gateway`). The docs recommend it for new integrations. If the beta is off it answers HTTP 400 "administratively suspended". |
| Transport | Streamable HTTP. SQL tools: `execute_sql`, `execute_sql_read_only`, `poll_sql_result` (asynchronous, poll until `SUCCEEDED`). The server truncates large results itself. |
| OAuth U2M | `https://<host>/oidc/v1/authorize` and `/oidc/v1/token`, PKCE `S256` required, scope `all-apis offline_access`, access token 1 h, refresh token returned. The examples use the built-in public client `databricks-cli` with redirect `http://localhost:8020`. If nothing listens there, you copy `code` from the address bar. The page adds: "If you're not using a built-in Databricks tool such as the CLI or SDKs, you must enable a custom OAuth application". |
| PAT | `Authorization: Bearer <PAT>`, created under Settings › Developer › Access tokens. One workspace per PAT. Databricks calls PATs "legacy" and recommends OAuth. |
| User types | The workspace host (e.g. `dbc-1234.cloud.databricks.com`). |

**Choice: OAuth U2M with `databricks-cli` (PKCE, `http://localhost:8020`) on `/api/2.0/mcp/sql`, plus a PAT fallback.** One field (the host) and a browser sign-in, the same flow as `databricks auth login`. If port 8020 is busy or the browser runs elsewhere, the user pastes the redirect URL. The workspace endpoint is chosen over `system.ai.dbsql` because it needs only the workspace preview, not an account-level beta. Both need admin enablement, which the server's error message will say. Reusing the CLI's client ID is how Databricks' own SDKs work. The docs ask third-party apps to register a custom OAuth app, so treat this as a known risk. The PAT method is the fallback, and a `client_id` field can be added later.

## What the bridge stores

`<config>/daisy-bloom/mcp-credentials.json`, mode `0600`, where `<config>` is `XDG_CONFIG_HOME` or `~/.config` (Linux), `~/Library/Application Support` (macOS), `%APPDATA%` (Windows). Each server's entry holds its credential (method, label, URL or host or project, and access and refresh tokens for OAuth; the PAT for keys) and its switch state. Disconnect deletes the entry.

## Approving writes

The Pi extension calls a server's tools through `/daisy-bloom/mcp/`, with a token the bridge derives for its session (`mcp/routes.ts`). A tool the server does not annotate `readOnlyHint: true` runs only once the person approves it: the bridge opens a confirm form in the session's form dock (`extensionUI.confirm`, as a connections push), and dismissing it, 10 minutes without an answer, stopping or finishing the session's run, or a call from a session with no run going declines it. `readOnlyHint` is the server's claim, not a permission. The same known limits as the connections gate apply (`connections.md`): the form's reply needs the bridge's password, which an agent running shell commands as the same OS user can read from the service file, and on Linux it can read Pi's token variables from `/proc/<pi pid>/environ`.

## Not verified

No real Snowflake, BigQuery or Databricks account was available. Everything above is from the docs. The bridge was verified end to end against a local stand-in Streamable HTTP MCP server with OAuth (see `HANDOFF.md`).
