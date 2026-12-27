// Holds the config and environment reference pages to the code.
//   node scripts/lint-config-docs.mjs
// Every key config.ts accepts has a row in config.md and the other way round,
// and every environment variable named in packages/terragucci/src is on
// environment.md. Exits 1 on a mismatch.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { docPage } from "./docs-pages.mjs";

const problems = [];

// ── config keys ──────────────────────────────────────────────────────────────
const config = readFileSync("packages/terragucci/src/config.ts", "utf8");
const block = config.match(/const SETTING_KEYS = new Set\(\[([\s\S]*?)\]\)/);
if (!block) throw new Error("SETTING_KEYS not found in config.ts");
const keys = new Set([...block[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]));

const configPage = readFileSync(docPage("reference/config"), "utf8");
const keysTable = configPage.split(/^## Keys$/m)[1]?.split(/^## /m)[0] ?? "";
const rows = new Set([...keysTable.matchAll(/^\| `([a-z_]+)(?:\.[a-z_]+)?` \|/gm)].map((m) => m[1]));
// `control`, the dispatch a member sends the control repo after its apply (terragucci#753), has no page
// until its smoke claims pass (ruled on #753), so its key and the variables only it reads are held off
// these checks. Drop both lists when the page lands.
const UNDOCUMENTED_KEYS = new Set(["control"]);
for (const k of keys) if (!rows.has(k) && !UNDOCUMENTED_KEYS.has(k)) problems.push(`config.ts accepts \`${k}\` and the Keys table of config.md has no row for it`);
for (const k of rows) if (!keys.has(k)) problems.push(`the Keys table of config.md lists \`${k}\` and config.ts does not accept it`);

// ── environment variables ────────────────────────────────────────────────────
// Constants in the source whose names look like variables and are not, and
// variables only the binary reads that terragucci names in a message.
const NOT_VARIABLES = new Set([
  "TF_CLOUD_ORGANIZATION",
  "AWS_CLI", "AZURE_AUDIENCE", "AZURE_AUTHORITY", "AZURE_KEY_SECRET", "AZURE_VERSION", "GITHUB_CACHE_KEY", "GITHUB_COMMENT_LIMIT", "GITLAB_NOTE_LIMIT", "GITLAB_STATE", "GITLAB_GCP_TOKEN", "GITLAB_AZURE_TOKEN",
  "RUNNER_TOKEN_VARS", "TG_CACHE_DIR", "FORGEJO_WORKFLOW",
  "CI_CHECK_HOOK_FLOOR", "CI_PRODUCT_COMMANDS",
  // chant's floors for the product pipeline, the control repo, the estate, the policy source and the stand-down (chant#4550, #4568, #4612, #4613, #4581), and terragucci's words for them.
  "CI_PRODUCT_FLOOR", "CI_CONTROL_FLOOR", "TERRAGUCCI_WORDS", "CI_ESTATE_FLOOR", "CI_POLICY_SOURCE_FLOOR", "OP_WAVE_STAND_DOWN_FLOOR",
  // chant's floor for the agent job (chant#4616).
  "CI_AGENT_FLOOR",
  // chant's names for the variables that start its GitLab agent pipeline, CHANT_AGENT_PR, _NOTE and _ASK.
  "GITLAB_AGENT_PR_VAR", "GITLAB_AGENT_NOTE_VAR", "GITLAB_AGENT_ASK_VAR",
  // chant's name for the variable that starts its GitLab commit pipeline, CHANT_COMMIT_PR.
  "GITLAB_COMMIT_PR_VAR",
  // chant's floor for the image helper's `base` (chant#5445), and the release terragucci writes it down as.
  "CI_IMAGE_BASE_FLOOR", "CI_IMAGE_BASE_CHANT_FLOOR",
  // terragucci's words for chant's review product (chant#4811).
  "TG_REVIEW_WORDS",
  // chant's GitLab role words, which the comment jobs compare (chant#4785).
  "GITLAB_ROLES",
  // chant's recorded sha256 of each CI engine release (chant#4784).
  "CI_TOOL_SHA256",
  // the list of terragucci's forge token variables the engine runs without (binary-env.ts).
  "TG_TOKEN_ENV",
]);
// Variables chant's cloud login sets for a job with `oidc` (chant issues 4930 and 4912): on the page, and
// named only in chant since terragucci's login is chant's.
const CHANT_LOGIN_VARIABLES = /^AZURE_(CLIENT_ID|TENANT_ID|FEDERATED_TOKEN_FILE|SUBSCRIPTION_ID)$/;
// Variables chant's forge check reads for `terragucci forge check` (chant#4608): on the page, and named
// only in chant since terragucci calls chant's check directly.
const CHANT_FORGE_CHECK_VARIABLES = new Set(["AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_SHARED_CREDENTIALS_FILE", "AWS_ENDPOINT_URL_IAM", "AZURE_GRAPH_TOKEN"]);
// The control dispatch's variables (see UNDOCUMENTED_KEYS above).
// Variables the terraform lexicon's state stores read (GitLab-managed state's http backend, and the gcs
// backend's credentials, impersonation and endpoint): on the page, and named only in chant since terragucci's
// export, unlock, state reads and migrations call chant's stores (chant issues 4793 and 4806).
const CHANT_STATE_VARIABLES = /^(TF_HTTP_|GOOGLE_(BACKEND_)?(CREDENTIALS|IMPERSONATE_SERVICE_ACCOUNT|STORAGE_CUSTOM_ENDPOINT)$)/;
const UNDOCUMENTED_VARIABLES = new Set(["TERRAGUCCI_CONTROL_TOKEN", "TG_CONTROL_TOKEN", "TG_CONTROL_READ", "TERRAGUCCI_MEMBER", "TERRAGUCCI_OP", "TERRAGUCCI_SHA"]);
const NAME = /\b(?:(?:TG|TERRAGUCCI|TOFU|TF|OTEL|AWS|ARM|AZURE|GOOGLE|GITHUB|GITLAB|FORGEJO|GITEA|CI|RUNNER|ACTIONS|ANTHROPIC)_[A-Z0-9_]*[A-Z0-9]|TRACEPARENT)\b/g;

function collect(path) {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).sort().flatMap((e) => collect(join(path, e))).filter((f) => f.endsWith(".ts"));
}
const used = new Map();
for (const file of collect("packages/terragucci/src")) {
  for (const m of readFileSync(file, "utf8").matchAll(NAME)) {
    if (NOT_VARIABLES.has(m[0])) continue;
    // A prefix that a template literal completes, such as OTEL_EXPORTER_OTLP_${S}_HEADERS, is not a name.
    const after = readFileSync(file, "utf8")[m.index + m[0].length];
    if (after === "_" || (m[0].endsWith("OTLP") && after === "_")) continue;
    if (!used.has(m[0])) used.set(m[0], file);
  }
}
const envPage = readFileSync(docPage("reference/environment"), "utf8");
const listed = new Set(envPage.match(NAME) ?? []);
// The signal-specific OTLP variables and TF_CLI_ARGS_<command> are written as families on the pages.
for (const [name, file] of [...used].sort()) {
  if (!listed.has(name) && !UNDOCUMENTED_VARIABLES.has(name)) problems.push(`${name} is read in ${file} and is not on environment.md`);
}
for (const name of listed) {
  if (!used.has(name) && !CHANT_FORGE_CHECK_VARIABLES.has(name) && !CHANT_STATE_VARIABLES.test(name) && !CHANT_LOGIN_VARIABLES.test(name) && !/^(TF_CLI_ARGS|OTEL_EXPORTER_OTLP_(TRACES|METRICS)_HEADERS)$/.test(name) && !/^(OTEL_|AWS_ROLE|ARM_)/.test(name)) {
    problems.push(`${name} is on environment.md and nothing in packages/terragucci/src names it`);
  }
}

if (problems.length) {
  for (const p of problems) console.log(`FAIL ${p}`);
  process.exit(1);
}
console.log(`ok   ${keys.size} config keys, ${used.size} environment variables`);
