//! Daisy Bloom without `surfaces/automations` (Cargo feature `automations` off): the bridge answers
//! `GET /api/experimental/automation` with `501` (`bridge/src/routes/declined.ts`), so the screen
//! could only ever show "unsupported". What the rest of the app reaches for stays here, inert.
//! See `bridge/docs/prune.md`.

use opencode_kernel::{Feature, KernelBuilder};
use opencode_ui::palette::Pal;
use rune::{El, Icon, Tx, el};

use crate::App;

pub static CLOCK: Icon = Icon { name: "clock", view: 16.0, body: "" };

pub fn toggle(_: &mut App, _: &mut Tx) {}

pub fn open(_: &mut App, _: &mut Tx) {}

pub fn delete_modal_open(_: &App) -> bool {
    false
}

pub mod view {
    use super::*;

    pub fn page(_: &App, _: &Pal, _: [f32; 2]) -> El {
        el()
    }
}

pub struct AutomationsFeature;

impl Feature<App> for AutomationsFeature {
    fn id(&self) -> &'static str {
        "feature.automations"
    }

    fn register(&self, _: &mut KernelBuilder<App>) {
        // Its palette slot stays in `commands/order.rs`, unused here.
        let _ = crate::commands::order::AUTOMATIONS;
    }
}
