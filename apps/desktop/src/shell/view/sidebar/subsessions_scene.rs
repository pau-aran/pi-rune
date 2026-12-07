//! Daisy Bloom: the `subsessions` and `subsessions-folded` scenes (`--scene NAME`, `--list-scenes`),
//! subsessions in the side tabs without a bridge. Over the fixture: "Fix flaky reconnect" (open)
//! has a working child with an idle child of its own, a child blocked on a permission in the
//! `reconnect-fix` worktree, and a done, unseen one; "Sidebar shows stale session titles" runs
//! in that worktree itself; "Migrate config loader" has two children, one working, which
//! `subsessions-folded` folds along with the first parent's; `subsessions-recent` shows them in
//! the Recent list; `subsessions-tabs` and `subsessions-top` open two of them as tabs of their own.

use opencode_kit::model::parse_session;
use serde_json::json;

use super::subsessions::{FOLDS, FoldEvent, step};
use crate::App;

const PARENT: &str = "ses_fx0001aaaaaaaaaaaaaaaaaa";
const WORKING: &str = "ses_fx0002aaaaaaaaaaaaaaaaaa";
const OTHER_PARENT: &str = "ses_fx0006aaaaaaaaaaaaaaaaaa";
const IN_WORKTREE: &str = "ses_fx0003aaaaaaaaaaaaaaaaaa";
const LUMEN: &str = "/Users/demo/code/lumen";
const WORKTREE: &str = "/Users/demo/code/worktrees/lumen/reconnect-fix";

/// (id, parent, title, directory, project, created, idle, viewed).
type Child = (&'static str, &'static str, &'static str, &'static str, &'static str, i64, Option<i64>, Option<i64>);

const CHILDREN: [Child; 5] = [
    ("ses_fxsub01aaaaaaaaaaaaaaaaa", WORKING, "Grep for reconnect callers", LUMEN, "6c756d656e000000", 1792658000000, Some(1792658100000), Some(1792658200000)),
    ("ses_fxsub02aaaaaaaaaaaaaaaaa", PARENT, "Run the reconnect tests", WORKTREE, "6c756d656e000000", 1792658300000, None, None),
    ("ses_fxsub03aaaaaaaaaaaaaaaaa", PARENT, "Summarize backoff options", LUMEN, "6c756d656e000000", 1792658400000, Some(1792659000000), None),
    ("ses_fxsub04aaaaaaaaaaaaaaaaa", OTHER_PARENT, "Map the old config keys", "/Users/demo/code/harbor", "686172626f720000", 1792656000000, Some(1792656500000), Some(1792656600000)),
    ("ses_fxsub05aaaaaaaaaaaaaaaaa", OTHER_PARENT, "Write the migration", "/Users/demo/code/harbor", "686172626f720000", 1792656700000, None, None),
];

fn scene(s: &mut App) {
    crate::open_scene(s);
    s.finish_stream();
    crate::scenes::side_tabs(s);
    for (id, parent, title, dir, project, created, idle, viewed) in CHILDREN {
        let info = json!({
            "id": id, "parentID": parent, "projectID": project, "title": title,
            "location": { "directory": dir },
            "time": { "created": created, "updated": idle.unwrap_or(created), "idle": idle, "viewed": viewed },
        });
        s.sessions.push(parse_session(&info));
    }
    if let Some(info) = s.sessions.iter_mut().find(|i| i.id == IN_WORKTREE) {
        info.directory = WORKTREE.to_owned();
    }
    s.running.insert(WORKING.to_owned());
    s.running.insert("ses_fxsub05aaaaaaaaaaaaaaaaa".to_owned());
    s.requests.insert(("ses_fxsub02aaaaaaaaaaaaaaaaa".to_owned(), "per_fxsub02".to_owned()));
}

fn folded(s: &mut App) {
    scene(s);
    for parent in [PARENT, OTHER_PARENT] {
        step(s.kernel.slots.get_mut(&FOLDS), FoldEvent::Toggle(parent));
    }
}

fn recent(s: &mut App) {
    scene(s);
    s.settings.sidebar_organize = crate::settings::Organize::Recent;
}

/// Two children opened as tabs of their own (as `Tabs:Open` with `focus = false` opens them), one
/// of them showing: in the side tabs they stay under their parent.
fn tabs(s: &mut App) {
    scene(s);
    s.open_in_background(WORKING);
    s.open_in_background("ses_fxsub02aaaaaaaaaaaaaaaaa");
    *s.route = crate::Route::here(WORKING.to_owned());
}

/// [`tabs`] in top tabs, where each child's tab shows.
fn top(s: &mut App) {
    tabs(s);
    s.settings.tab_layout = crate::layout_state::TabLayout::Horizontal;
    *s.layout = crate::layout_state::Shell::at_rest(s.settings.tab_layout);
}

rune_register::register!(crate::scenes::SCENE_LIST: crate::scenes::Scene = [
    ("subsessions", scene),
    ("subsessions-folded", folded),
    ("subsessions-recent", recent),
    ("subsessions-tabs", tabs),
    ("subsessions-top", top),
]);
