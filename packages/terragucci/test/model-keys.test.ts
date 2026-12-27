/**
 * The models' keys, and the jobs that run a pull request's code. GitLab hands a project's CI/CD variables to every job,
 * so each job there that runs a merge request's code drops the keys first. GitHub and Forgejo hand a secret to the step
 * that names it. No job that runs a pull request's code before its merge holds one on any forge.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseYAML } from "@intentius/chant/yaml";
import type { ForgeName } from "../src/config";
import { init } from "../src/init";
import { tmp } from "./helpers";

const ROOT = (key: string): string => `terraform {\n  backend "s3" {\n    bucket = "state"\n    key    = "${key}.tfstate"\n  }\n}\n`;
const KEYS = ["REVIEW_KEY", "AGENT_KEY", "SUMMARY_KEY"];

/** What `init` writes, by path, for a config with a review, an agent, the refused-wave summary, review environments and the fmt comment. */
async function written(forge: ForgeName, more: Record<string, unknown> = {}): Promise<Record<string, string>> {
  const dir = tmp();
  for (const r of ["network", "app"]) {
    mkdirSync(join(dir, r));
    writeFileSync(join(dir, r, "main.tf"), ROOT(r));
  }
  const config = {
    forge,
    binary: "tofu",
    drift: "0 6 * * *",
    identity: { plan_role: "arn:aws:iam::111111111111:role/plan", apply_role: "arn:aws:iam::111111111111:role/apply" },
    review: { agent: true, key_secret: "REVIEW_KEY" },
    // agent.drift runs on GitHub and Forgejo alone: init refuses it on GitLab, so its key is no variable of a GitLab project.
    agent: { via: "forge", token_env: "AGENT_TOKEN", comment: { key_secret: "AGENT_KEY" }, "wave-refused": { key_secret: "SUMMARY_KEY" }, ...(forge === "gitlab" ? {} : { drift: { key_secret: "DRIFT_KEY" } }) },
    respond: { commit: true, "wave-refused": "summary" },
    ephemeral: { roots: ["app"] },
    ...(forge === "gitlab" ? { comments: "*/5 * * * *" } : {}),
    ...more,
  };
  writeFileSync(join(dir, "terragucci.yml"), JSON.stringify(config));
  const r = await init(dir, { dryRun: true, noBucketCheck: true } as never);
  return Object.fromEntries(r.files.map((f) => [f.path.replace(`${dir}/`, ""), f.content ?? ""]));
}

const BEFORE_MERGE = (forge: ForgeName) => ({ apply: { when: "pull-request", ...(forge === "gitlab" ? { merge_token_env: "MERGE_TOKEN" } : {}) } });

type GitlabJob = { script: string[]; after_script?: string[]; rules?: { if?: string }[] };
const gitlabJobs = (files: Record<string, string>): [string, GitlabJob][] =>
  Object.entries(files)
    .filter(([f]) => f.startsWith(".gitlab/"))
    .flatMap(([, text]) => Object.entries(parseYAML(text) as Record<string, unknown>))
    .filter((e): e is [string, GitlabJob] => typeof e[1] === "object" && e[1] !== null && "script" in e[1]);

/** The GitLab jobs that run a merge request's code: the line that starts it, and the key of the model the job itself runs. */
const RUNS_CHANGE: Record<string, { code: RegExp; own?: string }> = {
  check: { code: /terragucci check-/ },
  fmt: { code: /terragucci commit run/ },
  plan: { code: /terragucci plan --out/ },
  "apply-wave-1-plan": { code: /terragucci run wave/ },
  "apply-wave-1": { code: /terragucci run wave/ },
  "ephemeral-plan": { code: /terragucci ephemeral up/ },
  ephemeral: { code: /terragucci ephemeral up/ },
  // The commits the copies were applied from.
  "ephemeral-sweep": { code: /terragucci ephemeral sweep/ },
  "terragucci-commit": { code: /terragucci commit run/ },
  "terragucci-agent": { code: /terragucci agent run/, own: "AGENT_KEY" },
};

/** The GitLab jobs that run the default branch's code, or none: what a merge request holds reaches them as data. */
const RUNS_NONE = [
  "fmt-push", "plan-note", "comments", "review", "review-note", "tips", "terragucci-drift",
  "stale-notes", "apply-wave-1-gate", "apply-wave-1-record", "apply-wave-1-status", "apply-done", "pr-merge",
  "ephemeral-check", "ephemeral-record", "ephemeral-sweep-record",
  "terragucci-commit-push", "terragucci-agent-push",
];

/** The GitLab jobs that plan or apply the default branch's own code: each runs in the default branch's pipelines alone. */
const RUNS_MERGED = ["confirm"];

const drops = (line: string, key: string): boolean => new RegExp(`(^|\\n|; )unset [^;\\n]*\\b${key}\\b`).test(line);

/** `job`'s shell lines, each script entry's lines apart, so an `unset` beside the code in one entry reads in its place. */
const linesOf = (entries: string[]): string[] => entries.flatMap((e) => e.split("\n"));

describe("the models' keys on GitLab", () => {
  it("each job that runs a merge request's code drops every configured key first, and every job is known", async () => {
    const jobs = gitlabJobs(await written("gitlab", BEFORE_MERGE("gitlab")));
    // Each wave has the first one's jobs.
    const kind = (name: string): string => name.replace(/^apply-wave-\d+/, "apply-wave-1");
    expect(jobs.map(([n]) => n).filter((n) => !(kind(n) in RUNS_CHANGE) && !RUNS_MERGED.includes(n) && !RUNS_NONE.includes(kind(n))), "a job this test does not know: say whether it runs a merge request's code").toEqual([]);
    expect(Object.keys(RUNS_CHANGE).filter((n) => !jobs.some(([j]) => j === n))).toEqual([]);
    for (const [name, job] of jobs) {
      if (RUNS_MERGED.includes(name)) {
        for (const r of job.rules ?? []) expect(r.if, name).toMatch(/^\$CI_COMMIT_BRANCH == \$CI_DEFAULT_BRANCH && .*\$CHANT_BEFORE_MERGE_HEAD == null/);
        expect(job.rules?.length, name).toBeGreaterThan(0);
        continue;
      }
      const known = RUNS_CHANGE[kind(name)];
      if (!known) {
        // What marks the change's code in the jobs above is in none of these.
        expect(linesOf(job.script).filter((l) => /terragucci (plan --out|ephemeral (up|sweep)|(commit|agent) run)/.test(l)), name).toEqual([]);
        continue;
      }
      const lines = linesOf(job.script);
      const code = lines.findIndex((l) => known.code.test(l));
      expect(code, `${name} runs ${known.code}`).toBeGreaterThan(0);
      for (const key of KEYS) expect(lines.slice(0, code).some((l) => drops(l, key)), `${name} drops ${key}`).toBe(key !== known.own);
      if (job.after_script) for (const key of KEYS) expect(drops(job.after_script[0]!, key) || drops(job.after_script[1] ?? "", key), `${name} after_script drops ${key}`).toBe(true);
    }
  });

  it("the review's model starts with its own key alone", async () => {
    const review = gitlabJobs(await written("gitlab")).find(([n]) => n === "review")![1];
    const line = linesOf(review.script).find((l) => l.includes("env -i"))!;
    expect(line).toContain('REVIEW_KEY="${REVIEW_KEY:-}"');
    expect(line).not.toMatch(/AGENT_KEY|SUMMARY_KEY/);
  });

  it("a summary that names no key drops the default one", async () => {
    const jobs = gitlabJobs(await written("gitlab", { review: undefined, agent: undefined }));
    const plan = linesOf(jobs.find(([n]) => n === "plan")![1].script);
    expect(plan.slice(0, plan.findIndex((l) => RUNS_CHANGE.plan!.code.test(l))).some((l) => drops(l, "ANTHROPIC_API_KEY"))).toBe(true);
  });

  it("a config with no model names no key", async () => {
    const files = await written("gitlab", { review: undefined, agent: undefined, respond: undefined });
    const unset = Object.values(files).join("\n").split("\n").filter((l) => /\bunset /.test(l)).join("\n");
    expect(unset).toContain("CI_JOB_TOKEN");
    expect(unset).not.toMatch(/ANTHROPIC_API_KEY|REVIEW_KEY|AGENT_KEY|SUMMARY_KEY/);
  });
});

/** The jobs that hold the refused-wave summary's key: those whose block names it, `unset` lines aside. */
const summaryJobs = (files: Record<string, string>): string[] =>
  Object.entries(files)
    .filter(([f]) => /(^|\/)\.?(github\/workflows|forgejo\/workflows|gitlab)\/.*\.ya?ml$/.test(f))
    .flatMap(([f, text]) => {
      const doc = parseYAML(text) as Record<string, unknown>;
      return Object.entries((f.startsWith(".gitlab/") ? doc : doc.jobs) as Record<string, unknown>);
    })
    .filter(([, job]) => JSON.stringify(job).replace(/unset [^"\\]*/g, "").includes("SUMMARY_KEY"))
    .map(([name]) => name)
    .sort();

describe.each(["github", "forgejo", "gitlab"] as const)("the refused-wave summary's key on %s", (forge) => {
  it("before merge, the gate and record jobs hold it, and the jobs that run the pull request's code hold none", async () => {
    const files = await written(forge, BEFORE_MERGE(forge));
    const all = Object.values(files).join("\n");
    for (const job of ["apply-wave-1-plan", "apply-wave-1"]) expect(all).toMatch(new RegExp(`^ *${job}:$`, "m"));
    expect(summaryJobs(files)).toEqual(["apply-wave-1-gate", "apply-wave-1-record"]);
  });

  it("after merge, the wave's one job holds it", async () => {
    expect(summaryJobs(await written(forge))).toEqual(["apply-wave-1"]);
  });
});
