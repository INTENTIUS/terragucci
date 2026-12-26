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
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PIPELINE_FILE } from "@intentius/chant/pipeline";
import { applyWhenOf, type ProjectSettings } from "./config";
import { committedPipeline, deliversByRelease } from "./pipeline";
import { PIPELINE_PATHS } from "./render";

/** The page that says how an existing repo moves to releases. */
export const MOVE_GUIDE = "https://intentius.io/terragucci/guides/choose-when-to-apply/#move-an-existing-repository-to-releases";

export interface DeliveryChange {
  from: "merge" | "release";
  to: "merge" | "release";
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

/** The change the config makes to how the committed files deliver, or undefined when they agree. An apply before merge is a mode of its own and no part of this. */
export function deliveryChange(repo: string, settings: Pick<ProjectSettings, "apply" | "promotion">): DeliveryChange | undefined {
  const to = applyWhenOf(settings);
  const from = committedDelivery(repo);
  if (!from || to === "pull-request" || from === to) return undefined;
  const first = settings.promotion?.[0];
  if (to === "release") {
    return {
      from,
      to,
      lines: [
        "delivery changes from merge to release: the committed workflows apply on merge, and terragucci.yml now applies each environment from a release",
        `  a merge then cuts a release and applies nothing, and terragucci promote --to ${first} --release <label> applies it to ${first}`,
        `  ${settings.apply?.when === undefined ? "apply.when is not set, and with promotion it is release; to" : "to"} keep the apply on merge, set apply: { when: merge } in terragucci.yml`,
        `  to take releases, let the running waves finish, run terragucci init and commit every file it writes together: ${MOVE_GUIDE}`,
      ],
    };
  }
  return {
    from,
    to,
    lines: [
      `delivery changes from release to merge: the committed workflows apply each environment from a release, and terragucci.yml now applies ${first ? "every environment" : "every root"} on merge`,
      `  to keep releases, ${first === undefined ? "list the environments in order under promotion" : "set apply: { when: release }"} in terragucci.yml`,
    ],
  };
}

/** Why a repo with no `apply.when` and no `promotion` applies on merge, as init says it. */
export const NO_PROMOTION_NOTE = "apply.when is merge: a release moves through environments, and terragucci.yml has no promotion that orders them; list two or more under environments and promotion, and each takes a release by a promote";
