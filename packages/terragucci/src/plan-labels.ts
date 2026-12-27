/**
 * `labels` in terragucci.yml: a pull request label to root globs. A pull
 * request that carries one of the labels plans only the roots those labels'
 * globs match, by chant's rule for `ci.labels` (`plansUnderLabels`).
 *
 * A label never gates and never narrows an apply: the waves plan every root
 * the change reaches, and wait for an approval of the digest they plan.
 * Anyone with triage access can set a label, so it narrows what the note
 * shows ahead of the merge and no more. The map is read at base.
 *
 * The labels come from what started the job, so the plan job needs no
 * token: the event file on GitHub and Forgejo (`pull_request.labels`, or
 * `issue.labels` for a `/terragucci plan` comment), and
 * `CI_MERGE_REQUEST_LABELS` on GitLab. A run started any other way names no
 * label and plans every root the change reaches.
 */
import { readFileSync } from "node:fs";
import { plansUnderLabels } from "@intentius/chant/workspace/ci-branches";
import { configAtBase, type TrustedOptions } from "./report/policy";
import { resolveProject, resolveRepo } from "./config";

type Labelled = { labels?: unknown } | undefined;

/** The labels the pull request carried when the job was started, from the job's environment. */
export function carriedLabels(env: NodeJS.ProcessEnv): string[] {
  if (env.CI_MERGE_REQUEST_LABELS) return env.CI_MERGE_REQUEST_LABELS.split(",").map((l) => l.trim()).filter(Boolean);
  if (!env.GITHUB_EVENT_PATH) return [];
  try {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf-8")) as { pull_request?: Labelled; issue?: Labelled };
    const listed = (event.pull_request ?? event.issue)?.labels;
    return Array.isArray(listed) ? listed.map((l: unknown) => (l as { name?: unknown } | null)?.name).filter((n): n is string => typeof n === "string") : [];
  } catch {
    return [];
  }
}

/** The roots a labelled pull request leaves to the apply's own plan, and the note's line that says so. */
export interface LabelFilter {
  leaves: Set<string>;
  notice?: string;
}

/** Which of `roots` the pull request's labels leave out of its plan, under `labels` in the config at `base`. */
export async function labelFilter(repo: string, base: string | undefined, roots: readonly string[], env: NodeJS.ProcessEnv, options: TrustedOptions, log: (line: string) => void): Promise<LabelFilter> {
  const none: LabelFilter = { leaves: new Set() };
  const carried = base ? carriedLabels(env) : [];
  if (!base || carried.length === 0) return none;
  const read = await configAtBase(repo, base, options);
  if ("error" in read) {
    log(`labels: the config at ${base} could not be read (${read.error}), so every root the change reaches plans`);
    return none;
  }
  const labels = read.config.projects ? (options.project ? resolveProject(read.config, options.project).labels : undefined) : resolveRepo(read.config).labels;
  if (!labels) return none;
  const leaves = roots.filter((r) => !plansUnderLabels(labels, r, carried).plans).sort();
  if (leaves.length === 0) return none;
  const by = carried.filter((l) => Object.hasOwn(labels, l));
  const which = `the label${by.length === 1 ? "" : "s"} ${by.join(", ")}`;
  log(`labels: ${which} leave${by.length === 1 ? "s" : ""} ${leaves.join(", ")} out of this plan; the apply plans every root the change reaches`);
  return {
    leaves: new Set(leaves),
    notice: `Planned under ${which}, which leave${by.length === 1 ? "s" : ""} out ${leaves.map((r) => `\`${r}\``).join(", ")}. The apply plans every root the change reaches.`,
  };
}
