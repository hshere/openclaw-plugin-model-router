import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
/** Compile a wildcard session pattern (`*` = any run) into an anchored regex. */
function compileSessionPattern(pattern) {
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, (ch) => ch === "*" ? ".*" : `\\${ch}`);
    return new RegExp(`^${escaped}$`, "i");
}
/** Normalize a configured allowFrom list; returns undefined when absent/unusable. */
function normalizeAllowFrom(raw, label, onProblem) {
    if (raw === undefined || raw === null)
        return undefined;
    const report = onProblem ?? (() => { });
    const fail = (message) => {
        report(`${label}: allowFrom ${message}; the gate is ignored (category always allowed)`);
        return undefined;
    };
    if (!Array.isArray(raw) || raw.length === 0) {
        return fail("must be a non-empty array of source patterns");
    }
    const entries = [];
    for (const item of raw) {
        if (typeof item !== "string" || item.trim().length === 0) {
            return fail("every entry must be a non-empty string");
        }
        const value = item.trim();
        if (/^\d+$/.test(value)) {
            entries.push({ kind: "senderId", value });
        }
        else if (!value.includes(":") && !value.includes("*")) {
            entries.push({ kind: "channel", value: value.toLowerCase() });
        }
        else {
            entries.push({ kind: "session", pattern: compileSessionPattern(value) });
        }
    }
    return entries;
}
/** Evaluate the gate. Returns true when the turn may use the category. */
function allowFromMatches(allowFrom, ctx) {
    return allowFrom.some((entry) => {
        switch (entry.kind) {
            case "channel":
                return (ctx.channel ?? "").toLowerCase() === entry.value;
            case "senderId":
                return ctx.senderId === entry.value;
            case "session": {
                const key = ctx.sessionKey ?? "";
                return key.length > 0 && entry.pattern.test(key);
            }
        }
    });
}
/**
 * Split a configured model value into { provider?, model }.
 *
 * - "ollama/qwen3.8:27b" -> { provider: "ollama", model: "qwen3.8:27b" }
 * - "qwen3.8:27b"        -> { model: "qwen3.8:27b" } (session default provider)
 *
 * Only the FIRST slash splits: provider ids never contain "/", and model ids
 * may (e.g. some catalog paths). A value with an empty provider or model part
 * is treated as a bare model id.
 */
function splitModelRef(raw) {
    const trimmed = raw.trim();
    const slash = trimmed.indexOf("/");
    if (slash <= 0 || slash === trimmed.length - 1)
        return { model: trimmed };
    return { provider: trimmed.slice(0, slash).trim(), model: trimmed.slice(slash + 1).trim() };
}
const DEFAULT_CLASSIFIER_MODEL = "ollama/qwen3.5:2b";
const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_CATEGORY = "general";
/**
 * Resolve a configured promptText value (inline text or file:// URL) into the
 * final prompt text. Returns undefined when nothing usable is produced.
 *
 * - Inline text is used as-is (trimmed; empty values are dropped).
 * - file:// URLs are read synchronously ONCE at registration time. A missing
 *   or unreadable file is reported via onProblem and the category simply has
 *   no prompt text (fail-open).
 * - http(s) URLs are NOT supported: they would mean a network fetch, which is
 *   out of scope for initialization-time loading. They are rejected with a
 *   warning rather than silently treated as inline text.
 */
function resolvePromptText(raw, label, onProblem) {
    const trimmed = raw.trim();
    if (trimmed.length === 0)
        return undefined;
    if (/^https?:\/\//i.test(trimmed)) {
        onProblem(`${label}: promptText must be inline text or a file:// URL; http(s) URLs are not supported and were ignored (${JSON.stringify(trimmed.slice(0, 120))})`);
        return undefined;
    }
    if (trimmed.startsWith("file://")) {
        try {
            const filePath = fileURLToPath(trimmed);
            const content = readFileSync(filePath, "utf8");
            return content.trim().length > 0 ? content : undefined;
        }
        catch (err) {
            onProblem(`${label}: could not read promptText file ${JSON.stringify(trimmed)}: ${err?.message ?? err}; category will have no prompt text`);
            return undefined;
        }
    }
    return trimmed;
}
/**
 * Normalize one config.agents.<agentId> section into routing state. Returns
 * null when the section is not a usable object.
 */
function normalizeAgentSection(agentId, section, onProblem) {
    if (!section || typeof section !== "object" || Array.isArray(section))
        return null;
    const s = section;
    const rawCategories = s.categories && typeof s.categories === "object" && !Array.isArray(s.categories)
        ? s.categories
        : {};
    const rawDescriptions = s.categoryDescriptions && typeof s.categoryDescriptions === "object" && !Array.isArray(s.categoryDescriptions)
        ? s.categoryDescriptions
        : {};
    const descriptions = {};
    for (const [name, description] of Object.entries(rawDescriptions)) {
        if (typeof description !== "string")
            continue;
        const key = name.trim().toLowerCase();
        if (key)
            descriptions[key] = description;
    }
    // Normalize category keys into a lower-case map once. All routing lookups
    // (classifier prompt, parse, decisions, default fallback) go through this
    // map so "General" and "general" are the same routing target.
    const categories = {};
    for (const [name, entry] of Object.entries(rawCategories)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry))
            continue;
        const rawModel = entry.model;
        if (typeof rawModel !== "string" || rawModel.length === 0)
            continue;
        // Config keeps the familiar "provider/model" shape; split it here so the
        // host resolves the model against the right provider. An explicit
        // `provider` field wins over the ref prefix when both are present.
        const { provider: refProvider, model } = splitModelRef(rawModel);
        if (model.length === 0)
            continue;
        const toolsAllow = entry.toolsAllow;
        const explicitProvider = entry.provider;
        const provider = typeof explicitProvider === "string" && explicitProvider.trim().length > 0
            ? explicitProvider.trim()
            : refProvider;
        const rawPromptText = entry.promptText;
        const promptText = typeof rawPromptText === "string"
            ? resolvePromptText(rawPromptText, `agent "${agentId}" category "${name}"`, onProblem ?? (() => { }))
            : undefined;
        const allowFrom = normalizeAllowFrom(entry.allowFrom, `agent "${agentId}" category "${name}"`, onProblem);
        categories[name.toLowerCase()] = {
            name,
            model,
            ...(provider ? { provider } : {}),
            ...(Array.isArray(toolsAllow) && toolsAllow.every((t) => typeof t === "string")
                ? { toolsAllow }
                : {}),
            ...(promptText !== undefined ? { promptText } : {}),
            ...(allowFrom !== undefined ? { allowFrom } : {}),
        };
    }
    const rawDefault = s.defaultCategory;
    const defaultCategory = typeof rawDefault === "string" && rawDefault.trim().length > 0
        ? rawDefault.trim().toLowerCase()
        : DEFAULT_CATEGORY;
    // Per-agent fallback model in provider/model shape; split it so the host
    // resolves the model against the right provider. Overrides the global
    // fallbackModel for this agent.
    const rawFallbackModel = typeof s.fallbackModel === "string" ? s.fallbackModel.trim() : "";
    const { provider: fallbackProvider, model: fallbackModel } = splitModelRef(rawFallbackModel);
    if (rawFallbackModel && !fallbackModel) {
        onProblem?.(`agent "${agentId}": fallbackModel ${JSON.stringify(s.fallbackModel)} has no usable model part and is ignored`);
    }
    return { agentId, categories, descriptions, defaultCategory, fallbackModel, fallbackProvider };
}
/**
 * Validate the resolved plugin config at registration and return a list of
 * human-readable problems. The host already rejects shape/type errors via the
 * manifest configSchema (unknown keys, missing `model`, bad types), so this
 * focuses on SEMANTIC issues the schema cannot express, per agent:
 *   - no agent sections configured while enabled (plugin is a global no-op)
 *   - an agent section with no categories (silent per-agent no-op)
 *   - defaultCategory pointing at a category that does not exist
 *   - categoryDescriptions keys that match no configured category (ignored)
 * Keys are compared case-insensitively because the classifier output is
 * lowercased before lookup, so "Chat" and "chat" are the same routing target.
 */
function validateConfig(cfg, routingByAgent) {
    const problems = [];
    if (cfg.enabled !== false && routingByAgent.size === 0) {
        problems.push("no agent sections configured; the plugin is a no-op for every agent");
        return problems;
    }
    for (const routing of routingByAgent.values()) {
        const categoryNames = Object.keys(routing.categories);
        if (categoryNames.length === 0) {
            problems.push(`agent "${routing.agentId}": no categories configured; every turn for this agent will fall back to the default model and tool surface`);
            continue;
        }
        if (!categoryNames.some((n) => n.toLowerCase() === routing.defaultCategory.toLowerCase())) {
            problems.push(`agent "${routing.agentId}": defaultCategory "${routing.defaultCategory}" does not match any configured category (${categoryNames.join(", ")}); classification failures and unknown labels will be silently dropped`);
        }
        for (const key of Object.keys(routing.descriptions)) {
            if (!categoryNames.some((n) => n.toLowerCase() === key.toLowerCase())) {
                problems.push(`agent "${routing.agentId}": categoryDescriptions key "${key}" matches no configured category and is ignored`);
            }
        }
    }
    return problems;
}
/**
 * Build the classification prompt. We ask for a single JSON object with one
 * "category" field constrained to the valid labels, plus any operator-supplied
 * descriptions that disambiguate the categories.
 *
 * `categories` is keyed by lower-case name (the canonical routing key); each
 * entry's `name` is the original configured label shown in the prompt.
 */
function buildClassifierPrompt(prompt, categories, descriptions) {
    const names = Object.values(categories).map((c) => c.name);
    const lines = [
        "You are a routing classifier. Read the user request and choose EXACTLY ONE category.",
        'Reply with a single JSON object of the form {"category": "<label>"} and nothing else.',
        `Valid labels: ${names.join(", ")}.`,
    ];
    if (descriptions) {
        const entries = Object.entries(categories).filter(([key]) => key in descriptions);
        if (entries.length > 0) {
            lines.push("", "Category meanings:");
            for (const [key, c] of entries)
                lines.push(`- ${c.name}: ${descriptions[key]}`);
        }
    }
    lines.push("", "User request:", prompt);
    return lines.join("\n");
}
/**
 * Extract the category from classifier output. Strict JSON only: the entire
 * response must be a single JSON object whose "category" field is one of the
 * known labels. A stray code fence or surrounding prose is rejected (the
 * caller falls back to the default category) rather than scanned for a label,
 * because substring matching would let user prompt text steer routing.
 */
function parseCategory(raw, categories) {
    const cleaned = raw.trim();
    if (!cleaned.startsWith("{") || !cleaned.endsWith("}"))
        return null;
    try {
        const obj = JSON.parse(cleaned);
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            const label = obj.category;
            if (typeof label === "string") {
                // Accept the canonical lower-case key or any original configured
                // spelling (e.g. "General" when the config key is "General").
                const normalized = label.trim().toLowerCase();
                if (normalized in categories)
                    return normalized;
                for (const [key, c] of Object.entries(categories)) {
                    if (c.name.toLowerCase() === normalized)
                        return key;
                }
            }
        }
    }
    catch {
        // not valid JSON; reject
    }
    return null;
}
export default definePluginEntry({
    id: "model-router",
    name: "Model Router",
    description: "Classify each turn with a small local model and route it to the best specialist model, narrowing the tool surface per category.",
    register(api) {
        const cfg = (api.pluginConfig ?? {});
        const noopLogger = { debug: () => { }, info: () => { }, warn: () => { }, error: () => { } };
        const logger = api.logger ?? noopLogger;
        const runtime = api.runtime;
        if (!runtime) {
            logger.warn("model-router: api.runtime unavailable; plugin is a no-op");
            return;
        }
        // Resolve config once at registration. In hybrid reload mode, editing
        // plugins.entries.model-router.config replaces this instance and re-runs
        // register with the new settings, so this stays fresh.
        const enabled = cfg.enabled !== false;
        const debug = cfg.debug === true;
        const classifierModel = cfg.classifierModel ?? DEFAULT_CLASSIFIER_MODEL;
        const timeoutMs = cfg.classifierTimeoutMs ?? DEFAULT_TIMEOUT_MS;
        // fallbackModel keeps the familiar "provider/model" shape in config; split
        // it so the host resolves the model against the right provider.
        const fallbackRef = typeof cfg.fallbackModel === "string" ? cfg.fallbackModel.trim() : "";
        const { provider: globalFallbackProvider, model: fallbackModel } = splitModelRef(fallbackRef);
        if (fallbackRef && !fallbackModel) {
            logger.warn(`model-router config: fallbackModel ${JSON.stringify(cfg.fallbackModel)} has no usable model part and is ignored`);
        }
        // Resolve per-agent routing once at registration. Only agents with a
        // config section are routed; every other agent is skipped entirely.
        const agentsRaw = cfg.agents && typeof cfg.agents === "object" && !Array.isArray(cfg.agents)
            ? cfg.agents
            : {};
        const routingByAgent = new Map();
        for (const [rawId, section] of Object.entries(agentsRaw)) {
            const agentId = rawId.trim();
            if (!agentId)
                continue;
            const routing = normalizeAgentSection(agentId, section, (message) => {
                logger.warn(`model-router config: ${message}`);
            });
            if (routing)
                routingByAgent.set(agentId, routing);
        }
        // Startup validation: surface semantic config problems the host schema
        // cannot express (missing agent sections, missing categories, dangling
        // defaultCategory, orphaned descriptions) so a misconfigured plugin is
        // visible in the gateway log instead of silently no-oping or misrouting.
        const problems = validateConfig(cfg, routingByAgent);
        for (const problem of problems) {
            logger.warn(`model-router config: ${problem}`);
        }
        if (!enabled) {
            logger.info("model-router disabled; all turns use the default model");
            return;
        }
        if (routingByAgent.size === 0) {
            // Already warned above via validateConfig(); avoid a duplicate line.
            return;
        }
        logger.info(`model-router active for agents: ${[...routingByAgent.keys()].join(", ")}`);
        // Per-run cache so before_model_resolve and before_prompt_build share one
        // classification call. Keyed by agent + runId when available, else agent +
        // sessionKey. If neither is present, the turn is classified but NOT
        // cached: a shared "global" key would let unrelated turns within the TTL
        // reuse each other's classification and misroute model/tools.
        const cache = new Map();
        const CACHE_TTL_MS = 60_000;
        function contextLabel(ctx) {
            return `agent=${ctx.agentId ?? "unknown"} run=${ctx.runId ?? "unknown"} session=${ctx.sessionKey ?? "unknown"}`;
        }
        function diagnosticSnapshot(value) {
            try {
                const serialized = JSON.stringify(value, (_key, nested) => typeof nested === "string" && nested.length > 1_000
                    ? `${nested.slice(0, 1_000)}...[truncated]`
                    : nested);
                return (serialized ?? String(value)).slice(0, 4_000);
            }
            catch (err) {
                return `[unserializable: ${err?.message ?? err}]`;
            }
        }
        async function classify(prompt, ctx, routing) {
            const started = Date.now();
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            try {
                const result = await runtime.llm.complete({
                    messages: [
                        {
                            role: "user",
                            content: buildClassifierPrompt(prompt, routing.categories, routing.descriptions),
                        },
                    ],
                    systemPrompt: 'You are a precise routing classifier. Reply with exactly one JSON object {"category": "<label>"} and nothing else.',
                    model: classifierModel,
                    maxTokens: 24,
                    temperature: 0,
                    // Ask the provider transport to disable model thinking so the small
                    // output budget is used for the classification JSON itself.
                    reasoning: "off",
                    purpose: "model-router.classify",
                    signal: controller.signal,
                });
                if (debug) {
                    const resultKeys = result && typeof result === "object" ? Object.keys(result) : [];
                    logger.info(`model-router diagnostic completion-result ${contextLabel(ctx)} type=${typeof result} keys=[${resultKeys.join(", ")}] snapshot=${diagnosticSnapshot(result)}`);
                }
                const raw = (result?.text ?? "").trim();
                const parsed = parseCategory(raw, routing.categories);
                const category = parsed ?? routing.defaultCategory;
                if (debug) {
                    logger.info(`model-router diagnostic classification ${contextLabel(ctx)} elapsed=${Date.now() - started}ms raw=${JSON.stringify(raw.slice(0, 500))} parsed=${parsed ?? "none"} selected=${category} source=${parsed ? "classifier" : "default-fallback"}`);
                }
                return category;
            }
            catch (err) {
                const elapsed = Date.now() - started;
                if (controller.signal.aborted) {
                    logger.warn(`model-router classification timed out after ${elapsed}ms; using default category: ${routing.defaultCategory}`);
                }
                else {
                    logger.warn(`model-router classification failed after ${elapsed}ms; using default category: ${routing.defaultCategory}; ${err?.message ?? err}`);
                }
                return routing.defaultCategory;
            }
            finally {
                clearTimeout(timer);
            }
        }
        function cacheKey(ctx) {
            const key = ctx.runId ?? ctx.sessionKey;
            // No stable identity: refuse to share a cache slot with other turns.
            return key && key.length > 0 ? key : null;
        }
        async function resolveCategory(prompt, ctx, routing) {
            // Include the agent in the cache key: different agents can classify
            // the same prompt into different categories.
            const base = cacheKey(ctx);
            const key = base ? `${routing.agentId}:${base}` : null;
            if (key) {
                const hit = cache.get(key);
                if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
                    logger.info(`model-router diagnostic cache-hit ${contextLabel(ctx)} category=${hit.category} age=${Date.now() - hit.at}ms`);
                    return hit.category;
                }
            }
            const category = await classify(prompt, ctx, routing);
            if (key) {
                cache.set(key, { category, at: Date.now() });
                // Bound the cache.
                if (cache.size > 256) {
                    const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
                    if (oldest)
                        cache.delete(oldest[0]);
                }
            }
            return category;
        }
        function lookupRouting(ctx) {
            const agentId = ctx.agentId?.trim();
            return agentId ? (routingByAgent.get(agentId) ?? null) : null;
        }
        // Resolve the effective category for a turn: classify, then apply the
        // category's allowFrom gate. Denied turns fall to the agent's
        // defaultCategory.
        async function resolveDecision(prompt, ctx, routing) {
            const rawCategory = await resolveCategory(prompt, ctx, routing);
            let category = rawCategory;
            let decision = routing.categories[category] ?? routing.categories[routing.defaultCategory];
            if (!decision)
                return null;
            if (decision.allowFrom) {
                const allowed = allowFromMatches(decision.allowFrom, ctx);
                if (!allowed) {
                    const fallback = routing.categories[routing.defaultCategory];
                    if (fallback) {
                        logger.info(`model-router allowFrom gate ${contextLabel(ctx)} category=${category} denied -> ${fallback.name} channel=${ctx.channel ?? "none"} sender=${ctx.senderId ?? "none"} session=${ctx.sessionKey ?? "none"}`);
                        category = fallback.name.toLowerCase();
                        decision = fallback;
                    }
                    else {
                        logger.warn(`model-router allowFrom gate ${contextLabel(ctx)} category=${category} denied but defaultCategory is unusable; keeping category (fail-open)`);
                    }
                }
                else if (debug) {
                    logger.info(`model-router allowFrom gate ${contextLabel(ctx)} category=${category} allowed channel=${ctx.channel ?? "none"} sender=${ctx.senderId ?? "none"} session=${ctx.sessionKey ?? "none"}`);
                }
            }
            return { category, decision };
        }
        // 1. Route the model.
        api.on("before_model_resolve", async (event, ctx) => {
            // No config section for this agent -> the plugin does nothing here.
            const routing = lookupRouting(ctx);
            if (!routing)
                return;
            const prompt = event.prompt ?? "";
            if (!prompt)
                return;
            try {
                const resolved = await resolveDecision(prompt, ctx, routing);
                const decision = resolved?.decision;
                const category = resolved?.category ?? "unknown";
                if (!decision?.model)
                    return;
                logger.info(`model-router diagnostic route ${contextLabel(ctx)} category=${category} model=${decision.model} provider=${decision.provider ?? "default"}`);
                const result = {
                    modelOverride: decision.model,
                };
                if (decision.provider)
                    result.providerOverride = decision.provider;
                return result;
            }
            catch (err) {
                logger.warn(`model-router before_model_resolve error: ${err?.message ?? err}`);
                // Fail open: per-agent fallback model wins over the global one.
                const agentFallback = routing.fallbackModel;
                if (agentFallback) {
                    return routing.fallbackProvider
                        ? { modelOverride: agentFallback, providerOverride: routing.fallbackProvider }
                        : { modelOverride: agentFallback };
                }
                if (fallbackModel) {
                    return globalFallbackProvider
                        ? { modelOverride: fallbackModel, providerOverride: globalFallbackProvider }
                        : { modelOverride: fallbackModel };
                }
                return;
            }
        });
        // 2. Narrow the tool surface for this turn.
        api.on("before_prompt_build", async (event, ctx) => {
            // No config section for this agent -> the plugin does nothing here.
            const routing = lookupRouting(ctx);
            if (!routing)
                return;
            const prompt = event.prompt ?? "";
            if (!prompt)
                return;
            try {
                const resolved = await resolveDecision(prompt, ctx, routing);
                const decision = resolved?.decision;
                const category = resolved?.category ?? "unknown";
                if (!decision)
                    return;
                const result = {};
                if (decision.toolsAllow)
                    result.toolsAllow = decision.toolsAllow;
                if (decision.promptText)
                    result.appendSystemContext = decision.promptText;
                if (Object.keys(result).length === 0)
                    return; // leave defaults unchanged
                logger.info(`model-router diagnostic prompt ${contextLabel(ctx)} category=${category} toolsAllow=${decision.toolsAllow ? `[${decision.toolsAllow.join(", ")}]` : "none"} promptText=${decision.promptText ? `${decision.promptText.length} chars` : "none"}`);
                return result;
            }
            catch (err) {
                logger.warn(`model-router before_prompt_build error: ${err?.message ?? err}`);
                return; // leave defaults unchanged
            }
        });
    },
});
