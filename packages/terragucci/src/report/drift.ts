/**
 * Drift: what a refresh-only plan found changed in the real world, and the
 * issue per root that tracks it. A refresh-only plan proposes no change to the
 * code's resources; what it reports is `resource_drift`, the objects whose
 * real state moved since the last apply. The terraform lexicon's
 * `terraformDriftPlan` puts that list in place of `resource_changes` when the
 * report is built, so the report is the same JSON and HTML as a plan's, and
 * code waiting on main never shows in it; `terraformLivePlanDrift` reads a
 * live root's full plan as drift.
 */
import { driftIssueBody, driftIssueMarker, keepDriftIssue, type DriftIssueInput, type DriftIssueRecord, type DriftIssueWords } from "@intentius/chant/drift-issue";
import { forgeClient } from "@intentius/chant/pr-forge";
import { driftOutcome, type DriftOutcome, type DriftPolicy, type DriftRead } from "@intentius/chant/product/drift-policy";
import { terraformPlanDriftCount, terraformPlanDriftNames } from "@intentius/chant-lexicon-terraform/drift-rows";
import type { Fetch, ForgeTarget } from "../forge";
import type { Attributed } from "../respond/attribute";
import type { Report } from "./schema";

type Json = Record<string, unknown>;

/** How many resources a refresh-only plan found drifted: every resource_drift entry, by the terraform lexicon's drift rows (chant#4580). */
export function driftCount(plan: unknown): number {
  return terraformPlanDriftCount(plan);
}

/** The marker of the one issue an earlier terragucci kept for the whole repository. A root's is chant's {@link driftIssueMarker} with the root in it. */
export const DRIFT_MARKER = "<!-- terragucci:drift -->";
/** How either marker starts. */
const DRIFT_ISSUE_PREFIX = "<!-- terragucci:drift ";
const DRIFT_TITLE = "terragucci: drift found";
/** The title of a root's drift issue. */
export const driftTitle = (root: string): string => `${DRIFT_TITLE} in ${root}`;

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
 * What terragucci does with drift: chant's defaults, an issue per root, over
 * objects that changed, went missing or are outside the state. A pull
 * request for `respond.drift: pull-request` is `terragucci respond drift`'s,
 * a step of its own, and the issue's notes are written below, since they name
 * failed roots too.
 */
const DRIFT_POLICY: DriftPolicy = {
  statuses: ["drifted", "missing", "undeclared"],
  attribute: false,
};

/** What a drift run's report comes to: the roots that drifted, the ones that failed, and the issue to keep. */
export function reportDrift(report: Pick<Report, "roots">): DriftOutcome {
  return driftOutcome(driftReads(report), DRIFT_POLICY);
}

/** chant's drift issue input for a report: terragucci's words, the records, and the lines below the table. With `root`, one root's issue; without, the whole run on one page. */
export function driftIssueInput(whole: Report, options: IssueOptions = {}, root?: string): DriftIssueInput {
  const report = root === undefined ? whole : { ...whole, roots: whole.roots.filter((r) => r.path === root) };
  const { run } = report;
  const { drifted, issues } = driftOutcome(driftReads(report), { ...DRIFT_POLICY, grain: "repository" });
  const at = `${code(run.commit.slice(0, 12))} on ${run.finished.slice(0, 10)}`;
  const link = options.reportUrl ? (options.artifacts ? ` The full report is in the artifacts of [this run](${options.reportUrl}).` : ` [Full report](${options.reportUrl})`) : "";
  const roots = drifted.map(code);
  const failed = report.roots.filter((r) => r.status === "failed");
  const words: DriftIssueWords = {
    product: "terragucci",
    title: () => (root === undefined ? DRIFT_TITLE : driftTitle(root)),
    intro: () => root !== undefined
      ? `${code(root)} has drifted from what Terraform last applied, found at ${at}.${link}`
      : `${roots.length} of ${report.roots.length} roots have drifted from what Terraform last applied, found at ${at}: ${roots.join(", ")}.${link}`,
    advice: () => "A drift run only reads. Correct drift with a pull request, or by applying the code as it is.",
    cleared: () => `No drift at ${code(run.commit.slice(0, 12))}: ${root !== undefined ? `${code(root)} matches` : `all ${report.roots.length} roots match`} what Terraform last applied. Closing.`,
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
    environment: root ?? "the project",
    ...issues[0]!.input,
    marker: root === undefined ? DRIFT_MARKER : driftIssueMarker("terragucci", root),
    match: { match: "anywhere" },
    observedAt: run.finished,
    ...(notes.length ? { notes } : {}),
  };
}

/** The whole run's drift on one page (`issue.md`), as chant writes an issue's body from the report's records. */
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

/** What a run did with one root's issue; no `root` for the issue an earlier terragucci kept for the whole repository. */
export interface KeptDriftIssue {
  root?: string;
  action: "opened" | "updated" | "closed" | "left-open";
  issue: DriftIssue;
}

/** The run's issues, with the first of the most telling action (opened, updated, left open, closed) as `action` and `issue`. */
export type DriftIssueResult =
  | { action: KeptDriftIssue["action"]; issue: DriftIssue; issues: KeptDriftIssue[] }
  | { action: "none" };

/** An open drift issue as the forge lists it. */
export interface OpenDriftIssue extends DriftIssue {
  body: string;
}

/**
 * Every open drift issue of a repository, oldest first: a root's, and the
 * repository's an earlier terragucci kept. chant's `findIssue` answers the
 * oldest alone, so what its listing read is kept on the way through.
 */
export async function openDriftIssues(target: ForgeTarget, fetch: Fetch): Promise<OpenDriftIssue[]> {
  const listed: Json[] = [];
  const keeping: Fetch = async (url, init) => {
    const r = await fetch(url, init);
    if (!r.ok) return r;
    const text = await r.text();
    try {
      const page = JSON.parse(text) as unknown;
      if (Array.isArray(page)) listed.push(...(page as Json[]));
    } catch {
      // Not a listing; chant's client says why.
    }
    return { ok: r.ok, status: r.status, headers: (r as { headers?: unknown }).headers, text: async () => text, json: async () => JSON.parse(text) as unknown } as Awaited<ReturnType<Fetch>>;
  };
  await forgeClient(target, keeping).findIssue(DRIFT_ISSUE_PREFIX, { match: "anywhere" });
  return listed
    .filter((i) => i !== null && typeof i === "object" && !i.pull_request)
    .map((i) => ({ number: Number(i.iid ?? i.number), url: String(i.web_url ?? i.html_url ?? ""), body: String(i.description ?? i.body ?? ""), ...(typeof i.created_at === "string" ? { created: i.created_at } : {}) }))
    .filter((i) => i.body.includes(DRIFT_ISSUE_PREFIX))
    .sort((a, b) => a.number - b.number);
}

const TELLING = ["opened", "updated", "left-open", "closed"] as const;

/**
 * Keep one issue per root through chant's drift issue (`keepDriftIssue`,
 * chant issue 4790): open it when a run finds the root drifted, update the
 * open one when the drift moved, close it when the root matches again. A root
 * that could not be planned proves nothing, so its open issue is left as it
 * is. The issue an earlier terragucci kept for the whole repository is closed
 * by the first run that reads every root, once the roots' own are open.
 */
export async function trackDrift(target: ForgeTarget, fetch: Fetch, report: Report, options: IssueOptions = {}): Promise<DriftIssueResult> {
  const forge = forgeClient(target, fetch);
  const open = await openDriftIssues(target, fetch);
  const issues: KeptDriftIssue[] = [];
  const keep = async (input: DriftIssueInput, root?: string): Promise<void> => {
    const r = await keepDriftIssue(forge, input);
    if (r.action === "none" || r.number === undefined) return;
    const action = r.action === "unchanged" ? "updated" : r.action === "left" ? "left-open" : r.action;
    issues.push({ ...(root !== undefined ? { root } : {}), action, issue: { number: r.number, url: r.url ?? "", ...(r.created ? { created: r.created } : {}) } });
  };
  const { issues: plans, failed, drifted } = reportDrift(report);
  for (const plan of plans) {
    const input = driftIssueInput(report, options, plan.target);
    // With nothing open for a root that did not drift, there is nothing to close or leave.
    if (plan.action === "keep" || open.some((i) => i.body.includes(input.marker!))) await keep(input, plan.target);
  }
  if (open.some((i) => i.body.includes(DRIFT_MARKER))) {
    const cleared = (): string => (drifted.length > 0 ? `Drift is kept as one issue per root now: ${drifted.map(code).join(", ")}. Closing.` : `No drift at ${code(report.run.commit.slice(0, 12))}. Closing.`);
    await keep({
      words: { product: "terragucci", title: () => DRIFT_TITLE, cleared },
      environment: "the project",
      records: [],
      marker: DRIFT_MARKER,
      match: { match: "anywhere" },
      observedAt: report.run.finished,
      ...(failed.length > 0 ? { unknown: `${failed.map((f) => f.target).join(", ")} could not be read` } : {}),
    });
  }
  const first = TELLING.flatMap((action) => issues.filter((i) => i.action === action))[0];
  return first ? { action: first.action, issue: first.issue, issues } : { action: "none" };
}
