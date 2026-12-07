//! Installing a plugin from a Git link (`runtime::install`): reading the link, a shallow clone made
//! with the system `git` (so the user's own SSH keys and credential helper sign in, and the app
//! never handles a password), finding the plugin in it, and the record of the link an installed
//! plugin came from, which Update clones again.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use opencode_i18n::t;
use serde::{Deserialize, Serialize};

/// The file in an installed plugin's folder that records the link it came from. A plugin doesn't
/// run from it (`sources::kept`), so it stays out of the hash the plugin is trusted by.
pub(super) const SOURCE_FILE: &str = ".rune-source";

/// A repository, the branch or tag to clone (its default branch when none) and the folder in it
/// that holds the plugin (found in the clone when none).
#[derive(Serialize, Deserialize)]
pub struct Link {
    pub url: String,
    #[serde(rename = "ref", default, skip_serializing_if = "Option::is_none")]
    reference: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub: Option<String>,
}

/// Reads what the user pasted: `https://host/owner/repo[.git]`, `git@host:owner/repo.git`,
/// `ssh://…`, `file://…`, and the folder links `https://github.com/o/r/tree/<ref>/<sub>` and
/// `https://<gitlab>/o/r/-/tree/<ref>/<sub>`, whose ref and folder are taken from the link.
pub fn parse(text: &str) -> Result<Link, String> {
    let text = text.trim();
    let invalid = || t!("rune.plugins.link.invalid").to_owned();
    if text.is_empty() || text.starts_with('-') || text.contains(char::is_whitespace) {
        return Err(invalid());
    }
    let plain = |url: &str| Link { url: url.to_owned(), reference: None, sub: None };
    if !text.contains("://") {
        let (user_host, path) = text.split_once(':').ok_or_else(invalid)?;
        let scp = user_host.contains('@') && !user_host.contains('/') && !path.is_empty();
        return if scp { Ok(plain(text)) } else { Err(invalid()) };
    }
    let mut url = url::Url::parse(text).map_err(|_| invalid())?;
    match url.scheme() {
        "ssh" | "file" => return Ok(plain(text)),
        "https" | "http" => {}
        _ => return Err(invalid()),
    }
    url.set_query(None);
    url.set_fragment(None);
    let path = url.path().trim_end_matches('/').to_owned();
    let tree = if url.host_str() == Some("github.com") { "/tree/" } else { "/-/tree/" };
    let Some((repo, rest)) = path.split_once(tree) else {
        url.set_path(&path);
        return Ok(plain(url.as_str()));
    };
    let (reference, sub) = rest.split_once('/').unwrap_or((rest, ""));
    if reference.is_empty() || reference.starts_with('-') {
        return Err(invalid());
    }
    url.set_path(repo);
    Ok(Link { url: url.into(), reference: Some(reference.to_owned()), sub: (!sub.is_empty()).then(|| sub.to_owned()) })
}

/// A clone in the temp folder. Dropping it deletes it, so it goes whatever the install's outcome.
pub struct TempClone(PathBuf);

impl Drop for TempClone {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).ok();
    }
}

/// A cloned repository and its link, whose `sub` names the plugin's folder in it.
pub struct Fetched {
    clone: TempClone,
    pub link: Link,
}

impl Fetched {
    /// The plugin's folder in the clone.
    pub fn dir(&self) -> PathBuf {
        match &self.link.sub {
            Some(sub) => self.clone.0.join(sub),
            None => self.clone.0.clone(),
        }
    }
}

/// What a clone holds: one plugin, or several to choose from (their folders).
pub enum Cloned {
    One(Fetched),
    Several(Fetched, Vec<String>),
}

/// Clones `link` into the temp folder and finds the plugin in it. Runs on a worker.
pub fn fetch(link: Link) -> Result<Cloned, String> {
    let stamp = opencode_platform::wall_ms();
    let clone = TempClone(std::env::temp_dir().join(format!("daisy-bloom-plugin-{}-{stamp}", std::process::id())));
    let mut git = Command::new("git");
    git.args(["clone", "--quiet", "--depth", "1"]);
    if let Some(reference) = &link.reference {
        git.args(["--branch", reference]);
    }
    // No prompt: a missing login fails at once instead of waiting on a terminal nobody sees.
    git.arg("--").arg(&link.url).arg(&clone.0).env("GIT_TERMINAL_PROMPT", "0");
    git.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        /// No console window for a console program.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        git.creation_flags(CREATE_NO_WINDOW);
    }
    let out = git.output().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => t!("rune.plugins.link.noGit").to_owned(),
        _ => e.to_string(),
    })?;
    if !out.status.success() {
        return Err(clone_failed(&String::from_utf8_lossy(&out.stderr)));
    }
    find(Fetched { clone, link })
}

/// Words for a failed `git clone`, from what it printed.
fn clone_failed(stderr: &str) -> String {
    let low = stderr.to_lowercase();
    let says = |words: &[&str]| words.iter().any(|w| low.contains(w));
    if says(&["authentication failed", "could not read username", "could not read password", "terminal prompts disabled", "permission denied", "host key verification failed"]) {
        return t!("rune.plugins.link.auth").to_owned();
    }
    if says(&["not found", "does not appear to be a git repository", "does not exist"]) {
        return t!("rune.plugins.link.notFound").to_owned();
    }
    let last = stderr.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or_default();
    last.trim().trim_start_matches("fatal: ").to_owned()
}

/// The plugin in the clone: in the link's folder when it names one, else at the root, else in a
/// folder one level down.
fn find(mut fetched: Fetched) -> Result<Cloned, String> {
    let root = fetched.clone.0.clone();
    let manifest = |sub: &str| root.join(sub).join("plugin.toml").is_file();
    if let Some(sub) = &fetched.link.sub {
        let inside = !sub.split('/').any(|c| c.is_empty() || c == "." || c == "..");
        return if inside && manifest(sub) { Ok(Cloned::One(fetched)) } else { Err(t!("rune.plugins.link.noManifestIn", path = sub)) };
    }
    if manifest("") {
        return Ok(Cloned::One(fetched));
    }
    let mut subs: Vec<String> = std::fs::read_dir(&root)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|name| !name.starts_with('.') && manifest(name))
        .collect();
    subs.sort();
    match subs.len() {
        0 => Err(t!("rune.plugins.link.noManifest").to_owned()),
        1 => {
            fetched.link.sub = subs.pop();
            Ok(Cloned::One(fetched))
        }
        _ => Ok(Cloned::Several(fetched, subs)),
    }
}

/// Records in installed plugin folder `dir` the link it came from.
pub fn record(dir: &Path, link: &Link) -> Result<(), String> {
    let json = serde_json::to_string_pretty(link).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(SOURCE_FILE), json).map_err(|e| e.to_string())
}

/// The link installed plugin folder `dir` came from.
pub fn recorded(dir: &Path) -> Result<Link, String> {
    let json = std::fs::read_to_string(dir.join(SOURCE_FILE)).map_err(|e| e.to_string())?;
    serde_json::from_str(&json).map_err(|e| e.to_string())
}

/// Whether installed plugin folder `dir` came from a link, so Update can clone it again.
pub fn linked(dir: &Path) -> bool {
    dir.join(SOURCE_FILE).is_file()
}
