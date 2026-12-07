// The gate every `push` passes, as an explicit state machine (`docs/connections-plan.md` §3):
//
//   idle ──requested──▶ dry-running ──dry-run.finished──▶ confirming ──confirm.answered──▶ executing ──execute.finished──▶ finished
//
// - `read-only` denies every push, including dry runs.
// - Otherwise `dry_run` only previews, and `full` executes directly without confirmation.
// - `confirm-writes` previews with the driver's dry run when it has one, then asks the person; a
//   failed dry run finishes without asking.
// Every executed push appends a redacted record to `<stateDirectory>/connections-audit.jsonl`.

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { CATALOG } from "./catalog";
import { runDriver, type RunContext } from "./runner";
import type { Connection, DriverResult } from "./types";

export type PushRequest = { connection: Connection; action: string; payload: unknown; dryRun: boolean; dryRunSupported: boolean };

export type PushOutcome =
  | { type: "done"; result: DriverResult }
  | { type: "denied"; reason: string }
  | { type: "declined" };

export type GateState =
  | { phase: "idle" }
  | { phase: "dry-running"; request: PushRequest }
  | { phase: "confirming"; request: PushRequest }
  | { phase: "executing"; request: PushRequest }
  | { phase: "finished"; outcome: PushOutcome };

export type GateEvent =
  | { type: "requested"; request: PushRequest }
  | { type: "dry-run.finished"; result: DriverResult }
  | { type: "confirm.answered"; approved: boolean }
  | { type: "execute.finished"; result: DriverResult };

export type GateEffect =
  | { type: "dry-run" }
  /** Ask the person; `preview` is the dry run's answer, when there was one. */
  | { type: "confirm"; preview?: unknown }
  | { type: "execute" }
  | { type: "audit"; result: DriverResult };

export type GateTransition = { state: GateState; effects: GateEffect[] };

export function stepGate(state: GateState, event: GateEvent): GateTransition {
  const unchanged = { state, effects: [] };
  switch (event.type) {
    case "requested": {
      if (state.phase !== "idle") return unchanged;
      const { request } = event;
      if (request.connection.policy === "read-only") return finish({ type: "denied", reason: `${request.connection.id} is read-only; push is not allowed.` });
      if (request.dryRun) {
        return request.dryRunSupported
          ? { state: { phase: "dry-running", request }, effects: [{ type: "dry-run" }] }
          : finish({ type: "denied", reason: `${request.connection.platform} has no dry run.` });
      }
      switch (request.connection.policy) {
        case "full": return { state: { phase: "executing", request }, effects: [{ type: "execute" }] };
        case "confirm-writes":
          return request.dryRunSupported
            ? { state: { phase: "dry-running", request }, effects: [{ type: "dry-run" }] }
            : { state: { phase: "confirming", request }, effects: [{ type: "confirm" }] };
      }
    }
    case "dry-run.finished":
      if (state.phase !== "dry-running") return unchanged;
      if (state.request.dryRun || !event.result.ok) return finish({ type: "done", result: event.result });
      return { state: { phase: "confirming", request: state.request }, effects: [{ type: "confirm", preview: event.result.data }] };
    case "confirm.answered":
      if (state.phase !== "confirming") return unchanged;
      return event.approved ? { state: { phase: "executing", request: state.request }, effects: [{ type: "execute" }] } : finish({ type: "declined" });
    case "execute.finished":
      if (state.phase !== "executing") return unchanged;
      return { state: { phase: "finished", outcome: { type: "done", result: event.result } }, effects: [{ type: "audit", result: event.result }] };
  }
}

function finish(outcome: PushOutcome): GateTransition {
  return { state: { phase: "finished", outcome }, effects: [] };
}

/** What the person is asked before a push runs. */
export type ConfirmPrompt = { title: string; message: string };

export type PushInput = { action: string; payload: unknown; dryRun: boolean };

/**
 * Run a push through the gate. `confirm` asks the person (a bridge-owned form in Daisy Bloom for
 * `platform_push`, `--yes` on the CLI); `sessionID` goes into the audit record.
 */
export async function gatedPush(
  connection: Connection,
  input: PushInput,
  context: RunContext & { sessionID: string; confirm: (prompt: ConfirmPrompt) => Promise<boolean> },
): Promise<PushOutcome> {
  const spec = (context.catalog ?? CATALOG)[connection.platform];
  const request: PushRequest = { connection, ...input, dryRunSupported: spec?.dryRun ?? false };
  const args = (dryRun: boolean) => ({ action: input.action, payload: input.payload, dry_run: dryRun });
  let state: GateState = { phase: "idle" };
  const events: GateEvent[] = [{ type: "requested", request }];
  for (let event = events.shift(); event; event = events.shift()) {
    const transition = stepGate(state, event);
    state = transition.state;
    for (const effect of transition.effects) {
      switch (effect.type) {
        case "dry-run":
          events.push({ type: "dry-run.finished", result: await runDriver(connection, "push", args(true), context) });
          break;
        case "confirm":
          events.push({ type: "confirm.answered", approved: await context.confirm(confirmPrompt(request, effect.preview)) });
          break;
        case "execute":
          events.push({ type: "execute.finished", result: await runDriver(connection, "push", args(false), context) });
          break;
        case "audit":
          appendAudit(context.stateDirectory, context.sessionID, request, effect.result);
          break;
      }
    }
  }
  if (state.phase !== "finished") throw new Error(`Push gate stopped in ${state.phase}`);
  return state.outcome;
}

function confirmPrompt(request: PushRequest, preview: unknown): ConfirmPrompt {
  const { connection } = request;
  const lines = [
    `Connection: ${connection.id} (${connection.platform}${connection.stage ? `, ${connection.stage}` : ""})`,
    `Environment: ${connection.env.toUpperCase()}`,
    `Action: ${request.action}`,
    "",
    typeof request.payload === "string" ? request.payload : JSON.stringify(request.payload, null, 2),
    ...(preview === undefined ? [] : ["", "Dry run:", clip(typeof preview === "string" ? preview : JSON.stringify(preview, null, 2), 4000)]),
  ];
  return { title: `Allow a write to ${connection.id} [${connection.env}]?`, message: lines.join("\n") };
}

// Never copy arbitrary action names, SQL, payloads or provider errors into the audit log.
const AUDIT_ACTIONS = new Set([
  "sql", "run_job", "run", "test", "build", "dbt_run", "dbt_test", "dbt_build",
  "put_object", "copy_object", "delete_object",
  "trigger", "trigger_dag", "pause", "pause_dag", "unpause", "unpause_dag", "clear", "clear_task_instances",
]);

export function auditFile(stateDirectory: string): string {
  return join(stateDirectory, "connections-audit.jsonl");
}

function appendAudit(stateDirectory: string | undefined, sessionID: string, request: PushRequest, result: DriverResult): void {
  if (!stateDirectory) return;
  const action = request.action.trim().toLowerCase();
  const record = {
    time: new Date().toISOString(),
    session: sessionID,
    connection: request.connection.id,
    platform: request.connection.platform,
    env: request.connection.env,
    action: request.connection.platform === "mcp" ? "tools/call" : AUDIT_ACTIONS.has(action) ? action : "push",
    summary: result.ok ? "Driver reported success" : "Driver reported failure",
    ok: result.ok,
  };
  try {
    mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
    appendFileSync(auditFile(stateDirectory), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch (error) {
    console.error("Daisy Bloom could not write the connections audit log:", error instanceof Error ? error.message : error);
  }
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
