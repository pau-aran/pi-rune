#!/usr/bin/env bun
// Regenerates assets/themes.json from Desktop's theme files, resolved exactly as Desktop resolves
// them (`resolveThemeVariant` for v1 tokens, `resolveThemeVariantV2` for v2), keeping only the
// tokens this app reads.
//
// usage: bun tools/themes.ts <opencode>/packages/ui/src/theme > assets/themes.json
//
// Values are `#rrggbbaa`, or the name of a static alpha ramp entry (`alpha-dark-10`) that
// `assets/theme.json`'s palette carries. OpenCode (`oc-2`) carries only its v1 tokens
// (code colours): the app keeps `assets/theme.json` for its v2 ones.
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const dir = process.argv[2]
if (!dir) throw new Error("usage: bun tools/themes.ts <opencode>/packages/ui/src/theme")
const { resolveThemeVariant } = await import(join(dir, "resolve.ts"))
const { resolveThemeVariantV2 } = await import(join(dir, "v2/resolve.ts"))

const V2 = [
  "background-bg-base",
  "background-bg-deep",
  "background-bg-layer-01",
  "background-bg-layer-02",
  "background-bg-layer-03",
  "background-bg-layer-04",
  "background-bg-contrast",
  "background-bg-accent",
  "background-bg-button-neutral",
  "background-bg-icon-button-contrast",
  "background-bg-inverse",
  "background-bg-code-path",
  "text-text-base",
  "text-text-muted",
  "text-text-faint",
  "text-text-accent",
  "text-text-accent-hover",
  "text-text-inverse",
  "text-text-contrast",
  "text-text-code-accent",
  "text-text-code-path",
  "icon-icon-base",
  "icon-icon-muted",
  "icon-icon-faint",
  "icon-icon-contrast",
  "icon-icon-inverse",
  "icon-icon-accent",
  "icon-icon-accent-hover",
  "border-border-base",
  "border-border-muted",
  "border-border-strong",
  "border-border-inverse",
  "border-border-focus",
  "overlay-simple-overlay-hover",
  "overlay-simple-overlay-pressed",
  "overlay-simple-overlay-contrast-hover",
  "overlay-simple-overlay-contrast-pressed",
  "overlay-simple-overlay-scrim",
  "state-bg-info",
  "state-fg-info",
  "state-border-info",
  "state-bg-success",
  "state-fg-success",
  "state-border-success",
  "state-bg-danger",
  "state-fg-danger",
  "state-border-danger",
  "state-bg-warning",
  "state-fg-warning",
  "state-border-warning",
  "agent-plan-solid",
  "agent-build-solid",
  "agent-explore-solid",
  "agent-review-solid",
  "agent-writer-solid",
  "illustration-illustration-layer-01",
  "illustration-illustration-layer-02",
  "illustration-illustration-layer-03",
  "blue-400",
  "blue-500",
  "blue-700",
  "blue-1100",
  "grey-300",
  "grey-500",
  "grey-700",
  "grey-800",
  "red-900",
  "yellow-900",
] as const
const V1 = [
  "text-stronger",
  "text-strong",
  "text-base",
  "text-weak",
  "background-stronger",
  "surface-raised-stronger-non-alpha",
  "surface-raised-base-hover",
  "icon-base",
  "icon-weak-base",
  "icon-warning-base",
  "icon-interactive-base",
  "syntax-comment",
  "syntax-string",
  "syntax-keyword",
  "syntax-primitive",
  "syntax-property",
  "syntax-type",
  "syntax-constant",
  "syntax-punctuation",
  "syntax-operator",
  "syntax-regexp",
  "syntax-info",
  "syntax-variable",
  "syntax-diff-add",
  "syntax-diff-delete",
] as const

// Daisy page (css/app.css, :root and [data-theme="light"]), mapped to Desktop's
// v2 surfaces and v1 code roles (packages/ui/src/theme/themes/oc-2.json).
// Keep the brand blue for fills; use a lighter blue for legible dark-mode link text.
const daisyTokens = {
  //                                      Light        Dark
  "background-bg-base":                 ["#ffffff",   "#0a0e27"],
  "background-bg-deep":                 ["#f5f7fc",   "#080b20"],
  "background-bg-layer-01":             ["#f5f7fc",   "#10153b"],
  "background-bg-layer-02":             ["#edf0fa",   "#181f49"],
  "background-bg-layer-03":             ["#e7ebf5",   "#202952"],
  "background-bg-layer-04":             ["#e3e7f2",   "#29335f"],
  "background-bg-contrast":             ["#0a0e27",   "#303c6c"],
  "background-bg-accent":               ["#0135f4",   "#0135f4"],
  "background-bg-button-neutral":       ["#ffffff",   "#181f49"],
  "background-bg-icon-button-contrast": ["#0a0e27",   "#e3e7f2"],
  "background-bg-inverse":              ["#0a0e27",   "#ffffff"],
  "background-bg-code-path":            ["#e6ecff",   "#171f4a"],
  "text-text-base":                     ["#0a0e27",   "#ffffff"],
  "text-text-muted":                    ["#5b6280",   "#a9b1d6"],
  "text-text-faint":                    ["#5d6685",   "#9ba4c9"],
  "text-text-accent":                   ["#0135f4",   "#92a5ff"],
  "text-text-accent-hover":             ["#0027c7",   "#b0beff"],
  "text-text-inverse":                  ["#ffffff",   "#0a0e27"],
  "text-text-contrast":                 ["#ffffff",   "#ffffff"],
  "text-text-code-accent":              ["#0135f4",   "#92a5ff"],
  "text-text-code-path":                ["#0027c7",   "#b0beff"],
  "icon-icon-base":                     ["#0a0e27",   "#ffffff"],
  "icon-icon-muted":                    ["#5b6280",   "#a9b1d6"],
  "icon-icon-faint":                    ["#8a93b8",   "#8a93b8"],
  "icon-icon-contrast":                 ["#ffffff",   "#ffffff"],
  "icon-icon-inverse":                  ["#ffffff",   "#0a0e27"],
  "icon-icon-accent":                   ["#0135f4",   "#92a5ff"],
  "icon-icon-accent-hover":             ["#0027c7",   "#b0beff"],
  "border-border-base":                 ["#e3e7f2",   "#a9b1d629"],
  "border-border-muted":                ["#edf0fa",   "#a9b1d61f"],
  "border-border-strong":               ["#cdd3e3",   "#a9b1d64d"],
  "border-border-inverse":              ["#303c6c",   "#e3e7f2"],
  "border-border-focus":                ["#0135f4",   "#4d6bff"],
  "overlay-simple-overlay-hover":       ["#5b628010", "#a9b1d610"],
  "overlay-simple-overlay-pressed":     ["#5b628020", "#a9b1d620"],
  "overlay-simple-overlay-contrast-hover":   ["#ffffff1f", "#0a0e2729"],
  "overlay-simple-overlay-contrast-pressed": ["#ffffff3d", "#0a0e274d"],
  "overlay-simple-overlay-scrim":       ["#0a0e2747", "#000000a6"],
  "overlay-simple-tab-active-scrim":    ["#f5f7fc00", "#10153b00"],
  "overlay-simple-tab-hover-scrim":     ["#e3e7f200", "#20295200"],
  "overlay-simple-tab-scrim":           ["#f5f7fc00", "#080b2000"],
  "alpha-dark-4":                       ["#0a0e270a", "#0000000a"],
  "alpha-dark-8":                       ["#0a0e2714", "#00000014"],
  "alpha-dark-30":                      ["#0a0e274d", "#00000064"],
  "alpha-light-6":                      ["#ffffff0f", "#a9b1d60f"],
  "alpha-light-16":                     ["#ffffff29", "#a9b1d629"],
  "state-bg-info":                      ["#e6ecff",   "#171f4a"],
  "state-fg-info":                      ["#0027c7",   "#92a5ff"],
  "state-border-info":                  ["#bccaff",   "#3a4f9d"],
  "state-bg-success":                   ["#e5f6ef",   "#10352e"],
  "state-fg-success":                   ["#176445",   "#83e0b4"],
  "state-border-success":               ["#a6d9c2",   "#286a55"],
  "state-bg-danger":                    ["#fcebef",   "#3d1c30"],
  "state-fg-danger":                    ["#a62946",   "#ffa0b2"],
  "state-border-danger":                ["#efb8c5",   "#833950"],
  "state-bg-warning":                   ["#fff3df",   "#3b2b1d"],
  "state-fg-warning":                   ["#835009",   "#ffce83"],
  "state-border-warning":               ["#e8c48a",   "#825b31"],
  "agent-plan-solid":                   ["#6b5cff",   "#8f84ff"],
  "agent-build-solid":                  ["#0135f4",   "#92a5ff"],
  "agent-explore-solid":                ["#0796ae",   "#09b8d4"],
  "agent-review-solid":                 ["#176445",   "#83e0b4"],
  "agent-writer-solid":                 ["#97548d",   "#eea1db"],
  "illustration-illustration-layer-01": ["#e3e7f2",   "#181f49"],
  "illustration-illustration-layer-02": ["#cdd3e3",   "#29335f"],
  "illustration-illustration-layer-03": ["#5b62808c", "#a9b1d680"],
  "blue-400":                           ["#92a5ff",   "#4d6bff"],
  "blue-500":                           ["#0135f4",   "#4d6bff"],
  "blue-700":                           ["#0027c7",   "#0135f4"],
  "blue-1100":                          ["#0135f4",   "#202e7a"],
  "grey-200":                           ["#f5f7fc",   "#edf0fa"],
  "grey-300":                           ["#e3e7f2",   "#cdd3e3"],
  "grey-500":                           ["#8a93b8",   "#a9b1d6"],
  "grey-700":                           ["#5b6280",   "#5b6280"],
  "grey-800":                           ["#303c6c",   "#29335f"],
  "red-900":                            ["#a62946",   "#833950"],
  "yellow-900":                         ["#835009",   "#825b31"],
  "text-stronger":                      ["#0a0e27",   "#ffffff"],
  "text-strong":                        ["#0a0e27",   "#ffffff"],
  "text-base":                          ["#0a0e27",   "#ffffff"],
  "text-weak":                          ["#5d6685",   "#9ba4c9"],
  "background-stronger":                ["#f5f7fc",   "#10153b"],
  "surface-raised-stronger-non-alpha":  ["#ffffff",   "#10153b"],
  "surface-raised-base-hover":          ["#edf0fa",   "#202952"],
  "icon-base":                          ["#5b6280",   "#a9b1d6"],
  "icon-weak-base":                     ["#8a93b8",   "#8a93b8"],
  "icon-warning-base":                  ["#835009",   "#ffce83"],
  "icon-interactive-base":              ["#0135f4",   "#92a5ff"],
  "syntax-comment":                     ["#5d6685",   "#9ba4c9"],
  "syntax-string":                      ["#176445",   "#83e0b4"],
  "syntax-keyword":                     ["#0135f4",   "#92a5ff"],
  "syntax-primitive":                   ["#97548d",   "#eea1db"],
  "syntax-property":                    ["#835009",   "#ffce83"],
  "syntax-type":                        ["#5845bf",   "#a89fff"],
  "syntax-constant":                    ["#006779",   "#09b8d4"],
  "syntax-punctuation":                 ["#5b6280",   "#a9b1d6"],
  "syntax-operator":                    ["#5b6280",   "#a9b1d6"],
  "syntax-regexp":                      ["#006779",   "#09b8d4"],
  "syntax-info":                        ["#0027c7",   "#b0beff"],
  "syntax-variable":                    ["#0a0e27",   "#ffffff"],
  "syntax-diff-add":                    ["#176445",   "#83e0b4"],
  "syntax-diff-delete":                 ["#a62946",   "#ffa0b2"],
} satisfies Record<(typeof V2)[number] | (typeof V1)[number], readonly [string, string]>
  & Record<string, readonly [string, string]>

function hex(v: string): string {
  const s = v.trim().toLowerCase()
  if (/^#[0-9a-f]{8}$/.test(s)) return s
  if (/^#[0-9a-f]{6}$/.test(s)) return `${s}ff`
  if (/^#[0-9a-f]{3}$/.test(s)) return `#${[...s.slice(1)].map((c) => c + c).join("")}ff`
  const m = s.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)$/)
  if (m) {
    const a = m[4] === undefined ? 1 : m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4])
    const b = (n: number) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, "0")
    return `#${b(+m[1])}${b(+m[2])}${b(+m[3])}${b(a * 255)}`
  }
  throw new Error(`not a colour: ${v}`)
}

function resolve(tokens: Record<string, string>, key: string, seen = new Set<string>()): string {
  const v = tokens[key]
  if (v === undefined) {
    const alpha = key.startsWith("v2-alpha-") ? key.slice(3) : key
    if (alpha.startsWith("alpha-")) return alpha
    throw new Error(`missing token ${key}`)
  }
  const ref = v.match(/^var\(--([a-z0-9-]+)\)$/)
  if (!ref) return hex(v)
  const name = ref[1]
  if (seen.has(name)) throw new Error(`cycle at ${name}`)
  seen.add(name)
  return resolve(tokens, name, seen)
}

const names = Object.fromEntries(
  [...readFileSync(join(dir, "context.tsx"), "utf8").matchAll(/^\s+"?([a-z0-9-]+)"?: "([^"]+)",$/gm)].map((m) => [m[1], m[2]]),
)

const themes = readdirSync(join(dir, "themes"))
  .filter((f) => f.endsWith(".json"))
  .map((f) => f.slice(0, -5))
  .sort((a, b) => (a === "oc-2" ? -1 : b === "oc-2" ? 1 : a.localeCompare(b)))
  .map((id) => {
    const theme = JSON.parse(readFileSync(join(dir, "themes", `${id}.json`), "utf8"))
    const mode = (dark: boolean) => {
      const variant = dark ? theme.dark : theme.light
      const v1 = resolveThemeVariant(variant, dark)
      const v2 = resolveThemeVariantV2(variant, dark)
      // Desktop emits `themeToCss(v1)` followed by `themeV2ToCss(v2)` in `:root` (`context.tsx`),
      // so unprefixed v1 bridge overrides from `resolveThemeVariantV2` (`v1CodeAndDiffBridge`)
      // override v1 tokens, and v1 tokens can reference `--v2-*` tokens.
      const combined = { ...v1, ...v2 }
      const out: Record<string, string> = {}
      if (id !== "oc-2") for (const k of V2) out[k] = resolve(combined, `v2-${k}`)
      for (const k of V1) out[k] = resolve(combined, k)
      return out
    }
    return { id, name: names[id] ?? theme.name, light: mode(false), dark: mode(true) }
  })

const daisyMode = (mode: 0 | 1) => Object.fromEntries(
  Object.entries(daisyTokens).map(([key, colors]) => [key, hex(colors[mode])]),
)
themes.splice(1, 0, { id: "daisy", name: "Daisy", light: daisyMode(0), dark: daisyMode(1) })

console.log(JSON.stringify(themes, null, 1))
