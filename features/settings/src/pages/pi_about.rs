//! Daisy Bloom's Settings › About, in place of upstream's (`about.rs`, which stays as upstream wrote
//! it so merges stay clean): the version (pressing it copies it), the licence, pi.dev's mark with
//! "Daisy Bloom" for OpenCode's wordmark, credits for what Daisy Bloom is built on, the links, the
//! description, the trademark, the typefaces and the third-party notices, in the same 560 pt
//! column. Fork-owned; English only.

use opencode_i18n::t;
use rune::{Cursor, El, Link, LinkPaint, TextStyle, Tx, col, row, text};
use opencode_ui::focus::FocusExt;
use opencode_ui::palette::Pal;

use super::about::notices;
use crate::host::SettingsHost;

/// `.settings-about-content`: 13 on 20 at 440, -0.04 tracking.
const BODY: TextStyle = TextStyle::new(13.0, 440.0).lh(20.0).tracking(-0.04);
/// "Daisy Bloom" beside the mark, as tall as the mark.
const NAME: TextStyle = TextStyle::new(24.0, 600.0).lh(32.0).tracking(-0.4);

const REPOSITORY: &str = "https://gitlabdes.hiberus.com/paran/daisy-bloom";
const PI_SITE: &str = "https://pi.dev";

/// Words that link, and where to.
type Links = &'static [(&'static str, &'static str)];

/// Each credit, and the words in it that link.
const CREDITS: [(&str, &str, Links); 3] = [
    (
        "built-on",
        "Built on OpenCode (Rune) by Anomaly, released under the MIT License",
        &[("OpenCode (Rune)", "https://github.com/anomalyco/opencode-rune")],
    ),
    ("rune", "Drawn with Rune by Anomaly, released under the MIT License", &[("Rune", "https://github.com/anomalyco/rune")]),
    ("pi", "Runs Pi by Earendil Works, released under the MIT License", &[("Pi", "https://github.com/earendil-works/pi")]),
];

fn copy_version(host: &mut dyn SettingsHost, value: &str, tx: &mut Tx) {
    tx.copy(value.to_owned());
    host.mark_copied("settings-about-version", tx);
}

/// `words` with each `(label, url)` a link, in order.
fn linked<H: SettingsHost + 'static>(p: &Pal, key: &str, words: &str, entries: &[(&str, &str)]) -> El {
    let hover = LinkPaint::new().color(p.text).underline(p.text);
    let mut el = text(words.to_owned()).key(key.to_owned()).font(BODY).color(p.faint).wrap().align(rune::Align::Center);
    let mut cursor = 0usize;
    for &(label, url) in entries {
        if let Some(rel) = words[cursor..].find(label) {
            let start = cursor + rel;
            let end = start + label.len();
            el = el.link(Link::new(start..end, url).role("link").label(label).hover(hover));
            cursor = end;
        }
    }
    el.on_link(|s: &mut H, url: &str, tx: &mut Tx| crate::open_external(s, url, tx))
}

fn version_button<H: SettingsHost + 'static>(s: &H, p: &Pal) -> El {
    let info = s.about_info();
    let version = if info.version.is_empty() { crate::build_version().to_owned() } else { info.version };
    let label = t!("settings.about.version", version = version);
    let copied = s.is_copied("settings-about-version");
    let copy = label.clone();
    row()
        .key("settings-about-version")
        .role("button")
        .label(if copied { t!("common.copied") } else { t!("ui.message.copy") })
        .help(if copied { t!("common.copied") } else { t!("ui.message.copy") })
        .help_above()
        .help_open(copied)
        .h(24.0)
        .my(-2.0)
        .px(6.0)
        .mx(-6.0)
        .radius(4.0)
        .center_y()
        .cursor(Cursor::Pointer)
        .hover_group_focus()
        .hover(p.layer2)
        .focus_default(p)
        .on_press_tx(move |s: &mut H, tx: &mut Tx| copy_version(s, &copy, tx))
        .child(text(label).font(BODY).color(p.muted).group_color(p.text))
}

pub fn view<H: SettingsHost + 'static>(s: &H, p: &Pal) -> El {
    let line = |key: &str, words: &str| text(words.to_owned()).key(key.to_owned()).font(BODY).color(p.muted).wrap().align(rune::Align::Center);
    let site = t!("settings.about.website");
    let pi_site = "pi.dev";
    let links = format!("{site}  ·  {pi_site}");
    let notices_words = t!("settings.about.notices.title");
    let notices = text(notices_words)
        .key("settings-about-notices")
        .font(BODY)
        .color(p.muted)
        .link(Link::new(0..notices_words.len(), "notices").role("button").label(notices_words).hover(LinkPaint::new().color(p.text).underline(p.text)))
        .on_link(|s: &mut H, _: &str, tx: &mut Tx| notices::open(s, tx));
    let mark = row()
        .key("settings-about-wordmark")
        .dir(rune::Direction::Ltr)
        .center_y()
        .gap(12.0)
        .child(opencode_ui::daisy_mark::daisy_mark(32.0, opencode_ui::daisy_mark::brand()))
        .child(text("Daisy Bloom").font(NAME).color(p.text));
    let credits = CREDITS.iter().fold(col().key("settings-about-credits").w_full().items_center().gap(16.0), |c, &(key, words, entries)| {
        c.child(linked::<H>(p, key, words, entries))
    });
    let content = col()
        .key("settings-about-content")
        .w_full()
        .max_w(560.0)
        .min_h(462.0)
        .pt(80.0)
        .pb(80.0)
        .gap(24.0)
        .items_center()
        .child(col().key("settings-about-intro").items_center().gap(14.0).child(version_button(s, p)).child(line("license", t!("settings.about.license"))))
        .child(mark)
        .child(credits)
        .child(linked::<H>(p, "settings-about-site", &links, &[(site, REPOSITORY), (pi_site, PI_SITE)]).dir(rune::Direction::Ltr))
        .child(
            col()
                .key("settings-about-details")
                .w_full()
                .items_center()
                .gap(16.0)
                .child(line("description", t!("settings.about.description")))
                .child(line("trademark", t!("settings.about.trademark")))
                .child(line("typeset", t!("settings.about.typeset")))
                .child(notices),
        );
    col().key("settings-about").w_full().px(24.0).items_center().child(content)
}
