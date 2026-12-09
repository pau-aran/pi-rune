// The built-in MCP catalog: Snowflake, BigQuery and Databricks, and how each one connects.
// Endpoints, clients and scopes come from the providers' docs (docs/mcp-catalog.md).

import type { components } from "../opencode-api";

type Schemas = components["schemas"];
export type McpMethod = Schemas["Integration.Method"];
type Field = Schemas["Form.StringField"];

/** The provider's documented authorization-code + PKCE client. */
export type OAuthClient = {
  authorizeUrl: string;
  tokenUrl: string;
  clientId: string;
  scope: string;
  /** Loopback port the provider's client requires; 0 lets the OS pick one. */
  port: number;
  host: "127.0.0.1" | "localhost";
  path: string;
};

/** What a connect form answered, validated into an endpoint and a label. */
export type Target = { url: string; label: string; project?: string };

export type McpProvider = {
  /** `McpServer.name` and the tools' namespace. */
  name: string;
  title: string;
  integrationID: string;
  /** One line for the Pi namespace and the prompt guidelines. */
  summary: string;
  methods: McpMethod[];
  /** Validate a form answer; a string is the message to show. */
  target(answer: Record<string, unknown>): Target | string;
  oauth?(target: Target): OAuthClient;
};

const snowflakeUrl: Field = {
  key: "url",
  type: "string",
  title: "MCP server URL",
  description: "Your Snowflake-managed MCP server, from Snowsight or your admin.",
  placeholder: "https://acme-prod.snowflakecomputing.com/api/v2/databases/DB/schemas/SCHEMA/mcp-servers/NAME",
  format: "uri",
  required: true,
};

const databricksHost: Field = {
  key: "host",
  type: "string",
  title: "Workspace host",
  description: "The host from your workspace's address bar.",
  placeholder: "dbc-1234abcd-5678.cloud.databricks.com",
  required: true,
};

const bigqueryProject: Field = {
  key: "project",
  type: "string",
  title: "Project ID",
  description: "Run gcloud auth application-default login first. Queries are billed to this project.",
  placeholder: "my-gcp-project",
  required: true,
};

export const PROVIDERS: readonly McpProvider[] = [
  {
    name: "snowflake",
    title: "Snowflake",
    integrationID: "mcp-snowflake",
    summary: "The person's Snowflake account, through its Snowflake-managed MCP server.",
    methods: [
      { type: "oauth", id: "snowflake-oauth", label: "Sign in with Snowflake", form: [snowflakeUrl] },
      { type: "key", label: "Programmatic access token", form: [snowflakeUrl] },
    ],
    target(answer) {
      const url = parseUrl(answer.url);
      if (!url || !/^\/api\/v2\/databases\/[^/]+\/schemas\/[^/]+\/mcp-servers\/[^/]+\/?$/.test(url.pathname)) {
        return "Enter the MCP server URL: https://<account>.snowflakecomputing.com/api/v2/databases/<db>/schemas/<schema>/mcp-servers/<name>.";
      }
      return { url: devUrl(url.href), label: url.host };
    },
    // `SNOWFLAKE$LOCAL_APPLICATION`: public client, PKCE, any 127.0.0.1 redirect (oauth-local-applications).
    oauth: (target) => ({
      authorizeUrl: new URL("/oauth/authorize", target.url).href,
      tokenUrl: new URL("/oauth/token-request", target.url).href,
      clientId: "LOCAL_APPLICATION",
      scope: "refresh_token",
      port: 0,
      host: "127.0.0.1",
      path: "/callback",
    }),
  },
  {
    name: "bigquery",
    title: "BigQuery",
    integrationID: "mcp-bigquery",
    summary: "The person's Google BigQuery data, through Google's remote BigQuery MCP server.",
    methods: [{ type: "external", id: "gcloud", label: "Use gcloud credentials", form: [bigqueryProject] }],
    target(answer) {
      const project = typeof answer.project === "string" ? answer.project.trim() : "";
      if (!/^[a-z][a-z0-9.:-]{4,61}[a-z0-9]$/.test(project)) return "Enter a Google Cloud project ID, such as my-gcp-project.";
      return { url: devUrl("https://bigquery.googleapis.com/mcp"), label: project, project };
    },
  },
  {
    name: "databricks",
    title: "Databricks",
    integrationID: "mcp-databricks",
    summary: "The person's Databricks workspace, through its managed Databricks SQL MCP server.",
    methods: [
      { type: "oauth", id: "databricks-oauth", label: "Sign in with Databricks", form: [databricksHost] },
      { type: "key", label: "Personal access token", form: [databricksHost] },
    ],
    target(answer) {
      const raw = typeof answer.host === "string" ? answer.host.trim() : "";
      const url = parseUrl(/^https?:\/\//.test(raw) ? raw : `https://${raw}`);
      if (!url || !url.hostname.includes(".")) return "Enter your workspace host, such as dbc-1234abcd-5678.cloud.databricks.com.";
      return { url: devUrl(new URL("/api/2.0/mcp/sql", url.origin).href), label: url.host };
    },
    // The CLI's built-in public client and exact redirect `http://localhost:8020` (no trailing slash; dev-tools/auth/oauth-u2m).
    oauth: (target) => ({
      authorizeUrl: new URL("/oidc/v1/authorize", target.url).href,
      tokenUrl: new URL("/oidc/v1/token", target.url).href,
      clientId: "databricks-cli",
      scope: "all-apis offline_access",
      port: 8020,
      host: "localhost",
      path: "",
    }),
  },
];

/** A server tool's name in Pi: `<server>_<tool>`, in the characters model APIs accept. */
export function piToolName(server: string, tool: string): string {
  return `${server}_${tool.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 64);
}

export function providerByName(name: string): McpProvider | undefined {
  return PROVIDERS.find((provider) => provider.name === name);
}

export function providerByIntegration(id: string): McpProvider | undefined {
  return PROVIDERS.find((provider) => provider.integrationID === id);
}

// An HTTPS URL without credentials in it.
function parseUrl(input: unknown): URL | undefined {
  if (typeof input !== "string") return;
  try {
    const url = new URL(input.trim());
    if (url.protocol !== "https:" || url.username || url.password) return;
    return url;
  } catch {
    return;
  }
}

/**
 * `DAISY_BLOOM_MCP_DEV_ORIGIN` sends every catalog server (MCP and OAuth) to a local stand-in, keeping
 * paths. Only a bridge run from source honours it; a compiled bridge ignores it.
 */
export function devUrl(href: string): string {
  const origin = process.env.DAISY_BLOOM_MCP_DEV_ORIGIN ?? process.env.PI_RUNE_MCP_DEV_ORIGIN;
  if (!origin || import.meta.dir.includes("$bunfs") || import.meta.dir.includes("~BUN")) return href;
  const url = new URL(href);
  const dev = new URL(origin);
  url.protocol = dev.protocol;
  url.host = dev.host;
  return url.href;
}
