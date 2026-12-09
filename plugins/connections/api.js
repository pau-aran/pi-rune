// The bridge's `/api/pi/connections*` routes (bridge/docs/connections.md) over `Server.RequestAsync`,
// with each answer decoded into plain shapes the page can trust.

function isObject(v) {
    return v != null && typeof v === "object" && !Array.isArray(v);
}

function str(v) {
    return typeof v === "string" ? v : null;
}

function strings(v) {
    return Array.isArray(v) ? v.filter((item) => typeof item === "string") : [];
}

function parseField(raw) {
    return {
        name: raw.name,
        label: str(raw.label) || raw.name,
        placeholder: str(raw.placeholder) || "",
        hint: str(raw.hint),
        required: raw.required === true,
        secret: raw.secret === true,
    };
}

function parsePlatform(raw) {
    const fields = Array.isArray(raw.fields) ? raw.fields.filter((f) => isObject(f) && typeof f.name === "string") : [];
    const login = isObject(raw.login) ? { label: str(raw.login.label) || "Sign in", hint: str(raw.login.hint) } : null;
    return {
        id: raw.id,
        label: str(raw.label) || raw.id,
        dryRun: raw.dryRun === true,
        globalOnlyKeys: strings(raw.globalOnlyKeys),
        fields: fields.map(parseField),
        login,
    };
}

function parseLastTest(raw) {
    if (!isObject(raw)) {
        return null;
    }
    return {
        status: str(raw.status) || "untested",
        checkedAt: typeof raw.checkedAt === "number" ? raw.checkedAt : null,
        summary: str(raw.summary),
        error: str(raw.error),
    };
}

function parseConnection(raw) {
    return {
        id: raw.id,
        platform: str(raw.platform) || "",
        label: str(raw.label) || str(raw.platform) || raw.id,
        stage: str(raw.stage),
        env: str(raw.env) || "dev",
        policy: str(raw.policy) || "confirm-writes",
        origin: str(raw.origin) || "global",
        editable: raw.editable === true,
        policyNote: str(raw.policy_note),
        target: str(raw.target),
        config: isObject(raw.config) ? raw.config : {},
        secretKeys: strings(raw.secretKeys),
        invalid: strings(raw.invalid),
        lastTest: parseLastTest(raw.lastTest),
    };
}

function parseNamed(raw) {
    return Array.isArray(raw) ? raw.filter((item) => isObject(item) && typeof item.name === "string") : [];
}

function parseList(json) {
    const discovered = isObject(json.discovered) ? json.discovered : {};
    return {
        globalFile: str(json.globalFile),
        projectFile: str(json.projectFile),
        platforms: (Array.isArray(json.platforms) ? json.platforms : [])
            .filter((p) => isObject(p) && typeof p.id === "string")
            .map(parsePlatform),
        connections: (Array.isArray(json.connections) ? json.connections : [])
            .filter((c) => isObject(c) && typeof c.id === "string")
            .map(parseConnection),
        discovered: {
            databricksProfiles: parseNamed(discovered.databricksProfiles).map((p) => ({ name: p.name, host: str(p.host) })),
            awsProfiles: parseNamed(discovered.awsProfiles).map((p) => ({
                name: p.name,
                sso: p.sso === true,
                region: str(p.region),
            })),
            gcloudProject: str(discovered.gcloudProject),
        },
        errors: (Array.isArray(json.errors) ? json.errors : [])
            .map((e) => (typeof e === "string" ? e : isObject(e) ? str(e.message) : null))
            .filter((e) => e),
    };
}

// The bridge's message, the transport's error, or `fallback`.
function errorOf(res, fallback) {
    if (res && isObject(res.json)) {
        const message = str(res.json.message) || str(res.json.error);
        if (message) {
            return message;
        }
    }
    return (res && str(res.error)) || fallback;
}

function create(Server, directory) {
    function query() {
        const dir = directory();
        return dir ? `?directory=${Server.EncodeUri(dir)}` : "";
    }

    function path(id, tail) {
        return `/api/pi/connections/${Server.EncodeUri(id)}${tail || ""}`;
    }

    async function list() {
        const res = await Server.RequestAsync("GET", `/api/pi/connections${query()}`);
        if (res && res.ok && isObject(res.json)) {
            return { ok: true, data: parseList(res.json) };
        }
        return { ok: false, message: errorOf(res, "Could not read connections.") };
    }

    async function save(request) {
        const res =
            request.method === "POST"
                ? await Server.RequestAsync("POST", "/api/pi/connections", request.body)
                : await Server.RequestAsync("PUT", path(request.originalId), request.body);
        if (res && res.ok) {
            return { ok: true };
        }
        return { ok: false, message: errorOf(res, `Could not save ${request.id}.`) };
    }

    async function remove(id) {
        const res = await Server.RequestAsync("DELETE", path(id));
        if (res && res.ok) {
            return { ok: true };
        }
        return { ok: false, message: errorOf(res, `Could not remove ${id}.`) };
    }

    // `kind` is `test` or `login`; both answer `{ ok, data?, message?, error?, lastTest? }`.
    async function run(id, kind) {
        const res = await Server.RequestAsync("POST", path(id, `/${kind}${query()}`));
        const json = res && isObject(res.json) ? res.json : null;
        if (res && res.ok && json && json.ok === true) {
            const last = parseLastTest(json.lastTest);
            const message = str(json.message) || (last && last.summary) || (kind === "login" ? "Signed in." : "Connected.");
            return { ok: true, message };
        }
        const fallback = kind === "login" ? `Could not sign in to ${id}.` : `Could not reach ${id}.`;
        return { ok: false, message: (json && str(json.error)) || errorOf(res, fallback) };
    }

    return { list, save, remove, run };
}

module.exports = { create };
