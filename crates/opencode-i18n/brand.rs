//! Daisy Bloom: the product name in the catalogs. The build renames every message's "OpenCode" by
//! [`RULES`] (`brand_build.rs` for the app's catalog, `apps/desktop/build.rs` for built-in
//! plugins'), and folder plugins' catalogs are renamed as they are read, so no locale file
//! differs from upstream and a sync brings new strings renamed.

/// `(key prefix, words in the message, what Daisy Bloom shows)`. At each place in a message the first
/// rule whose prefix starts the key and whose words are there wins. The rule of thumb:
/// - the app the user runs is **Daisy Bloom** (the default, last rule);
/// - the agent the user talks to and the server behind the app (the bridge) are **Pi**;
/// - OpenCode's own products (Desktop, Console, Go, Zen's Free models, the `opencode` provider),
///   its protocol (pairing, server versions) and its trademark keep **OpenCode**.
const RULES: &[(&str, &str, &str)] = &[
    // OpenCode's products, wherever they are named.
    ("", "OpenCode Console", "OpenCode Console"),
    ("", "OpenCode Go", "OpenCode Go"),
    ("", "OpenCode Free", "OpenCode Free"),
    ("", "OpenCode V2", "OpenCode V2"),
    ("", "OpenCode (Rune)", "Daisy Bloom"),
    ("", "an OpenCode server", "a Pi server"),
    ("rune.home.noServer.description", "OpenCode Desktop", "Daisy Bloom"),
    ("", "OpenCode Desktop", "OpenCode Desktop"),
    // The `opencode` provider, its sign-in and limits.
    ("command.provider.connect.description", "OpenCode", "OpenCode"),
    ("command.usage.", "OpenCode", "OpenCode"),
    ("dialog.model.unpaid.", "OpenCode", "OpenCode"),
    ("dialog.provider.opencode", "OpenCode", "OpenCode"),
    ("dialog.usageExceeded.", "OpenCode", "OpenCode"),
    ("provider.connect.console.", "OpenCode", "OpenCode"),
    ("provider.connect.opencode.", "OpenCode", "OpenCode"),
    ("provider.connect.remote.", "OpenCode", "OpenCode"),
    ("settings.extensions.console.", "OpenCode", "OpenCode"),
    ("ui.sessionTurn.goLimit.", "OpenCode", "OpenCode"),
    ("usage.", "OpenCode", "OpenCode"),
    // OpenCode's protocol and trademark.
    ("server.connect.", "OpenCode", "OpenCode"),
    ("server.row.incompatible", "OpenCode", "OpenCode"),
    ("session.error.incompatible.", "OpenCode", "OpenCode"),
    ("settings.about.trademark", "OpenCode", "OpenCode"),
    // About's link to the website, which `about.rs` points at Daisy Bloom's repository.
    ("settings.about.website", "www.opencode.ai", "gitlabdes.hiberus.com/paran/daisy-bloom"),
    // Daisy Bloom's ssh plugin starts the bridge on the host (bridge/docs/remote-ssh.md).
    ("plugin.ssh.error.install", "disk space, and that tar is installed", "and disk space"),
    (
        "plugin.ssh.error.unpublished",
        "This Desktop version has no published remote server. For development builds, install and start V2 on the host, then retry.",
        "This Daisy Bloom version has no published bridge. For development builds, copy a bridge you compiled to the host, then retry.",
    ),
    ("plugin.ssh.", "OpenCode", "Pi"),
    // Daisy Bloom's wsl plugin uploads and runs the bridge inside WSL (bridge/docs/wsl-plan.md).
    // App-referring keys (`onboarding.wsl*`, `onboarding.windowsRestartRequired`) fall through to Daisy Bloom.
    ("plugin.wsl.onboarding.installOpencode", "OpenCode", "Pi"),
    ("plugin.wsl.onboarding.updatingOpencode", "OpenCode", "Pi"),
    ("plugin.wsl.onboarding.updateOpencode", "OpenCode", "Pi"),
    ("plugin.wsl.onboarding.distroStatus.opencodeMissing", "OpenCode", "Pi"),
    ("plugin.wsl.onboarding.distroStatus.missingTools", "curl", "gzip"),
    ("plugin.wsl.error.", "OpenCode", "Pi"),
    ("plugin.wsl.error.", "opencode", "Pi"),
    // The agent and its server.
    ("plugin.pairing.", "OpenCode app", "OpenCode app"),
    ("plugin.pairing.", "OpenCode server", "Pi server"),
    ("dialog.mcp.signIn.", "OpenCode", "Pi"),
    ("dialog.provider.description", "OpenCode", "Pi"),
    ("error.chain.mcpFailed", "OpenCode", "Pi"),
    ("plugin.browser.site.local.", "OpenCode", "Pi"),
    ("plugin.details.mcp.signIn.", "OpenCode", "Pi"),
    ("plugin.details.setup.", "OpenCode", "Pi"),
    ("plugin.terminal.", "OpenCode", "Pi"),
    ("project.settings.extensions.empty.", "OpenCode", "Pi"),
    ("provider.connect.apiKey.", "OpenCode", "Pi"),
    ("provider.connect.chatgpt", "OpenCode", "Pi"),
    ("provider.connect.oauth.paste.", "OpenCode", "Pi"),
    ("rune.composer.needServer.", "OpenCode", "Pi"),
    ("rune.home.noServer.", "OpenCode", "Pi"),
    ("rune.send.disconnected", "OpenCode", "Pi"),
    ("rune.stop.unreachable", "OpenCode", "Pi"),
    ("rune.web.connect.", "OpenCode", "Pi"),
    ("settings.general.row.keepServiceRunning.", "OpenCode", "Pi"),
    ("tips.browse.", "OpenCode", "Pi"),
    ("voice.assistant", "OpenCode", "Pi"),
    // Pi keeps MCPs (`mcp.json`) and packages (`settings.json`) in its agent folder, not `opencode.json`.
    ("settings.extensions.manageConfig", "opencode.json", "~/.pi/agent"),
    // The app.
    ("", "OpenCode", "Daisy Bloom"),
];

/// `text`, message `key`, with the product named as Daisy Bloom names it.
pub fn rename_message(key: &str, text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(c) = rest.chars().next() {
        match RULES.iter().find(|(prefix, from, _)| key.starts_with(prefix) && rest.starts_with(from)) {
            Some(&(_, from, to)) => {
                out.push_str(to);
                rest = &rest[from.len()..];
            }
            None => {
                out.push(c);
                rest = &rest[c.len_utf8()..];
            }
        }
    }
    out
}
