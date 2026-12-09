const plugin = require("@opencode/plugin");

function extractMessageText(content) {
    if (typeof content === "string") return content.trim();
    if (!Array.isArray(content)) return "";
    const parts = [];
    for (let i = 0; i < content.length; i++) {
        const block = content[i];
        if (typeof block === "string") {
            const s = block.trim();
            if (s !== "") parts.push(s);
        } else if (block && typeof block === "object" && typeof block.text === "string") {
            const s = block.text.trim();
            if (s !== "") parts.push(s);
        }
    }
    return parts.join("\n").trim();
}

function truncateText(text, limit) {
    if (text.length <= limit) return text;
    return `${text.slice(0, limit - 1).replace(/\s+$/, "")}\u2026`;
}

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Toast = ctx.GetService("Toast");
    const Commands = ctx.GetService("Commands");
    const Composer = ctx.GetService("Composer");
    const System = ctx.GetService("System");

    // packages/tui/src/app.tsx: the official TUI uses this event for extension notifications.
    Server.OnEvent("tui.toast.show").Connect((event) => {
        if (event.type !== "tui.toast.show") return;
        const data = event.data;
        if (!data || typeof data !== "object" || typeof data.message !== "string") return;
        const variant = data.variant === "error" ? "error" : data.variant === "success" ? "success" : "default";
        const spec = typeof data.title === "string" && data.title !== ""
            ? { title: data.title, description: data.message, variant }
            : { title: data.message, variant };
        Toast.Show(spec);
    });

    Server.OnEvent("tui.command.execute").Connect((event) => {
        if (event.type !== "tui.command.execute") return;
        const data = event.data;
        if (!data || typeof data !== "object" || typeof data.command !== "string" || data.command === "") return;
        if (typeof data.input === "string") {
            Commands.Run(data.command, data.input);
        } else {
            Commands.Run(data.command);
        }
    });

    Server.OnEvent("pi.editor.set").Connect((event) => {
        if (event.type !== "pi.editor.set") return;
        const data = event.data;
        if (!data || typeof data !== "object" || typeof data.text !== "string") return;
        Composer.SetText(data.text);
        Composer.Focus();
    });

    Server.OnEvent("tui.prompt.append").Connect((event) => {
        if (event.type !== "tui.prompt.append") return;
        const data = event.data;
        if (!data || typeof data !== "object" || typeof data.text !== "string") return;
        const current = Composer.Text() || "";
        Composer.SetText(current + data.text);
        Composer.Focus();
    });

    Server.OnEvent("pi.clipboard.copy").Connect((event) => {
        if (event.type !== "pi.clipboard.copy") return;
        const data = event.data;
        if (!data || typeof data !== "object" || typeof data.text !== "string") return;
        System.CopyText(data.text);
        if (data.silent !== true) {
            const title = typeof data.message === "string" && data.message !== ""
                ? data.message
                : "Copied to clipboard";
            Toast.Show({ title, variant: "default" });
        }
    });

    Server.OnEvent("pi.message").Connect((event) => {
        if (event.type !== "pi.message") return;
        const data = event.data;
        if (!data || typeof data !== "object" || data.display === false) return;
        const text = extractMessageText(data.content);
        if (text === "") return;
        const lines = text.split(/\r?\n/);
        const first = lines[0].trim();
        const rest = lines.slice(1).join("\n").trim();
        if (rest !== "") {
            Toast.Show({ title: truncateText(first, 120), description: truncateText(rest, 240), variant: "default" });
            return;
        }
        if (text.length > 120 && typeof data.customType === "string" && data.customType.trim() !== "") {
            Toast.Show({ title: truncateText(data.customType.trim(), 80), description: truncateText(text, 240), variant: "default" });
            return;
        }
        Toast.Show({ title: truncateText(text, 160), variant: "default" });
    });
});
