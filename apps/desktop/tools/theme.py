#!/usr/bin/env python3
"""Regenerates assets/theme.json from @opencode/ui's v2 tokens.

usage: tools/theme.py <opencode>/packages/ui/src/styles/tokens > assets/theme.json

Palette entries come from colors.css; light and dark tokens from the explicit
[data-color-scheme] blocks in theme.css. Tokens that are not plain colours
(shadows, rgba(), color-mix()) are skipped; the app spells those out. Every
theme lays its tokens over this base, which also carries CODE's v1 roles.
"""
import json
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
colors = (root / "colors.css").read_text()
theme = (root / "theme.css").read_text()

decl = re.compile(r"--v2-([a-z0-9-]+):\s*([^;]+);")
palette = {k: v.strip() for k, v in decl.findall(colors)}


def block(selector):
    start = theme.index(selector)
    depth, i = 0, theme.index("{", start)
    for j in range(i, len(theme)):
        depth += {"{": 1, "}": -1}.get(theme[j], 0)
        if depth == 0:
            return theme[i + 1 : j]
    raise SystemExit(f"unclosed {selector}")


# Text, icon and code roles (v1 tokens), light and dark, as Desktop resolves
# packages/ui/src/theme/themes/oc-2.json: the base for themes that leave them out.
CODE = {
    "text-stronger": ("#171717ff", "#edededff"),
    "text-strong": ("#171717ff", "#edededff"),
    "text-base": ("#6f6f6fff", "#a0a0a0ff"),
    "text-weak": ("#8f8f8fff", "#707070ff"),
    "background-stronger": ("#fcfcfcff", "#151515ff"),
    "surface-raised-stronger-non-alpha": ("#ffffffff", "#191919ff"),
    "surface-raised-base-hover": ("#edededff", "#282828ff"),
    "icon-base": ("#8f8f8fff", "#7e7e7eff"),
    "icon-weak-base": ("#c7c7c7ff", "#343434ff"),
    "icon-warning-base": ("#f9b13fff", "#c78b05ff"),
    "icon-interactive-base": ("#054dfdff", "#1456f7ff"),
    "syntax-comment": ("#5c5c5cff", "#aeaeaeff"),
    "syntax-string": ("#198b43ff", "#96e3a6ff"),
    "syntax-keyword": ("#c83d8bff", "#f799c6ff"),
    "syntax-primitive": ("#c83d8bff", "#f799c6ff"),
    "syntax-property": ("#d16427ff", "#ffc1a4ff"),
    "syntax-type": ("#5230c2ff", "#9e99f7ff"),
    "syntax-constant": ("#007b80ff", "#93e9f6ff"),
    "syntax-punctuation": ("#6f6f6fff", "#707070ff"),
    "syntax-operator": ("#6f6f6fff", "#707070ff"),
    "syntax-regexp": ("#6f6f6fff", "#a0a0a0ff"),
    "syntax-info": ("#8c1896ff", "#facffeff"),
    "syntax-variable": ("#171717ff", "#edededff"),
    "syntax-diff-add": ("#198b43ff", "#6bd586ff"),
    "syntax-diff-delete": ("#b82d35ff", "#f17471ff"),
}


def tokens(src):
    raw = {k: " ".join(v.split()) for k, v in decl.findall(src)}
    out = {}
    for k in raw:
        v, seen = raw[k], set()
        while (m := re.fullmatch(r"var\(--v2-([a-z0-9-]+)\)", v)) and m.group(1) not in seen:
            seen.add(m.group(1))
            name = m.group(1)
            if name in palette:
                v = name
                break
            v = raw.get(name, v)
        if v in palette or re.fullmatch(r"#[0-9a-fA-F]{3,8}", v):
            out[k] = v
    return out


light = tokens(block('[data-color-scheme="light"]'))
dark = tokens(block('[data-color-scheme="dark"]'))
# Fixed tokens (avatars) live only in :root.
fixed = tokens(theme[: theme.index("/* OS preference fallback")])
for k, v in fixed.items():
    if k.startswith("avatar-"):
        light.setdefault(k, v)
        dark.setdefault(k, v)
for k, (lt, dk) in CODE.items():
    light[k] = lt
    dark[k] = dk

json.dump(
    {
        "name": "Base",
        "blend": {"mode": "srgb", "over": "background-bg-base"},
        "palette": palette,
        "light": dict(sorted(light.items())),
        "dark": dict(sorted(dark.items())),
        "numbers": {"radius-panel": 10, "radius-row": 6, "inset-shell": 8, "container-session": 744},
    },
    sys.stdout,
    indent=1,
)
print()
