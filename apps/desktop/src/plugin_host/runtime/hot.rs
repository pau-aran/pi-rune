//! Desktop hot-reload wrapper delegating to `opencode_plugin_runtime::hot`.

pub use opencode_plugin_runtime::hot::{Prepared, Watcher, prepare};

/// Save-to-reload watches the plugins' folders as the list holds them now (it knows them by index).
pub(super) fn watch_plugin_folders(app: &mut crate::App) {
    if crate::flag("--plugin-hot") || (cfg!(debug_assertions) && !crate::headless()) {
        let dirs = app
            .plugins
            .list
            .iter()
            .enumerate()
            .filter_map(|(i, p)| Some((i, p.origin.dir()?.to_owned())))
            .collect();
        app.plugins.watcher = Watcher::spawn(dirs, app.plugins.waker.clone());
    }
}
