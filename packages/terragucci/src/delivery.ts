/**
 * Whether the workflows a repo has committed deliver as terragucci.yml now
 * asks (terragucci issue 1600): an apply on merge, or an apply from a
 * release. `apply.when` is `release` where `promotion` is set and the key is
 * not, so a repo that leaves it out may have workflows that apply on merge
 * until `terragucci init` writes them again. `terragucci ci`, `ci --check`,
 * `init` and `config check` print the lines here, which name the key that
 * keeps the committed mode.
 *
 * The committed mode is read from `.chant/pipeline.ts`, then from the
 * workflow: a pipeline terragucci ci already wrote for releases beside a
 * workflow that still has wave jobs applies on merge. A repo with neither
 * file has no mode, so nothing changes for it.
 *
 * A repo that leaves `apply.when` out and uses something only a merge's waves
 * carry stays on merge, with a notice (delivery).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PIPELINE_FILE } from "@intentius/chant/pipeline";
import { applyGroups } from "./cloud-identity";
import { applyWhenOf, mergeOnlySettings, type MergeOnly, type ProjectSettings } from "./config";
import { MIGRATIONS_DIR } from "./migrate";
import { committedLayers, committedPipeline, deliversByRelease, pipelineWrittenByTerragucci, rootsOutsidePromotion, rootTargets } from "./pipeline";
import { PIPELINE_PATHS } from "./render";

/** The page that says how an existing repo moves to releases. */
export const MOVE_GUIDE = "https://intentius.io/terragucci/guides/choose-when-to-apply/#move-an-existing-repository-to-releases";

export interface DeliveryChange {
  from: "merge" | "release";
  to: "merge" | "release";
  /** The setting that keeps the committed mode. */
  keep: string;
  /** The lines to print, the first one naming the change. */
  lines: string[];
}

/** How the committed files deliver, or undefined when none say. */
export function committedDelivery(repo: string): "merge" | "release" | undefined {
  const workflow = Object.values(PIPELINE_PATHS).map((p) => join(repo, p)).find((p) => existsSync(p));
  const waves = workflow !== undefined && /^ {0,2}apply-wave-1:/m.test(readFileSync(workflow, "utf-8"));
  if (waves) return "merge";
  if (!existsSync(join(repo, PIPELINE_FILE))) return undefined;
  return deliversByRelease(committedPipeline(repo)) ? "release" : "merge";
}

/**
 * The change the config makes to how the committed files deliver, or undefined
 * when they agree. An apply before merge is a mode of its own and no part of
 * this. With `control` the settings are a control repo's for the project
 * checked out at `repo`, and the lines say so.
 */
export function deliveryChange(repo: string, settings: Pick<ProjectSettings, "apply" | "promotion">, o: { control?: boolean } = {}): DeliveryChange | undefined {
  const config = o.control ? "the control repo" : "terragucci.yml";
  const place = o.control ? "for this project in the control repo" : "in terragucci.yml";
  const to = applyWhenOf(settings);
  const from = committedDelivery(repo);
  if (!from || to === "pull-request" || from === to) return undefined;
  const first = settings.promotion?.[0];
  if (to === "release") {
    return {
      from,
      to,
      keep: "apply: { when: merge }",
      lines: [
        `delivery changes from merge to release: the committed workflows apply on merge, and ${config} now applies each environment from a release`,
        `  a merge then cuts a release and applies nothing, and terragucci promote --to ${first} --release <label> applies it to ${first}`,
        `  ${settings.apply?.when === undefined ? "apply.when is not set, and with promotion it is release; to" : "to"} keep the apply on merge, set apply: { when: merge } ${place}`,
        `  to take releases, let the running waves finish, then ${o.control ? "merge the pull request that changes these files" : "commit every file terragucci init writes together"}: ${MOVE_GUIDE}`,
      ],
    };
  }
  return {
    from,
    to,
    keep: first === undefined ? "promotion" : "apply: { when: release }",
    lines: [
      `delivery changes from release to merge: the committed workflows apply each environment from a release, and ${config} now applies ${first ? "every environment" : "every root"} on merge`,
      `  to keep releases, ${first === undefined ? "list the environments in order under promotion" : "set apply: { when: release }"} ${place}`,
    ],
  };
}

/**
 * Everything in the repo that only a merge's waves carry: the settings
 * (mergeOnlySettings), a `migrations/` directory, a `.chant/pipeline.ts` the
 * repo wrote itself, a root no environment of `promotion` holds, and an
 * environment whose roots take more than one identity. `roots` is the
 * pipeline's; undefined when they are not known, which leaves the last two out.
 */
export function mergeOnly(repo: string, settings: ProjectSettings, roots: readonly string[] | undefined, o: { force?: boolean } = {}): MergeOnly[] {
  const out = mergeOnlySettings(settings);
  if (existsSync(join(repo, MIGRATIONS_DIR))) out.push({ at: `${MIGRATIONS_DIR}/`, why: "state migrations run in the first wave of a merge", move: `take ${MIGRATIONS_DIR}/ out once every migration ran` });
  const file = join(repo, PIPELINE_FILE);
  if (!o.force && existsSync(file) && !pipelineWrittenByTerragucci(readFileSync(file, "utf-8"))) {
    out.push({ at: PIPELINE_FILE, why: "the file is the repo's own, and the promote jobs read their stages from the one terragucci writes", move: `move ${PIPELINE_FILE} aside` });
  }
  const promotion = settings.promotion ?? [];
  if (!roots || !settings.environments) return out;
  const map = rootTargets(promotion, roots, settings);
  // A map with problems is refused under every apply.when, where it is written.
  if (map.problems.length === 0) for (const r of rootsOutsidePromotion(map, roots)) out.push({ at: r, why: "the root is in no environment of promotion, and only the waves of a merge apply it", move: `put ${r} in an environment promotion lists` });
  const groups = applyGroups(settings, roots) ?? [];
  for (const env of promotion) {
    const mine = groups.filter((g) => g.environment === env && g.roots.length > 0);
    if (mine.length > 1) out.push({ at: `config.environments.${env}`, why: `its roots take ${mine.length} identities (${mine.map((g) => g.name).join(", ")}), and a promote applies an environment in one job with one`, move: `give ${env} one identity` });
  }
  return out;
}

/** How a repo delivers once its settings and its files are both read. */
export interface Delivery {
  /** The settings, with `apply.when: merge` where something keeps the repo on merge. */
  settings: ProjectSettings;
  /** Why an `apply.when: release` is refused; empty when it is not. */
  problems: string[];
  /** The lines that say the repo stays on merge, what keeps it there and how it moves to releases; empty when nothing does. */
  kept: string[];
}

/**
 * With `promotion` set, no `apply.when` and something only a merge carries,
 * the repo applies on merge and is told so. `apply.when: release` beside it is
 * refused. A repo whose committed workflows deliver by release is told of the
 * change as well (deliveryChange).
 */
export function delivery(repo: string, settings: ProjectSettings, roots: readonly string[] | undefined, o: { force?: boolean } = {}): Delivery {
  if (applyWhenOf(settings) !== "release" || !settings.promotion?.length) return { settings, problems: [], kept: [] };
  const found = mergeOnly(repo, settings, roots, o);
  if (found.length === 0) return { settings, problems: [], kept: [] };
  if (settings.apply?.when === "release") {
    return { settings, problems: found.map((f) => `${f.at}: ${f.why}, and with apply.when: release a merge applies nothing; set apply.when to merge to keep it, or ${f.move}`), kept: [] };
  }
  const stays = committedDelivery(repo) === "release" ? "is" : "stays on";
  return {
    settings: { ...settings, apply: { ...settings.apply, when: "merge" } },
    problems: [],
    kept: [
      `delivery ${stays} merge: apply.when is not set, and ${found.map((f) => f.at).join(", ")} ${found.length === 1 ? "needs" : "need"} the waves of a merge`,
      ...found.map((f) => `  ${f.at}: ${f.why}; to move to releases, ${f.move}`),
      `  then run terragucci init and commit every file it writes together: ${MOVE_GUIDE}`,
      "  to choose merge and end this notice, set apply: { when: merge } in terragucci.yml",
    ],
  };
}

/** The roots a repo's pipeline applies, from its committed waves spec; undefined when there is none to read. */
export function pipelineRoots(repo: string): string[] | undefined {
  try {
    return committedLayers(repo).flat();
  } catch {
    return undefined;
  }
}

/** Why a repo with no `apply.when` and no `promotion` applies on merge, as init says it. */
export const NO_PROMOTION_NOTE = "apply.when is merge: a release moves through environments, and terragucci.yml has no promotion that orders them; list two or more under environments and promotion, and each takes a release by a promote";
