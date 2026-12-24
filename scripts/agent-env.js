// Isolation for every `claude -p` this project spawns (build cells, solve cells, the mutator). A child
// agent must see its task and nothing of the operator: not their CLAUDE.md, auto-memory, hooks, MCP
// servers or effort setting, and not the session vars leaked when a run is launched from inside Claude
// Code. Any of those changes what is measured, and shared auto-memory (keyed by git repo) even carries
// lessons from one cell to the next, across genomes and splits.
//
//   spawn(bin, ["-p", ...isolationArgs(), ...yourFlags], { env: agentEnv() })
//
//   isolationArgs()             CLI flags: no settings files, MCP servers, hooks or saved sessions
//   agentEnv({ standIn, extra}) a COPY of process.env, scrubbed (names only are ever inspected; never log
//                               the result, it holds the operator's credentials). `standIn: true` keeps the
//                               SKILL_EVAL_FAKE_* knobs for a scripted agent; `extra` is applied last.
//   isolationIdentity()         what the build-agent fingerprint folds in
//
// Auth stays: the OS keychain / ~/.claude/.credentials.json, ANTHROPIC_* and the provider vars all still
// work. The one thing dropped is auth that lives ONLY in a settings file (`apiKeyHelper`, `env`). For
// that, set SKILL_EVAL_SETTING_SOURCES=user: settings load again (including effortLevel — it is part of
// the measurement then, and part of the fingerprint), while hooks, MCP, CLAUDE.md and memory stay off.

export const SETTING_SOURCES_ENV = "SKILL_EVAL_SETTING_SOURCES";

const ALLOWED_SOURCES = ["user", "project", "local"];

function settingSources(env = process.env) {
  const list = String(env[SETTING_SOURCES_ENV] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const bad = list.filter((s) => !ALLOWED_SOURCES.includes(s));
  if (bad.length) throw new Error(`${SETTING_SOURCES_ENV} must be a comma-separated subset of ${ALLOWED_SOURCES.join(", ")} (got "${bad.join(", ")}")`);
  return list.join(",");
}

export function isolationArgs(env = process.env) {
  return [
    "--setting-sources", settingSources(env),
    "--settings", '{"disableAllHooks":true}',
    "--strict-mcp-config",
    "--no-session-persistence", // else every throwaway workspace leaves a project dir under ~/.claude
  ];
}

// CLAUDE_* is dropped wholesale: it is mostly session plumbing and behaviour switches, the list grows with
// every CLI release, and a missed one skews scores silently. These are the exceptions — credentials,
// provider routing and install paths — where a wrong drop fails loudly instead (every cell 401s).
const KEEP_CLAUDE = /^CLAUDE_CONFIG_DIR$|GIT_BASH_PATH|OAUTH|API_KEY|_AUTH|_CREDS|CREDENTIAL|GATEWAY|CLIENT_(?:CERT|KEY)|CERT_STORE|BEDROCK|VERTEX|FOUNDRY|_AWS_|PROXY|CUSTOM_HEADERS|PROVIDER_MANAGED|ACCOUNT_|ORGANIZATION_UUID/;
const DROP_OTHER = /^(?:CLAUDECODE|AI_AGENT|ANTHROPIC_MODEL|MAX_THINKING_TOKENS|BASH_DEFAULT_TIMEOUT_MS|BASH_MAX_TIMEOUT_MS|BASH_MAX_OUTPUT_LENGTH)$/;
const FORCED = {
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1", // the injected gitStatus names this repo's commits
  DISABLE_AUTOUPDATER: "1",                  // the CLI is the instrument — it must not change mid-run
};

export function agentEnv({ standIn = false, extra = {}, base = process.env } = {}) {
  const env = {};
  for (const [name, value] of Object.entries(base)) {
    const k = name.toUpperCase(); // Windows env names are case-insensitive
    if (DROP_OTHER.test(k)) continue;
    if (k.startsWith("CLAUDE_") && !KEEP_CLAUDE.test(k)) continue;
    if (k.startsWith("SKILL_EVAL_") && !(standIn && k.startsWith("SKILL_EVAL_FAKE_"))) continue;
    env[name] = value;
  }
  return { ...env, ...FORCED, ...extra };
}

export function isolationIdentity(env = process.env) {
  return { version: 1, settingSources: settingSources(env) };
}
