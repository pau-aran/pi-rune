//! Plugin UI: PsychoScript surfaces, host nodes, editors, panels, widgets, and settings view.

mod code_field;
mod code_node;
pub(crate) mod dnd;
pub(crate) mod editors;
pub(crate) mod inspector;
pub(crate) mod install_dialog;
pub(crate) mod nodes;
#[cfg(feature = "office")]
mod office_nodes;
pub(crate) mod panel_cache;
pub mod panels;
pub(crate) mod prompt_dialog;
pub mod slots;
pub(crate) mod split_pane;
pub(crate) mod surface;
pub mod surfaces;
pub mod titlebar_pill;
pub(crate) mod tooltip;
pub(crate) mod view;
pub(crate) mod virtual_list;

/// Drops the titlebar pill, tooltips, drags and split panes plugin `id` left behind.
pub(crate) fn clear_plugin(app: &mut crate::App, id: &str) {
    titlebar_pill::clear_plugin(app, id);
    tooltip::clear_plugin(app, id);
    dnd::clear_plugin(app, id);
    split_pane::clear_plugin(app, id);
}
