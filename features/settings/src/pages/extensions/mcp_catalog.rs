//! Built-in MCP entries, shown only when the server advertises the matching integration.

use opencode_i18n::t;
use opencode_kit::integration::{Connection, Integration, McpServer, McpStatus};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::provider_mark::{CUSTOM, mcp_catalog_mark};
use opencode_ui::widgets;
use rune::{El, Tx, col, el, icon, text};
use rune::machine::{Attempt, Seq};
use rune_kit::{ButtonVariant, ControlSize};

use super::{BODY, NAME, catalog_with, extension_row};
use crate::host::SettingsHost;
use crate::jobs::{SettingsJob, SettingsRequest};

struct CatalogMcp {
    server: &'static str,
    integration: &'static str,
    name: &'static str,
    description: fn() -> &'static str,
}

const MCP_CATALOG: &[CatalogMcp] = &[
    CatalogMcp {
        server: "snowflake",
        integration: "mcp-snowflake",
        name: "Snowflake",
        description: || t!("rune.mcpCatalog.snowflake"),
    },
    CatalogMcp {
        server: "bigquery",
        integration: "mcp-bigquery",
        name: "BigQuery",
        description: || t!("rune.mcpCatalog.bigquery"),
    },
    CatalogMcp {
        server: "databricks",
        integration: "mcp-databricks",
        name: "Databricks",
        description: || t!("rune.mcpCatalog.databricks"),
    },
];

/// Whether an integration belongs to a built-in MCP, rather than a model provider.
pub fn is_mcp_catalog_integration(integration: &str) -> bool {
    MCP_CATALOG.iter().any(|entry| entry.integration == integration)
}

fn catalog_mcp(server: &McpServer) -> Option<&'static CatalogMcp> {
    MCP_CATALOG.iter().find(|entry| entry.server == server.name && server.integration.as_deref() == Some(entry.integration))
}

fn mcp_catalog_logo(entry: &CatalogMcp) -> El {
    icon(mcp_catalog_mark(entry.integration).unwrap_or(&CUSTOM), 16.0)
}

/// Keeps the brand mark in the MCP list, with the same status dot as other rows
/// (packages/app/src/settings/providers/extensions.tsx) inset in a card-colored badge.
pub(super) fn mcp_catalog_status_mark(p: &Pal, server: &McpServer, status: &str) -> Option<El> {
    let entry = catalog_mcp(server)?;
    Some(el().size(16.0, 16.0).child(mcp_catalog_logo(entry)).child(
        widgets::status_dot(p, status)
            .size(8.0, 8.0)
            .radius(4.0)
            .fill(p.layer1)
            .pin(None, None, Some(-2.0), Some(-2.0)),
    ))
}

fn mcp_integration<'a>(s: &'a dyn SettingsHost, entry: &CatalogMcp) -> Option<&'a Integration> {
    // The bridge lists the same connection details here as in GET /api/integration/{id}.
    s.integrations(None)?.iter().find(|i| i.id == entry.integration)
}

/// Membership follows the stored credential, not whether the server currently needs auth.
pub(super) fn in_mcp_catalog(s: &dyn SettingsHost, server: &McpServer) -> bool {
    catalog_mcp(server)
        .and_then(|entry| mcp_integration(s, entry))
        .is_some_and(|i| !i.connections.iter().any(|c| c.credential))
}

/// The credential in a regular list row, even if disabled or expired.
pub(super) fn mcp_catalog_credential<'a>(s: &'a dyn SettingsHost, server: &McpServer) -> Option<&'a Connection> {
    mcp_integration(s, catalog_mcp(server)?)?.connections.iter().find(|c| c.credential)
}

/// Shows the service name and account or workspace for a connected catalog MCP.
pub(super) fn mcp_connection_name(s: &dyn SettingsHost, p: &Pal, server: &McpServer) -> Option<El> {
    let entry = catalog_mcp(server)?;
    let label = mcp_catalog_credential(s, server).map(|c| c.label.as_str());
    Some(
        col().min_w(0.0).shrink().gap(2.0)
            .child(text(entry.name).font(NAME).color(if server.status == McpStatus::Disabled { p.muted } else { p.text }).truncate())
            .children(label.filter(|label| server.status == McpStatus::Connected && !label.is_empty()).map(|label| {
                let description = t!("rune.mcpCatalog.connectedTo", label = label);
                text(description.clone()).font(BODY).color(p.muted).truncate().help_when_truncated(description).help_above()
            })),
    )
}

/// A pending credential deletion and its reply fence.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpDisconnectTarget {
    pub credential: String,
    attempt: Attempt,
}

#[derive(Default)]
enum McpDisconnectState {
    #[default]
    Idle,
    Removing(McpDisconnectTarget),
}

#[derive(Default)]
pub(super) struct McpDisconnect {
    state: McpDisconnectState,
    issued: Seq,
}

pub(super) enum McpDisconnectEvent {
    Requested(String),
    Settled(McpDisconnectTarget, Result<(), String>),
    ServerChanged,
}

pub(super) enum McpDisconnectEffect {
    Remove(McpDisconnectTarget),
    Refresh,
    Failed(String),
}

impl McpDisconnect {
    pub(super) fn step(&mut self, event: McpDisconnectEvent) -> Option<McpDisconnectEffect> {
        match (&self.state, event) {
            (McpDisconnectState::Idle, McpDisconnectEvent::Requested(credential)) => {
                let target = McpDisconnectTarget { credential, attempt: self.issued.next() };
                self.state = McpDisconnectState::Removing(target.clone());
                Some(McpDisconnectEffect::Remove(target))
            }
            (McpDisconnectState::Removing(active), McpDisconnectEvent::Settled(target, result)) if *active == target => {
                self.state = McpDisconnectState::Idle;
                Some(match result {
                    Ok(()) => McpDisconnectEffect::Refresh,
                    Err(error) => McpDisconnectEffect::Failed(error),
                })
            }
            (_, McpDisconnectEvent::ServerChanged) => {
                self.state = McpDisconnectState::Idle;
                None
            }
            _ => None,
        }
    }
}

/// Runs a catalog credential removal or refreshes the list on completion.
pub(super) fn dispatch_mcp_disconnect(s: &mut dyn SettingsHost, event: McpDisconnectEvent, tx: &mut Tx) {
    match s.settings_pages_mut().extensions.mcp_disconnect.step(event) {
        Some(McpDisconnectEffect::Remove(target)) => {
            s.spawn_job(SettingsJob::ActiveServer(SettingsRequest::DisconnectMcp { target }));
        }
        Some(McpDisconnectEffect::Refresh) => {
            let dir = s.settings_pages().extensions.active_dir.clone();
            s.sync_catalogs(None);
            s.sync_mcp("");
            if let Some(dir) = dir.filter(|d| !d.is_empty()) {
                s.sync_mcp(&dir);
            }
        }
        Some(McpDisconnectEffect::Failed(error)) => s.toast_fail(t!("common.requestFailed").into(), error),
        None => return,
    }
    tx.instant();
}

/// The quiet credential removal action beside the MCP switch, like the official MCP status actions.
pub(super) fn mcp_disconnect_button<H: SettingsHost + 'static>(s: &H, p: &Pal, server: &McpServer) -> Option<El> {
    let credential = mcp_catalog_credential(s, server)?.id.clone();
    let disabled = !s.can_write() || matches!(s.settings_pages().extensions.mcp_disconnect.state, McpDisconnectState::Removing(_));
    Some(widgets::button(t!("common.disconnect"), ButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .disabled(disabled)
        .on_press(move |s: &mut H, tx: &mut Tx| {
            if s.can_write() {
                dispatch_mcp_disconnect(s, McpDisconnectEvent::Requested(credential.clone()), tx);
            }
        })
        .build(&kit(p))
        .key(format!("settings-mcp-catalog-disconnect-{}", server.name)))
}

/// Uses the list card and row rhythm from packages/app/src/settings/providers/extensions.tsx.
pub(super) fn mcp_catalog_section<H: SettingsHost + 'static>(s: &H, p: &Pal, list: &[McpServer]) -> Option<El> {
    let entries: Vec<_> = MCP_CATALOG.iter().filter(|entry| list.iter().any(|m| {
        m.name == entry.server && in_mcp_catalog(s, m)
    })).collect();
    if entries.is_empty() {
        return None;
    }
    let rows = entries.iter().copied().enumerate().map(|(index, entry)| {
        let active = s.mcp_catalog_connect_active(entry.integration);
        let error = s.settings_pages().extensions.mcp_connect_errors.get(entry.integration);
        let label = match (active, error) {
            (true, _) => t!("rune.mcpCatalog.connecting"),
            (false, Some(_)) => t!("common.retry"),
            (false, None) => t!("common.connect"),
        };
        let connect = widgets::button(label, ButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .disabled(active || !s.can_write())
            .on_press(move |s: &mut H, tx: &mut Tx| {
                s.settings_pages_mut().extensions.mcp_connect_errors.remove(entry.integration);
                s.open_mcp_catalog_connect(entry.integration, tx);
            })
            .build(&kit(p))
            .busy(active)
            .key(format!("settings-mcp-catalog-connect-{}", entry.server));
        let logo = mcp_catalog_logo(entry);
        // Keep the mark beside the service, not the extra paragraph of error text.
        let logo = if error.is_some() { logo.self_start().mt(11.0) } else { logo };
        extension_row(
            p,
            format!("settings-mcp-catalog-{}", entry.server),
            logo,
            col().min_w(0.0).shrink().gap(2.0)
                .child(text(entry.name).font(NAME).color(p.text).truncate())
                .child(text((entry.description)()).font(BODY).color(p.muted).truncate())
                .children(error.map(|error| text(error.clone()).role("alert").font(BODY).color(p.danger).wrap())),
            None,
            Some(connect),
            index + 1 == entries.len(),
        )
    }).collect();
    Some(super::super::section(
        p,
        "settings-mcp-catalog",
        Some(t!("rune.mcpCatalog.title")),
        col().w_full().gap(12.0)
            .child(text(t!("rune.mcpCatalog.description")).font(BODY).color(p.muted).wrap())
            .child(catalog_with(p, "settings-mcp-catalog-list", rows, false)),
    ))
}
