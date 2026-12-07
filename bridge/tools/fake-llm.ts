// A scripted model behind an LM Studio-shaped OpenAI-compatible API, so a real OpenCode server can
// run full prompt turns without model credentials. OpenCode discovers it as provider "lmstudio"
// (LM Studio's discovery reports tool use; vLLM's does not, so OpenCode would send no tools).
//
// Turn script (decided from the request):
// - a request without tools (title and summary helpers): one short text answer;
// - the last message is a user message: reasoning, a sentence, then one tool call that reads
//   $FAKE_LLM_FILE (see readCall);
// - the last message is a tool result: a text answer streamed word by word. A prompt containing
//   "slow" streams 300 words, 150 ms apart, so a client can interrupt it.
//
// Usage: bun tools/fake-llm.ts [--port 4322] [--log /tmp/daisy-bloom-oracle/logs/fake-llm.jsonl]
import { appendFileSync } from "node:fs"
import { parseArgs } from "node:util"

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "4322" },
    log: { type: "string", default: "/tmp/daisy-bloom-oracle/logs/fake-llm.jsonl" },
  },
})
const MODEL = "scripted"
const FILE = process.env.FAKE_LLM_FILE ?? "/tmp/daisy-bloom-oracle/scratch/calc.py"

type Message = { role: string; content?: unknown; tool_calls?: unknown[] }
type Tool = { type: string; function: { name: string; parameters?: { properties?: Record<string, unknown>; required?: string[] } } }
type Request = { model: string; messages: Message[]; tools?: Tool[]; stream?: boolean }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function text(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) return content.map((p) => (typeof p === "object" && p && "text" in p ? String(p.text) : "")).join("")
  return ""
}

// OpenCode at this rev runs most tools in Code Mode: the model calls "execute" with JavaScript that
// calls `tools.read(...)`. Without "execute" on offer, it calls a "read" tool directly.
function readCall(tools: Tool[]) {
  if (tools.some((t) => t.function.name === "execute")) {
    return { name: "execute", arguments: JSON.stringify({ code: `return await tools.read({ path: ${JSON.stringify(FILE)} })` }) }
  }
  const tool = tools.find((t) => t.function.name === "read") ?? tools[0]!
  const props = Object.keys(tool.function.parameters?.properties ?? {})
  const key = ["filePath", "path", "file_path"].find((k) => props.includes(k)) ?? tool.function.parameters?.required?.[0] ?? "path"
  return { name: tool.function.name, arguments: JSON.stringify({ [key]: FILE }) }
}

function stream(req: Request) {
  const id = `chatcmpl-${crypto.randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const enc = new TextEncoder()
  const last = req.messages.at(-1)
  const lastUser = text(req.messages.findLast((m) => m.role === "user")?.content)
  const slow = /slow/i.test(lastUser)

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const chunk = (delta: Record<string, unknown>, finish: string | null = null, usage?: unknown) =>
        controller.enqueue(
          enc.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`),
        )
      const words = async (sentence: string, every: number) => {
        for (const w of sentence.split(" ")) {
          chunk({ content: w + " " })
          await sleep(every)
        }
      }
      const usage = { prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240 }
      try {
        chunk({ role: "assistant", content: "" })
        if (!req.tools?.length) {
          await words("Read calc.py", 20)
          chunk({}, "stop", usage)
        } else if (last?.role === "user" && !slow) {
          for (const w of ["The", "user", "wants", "the", "functions", "in", "calc.py."]) {
            chunk({ reasoning_content: w + " " })
            await sleep(40)
          }
          await words("I'll read the file first.", 40)
          const call = readCall(req.tools)
          chunk({ tool_calls: [{ index: 0, id: `call_${crypto.randomUUID().slice(0, 8)}`, type: "function", function: { name: call.name, arguments: "" } }] })
          for (const part of call.arguments.match(/.{1,12}/g) ?? []) {
            chunk({ tool_calls: [{ index: 0, function: { arguments: part } }] })
            await sleep(20)
          }
          chunk({}, "tool_calls", usage)
        } else if (slow) {
          await words(Array.from({ length: 300 }, (_, i) => `word${i}`).join(" "), 150)
          chunk({}, "stop", usage)
        } else {
          await words("calc.py defines two functions: add(a, b) and sub(a, b).", 40)
          chunk({}, "stop", usage)
        }
        controller.enqueue(enc.encode("data: [DONE]\n\n"))
        controller.close()
      } catch {
        // The client went away (an interrupt): stop writing.
      }
    },
  })
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(values.port),
  idleTimeout: 0,
  async fetch(req) {
    const url = new URL(req.url)
    const body = req.method === "POST" ? await req.json() : undefined
    appendFileSync(values.log, JSON.stringify({ t: new Date().toISOString(), method: req.method, path: url.pathname, body }) + "\n")
    if (url.pathname === "/api/v1/models") {
      const capabilities = { vision: false, trained_for_tool_use: true }
      return Response.json({ models: [{ type: "llm", key: MODEL, display_name: "Scripted", loaded_instances: [], max_context_length: 128000, capabilities }] })
    }
    if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
      return new Response(stream(body as Request), { headers: { "content-type": "text/event-stream" } })
    }
    return Response.json({ error: { message: `not found: ${url.pathname}` } }, { status: 404 })
  },
})
console.log(`fake-llm ${server.url}`)
