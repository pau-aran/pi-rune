// Add / Edit connection dialog: the platform, id, env, policy, stage and the platform's own fields
// (bridge `platforms[].fields`), with secrets masked and kept on edit (`keepSecrets`) and a
// Databricks sign-in preset (browser OAuth, a CLI profile, or a personal access token).

const ui = require("@opencode/ui");
const machine = require("./machine");

// One editor per platform field, by the field's index in `platforms[].fields`.
const FIELD_SLOTS = 16;

const DATABRICKS_PRESETS = Object.freeze([
    { value: "external-browser", label: "Browser OAuth (external-browser)" },
    { value: "profile", label: "Databricks CLI profile (~/.databrickscfg)" },
    { value: "token", label: "Personal access token" },
]);

const POLICY_LABELS = Object.freeze({
    "confirm-writes": "Confirm writes",
    "read-only": "Read only",
    full: "Full access",
});

const LABEL = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, color: "text-strong" });
const HINT = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-weaker", wrap: true });
const ERROR = Object.freeze({
    size: 13,
    weight: "regular",
    lineHeight: 18,
    color: "status-danger-strong",
    role: "alert",
    wrap: true,
});

function platformOf(data, id) {
    return (data && data.platforms.find((p) => p.id === id)) || null;
}

function fieldHidden(form, field) {
    if (form.platform !== "databricks") {
        return false;
    }
    if (field.name === "auth_type") {
        return true;
    }
    if (field.name === "profile") {
        return form.authPreset !== "profile";
    }
    if (field.name === "token") {
        return form.authPreset !== "token";
    }
    return false;
}

function asText(v) {
    if (v == null) {
        return "";
    }
    return typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v);
}

// The text typed back into a config value: JSON for objects and lists, a number where one was.
function fromText(text, original) {
    if (text.startsWith("[") || text.startsWith("{")) {
        try {
            return JSON.parse(text);
        } catch (_err) {
            return text;
        }
    }
    if (typeof original === "number" && text !== "" && !Number.isNaN(Number(text))) {
        return Number(text);
    }
    return text;
}

function presetOf(config, secretKeys) {
    if (config.token || secretKeys.includes("token")) {
        return "token";
    }
    if (config.profile) {
        return "profile";
    }
    return "external-browser";
}

function uniqueId(data, base) {
    const taken = new Set(data ? data.connections.map((c) => c.id) : []);
    if (!taken.has(base)) {
        return base;
    }
    let n = 2;
    while (taken.has(`${base}-${n}`)) {
        n += 1;
    }
    return `${base}-${n}`;
}

function slug(text) {
    return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "default";
}

// Editor texts for a platform's fields from a config; secrets stay empty (the bridge never sends them).
function fillFor(platform, config, id, stage) {
    const slots = [];
    for (let i = 0; i < FIELD_SLOTS; i++) {
        const field = platform ? platform.fields[i] : null;
        slots.push(field && !field.secret ? asText(config[field.name]) : "");
    }
    return { id, stage: stage || "", slots };
}

// `dialog.opened` for a new connection, optionally prefilled (Quick Connect, a discovered profile).
function openAdd(data, platformId, preset) {
    const platform = platformOf(data, platformId);
    const config = (preset && preset.config) || {};
    const id = uniqueId(data, (preset && preset.id) || `${platformId}-dev`);
    return {
        type: "dialog.opened",
        form: {
            mode: "add",
            originalId: null,
            platform: platformId,
            env: "dev",
            policy: "confirm-writes",
            authPreset: (preset && preset.authPreset) || presetOf(config, []),
            secretKeys: [],
            config,
        },
        fill: fillFor(platform, config, id, ""),
    };
}

function openEdit(data, conn) {
    const platform = platformOf(data, conn.platform);
    return {
        type: "dialog.opened",
        form: {
            mode: "edit",
            originalId: conn.id,
            platform: conn.platform,
            env: conn.env,
            policy: conn.policy,
            authPreset: presetOf(conn.config, conn.secretKeys),
            secretKeys: conn.secretKeys,
            config: conn.config,
        },
        fill: fillFor(platform, conn.config, conn.id, conn.stage),
    };
}

function platformChanged(data, form, platformId) {
    const platform = platformOf(data, platformId);
    const id = uniqueId(data, `${platformId}-${form.env}`);
    return { type: "dialog.changed", key: "platform", value: platformId, fill: fillFor(platform, {}, id, "") };
}

function fieldConfig(form, platform, editors) {
    const config = {};
    const keepSecrets = [];
    const fieldNames = new Set(platform.fields.map((f) => f.name));
    for (const [key, value] of Object.entries(form.config)) {
        if (!fieldNames.has(key)) {
            config[key] = value;
        }
    }
    for (let i = 0; i < platform.fields.length && i < FIELD_SLOTS; i++) {
        const field = platform.fields[i];
        if (fieldHidden(form, field)) {
            continue;
        }
        const text = editors.fields[i].Text().trim();
        const kept = field.secret && text === "" && form.mode === "edit" && form.secretKeys.includes(field.name);
        if (kept) {
            keepSecrets.push(field.name);
        } else if (text !== "") {
            config[field.name] = fromText(text, form.config[field.name]);
        } else if (field.required) {
            return { error: `${field.label} is required.` };
        }
    }
    if (form.platform === "databricks") {
        delete config.auth_type;
        if (form.authPreset === "external-browser") {
            config.auth_type = "external-browser";
        } else if (form.authPreset === "profile" && !config.profile) {
            return { error: "Enter the Databricks CLI profile name." };
        } else if (form.authPreset === "token" && !config.token && !keepSecrets.includes("token")) {
            return { error: "Enter a personal access token." };
        }
    }
    return { config, keepSecrets };
}

// The save request for the dialog's form, or `{ error }` when the form is incomplete.
function buildRequest(data, form, editors) {
    const platform = platformOf(data, form.platform);
    if (!platform) {
        return { error: "Pick a platform." };
    }
    const id = editors.id.Text().trim();
    if (id === "") {
        return { error: "Enter an id for the connection." };
    }
    const built = fieldConfig(form, platform, editors);
    if (built.error) {
        return built;
    }
    const stage = editors.stage.Text().trim();
    const body = { platform: form.platform, env: form.env, policy: form.policy, config: built.config };
    if (stage !== "") {
        body.stage = stage;
    }
    if (form.mode === "add") {
        return { request: { method: "POST", id, body: { id, ...body } } };
    }
    return {
        request: { method: "PUT", id: form.originalId, originalId: form.originalId, body: { ...body, keepSecrets: built.keepSecrets } },
    };
}

function labeled(title, control, hint) {
    const children = [ui.text(title, LABEL), control];
    if (hint) {
        children.push(ui.text(hint, HINT));
    }
    return ui.col({ w: "full", gap: 6 }, children);
}

function fieldNodes(env, v, form, platform, disabled) {
    const nodes = [];
    for (let i = 0; i < platform.fields.length && i < FIELD_SLOTS; i++) {
        const field = platform.fields[i];
        if (fieldHidden(form, field)) {
            continue;
        }
        const kept = field.secret && form.mode === "edit" && form.secretKeys.includes(field.name);
        const placeholder = kept ? "•••••••• (saved; leave empty to keep)" : field.placeholder;
        const title = field.required ? `${field.label} *` : field.label;
        nodes.push(
            labeled(
                title,
                ui.field({
                    key: `connections-field-${field.name}`,
                    editor: env.editors.fields[i],
                    placeholder,
                    secure: field.secret,
                    disabled,
                    w: "full",
                    dir: "ltr",
                }),
                field.hint
            )
        );
    }
    return nodes;
}

function selectRow(v, env, form, disabled) {
    const options = (list, labels) => list.map((value) => ({ value, label: labels ? labels[value] : value }));
    const change = (key) => v.Handler((event) => env.dispatch({ type: "dialog.changed", key, value: event.value }));
    return ui.row({ w: "full", gap: 12 }, [
        ui.col({ grow: 1, shrink: true, minW: 0 }, [
            labeled(
                "Environment",
                ui.select({
                    key: "connections-env",
                    value: form.env,
                    options: options(machine.ENVS),
                    disabled,
                    w: "full",
                    onChange: change("env"),
                })
            ),
        ]),
        ui.col({ grow: 1, shrink: true, minW: 0 }, [
            labeled(
                "Policy",
                ui.select({
                    key: "connections-policy",
                    value: form.policy,
                    options: options(machine.POLICIES, POLICY_LABELS),
                    disabled,
                    w: "full",
                    onChange: change("policy"),
                })
            ),
        ]),
    ]);
}

function body(env, v, form, platform, disabled) {
    const data = env.data();
    const nodes = [
        labeled(
            "Platform",
            ui.select({
                key: "connections-platform",
                value: form.platform,
                options: data.platforms.map((p) => ({ value: p.id, label: p.label })),
                disabled: disabled || form.mode === "edit",
                w: "full",
                onChange: v.Handler((event) => env.dispatch(platformChanged(data, form, event.value))),
            })
        ),
        labeled(
            "Connection id",
            ui.field({
                key: "connections-id",
                editor: env.editors.id,
                placeholder: "databricks-dev",
                readOnly: form.mode === "edit",
                disabled,
                w: "full",
                dir: "ltr",
            }),
            form.mode === "edit" ? "The id names the connection for the agent; it cannot change." : "Letters, digits, dashes."
        ),
        selectRow(v, env, form, disabled),
        labeled(
            "Stage",
            ui.field({ key: "connections-stage", editor: env.editors.stage, placeholder: "warehouse", disabled, w: "full" }),
            "Optional: where this connection sits in your pipeline (source, warehouse, orchestration…)."
        ),
    ];
    if (form.platform === "databricks") {
        nodes.push(
            labeled(
                "Sign in with",
                ui.select({
                    key: "connections-databricks-auth",
                    value: form.authPreset,
                    options: DATABRICKS_PRESETS,
                    disabled,
                    w: "full",
                    onChange: v.Handler((event) =>
                        env.dispatch({ type: "dialog.changed", key: "authPreset", value: event.value })
                    ),
                }),
                platform.login ? platform.login.hint : null
            )
        );
    }
    return nodes.concat(fieldNodes(env, v, form, platform, disabled));
}

// The dialog's body inside the host's frame. `env`: { state, data(), editors, dispatch, close }.
function render(env, v) {
    const d = env.state.dialog;
    const data = env.data();
    if (d.phase === "closed" || !data) {
        return null;
    }
    const form = d.form;
    const platform = platformOf(data, form.platform);
    const saving = machine.isSaving(env.state);
    const save = (connect) =>
        v.Handler(() => {
            const built = buildRequest(env.data(), form, env.editors);
            if (built.error) {
                env.dispatch({ type: "dialog.invalid", message: built.error });
                return;
            }
            const kind = connect ? (platform && platform.login ? "login" : "test") : null;
            env.dispatch({ type: "dialog.saved", request: built.request, connect: kind });
        });
    const content = platform ? body(env, v, form, platform, saving) : [];
    if (form.error) {
        content.push(ui.text(form.error, ERROR, { key: "connections-dialog-error" }));
    }
    const title = form.mode === "edit" ? `Edit ${form.originalId}` : "Add connection";
    return ui.col({ key: "connections-dialog", w: "full", h: "full" }, [
        ui.dialogHeader({
            title,
            description: "Saved to your global connections.json. Secrets never leave the bridge.",
            badge: platform ? platform.label : undefined,
            closeLabel: "Close",
        }),
        ui.col({ w: "full", grow: 1, shrink: true, minH: 0, scrollY: true, px: 24, py: 8, gap: 16 }, content),
        ui.row({ w: "full", px: 24, py: 16, gap: 8, align: "center" }, [
            ui.spacer(),
            ui.button({ key: "connections-cancel", text: "Cancel", variant: "neutral", onPress: v.Handler(env.close) }),
            ui.button({
                key: "connections-save",
                text: "Save",
                variant: "neutral",
                disabled: saving,
                loading: d.phase === "saving",
                onPress: save(false),
            }),
            ui.button({
                key: "connections-save-connect",
                text: "Save & Connect",
                icon: "check",
                variant: "primary",
                disabled: saving,
                loading: d.phase === "saving-and-connecting",
                onPress: save(true),
            }),
        ]),
    ]);
}

module.exports = { FIELD_SLOTS, openAdd, openEdit, slug, render };
