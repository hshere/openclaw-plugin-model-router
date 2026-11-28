import { pathToFileURL } from "node:url";
import path from "node:path";
import fs from "node:fs";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// Fixture file for the file:// promptText case.
const fixtureDir = fs.mkdtempSync(path.join(process.cwd(), "prompt-text-fixtures-"));
const fixturePath = path.join(fixtureDir, "code-instructions.md");
fs.writeFileSync(fixturePath, "# Code guidance\nAlways run the test suite before finishing.");
const fixtureUrl = pathToFileURL(fixturePath).href;

const entryPath = path.resolve("dist/index.js");
const imported = await import(pathToFileURL(entryPath).href);
const entry = imported.default;

const handlers = new Map();
const completionPrompts = [];
let completionText = '{"category":"Chat"}';

const api = {
  pluginConfig: {
    agents: {
      main: {
        categories: {
          Chat: {
            // Familiar provider/model shape; the plugin splits it.
            model: "ollama/chat-model",
            toolsAllow: ["message"],
            promptText: "Keep replies short and friendly.",
          },
          General: {
            model: "openai/general-model",
            promptText: fixtureUrl,
          },
          Web: {
            // Bare model id (no provider prefix) keeps the session default provider.
            model: "web-model",
            promptText: "https://example.com/instructions.md",
          },
          Complex: {
            model: "openai/complex-model",
            toolsAllow: ["exec", "message"],
            allowFrom: ["111", "*hms*", "exact:session:key"],
          },
        },
        categoryDescriptions: {
          Chat: "Casual conversation.",
          General: "Default work.",
        },
        defaultCategory: "General",
      },
    },
  },
  logger: {
    debug() {},
    info() {},
    warn() {},
    error() {},
  },
  runtime: {
    llm: {
      async complete(request) {
        completionPrompts.push(request.messages[0].content);
        return { text: completionText };
      },
    },
  },
  on(name, handler) {
    handlers.set(name, handler);
  },
};

entry.register(api);

const beforeModelResolve = handlers.get("before_model_resolve");
const beforePromptBuild = handlers.get("before_prompt_build");
assert(typeof beforeModelResolve === "function", "before_model_resolve handler missing");
assert(typeof beforePromptBuild === "function", "before_prompt_build handler missing");

const chatModel = await beforeModelResolve(
  { prompt: "say hello" },
  { agentId: "main", runId: "case-chat" },
);
assert(chatModel?.modelOverride === "chat-model", "provider/model ref should split into bare model override");
assert(chatModel?.providerOverride === "ollama", "ref provider prefix should be returned as providerOverride");
assert(
  completionPrompts[0].includes("- Chat: Casual conversation."),
  "mixed-case categoryDescriptions key should appear in classifier prompt",
);

const chatTools = await beforePromptBuild(
  { prompt: "say hello" },
  { agentId: "main", runId: "case-chat" },
);
assert(
  Array.isArray(chatTools?.toolsAllow) && chatTools.toolsAllow.includes("message"),
  "cached mixed-case category should reuse Chat toolsAllow",
);
assert(
  chatTools?.appendSystemContext === "Keep replies short and friendly.",
  "inline promptText should be appended to the system context",
);

completionText = '{"category":"General"}';
const generalPrompt = await beforePromptBuild(
  { prompt: "do general work" },
  { agentId: "main", runId: "case-general" },
);
assert(
  generalPrompt?.appendSystemContext ===
    "# Code guidance\nAlways run the test suite before finishing.",
  "file:// promptText should be loaded once at registration and appended",
);
assert(generalPrompt?.toolsAllow === undefined, "category without toolsAllow should not set one");

completionText = '{"category":"Web"}';
const webPrompt = await beforePromptBuild(
  { prompt: "look something up" },
  { agentId: "main", runId: "case-web" },
);
assert(
  webPrompt?.appendSystemContext === undefined,
  "http(s) promptText URLs must be rejected, not fetched or inlined",
);

completionText = "not json";
const fallbackModel = await beforeModelResolve(
  { prompt: "unknown request" },
  { agentId: "main", runId: "case-default" },
);
assert(
  fallbackModel?.modelOverride === "general-model",
  "mixed-case defaultCategory should fall back to General model",
);
assert(
  fallbackModel?.providerOverride === "openai",
  "default-category fallback should carry the category provider",
);

// Bare model id (no provider prefix) must NOT set a providerOverride.
completionText = '{"category":"Web"}';
const webModel = await beforeModelResolve(
  { prompt: "look something up" },
  { agentId: "main", runId: "case-web-model" },
);
assert(webModel?.modelOverride === "web-model", "bare model id should pass through unchanged");
assert(webModel?.providerOverride === undefined, "bare model id must not set a providerOverride");

const skipped = await beforeModelResolve(
  { prompt: "say hello" },
  { agentId: "unconfigured", runId: "case-skip" },
);
assert(skipped === undefined, "unconfigured agent should be skipped");

// --- allowFrom gate ---
completionText = '{"category":"Complex"}';

// Allowed: telegram + matching senderId.
const gateAllow = await beforeModelResolve(
  { prompt: "build me a thing" },
  { agentId: "main", runId: "gate-allow", channel: "telegram", senderId: "111" },
);
assert(
  gateAllow?.modelOverride === "complex-model",
  "matching senderId rule should keep the Complex model",
);
const gateAllowTools = await beforePromptBuild(
  { prompt: "build me a thing" },
  { agentId: "main", runId: "gate-allow", channel: "telegram", senderId: "111" },
);
assert(
  gateAllowTools?.toolsAllow?.includes("exec"),
  "allowed turn should keep Complex toolsAllow",
);

// Denied: discord sender not in the list -> defaultCategory General (no toolsAllow).
const gateDeny = await beforeModelResolve(
  { prompt: "build me a thing" },
  { agentId: "main", runId: "gate-deny", channel: "discord", senderId: "999" },
);
assert(
  gateDeny?.modelOverride === "general-model",
  "non-matching sender should downgrade to onDeny category model",
);
const gateDenyTools = await beforePromptBuild(
  { prompt: "build me a thing" },
  { agentId: "main", runId: "gate-deny", channel: "discord", senderId: "999" },
);
assert(
  gateDenyTools?.toolsAllow === undefined,
  "downgraded turn must not carry Complex toolsAllow",
);

// Allowed: wildcard session match.
const gateWild = await beforeModelResolve(
  { prompt: "build me a thing" },
  { agentId: "main", runId: "gate-wild", sessionKey: "agent:main:hms-terminal" },
);
assert(
  gateWild?.modelOverride === "complex-model",
  "*hms* session pattern should match a session key containing hms",
);

// Denied: session key without the marker.
const gateWildDeny = await beforeModelResolve(
  { prompt: "build me a thing" },
  { agentId: "main", runId: "gate-wild-deny", sessionKey: "agent:main:random" },
);
assert(
  gateWildDeny?.modelOverride === "general-model",
  "non-matching session key should downgrade",
);

// Exact session match (no wildcards; contains ":" so classified as session).
const gateExact = await beforeModelResolve(
  { prompt: "build me a thing" },
  { agentId: "main", runId: "gate-exact", sessionKey: "exact:session:key" },
);
assert(
  gateExact?.modelOverride === "complex-model",
  "exact session pattern should match identical key",
);
const gateExactPrefix = await beforeModelResolve(
  { prompt: "build me a thing" },
  { agentId: "main", runId: "gate-exact-prefix", sessionKey: "exact:session:key-extra" },
);
assert(
  gateExactPrefix?.modelOverride === "general-model",
  "exact session pattern must not match a longer key",
);

// Denied: bare channel name matches channel only, not sender.
const gateWrongSender = await beforeModelResolve(
  { prompt: "build me a thing" },
  { agentId: "main", runId: "gate-wrong-sender", channel: "telegram", senderId: "222" },
);
assert(
  gateWrongSender?.modelOverride === "general-model",
  "telegram channel with non-listed sender should downgrade",
);

// Allowed: bare channel name entry matches the channel surface.
completionText = '{"category":"Complex"}';
const gateChannel = await beforeModelResolve(
  { prompt: "build me a thing" },
  { agentId: "main", runId: "gate-channel", channel: "webchat", senderId: "nobody" },
);
assert(
  gateChannel?.modelOverride === "general-model",
  "bare channel name not in the list should downgrade (webchat is not listed)",
);

fs.rmSync(fixtureDir, { recursive: true, force: true });
assert(skipped === undefined, "unconfigured agent should be skipped");

console.log("Routing behavior test passed.");
