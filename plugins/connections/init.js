// Settings › Connections: where Daisy Bloom's agent tools can reach (Databricks, Snowflake, BigQuery,
// Postgres, S3, dbt, Airflow, MCP), each connection's status, and one-click sign in, test, add, edit
// and remove through the bridge's `/api/pi/connections*` routes (bridge/docs/connections.md).

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const machine = require("./machine");
const api = require("./api");
const dialog = require("./dialog");

const SECTION_TITLE = Object.freeze({ size: 14, weight: "medium", lineHeight: 20, color: "text-strong" });
const ROW_TITLE = Object.freeze({
    size: 14,
    weight: "medium",
    lineHeight: 20,
    color: "text-strong",
    noWrap: true,
    truncate: true,
});
const ROW_BODY = Object.freeze({ size: 13, weight: "regular", lineHeight: 18, color: "text-weak", wrap: true });
const MUTED_SMALL = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-weaker", wrap: true });
const MONO_LINE = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, mono: true, color: "text-weak", wrap: true });
const DANGER_TEXT = Object.freeze({
    size: 13,
    weight: "regular",
    lineHeight: 18,
    color: "status-danger-strong",
    role: "alert",
    wrap: true,
});
const STATUS_TEXT = Object.freeze({ size: 12, weight: "medium", lineHeight: 16, noWrap: true });
const DOT = Object.freeze({ w: 8, h: 8, radius: 4 });
const CARD = Object.freeze({ w: "full", pad: 16, radius: 6, fill: "surface-1", border: "border-weak" });

const STATUS = Object.freeze({
    connected: { text: "Connected", color: "status-success" },
    failed: { text: "Failed", color: "status-danger" },
    invalid: { text: "Invalid", color: "status-warning" },
    untested: { text: "Not tested", color: "text-weaker" },
});

function statusOf(conn) {
    if (conn.invalid.length > 0) {
        return STATUS.invalid;
    }
    const last = conn.lastTest ? conn.lastTest.status : "untested";
    if (last === "connected" || last === "ok") {
        return STATUS.connected;
    }
    return last === "failed" || last === "error" ? STATUS.failed : STATUS.untested;
}

function ago(ms) {
    const minutes = Math.floor((Date.now() - ms) / 60000);
    if (minutes < 1) {
        return "just now";
    }
    if (minutes < 60) {
        return `${minutes} min ago`;
    }
    const hours = Math.floor(minutes / 60);
    return hours < 48 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
}

function originBadge(conn) {
    if (conn.origin === "override") {
        return "Project override";
    }
    return conn.origin === "project" || conn.origin === "project-only" ? "Project only" : null;
}

// Local profiles the bridge found that no connection uses yet, as Quick Connect presets.
function discoveredPresets(data) {
    const used = (key, value) => data.connections.some((c) => c.config[key] === value);
    const presets = [];
    for (const p of data.discovered.databricksProfiles) {
        if (!used("profile", p.name)) {
            const config = p.host ? { profile: p.name, workspace_url: p.host } : { profile: p.name };
            presets.push({
                platform: "databricks",
                title: `Databricks profile ${p.name}`,
                detail: p.host || "~/.databrickscfg",
                id: `databricks-${dialog.slug(p.name)}`,
                authPreset: "profile",
                config,
            });
        }
    }
    for (const p of data.discovered.awsProfiles) {
        if (!used("aws_profile", p.name)) {
            const config = p.region ? { aws_profile: p.name, aws_region: p.region } : { aws_profile: p.name };
            presets.push({
                platform: "s3",
                title: `AWS profile ${p.name}`,
                detail: [p.sso ? "SSO" : "~/.aws", p.region].filter((x) => x).join(" · "),
                id: `s3-${dialog.slug(p.name)}`,
                config,
            });
        }
    }
    const project = data.discovered.gcloudProject;
    if (project && !used("project_id", project)) {
        presets.push({
            platform: "bigquery",
            title: `Google Cloud project ${project}`,
            detail: "gcloud Application Default Credentials",
            id: `bigquery-${dialog.slug(project)}`,
            config: { project_id: project },
        });
    }
    return presets.filter((p) => data.platforms.some((pl) => pl.id === p.platform));
}

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Sessions = ctx.GetService("Sessions");
    const Dialog = ctx.GetService("Dialog");
    const Toast = ctx.GetService("Toast");
    const Layout = ctx.GetService("Layout");

    const editors = { id: ctx.CreateEditor(""), stage: ctx.CreateEditor(""), fields: [] };
    for (let i = 0; i < dialog.FIELD_SLOTS; i++) {
        editors.fields.push(ctx.CreateEditor(""));
    }
    const rev = ctx.CreateSignal();
    const state = machine.create();
    let opened = false;
    let dispatch = null;

    function directory() {
        const session = Sessions.Routed();
        return session ? session.directory : null;
    }
    let lastDirectory = directory();

    const bridge = api.create(Server, directory);
    const data = () => machine.listData(state);

    async function fetchList(seq) {
        const res = await bridge.list();
        dispatch(res.ok ? { type: "list.loaded", seq, data: res.data } : { type: "list.failed", seq, message: res.message });
    }

    async function runAction(id, kind) {
        const res = await bridge.run(id, kind);
        dispatch({ type: "action.finished", id, ok: res.ok, message: res.message });
    }

    async function runSave(request) {
        const res = await bridge.save(request);
        dispatch({ type: "save.finished", id: request.id, ok: res.ok, message: res.message });
    }

    async function runRemove(id) {
        const res = await bridge.remove(id);
        dispatch({ type: "remove.finished", id, ok: res.ok, message: res.message });
    }

    async function confirmRemove(id) {
        const yes = await Dialog.ConfirmAsync({
            title: `Remove ${id}?`,
            body: "It is deleted from your global connections.json. The agent can no longer use it.",
            confirmLabel: "Remove",
            destructive: true,
        });
        if (yes) {
            dispatch({ type: "remove.confirmed", id });
        }
    }

    function fillEditors(fill) {
        editors.id.SetText(fill.id);
        editors.stage.SetText(fill.stage);
        fill.slots.forEach((text, i) => editors.fields[i].SetText(text));
    }

    function runEffect(effect) {
        switch (effect.type) {
            case "fetch-list":
                task.spawn(fetchList, effect.seq);
                break;
            case "run-test":
                task.spawn(runAction, effect.id, "test");
                break;
            case "run-login":
                task.spawn(runAction, effect.id, "login");
                break;
            case "run-save":
                task.spawn(runSave, effect.request);
                break;
            case "run-remove":
                task.spawn(runRemove, effect.id);
                break;
            case "confirm-remove":
                task.spawn(confirmRemove, effect.id);
                break;
            case "fill-editors":
                fillEditors(effect.fill);
                break;
            case "open-dialog":
                Dialog.Open("edit");
                break;
            case "close-dialog":
                Dialog.Close();
                break;
            case "toast-success":
                Toast.Success(effect.title, effect.description);
                break;
            case "toast-error":
                Toast.Error(effect.title, effect.description);
                break;
        }
    }

    const queue = [];
    let draining = false;
    dispatch = (event) => {
        queue.push(event);
        if (draining) {
            return;
        }
        draining = true;
        while (queue.length > 0) {
            for (const effect of machine.step(state, queue.shift())) {
                runEffect(effect);
            }
        }
        draining = false;
        rev.Fire();
    };

    Server.OnEvent("connections.").Connect(() => {
        if (opened) {
            dispatch({ type: "refresh" });
        }
    });
    Server.Connected.Connect((connected) => {
        if (connected && opened) {
            dispatch({ type: "refresh" });
        }
    });
    Sessions.RoutedChanged.Connect(() => {
        const next = directory();
        if (next !== lastDirectory) {
            lastDirectory = next;
            if (opened) {
                dispatch({ type: "refresh" });
            }
        }
    });

    function statusChip(status) {
        return ui.row({ gap: 6, align: "center" }, [
            ui.box(DOT, { fill: status.color }),
            ui.text(status.text, STATUS_TEXT, { color: status.color }),
        ]);
    }

    function detailLines(conn, platform) {
        const lines = [];
        if (conn.target) {
            lines.push(ui.text(`Connected to ${conn.target}`, ROW_BODY));
        }
        const last = conn.lastTest;
        if (last && last.summary) {
            const when = last.checkedAt ? ` · ${ago(last.checkedAt)}` : "";
            lines.push(ui.text(`Verified: ${last.summary}${when}`, MUTED_SMALL));
        }
        if (last && last.error) {
            lines.push(ui.text(last.error, DANGER_TEXT));
        }
        if (conn.invalid.length > 0) {
            lines.push(ui.text(`Invalid: ${conn.invalid.join("; ")}`, DANGER_TEXT));
        }
        const action = machine.actionOf(state, conn.id);
        if (action.phase === "idle" && action.result && !action.result.ok && !(last && last.error === action.result.message)) {
            lines.push(ui.text(action.result.message, DANGER_TEXT));
        }
        if (conn.policyNote) {
            lines.push(ui.text(conn.policyNote, MUTED_SMALL));
        }
        if (!conn.editable) {
            lines.push(ui.text("Defined in the workspace's .daisy-bloom/connections.json; edit that file to change it.", MUTED_SMALL));
        }
        if (platform && platform.login && conn.lastTest == null) {
            lines.push(ui.text(platform.login.hint || "Sign in to use this connection.", MUTED_SMALL));
        }
        return lines;
    }

    function actionButtons(v, conn, platform, idx) {
        const action = machine.actionOf(state, conn.id);
        const busy = action.phase !== "idle";
        const buttons = [];
        if (platform && platform.login) {
            buttons.push(
                ui.button({
                    key: `connections-login-${idx}`,
                    text: platform.login.label,
                    variant: "primary",
                    size: "small",
                    disabled: busy,
                    loading: action.phase === "signing-in",
                    help: platform.login.hint || undefined,
                    onPress: v.Handler(() => dispatch({ type: "login.requested", id: conn.id })),
                })
            );
        }
        buttons.push(
            ui.button({
                key: `connections-test-${idx}`,
                text: "Test",
                variant: "neutral",
                size: "small",
                disabled: busy,
                loading: action.phase === "testing",
                onPress: v.Handler(() => dispatch({ type: "test.requested", id: conn.id })),
            })
        );
        if (conn.editable) {
            buttons.push(
                ui.button({
                    key: `connections-edit-${idx}`,
                    text: "Edit",
                    variant: "ghost",
                    size: "small",
                    disabled: busy || machine.isSaving(state),
                    onPress: v.Handler(() => dispatch(dialog.openEdit(data(), conn))),
                }),
                ui.button({
                    key: `connections-remove-${idx}`,
                    icon: "outline-trash",
                    label: `Remove ${conn.id}`,
                    variant: "ghost",
                    size: "small",
                    disabled: busy,
                    loading: action.phase === "removing",
                    onPress: v.Handler(() => dispatch({ type: "remove.requested", id: conn.id })),
                })
            );
        }
        return buttons;
    }

    function connectionRow(v, list, conn, idx) {
        const platform = list.platforms.find((p) => p.id === conn.platform) || null;
        const titleRow = [
            ui.text(conn.id, ROW_TITLE),
            ui.badge({ text: platform ? platform.label : conn.label }),
            ui.badge({ text: conn.env }),
            ui.badge({ text: conn.policy }),
        ];
        if (conn.stage) {
            titleRow.push(ui.badge({ text: conn.stage }));
        }
        const origin = originBadge(conn);
        if (origin) {
            titleRow.push(ui.badge({ text: origin }));
        }
        titleRow.push(statusChip(statusOf(conn)));
        return ui.row({ key: `connections-row-${idx}`, w: "full", py: 14, gap: 12, align: "center" }, [
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [
                ui.row({ gap: 8, align: "center", wrap: true }, titleRow),
                ...detailLines(conn, platform),
            ]),
            ui.row({ gap: 6, align: "center" }, actionButtons(v, conn, platform, idx)),
        ]);
    }

    function renderBanner(list) {
        const messages = [];
        if (state.list.status === "error") {
            messages.push(state.list.message);
        }
        if (list) {
            messages.push(...list.errors);
        }
        if (messages.length === 0) {
            return null;
        }
        return ui.col(
            { key: "connections-errors", w: "full", gap: 4, pad: 12, radius: 6, fill: "status-danger-bg", role: "alert" },
            messages.map((m, i) => ui.text(m, DANGER_TEXT, { key: `connections-error-${i + 1}` }))
        );
    }

    function renderConnections(v, list) {
        const loading = state.list.status === "loading";
        const header = ui.row({ w: "full", gap: 8, align: "center" }, [
            ui.text(`Configured connections (${list ? list.connections.length : 0})`, SECTION_TITLE),
            ui.spacer(),
            ui.button({
                key: "connections-refresh",
                text: "Refresh",
                variant: "ghost",
                size: "small",
                loading,
                onPress: v.Handler(() => dispatch({ type: "refresh" })),
            }),
        ]);
        let content;
        if (!list) {
            content = ui.row({ ...CARD, key: "connections-loading", gap: 8, align: "center" }, [
                ui.loader({ size: 16 }),
                ui.text(loading ? "Loading connections..." : "Connections are unavailable.", ROW_BODY),
            ]);
        } else if (list.connections.length === 0) {
            content = ui.col({ ...CARD, key: "connections-empty", gap: 4 }, [
                ui.text("No connections yet.", ROW_TITLE),
                ui.text("Connect a platform below; the agent then reaches it with your own sign-in.", ROW_BODY),
            ]);
        } else {
            const rows = list.connections.map((conn, i) => connectionRow(v, list, conn, i + 1));
            content = ui.settingsList({ key: "connections-list", catalog: true }, rows);
        }
        return ui.col({ key: "connections-configured-section", w: "full", gap: 8 }, [header, content]);
    }

    function catalogRow(v, key, title, detail, buttonText, onPress) {
        return ui.row({ key, w: "full", py: 12, gap: 12, align: "center" }, [
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [ui.text(title, ROW_TITLE), ui.text(detail, MUTED_SMALL)]),
            ui.button({
                key: `${key}-connect`,
                text: buttonText,
                icon: "plus",
                variant: "neutral",
                size: "small",
                disabled: machine.isSaving(state),
                onPress: v.Handler(onPress),
            }),
        ]);
    }

    function renderDiscovered(v, list) {
        const presets = discoveredPresets(list);
        if (presets.length === 0) {
            return null;
        }
        const rows = presets.map((p, i) =>
            catalogRow(v, `connections-discovered-${i + 1}`, p.title, p.detail, "Import", () =>
                dispatch(dialog.openAdd(data(), p.platform, p))
            )
        );
        return ui.col({ key: "connections-discovered-section", w: "full", gap: 8 }, [
            ui.text("Found on this machine", SECTION_TITLE),
            ui.settingsList({ key: "connections-discovered-list", catalog: true }, rows),
        ]);
    }

    function renderCatalog(v, list) {
        const rows = list.platforms.map((p, i) => {
            const notes = [p.login ? p.login.hint || "Sign in with your own account" : null, p.dryRun ? "Dry run before writes" : null];
            const detail = notes.filter((x) => x).join(" · ") || `Connect ${p.label}`;
            return catalogRow(v, `connections-catalog-${i + 1}`, p.label, detail, "Connect", () =>
                dispatch(dialog.openAdd(data(), p.id, null))
            );
        });
        return ui.col({ key: "connections-catalog-section", w: "full", gap: 8 }, [
            ui.text("Quick Connect", SECTION_TITLE),
            ui.settingsList({ key: "connections-catalog-list", catalog: true }, rows),
        ]);
    }

    function renderFiles(list) {
        const lines = [];
        if (list.globalFile) {
            lines.push(ui.text(`Global: ${list.globalFile}`, MONO_LINE));
        }
        if (list.projectFile) {
            lines.push(ui.text(`Workspace: ${list.projectFile}`, MONO_LINE));
        }
        return lines.length === 0 ? null : ui.col({ key: "connections-files", w: "full", gap: 4 }, lines);
    }

    function renderPage(v) {
        if (!opened) {
            opened = true;
            task.delay(0, () => dispatch({ type: "page.opened" }));
        }
        const list = data();
        const sections = [renderBanner(list), renderConnections(v, list)];
        if (list) {
            sections.push(renderDiscovered(v, list), renderCatalog(v, list), renderFiles(list));
        }
        return ui.col(
            { key: "connections-page", w: "full", gap: 24 },
            sections.filter((s) => s)
        );
    }

    const dialogEnv = {
        state,
        data,
        editors,
        dispatch: (event) => dispatch(event),
        close: () => {
            Dialog.Close();
            dispatch({ type: "dialog.dismissed" });
        },
    };

    ctx.AddDialog({
        id: "edit",
        title: "Connection",
        size: "large",
        render: (v) => v.Memo("connections-dialog", rev.Version(), () => dialog.render(dialogEnv, v)),
        onDismiss: () => dispatch({ type: "dialog.dismissed" }),
    });

    ctx.AddSettingsPage({
        id: "connections",
        icon: "globe",
        title: "Connections",
        description: "Where the agent can reach: sign in, test, and manage your data platform connections.",
        entries: [
            {
                id: "connections-configured-section",
                title: "Configured connections",
                description: "Status, target, sign in and test for each connection",
                keywords: "connections databricks snowflake bigquery postgres s3 dbt airflow mcp sign in test",
            },
            {
                id: "connections-catalog-section",
                title: "Quick Connect",
                description: "Add a Databricks, Snowflake, BigQuery, Postgres, S3, dbt, Airflow or MCP connection",
                keywords: "connections add connect platform warehouse",
            },
        ],
        renderActions: (v) =>
            ui.button({
                key: "connections-header-add",
                text: "Add connection",
                icon: "plus",
                variant: "neutral",
                size: "small",
                disabled: !data() || data().platforms.length === 0,
                onPress: v.Handler(() => dispatch(dialog.openAdd(data(), data().platforms[0].id, null))),
            }),
        render: (v) => v.Memo("connections-page", rev.Version(), () => renderPage(v)),
    });

    ctx.AddCommand({
        id: "open",
        title: "Open Connections",
        group: "Settings",
        run: () => Layout.OpenSettings("connections"),
    });
});
