//! Daisy Bloom: Settings › Timeline › Pi colours. On, the chat takes the theme's colours where Pi's
//! terminal colours it (`pi-coding-agent`'s `theme/dark.json`): headings `mdHeading`, inline
//! code `mdCode`, links `mdLink`, thinking `thinkingText`, and a tool call's status. Off, it
//! looks as official's does.

use std::cell::Cell;

thread_local! {
    static ON: Cell<bool> = const { Cell::new(false) };
}

/// Pushes this frame's setting before the timeline builds.
pub fn set_frame(on: bool) {
    ON.set(on);
}

/// Whether Pi colours are on this frame; memo keys that cache coloured rows include it.
pub fn on() -> bool {
    ON.get()
}
