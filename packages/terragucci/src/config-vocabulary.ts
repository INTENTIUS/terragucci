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
 * | `identity` | `oidc` |
 * | `forge_url` | `url` |
 * | `notify.relay_name` | `notify.relay` |
 * | `apply.runtime.on` | `apply.runtime.name` |
 */

import { normaliseProductConfig, type NormaliseProblem, type SpellingMove } from "@intentius/chant/product/config-normalise";

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The keys of the vocabulary that terragucci spelled another way, as terragucci reads them. */
export const VOCABULARY_KEYS = ["identity", "forge_url", "branches"] as const;

/** `locks` and `drift` take a map of one key, where an earlier file wrote the value alone. */
const alone = (_: unknown, parent: Record<string, unknown>): boolean => Object.keys(parent).length === 1;

/** Each vocabulary key, and the spelling the rest of terragucci reads. */
const RULES: readonly SpellingMove[] = [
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
  /** A line for each earlier spelling, naming the key. */
  warnings: string[];
  /** A line for each key set beside its earlier spelling. The config is refused when there is one. */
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
    warnings: [...lines("earlier"), ...runtime.filter((r) => !r.both).map((r) => `${r.path} is accepted as apply.runtime.on, the vocabulary's key`)],
    pairs: [...lines("pair"), ...runtime.filter((r) => r.both).map((r) => `${r.path} and apply.runtime.on are both set; set apply.runtime.on alone`)],
  };
}

/** Each `apply.runtime.name` in the settings, for a chant whose vocabulary does not list it as an earlier spelling of `on`. */
function runtimeNames(raw: Record<string, unknown>): { path: string; both: boolean }[] {
  const { defaults, projects, ...rest } = raw;
  const maps: [string, unknown][] = [["", rest], ["defaults.", defaults], ...(isObject(projects) ? Object.entries(projects).map(([k, v]): [string, unknown] => [`projects["${k}"].`, v]) : [])];
  return maps.flatMap(([at, s]) => {
    const runtime = isObject(s) && isObject(s.apply) ? s.apply.runtime : undefined;
    return isObject(runtime) && runtime.name !== undefined ? [{ path: `${at}apply.runtime.name`, both: runtime.on !== undefined }] : [];
  });
}
