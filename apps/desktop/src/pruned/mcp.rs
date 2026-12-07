//! Daisy Bloom without `features/mcp` (Cargo feature `mcp` off). What the rest of the app reaches for
//! stays here, inert; the two overlays stay registered, empty, because other
//! overlays order themselves against them. See `bridge/docs/prune.md`.

use opencode_kernel::{Feature, KernelBuilder, OverlayRegistration, Slot};
use opencode_kit::integration::McpServer;
use rune::machine::Attempt;

use crate::App;

pub const OVERLAY_ID: &str = "dialog.mcp";
pub const SIGN_IN_OVERLAY_ID: &str = "dialog.mcp.sign_in";

#[derive(Default)]
pub struct Mcp {
    pub open: Option<()>,
}

pub(crate) static MCP: Slot<Mcp> = Slot::new();

pub mod view {
    use opencode_kit::integration::McpServer;
    use opencode_ui::palette::Pal;
    use rune::{El, el};

    use crate::App;

    pub fn trailing(_: &App, _: &Pal, _: &str, _: &McpServer) -> El {
        el()
    }
}

impl App {
    pub(crate) fn mcp_servers(&self, _: &str) -> Option<&[McpServer]> {
        None
    }

    pub(crate) fn sync_mcp(&mut self, _: &str) {}

    pub(crate) fn refresh_mcp_lists(&mut self) {}

    pub(crate) fn mcp_toggling_in(&self, _: &str) -> Vec<Attempt> {
        Vec::new()
    }
}

pub struct McpFeature;

impl Feature<App> for McpFeature {
    fn id(&self) -> &'static str {
        "feature.mcp"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        // Its palette slot and what a new session ran after a toggle stay, unused here.
        let _ = (crate::commands::order::MCP_TOGGLE, App::start_mcp_settled);
        builder.register_slot(&MCP);
        builder.register_overlay(
            OverlayRegistration::<App>::new(OVERLAY_ID)
                .with_render(crate::overlays::layer::DIALOG, |_, _| Vec::new())
                .with_key(|_, _, _| false),
        );
        builder.register_overlay(
            OverlayRegistration::<App>::new(SIGN_IN_OVERLAY_ID)
                .with_render(crate::overlays::layer::DIALOG, |_, _| Vec::new())
                .above(OVERLAY_ID),
        );
    }
}
