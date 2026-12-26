/**
 * Drift: what a refresh-only plan found changed in the real world, and the
 * one issue that tracks it. A refresh-only plan proposes no change to the
 * code's resources; what it reports is `resource_drift`, the objects whose
 * real state moved since the last apply. The terraform lexicon's
 * `terraformDriftPlan` puts that list in place of `resource_changes` when the
 * report is built, so the report is the same JSON and HTML as a plan's, and
 * code waiting on main never shows in it; `terraformLivePlanDrift` reads a
 * live root's full plan as drift.
 */
import { driftIssueBody, keepDriftIssue, type DriftIssueInput, type DriftIssueRecord, type DriftIssueWords } from "@intentius/chant/drift-issue";
import type { PrForge } from "@intentius/chant/pr-forge";
import { driftOutcome, type DriftOutcome, type DriftPolicy, type DriftRead } from "@intentius/chant/product/drift-policy";
import { terraformPlanDriftCount, terraformPlanDriftNames } from "@intentius/chant-lexicon-terraform/drift-rows";
import type { Attributed } from "../respond/attribute";
import type { Report } from "./schema";

type Json = Record<string, unknown>;

/** How many resources a refresh-only plan found drifted: every resource_drift entry, by the terraform lexicon's drift rows (chant#4580). */
export function driftCount(plan: unknown): number {
  return terraformPlanDriftCount(plan);
}

export const DRIFT_MARKER = "<!-- terragucci:drift -->";
export const DRIFT_TITLE = "terragucci: drift found";

const code = (s: string): string => "`" + s.replaceAll("`", "'") + "`";

/**
 * The real name of each drifted object, by address, read from the plan's
 * `resource_drift` by the terraform lexicon's drift rows (chant#4580). A
 * deleted object has no attributes in the report, so its name has to come
 * from here.
 */
export function driftNames(plan: unknown): Map<string, string> {
  return terraformPlanDriftNames(plan);
}

export interface IssueOptions {
  /** Where the full report is, when the run has a page for it. */
  reportUrl?: string;
  /** `reportUrl` is the CI run's page, which holds the report in its artifacts. */
  artifacts?: boolean;
  /** Per root, the real names of its drifted objects by address (see driftNames). */
  names?: Map<string, Map<string, string>>;
  /** Per root, who changed each drifted attribute, when the run attributed them (`respond.drift: attribute`). */
  attributions?: Map<string, Attributed>;
}

const SOURCE_WORD = { table: "known write", audit: "audit log", model: "model", unattributed: "unattributed" } as const;

/** One line per attributed attribute: who changed it, from what evidence. */
function attributionLines(root: string, a: Attributed | undefined): string[] {
  if (!a) return [];
  const lines = a.attributions.map((x) => {
    const who = x.actor === "human" ? "a person" : x.actor === "controller" ? "a controller" : x.actor === "provider-default" ? "a provider default" : "not attributed";
    return `- ${code(root)} ${code(x.address)} ${code(x.path)}: ${who} (${SOURCE_WORD[x.source]}: ${x.detail})`;
  });
  return [...lines, ...a.notes.map((n) => `- ${code(root)} note: ${n}`)];
}

/** Why a failed root was not read: its error's first line. */
const failure = (r: Pick<Report["roots"][number], "error">): string => (r.error ?? "did not plan").split("\n")[0]!;

/**
 * Each root as chant's drift read (`@intentius/chant/product/drift-policy`),
 * with a record per changed resource. An object that no longer exists is
 * `missing`, one outside the state `undeclared`, and a change `drifted` with
 * the paths that moved.
 */
export function driftReads(report: Pick<Report, "roots">): DriftRead[] {
  return report.roots.map((r) =>
    r.status === "failed"
      ? { target: r.path, records: [], failed: failure(r) }
      : {
          target: r.path,
          records: r.changes.map((c): DriftIssueRecord => ({
            member: r.path,
            address: c.address,
            resourceType: c.type,
            status: c.action === "delete" ? "missing" : c.action === "create" ? "undeclared" : "drifted",
            ...(c.action === "update" ? { attributes: c.attributes.map((x) => (x.sensitive ? { path: x.path, sensitive: true as const } : { path: x.path })) } : {}),
          })),
        },
  );
}

/**
 * What terragucci does with drift: one issue for the repository, over
 * objects that changed, went missing or are outside the state. A pull
 * request for `respond.drift: pull-request` is `terragucci respond drift`'s,
 * a step of its own, and the issue's notes are written below, since they name
 * failed roots too.
 */
const DRIFT_POLICY: DriftPolicy = {
  response: { issue: true, then: "nothing" },
  grain: "repository",
  statuses: ["drifted", "missing", "undeclared"],
  attribute: false,
};

/** What a drift run's report comes to: the roots that drifted, the ones that failed, and the issue to keep. */
export function reportDrift(report: Pick<Report, "roots">): DriftOutcome {
  return driftOutcome(driftReads(report), DRIFT_POLICY);
}

/** chant's drift issue input for a report: terragucci's words, the records, and the lines below the table. */
export function driftIssueInput(report: Report, options: IssueOptions = {}): DriftIssueInput {
  const { run } = report;
  const { drifted, issues } = reportDrift(report);
  const at = `${code(run.commit.slice(0, 12))} on ${run.finished.slice(0, 10)}`;
  const link = options.reportUrl ? (options.artifacts ? ` The full report is in the artifacts of [this run](${options.reportUrl}).` : ` [Full report](${options.reportUrl})`) : "";
  const roots = drifted.map(code);
  const failed = report.roots.filter((r) => r.status === "failed");
  const words: DriftIssueWords = {
    product: "terragucci",
    title: () => DRIFT_TITLE,
    intro: () => `${roots.length} of ${report.roots.length} roots have drifted from what Terraform last applied, found at ${at}: ${roots.join(", ")}.${link}`,
    advice: () => "A drift run only reads. Correct drift with a pull request, or by applying the code as it is.",
    cleared: () => `No drift at ${code(run.commit.slice(0, 12))}: all ${report.roots.length} roots match what Terraform last applied. Closing.`,
  };
  const named = report.roots.flatMap((r) => [...(options.names?.get(r.path) ?? [])].map(([address, name]) => `- ${code(r.path)} ${code(address)} is ${code(name)}`));
  const who = report.roots.flatMap((r) => attributionLines(r.path, options.attributions?.get(r.path)));
  const notes = [
    ...(named.length ? ["Real names:", "", ...named, ""] : []),
    ...(who.length ? ["Who changed it:", "", ...who, ""] : []),
    ...(failed.length ? [`Roots that could not be planned (${failed.length}):`, "", ...failed.map((r) => `- ${code(r.path)}: ${failure(r)}`), ""] : []),
  ];
  while (notes.at(-1) === "") notes.pop();
  return {
    words,
    environment: "the project",
    ...issues[0]!.input,
    marker: DRIFT_MARKER,
    match: { match: "anywhere" },
    observedAt: run.finished,
    ...(notes.length ? { notes } : {}),
  };
}

/** The issue's body, as chant writes it from the report's records. */
export function renderDriftIssue(report: Report, options: IssueOptions = {}): string {
  return driftIssueBody(driftIssueInput(report, options));
}

/** The drift issue a run kept: its number, its page, and when it was opened. */
export interface DriftIssue {
  number: number;
  url: string;
  /** When it was opened (ISO 8601), when the forge said. */
  created?: string;
}

export type DriftIssueResult =
  | { action: "opened" | "updated" | "closed" | "left-open"; issue: DriftIssue }
  | { action: "none" };

/**
 * Keep one issue for the project's drift through chant's drift issue
 * (`keepDriftIssue`, chant issue 4790): open it when a run finds drift,
 * update the open one when the drift moved, close it when a run finds none.
 * A run in which a root could not be planned and the rest are clean proves
 * nothing, so it leaves an open issue as it is.
 */
export async function trackDrift(forge: PrForge, report: Report, options: IssueOptions = {}): Promise<DriftIssueResult> {
  const r = await keepDriftIssue(forge, driftIssueInput(report, options));
  const issue: DriftIssue = { number: r.number ?? 0, url: r.url ?? "", ...(r.created ? { created: r.created } : {}) };
  if (r.action === "opened") return { action: "opened", issue };
  if (r.action === "updated" || r.action === "unchanged") return { action: "updated", issue };
  if (r.action === "left" && r.number !== undefined) return { action: "left-open", issue };
  if (r.action === "closed") return { action: "closed", issue };
  return { action: "none" };
}
