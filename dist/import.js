/**
 * `abn import` — read a usage export from another tool and turn it into AtlasBurn events.
 *
 * Supported: Helicone, Portkey, Langfuse, LiteLLM, and any CSV/JSON/JSONL with
 * timestamp + model + token columns ("generic").
 *
 * Runs entirely on the user's machine and is CONTENT-BLIND: an event is built from an
 * allow-list of fields (time, model, token counts, cost, feature, short tags). Prompts,
 * responses, keys, IP addresses and user ids in the export are never copied into it.
 *
 * Pure functions + streaming readers, no dependencies.
 */
import * as fs from "node:fs";
export const IMPORT_SOURCES = ["helicone", "portkey", "langfuse", "litellm", "generic"];
// ── field helpers ────────────────────────────────────────────────────────────
const norm = (k) => k.toLowerCase().replace(/[^a-z0-9]/g, "");
/** First non-empty value among the names; "Request Tokens", request_tokens and requestTokens all match. */
function pick(row, ...names) {
    for (const name of names) {
        const want = norm(name);
        for (const k of Object.keys(row)) {
            if (norm(k) !== want)
                continue;
            const v = row[k];
            if (v !== undefined && v !== null && v !== "")
                return v;
        }
    }
    return undefined;
}
const str = (v) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");
function num(v) {
    if (v === undefined || v === null || v === "")
        return undefined;
    const n = typeof v === "number" ? v : Number(String(v).replace(/[$,\s]/g, ""));
    return Number.isFinite(n) && n >= 0 ? n : undefined;
}
/** Any common export timestamp → ISO UTC. Times without a zone are UTC in all four tools' exports. */
export function toIso(v) {
    if (v === undefined || v === null || v === "")
        return undefined;
    let ms;
    if (typeof v === "number" || /^\d{10}(\.\d+)?$|^\d{13}$/.test(String(v))) {
        const n = Number(v);
        ms = n < 1e11 ? n * 1000 : n;
    }
    else {
        const s = String(v).trim();
        const naive = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?$/.exec(s);
        ms = Date.parse(naive ? `${naive[1]}T${naive[2] || "00:00"}Z` : s);
    }
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
}
/** An object, or JSON text. Helicone's CSV writer doubles quotes twice, hence the second try. */
function obj(v) {
    if (v && typeof v === "object" && !Array.isArray(v))
        return v;
    if (typeof v !== "string" || !v.trim().startsWith("{"))
        return {};
    for (const text of [v, v.replace(/""/g, '"')]) {
        try {
            const o = JSON.parse(text);
            if (o && typeof o === "object" && !Array.isArray(o))
                return o;
        }
        catch { /* try the next form */ }
    }
    return {};
}
function list(v) {
    if (Array.isArray(v))
        return v.map(str).filter(Boolean);
    if (typeof v !== "string" || !v.trim())
        return [];
    try {
        const a = JSON.parse(v);
        if (Array.isArray(a))
            return a.map(str).filter(Boolean);
    }
    catch { /* plain text */ }
    return v.split(",").map((s) => s.trim()).filter(Boolean);
}
// ── personal data ────────────────────────────────────────────────────────────
const PERSONAL_KEY = /(^|[^a-z])(user|users|userid|username|email|mail|phone|customer|customerid|ip|ipaddress)([^a-z]|$)/i;
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const isPersonal = (key, value) => PERSONAL_KEY.test(key.replace(/([a-z])([A-Z])/g, "$1_$2")) || EMAIL.test(value);
// ── tags + feature ───────────────────────────────────────────────────────────
const FEATURE_KEYS = ["feature", "featureid", "featurename", "app", "appname", "application", "service", "workflow", "agent", "agentname", "usecase"];
const MAX_TAGS = 10;
function splitProps(props, featureFrom) {
    let feature = "";
    let featureKey = "";
    const wanted = featureFrom ? [norm(featureFrom)] : FEATURE_KEYS;
    for (const w of wanted) {
        const k = Object.keys(props).find((x) => norm(x) === w && str(props[x]));
        if (k && !isPersonal(k, str(props[k]))) {
            feature = str(props[k]);
            featureKey = k;
            break;
        }
    }
    const tags = {};
    let dropped = 0;
    for (const [k, v] of Object.entries(props)) {
        if (k === featureKey || /^helicone-/i.test(k))
            continue;
        if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean")
            continue;
        const key = k.trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
        const value = String(v).trim().slice(0, 100);
        if (!key || !value)
            continue;
        if (isPersonal(k, value)) {
            dropped++;
            continue;
        }
        if (Object.keys(tags).length < MAX_TAGS)
            tags[key] = value;
    }
    return { feature, tags, dropped };
}
/** ["prod", "team:search", "User-Agent: x"] → { prod: "true", team: "search" } */
function tagsToProps(tags) {
    const out = {};
    for (const t of tags) {
        if (/^user-agent/i.test(t))
            continue;
        const m = /^([A-Za-z0-9_.-]{1,40})\s*[:=]\s*(.+)$/.exec(t);
        if (m)
            out[m[1]] = m[2];
        else
            out[t] = "true";
    }
    return out;
}
const cleanFeature = (s) => (EMAIL.test(s) ? "" : s.trim().slice(0, 100));
// ── source detection ─────────────────────────────────────────────────────────
export function detectSource(row) {
    const keys = new Set(Object.keys(row).map(norm));
    const has = (...k) => k.every((x) => keys.has(x));
    if (has("responseid") && (has("requestcreatedat") || has("requestproperties")))
        return "helicone";
    if (has("aimodel") && (has("requnits") || has("requesttokens")))
        return "portkey";
    if (has("spend", "starttime") && (has("prompttokens") || has("totaltokens")))
        return "litellm";
    if (has("starttime") && (has("usagedetails") || has("costdetails") || has("totalcost") || has("inputusage")))
        return "langfuse";
    if (has("model") && (has("timestamp") || has("createdat") || has("date")))
        return "generic";
    return undefined;
}
/** Langfuse usageDetails: separate buckets per kind ("input", "input_cached_tokens", "output"…). */
function langfuseUsage(row) {
    const d = obj(pick(row, "usageDetails"));
    let input = 0, output = 0, read = 0, write = 0, found = false;
    for (const [k, raw] of Object.entries(d)) {
        const n = num(raw);
        if (n === undefined || norm(k) === "total")
            continue;
        if (/^(input|prompt|cache)/i.test(k)) {
            input += n;
            found = true;
            if (/cache/i.test(k)) {
                if (/creat|write/i.test(k))
                    write += n;
                else
                    read += n;
            }
        }
        else if (/^(output|completion)/i.test(k)) {
            output += n;
            found = true;
        }
    }
    if (found) {
        // Some integrations report "input" with the cached part already inside it.
        const total = num(d.total);
        if (total !== undefined && input + output > total) {
            const plainIn = num(d.input) ?? num(d.prompt_tokens);
            const plainOut = num(d.output) ?? num(d.completion_tokens);
            if (plainIn !== undefined && plainOut !== undefined) {
                input = plainIn;
                output = plainOut;
            }
        }
        return { input, output, cacheRead: Math.min(read, input), cacheWrite: Math.min(write, input) };
    }
    const u = obj(pick(row, "usage"));
    return {
        input: num(pick(row, "inputUsage", "promptTokens", "inputTokens") ?? pick(u, "input", "promptTokens")),
        output: num(pick(row, "outputUsage", "completionTokens", "outputTokens") ?? pick(u, "output", "completionTokens")),
    };
}
function parts(source, row) {
    switch (source) {
        case "helicone": {
            const props = obj(pick(row, "request_properties", "properties"));
            const completion = num(pick(row, "completion_tokens"));
            const reasoning = num(pick(row, "reasoning_tokens")); // counted separately by Helicone, billed as output
            return {
                id: str(pick(row, "request_id", "response_id")),
                at: pick(row, "request_created_at", "response_created_at"),
                model: str(pick(row, "model", "response_model", "request_model", "model_override")),
                input: num(pick(row, "prompt_tokens")),
                output: completion === undefined && reasoning === undefined ? undefined : (completion ?? 0) + (reasoning ?? 0),
                costUsd: num(pick(row, "cost", "costUSD")),
                props,
                runId: str(pick(props, "Helicone-Session-Id")),
            };
        }
        case "portkey": {
            const currency = str(pick(row, "cost_currency"));
            const cents = num(pick(row, "cost")); // Portkey exports cost in CENTS
            return {
                id: str(pick(row, "id")),
                at: pick(row, "created_at"),
                model: str(pick(row, "ai_model")).replace(/^@[^/]+\//, ""), // "@openai/gpt-4o" → "gpt-4o"
                input: num(pick(row, "req_units", "request_tokens")),
                output: num(pick(row, "res_units", "response_tokens")),
                costUsd: cents !== undefined && (!currency || currency.toUpperCase() === "USD") ? cents / 100 : undefined,
                props: obj(pick(row, "metadata")),
            };
        }
        case "langfuse": {
            const type = str(pick(row, "type")).toUpperCase();
            if (type && type !== "GENERATION" && type !== "EMBEDDING")
                return undefined; // spans, tools, events
            const details = obj(pick(row, "costDetails"));
            return {
                id: str(pick(row, "id")),
                at: pick(row, "startTime"),
                model: str(pick(row, "model", "providedModelName")),
                ...langfuseUsage(row),
                costUsd: num(pick(row, "totalCost", "calculatedTotalCost") ?? pick(details, "total")),
                props: { ...tagsToProps(list(pick(row, "tags", "traceTags"))), ...envProp(row) },
                fallbackFeature: str(pick(row, "traceName", "name")),
                runId: str(pick(row, "sessionId")),
            };
        }
        case "litellm": {
            const provider = str(pick(row, "custom_llm_provider"));
            const model = str(pick(row, "model"));
            return {
                id: str(pick(row, "request_id")),
                at: pick(row, "startTime"),
                model: provider && model.startsWith(`${provider}/`) ? model.slice(provider.length + 1) : model,
                input: num(pick(row, "prompt_tokens")),
                output: num(pick(row, "completion_tokens")),
                costUsd: num(pick(row, "spend")),
                props: tagsToProps(list(pick(row, "request_tags"))),
                fallbackFeature: str(pick(obj(pick(row, "metadata")), "user_api_key_team_alias")),
            };
        }
        case "generic": {
            const feature = str(pick(row, "feature", "feature_id"));
            const tags = obj(pick(row, "tags", "metadata", "properties"));
            return {
                id: str(pick(row, "id", "event_id", "request_id")),
                at: pick(row, "timestamp", "created_at", "date"),
                model: str(pick(row, "model")),
                input: num(pick(row, "input_tokens", "prompt_tokens")),
                output: num(pick(row, "output_tokens", "completion_tokens")),
                cacheRead: num(pick(row, "cache_read_tokens")),
                cacheWrite: num(pick(row, "cache_write_tokens")),
                costUsd: num(pick(row, "cost_usd", "cost")),
                props: feature ? { ...tags, feature } : tags,
                runId: str(pick(row, "run_id", "run")),
            };
        }
    }
}
function envProp(row) {
    const e = str(pick(row, "environment"));
    return e && e !== "default" ? { environment: e } : {};
}
export function mapRow(source, row, opts = {}) {
    const p = parts(source, row);
    if (!p)
        return { skip: "not-a-model-call" };
    const timestamp = toIso(p.at);
    if (!timestamp)
        return { skip: "no-timestamp" };
    if (!p.model)
        return { skip: "no-model" };
    const prompt = Math.round(p.input ?? 0);
    const completion = Math.round(p.output ?? 0);
    if (prompt + completion === 0 && !p.costUsd)
        return { skip: "no-usage" }; // failed or empty calls
    const { feature, tags, dropped } = splitProps(p.props, opts.featureFrom);
    const event = {
        backfill: true,
        timestamp,
        model: p.model.slice(0, 200),
        featureId: cleanFeature(feature) || cleanFeature(opts.featureFrom ? "" : p.fallbackFeature || "") || `imported-${source}`,
        usage: {
            prompt_tokens: prompt,
            completion_tokens: completion,
            ...(p.cacheRead ? { cache_read_input_tokens: Math.round(p.cacheRead) } : {}),
            ...(p.cacheWrite ? { cache_creation_input_tokens: Math.round(p.cacheWrite) } : {}),
        },
    };
    // A stable id makes re-running the same import safe: ingest skips ids it already has.
    if (p.id)
        event.eventId = `import:${source}:${p.id}`.slice(0, 300);
    if (p.runId && !EMAIL.test(p.runId))
        event.runId = p.runId.slice(0, 128);
    if (Object.keys(tags).length)
        event.tags = tags;
    if ((opts.cost ?? "source") === "source" && p.costUsd !== undefined)
        event.reportedCostUsd = p.costUsd;
    return { event, droppedPersonal: dropped };
}
// ── file reading (streaming, so exports with large bodies don't fill memory) ─
export async function* parseCsv(chunks) {
    let field = "", record = [], header = null;
    let quoted = false, afterQuote = false, started = false;
    const finish = () => {
        record.push(field);
        field = "";
        const r = record;
        record = [];
        if (r.length === 1 && r[0] === "")
            return null; // blank line
        if (!header) {
            header = r.map((h) => h.trim());
            return null;
        }
        return Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""]));
    };
    for await (const chunk of chunks) {
        for (const c of chunk) {
            if (!started) {
                started = true;
                if (c === "\uFEFF")
                    continue;
            }
            if (quoted) {
                if (afterQuote) {
                    afterQuote = false;
                    if (c === '"') {
                        field += '"';
                        continue;
                    } // escaped quote
                    quoted = false; // closing quote: fall through and treat c as a separator
                }
                else if (c === '"') {
                    afterQuote = true;
                    continue;
                }
                else {
                    field += c;
                    continue;
                }
            }
            if (c === '"' && field === "")
                quoted = true;
            else if (c === ",") {
                record.push(field);
                field = "";
            }
            else if (c === "\n") {
                const r = finish();
                if (r)
                    yield r;
            }
            else if (c !== "\r")
                field += c;
        }
    }
    if (field !== "" || record.length) {
        const r = finish();
        if (r)
            yield r;
    }
}
async function* lines(chunks) {
    let buf = "";
    for await (const c of chunks) {
        buf += c;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
            yield buf.slice(0, i);
            buf = buf.slice(i + 1);
        }
    }
    if (buf)
        yield buf;
}
/** Rows of a CSV, JSONL or JSON file (a JSON array, or an API page: { data: [...] }). */
export async function* readRows(file) {
    const open = () => fs.createReadStream(file, { encoding: "utf8" });
    const fd = fs.openSync(file, "r");
    const head = Buffer.alloc(4096);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    fs.closeSync(fd);
    const start = head.toString("utf8", 0, n).replace(/^\uFEFF/, "").trimStart();
    if (start.startsWith("{") && !/\.json$/i.test(file)) {
        let bad = 0;
        for await (const line of lines(open())) {
            const t = line.trim();
            if (!t)
                continue;
            let o;
            try {
                o = JSON.parse(t);
            }
            catch {
                if (++bad > 20)
                    throw new Error("This file doesn't look like JSONL (one JSON object per line).");
                continue;
            }
            if (o && typeof o === "object")
                yield o;
        }
        return;
    }
    if (start.startsWith("[") || start.startsWith("{")) {
        const doc = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
        const rows = Array.isArray(doc) ? doc : Array.isArray(doc?.data) ? doc.data : [doc];
        for (const r of rows)
            if (r && typeof r === "object")
                yield r;
        return;
    }
    yield* parseCsv(open());
}
