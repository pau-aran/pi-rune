//! The fork's new-session mark: the Daisy flower (`opencode_ui::daisy_mark`) in place of Desktop's
//! wordmark (`packages/app/src/pages/new-session/view.tsx:105-113`), in the wordmark's box so it
//! sits where the wordmark sat.

use rune::{El, row};

/// The flower, 70% as tall as the wordmark's box (80% of up to 720 pt at 234:42).
/// `width`: the panel's width last frame.
pub(super) fn daisy_mark(width: f32) -> El {
    let width = if width > 0.0 { width } else { 1280.0 };
    let span = 0.8 * (width - 48.0).min(720.0);
    let box_h = (span * 42.0 / 234.0).round();
    // The flower's own colours in light and dark, as Daisy Chat shows it.
    let mark = opencode_ui::daisy_mark::daisy_mark(0.7 * box_h, opencode_ui::daisy_mark::brand()).key("daisy-mark");
    let boxed = row().key("wordmark-box").w(span).h(box_h).justify_center().center_y().child(mark);
    row().key("wordmark-row").w_full().justify_center().child(boxed)
}
