// The `/api/event` stream: every event the bridge publishes goes to every open SSE connection.
// Event shapes are OpenCode's `V2Event` union (contract/opencode-openapi.json), so a typo in a
// type or a missing field fails the typecheck instead of failing silently in Rune.

import type { components } from "./opencode-api";

type Schemas = components["schemas"];
type V2Event = Schemas["V2Event"];
/** OpenCode event names from the vendored protocol. */
export type EventType = V2Event["type"];
type EventOf<T extends EventType> = Extract<V2Event, { type: T }>;
/** OpenCode event payload for a given event name. */
export type EventData<T extends EventType> = EventOf<T>["data"];

const HEARTBEAT_MS = 10_000;
const encoder = new TextEncoder();

type Sink = (chunk: Uint8Array) => void;
/** An extension-defined `pi.*` event (docs/extensions.md). */
export type ExtensionEvent = { type: `pi.${string}`; data: unknown };

/** Fan out OpenCode events to the bridge's open SSE connections. */
export class EventBus {
  private sinks = new Set<Sink>();
  private seq = new Map<string, number>();
  private counter = 0;
  private replay: () => ExtensionEvent[] = () => [];

  /** Broadcast an OpenCode event, optionally sequenced by durable aggregate and scoped to a directory. */
  publish<T extends EventType>(type: T, data: EventData<T>, aggregateID?: string, location?: { directory: string }): void {
    const event: Record<string, unknown> = { id: this.eventId(), created: Date.now(), type, data };
    if (location !== undefined) event.location = location;
    if (aggregateID !== undefined) {
      const seq = (this.seq.get(aggregateID) ?? 0) + 1;
      this.seq.set(aggregateID, seq);
      event.durable = { aggregateID, seq, version: 1 };
    }
    this.send(event);
  }

  /** Bridge extension events outside OpenCode's union (docs/extensions.md). */
  publishExtension(type: `pi.${string}` | "connections.updated", data: unknown): void {
    this.send({ id: this.eventId(), created: Date.now(), type, data });
  }

  /** A plugin RPC's event (`rpc.<rpcID>.<name>`), which the protocol's union does not list. */
  publishRaw(type: `rpc.${string}`, data: unknown): void {
    this.send({ id: this.eventId(), created: Date.now(), type, data });
  }

  /** Send `source()`'s events to each new connection, right after server.connected. */
  replayOnConnect(source: () => ExtensionEvent[]): void {
    this.replay = source;
  }

  /** Open an SSE stream whose first event is the server.connected handshake. */
  stream(): Response {
    let sink: Sink | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        sink = (chunk) => controller.enqueue(chunk);
        this.sinks.add(sink);
        const connected: EventOf<"server.connected"> & { created: number } = {
          id: this.eventId(), created: Date.now(), type: "server.connected", data: {},
        };
        sink(frame(connected));
        for (const { type, data } of this.replay()) sink(frame({ id: this.eventId(), created: Date.now(), type, data }));
        timer = setInterval(() => sink?.(encoder.encode(": heartbeat\n\n")), HEARTBEAT_MS);
      },
      cancel: () => {
        if (sink) this.sinks.delete(sink);
        clearInterval(timer);
      },
    });
    return new Response(body, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
    });
  }

  private send(event: Record<string, unknown>): void {
    const chunk = frame(event);
    for (const sink of this.sinks) {
      try {
        sink(chunk);
      } catch {
        this.sinks.delete(sink);
      }
    }
  }

  private eventId(): string {
    this.counter += 1;
    return `evt_${Date.now().toString(36)}${this.counter.toString(36).padStart(6, "0")}`;
  }
}

function frame(event: Record<string, unknown>): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
}
