// A browser sign-in: authorization code + PKCE against the provider's documented public client
// (docs/mcp-catalog.md). The code arrives at a loopback listener or as a redirect URL the person
// pastes, for when the browser can't reach this machine. The attempt's phases are an explicit
// machine (`attemptStep`); `startOAuth` runs its effects.

import { createHash, randomBytes } from "node:crypto";
import type { OAuthClient } from "./providers";
import type { McpTokens } from "./store";

const ATTEMPT_MS = 10 * 60_000;

export type AttemptState =
  | { type: "waiting" }
  | { type: "exchanging" }
  | { type: "complete" }
  | { type: "failed"; message: string }
  | { type: "expired" }
  | { type: "cancelled" };

export type AttemptEvent =
  | { type: "code"; code: string }
  | { type: "exchanged" }
  | { type: "exchange-failed"; message: string }
  | { type: "expire" }
  | { type: "cancel" };

export type AttemptEffect = { type: "exchange"; code: string } | { type: "stop" };

export function attemptStep(attempt: { state: AttemptState }, event: AttemptEvent): AttemptEffect[] {
  const { state } = attempt;
  const settled = state.type !== "waiting" && state.type !== "exchanging";
  if (settled) return [];
  switch (event.type) {
    case "code":
      if (state.type !== "waiting") return [];
      attempt.state = { type: "exchanging" };
      return [{ type: "exchange", code: event.code }];
    case "exchanged":
      attempt.state = { type: "complete" };
      return [{ type: "stop" }];
    case "exchange-failed":
      attempt.state = { type: "failed", message: event.message };
      return [{ type: "stop" }];
    case "expire":
      attempt.state = { type: "expired" };
      return [{ type: "stop" }];
    case "cancel":
      attempt.state = { type: "cancelled" };
      return [{ type: "stop" }];
  }
}

export type OAuthAttempt = {
  id: string;
  url: string;
  created: number;
  expires: number;
  state: AttemptState;
  /** A code or the redirect URL the browser landed on; resolves once the attempt settles. */
  complete(input: string): Promise<AttemptState>;
  cancel(): void;
};

/** Open a sign-in; `save` stores the tokens and decides whether it succeeded. */
export function startOAuth(client: OAuthClient, save: (tokens: McpTokens) => Promise<void>): OAuthAttempt {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const expected = randomBytes(16).toString("base64url");
  const created = Date.now();
  let settle: () => void = () => {};
  const settled = new Promise<void>((resolve) => { settle = resolve; });
  const listener = listen(client, (url) => receive(url));
  const redirect = `http://${client.host}${listener ? `:${listener.port}` : client.port ? `:${client.port}` : ""}${client.path}`;
  const timer = setTimeout(() => run({ type: "expire" }), ATTEMPT_MS);

  const authorize = new URL(client.authorizeUrl);
  for (const [key, value] of Object.entries({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: redirect,
    scope: client.scope,
    state: expected,
    code_challenge: challenge,
    code_challenge_method: "S256",
  })) authorize.searchParams.set(key, value);

  const attempt: OAuthAttempt = {
    id: `att_${randomBytes(12).toString("hex")}`,
    url: authorize.href,
    created,
    expires: created + ATTEMPT_MS,
    state: { type: "waiting" },
    async complete(input) {
      const trimmed = input.trim();
      if (/^https?:\/\//.test(trimmed)) {
        const message = receive(new URL(trimmed));
        if (message) return { type: "failed", message };
      } else if (trimmed) {
        run({ type: "code", code: trimmed });
      }
      if (attempt.state.type === "waiting") return attempt.state;
      await settled;
      return attempt.state;
    },
    cancel: () => run({ type: "cancel" }),
  };

  // A redirect: its error, a wrong `state`, or the code. Returns a message when the URL was refused.
  function receive(url: URL): string | undefined {
    const error = url.searchParams.get("error");
    if (error) {
      run({ type: "exchange-failed", message: url.searchParams.get("error_description") ?? error });
      return;
    }
    const code = url.searchParams.get("code");
    if (!code || url.searchParams.get("state") !== expected) return "That address is not from this sign-in. Paste the full address the browser landed on.";
    run({ type: "code", code });
  }

  function run(event: AttemptEvent): void {
    for (const effect of attemptStep(attempt, event)) {
      if (effect.type === "stop") {
        clearTimeout(timer);
        listener?.stop(true);
        settle();
      } else {
        void exchange(client, redirect, verifier, effect.code)
          .then(save)
          .then(() => run({ type: "exchanged" }), (error: unknown) => run({ type: "exchange-failed", message: errorMessage(error) }));
      }
    }
  }

  return attempt;
}

// The loopback redirect; a busy port leaves only the pasted URL.
function listen(client: OAuthClient, receive: (url: URL) => string | undefined) {
  try {
    return Bun.serve({
      hostname: "127.0.0.1",
      port: client.port,
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname !== (client.path || "/")) return new Response("Not found", { status: 404 });
        const refused = receive(url);
        const text = refused ?? "Signed in. You can close this tab and return to Daisy Bloom.";
        return new Response(text, { status: refused ? 400 : 200, headers: { "content-type": "text/plain; charset=utf-8" } });
      },
    });
  } catch {
    return undefined;
  }
}

async function exchange(client: OAuthClient, redirect: string, verifier: string, code: string): Promise<McpTokens> {
  return tokenRequest(client.tokenUrl, client.clientId, {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirect,
    code_verifier: verifier,
  });
}

/** New tokens from a refresh token; keeps the old refresh token when the server sends none. */
export async function refreshTokens(tokens: McpTokens): Promise<McpTokens> {
  if (!tokens.refresh) throw new Error("The sign-in has no refresh token.");
  const next = await tokenRequest(tokens.tokenUrl, tokens.clientId, { grant_type: "refresh_token", refresh_token: tokens.refresh });
  return { ...next, refresh: next.refresh ?? tokens.refresh };
}

async function tokenRequest(tokenUrl: string, clientId: string, fields: Record<string, string>): Promise<McpTokens> {
  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ ...fields, client_id: clientId }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await response.json().catch(() => undefined) as Record<string, unknown> | undefined;
  if (!response.ok || typeof body?.access_token !== "string") {
    const reason = typeof body?.error_description === "string" ? body.error_description : typeof body?.error === "string" ? body.error : `HTTP ${response.status}`;
    throw new Error(`The sign-in was refused: ${reason}`);
  }
  return {
    access: body.access_token,
    ...(typeof body.refresh_token === "string" ? { refresh: body.refresh_token } : {}),
    ...(typeof body.expires_in === "number" ? { expires: Date.now() + body.expires_in * 1000 } : {}),
    tokenUrl,
    clientId,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "The sign-in failed.";
}
