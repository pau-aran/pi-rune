//! The dialogs Settings › Plugins' install and uninstall ask for (`runtime::install`): the Git link
//! field, the clone's progress, the choice between the plugins a repository holds, and the
//! confirmations, drawn as the automations delete confirmation is
//! (`surfaces/automations/delete_dialog.rs`) and with the link field as the server dialog's
//! (`workspace/servers/dialog.rs`).

use opencode_i18n::t;
use opencode_ui::palette::{Elevate as _, Pal, kit};
use opencode_ui::widgets::{BODY, DialogSize, Fit, button, dialog_window, sized_modal};
use rune::{Cx, El, TextEdit, TextStyle, Tx, col, row, spacer, text};
use rune_kit::{ButtonVariant, TextInput};

use crate::App;
use crate::plugin_host::runtime::install::{Event, INSTALL, State, dispatch};

pub const OVERLAY_ID: &str = "plugin.install";

/// The Git link field's text. Registered in `PluginHostFeature::register`.
pub(crate) static LINK: opencode_kernel::Slot<TextEdit> = opencode_kernel::Slot::new();

const DIALOG_TITLE: TextStyle = TextStyle::new(15.0, 530.0).lh(20.0).tracking(-0.13);

pub fn view(s: &App, p: &Pal, cx: &Cx<App>) -> Vec<El> {
    let k = kit(p);
    let words = |body: String| text(body).font(BODY).color(p.muted).wrap().w_full();
    let cancel = button(t!("common.cancel"), ButtonVariant::Ghost)
        .on_press(|s: &mut App, tx: &mut Tx| dispatch(s, Event::Cancel, tx))
        .build(&k)
        .key("plugin-install-cancel");
    let confirm = |label: &str| {
        button(label, ButtonVariant::Danger)
            .on_press(|s: &mut App, tx: &mut Tx| dispatch(s, Event::Confirm, tx))
            .build(&k)
            .key("plugin-install-confirm")
    };
    let (title, body, footer) = match s.kernel.slots.get(&INSTALL) {
        State::ConfirmReplace(c) => {
            let body = match c.url() {
                Some(url) => t!("rune.plugins.replace.bodyLink", name = c.name, id = c.id, url = url),
                None => t!("rune.plugins.replace.body", name = c.name, id = c.id),
            };
            (t!("rune.plugins.replace.title"), vec![words(body)], vec![cancel.autofocus(), confirm(t!("rune.plugins.replace.button"))])
        }
        State::ConfirmUninstall { name, dir, .. } => (
            t!("rune.plugins.uninstall.title"),
            vec![words(t!("rune.plugins.uninstall.body", name = name, path = dir.display()))],
            vec![cancel.autofocus(), confirm(t!("rune.plugins.uninstall"))],
        ),
        State::EnteringLink { error } => {
            let submit = |s: &mut App, tx: &mut Tx| {
                let link = s.kernel.slots.get(&LINK).text.clone();
                dispatch(s, Event::Submit(link), tx);
            };
            let field = TextInput::new(s.kernel.slots.get(&LINK))
                .large()
                .width(None)
                .placeholder(t!("rune.plugins.link.placeholder").to_owned())
                .label(t!("rune.plugins.link.title").to_owned())
                .invalid(error.is_some())
                .on_edit(|s: &mut App| s.kernel.slots.get_mut(&LINK))
                .on_submit(submit)
                .build(&k)
                .key("plugin-install-link")
                .autofocus();
            let error = error.as_ref().map(|e| text(e.clone()).font(BODY).color(p.danger).wrap().w_full().role("alert"));
            let install = button(t!("rune.plugins.link.install"), ButtonVariant::Submit).on_press(submit).build(&k).key("plugin-install-confirm");
            let body = vec![words(t!("rune.plugins.link.body").to_owned()), field].into_iter().chain(error).collect();
            (t!("rune.plugins.link.title"), body, vec![cancel, install])
        }
        State::Cloning { what, .. } => {
            let busy = button(t!("rune.plugins.link.cloning"), ButtonVariant::Loading).build(&k).key("plugin-install-busy");
            (t!("rune.plugins.link.title"), vec![words(what.clone())], vec![busy])
        }
        State::Choosing(_, subs) => {
            let choices = subs.iter().map(|sub| {
                let pick = sub.clone();
                button(sub.clone(), ButtonVariant::Outline)
                    .on_press(move |s: &mut App, tx: &mut Tx| dispatch(s, Event::Choose(pick.clone()), tx))
                    .build(&k)
                    .key(format!("plugin-install-choose-{sub}"))
            });
            let body = std::iter::once(words(t!("rune.plugins.link.choose.body").to_owned())).chain(choices).collect();
            (t!("rune.plugins.link.choose.title"), body, vec![cancel.autofocus()])
        }
        _ => return Vec::new(),
    };
    let card = col()
        .key("plugin-install-card")
        .role("dialog")
        .label_static(title)
        .radius(6.0)
        .fill(p.layer1)
        .elevate(p.overlay)
        .clip_soft(0.0)
        .modal_tx(true, |s: &mut App, tx: &mut Tx| dispatch(s, Event::Cancel, tx))
        .child(
            col()
                .key("plugin-install-header")
                .w_full()
                .padding(16.0)
                .gap(4.0)
                .child(text(title).font(DIALOG_TITLE).color(p.text))
                .children(body),
        )
        .child(row().key("plugin-install-footer").w_full().padding(16.0).gap(8.0).child(spacer()).children(footer));
    sized_modal("plugin-install-dialog", p, DialogSize::Normal, Fit::Content, dialog_window(cx, *s.zoom), card)
}

/// Handles Escape while the install dialog owns focus, including during a non-cancellable clone.
pub fn key(s: &mut App, ev: &rune::KeyEvent, tx: &mut Tx) -> bool {
    if ev.key != rune::Key::Escape || !s.kernel.overlays.top().is_some_and(|top| top.id == OVERLAY_ID) {
        return false;
    }
    dismiss(s, tx);
    true
}

/// Dismisses a cancellable install dialog.
pub fn dismiss(s: &mut App, tx: &mut Tx) {
    dispatch(s, Event::Cancel, tx);
}
