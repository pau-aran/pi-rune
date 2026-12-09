//! Settings › Extensions › Plugins: installing a plugin from a folder or a Git link
//! ([`git_link`]) into `<data>/plugins/<id>`, and uninstalling an installed one. One explicit machine ([`State`], [`step`]); the disk work
//! runs on a worker ([`tasks::run`]) and comes back as an event; a copied plugin goes through the
//! launch path ([`boot::adopt_one`]), so it asks for trust as an installed plugin does at launch.
//!
//! ```text
//! Idle ─ Install ▶ Picking ─ Picked(folder) ▶ Checking ─ Checked(new) ▶ Copying ─ Copied ▶ Idle + Adopt
//!                         └ Picked(none) ▶ Idle      ├ Checked(installed) ▶ ConfirmReplace ─ Confirm ▶ Copying
//!                                                    └ Checked(Err) ▶ Idle + Fail       └ Cancel ▶ Idle
//! Idle ─ InstallLink ▶ EnteringLink ─ Submit(link) ▶ Cloning ─ Cloned(one) ▶ Checking
//!                                  └ Submit(bad) ▶ EnteringLink  ├ Cloned(several) ▶ Choosing ─ Choose ▶ Checking
//!                                                                └ Cloned(Err) ▶ Idle + Fail
//! Idle ─ Update ▶ Cloning (the recorded link)
//! Idle ─ Uninstall ▶ ConfirmUninstall ─ Confirm ▶ Removing ─ Removed ▶ Idle + Unload
//!                                    └ Cancel ▶ Idle
//! ```

use std::path::{Path, PathBuf};

use opencode_i18n::t;
use rune::{FileDialogOptions, Tx};

use super::boot::{self, save_record};
use super::git_link::{self, Cloned, Fetched, Link};
use super::{app_half, dormant, sources};
use crate::App;
use crate::plugin_host::ui::install_dialog;
use crate::plugin_host::{LifeEvent, Tier, drive, server_sources, tasks};

/// Registered in `PluginHostFeature::register`.
pub(crate) static INSTALL: opencode_kernel::Slot<State> = opencode_kernel::Slot::new();

/// A picked folder that reads as a plugin, and the installed folder it replaces, if any.
pub struct Candidate {
    src: PathBuf,
    pub id: String,
    pub name: String,
    replaces: Option<PathBuf>,
    /// The clone it was found in, when it came from a link.
    from: Option<Fetched>,
}

impl Candidate {
    /// The link it came from, if it did.
    pub fn url(&self) -> Option<&str> {
        self.from.as_ref().map(|f| f.link.url.as_str())
    }
}

#[derive(Default)]
pub enum State {
    #[default]
    Idle,
    /// The folder picker is open.
    Picking,
    /// The link field is open; `error` says why the last link was turned down.
    EnteringLink { error: Option<String> },
    /// `git clone` runs for the link `what`.
    Cloning { what: String, updating: Option<String> },
    /// The clone holds several plugins: the user picks one of these folders.
    Choosing(Fetched, Vec<String>),
    /// The picked folder's manifest is being read.
    Checking { updating: Option<String> },
    /// The plugin is installed already: the user says whether to replace it.
    ConfirmReplace(Candidate),
    Copying { name: String },
    ConfirmUninstall { id: String, name: String, dir: PathBuf },
    Removing { id: String, name: String },
}

pub enum Event {
    Install,
    Picked(Result<Option<PathBuf>, String>),
    InstallLink,
    Submit(String),
    Cloned(Result<Cloned, String>),
    Choose(String),
    /// Clone again the link installed plugin `name`'s folder `dir` came from.
    Update { id: String, name: String, dir: PathBuf },
    Checked(Result<Candidate, String>),
    Confirm,
    Cancel,
    Copied(Result<Box<sources::Found>, String>),
    Uninstall { id: String, name: String, dir: PathBuf },
    Removed(Result<(), String>),
}

pub enum Effect {
    Pick,
    /// Empty the link field.
    ClearLink,
    Clone(Link),
    /// Clone the link recorded in an installed plugin's folder.
    Reclone(PathBuf),
    Check(PathBuf, Option<Fetched>),
    Copy(Candidate),
    /// Take the copied plugin in, in place of the installed one with its id.
    Adopt(Box<sources::Found>),
    /// Stop plugin `id`, take it off the list and forget its record.
    Unload(String),
    Remove(PathBuf),
    Done(String),
    Fail(&'static str, String),
    OpenOverlay,
    CloseOverlay,
}

impl State {
    fn shows_dialog(&self) -> bool {
        matches!(self, Self::EnteringLink { .. } | Self::Cloning { .. } | Self::Choosing(..) | Self::ConfirmReplace(_) | Self::ConfirmUninstall { .. })
    }
}

/// Install commands wait until discovery has adopted the existing folder plugins.
pub(crate) fn plugin_folders_ready(app: &App) -> bool {
    matches!(&app.plugins.boot, boot::Boot::Started { folders: opencode_plugin_runtime::boot::Folders::Read, .. })
        && app.plugins.boot.later().iter().all(|found| found.tier == Tier::Bundled)
}

pub fn step(state: &mut State, event: Event) -> Vec<Effect> {
    use Event as E;
    use State as S;
    let install_failed = |why| Effect::Fail(t!("rune.plugins.install.failed"), why);
    let was_open = state.shows_dialog();
    let (next, mut effects) = match (std::mem::take(state), event) {
        (S::Idle, E::Install) => (S::Picking, vec![Effect::Pick]),
        (S::Idle, E::Uninstall { id, name, dir }) => (S::ConfirmUninstall { id, name, dir }, vec![]),
        (S::Picking, E::Picked(Ok(None))) => (S::Idle, vec![]),
        (S::Picking, E::Picked(Ok(Some(src)))) => (S::Checking { updating: None }, vec![Effect::Check(src, None)]),
        (S::Idle, E::InstallLink) => (S::EnteringLink { error: None }, vec![Effect::ClearLink]),
        (S::EnteringLink { .. }, E::Submit(text)) => match git_link::parse(&text) {
            Ok(link) => (S::Cloning { what: link.url.clone(), updating: None }, vec![Effect::Clone(link)]),
            Err(error) => (S::EnteringLink { error: Some(error) }, vec![]),
        },
        (S::Idle, E::Update { id, name, dir }) => (S::Cloning { what: name, updating: Some(id) }, vec![Effect::Reclone(dir)]),
        (S::Cloning { updating, .. }, E::Cloned(Ok(Cloned::One(f)))) => (S::Checking { updating }, vec![Effect::Check(f.dir(), Some(f))]),
        (S::Cloning { updating: None, .. }, E::Cloned(Ok(Cloned::Several(f, subs)))) => (S::Choosing(f, subs), vec![]),
        (S::Cloning { .. }, E::Cloned(Ok(Cloned::Several(..)))) => {
            (S::Idle, vec![install_failed("The update no longer points to a single plugin folder.".to_owned())])
        }
        (S::Choosing(mut f, subs), E::Choose(sub)) if subs.contains(&sub) => {
            f.link.sub = Some(sub);
            (S::Checking { updating: None }, vec![Effect::Check(f.dir(), Some(f))])
        }
        (S::Picking, E::Picked(Err(why))) | (S::Checking { .. }, E::Checked(Err(why))) | (S::Cloning { .. }, E::Cloned(Err(why))) => {
            (S::Idle, vec![install_failed(why)])
        }
        (S::Checking { updating: Some(expected) }, E::Checked(Ok(c))) if expected != c.id => {
            (S::Idle, vec![install_failed(format!("Plugin update changed the id from {expected:?} to {:?}.", c.id))])
        }
        (S::Checking { .. }, E::Checked(Ok(c))) if c.replaces.is_some() => (S::ConfirmReplace(c), vec![]),
        (S::Checking { .. }, E::Checked(Ok(c))) | (S::ConfirmReplace(c), E::Confirm) => (S::Copying { name: c.name.clone() }, vec![Effect::Copy(c)]),
        (S::ConfirmReplace(_) | S::ConfirmUninstall { .. } | S::EnteringLink { .. } | S::Choosing(..), E::Cancel) => (S::Idle, vec![]),
        (S::Copying { name }, E::Copied(Ok(found))) => {
            (S::Idle, vec![Effect::Adopt(found), Effect::Done(t!("rune.plugins.install.done", name = name))])
        }
        (S::Copying { .. }, E::Copied(Err(why))) => (S::Idle, vec![install_failed(why)]),
        (S::ConfirmUninstall { id, name, dir }, E::Confirm) => (S::Removing { id, name }, vec![Effect::Remove(dir)]),
        (S::Removing { id, name }, E::Removed(Ok(()))) => (S::Idle, vec![Effect::Unload(id), Effect::Done(t!("rune.plugins.uninstall.done", name = name))]),
        (S::Removing { .. }, E::Removed(Err(why))) => (S::Idle, vec![Effect::Fail(t!("rune.plugins.uninstall.failed"), why)]),
        (state, _) => (state, vec![]),
    };
    match (was_open, next.shows_dialog()) {
        (false, true) => effects.push(Effect::OpenOverlay),
        (true, false) => effects.push(Effect::CloseOverlay),
        _ => {}
    }
    *state = next;
    effects
}

/// Steps the machine with `event` and carries out what the step asks for.
pub fn dispatch(app: &mut App, event: Event, tx: &mut Tx) {
    tx.instant();
    for effect in step(app.kernel.slots.get_mut(&INSTALL), event) {
        match effect {
            Effect::Pick => {
                let options = FileDialogOptions { title: t!("rune.plugins.install.pick").to_owned(), ..Default::default() };
                tx.open_folder(options, |app: &mut App, picked, tx: &mut Tx| {
                    dispatch(app, Event::Picked(picked.map_err(|e| e.to_string())), tx);
                });
            }
            Effect::ClearLink => *app.kernel.slots.get_mut(&install_dialog::LINK) = rune::TextEdit::default(),
            Effect::Clone(link) => work(app, move || Event::Cloned(git_link::fetch(link))),
            Effect::Reclone(dir) => work(app, move || Event::Cloned(git_link::recorded(&dir).and_then(git_link::fetch))),
            Effect::Check(src, from) => {
                let loaded: Vec<_> = app.plugins.list.iter()
                    .map(|p| (p.manifest.id.clone(), p.tier, p.origin.dir().map(Path::to_owned)))
                    .collect();
                work(app, move || Event::Checked(check(&src, &loaded, from)));
            }
            Effect::Copy(c) => work(app, move || Event::Copied(copy(&c))),
            Effect::Adopt(found) => {
                if app.plugins.find(&found.manifest.id).is_some_and(|i| app.plugins.list[i].tier == Tier::User) {
                    unload(app, &found.manifest.id);
                }
                boot::adopt_one(app, *found, None, None);
                super::hot::watch_plugin_folders(app);
            }
            Effect::Unload(id) => {
                unload(app, &id);
                super::hot::watch_plugin_folders(app);
                if app.plugins.find(&id).is_none() {
                    app.plugins.trusted.remove(&id);
                    app.plugins.disabled.remove(&id);
                    save_record(app, &id, None);
                }
            }
            Effect::Remove(dir) => work(app, move || Event::Removed(std::fs::remove_dir_all(&dir).map_err(|e| e.to_string()))),
            Effect::OpenOverlay => opencode_kernel::AppOverlays::on_overlay_opened(app, install_dialog::OVERLAY_ID, tx.focused().map(str::to_owned)),
            Effect::CloseOverlay => {
                for effect in app.kernel.step_overlay(opencode_kernel::OverlayEvent::Close(install_dialog::OVERLAY_ID)) {
                    if let opencode_kernel::OverlayEffect::Dismissed { restore_focus: Some(focus), .. } = effect {
                        tx.return_focus(focus, tx.focus_visible());
                    }
                }
            }
            Effect::Done(title) => crate::status_toast::succeed(app, title, ""),
            Effect::Fail(title, why) => crate::status_toast::fail(app, title, why),
        }
    }
}

/// Runs `job` on a worker; what it returns steps the machine on this window's thread.
fn work(app: &App, job: impl FnOnce() -> Event + Send + 'static) {
    let deliver = app.deliverer();
    tasks::run(move || {
        let event = job();
        deliver(Box::new(move |app: &mut App, tx: &mut Tx| dispatch(app, event, tx)));
    });
}

/// Stops plugin `id` as its switch does, and takes it off the list.
fn unload(app: &mut App, id: &str) {
    let Some(i) = app.plugins.list.iter().position(|p| p.tier == Tier::User && p.manifest.id == id) else { return };
    if !matches!(app.plugins.list[i].life, crate::plugin_host::Life::Refused(_)) {
        dormant::forget(app, id);
        drive(app, i, LifeEvent::Disable);
        app_half::stop(id);
        server_sources::forget(id);
    }
    app.plugins.list.remove(i);
}

/// `<data>/plugins`, where installed plugins live.
fn plugins_dir() -> Result<PathBuf, String> {
    let data = crate::dirs::data().ok_or_else(|| t!("rune.plugins.install.noDataDir").to_owned())?;
    Ok(data.canonicalize().unwrap_or(data).join("plugins"))
}

/// Reads the picked folder `src` (in clone `from`, when it came from a link) as a plugin that may
/// be installed; `installed` are the installed plugins' ids and folders.
fn check(src: &Path, loaded: &[(String, Tier, Option<PathBuf>)], from: Option<Fetched>) -> Result<Candidate, String> {
    let root = plugins_dir()?;
    let src = src.canonicalize().map_err(|e| e.to_string())?;
    if root.starts_with(&src) {
        return Err(t!("rune.plugins.install.nested").to_owned());
    }
    let found = opencode_plugin_runtime::sources::read(Tier::User, &src).ok_or_else(|| t!("rune.plugins.install.noManifest").to_owned())?;
    if let Some(e) = found.error {
        return Err(e);
    }
    let id = found.manifest.id;
    if id == "opencode" || sources::builtin_ids().any(|b| b == id) {
        return Err(t!("rune.plugins.install.builtIn", id = id));
    }
    let existing = loaded.iter().find(|(i, _, _)| *i == id);
    if existing.is_some_and(|(_, tier, _)| *tier != Tier::User) {
        return Err(format!("Plugin {id:?} is already loaded from a development folder or override."));
    }
    let dest = root.join(&id);
    let replaces = existing.and_then(|(_, _, dir)| dir.clone()).or_else(|| dest.exists().then_some(dest));
    Ok(Candidate { src, id, name: found.manifest.name, replaces, from })
}

/// Copies the plugin to a staging folder, then puts it at `<data>/plugins/<id>` in place of what
/// it replaces, records the link it came from, and reads it as launch does.
fn copy(c: &Candidate) -> Result<Box<sources::Found>, String> {
    let io = |e: std::io::Error| e.to_string();
    let root = plugins_dir()?;
    let staging = root.with_file_name("plugins-installing").join(&c.id);
    let dest = c.replaces.clone().unwrap_or_else(|| root.join(&c.id));
    std::fs::remove_dir_all(&staging).ok();
    copy_dir(&c.src, &staging).map_err(io)?;
    if let Some(from) = &c.from {
        git_link::record(&staging, &from.link)?;
    }
    let mut found = opencode_plugin_runtime::sources::read(Tier::User, &staging).ok_or_else(|| t!("rune.plugins.install.noManifest").to_owned())?;
    if let Some(e) = found.error {
        return Err(e);
    }
    if found.manifest.id != c.id {
        return Err("Plugin id changed while copying the folder.".to_owned());
    }
    std::fs::create_dir_all(&root).map_err(io)?;
    swap_plugin_folder(&staging, &dest).map_err(io)?;
    let _ = staging.parent().map(std::fs::remove_dir);
    if let sources::Origin::Dir { dir, .. } = &mut found.origin {
        *dir = dest;
    }
    found.hash = Some(found.origin.content_hash());
    Ok(Box::new(found))
}

/// Moves the staged plugin into place, restoring the previous folder if the move fails.
fn swap_plugin_folder(staging: &Path, dest: &Path) -> std::io::Result<()> {
    match dest.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return std::fs::rename(staging, dest),
        Err(e) => return Err(e),
        Ok(_) => {}
    }
    let backup = staging.with_extension("previous");
    std::fs::rename(dest, &backup)?;
    if let Err(e) = std::fs::rename(staging, dest) {
        std::fs::rename(&backup, dest)?;
        return Err(e);
    }
    std::fs::remove_dir_all(&backup).ok();
    Ok(())
}

/// Copies folder `from` to `to`, without Git, dependencies, or another install's link record.
fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let name = entry.file_name();
        if name == ".git" || name == "node_modules" || name == git_link::SOURCE_FILE {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            copy_dir(&path, &to.join(&name))?;
        } else {
            std::fs::copy(&path, to.join(&name))?;
        }
    }
    Ok(())
}

/// Opens `<data>/plugins` in the system's file manager, making it first when it isn't there.
pub fn open_folder() {
    let Ok(dir) = plugins_dir() else { return };
    tasks::run(move || {
        if std::fs::create_dir_all(&dir).is_ok() {
            opencode_plugin_runtime::open_path::open_local_path(&dir);
        }
    });
}
