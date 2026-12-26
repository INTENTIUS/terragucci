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
  return { config, warnings: lines("earlier"), pairs: lines("pair") };
}
