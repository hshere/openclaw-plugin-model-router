# Model Router (OpenClaw plugin)

Classify each incoming turn with a small, fast local model, then:

1. **Route** the turn to the best specialist model for that category
   (`before_model_resolve` → `modelOverride`).
2. **Narrow** the tool surface for that turn to only the tools the category
   needs (`before_prompt_build` → `toolsAllow`).
3. **Append** optional per-category prompt text — AGENTS.md-style instructions
   tuned for that model/tool combination (`before_prompt_build` →
   `appendSystemContext`).

The classification result is cached per run, so both hooks share a single
classifier call. If classification fails or times out, the turn falls back to
the session's default model and the default tool surface (fail-open).

## Why this shape

- **One small classifier, many specialists.** A 2B model is cheap and fast;
  it only has to pick a label, not do the work.
- **Per-turn tool narrowing** shrinks the prompt for weaker models (e.g. a
  local coder) without permanently stripping tools from any agent — this is
  more precise than the `localModelLean` flag, which is all-or-nothing per
  agent.
- **Fail-open.** A classifier hiccup never blocks a turn; you just get the
  default model.

## Install (local dev)

```bash
cd openclaw-plugin-model-router
npm install
npm run build
openclaw plugins install --link . --force
openclaw plugins enable model-router
```

Then grant conversation-hook access (required for non-bundled plugins using
`before_model_resolve` / `before_prompt_build`), grant LLM model-override trust
(required for the classifier call), and add your routing config — see the config
block below.

## Config block (paste into `openclaw.json`)

```json5
{
  "plugins": {
    "entries": {
      "model-router": {
        "enabled": true,
        "hooks": {
          // Required for non-bundled plugins to use conversation hooks.
          "allowConversationAccess": true
        },
        "llm": {
          // REQUIRED: the classifier calls api.runtime.llm.complete with an
          // explicit model. Without this, every classification throws
          // LLM_COMPLETION_NOT_AUTHORIZED and the plugin fails open to the
          // default category on every turn.
          "allowModelOverride": true,
          // RECOMMENDED: scope the classifier to the exact model(s) you intend
          // to use. Omit or set ["*"] only if you intentionally want any model.
          // Keep this list tight — it is the trust boundary for where prompts go.
          "allowedModels": ["ollama/qwen3.5:2b"]
        },
        "config": {
          "enabled": true,
          // Optional: verbose per-turn diagnostics (classifier completion
          // snapshot + raw classifier output). These can contain prompt-derived
          // text, so they are OFF by default — enable only while troubleshooting.
          // "debug": true,
          // Small, fast classifier (local Ollama 2B).
          "classifierModel": "ollama/qwen3.5:2b",
          "classifierTimeoutMs": 3000,
          // Optional: model to use when classification fails/times out.
          // Use the familiar "provider/model" shape (e.g. "ollama/qwen3.8:27b")
          // to pin the fallback provider; a bare model id keeps the session's
          // default provider. Omit to keep the session's default model.
          // "fallbackModel": "ollama/qwen3.8:27b",

          // One section per agent, like the main openclaw config's per-agent
          // sections. Only agents with a section are routed; every other
          // agent is skipped entirely (no classifier call, no model override,
          // no tool cap).
          "agents": {
            "main": {
              // category -> { model, toolsAllow?, promptText? }
              // `model` uses the familiar "provider/model" shape; the plugin
              // splits it and routes the model against that provider.
              "categories": {
                "chat": {
                  "model": "ollama/qwen3.5:4b",
                  // NOTE: on hosts where web search is a deferred tool (discovered
                  // via tool_search, invoked via tool_call), include those two as
                  // well — otherwise current-info turns lose working web search.
                  "toolsAllow": ["read", "web_search", "tool_search", "tool_call", "message"]
                },
                "code": {
                  "model": "ollama/qwen3-coder:30b",
                  "toolsAllow": ["read", "write", "edit", "exec", "apply_patch", "ls"],
                  // Optional: AGENTS.md-style instructions appended to the
                  // system prompt for this category. Either inline text or a
                  // file:// URL (loaded once at plugin initialization).
                  "promptText": "file:///home/you/prompts/code-instructions.md"
                },
                "reasoning": {
                  "model": "ollama/qwen3.8:27b"
                  // no toolsAllow -> full default surface
                },
                "general": {
                  "model": "openai/gpt-5.4"
                }
              },
              // Optional: per-category guidance shown to the classifier.
              // Keys should match configured category names.
              "categoryDescriptions": {
                "chat": "Casual banter, social replies, jokes, lightweight conversation.",
                "code": "Writing, debugging, explaining, reviewing, or designing code.",
                "reasoning": "Timeless logic, math, planning, tradeoff analysis.",
                "general": "Normal assistant work using local/personal context."
              },
              // Optional: category used when the classifier output does not
              // match a known key. Defaults to "general" when omitted.
              "defaultCategory": "general"
            },
            // Another agent with its own routing — sections can diverge per
            // agent (different models, categories, tool caps).
            "johnny": {
              "categories": {
                "chat": { "model": "ollama/qwen3.5:4b" },
                "general": { "model": "ollama/qwen3.8:27b" }
              }
            }
          }
        }
      }
    }
  }
}
```

> **Note:** `toolsAllow` *caps* the tool surface for a turn; it cannot grant
> tools that policy already denies. Omitting `toolsAllow` for a category leaves
> the default surface unchanged. Multiple hooks' restrictions are intersected.

### Per-category prompt text (`promptText`)

Each category can carry optional `promptText`: AGENTS.md-style instructions
appended to the agent's system prompt for turns routed to that category. This
is how you tune behavior per model/tool combination — e.g. stricter coding
rules for the local coder, or a "no web, answer from context" note for the
chat model.

- **Inline text** is used as-is:
  ```json5
  "promptText": "Keep replies short and friendly."
  ```
- **`file://` URLs** load the file's contents **once, at plugin
  initialization** (registration time). The file is read synchronously during
  startup; it is never re-fetched per turn, so editing the file requires a
  plugin reload (or gateway restart) to take effect:
  ```json5
  "promptText": "file:///home/you/prompts/code-instructions.md"
  ```
- **`http(s)` URLs are not supported** and are rejected with a startup warning
  (`model-router config: ... promptText must be inline text or a file:// URL`).
  Only `file://` URLs are accepted.
- If a `file://` target is missing or unreadable, the plugin logs a warning
  and that category simply has no prompt text (fail-open — routing still works).
- The text is delivered via `appendSystemContext`, which OpenClaw appends to
  the agent system prompt (cache-friendly static guidance). It applies to the
  resolved category, including the `defaultCategory` fallback.

### Origin gating (`allowFrom`)

Any category can carry an optional `allowFrom`: a flat list of allowed source
patterns. When present, the category is only used for turns whose host-stamped
context matches at least one entry; denied turns fall back to the agent's
`defaultCategory` (no exec, cheaper model). Absent = always allowed.

Typical use: a `complex` category with `exec` in `toolsAllow` that should only
run for the owner — from their phone, their Discord account, or their own
devices — while everyone else quietly gets the safe default category.

**Entry grammar** (entries are ORed; shape decides the type):

| Shape | Type | Matches | Spoofable? |
|---|---|---|---|
| Bare name (letters, no `:`/`*`) | channel | `ctx.channel` (`telegram`, `discord`, `webchat`) | No — host-stamped |
| Digits only | sender ID | `ctx.senderId` exactly (Discord snowflake, Telegram user ID) | No — host-stamped |
| Contains `:` or `*` | session pattern | `ctx.sessionKey` vs wildcard pattern (`*` = any run; no `*` = exact) | Convention only — don't let untrusted parties name sessions |

**Example 1 — owner-only power category:**

```json5
"complex": {
  "model": "ollama/qwen3.8:27b",
  "toolsAllow": ["exec", "read", "write", "message"],
  "allowFrom": [
    "8424471649",        // my Telegram account (digits -> sender ID)
    "225468485583692800" // my Discord account (digits -> sender ID)
  ]
}
```

Anyone else who triggers a `complex` classification is served the
`defaultCategory` instead: different model, no `exec`, no promptText.

**Example 2 — trusted devices by session key:**

```json5
"allowFrom": [
  "*hms*",              // any session key containing "hms" (terminal, lab box)
  "*avatar-stage*",     // the macOS avatar app's sessions
  "*stackchan",         // the ESP32 assistant (key ends in :stackchan)
  "agent:minerva:desk-01" // one exact session, no wildcards
]
```

**Example 3 — whole channel plus specific users:**

```json5
"allowFrom": [
  "telegram",           // all Telegram turns (pair with channel-level allowFrom
                        // so only trusted accounts can reach the bot at all)
  "123456789012345678"  // plus one specific Discord user
]
```

**Semantics & gotchas:**

- The gate is evaluated once per run (shared classification cache) and applied
  in both `before_model_resolve` (model) and `before_prompt_build`
  (toolsAllow/promptText), so a denied turn gets neither the category's model
  nor its tools.
- A malformed `allowFrom` is reported at startup and ignored (category stays
  ungated) — check gateway logs after editing.
- A digits-only channel name would misparse as a sender ID (no shipped
  provider has one). A session pattern without `:` or `*` (e.g. `"minerva"`)
  parses as a channel name and will never match — always write session
  patterns as full keys or with wildcards.
- There is no combined "channel AND user" entry; a sender-ID entry matches
  that sender on any channel. In practice sender IDs are channel-unique.
- Each decision logs one line: `model-router allowFrom gate ... allowed|denied`
  with the channel/sender/session fields the turn presented — use it to
  discover what an unfamiliar device looks like, then pin a rule for it.
- Changing `allowFrom`'s **shape** (e.g. from an older object form to the
  flat array) is a schema change: plugin reload cannot bridge it, restart the
  gateway.

### Deferred tools (web search, etc.)

On hosts where a capability is exposed as a **deferred** tool — discovered with
`tool_search` and invoked through `tool_call` rather than as a directly
callable name — a `toolsAllow` list that names only the bare capability (e.g.
`web_search`) will *cap* the surface and drop the discovery/invocation pair.
The turn then loses working web search even though the model "has" it.

If you rely on per-turn tool narrowing for categories that need current info,
include the deferred-discovery tools in `toolsAllow` alongside the bare name:

```json5
"toolsAllow": ["read", "web_search", "tool_search", "tool_call", "message"]
```

If you are unsure whether a host uses direct or deferred tool exposure, the
safest option is to **omit `toolsAllow`** for that category (leaves the default
surface unchanged) rather than risk capping away a working capability.

### LLM trust (required)

The classifier is a real model call via `api.runtime.llm.complete` with an
explicit `model`. OpenClaw gates that on host-owned authorization:

- `plugins.entries.model-router.llm.allowModelOverride: true` — **required**,
  or every classification fails with `LLM_COMPLETION_NOT_AUTHORIZED` and the
  plugin silently falls back to `defaultCategory` (fail-open). You will see
  `model-router classification failed ... LLM_COMPLETION_NOT_AUTHORIZED` in the
  gateway log if this is missing.
- `plugins.entries.model-router.llm.allowedModels` — **recommended**. An
  allowlist of canonical `provider/model` refs the classifier may target. Keep
  it to exactly the model(s) you intend (e.g. `["ollama/qwen3.5:2b"]`). Use
  `["*"]` only if you deliberately want any model; that widens where prompts
  can be sent.
- `plugins.entries.model-router.llm.allowedCompletionModels` — optional, stricter
  knob applied to *every* completion (including host-resolved defaults). Set it
  to the same list as `allowedModels` if you want a single trust boundary.

## How it works

- Routing is configured per agent under `config.agents.<agentId>`. Each
  section carries its own `categories` and optional `categoryDescriptions`, so
  different agents can route differently. Hooks first look up the current hook
  context `agentId`; **agents without a section are skipped entirely** — no
  classifier call, no `modelOverride`, no `toolsAllow` cap. OpenClaw continues
  with the model and tools selected by that agent's normal config.
- `before_model_resolve` runs before model resolution for active agents. It
  classifies the prompt and returns `{ modelOverride, providerOverride? }`.
- **Provider handling:** config keeps the familiar `provider/model` shape
  (e.g. `"ollama/qwen3.8:27b"`). The plugin splits each category's `model` on
  the first slash and returns the provider as `providerOverride`, so every
  category — including the `defaultCategory` fallback and the
  classification-failure fallback (`fallbackModel`) — can target a different
  provider than the session default. A bare model id (no slash) resolves
  against the session's default provider. An optional per-category `provider`
  field still works and wins over the ref prefix when both are present.
- `before_prompt_build` runs before the prompt is assembled for active agents.
  It reuses the cached classification and returns `{ toolsAllow }` when the
  category defines one, plus `appendSystemContext` with the category's
  `promptText` when configured.
- The classifier is asked to reply with a single JSON object of the form
  `{"category": "<label>"}`. Parsing is **strict**: the entire response must be
  that one JSON object with a known label — surrounding prose, code fences, or
  extra fields are rejected (the turn falls back to `defaultCategory`). This is
  intentional: tolerant substring matching would let user prompt text steer
  routing by influencing classifier output.

## Config validation

The host validates the config block against the manifest `configSchema` at
plugin load time and **refuses to start** the plugin if shape/type errors are
found (unknown top-level keys, a category missing its required `model`, a
non-string `toolsAllow` entry, a `classifierTimeoutMs` below 1000, etc.).

On top of that, the plugin runs **startup semantic validation** at registration
and logs a `model-router config: ...` warning for each problem it finds. These
are issues the JSON schema cannot express:

- **No agent sections configured** while the plugin is enabled — the plugin
  is a no-op for every agent (this is now intentional: an agent with no
  section gets no routing).
- **An agent section with no categories** — every turn for that agent will
  silently fall back to the default model and tool surface.
- **`defaultCategory` points at a category that does not exist** (per agent)
  — classification failures and unknown labels will be silently dropped instead
  of routed. Keys are compared case-insensitively (the classifier output is
  lowercased before lookup, so `Chat` and `chat` are the same routing target).
- **`categoryDescriptions` keys that match no configured category** (per
  agent) — those descriptions are ignored by the classifier prompt.

These warnings appear in the gateway log at plugin startup (and again on every
hybrid reload after a config edit). Fix them to avoid silent no-ops or
misrouting.

## Notes & limits

- All OpenClaw plugin APIs are **experimental**; pin your host version and test
  each release you deploy against.
- **Native Ollama thinking models require an OpenClaw fix for plugin
  completions.** The default classifier config uses `reasoning: "off"` so small
  thinking models such as `ollama/qwen3.5:2b` spend their output budget on the
  JSON label instead of hidden reasoning. OpenClaw versions affected by
  [openclaw/openclaw#159276](https://github.com/openclaw/openclaw/issues/159276)
  preserve `reasoning: "off"` through `api.runtime.llm.complete()` but do not
  serialize it to native Ollama as top-level `think: false`; the classifier can
  then return empty text with `stopReason: "length"`. Until that upstream issue
  is fixed in the OpenClaw version you run, apply an equivalent local patch:
  - In the native Ollama stream compatibility wrapper, read per-call
    `options?.reasoning`, normalize it to an Ollama `think` value, and let it
    override runtime/model defaults before calling `createOllamaThinkingWrapper`.
  - In the native Ollama simple-completion request builder, merge the per-call
    reasoning override into the `/api/chat` request after
    `resolveOllamaTopLevelParams(model)`, at minimum:

    ```js
    ...(options?.reasoning === "off" ? { think: false } : {}),
    ```

    A fuller local patch may also map `minimal` to `think: "low"`,
    `xhigh`/`adaptive` to `think: "high"`, and pass through Ollama-supported
    `low`/`medium`/`high`/`max` values.
- The classifier call is a real model call on every (uncached) turn — keep the
  classifier small and the timeout tight.
- `toolsAllow` is applied by the embedded/CLI/Copilot runtimes. The Codex
  app-server harness rejects restrictive values (its tools are thread-scoped);
  use an embedded or Copilot runtime if you rely on per-turn tool narrowing.

## License

MIT — see [LICENSE](./LICENSE).
