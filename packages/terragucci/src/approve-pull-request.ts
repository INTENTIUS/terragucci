/**
 * `terragucci approve pull-request <n> --plan <digest>`: the one approval
 * `apply.approval: pull-request` takes for every wave of a merge.
 *
 * The pull request's plan job keeps the change set of the plans it made
 * (`change-set.json`, CHANGE_SET_FILE) in its report, and the plan note names
 * the digest. This reads the change set of the pull request's head with the
 * approver's own token (or from `--report <dir>`, a downloaded report), checks
 * that it is the one the digest names, says what it covers, stores it on
 * `chant/lifecycle` and runs `chant approve tf-apply pull-request`. No job of
 * the pipeline takes a new permission for it.
 *
 * After the merge each wave plans again, and chant's `pull-request` approval
 * (chant issue 4550) applies it while the change set approved here covers
 * every root of its plan. A wave whose plan moved waits at its own gate.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChangeSetDocument } from "@intentius/chant/change-set";
import { verifyChangeSetDigest } from "@intentius/chant/change-set";
import { gitGateLedgerPort } from "@intentius/chant/op/gate";
import { samePlanDigest } from "@intentius/chant/lifecycle/plan-digest";
import { PULL_REQUEST_GATE, WAVES_OP } from "./chant-waves";
import { applyWhenOf, ConfigError, resolveRepo, type TerragucciConfig } from "./config";
import { jobReads, type Fetch } from "./forge";
import { planJobOf } from "./plan-note-gitlab";
import { CHANGE_SET_FILE } from "./report/store";
import { artifactBytes, fetchPlanReport, type FetchBytes } from "./review-agent";
import { approverToken, APPROVER_TOKEN_ENV, type Origin } from "./resume";
import { reviewForge } from "./review";

export interface PullRequestApproval {
  /** The pull request's number, as the command was given it. */
  target: string;
  plan?: string;
  /** `--report <dir>`: a downloaded plan report, read in place of the forge's artifact. */
  report?: string;
  config: TerragucciConfig;
  origin?: Origin;
  env?: NodeJS.ProcessEnv;
  fetch?: Fetch;
  log: (line: string) => void;
}

const USAGE = "terragucci approve pull-request <n> --plan <digest> [--report <dir>]";

/** The variables chant's reads take a forge from in a job, from the checkout's origin and the approver's token. */
export function approverForgeEnv(origin: Origin, token: string): NodeJS.ProcessEnv {
  if (origin.forge === "gitlab") return { GITLAB_CI: "true", CI_SERVER_URL: origin.web, CI_API_V4_URL: `${origin.web}/api/v4`, CI_PROJECT_ID: encodeURIComponent(origin.path), CI_PROJECT_PATH: origin.path, TG_TOKEN: token };
  const api = origin.forge === "forgejo" ? `${origin.web}/api/v1` : origin.host === "github.com" ? "https://api.github.com" : `${origin.web}/api/v3`;
  return { GITHUB_SERVER_URL: origin.web, GITHUB_API_URL: api, GITHUB_REPOSITORY: origin.path, TG_TOKEN: token, ...(origin.forge === "forgejo" ? { GITEA_ACTIONS: "true" } : {}) };
}

/** The change set the pull request's newest plan of its head kept, or why there is none. */
async function changeSetText(pr: number, origin: Origin, token: string, doFetch: Fetch | undefined): Promise<{ text: string } | { why: string }> {
  const env = approverForgeEnv(origin, token);
  if (origin.forge === "gitlab") {
    const reads = jobReads("gitlab", env, doFetch);
    const mr = await reads.pullRequest(pr);
    if (!mr?.headSha) return { why: `GitLab has no merge request !${pr}` };
    const { pipeline, plan } = await planJobOf(reads, pr, mr.headSha);
    if (!plan) return { why: pipeline ? `pipeline ${pipeline.id} has no plan job` : `!${pr} has no pipeline of ${mr.headSha.slice(0, 8)}` };
    const text = await reads.artifactFile?.(plan.id, `terragucci-report/${CHANGE_SET_FILE}`);
    return text === undefined ? { why: `plan job ${plan.id} kept no ${CHANGE_SET_FILE}` } : { text };
  }
  const f = reviewForge(origin.forge, env, doFetch);
  const pull = await f.reads.pullRequest(pr);
  if (!pull?.headSha) return { why: `the forge has no pull request ${pr}` };
  const dir = mkdtempSync(join(tmpdir(), "terragucci-approve-"));
  const subject = { pr, head: pull.headSha, base: pull.base ?? "", title: "", body: "" };
  const said = await fetchPlanReport(f, artifactBytes(env, doFetch as unknown as FetchBytes | undefined), subject, undefined, dir, { waitMs: 0, files: [CHANGE_SET_FILE] });
  const file = join(dir, CHANGE_SET_FILE);
  return existsSync(file) ? { text: readFileSync(file, "utf-8") } : { why: said };
}

/** What a change set covers: its roots that change something, and every destroy and replacement by name. */
export function describeChangeSet(doc: ChangeSetDocument): string[] {
  const changing = doc.entries.filter((e) => e.action !== "no-op" && e.action !== "read");
  const roots = [...new Set(changing.map((e) => e.member))].sort();
  const lines = [`  roots: ${roots.join(", ") || "none"}`];
  const gone = changing.filter((e) => e.action === "delete" || e.action === "replace");
  for (const e of gone) lines.push(`  ${e.action === "delete" ? "destroys" : "replaces"} ${e.member}: ${e.address}`);
  if (gone.length === 0) lines.push("  destroys and replaces nothing");
  return lines;
}

/**
 * Check the approval and store the change set it binds. Returns the arguments
 * of the `chant approve` that records it, or none with the reason said when
 * the digest is not the pull request's plan.
 */
export async function pullRequestApproval(repo: string, o: PullRequestApproval, dryRun: boolean): Promise<{ args?: string[]; pr: number }> {
  const pr = Number(/^(?:pr-)?(\d+)$/.exec(o.target)?.[1]);
  if (!Number.isInteger(pr) || pr < 1) throw new ConfigError(`approve pull-request takes the pull request's number, not ${JSON.stringify(o.target)}: ${USAGE}`);
  const plan = o.plan?.trim();
  if (!plan || !/^\S+$/.test(plan)) throw new ConfigError(`approve pull-request needs --plan <digest>, the digest the plan note names: ${USAGE}`);
  const settings = resolveRepo(o.config);
  if (settings.apply?.approval !== "pull-request" || applyWhenOf(settings) !== "merge") throw new ConfigError("approve pull-request is for apply.approval: pull-request with apply.when: merge, and terragucci.yml here takes an approval for each wave; approve each with terragucci approve wave-<k>");
  let got: { text: string } | { why: string };
  if (o.report !== undefined) {
    const file = join(o.report, CHANGE_SET_FILE);
    got = existsSync(file) ? { text: readFileSync(file, "utf-8") } : { why: `${o.report} holds no ${CHANGE_SET_FILE}` };
  } else if (!o.origin) {
    got = { why: "the origin's host does not say which forge it is and terragucci.yml names none; download the plan report and pass --report <dir>" };
  } else {
    const token = approverToken(o.origin.forge, o.env ?? process.env);
    got = token ? await changeSetText(pr, o.origin, token, o.fetch) : { why: `no token in ${APPROVER_TOKEN_ENV[o.origin.forge]}; set it, or download the plan report and pass --report <dir>` };
  }
  if ("why" in got) {
    o.log(`not approved: the plans of pull request ${pr} could not be read (${got.why})`);
    return { pr };
  }
  let doc: ChangeSetDocument;
  try {
    doc = JSON.parse(got.text) as ChangeSetDocument;
    if (!verifyChangeSetDigest(doc)) throw new Error("its content does not match its digest");
  } catch (e) {
    o.log(`not approved: the change set of pull request ${pr} does not read (${(e as Error).message})`);
    return { pr };
  }
  if (!samePlanDigest(doc.digest, plan)) {
    o.log(`not approved: pull request ${pr} plans ${doc.digest} now, not ${plan}. Its plans moved since that digest; read the plan note, then approve its digest`);
    return { pr };
  }
  o.log(`pull request ${pr} plans ${doc.digest}, which every wave of its merge applies under while its plan is one of these:`);
  for (const l of describeChangeSet(doc)) o.log(l);
  // Pushed with the approval, which chant approve writes to the same branch.
  if (!dryRun) await gitGateLedgerPort({ cwd: repo }).storeChangeSet!(doc);
  return { pr, args: ["approve", WAVES_OP, PULL_REQUEST_GATE, "--plan", doc.digest] };
}
