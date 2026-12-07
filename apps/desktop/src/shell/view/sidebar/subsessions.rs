//! Daisy Bloom: subsessions in the sidebar, read as Herdr reads its panes. Under each session row
//! of the side tabs and the Recent list, its child sessions (`Session.Info.parentID`) sit
//! indented, each with its own state (working, blocked, done unseen, idle) and the worktree it
//! runs in when that is not its project's root. A fold row before them counts them, folds them
//! per parent, and while folded shows the most urgent state among them.
//!
//! Official has no equivalent: a child session opens in its root's tab (`route-sync.ts`) and no
//! list shows it. Pressing a child row does the same here (`App::open`).

use std::collections::{BTreeMap, HashSet};

use opencode_kernel::Slot;
use opencode_kit::model::Pending;
use rune_kit::shell::{TabBreak, TabOrientation};

use super::*;
use crate::session_menu::{Spot, Target};

/// A child row and a fold row along the strip.
const ROW_H: f32 = 26.0;
const FOLD_H: f32 = 22.0;
/// How far in a first-level child starts, and each level more.
const INDENT: f32 = 18.0;
const STEP: f32 = 14.0;
/// Deeper than this a family is cut off: a cycle in bad data must not loop.
const MAX_DEPTH: usize = 8;

const TITLE: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0).tracking(-0.04);
const SMALL: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0);
const LABEL: TextStyle = TextStyle::new(11.0, 400.0).lh(16.0);

/// Whether a parent shows its children.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Fold {
    #[default]
    Open,
    Folded,
}

/// Each parent's [`Fold`], by session id. A parent never toggled is open.
#[derive(Default)]
pub struct Folds(BTreeMap<String, Fold>);

impl Folds {
    pub fn get(&self, parent: &str) -> Fold {
        self.0.get(parent).copied().unwrap_or_default()
    }
}

pub enum FoldEvent<'a> {
    /// The fold row was pressed.
    Toggle(&'a str),
}

#[derive(PartialEq, Eq)]
pub enum FoldEffect {
    /// The list changed shape: lay it out again.
    Reflow,
}

pub fn step(folds: &mut Folds, event: FoldEvent) -> FoldEffect {
    match event {
        FoldEvent::Toggle(parent) => {
            let next = match folds.get(parent) {
                Fold::Open => Fold::Folded,
                Fold::Folded => Fold::Open,
            };
            folds.0.insert(parent.to_owned(), next);
            FoldEffect::Reflow
        }
    }
}

pub static FOLDS: Slot<Folds> = Slot::new();

/// The side tabs with each tab's subsessions under it. A subsession's own tab leaves the strip
/// while one of its ancestors has a tab there: it shows under that one. A tab Undo brought back
/// waits out of the strip until its page has opened (`strip_motion`), as in `tab_strip`.
pub(crate) fn side_tabs(s: &App, p: &Pal) -> El {
    let here = crate::servers::runtime::active(s);
    fn id_of<'a>(t: &'a crate::tabs::Tab, here: &opencode_kit::servers::ServerKey) -> Option<&'a str> {
        (!t.is_draft() && t.server == *here).then_some(t.id.as_str())
    }
    let tabbed: HashSet<&str> = s.tabs.iter().filter(|t| s.tab_in_strip(t)).filter_map(|t| id_of(t, here)).collect();
    let nested = |t: &crate::tabs::Tab| id_of(t, here).is_some_and(|id| s.ancestors(id).skip(1).any(|a| tabbed.contains(a)));
    let shown: Vec<usize> = (0..s.tabs.len()).filter(|&i| s.tab_in_strip(&s.tabs[i]) && !nested(&s.tabs[i])).collect();
    let breaks = breaks(s, p, shown.iter().map(|&i| id_of(&s.tabs[i], here)));
    crate::view::tab_strip::tab_strip_filtered(s, p, "tabs", TabOrientation::Vertical, None, None, &shown, crate::view::tab_strip::Sections { breaks, bare: vec![], labels: vec![] })
}

/// The breaks a side strip shows subsessions in: one after each row whose session has children.
/// `ids` are the strip's rows in order, a session on the active server or `None` (a draft, or
/// a tab of another server, whose children this window doesn't list).
pub(crate) fn breaks<'a>(s: &App, p: &Pal, ids: impl IntoIterator<Item = Option<&'a str>>) -> Vec<TabBreak> {
    ids.into_iter()
        .enumerate()
        .filter_map(|(i, id)| {
            let id = id?;
            let (body, h) = under(s, p, id)?;
            Some(TabBreak::new(format!("sub-{id}"), i + 1, body, h))
        })
        .collect()
}

/// Session `id`'s subsessions as one group, and its height; `None` when it has none.
pub(crate) fn under(s: &App, p: &Pal, id: &str) -> Option<(El, f32)> {
    let mut rows = Vec::new();
    tree(s, p, id, 1, &mut rows);
    if rows.is_empty() {
        return None;
    }
    let h = rows.iter().map(|(_, h)| h).sum();
    Some((col().key(format!("subsessions-{id}")).role("group").w_full().children(rows.into_iter().map(|(e, _)| e)), h))
}

/// `parent`'s fold row and, while open, its children, each followed by its own.
fn tree(s: &App, p: &Pal, parent: &str, depth: usize, out: &mut Vec<(El, f32)>) {
    let kids = children(s, parent);
    if kids.is_empty() || depth > MAX_DEPTH {
        return;
    }
    let fold = s.kernel.slots.get(&FOLDS).get(parent);
    out.push((fold_row(s, p, parent, &kids, depth, fold), FOLD_H));
    if fold == Fold::Folded {
        return;
    }
    for kid in kids {
        out.push((child_row(s, p, kid, depth), ROW_H));
        tree(s, p, &kid.id, depth + 1, out);
    }
}

/// `parent`'s children in the order they started.
fn children<'a>(s: &'a App, parent: &str) -> Vec<&'a SessionInfo> {
    let mut out: Vec<&SessionInfo> = s.sessions.iter().filter(|i| i.parent.as_deref() == Some(parent) && i.archived.is_none()).collect();
    out.sort_by(|a, b| a.created.cmp(&b.created).then_with(|| a.id.cmp(&b.id)));
    out
}

/// A session's own state, its descendants included but not its parent or siblings (a tab's
/// mark, [`App::tab_status`], covers the whole family): blocked while one of them waits on you,
/// else working while one runs, else done and unseen, else idle (`None`). The open one shows no
/// done mark, as the open tab doesn't.
pub(crate) fn status(s: &App, id: &str) -> Option<TabStatus> {
    let under = |sid: &str| s.ancestors(sid).any(|a| a == id);
    if s.requests.iter().any(|(sid, rid)| under(sid) && waits_on_you(s, sid, rid)) {
        return Some(TabStatus::Attention);
    }
    if s.running.iter().any(|r| under(r)) {
        return Some(TabStatus::Busy);
    }
    if *s.route == Route::here(id.to_owned()) {
        return None;
    }
    let here = crate::servers::runtime::active(s);
    let info = s.session(id).filter(|i| i.unread() || crate::session_menu::unread::manual(s, here, id))?;
    Some(if info.outcome.as_deref() == Some("failed") { TabStatus::Failed } else { TabStatus::Unread })
}

/// Whether request `id` of `session` waits on a person, as `App::family_requests` counts one.
fn waits_on_you(s: &App, session: &str, id: &str) -> bool {
    let form = match s.pending.iter().find(|p| p.id() == id) {
        Some(p) => matches!(p, Pending::Form { .. }),
        None => !id.starts_with("per"),
    };
    form || !(s.kernel.slots.get(&crate::permission::PERMISSION_SENT).busy(id) || s.auto_accepts(session))
}

/// The most urgent of `marks`: blocked, then working, then failed, then unseen.
fn most_urgent(marks: impl Iterator<Item = Option<TabStatus>>) -> Option<TabStatus> {
    let rank = |m: &TabStatus| match m {
        TabStatus::Attention => 0,
        TabStatus::Busy => 1,
        TabStatus::Failed => 2,
        TabStatus::Unread => 3,
    };
    marks.flatten().min_by_key(rank)
}

/// The worktree a session in `dir` runs in, when that is not its project's root.
pub(crate) fn place(s: &App, project: Option<&model::Project>, dir: &str) -> Option<String> {
    super::super::location::worktree_name(s, project, dir)
}

/// A state's mark in a 16 point slot: the spinner while working, a dot while blocked (warning),
/// failed (danger) or done unseen (accent), a faint dot while idle.
fn mark(p: &Pal, status: Option<TabStatus>) -> El {
    let dot = |size: f32, color: Color| el().key("dot").size(size, size).radius(size / 2.0).fill(color);
    let inner = match status {
        Some(TabStatus::Busy) => activity_ring(p).key("ring"),
        Some(TabStatus::Attention) => dot(6.0, p.warning),
        Some(TabStatus::Failed) => dot(6.0, p.danger),
        Some(TabStatus::Unread) => dot(6.0, p.bg_accent),
        None => dot(4.0, p.icon_faint),
    };
    el().key("status").size(16.0, 16.0).center().child(inner)
}

/// What a reader hears of a state (the side tabs' words for it).
fn state_word(status: Option<TabStatus>) -> Option<&'static str> {
    let w = crate::view::tab_strip::tab_words();
    Some(match status? {
        TabStatus::Busy => w.busy,
        TabStatus::Attention => w.attention,
        TabStatus::Unread => w.unread,
        TabStatus::Failed => w.failed,
    })
}

/// "3 subagents" and a chevron; a press folds or opens them. Folded, the most urgent state
/// among them shows at its end.
fn fold_row(s: &App, p: &Pal, parent: &str, kids: &[&SessionInfo], depth: usize, fold: Fold) -> El {
    let folded = fold == Fold::Folded;
    let label = opencode_i18n::plural!("session.activity.subagents", kids.len());
    let urgent = if folded { most_urgent(kids.iter().map(|k| status(s, &k.id))) } else { None };
    let a11y = match state_word(urgent) {
        Some(word) => format!("{label}, {word}"),
        None => label.clone(),
    };
    let key = parent.to_owned();
    let chevron = icon(&ic::CHEVRON_DOWN, 14.0).color(p.icon_faint).rotate(if folded { -std::f32::consts::FRAC_PI_2 } else { 0.0 }).mirror_in_rtl();
    row()
        .key(format!("fold-{parent}"))
        .role("button")
        .label(a11y)
        .expanded(!folded)
        .w_full()
        .h(FOLD_H)
        .pl(INDENT + STEP * (depth - 1) as f32)
        .pr(4.0)
        .gap(8.0)
        .center_y()
        .radius(6.0)
        .focus_inset(p)
        .hover(p.hover)
        .on_press_tx(move |s: &mut App, tx: &mut Tx| {
            if step(s.kernel.slots.get_mut(&FOLDS), FoldEvent::Toggle(&key)) == FoldEffect::Reflow {
                tx.animated();
            }
        })
        .child(el().key("chevron").size(16.0, 16.0).center().child(chevron))
        .child(text(label).key("count").font(SMALL).color(p.faint).grow(1.0).shrink().truncate())
        .children(urgent.map(|m| mark(p, Some(m)).mr(4.0)))
}

/// A child session: its state, its title, and its worktree when it runs in one. A press opens
/// it in its root's tab; a right-click opens its menu.
fn child_row(s: &App, p: &Pal, info: &SessionInfo, depth: usize) -> El {
    let here = crate::servers::runtime::active(s).clone();
    let id = info.id.clone();
    let current = !s.settings_open() && *s.route == Route::here(id.clone());
    let state = status(s, &id);
    let title = crate::tabs::tab_title(&info.title);
    let where_ = place(s, s.project_for_session(info), &info.directory);
    let a11y = [Some(title.as_str()), state_word(state), where_.as_deref()].into_iter().flatten().collect::<Vec<_>>().join(", ");
    let open = id.clone();
    let mut r = row()
        .key(format!("child-{id}"))
        .role("button")
        .label(a11y)
        .w_full()
        .h(ROW_H)
        .pl(INDENT + STEP * (depth - 1) as f32)
        .pr(8.0)
        .gap(8.0)
        .center_y()
        .radius(6.0)
        .focus_inset(p)
        .hover(if current { Color::TRANSPARENT } else { p.hover })
        .on_press_tx(move |s: &mut App, tx: &mut Tx| s.open(&open, tx))
        .child(mark(p, state))
        .child(text(title).key("title").font(TITLE).color(if current || state.is_some() { p.text } else { p.muted }).grow(1.0).shrink().truncate().dir(rune::Direction::Auto));
    if let Some(w) = where_ {
        r = r.child(text(w).key("place").font(LABEL).color(p.faint).shrink().truncate());
    }
    if current {
        r = r.fill(p.pressed);
    }
    crate::session_menu::on_dialog(r, Target::on(&here, &id, Spot::Row))
}
