/**
 * The JSON Schema of terragucci.yml, built from the same constants config.ts
 * checks with, so the two cannot name different keys or values. The schema
 * holds what JSON Schema can say: every key, its type, its values and its
 * patterns, and the rules between keys of one map that it can state. Rules
 * that read the repo or span maps (the shape refusals, a role used twice)
 * stay in config.ts alone, so the schema accepts a little more than
 * `config check` and never less (test/config-schema.test.ts).
 *
 * `config check` validates a config that passed config.ts against it too,
 * with the small validator below: the bundle carries no JSON Schema library.
 * The schema ships as dist/terragucci.schema.json and on the docs site.
 */
import { APPLY_TRUST_CONFIRMED } from "@intentius/chant/forge-check";
import { DNS_SUBDOMAIN, PROW_KEYS } from "./prow-config";
import { APPLY_RUNTIME_KEYS, APPLY_RUNTIMES, RUNTIME_ISSUER, RUNTIME_PROFILE, type ApplyRuntimeSettings } from "./apply-runtime";
import { COMMENT_ALLOW_COMMANDS, COMMENT_ALLOW_PATTERN } from "./comment-allow";
import {
  AGENT_COMMENT_KEYS,
  AGENT_FACTS_KEYS,
  AGENT_SCHEDULE_KEYS,
  AGENT_TASK_MAX,
  AGENT_WAVE_REFUSED_KEYS,
  CONTROL_KEYS,
  EVIDENCE_KEYS,
  TEMPLATES_KEYS,
  ROLLOUTS_KEYS,
  ROLLOUTS_REPOSITORY,
  WATCH_KEYS,
  SOAK_KEYS,
  STAGE_HOOK_KEYS,
  STAGE_HOOK_MOMENTS,
  SOAK_OVERRIDE_KEYS,
  SOAK_CONDITIONS,
  FOLLOW_BUMPS,
  TEMPLATES_REQUIRE,
  CONTROL_NAME,
  CONTROL_REF,
  IMAGE_KEYS,
  AGENT_KEYS,
  AGENT_LOGIN,
  AGENT_VIA,
  APPLY_BRANCH,
  POINT_NAME,
  APPLY_KEYS,
  APPLY_MERGE,
  APPLY_MERGE_METHODS,
  APPLY_REQUIRES,
  APPLY_WHEN,
  MERGE_APPROVALS,
  COMPONENT_NAME,
  PROMOTE_APPROVALS,
  APPROVALS,
  APPROVAL_RULE_KEYS,
  ATMOS_KEYS,
  CHECK_KEYS,
  AUDIENCE_STAGES,
  BINARIES,
  COST_FORMATS,
  COST_KEYS,
  CURRENCY,
  DASHBOARD_DURATION_KEYS,
  DASHBOARD_KEYS,
  DECIDE_BACKENDS,
  DECIDE_KEYS,
  DEPENDENTS,
  DURATION,
  ENVIRONMENT_NAME,
  FORGE_ENVIRONMENT_NAME,
  EPHEMERAL_CLOUDS,
  EPHEMERAL_IDENTITIES,
  EPHEMERAL_KEYS,
  FORGES,
  GATE_NAMES,
  TOKEN_PROTECTION_KEYS,
  JOB_LABEL,
  JOB_STAGE_KEYS,
  LOCKS,
  MODULES_KEYS,
  NOTIFY_KEYS,
  OIDC_KEYS,
  OTLP_ENDPOINT,
  OWN_JOB_NAME,
  PASS_KEYS,
  PASS_RESERVED,
  PASS_RESERVED_PREFIXES,
  PLAN_LABEL,
  SECRET_IDENTITY_PREFIXES,
  SECRET_SOURCE_KEYS,
  SECRET_STORES,
  POLICY_ENGINES,
  POLICY_INPUTS,
  POLICY_OUTCOMES,
  OVERRIDE_ENTRY_KEYS,
  POLICY_KEYS,
  QUESTION_TYPES,
  REGISTRY_AUTHS,
  REGISTRY_TOKENS,
  REGISTRY_EDGES,
  REGISTRY_KEYS,
  REGISTRY_NAME,
  REGISTRY_PROVIDERS,
  REGISTRY_CATALOG,
  REGISTRY_SYSTEM,
  RELEASE_VERSION,
  RESPONSES,
  REVIEW_KEYS,
  RUNTIMES,
  SECRET_NAME,
  SOURCE_GLOB,
  SOURCES_KEYS,
  SOURCE_PROXY_KEYS,
  TELEMETRY_KEYS,
  TERRAGRUNT_KEYS,
  TRUST_ROLE,
  RULE_NAME,
  ENVIRONMENT_KEYS,
  TOKEN_PROTECTIONS,
  WIF_PROVIDER,
  type ApplySettings,
  type EphemeralSettings,
  type ModulesSettings,
  type PolicySettings,
  type ProjectSettings,
  type RegistrySettings,
  type SourceLists,
  type SourcesSettings,
  type SourceProxy,
  type TerragruntSettings,
} from "./config";
import { IDENT, LEVEL_KEYS, PROVIDER_KEY, TOP_KEYS } from "./generate-config";
import { VOCABULARY_KEYS } from "./config-vocabulary";

export type JsonSchema = { [k: string]: unknown };

/** Where the schema is published; editors read it from here. */
export const CONFIG_SCHEMA_URL = "https://intentius.io/terragucci/terragucci.schema.json";

const str: JsonSchema = { type: "string" };
const bool: JsonSchema = { type: "boolean" };
const nonBlank: JsonSchema = { type: "string", pattern: "\\S" };
const soakAfter: JsonSchema = { type: "string", pattern: "^(0|[1-9]\\d*[mhd])$" };
const soakConditions: JsonSchema = { type: "array", minItems: 1, uniqueItems: true, items: { enum: [...SOAK_CONDITIONS] } };
/** A rollout's soak checks in chant's soak words, the kinds a rollout reads (environments.<name>.soak takes chant's other kinds too). */
const rolloutSoakChecks: JsonSchema = { type: "array", minItems: 1, items: { type: "object", required: ["kind"], properties: { kind: { enum: [...SOAK_CONDITIONS] }, on_fail: { enum: ["restart", "hold"] } }, additionalProperties: false } };
const oneLine: JsonSchema = { type: "string", pattern: "^[^\\r\\n]*\\S[^\\r\\n]*$" };
const pat = (re: RegExp): JsonSchema => ({ type: "string", pattern: re.source });
const secret = pat(SECRET_NAME);
const strings: JsonSchema = { type: "array", items: str };
const cron: JsonSchema = { anyOf: [str, { const: false }] };
const enumOf = (values: readonly string[]): JsonSchema => ({ enum: [...values] });
const whole = (minimum: number, maximum?: number): JsonSchema => ({ type: "integer", minimum, ...(maximum === undefined ? {} : { maximum }) });
const ref = (name: string): JsonSchema => ({ $ref: `#/$defs/${name}` });
const nullable = (s: JsonSchema): JsonSchema => ({ anyOf: [{ type: "null" }, s] });
/** A root glob as ephemeral and apply.branches take it. */
const glob: JsonSchema = { type: "string", pattern: "^[^\\s,;=']+$" };
/** A path inside the repo: not absolute, no `..`. */
const repoPath: JsonSchema = { type: "string", minLength: 1, pattern: "^(?!/)(?!(?:.*/)?\\.\\.(?:/|$))" };

/** `backend_config` and `var_files`: a root glob to a file, or a list of them. */
const inputFile: JsonSchema = { type: "string", pattern: "\\S" };
const inputFiles: JsonSchema = {
  type: "object",
  minProperties: 1,
  propertyNames: { type: "string", pattern: "\\S" },
  additionalProperties: { anyOf: [inputFile, { type: "array", minItems: 1, items: inputFile }] },
};

/** A map with these keys and no others; `props` names the type of each. */
function map<K extends string>(keys: readonly K[], props: Record<K, JsonSchema>, extra: JsonSchema = {}): JsonSchema {
  const missing = keys.filter((k) => !(k in props));
  const unknown = Object.keys(props).filter((k) => !keys.includes(k as K));
  if (missing.length || unknown.length) throw new Error(`config schema: keys ${[...missing, ...unknown].join(", ")} disagree with config.ts`);
  return { type: "object", properties: props, additionalProperties: false, ...extra };
}

/** One schema per key, from the key. */
const each = <K extends string>(keys: readonly K[], f: (k: K) => JsonSchema): Record<K, JsonSchema> => Object.fromEntries(keys.map((k) => [k, f(k)])) as Record<K, JsonSchema>;

/** `[Gg][Ii]...`: JSON Schema patterns take no flags, and `pass` refuses its reserved prefixes in any case. */
const anyCase = (s: string): string => [...s].map((c) => (/[a-z]/i.test(c) ? `[${c.toUpperCase()}${c.toLowerCase()}]` : c)).join("");

const passName: JsonSchema = {
  type: "string",
  pattern: `^(?!(?:${PASS_RESERVED_PREFIXES.map(anyCase).join("|")}))(?!(?:${PASS_RESERVED.join("|")})$)[A-Za-z_][A-Za-z0-9_]*$`,
};

/** A `secrets` name: as `pass` takes one, and none of the identity's variables. */
const secretName: JsonSchema = {
  type: "string",
  pattern: `^(?!(?:${[...PASS_RESERVED_PREFIXES, ...SECRET_IDENTITY_PREFIXES].map(anyCase).join("|")}))(?!(?:${PASS_RESERVED.join("|")})$)[A-Za-z_][A-Za-z0-9_]*$`,
};

const secretSource: JsonSchema = map(SECRET_SOURCE_KEYS, {
  roots: { type: "array", minItems: 1, items: nonBlank },
  from: enumOf(SECRET_STORES),
  values: { type: "object", minProperties: 1, propertyNames: secretName, additionalProperties: { type: "string", pattern: "^[^\\s]+$" } },
}, { required: [...SECRET_SOURCE_KEYS] });

const rolePair: JsonSchema = map(["plan", "apply"], { plan: { type: "string", minLength: 1 }, apply: { type: "string", minLength: 1 } }, { required: ["plan", "apply"] });

const serviceAccount: JsonSchema = { type: "string", pattern: "^[^@\\s]+@[^@\\s]+$" };
const serviceAccountPair: JsonSchema = map(["plan", "apply"], { plan: serviceAccount, apply: serviceAccount }, { required: ["plan", "apply"] });

const runnerSpec: JsonSchema = {
  anyOf: [
    pat(JOB_LABEL),
    { type: "array", minItems: 1, uniqueItems: true, items: pat(JOB_LABEL) },
    map(["group", "labels"], { group: nonBlank, labels: { type: "array", minItems: 1, uniqueItems: true, items: pat(JOB_LABEL) } }, { required: ["group"] }),
  ],
};

const agentRun: JsonSchema = {
  anyOf: [
    bool,
    map(AGENT_COMMENT_KEYS, { command: oneLine, key_secret: secret, max_turns: whole(1), max_cost_usd: { type: "number", exclusiveMinimum: 0 }, timeout: whole(1) }),
  ],
};

const agentRunProps = { command: oneLine, key_secret: secret, max_turns: whole(1), max_cost_usd: { type: "number", exclusiveMinimum: 0 }, timeout: whole(1) };

const agentFactsRun: JsonSchema = {
  anyOf: [
    bool,
    map(AGENT_FACTS_KEYS, { ...agentRunProps, window: { type: "integer", minimum: 1, maximum: 1440 }, relay_key_secret: secret }),
  ],
};

const agentScheduleRun: JsonSchema = map(AGENT_SCHEDULE_KEYS, { ...agentRunProps, window: { type: "integer", minimum: 1, maximum: 1440 }, cron: { type: "string", pattern: "^\\S+(\\s+\\S+){4}$" }, task: { type: "string", minLength: 1, maxLength: AGENT_TASK_MAX } }, { required: ["cron", "task"] });

const hclArgs: JsonSchema = { type: "object", propertyNames: pat(IDENT), additionalProperties: nullable(ref("hcl_value")) };

function generateLevel(top: boolean): JsonSchema {
  const level = {
    backend: nullable({ type: "object", minProperties: 1, maxProperties: 1, propertyNames: pat(IDENT), additionalProperties: hclArgs }),
    providers: {
      type: "object",
      propertyNames: pat(PROVIDER_KEY),
      additionalProperties: nullable({
        type: "object",
        properties: { source: { type: ["string", "null"] }, version: { type: ["string", "null"] } },
        propertyNames: pat(IDENT),
        additionalProperties: nullable(ref("hcl_value")),
        not: { required: ["alias"] },
      }),
    },
    required_version: nullable(nonBlank),
    disable_init: { type: ["boolean", "null"] },
  };
  if (!top) return map(LEVEL_KEYS, level);
  const levels: JsonSchema = { type: "object", additionalProperties: nullable(ref("generate_level")) };
  return map(TOP_KEYS, { ...level, dirs: levels, roots: levels });
}

const apply = map(APPLY_KEYS as (keyof ApplySettings)[], {
  when: enumOf(APPLY_WHEN),
  approval: { ...enumOf(MERGE_APPROVALS), description: "With when: merge, the waves one approval of a merged pull request covers. per-wave (the default): each wave's own plan. pull-request: every wave whose plan the pull request's approval covers." },
  merge: enumOf(APPLY_MERGE),
  merge_token_env: secret,
  merge_method: enumOf(APPLY_MERGE_METHODS),
  requires: { type: "array", uniqueItems: true, items: enumOf(APPLY_REQUIRES) },
  resume: whole(5, 60),
  branches: { type: "object", minProperties: 1, propertyNames: pat(APPLY_BRANCH), additionalProperties: { type: "array", minItems: 1, items: glob } },
  point: pat(POINT_NAME),
  runtime: {
    ...map([...APPLY_RUNTIME_KEYS, "name"], {
      on: enumOf(APPLY_RUNTIMES),
      name: { ...enumOf(APPLY_RUNTIMES), description: "The earlier spelling of on, still read." },
      environments: { type: "array", minItems: 1, uniqueItems: true, items: glob, description: "The environments whose waves apply on a machine, by name or glob. The others apply in the forge's jobs. Unset: every environment." },
      profile: { anyOf: [pat(RUNTIME_PROFILE), { type: "object", minProperties: 1, additionalProperties: pat(RUNTIME_PROFILE) }] },
      secrets: { type: "array", minItems: 1, uniqueItems: true, items: secret },
      role: { type: "string", pattern: "^arn:aws[\\w-]*:iam::\\d{12}:role/\\S+$" },
      issuer: pat(RUNTIME_ISSUER),
    } satisfies Record<keyof ApplyRuntimeSettings | "name", JsonSchema>, { anyOf: [{ required: ["on"] }, { required: ["name"] }] }),
    description: "The machine the waves apply on: a chant op runtime (fly, k8s or aws), the environments it covers, its profile in chant.config.ts or a map from each environment to one, the secrets that start a machine, with aws the role that starts a build, and with fly and k8s the issuer of the machine's token.",
  },
} satisfies Record<keyof ApplySettings, JsonSchema>);

const registry = map(REGISTRY_KEYS as (keyof RegistrySettings)[], {
  bucket: str,
  dir: repoPath,
  endpoint: str,
  prefix: str,
  url: { type: "string", pattern: "^https://[^/\\s?#]+/?$" },
  namespace: pat(REGISTRY_NAME),
  namespaces: { type: "object", propertyNames: { pattern: "^[^/]" }, additionalProperties: pat(REGISTRY_NAME) },
  system: pat(REGISTRY_SYSTEM),
  download: enumOf(["tarball", "git-tags", "oci"]),
  edge: enumOf(REGISTRY_EDGES),
  auth: enumOf(REGISTRY_AUTHS),
  tokens: enumOf(REGISTRY_TOKENS),
  tokens_name: { type: "string", minLength: 1 },
  tokens_region: { type: "string", pattern: "^[a-z]{2}(-[a-z]+)+-\\d$" },
  providers: enumOf(REGISTRY_PROVIDERS),
  catalog: enumOf(REGISTRY_CATALOG),
} satisfies Record<keyof RegistrySettings, JsonSchema>, {
  required: ["url", "namespace"],
  oneOf: [{ required: ["bucket"] }, { required: ["dir"] }],
  dependentRequired: { endpoint: ["bucket"] },
});

const publishTarget: JsonSchema = { type: "string", pattern: "^(?:git-tags$|oci://[^/]+/.|gitlab$|gitlab://[^/\\s]+/[^/\\s?#]+/[^\\s?#]+$|hcp://(?:[^/\\s]+\\.[^/\\s]+/)?[A-Za-z0-9_-]+$|(?:artifactory|nexus)://[^/\\s]+/[A-Za-z0-9._-]+(?:/[A-Za-z0-9_-]+)?$)" };

const modules = map([...MODULES_KEYS] as (keyof ModulesSettings)[], {
  path: str,
  publish: { anyOf: [publishTarget, { type: "array", items: publishTarget }] },
  attest: {
    anyOf: [
      bool,
      map(["key"], { key: { type: "string", minLength: 1 } }),
      map(["identity", "issuer", "subject", "trusted_root", "audience", "fulcio", "timestamp"], {
        identity: { ...enumOf(["oidc"]), description: "oidc: sign each release with the publish job's OIDC identity and no key." },
        issuer: { type: "string", minLength: 1, description: "The OIDC issuer the publish job's certificate names. With subject; both left out, the generated workflow's on GitHub and GitLab." },
        subject: { type: "string", minLength: 1, description: "The certificate's subject: the repository, the workflow file and the ref." },
        trusted_root: { type: "string", minLength: 1, description: "A sigstore trusted_root.json in the repo. Default .chant/trusted_root.json." },
        audience: { type: "string", minLength: 1, description: "The token's audience. Default sigstore." },
        fulcio: { type: "string", pattern: "^https?://.+", description: "Another Fulcio certificate authority than sigstore's." },
        timestamp: { type: "string", pattern: "^https?://.+", description: "Another RFC 3161 timestamp authority than sigstore's." },
      }, { required: ["identity"] }),
    ],
  },
  require: { const: "attested" },
  gitlab_token: secret,
  trusted: {
    type: "array",
    items: map(["source", "key", "identity", "trusted_root", "ledger"], {
      source: { type: "string", pattern: "^(oci://[^/]+/.+|(git::)?(https?|ssh)://.+)$" },
      key: { type: "string", minLength: 1 },
      identity: map(["issuer", "subject"], { issuer: { type: "string", minLength: 1 }, subject: { type: "string", minLength: 1 } }, { required: ["issuer", "subject"], description: "The identity the publisher signs keyless with, in place of key." }),
      trusted_root: { type: "string", minLength: 1, description: "With identity: a sigstore trusted_root.json in this repo. Default .chant/trusted_root.json." },
      ledger: { type: "string", pattern: "^(https?|ssh|file)://." },
    }, { required: ["source", "ledger"], oneOf: [{ required: ["key"] }, { required: ["identity"] }], dependentRequired: { trusted_root: ["identity"] } }),
  },
  test: bool,
  registry,
} satisfies Record<keyof ModulesSettings, JsonSchema>);

const terragrunt = map(TERRAGRUNT_KEYS as (keyof TerragruntSettings)[], {
  version: pat(RELEASE_VERSION),
  exclude: strings,
  parallelism: whole(1),
  dependents: enumOf(DEPENDENTS),
  credentials: { type: "object", additionalProperties: rolePair },
} satisfies Record<keyof TerragruntSettings, JsonSchema>);

const overrideEntry = map(OVERRIDE_ENTRY_KEYS, {
  roots: { type: "array", minItems: 1, items: glob, description: "Root globs: the entry covers a denial of a root one matches." },
  who: { type: "array", minItems: 1, items: oneLine, description: "The forge identities or signers who may override such a denial." },
  roles: { type: "array", minItems: 1, items: pat(TRUST_ROLE), description: "Roles in .chant/trust.json at base whose holders may override such a denial (approval: sealed)." },
  rules: { type: "array", minItems: 1, items: { type: "string", pattern: "^\\S+$" }, description: "Only an override of these rule ids, every one of them." },
} satisfies Record<(typeof OVERRIDE_ENTRY_KEYS)[number], JsonSchema>, { required: ["roots"] });

const policy = map(POLICY_KEYS as (keyof PolicySettings)[], {
  engine: enumOf(POLICY_ENGINES),
  path: repoPath,
  source: { type: "string", pattern: "^git\\+(https?|file)://.*@" },
  namespace: { type: "string", pattern: "^[A-Za-z_][A-Za-z0-9_.]*$" },
  input: enumOf(POLICY_INPUTS),
  override: { type: "array", minItems: 1, items: { anyOf: [oneLine, overrideEntry] } },
  outcomes: { type: "array", minItems: 1, uniqueItems: true, items: enumOf(POLICY_OUTCOMES) },
  agents: { type: "array", minItems: 1, items: { type: "string", pattern: "^\\S+$" }, description: "Forge app or bot identities that are agents; a change proposed through one has input.actor.kind agent." },
} satisfies Record<keyof PolicySettings, JsonSchema>);

const sourceGlobs: JsonSchema = { type: "array", minItems: 1, items: { type: "string", pattern: SOURCE_GLOB } };
const hostName = { type: "string", pattern: "^[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)*(:\\d+)?$" } satisfies JsonSchema;
const sourceProxy = map(SOURCE_PROXY_KEYS as (keyof SourceProxy)[], {
  artifactory: hostName,
  nexus: { type: "string", pattern: "^https?://[^/\\s]+/?$" },
  repo: { type: "string", pattern: "^[A-Za-z0-9._-]+$" },
  upstream: hostName,
  host: hostName,
} satisfies Record<keyof SourceProxy, JsonSchema>, { required: ["repo"], oneOf: [{ required: ["artifactory"] }, { required: ["nexus"] }] });
const sourcesFlat = map(SOURCES_KEYS as (keyof SourcesSettings)[], { modules: sourceGlobs, providers: sourceGlobs, proxies: { type: "array", minItems: 1, items: sourceProxy } } satisfies Record<keyof SourcesSettings, JsonSchema>, { minProperties: 1 });
/** One by-root entry: the lists the roots its glob matches are checked against. */
const sourceEntry = map(["modules", "providers"] as (keyof SourceLists)[], { modules: sourceGlobs, providers: sourceGlobs } satisfies Record<keyof SourceLists, JsonSchema>, { minProperties: 1 });
/** `sources` by root glob: each key is a glob to its lists, `default` is the lists for every other root and a root a pull request adds, and `proxies` is repo-wide. */
const sourcesByRoot: JsonSchema = {
  type: "object",
  required: ["default"],
  properties: { default: sourceEntry, proxies: { type: "array", minItems: 1, items: sourceProxy } },
  propertyNames: { type: "string", pattern: "^[^\\s,;'\"]+$" },
  additionalProperties: sourceEntry,
};
const sources: JsonSchema = { anyOf: [sourcesFlat, sourcesByRoot] };

const oidc = map(OIDC_KEYS, {
  plan_role: { type: "string", minLength: 1 },
  apply_role: { type: "string", minLength: 1 },
  audience: { anyOf: [str, map(AUDIENCE_STAGES, { plan: { type: "string", minLength: 1 }, apply: { type: "string", minLength: 1 }, drift: { type: "string", minLength: 1 } })] },
  roles: { type: "object", minProperties: 1, additionalProperties: rolePair },
  gcp: map(["workload_identity_provider", "plan_service_account", "apply_service_account", "token_url", "roles"], {
    workload_identity_provider: pat(WIF_PROVIDER),
    plan_service_account: { type: "string", pattern: "^[^@\\s]+@[^@\\s]+$" },
    apply_service_account: { type: "string", pattern: "^[^@\\s]+@[^@\\s]+$" },
    token_url: { type: "string", pattern: "^https://[^\\s/]+/\\S*$" },
    roles: { type: "object", minProperties: 1, additionalProperties: serviceAccountPair },
  }, { required: ["workload_identity_provider", "plan_service_account", "apply_service_account"] }),
  azure: map(["tenant_id", "subscription_id", "plan_client_id", "apply_client_id", "audience", "roles"], {
    tenant_id: { type: "string", minLength: 1 },
    subscription_id: { type: "string", minLength: 1 },
    plan_client_id: { type: "string", minLength: 1 },
    apply_client_id: { type: "string", minLength: 1 },
    audience: { type: "string", minLength: 1 },
    roles: { type: "object", minProperties: 1, additionalProperties: rolePair },
  }, { required: ["tenant_id", "subscription_id", "plan_client_id", "apply_client_id"] }),
  ephemeral: {
    ...map([...EPHEMERAL_CLOUDS], {
      aws: { type: "string", minLength: 1, description: "An IAM role ARN." },
      gcp: { type: "string", pattern: "^[^@\\s]+@[^@\\s]+$", description: "A service account's email." },
      azure: { type: "string", minLength: 1, description: "An app registration's client id." },
    }, { minProperties: 1 }),
    description: "The identity a pull request's copy applies with, per cloud, when ephemeral is set.",
  },
  apply_trust: { ...enumOf([APPLY_TRUST_CONFIRMED]), description: "separate: the clouds hold the trust config identities prints for the apply identities." },
}, {
  minProperties: 1,
  // AWS takes both roles, or a role per glob.
  dependentRequired: { plan_role: ["apply_role"], apply_role: ["plan_role"] },
  if: { required: ["audience"], not: { required: ["roles"] } },
  then: { required: ["plan_role", "apply_role"] },
});

/** `identity` as a file writes it: `plan` and `apply` hold an identity per cloud, so the older keys beside them are optional here and config.ts checks the pair. */
const stageClouds = map(["aws", "gcp", "azure"], {
  aws: { type: "string", minLength: 1, description: "An IAM role ARN." },
  gcp: { type: "string", pattern: "^[^@\\s]+@[^@\\s]+$", description: "A service account's email." },
  azure: { type: "string", minLength: 1, description: "An app registration's client id." },
}, { minProperties: 1 });
const stageIdentities = {
  plan: { ...stageClouds, description: "The read-only identity plan jobs take, per cloud." },
  apply: { ...stageClouds, description: "The write identity apply jobs take, per cloud." },
};
const oidcProps = oidc.properties as Record<string, JsonSchema>;
const identity: JsonSchema = {
  type: "object",
  minProperties: 1,
  additionalProperties: false,
  properties: {
    ...oidcProps,
    ...stageIdentities,
    gcp: { ...oidcProps.gcp, required: ["workload_identity_provider"] },
    azure: { ...oidcProps.azure, required: ["tenant_id", "subscription_id"] },
  },
};

const decide = map(DECIDE_KEYS, {
  backend: enumOf(DECIDE_BACKENDS),
  url: { type: "string", pattern: "^https?://[^/\\s]+" },
  // A pinned version, never an alias that moves.
  model: { type: "string", minLength: 1, pattern: "^(?![\\s\\S]*(?:^|[-_.])(?:latest|preview)$)" },
  token_env: secret,
  thresholds: map(QUESTION_TYPES, each(QUESTION_TYPES, () => ({ type: "number", exclusiveMinimum: 0, maximum: 1 }))),
}, {
  required: ["backend"],
  allOf: [
    { if: { properties: { backend: { const: "jev" } } }, then: { required: ["token_env"] }, else: { required: ["url"] } },
    { if: { properties: { backend: { const: "laya" } } }, else: { required: ["model"] } },
  ],
});

const dashboards: JsonSchema = {
  anyOf: [
    bool,
    map(DASHBOARD_KEYS, each(DASHBOARD_KEYS, (k) =>
      (DASHBOARD_DURATION_KEYS as readonly string[]).includes(k) ? pat(DURATION)
        : k === "dir" ? { type: "string", pattern: "^(?!/)(?!(?:.*/)?\\.\\.(?:/|$))[^\\r\\n]+$" }
        : { type: "string", pattern: "^[^\\r\\n]+$" })),
  ],
};

const approvalRule = map(APPROVAL_RULE_KEYS, {
  roots: { type: "array", minItems: 1, items: glob, description: "Root globs: a wave with a root one matches takes the rule." },
  count: { ...whole(1), description: "How many distinct people approve the wave's set digest. Default 1." },
  roles: { type: "array", minItems: 1, items: pat(TRUST_ROLE), description: "Each approver counted holds one of these roles in .chant/trust.json at base." },
  not_author: { ...bool, description: "At least one approver counted is not the change's author. Default true; false lets the author count." },
  proven: { ...bool, description: "Only approvers a seal or a review proves count toward count." },
  name: { ...pat(RULE_NAME), description: "The rule's name, shown in its progress line, the plan note and the pending fact." },
} satisfies Record<(typeof APPROVAL_RULE_KEYS)[number], JsonSchema>, { required: ["roots"] });

/** An entry of `approval_rules`: a rule, or an `all`/`any` group of them. config.ts checks how deep groups nest. */
const approvalNode: JsonSchema = {
  anyOf: [
    approvalRule,
    ...["all", "any"].map((kind): JsonSchema => ({
      type: "object",
      properties: {
        name: { ...pat(RULE_NAME), description: "The group's name, shown where its rules stand." },
        [kind]: { type: "array", minItems: 1, items: { $ref: "#/$defs/approval_rule" }, description: kind === "all" ? "The rules and groups the wave needs, every one." : "The rules and groups the wave needs one of." },
      },
      required: [kind],
      additionalProperties: false,
    })),
  ],
};

/** A stage's approval rule or `all`/`any` group, in chant's vocabulary; chant checks the nesting when it folds the pipeline. */
const stageRule: JsonSchema = {
  type: "object",
  properties: {
    name: pat(RULE_NAME),
    count: whole(1),
    roles: { type: "array", minItems: 1, items: pat(TRUST_ROLE) },
    not_author: bool,
    proven: bool,
    roots: { type: "array", minItems: 1, items: glob },
    all: { type: "array", minItems: 1, items: { $ref: "#/$defs/stage_rule" } },
    any: { type: "array", minItems: 1, items: { $ref: "#/$defs/stage_rule" } },
  },
  additionalProperties: false,
};
const stageRules: JsonSchema = { type: "array", minItems: 1, items: ref("stage_rule") };
const share: JsonSchema = { anyOf: [whole(0), { type: "string", pattern: "^[0-9]+(\\.[0-9]+)?%$" }] };
const isoTime: JsonSchema = { type: "string", minLength: 1 };
const zeroToOne: JsonSchema = { type: "number", minimum: 0, maximum: 1 };
const riskQuestions: JsonSchema = {
  type: "array",
  minItems: 1,
  items: { type: "object", required: ["id", "text", "weight"], properties: { id: { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,63}$" }, text: { type: "string", minLength: 1 }, weight: zeroToOne, approve_above: zeroToOne }, additionalProperties: false },
};
const risk = (stage: boolean): JsonSchema => ({
  type: "object",
  properties: { approve_above: { type: "number", minimum: 0, maximum: 1 }, ...(stage ? { approval_rules: { type: "array", minItems: 1, items: ref("stage_rule") } } : { questions: riskQuestions }) },
  additionalProperties: false,
});
const setSecrets: JsonSchema = { type: "object", additionalProperties: { anyOf: [str, { type: "object", additionalProperties: str }] } };
const setConfig: JsonSchema = { type: "object", additionalProperties: str };
const environmentSet: JsonSchema = { type: "object", properties: { imports: strings, config: setConfig, secrets: setSecrets }, additionalProperties: false };
/** One stage hook, chant's wave hook in its vocabulary's words. */
const stageHook: JsonSchema = {
  ...map(STAGE_HOOK_KEYS, {
    command: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
    name: { type: "string", minLength: 1 },
    on_failure: { enum: ["fail", "approve"] },
    per_run: bool,
    targets: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
  }, { required: ["command"] }),
};
const stageHooks: JsonSchema = { ...map(STAGE_HOOK_MOMENTS, Object.fromEntries(STAGE_HOOK_MOMENTS.map((m) => [m, { type: "array", items: stageHook }])) as unknown as Record<(typeof STAGE_HOOK_MOMENTS)[number], JsonSchema>) };
const soakChecks: JsonSchema = { type: "array", minItems: 1, items: { type: "object", required: ["kind"], properties: { kind: { enum: ["http", "prometheus", "cloudwatch-alarm", "command", "health", "drift", "apply", "policy"] }, on_fail: { enum: ["restart", "hold"] } } } };

const ephemeral = map(EPHEMERAL_KEYS as (keyof EphemeralSettings)[], {
  roots: { type: "array", minItems: 1, items: glob },
  ttl: { type: "string", pattern: "^[1-9]\\d*[mhd]$" },
  sweep: whole(5, 60),
  identity: enumOf([...EPHEMERAL_IDENTITIES]),
} satisfies Record<keyof EphemeralSettings, JsonSchema>, { required: ["roots"] });

const environmentOidc = map(["plan_role", "apply_role", "audience", "gcp", "azure"], {
  plan_role: { type: "string", minLength: 1 },
  apply_role: { type: "string", minLength: 1 },
  audience: { type: "string", minLength: 1, pattern: "\\S" },
  gcp: map(["plan_service_account", "apply_service_account"], { plan_service_account: serviceAccount, apply_service_account: serviceAccount }, { required: ["plan_service_account", "apply_service_account"] }),
  azure: map(["plan_client_id", "apply_client_id"], { plan_client_id: { type: "string", minLength: 1 }, apply_client_id: { type: "string", minLength: 1 } }, { required: ["plan_client_id", "apply_client_id"] }),
}, { minProperties: 1, dependentRequired: { plan_role: ["apply_role"], apply_role: ["plan_role"] } });

/** One environment of `environments`. A repo's own file names its roots; a control repo's defaults and projects may hold part of one, merged by name. */
function environment(top: boolean): JsonSchema {
  return map(ENVIRONMENT_KEYS, {
    roots: { type: "array", minItems: 1, items: glob },
    targets: { type: "object", minProperties: 1, propertyNames: pat(COMPONENT_NAME), additionalProperties: repoPath, description: "The root a release applies for each named component in this environment, where two of its roots make the same component." },
    gate: enumOf(GATE_NAMES),
    oidc: environmentOidc,
    // The environment's apply jobs' runner: one runner, or { apply: <runner> }.
    runner: { anyOf: [runnerSpec, map(["apply"], { apply: runnerSpec }, { required: ["apply"] })] },
    parallelism: whole(1),
    forge_environment: pat(FORGE_ENVIRONMENT_NAME),
    // The stage keys of chant's vocabulary page, passed to .chant/pipeline.ts unchanged; chant checks them when it folds the pipeline.
    approval: { ...enumOf(APPROVALS), description: "The stage's approval mode, in place of approval." },
    approval_rules: { ...stageRules, description: "The stage's approval rules, in place of approval_rules: count, roles, not_author, proven and name, and all or any groups." },
    hold: { anyOf: [bool, { type: "object", properties: { reason: str, until: isoTime, description: oneLine }, additionalProperties: false }], description: "A manual hold: no release is promoted into the stage." },
    freeze: { type: "array", items: { type: "object", required: ["from", "until"], properties: { from: isoTime, until: isoTime, reason: str }, additionalProperties: false }, description: "Freeze windows in which no release is promoted into the stage." },
    failure_tolerance: { ...share, description: "The failed runs a wave of many roots lets through before the stage stops: a number, or a share such as 10%." },
    after: { type: "array", minItems: 1, items: pat(ENVIRONMENT_NAME), description: "The stages a release applies in before this one opens." },
    queue: { enum: ["replace"], description: "replace: a newer release waiting replaces an older one." },
    urgent: { type: "object", required: ["role"], properties: { role: pat(TRUST_ROLE) }, additionalProperties: false, description: "The role whose one proven approval passes the stage's gate on an urgent promote." },
    pause_after_rollback: { ...bool, description: "A rollback of the stage pauses it until it is resumed." },
    on_verify_fail: { enum: ["hold", "rollback"], description: "The stage's answer to a failed verify or soak check." },
    canary: { ...bool, description: "The canary stage, whose soak holds every stage after it." },
    soak: {
      type: "object",
      required: ["duration"],
      properties: { duration: soakAfter, checks: soakChecks, overrides: { type: "array", items: { type: "object", required: ["members"], properties: { members: { type: "array", minItems: 1, items: str }, duration: soakAfter, checks: soakChecks }, additionalProperties: false } } },
      additionalProperties: false,
      description: "How long the stage's soak checks must keep passing after its last apply before a release is promoted into the next stage.",
    },
    publish: { type: "object", additionalProperties: { type: "object" }, description: "Release artifacts the stage publishes once it applied: { member, output } or { secret }." },
    reads: { type: "object", additionalProperties: { type: "object", required: ["stage", "artifact"], properties: { stage: pat(ENVIRONMENT_NAME), artifact: str }, additionalProperties: false }, description: "Artifacts of earlier stages the stage's deploy gets in a variable." },
    hooks: { ...stageHooks, description: "Commands the stage's waves run at before-observe, before-plan, after-plan, after-gate, before-apply or after-apply: each a command list with name, on_failure, per_run and targets." },
    agent_steps: { type: "object", additionalProperties: { type: "object", required: ["prompt", "schema"] }, description: "Agent steps of the stage: prompt, schema, reads, command, key_secret, timeout, max_runs and max_cost_usd." },
    risk: { ...risk(true), description: "The stage's risk threshold, and the approval rules an over score adds to its gate." },
    replan_dependents: { type: "array", minItems: 1, items: glob, description: "The roots whose dependents are planned again when an output they read changes, in this stage." },
    config: { ...setConfig, description: "Plain values the stage's jobs get as variables." },
    secrets: { ...setSecrets, description: "Secrets the stage's jobs get as variables, named by where each is kept." },
    imports: { ...strings, description: "The config_sets the environment's set takes first, in order." },
  }, top ? { required: ["roots"] } : {});
}

/** Every setting, with a line for an editor to show. `top` is a repo's own file, where `version` may map root globs. */
function settings(top: boolean): Record<keyof ProjectSettings | (typeof VOCABULARY_KEYS)[number], JsonSchema> {
  return {
    roots: { ...strings, description: "Globs of root directories. Detected when absent." },
    backend_config: { ...inputFiles, description: "Root glob to the -backend-config file or files the root's init takes, relative to the root's directory." },
    var_files: { ...inputFiles, description: "Root glob to the -var-file file or files the root's plan takes, relative to the root's directory." },
    instances: {
      type: "object",
      minProperties: 1,
      propertyNames: pat(/^[^*?[\]{}@\s]+$/),
      additionalProperties: { type: "array", minItems: 2, uniqueItems: true, items: pat(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/) },
      description: "A root directory to the names it runs under: each name is a root called <directory>@<name>.",
    },
    binary: { ...enumOf(BINARIES), description: "The binary the pipeline runs. Detected when absent." },
    version: top
      ? { anyOf: [str, { type: "object", additionalProperties: pat(RELEASE_VERSION) }], description: "The binary's release, or a map of root glob to release." }
      : { ...str, description: "The binary's release." },
    generate: { ...ref("generate"), description: "Backend, provider and version files terragucci generate writes for each plain root." },
    forge: { ...enumOf(FORGES), description: "The forge, for a host terragucci cannot name." },
    url: { ...str, description: "Where the project lives, for a forge not on https or the default port. forge_url is the vocabulary's key for it." },
    forge_url: { ...str, description: "Where the project lives, for a forge not on https or the default port: the vocabulary's key for url, which stays accepted." },
    gate: { ...enumOf(GATE_NAMES), description: "When a wave waits for an approval. on-destroy is an older name for on-destructive." },
    approval: {
      anyOf: [
        enumOf(APPROVALS),
        {
          type: "object",
          additionalProperties: false,
          properties: {
            mode: { ...enumOf(APPROVALS), description: "What counts as a waiting wave's approval." },
            require_signed: { type: "boolean", description: "Refuse an unsigned approval on the ledger, so every ledger approval is tied to the principal who signed it." },
          },
        },
      ],
      description: "What counts as a waiting wave's approval: the mode, or a map with the mode and require_signed.",
    },
    approval_rules: { type: "array", minItems: 1, items: ref("approval_rule"), description: "More approvers, or approvers with a role, for the waves whose roots a glob names, alone or in all and any groups." },
    apply: { ...apply, description: "When a change applies." },
    locks: {
      anyOf: [enumOf(LOCKS), map(["when"], { when: enumOf(LOCKS) }, { required: ["when"] })],
      description: "When a pull request takes its root locks: locks.when, or the value alone.",
    },
    branches: { ...(apply.properties as Record<string, JsonSchema>).branches, description: "The roots a branch applies, by glob: the vocabulary's key for apply.branches, which stays accepted." },
    labels: {
      type: "object",
      minProperties: 1,
      propertyNames: pat(PLAN_LABEL),
      additionalProperties: { type: "array", minItems: 1, items: glob },
      description: "Root globs by pull request label. A pull request that carries one of the labels plans only the roots they match; its apply plans every root the change reaches.",
    },
    waves: {
      type: "object",
      properties: {
        canary: strings,
        jobs: whole(1),
        after: { type: "object", additionalProperties: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } } },
        compose: { type: "boolean" },
        compose_max: whole(2),
      },
      description: "The canary wave, the jobs one wave spreads across, extra apply order, and whether a change's roots apply as one composed run.",
    },
    drift: {
      anyOf: [cron, map(["schedule", "audit_log"], { schedule: str, audit_log: { type: "string", pattern: "^aws(:[a-z]{2}(-[a-z]+)+-\\d+)?$", description: "The cloud audit log drift attribution reads: aws, or aws:<region>." } }, { minProperties: 1 })],
      description: "drift.schedule, the cron of the drift check, and drift.audit_log; or that cron alone, or false.",
    },
    synth: { ...nonBlank, description: "The command that writes the roots before any job reads them." },
    image: {
      anyOf: [
        { type: "string", pattern: "^[^\\s]+$" },
        { ...map(IMAGE_KEYS, { name: { type: "string", pattern: "^[^\\s]+$" }, mirror: { anyOf: [{ const: true }, { type: "string", pattern: "^/" }] }, base: { enum: ["debian", "chainguard"] } }), anyOf: [{ required: ["name"] }, { required: ["base"] }] },
      ],
      description: "The image every job runs in, built FROM terragucci's; as a map, its name, the provider mirror it carries and base, the set of terragucci's images (debian or chainguard).",
    },
    notify: {
      ...map([...NOTIFY_KEYS, "relay_name"], {
        slack: secret,
        teams: secret,
        webhook: secret,
        webhook_key: secret,
        relay: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$" },
        relay_name: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$" },
        relay_key: secret,
      }, {
        minProperties: 1,
        dependentRequired: { webhook: ["webhook_key"], webhook_key: ["webhook"] },
        allOf: [
          { if: { anyOf: [{ required: ["relay"] }, { required: ["relay_name"] }] }, then: { required: ["relay_key"] } },
          { if: { required: ["relay_key"] }, then: { anyOf: [{ required: ["relay"] }, { required: ["relay_name"] }] } },
          { if: { anyOf: [{ required: ["relay"] }, { required: ["relay_name"] }] }, then: { anyOf: [{ required: ["slack"] }, { required: ["teams"] }] } },
        ],
      }),
      description: "The secrets holding Slack, Teams or webhook addresses, the relay's name, and the secret holding the key its buttons are signed with.",
    },
    cost: {
      anyOf: [{ const: true }, map(COST_KEYS, {
        key_secret: secret,
        command: nonBlank,
        format: { ...enumOf(COST_FORMATS), description: "The JSON cost.command prints: infracost (the default), or chant, { monthlyDelta, monthlyTotal?, pastMonthlyTotal?, currency? }. chant needs a command." },
        currency: { type: "string", pattern: CURRENCY.source, description: "The currency the amounts are in, as a three-letter code. Unset, the estimate's own, else USD." },
        approve_above: { type: "number", minimum: 0 },
      })],
      description: "Cost estimates per root in the plan note.",
    },
    comments: { ...cron, description: "GitLab only: the cron of the comments schedule, or false." },
    rollouts: top
      ? {
          anyOf: [
            nonBlank,
            { const: false },
            map(ROLLOUTS_KEYS, {
              schedule: nonBlank,
              watch: {
                type: "array",
                minItems: 1,
                items: {
                  ...map(WATCH_KEYS, {
                    module: nonBlank,
                    provider: nonBlank,
                    follow: { type: "array", minItems: 1, uniqueItems: true, items: enumOf(FOLLOW_BUMPS) },
                    min_age: { type: "string", pattern: "^[1-9]\\d*[mhd]$" },
                  }),
                  oneOf: [{ required: ["module"] }, { required: ["provider"] }],
                },
                description: "Module and provider globs whose newer releases start a rollout, with the bumps to follow and the age a release reaches first.",
              },
              soak: {
                anyOf: [
                  soakAfter,
                  {
                    ...map(SOAK_KEYS, {
                      duration: soakAfter,
                      checks: rolloutSoakChecks,
                      after: { ...soakAfter, description: "The earlier spelling of duration, still read." },
                      conditions: { ...soakConditions, description: "The earlier spelling of checks, each condition a check that holds on a failure; still read." },
                      overrides: {
                        type: "array",
                        minItems: 1,
                        items: {
                          ...map(SOAK_OVERRIDE_KEYS, { module: nonBlank, provider: nonBlank, duration: soakAfter, checks: rolloutSoakChecks, after: soakAfter, conditions: soakConditions }),
                          oneOf: [{ required: ["module"] }, { required: ["provider"] }],
                          anyOf: [{ required: ["duration"] }, { required: ["checks"] }, { required: ["after"] }, { required: ["conditions"] }],
                        },
                        description: "Per module or provider glob: the first rule that names the rollout sets its wait, its conditions, or both.",
                      },
                    }, { anyOf: [{ required: ["duration"] }, { required: ["after"] }] }),
                  },
                ],
                description: "How long a wave applied before the next one opens, and the checks that must pass on its roots meanwhile, in the words of environments.<name>.soak.",
              },
              repositories: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", pattern: ROLLOUTS_REPOSITORY.source }, description: "The other repositories on this forge a rollout moves pins in, such as acme/orders." },
              canary: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", pattern: ROLLOUTS_REPOSITORY.source }, description: "The repositories of that list whose roots move in the first wave." },
              token_env: { ...secret, description: "The secret whose token opens a rollout's pull requests. Default: token_env." },
            }, { required: ["schedule"] }),
          ],
          description: "A cron schedule for the job that opens each rollout's next wave, or false; or a map of that schedule, the watch rules, the soak and the other repositories.",
        }
      : { const: false, description: "A single repo's key; a control repo runs terragucci respond rollout itself." },
    control: {
      ...map(CONTROL_KEYS, {
        repo: { type: "string", pattern: "^[^/\\s]+(/[^/\\s]+){2,}$" },
        op: pat(CONTROL_NAME),
        forge: enumOf(FORGES),
        member: pat(CONTROL_NAME),
        token_env: secret,
        read_token_env: secret,
        ref: pat(CONTROL_REF),
        release: { ...bool, description: "The dispatch carries the release digest the applied commit was cut into, so a downstream run reads that release's artifacts." },
      }, { required: ["repo", "op"] }),
      description: "The control repo to tell after the default branch's apply succeeds; it runs this repo's dependents.",
    },
    templates: {
      ...map(TEMPLATES_KEYS, {
        registry: { type: "string", pattern: "^https?://[^\\s/]+" },
        apps: { type: "string", pattern: "^(?!/)(?!.*(^|/)\\.\\.(/|$))(?!.*//)(?!.*/$).*\\{name\\}" },
        require: enumOf(TEMPLATES_REQUIRE),
        token_env: { ...secret, description: "The secret whose token opens a request's pull request. Default: token_env." },
      }),
      description: "Apps from templates: the registry whose catalog lists them, the path of a requested app's root, and the attestation a version needs.",
    },
    gitlab: { ...map(TOKEN_PROTECTION_KEYS, { token: enumOf(TOKEN_PROTECTIONS) }), description: "GitLab only: how the project keeps its forge token." },
    runtime: { ...enumOf(RUNTIMES), description: "Where the stages run: forge, the forge's CI, or prow, ProwJobs on a Prow installation." },
    prow: {
      ...map(PROW_KEYS, {
        config_repo: { type: "string", pattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", description: "The repository whose job config holds the jobs, when it is not this one." },
        path: { type: "string", pattern: "\\.ya?ml$", description: "Where init writes the job config. Default prow/terragucci.yaml." },
        cluster: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$", description: "The build cluster of the checks presubmit, which holds no credential. Default default." },
        trusted_cluster: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$", description: "The build cluster of the plan, apply and drift jobs." },
        namespace: pat(DNS_SUBDOMAIN),
        service_accounts: {
          type: "object",
          properties: { plan: pat(DNS_SUBDOMAIN), apply: pat(DNS_SUBDOMAIN) },
          required: ["plan", "apply"],
          additionalProperties: false,
          description: "The pods' service accounts on the trusted cluster: read-only for plan and drift, write for apply.",
        },
        token_secret: {
          type: "object",
          properties: { name: pat(DNS_SUBDOMAIN), key: { type: "string", pattern: "^[-._a-zA-Z0-9]+$" } },
          required: ["name"],
          additionalProperties: false,
          description: "The Secret on the trusted cluster with the GitHub token the jobs there post with.",
        },
        plan_before_merge: { ...bool, description: "A plan presubmit on the trusted cluster for pull requests from this repository." },
        deck: { type: "string", pattern: "^https?://[^\\s/?#]+", description: "Deck's address, so the report and the notes link each job." },
      }, { required: ["trusted_cluster", "service_accounts", "token_secret"] }),
      description: "With runtime: prow: the build clusters, the pods' service accounts, the token's Secret and where the job config goes.",
    },
    reports: {
      type: "object",
      properties: { bucket: str, endpoint: {}, prefix: {}, url: { type: "string", pattern: "^https?://[^\\s?#]+$" }, role: { type: "string", pattern: "^arn:aws[\\w-]*:iam::\\d{12}:role/\\S+$" } },
      required: ["bucket"],
      description: "A bucket for plan reports: s3://, gs:// or az://.",
    },
    token_env: { ...str, description: "The environment variable holding the forge token." },
    env: { type: "object", additionalProperties: str, description: "Environment variables every job gets. Values only, never secrets." },
    runner: {
      anyOf: [
        runnerSpec,
        {
          type: "object",
          minProperties: 1,
          not: { required: ["group"] },
          propertyNames: enumOf(JOB_STAGE_KEYS),
          properties: { apply: { anyOf: [runnerSpec, map(["require", "group", "labels"], { require: enumOf(["ephemeral"]), group: nonBlank, labels: { type: "array", minItems: 1, uniqueItems: true, items: pat(JOB_LABEL) } }, { required: ["require"] })] } },
          additionalProperties: runnerSpec,
        },
      ],
      description: "The runner each job runs on: a label, a list of labels, a GitHub runner group, or one per stage. apply also takes require: ephemeral, so an apply job refuses a runner that was not started for it.",
    },
    pass: {
      ...map(PASS_KEYS, {
        secrets: { type: "array", minItems: 1, uniqueItems: true, items: passName },
        vars: { type: "array", minItems: 1, uniqueItems: true, items: passName },
      }, { minProperties: 1 }),
      description: "Names of CI secrets and variables the plan, apply and drift jobs get.",
    },
    telemetry: {
      ...map(TELEMETRY_KEYS, {
        endpoint: { type: "string", pattern: OTLP_ENDPOINT.source, description: "The collector's OTLP/HTTP base URL. The jobs get it as OTEL_EXPORTER_OTLP_ENDPOINT, unless env sets that." },
        headers_secret: secret,
        trace_url: { type: "string", pattern: "^https?://\\S*\\{trace_id\\}\\S*$" },
      }, { minProperties: 1 }),
      description: "The collector the runs are sent to, the secret holding OTLP headers, and a trace link with {trace_id}.",
    },
    tips: { ...bool, description: "Tips in the plan note." },
    modules: { ...modules, description: "Module publishing, attestation and the module registry." },
    oidc: { ...oidc, description: "Cloud identities the jobs take over OIDC: a read-only one for plan, a write one for apply. identity is the vocabulary's key for it." },
    identity: { ...identity, description: "Cloud identities the jobs take over OIDC: identity.plan.<cloud> and identity.apply.<cloud>. oidc, and plan_role and apply_role in it, stay accepted." },
    parallelism: { ...whole(1), description: "How many roots of one dependency layer plan at once." },
    terragrunt: { ...terragrunt, description: "Terragrunt settings." },
    atmos: { ...map(ATMOS_KEYS, { version: { type: "string", pattern: "^\\d+\\.\\d+\\.\\d+(-[0-9A-Za-z.]+)?$" } }), description: "Atmos settings." },
    policy: { ...policy, description: "Policy checks over each plan." },
    sources: { ...sources, description: "Globs of the module sources and provider addresses a root may use, checked before init, for every root or, as a map of root glob to those lists with a default, by root." },
    check: { ...map(CHECK_KEYS, { pre_commit: bool }), description: "What tf-check runs beyond its own checks: the repo's pre-commit hooks." },
    evidence: {
      ...map(EVIDENCE_KEYS, {
        identity: { ...enumOf(["oidc"]), description: "oidc: sign keyless from each job's OIDC token." },
        audience: { type: "string", pattern: "^[\\x21-\\x7e]+$", description: "With identity: the token's audience. Default sigstore." },
        runner_key_secret: { ...secret, description: "The secret or CI/CD variable holding the runner key." },
        local: { ...bool, description: "true: a check hook proven on a person's machine is skipped in CI." },
      }),
      description: "The runner identity the jobs sign check evidence with: identity oidc, or runner_key_secret.",
    },
    comment_allow: {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      properties: Object.fromEntries([...COMMENT_ALLOW_COMMANDS, "default"].map((k) => [k, { type: "array", minItems: 1, items: { type: "string", pattern: COMMENT_ALLOW_PATTERN } }])),
      description: "Who may run each comment command, beyond write access: logins and team:<org>/<team> entries per command, and default for the rest. Read from the default branch.",
    },
    atlantis_comments: { ...bool, description: "Read atlantis plan and atlantis apply comments as terragucci's." },
    respond: {
      ...map([...Object.keys(RESPONSES), "commit"], { ...each(Object.keys(RESPONSES), (event) => enumOf(RESPONSES[event as keyof typeof RESPONSES])), commit: { ...bool, description: "Answer /terragucci fmt on a pull request with a commit of what the formatter changes. comment_allow.commit limits who may ask. fmt is the response to a push whose check found formatting." } }),
      description: "The response to each pipeline event, and commit, the comment that commits formatting.",
    },
    agent: {
      ...map(AGENT_KEYS, {
        via: enumOf(AGENT_VIA),
        token_env: { type: "string", minLength: 1 },
        login: { type: "string", pattern: AGENT_LOGIN.source, description: "The forge login agent.token_env's token acts as. No approval by it counts." },
        comment: agentRun,
        drift: agentRun,
        alert: agentFactsRun,
        "apply-failed": agentFactsRun,
        "verify-failed": agentFactsRun,
        schedule: agentScheduleRun,
        "wave-refused": map(AGENT_WAVE_REFUSED_KEYS, { command: oneLine, key_secret: secret, timeout: whole(1), max_runs: whole(1), max_cost_usd: { type: "number", exclusiveMinimum: 0 } }),
      }, { anyOf: [{ required: ["via", "token_env"] }, { required: ["wave-refused"], maxProperties: 1 }] }),
      description: "The coding agent behind /terragucci agent, the drift agent, the agents that start from a production alert, a failed apply, a failed verify or soak, or a schedule, and the model behind respond.wave-refused: summary.",
    },
    review: {
      ...map(REVIEW_KEYS, {
        agent: bool,
        command: oneLine,
        key_secret: secret,
        instructions: { type: "string", pattern: "^(?:\\./)?(?!/)[A-Za-z0-9_./-]+$" },
        timeout: whole(1),
      }, { anyOf: [{ maxProperties: 0 }, { required: ["agent"] }] }),
      description: "A model's review of each pull request's intent against its plan.",
    },
    decide: { ...decide, description: "The typed-decision service." },
    audit_region: { type: "string", pattern: "^[a-z]{2}(-[a-z]+)+-\\d+$", description: "The AWS region whose CloudTrail drift attribution reads: drift.audit_log: aws:<region> says the same." },
    audit_log_group: { type: "string", pattern: "^[A-Za-z0-9._\\-/#]{1,512}$", description: "The CloudWatch Logs group a CloudTrail trail delivers the state buckets' S3 data events to; terragucci audit record reads it to name who wrote a state version no wave or migration recorded." },
    dashboards: { ...dashboards, description: "Dashboards and alert rules written next to the pipeline." },
    own_jobs: {
      anyOf: [
        { type: "string", pattern: "^(?!/)(?!(?:.*/)?\\.\\.(?:/|$)).*\\.ya?ml$" },
        { type: "object", minProperties: 1, propertyNames: pat(OWN_JOB_NAME), additionalProperties: { type: "object", minProperties: 1 } },
      ],
      description: "Jobs of your own, in the forge's syntax, or the path of a YAML file holding them.",
    },
    ephemeral: { ...ephemeral, description: "Roots each pull request gets a copy of." },
    secrets: { type: "array", minItems: 1, items: secretSource, description: "Values a root's binary gets from a cloud's secret store, fetched at job time with the root's own identity." },
    environments: {
      type: "object",
      minProperties: 1,
      propertyNames: { ...pat(ENVIRONMENT_NAME), not: { anyOf: [{ enum: ["default", "decide"] }, { pattern: "^share-[0-9]+$" }] } },
      additionalProperties: environment(top),
      description: "Named environments: each one's root globs, and its gate, identities, apply runner, parallelism and forge environment, and the keys of its stage.",
    },
    promotion: {
      type: "array",
      minItems: 2,
      uniqueItems: true,
      items: pat(ENVIRONMENT_NAME),
      description: "The order a release moves through the environments, first to last: names of environments, each once. With it, terragucci init and terragucci ci write .chant/pipeline.ts.",
    },
    risk: { ...risk(false), description: "risk.approve_above: the change risk score above which a wave needs an approval of its own. risk.questions: questions the pull request's review answers from 0 to 1, each with its weight in the score." },
    replan_dependents: { type: "array", minItems: 1, items: glob, description: "The roots whose dependents are planned again when an output they read changes after an apply." },
    config_sets: { type: "object", additionalProperties: environmentSet, description: "Shared sets of config and secrets that environments import." },
    release: { type: "object", properties: { cut: bool, label: str, first: str }, additionalProperties: false, description: "Whether a merge cuts a release, its label, and the version an auto cut starts from in a repo with no release." },
    promote: { type: "object", properties: { approval: enumOf(PROMOTE_APPROVALS) }, additionalProperties: false, description: "promote.approval: what one approval of a promote covers. per-wave (the default): each wave's plan. promotion: the plans of every wave of the stage. pull-request: the merged pull request's approval of the plans it named." },
    recheck: { type: "object", required: ["schedule"], properties: { schedule: str }, additionalProperties: false, description: "The cron line a promotion a soak holds is tried again on." },
  };
}

/** The settings of a control repo's `defaults` or one of its `projects`. */
function projectEntry(): JsonSchema {
  return { type: "object", properties: settings(false), additionalProperties: false };
}

/** The JSON Schema of terragucci.yml. */
export function configSchema(): JsonSchema {
  const own = settings(true);
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: CONFIG_SCHEMA_URL,
    title: "terragucci.yml",
    description: "One repo's settings, or a control repo's defaults and projects. https://intentius.io/terragucci/reference/config/",
    type: ["object", "null"],
    properties: {
      ...own,
      defaults: { ...ref("project"), not: { anyOf: [{ required: ["url"] }, { required: ["forge_url"] }] }, description: "Settings every project takes, under its own." },
      projects: {
        type: "object",
        propertyNames: { pattern: "^(?:https?://)?[^/]+(?:/[^/]+){2,}/*$" },
        additionalProperties: nullable(ref("project")),
        description: "<host>/<owner>/<name> to that project's settings.",
      },
    },
    additionalProperties: false,
    dependentRequired: { defaults: ["projects"] },
    // A control repo keeps shared settings under defaults.
    if: { required: ["projects"] },
    then: { propertyNames: enumOf(["defaults", "projects"]) },
    $defs: {
      project: projectEntry(),
      generate: generateLevel(true),
      generate_level: generateLevel(false),
      stage_rule: stageRule,
      approval_rule: approvalNode,
      hcl_value: {
        anyOf: [{ type: ["string", "number", "boolean"] }, { type: "array", items: ref("hcl_value") }, { type: "object", additionalProperties: ref("hcl_value") }],
      },
    },
  };
}

// ── validation ───────────────────────────────────────────────────────────────

const isMap = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function hasType(v: unknown, t: string): boolean {
  if (t === "integer") return Number.isInteger(v);
  return typeOf(v) === t;
}

const canonical = (v: unknown): string => JSON.stringify(v, (_k, x) => (isMap(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

/**
 * The places `value` does not match `schema`: the subset of JSON Schema 2020-12
 * configSchema uses. Each problem is `<path>: <why>`.
 */
export function schemaProblems(schema: JsonSchema, value: unknown, root: JsonSchema = schema, path = "config"): string[] {
  const out: string[] = [];
  const s = schema;
  if (typeof s.$ref === "string") {
    const target = (root.$defs as Record<string, JsonSchema>)[s.$ref.replace("#/$defs/", "")];
    if (!target) throw new Error(`config schema: no ${s.$ref}`);
    out.push(...schemaProblems(target, value, root, path));
  }
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
    if (!types.some((t) => hasType(value, t))) return [...out, `${path}: must be ${types.join(" or ")}`];
  }
  if ("const" in s && canonical(value) !== canonical(s.const)) out.push(`${path}: must be ${JSON.stringify(s.const)}`);
  if (Array.isArray(s.enum) && !s.enum.some((e) => canonical(e) === canonical(value))) out.push(`${path}: must be one of ${s.enum.join(", ")}`);
  if (typeof value === "string") {
    if (typeof s.minLength === "number" && [...value].length < s.minLength) out.push(`${path}: must not be empty`);
    if (typeof s.pattern === "string" && !new RegExp(s.pattern, "u").test(value)) out.push(`${path}: does not match ${s.pattern}`);
  }
  if (typeof value === "number") {
    if (typeof s.minimum === "number" && value < s.minimum) out.push(`${path}: must be ${s.minimum} or more`);
    if (typeof s.maximum === "number" && value > s.maximum) out.push(`${path}: must be ${s.maximum} or less`);
    if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum) out.push(`${path}: must be more than ${s.exclusiveMinimum}`);
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems) out.push(`${path}: must list at least ${s.minItems}`);
    if (s.uniqueItems === true && new Set(value.map(canonical)).size !== value.length) out.push(`${path}: lists an item twice`);
    if (isMap(s.items)) value.forEach((x, i) => out.push(...schemaProblems(s.items as JsonSchema, x, root, `${path}[${i}]`)));
  }
  if (isMap(value)) {
    const keys = Object.keys(value);
    const props = (s.properties ?? {}) as Record<string, JsonSchema>;
    if (typeof s.minProperties === "number" && keys.length < s.minProperties) out.push(`${path}: must set at least ${s.minProperties} key(s)`);
    if (typeof s.maxProperties === "number" && keys.length > s.maxProperties) out.push(`${path}: must set at most ${s.maxProperties} key(s)`);
    for (const k of (s.required ?? []) as string[]) if (!(k in value)) out.push(`${path}.${k}: is required`);
    for (const [k, needs] of Object.entries((s.dependentRequired ?? {}) as Record<string, string[]>)) {
      if (k in value) for (const n of needs) if (!(n in value)) out.push(`${path}.${n}: is required with ${k}`);
    }
    for (const k of keys) {
      const at = `${path}.${k}`;
      if (isMap(s.propertyNames)) for (const p of schemaProblems(s.propertyNames, k, root, at)) out.push(`${at}: is not a key here (${p.slice(at.length + 2)})`);
      if (k in props) out.push(...schemaProblems(props[k], value[k], root, at));
      else if (s.additionalProperties === false) out.push(`${at}: is not a setting`);
      else if (isMap(s.additionalProperties)) out.push(...schemaProblems(s.additionalProperties, value[k], root, at));
    }
  }
  const sub = (x: JsonSchema): string[] => schemaProblems(x, value, root, path);
  for (const x of (s.allOf ?? []) as JsonSchema[]) out.push(...sub(x));
  if (Array.isArray(s.anyOf)) {
    const each = (s.anyOf as JsonSchema[]).map(sub);
    if (!each.some((p) => p.length === 0)) out.push(...each.reduce((a, b) => (b.length < a.length ? b : a)));
  }
  if (Array.isArray(s.oneOf)) {
    const passing = (s.oneOf as JsonSchema[]).filter((x) => sub(x).length === 0).length;
    if (passing !== 1) out.push(`${path}: must match exactly one of ${(s.oneOf as JsonSchema[]).map((x) => JSON.stringify(x)).join(", ")}`);
  }
  if (isMap(s.not) && sub(s.not).length === 0) out.push(`${path}: must not match ${JSON.stringify(s.not)}`);
  if (isMap(s.if)) {
    const branch = sub(s.if).length === 0 ? s.then : s.else;
    if (isMap(branch)) out.push(...sub(branch));
  }
  return out;
}

/** The problems configSchema finds in a parsed config. */
export function configSchemaProblems(config: unknown): string[] {
  return schemaProblems(configSchema(), config);
}
