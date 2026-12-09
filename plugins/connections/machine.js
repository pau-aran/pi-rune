// Explicit state machine for Settings › Connections: the connection list, each connection's
// action (test, sign in, remove) and the Add / Edit connection dialog.
//
// State:
//   list:    { status: "idle" }
//          | { status: "loading" | "ready", seq, data }
//          | { status: "error", seq, message, data }
//   actions: { [id]: { phase: "idle", result: null | { ok, message } }
//                  | { phase: "testing" | "signing-in" | "removing" } }   (absent = idle, no result)
//   dialog:  { phase: "closed" }
//          | { phase: "editing", form }
//          | { phase: "saving" | "saving-and-connecting", form, connect }
//   seq:     number (the latest list request; older answers are dropped)
//
//   form: { mode: "add" | "edit", originalId, platform, env, policy, authPreset, secretKeys, error }
//
// `step(state, event)` changes `state` and returns the effects for the caller to run.

const ENVS = Object.freeze(["dev", "staging", "prod"]);
const POLICIES = Object.freeze(["confirm-writes", "read-only", "full"]);

function create() {
    return { list: { status: "idle" }, actions: {}, dialog: { phase: "closed" }, seq: 0 };
}

function listData(state) {
    return state.list.status === "idle" ? null : state.list.data;
}

function actionOf(state, id) {
    return state.actions[id] || { phase: "idle", result: null };
}

function isActing(state, id) {
    return actionOf(state, id).phase !== "idle";
}

function isSaving(state) {
    return state.dialog.phase === "saving" || state.dialog.phase === "saving-and-connecting";
}

function fetchList(state, effects) {
    state.seq += 1;
    state.list = { status: "loading", seq: state.seq, data: listData(state) };
    effects.push({ type: "fetch-list", seq: state.seq });
}

// Starts a test or a sign-in on a connection that is idle.
function startAction(state, effects, id, kind) {
    if (isActing(state, id)) {
        return;
    }
    state.actions[id] = { phase: kind === "login" ? "signing-in" : "testing" };
    effects.push({ type: kind === "login" ? "run-login" : "run-test", id });
}

function onList(state, event, effects) {
    switch (event.type) {
        case "page.opened":
            if (state.list.status === "idle") {
                fetchList(state, effects);
            }
            return;
        case "refresh":
            fetchList(state, effects);
            return;
        case "list.loaded":
            if (event.seq === state.seq) {
                state.list = { status: "ready", seq: event.seq, data: event.data };
            }
            return;
        case "list.failed":
            if (event.seq === state.seq) {
                state.list = { status: "error", seq: event.seq, message: event.message, data: listData(state) };
            }
            return;
    }
}

function onAction(state, event, effects) {
    switch (event.type) {
        case "test.requested":
            startAction(state, effects, event.id, "test");
            return;
        case "login.requested":
            startAction(state, effects, event.id, "login");
            return;
        case "action.finished": {
            const verb = actionOf(state, event.id).phase === "signing-in" ? "Sign-in" : "Test";
            state.actions[event.id] = { phase: "idle", result: { ok: event.ok, message: event.message } };
            effects.push(
                event.ok
                    ? { type: "toast-success", title: `${verb} succeeded: ${event.id}`, description: event.message }
                    : { type: "toast-error", title: `${verb} failed: ${event.id}`, description: event.message }
            );
            fetchList(state, effects);
            return;
        }
        case "remove.requested":
            if (!isActing(state, event.id)) {
                effects.push({ type: "confirm-remove", id: event.id });
            }
            return;
        case "remove.confirmed":
            if (!isActing(state, event.id)) {
                state.actions[event.id] = { phase: "removing" };
                effects.push({ type: "run-remove", id: event.id });
            }
            return;
        case "remove.finished":
            if (event.ok) {
                delete state.actions[event.id];
                effects.push({ type: "toast-success", title: "Connection removed", description: event.id });
            } else {
                state.actions[event.id] = { phase: "idle", result: { ok: false, message: event.message } };
                effects.push({ type: "toast-error", title: `Could not remove ${event.id}`, description: event.message });
            }
            fetchList(state, effects);
            return;
    }
}

function onDialog(state, event, effects) {
    const d = state.dialog;
    switch (event.type) {
        case "dialog.opened":
            if (isSaving(state)) {
                return;
            }
            state.dialog = { phase: "editing", form: { ...event.form, error: null } };
            effects.push({ type: "fill-editors", fill: event.fill });
            effects.push({ type: "open-dialog" });
            return;
        case "dialog.changed":
            if (d.phase === "editing") {
                d.form = { ...d.form, [event.key]: event.value, error: null };
                if (event.fill) {
                    effects.push({ type: "fill-editors", fill: event.fill });
                }
            }
            return;
        case "dialog.invalid":
            if (d.phase === "editing") {
                d.form = { ...d.form, error: event.message };
            }
            return;
        case "dialog.saved":
            if (d.phase === "editing") {
                state.dialog = {
                    phase: event.connect ? "saving-and-connecting" : "saving",
                    form: { ...d.form, error: null },
                    connect: event.connect,
                };
                effects.push({ type: "run-save", request: event.request });
            }
            return;
        case "save.finished":
            if (!isSaving(state)) {
                fetchList(state, effects);
                return;
            }
            if (!event.ok) {
                state.dialog = { phase: "editing", form: { ...d.form, error: event.message } };
                return;
            }
            state.dialog = { phase: "closed" };
            effects.push({ type: "close-dialog" });
            effects.push({ type: "toast-success", title: "Connection saved", description: event.id });
            fetchList(state, effects);
            if (d.connect) {
                startAction(state, effects, event.id, d.connect);
            }
            return;
        case "dialog.dismissed":
            state.dialog = { phase: "closed" };
            return;
    }
}

function step(state, event) {
    const effects = [];
    onList(state, event, effects);
    onAction(state, event, effects);
    onDialog(state, event, effects);
    return effects;
}

module.exports = { ENVS, POLICIES, create, listData, actionOf, isActing, isSaving, step };
