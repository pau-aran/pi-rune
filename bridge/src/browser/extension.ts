// The Pi extension that gives Daisy Bloom's Pi processes the browser tools. The bridge starts every
// Pi it spawns with `--extension <this file>` and three variables: DAISY_BLOOM_URL (the bridge),
// DAISY_BLOOM_SESSION_ID and DAISY_BLOOM_BROWSER_TOKEN (proof of that session, see `routes.ts`).
//
// Each call goes to the bridge over loopback HTTP, which sends it to the session's attached
// browser pane and answers with the result. As upstream does, the tools are offered only while the
// session has an attached pane: they are registered inactive and switched on and off before each
// run and turn.
//
// This file runs inside Pi, not the bridge: it imports nothing but Pi's types.

import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";

type Definition = { name: string; label: string; description: string; parameters: Record<string, unknown>; promptGuidelines?: string[] };
type Reply = { content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; isError: boolean; details?: unknown };

export default async function daisyBloomBrowser(pi: ExtensionAPI) {
  const { DAISY_BLOOM_URL: base, DAISY_BLOOM_SESSION_ID: session } = process.env;
  // Shell commands Pi spawns inherit `process.env` when they run (Pi's `getShellEnv`), so the token
  // leaves it here; the global keeps it for a `/reload`, which runs this factory again.
  const stash = globalThis as { daisyBloomBrowserToken?: string };
  const token = stash.daisyBloomBrowserToken = process.env.DAISY_BLOOM_BROWSER_TOKEN ?? stash.daisyBloomBrowserToken;
  delete process.env.DAISY_BLOOM_BROWSER_TOKEN;
  if (!base || !session || !token) return;
  // A bridge listening on every interface is reached on loopback.
  const url = new URL(base);
  if (url.hostname === "0.0.0.0" || url.hostname === "[::]") url.hostname = "127.0.0.1";
  const headers = { authorization: `Bearer ${token}`, "x-daisy-bloom-session": session, "content-type": "application/json" };
  const bridge = (path: string, init?: RequestInit) => fetch(new URL(path, url), { ...init, headers });

  let definitions: Definition[];
  try {
    definitions = ((await (await bridge("/daisy-bloom/browser/tools")).json()) as { tools: Definition[] }).tools;
  } catch {
    return;
  }
  for (const definition of definitions) {
    pi.registerTool({
      name: definition.name,
      label: definition.label,
      description: definition.description,
      parameters: definition.parameters as unknown as ToolDefinition["parameters"],
      ...(definition.promptGuidelines ? { promptGuidelines: definition.promptGuidelines } : {}),
      namespace: { name: "browser", description: "The browser pane of the person's Daisy Bloom desktop app." },
      defaultActive: false,
      async execute(_id, params, signal, _onUpdate, ctx) {
        const response = await bridge("/daisy-bloom/browser/call", {
          method: "POST",
          body: JSON.stringify({ tool: definition.name, input: params, cwd: ctx.cwd }),
          signal,
        });
        if (!response.ok) throw new Error(`Daisy Bloom's bridge refused the browser call (HTTP ${response.status}).`);
        const reply = (await response.json()) as Reply;
        return { content: reply.content, details: reply.details, isError: reply.isError };
      },
    });
  }

  const names = new Set(definitions.map((definition) => definition.name));
  const sync = async () => {
    const attached = await bridge("/daisy-bloom/browser/status")
      .then(async (response) => ((await response.json()) as { attached: boolean }).attached)
      .catch(() => false);
    const active = pi.getActiveTools();
    const others = active.filter((name) => !names.has(name));
    const next = attached ? [...others, ...names] : others;
    if (next.length !== active.length || next.some((name) => !active.includes(name))) pi.setActiveTools(next);
  };
  pi.on("before_agent_start", sync);
  pi.on("turn_start", sync);
}
