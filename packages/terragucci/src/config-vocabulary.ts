/**
 * terragucci.yml against chant's product vocabulary (the page "CI Product
 * Config Keys"): each setting has one key there, and terragucci keeps reading
 * the spelling it used before. chant's `normaliseProductConfig` does
 * the checking and the moving: an earlier spelling is a warning that names the key, and a
 * spelling set beside its key is an error. The rules here name the spelling the
 * rest of terragucci reads, so one shape reaches the checks, the pipeline and
 * the jobs.
 *
 * | Key | Earlier spelling, still read |
 * |---|---|
 * | `gate: on-destructive` | `gate: on-destroy` |
 * | `branches.<branch>` | `apply.branches` |
 * | `locks.when` | `locks: <when>` |
 * | `drift.schedule` | `drift: <cron>` |
 * | `drift.audit_log: aws:<region>` | `audit_region: <region>` |
 * | `identity` | `oidc` |
 * | `identity.plan.aws`, `identity.apply.aws` | `identity.plan_role`, `identity.apply_role` |
 * | `identity.plan.gcp`, `identity.apply.gcp` | `identity.gcp.plan_service_account`, `.apply_service_account` |
 * | `identity.plan.azure`, `identity.apply.azure` | `identity.azure.plan_client_id`, `.apply_client_id` |
 * | `forge_url` | `url` |
 * | `notify.relay_name` | `notify.relay` |
 * | `apply.runtime.on` | `apply.runtime.name` |
 */

import { normaliseProductConfig, type NormaliseProblem, type SpellingRule } from "@intentius/chant/product/config-normalise";

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The keys of the vocabulary that terragucci spelled another way, as terragucci reads them. */
export const VOCABULARY_KEYS = ["identity", "forge_url", "branches"] as const;

/** `locks` and `drift` take a map of one key, where an earlier file wrote the value alone. */
const alone = (_: unknown, parent: Record<string, unknown>): boolean => Object.keys(parent).length === 1;

/** Where terragucci reads each stage's identity in each cloud. */
const STAGE_IDENTITY = {
  aws: { plan: ["plan_role"], apply: ["apply_role"] },
  gcp: { plan: ["gcp", "plan_service_account"], apply: ["gcp", "apply_service_account"] },
  azure: { plan: ["azure", "plan_client_id"], apply: ["azure", "apply_client_id"] },
} as const;
const IDENTITY_STAGES = ["plan", "apply"] as const;

const at = (map: Record<string, unknown>, path: readonly string[]): unknown => path.reduce<unknown>((v, k) => (isObject(v) ? v[k] : undefined), map);

/** The identity map of a settings map, under either key. */
const identityMaps = (s: Record<string, unknown>): { path: string; map: Record<string, unknown> }[] => (["identity", "oidc"] as const).flatMap((k) => (isObject(s[k]) ? [{ path: k, map: s[k] }] : []));

/** `plan: { aws: <role> }` onto the key terragucci reads it at. An identity it cannot place stays, and `stageIdentityProblems` names it. */
function placeStageIdentities(s: Record<string, unknown>): void {
  for (const { map } of identityMaps(s)) {
    for (const stage of IDENTITY_STAGES) {
      const clouds = map[stage];
      if (!isObject(clouds)) continue;
      for (const [cloud, paths] of Object.entries(STAGE_IDENTITY)) {
        const value = clouds[cloud];
        if (value === undefined) continue;
        const path = paths[stage];
        const parent = path.length === 1 ? map : isObject(map[path[0]]) ? (map[path[0]] as Record<string, unknown>) : (map[path[0]] = {});
        parent[path.at(-1)!] = value;
        delete clouds[cloud];
      }
      if (Object.keys(clouds).length === 0) delete map[stage];
    }
  }
}

/** What stops a stage's identities from being read: a cloud terragucci has none for, or one set in both spellings. */
function stageIdentityProblems(s: Record<string, unknown>): string[] {
  return identityMaps(s).flatMap(({ path, map }) =>
    IDENTITY_STAGES.flatMap((stage) => {
      const clouds = map[stage];
      if (clouds === undefined) return [];
      if (!isObject(clouds)) return [`${path}.${stage} must be a map of cloud (${Object.keys(STAGE_IDENTITY).join(", ")}) to the identity the ${stage} stage takes there`];
      return Object.keys(clouds).flatMap((cloud) => {
        const older = STAGE_IDENTITY[cloud as keyof typeof STAGE_IDENTITY]?.[stage];
        if (!older) return [`${path}.${stage}.${cloud} is not a cloud (clouds: ${Object.keys(STAGE_IDENTITY).join(", ")})`];
        return at(map, older) === undefined ? [] : [`${path}.${stage}.${cloud} and ${path}.${older.join(".")} are both set; set ${path}.${stage}.${cloud} alone`];
      });
    }),
  );
}

/** `drift.audit_log: aws:eu-west-1` as the region the CloudTrail read takes, and `aws` as the CLI's own. Any other value stays, for the check to name. */
function placeAuditLog(s: Record<string, unknown>): void {
  if (!isObject(s.drift) || s.drift.audit_log === undefined) return;
  const { audit_log: log, ...rest } = s.drift;
  if (log !== "aws") s.audit_region = typeof log === "string" && log.startsWith("aws:") ? log.slice("aws:".length) : log;
  if (Object.keys(rest).length > 0) s.drift = rest;
  else delete s.drift;
}

/** Each vocabulary key, and the spelling the rest of terragucci reads. */
const RULES: readonly SpellingRule[] = [
  placeStageIdentities,
  placeAuditLog,
  { from: "identity", to: "oidc" },
  { from: "forge_url", to: "url" },
  { from: "branches", to: "apply.branches", if: isObject },
  { from: "locks.when", to: "locks", if: alone },
  { from: "drift.schedule", to: "drift", if: alone },
  { from: "notify.relay_name", to: "notify.relay" },
  // The one earlier spelling moved onto its key: the rest of terragucci reads `on`.
  { from: "apply.runtime.name", to: "apply.runtime.on" },
];

/** A finding as a line: where it is, what it says. The key is the one the line names. */
const line = (p: NormaliseProblem): string => `${p.path} ${p.message}`;

export interface VocabularyReading {
  /** The config with each vocabulary key moved onto the spelling the rest of terragucci reads. */
  config: Record<string, unknown>;
  /** A line for each earlier spelling, naming the key, and for each setting terragucci does not act on. */
  warnings: string[];
  /** A line for each key set beside its earlier spelling, and for each stage identity in no cloud terragucci has. The config is refused when there is one. */
  pairs: string[];
}

/**
 * A parsed config read against chant's vocabulary. chant's findings for the
 * values are not here: terragucci's own checks word those.
 */
export function readVocabulary(raw: Record<string, unknown>): VocabularyReading {
  const { config, problems } = normaliseProductConfig(raw, { product: "terragucci", layout: "projects", rules: RULES, whenBoth: "from" });
  const lines = (kind: NormaliseProblem["kind"]): string[] => problems.filter((p) => p.kind === kind).map(line);
  const runtime = runtimeNames(raw).filter(({ path }) => !problems.some((p) => p.path === path));
  return {
    config,
    warnings: [...lines("earlier"), ...lines("unsupported"), ...runtime.filter((r) => !r.both).map((r) => `${r.path} is accepted as apply.runtime.on, the vocabulary's key`)],
    pairs: [...lines("pair"), ...settingsMaps(raw).flatMap(([where, s]) => stageIdentityProblems(s).map((p) => `${where}${p}`)), ...runtime.filter((r) => r.both).map((r) => `${r.path} and apply.runtime.on are both set; set apply.runtime.on alone`)],
  };
}

/** The settings maps of a config, each with what its keys' paths start with: the file's own, the defaults and each project's. */
function settingsMaps(raw: Record<string, unknown>): [string, Record<string, unknown>][] {
  const { defaults, projects, ...rest } = raw;
  const maps: [string, unknown][] = [["", rest], ["defaults.", defaults], ...(isObject(projects) ? Object.entries(projects).map(([k, v]): [string, unknown] => [`projects["${k}"].`, v]) : [])];
  return maps.filter((m): m is [string, Record<string, unknown>] => isObject(m[1]));
}

/** Each `apply.runtime.name` in the settings, for a chant whose vocabulary does not list it as an earlier spelling of `on`. */
function runtimeNames(raw: Record<string, unknown>): { path: string; both: boolean }[] {
  return settingsMaps(raw).flatMap(([at, s]) => {
    const runtime = isObject(s.apply) ? s.apply.runtime : undefined;
    return isObject(runtime) && runtime.name !== undefined ? [{ path: `${at}apply.runtime.name`, both: runtime.on !== undefined }] : [];
  });
}
