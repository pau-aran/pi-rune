// The Daisy Bloom host extension runs inside Pi (`pi/rune-env.ts`), not the bridge.
// Keep it standalone: the packaged bridge writes this file without its siblings.
import { readFile } from "node:fs/promises";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";

const DIAGRAM_GUIDANCE = [
  "You are replying inside Daisy Bloom, a desktop app that renders fenced ```mermaid code blocks natively as interactive vector diagrams (with full-size zoom and pan).",
  "When the user asks for a diagram, flowchart, architecture view, sequence, state machine, or similar visual, write a fenced ```mermaid code block instead of ASCII or Unicode box-drawing art unless they explicitly ask for ASCII or plain text.",
  "Supported Mermaid diagram types: flowchart/graph, sequenceDiagram, stateDiagram-v2, classDiagram, erDiagram, gantt, pie, mindmap, timeline, journey, gitGraph, quadrantChart, xychart-beta, sankey-beta, block-beta, requirementDiagram, and C4 (C4Context, C4Container, C4Component, C4Dynamic, C4Deployment).",
  "Quote node labels that contain punctuation such as (), [], {}, /, <, >, or quotes (for example `A[\"./dot link\"]`), and use `<br>` for line breaks inside labels.",
].join("\n");

/** Apply Daisy Bloom's host guidance and Windows Git Bash preference to Pi runs. */
export default function daisyBloomHost(pi: ExtensionAPI) {
  const shellFile = process.env.DAISY_BLOOM_TERMINAL_SHELL_FILE;
  const gitBash = process.env.DAISY_BLOOM_GIT_BASH;
  if (shellFile && gitBash) registerGitBashTool(pi, shellFile, gitBash);

  pi.on("before_agent_start", (event) => {
    if (event.systemPromptOptions) {
      event.systemPromptOptions.sections.daisy_bloom = DIAGRAM_GUIDANCE;
      return;
    }
    if (event.systemPrompt.includes("<daisy_bloom>")) return;
    return { systemPrompt: `${event.systemPrompt}\n\n<daisy_bloom>\n${DIAGRAM_GUIDANCE}\n</daisy_bloom>` };
  });
}

const GIT_BASH_TOOL = "git_bash";

const isPiShellTool = (name: string) => name === "bash" || name === "powershell";

async function gitBashSelected(shellFile: string, executable: string): Promise<boolean> {
  const preference: unknown = await readFile(shellFile, "utf8").then(JSON.parse).catch(() => undefined);
  if (!preference || typeof preference !== "object" || !("shell" in preference) || typeof preference.shell !== "string") return false;
  const selected = preference.shell.trim().toLowerCase();
  return selected === "git bash" || selected === executable.toLowerCase();
}

function registerGitBashTool(pi: ExtensionAPI, shellFile: string, executable: string): void {
  pi.registerTool({
    name: GIT_BASH_TOOL,
    label: "Git Bash",
    description: "Execute a command in the Git Bash selected in Daisy Bloom's Terminal settings.",
    promptSnippet: "Execute Git Bash commands",
    defaultActive: false,
    // SAFETY: Pi validates this JSON Schema before calling execute; Pi ships the schema symbols.
    parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } as unknown as ToolDefinition["parameters"],
    // Keep the original tools in the recorded loadout so Auto and resumed chats restore them.
    prepareLoadout: ({ declared }) => ({ hiddenDeclarations: declared.map(tool => tool.name).filter(isPiShellTool) }),
    async execute(_id, { command }, signal, _onUpdate, ctx) {
      // OpenCode's packages/core/src/tool/plugin/shell.ts also runs commands outside the terminal PTY.
      const result = await pi.exec(executable, ["-c", String(command)], { cwd: ctx.cwd, signal, timeout: 120_000, maxBuffer: 256 * 1024 });
      const status = result.truncated ? "Git Bash output limit exceeded."
        : result.killed ? "Git Bash command interrupted or timed out."
        : result.code ? `Git Bash exited with code ${result.code}.` : "";
      const text = [result.stdout, result.stderr, status].filter(Boolean).join("\n") || "(no output)";
      return { content: [{ type: "text", text }], details: undefined, isError: result.code !== 0 };
    },
  });
  pi.on("before_agent_start", async () => {
    const selected = await gitBashSelected(shellFile, executable);
    const active = pi.getActiveTools();
    const shellTools = pi.getAllTools().filter(tool => isPiShellTool(tool.name) && active.includes(tool.name));
    // Do not replace an extension’s shell implementation (it may enforce its own policy).
    const enabled = selected && shellTools.length > 0 && shellTools.every(tool => tool.sourceInfo.source === "builtin");
    if (enabled === active.includes(GIT_BASH_TOOL)) return;
    pi.setActiveTools(enabled ? [...active, GIT_BASH_TOOL] : active.filter(name => name !== GIT_BASH_TOOL));
  });
  // Nested tool calls can still see the original tools even when their declarations are hidden.
  pi.on("tool_call", ({ toolName }) => {
    if (isPiShellTool(toolName) && pi.getActiveTools().includes(GIT_BASH_TOOL)) {
      return { block: true, reason: "Daisy Bloom's Terminal setting selects Git Bash. Use git_bash for shell commands." };
    }
  });
}
