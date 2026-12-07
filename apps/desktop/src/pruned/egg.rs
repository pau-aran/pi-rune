//! Daisy Bloom without `features/egg` (Cargo feature `egg` off): the Easter egg comes out of the
//! OpenCode wordmark, which the daisy mark replaced on the new-session page
//! (`shell/view/daisy_mark.rs`), so it can't be found. What the page and the compositor reach for
//! stays here, inert. See `bridge/docs/prune.md`.

use opencode_kernel::{Feature, KernelBuilder, Slot};

use crate::App;

#[derive(Default)]
pub struct Egg {
    pub live: Option<()>,
}

pub(crate) static EGG: Slot<Egg> = Slot::new();

pub mod view {
    use opencode_ui::palette::Pal;
    use rune::El;

    use crate::App;

    pub fn composer_part(_: &App, part: El) -> El {
        part
    }

    pub fn composer_wrap(_: &App, wrap: El) -> El {
        wrap
    }

    pub fn front(_: &App) -> Option<El> {
        None
    }

    pub fn under(_: &App) -> [Option<El>; 2] {
        [None, None]
    }

    pub fn over(_: &App, _: &Pal) -> Vec<El> {
        Vec::new()
    }
}

pub mod gpu {
    pub fn is_mark(_: u32) -> bool {
        false
    }

    #[derive(Default)]
    pub struct EggGpu;

    impl EggGpu {
        pub fn draws_own(&self) -> bool {
            false
        }

        pub fn animating(&self) -> bool {
            false
        }

        pub fn prepare<F>(&mut self, _: &mut F) -> bool {
            false
        }

        pub fn draw<P, S, Q, D>(&mut self, _: P, _: S, _: Q, _: D) {}
    }
}

pub struct EggFeature;

impl Feature<App> for EggFeature {
    fn id(&self) -> &'static str {
        "feature.egg"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        // Its palette slot stays in `commands/order.rs`, unused here.
        let _ = crate::commands::order::EGG_PLAY;
        builder.register_slot(&EGG);
        // Kept, empty: `appearance.poll` runs after it (`kernel.rs`).
        builder.schedule(crate::tick::stage::INGEST_LOCAL, "egg.poll", |_, _, _| false);
    }
}
