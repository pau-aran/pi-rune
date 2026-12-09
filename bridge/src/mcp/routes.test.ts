import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { STAND_IN_PAT, startStandIn } from "../../tools/mcp-stand-in";
import type { PtySocketData } from "../local/pty";
import { createMcpHost } from "./host";
import { createMcpRoutes } from "./routes";

const SNOWFLAKE_URL = "https://acme-prod.snowflakecomputing.com/api/v2/databases/DB/schemas/S/mcp-servers/M";
const dir = mkdtempSync(join(tmpdir(), "daisy-bloom-mcp-test-"));
const file = join(dir, "config", "daisy-bloom", "mcp-credentials.json");
// Tokens this short are refreshed before every request (`host.ts` REFRESH_EARLY_MS).
const standIn = startStandIn(0, { tokenSeconds: 30 });
const published: Array<{ type: string; data: unknown }> = [];
const events = { publish: (type: string, data: unknown) => void published.push({ type, data }) };
// SAFETY: the routes only call `publish`, with the contract's event types.
// The person approves every catalog write in these tests.
const mcp = createMcpRoutes(createMcpHost(events as never, file), events as never, () => ({ signal: new AbortController().signal, ask: async () => true }));
const fakeServer = { timeout() {} } as unknown as Bun.Server<PtySocketData>;
const previous = { origin: process.env.DAISY_BLOOM_MCP_DEV_ORIGIN, path: process.env.PATH };

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const request = new Request(`http://bridge${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const route = mcp.routes.find((candidate) => candidate.method === method && candidate.pattern.test(request.url));
  if (!route) throw new Error(`no route for ${method} ${path}`);
  const response = await route.handle(request, fakeServer);
  return { status: response.status, body: response.status === 204 ? undefined : await response.json() as any };
}

const agent = () => ({ authorization: `Bearer ${mcp.agentEnv("ses_mcp").DAISY_BLOOM_MCP_TOKEN}`, "x-daisy-bloom-session": "ses_mcp" });
const statusOf = async (name: string) => (await call("GET", "/api/mcp")).body.data.find((server: { name: string }) => server.name === name).status;

beforeAll(() => {
  process.env.DAISY_BLOOM_MCP_DEV_ORIGIN = standIn.url;
});

afterAll(() => {
  mcp.close();
  standIn.server.stop(true);
  process.env.DAISY_BLOOM_MCP_DEV_ORIGIN = previous.origin;
  process.env.PATH = previous.path;
  rmSync(dir, { recursive: true, force: true });
});

describe("MCP catalog routes", () => {
  test("lists the catalog signed out, outside the model providers", async () => {
    const list = await call("GET", "/api/mcp");
    expect(list.body.data).toEqual([
      { name: "snowflake", title: "Snowflake", integrationID: "mcp-snowflake", status: { status: "needs_auth", error: "Not connected" } },
      { name: "bigquery", title: "BigQuery", integrationID: "mcp-bigquery", status: { status: "needs_auth", error: "Not connected" } },
      { name: "databricks", title: "Databricks", integrationID: "mcp-databricks", status: { status: "needs_auth", error: "Not connected" } },
    ]);
    for (const integration of mcp.integrations()) {
      expect(integration.metadata).toEqual({ source: "mcp" });
      expect(integration.connections).toEqual([]);
    }
    const detail = await call("GET", "/api/integration/mcp-snowflake");
    expect(detail.body.data.methods.map((method: { type: string }) => method.type)).toEqual(["oauth", "key"]);
    expect(detail.body.data.methods[0].form[0].key).toBe("url");
  });

  test("a wrong key or URL is refused and nothing is stored", async () => {
    expect((await call("POST", "/api/integration/mcp-snowflake/connect/key", { key: "nope", answer: { url: "https://example.com/" } })).status).toBe(400);
    const refused = await call("POST", "/api/integration/mcp-snowflake/connect/key", { key: "nope", answer: { url: SNOWFLAKE_URL } });
    expect(refused.status).toBe(400);
    expect(refused.body.message).toBe("Snowflake refused the sign-in (invalid_token).");
    expect(existsSync(file)).toBe(false);
    expect(await statusOf("snowflake")).toEqual({ status: "needs_auth", error: "Not connected" });
  });

  test("a key connects, lists tools for Pi and proxies calls", async () => {
    published.length = 0;
    expect((await call("POST", "/api/integration/mcp-snowflake/connect/key", { key: STAND_IN_PAT, answer: { url: SNOWFLAKE_URL } })).status).toBe(204);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(published.map((event) => event.type)).toContain("credential.updated");
    expect(await statusOf("snowflake")).toEqual({ status: "connected" });
    expect(mcp.integrations()[0]!.connections).toEqual([{ type: "credential", id: "mcp-snowflake", label: "acme-prod.snowflakecomputing.com", method: "key" }]);

    expect((await call("GET", "/daisy-bloom/mcp/tools")).status).toBe(401);
    const tools = (await call("GET", "/daisy-bloom/mcp/tools?retry=1", undefined, agent())).body.tools;
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual(["snowflake_execute_sql", "snowflake_whoami"]);
    expect(tools[0].namespace.name).toBe("snowflake");
    expect(tools[0].promptGuidelines.join(" ")).toContain("LIMIT");

    const small = await call("POST", "/daisy-bloom/mcp/call", { name: "snowflake_execute_sql", input: { query: "select * from t limit 3" } }, agent());
    expect(small.body.isError).toBe(false);
    expect(JSON.parse(small.body.content[0].text).rows).toHaveLength(3);

    const large = await call("POST", "/daisy-bloom/mcp/call", { name: "snowflake_execute_sql", input: { query: "select * from t" } }, agent());
    expect(large.body.content[0].text).toContain("Showing 100 of 500 rows.");

    const denied = await call("POST", "/daisy-bloom/mcp/call", { name: "snowflake_execute_sql", input: { query: "drop table t" } }, agent());
    expect(denied.body).toEqual({ content: [{ type: "text", text: "SQL compilation error: permission denied" }], isError: true });

    const replaced = await call("POST", "/api/integration/mcp-snowflake/connect/key", { key: "wrong", answer: { url: SNOWFLAKE_URL } });
    expect(replaced.status).toBe(400);
    expect(await statusOf("snowflake")).toEqual({ status: "connected" });
    expect(mcp.integrations()[0]!.connections).toHaveLength(1);
  });

  test("the switch disables without forgetting; disconnect forgets", async () => {
    expect((await call("POST", "/api/experimental/mcp/snowflake/disconnect")).status).toBe(204);
    expect(await statusOf("snowflake")).toEqual({ status: "disabled" });
    expect((await call("GET", "/daisy-bloom/mcp/tools?retry=1", undefined, agent())).body.tools).toEqual([]);
    expect((await call("POST", "/api/experimental/mcp/snowflake/connect")).status).toBe(204);
    expect(await statusOf("snowflake")).toEqual({ status: "connected" });
    expect((await call("POST", "/api/experimental/mcp/nope/connect")).status).toBe(404);

    expect((await call("DELETE", "/api/credential/mcp-snowflake")).status).toBe(204);
    expect(await statusOf("snowflake")).toEqual({ status: "needs_auth", error: "Not connected" });
    expect(existsSync(file)).toBe(false);
  });

  test("OAuth signs in through the loopback redirect, refreshes, and asks to reconnect once revoked", async () => {
    const started = await call("POST", "/api/integration/mcp-snowflake/connect/oauth", { methodID: "snowflake-oauth", answer: { url: SNOWFLAKE_URL } });
    expect(started.body.data).toMatchObject({ mode: "auto", paste: true });
    const landed = await fetch(started.body.data.url);
    expect(await landed.text()).toContain("Signed in");
    const attempt = `/api/integration/mcp-snowflake/connect/oauth/${started.body.data.attemptID}`;
    for (let i = 0; i < 50 && (await call("GET", attempt)).body.data.status === "pending"; i++) await Bun.sleep(20);
    expect((await call("GET", attempt)).body.data.status).toBe("complete");
    expect(await statusOf("snowflake")).toEqual({ status: "connected" });
    const who = await call("POST", "/daisy-bloom/mcp/call", { name: "snowflake_whoami", input: {} }, agent());
    expect(who.body.content[0].text).toBe("oauth-user");

    await fetch(`${standIn.url}/dev/revoke`, { method: "POST" });
    const expired = await call("POST", "/daisy-bloom/mcp/call", { name: "snowflake_whoami", input: {} }, agent());
    expect(expired.body.isError).toBe(true);
    expect(expired.body.content[0].text).toContain("Reconnect in Settings › Extensions › MCPs");
    expect(await statusOf("snowflake")).toEqual({ status: "needs_auth", error: "The sign-in was refused: refresh token expired." });
    expect(mcp.integrations()[0]!.connections[0]).toMatchObject({ type: "credential", status: { status: "needs_auth" } });
  });

  test("OAuth accepts the pasted redirect URL", async () => {
    const started = await call("POST", "/api/integration/mcp-snowflake/connect/oauth", { methodID: "snowflake-oauth", answer: { url: SNOWFLAKE_URL } });
    const authorize = await fetch(started.body.data.url, { redirect: "manual" });
    const landing = authorize.headers.get("location")!;
    const attempt = `/api/integration/mcp-snowflake/connect/oauth/${started.body.data.attemptID}`;
    expect((await call("POST", `${attempt}/complete`, { code: landing.replace(/state=[^&]+/, "state=forged") })).status).toBe(400);
    expect((await call("POST", `${attempt}/complete`, { code: landing })).status).toBe(204);
    expect(await statusOf("snowflake")).toEqual({ status: "connected" });
    expect((await call("DELETE", attempt)).status).toBe(204);
    expect((await call("GET", attempt)).status).toBe(404);
    expect((await call("DELETE", "/api/credential/mcp-snowflake")).status).toBe(204);
  });

  test("Databricks OAuth uses exact http://localhost:8020 without a trailing slash", async () => {
    const started = await call("POST", "/api/integration/mcp-databricks/connect/oauth", { methodID: "databricks-oauth", answer: { host: "dbc-1234.cloud.databricks.com" } });
    expect(new URL(started.body.data.url).searchParams.get("redirect_uri")).toBe("http://localhost:8020");
    const landed = await fetch(started.body.data.url);
    expect(landed.status).toBe(200);
    expect(await landed.text()).toContain("Signed in");
    const attempt = `/api/integration/mcp-databricks/connect/oauth/${started.body.data.attemptID}`;
    for (let i = 0; i < 50 && (await call("GET", attempt)).body.data.status === "pending"; i++) await Bun.sleep(20);
    expect((await call("GET", attempt)).body.data.status).toBe("complete");
    expect(await statusOf("databricks")).toEqual({ status: "connected" });
    expect((await call("DELETE", "/api/credential/mcp-databricks")).status).toBe(204);
  });

  test.skipIf(process.platform === "win32")("BigQuery connects with gcloud's application-default credentials", async () => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gcloud"), `#!/bin/sh\necho ${STAND_IN_PAT}\n`);
    chmodSync(join(bin, "gcloud"), 0o755);
    process.env.PATH = `${bin}${delimiter}${previous.path}`;
    expect((await call("POST", "/api/integration/mcp-bigquery/connect/external", { methodID: "gcloud", answer: { project: "Bad Project" } })).status).toBe(400);
    expect((await call("POST", "/api/integration/mcp-bigquery/connect/external", { methodID: "gcloud", answer: { project: "my-gcp-project" } })).status).toBe(204);
    await call("POST", "/daisy-bloom/mcp/call", { name: "bigquery_execute_sql", input: { query: "select 1 limit 1" } }, agent());
    expect(standIn.calls.at(-1)).toMatchObject({ authorization: `Bearer ${STAND_IN_PAT}`, project: "my-gcp-project" });
    expect(mcp.integrations()[1]!.connections[0]).toMatchObject({ label: "my-gcp-project", method: "external" });
  });
});
