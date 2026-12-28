/**
 * The models' keys, and the jobs that run a pull request's code. GitLab hands a project's CI/CD variables to every job,
 * so each job there that runs a merge request's code drops the keys first. GitHub and Forgejo hand a secret to the step
 * that names it. No job that runs a pull request's code before its merge holds one on any forge.
 *
 * With apply before merge the same jobs hold no forge token that writes, and take the apply role only behind the job
 * that approved the commit and its plan (`CHANGE`).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FORGE_TOKEN_VARS } from "@intentius/chant/ci-handover";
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
  // The merge request's own pipeline's, which apply-wave-1-plan starts.
  "apply-wave-1-plan-run": { code: /terragucci run wave/ },
  "apply-wave-1": { code: /terragucci run wave/ },
  "ephemeral-plan": { code: /terragucci ephemeral up/ },
  ephemeral: { code: /terragucci ephemeral up/ },
  // The commits the copies were applied from.
  "ephemeral-sweep": { code: /terragucci ephemeral sweep/ },
  "terragucci-commit-run": { code: /terragucci commit run/ },
  "terragucci-agent": { code: /terragucci agent run/, own: "AGENT_KEY" },
};

/** The GitLab jobs that run the default branch's code, or none: what a merge request holds reaches them as data. */
const RUNS_NONE = [
  "fmt-push", "plan-note", "comments", "review", "review-note", "tips", "terragucci-drift",
  "stale-notes", "apply-wave-1-gate", "apply-wave-1-record", "apply-wave-1-status", "apply-done", "pr-merge",
  "ephemeral-check", "ephemeral-record", "ephemeral-sweep-prepare", "ephemeral-sweep-record",
  "review-prepare", "terragucci-agent-prepare", "terragucci-commit-push", "terragucci-agent-push",
  // Starts the merge request's own pipeline, which runs terragucci-commit-run.
  "terragucci-commit",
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

  it("a job that refuses the summary's key names the environment its wave jobs read it in", async () => {
    const check = gitlabJobs(await written("gitlab")).find(([n]) => n === "check")![1].script.join("\n");
    expect(check).toContain('chant_held_summaries="${SUMMARY_KEY:+ SUMMARY_KEY}"');
    expect(/chant_held_models="([^"]*)"/.exec(check)![1]).toBe("${REVIEW_KEY:+ REVIEW_KEY}${AGENT_KEY:+ AGENT_KEY}");
    expect(check).toMatch(/environment terragucci-forge, [^\n]*:\$chant_held_summaries/);
  });

  it("a config with no model names no key", async () => {
    const files = await written("gitlab", { review: undefined, agent: undefined, respond: undefined });
    const unset = Object.values(files).join("\n").split("\n").filter((l) => /\bunset /.test(l)).join("\n");
    expect(unset).toContain("CI_JOB_TOKEN");
    expect(unset).not.toMatch(/ANTHROPIC_API_KEY|REVIEW_KEY|AGENT_KEY|SUMMARY_KEY/);
  });
});

const PLAN_ROLE = "arn:aws:iam::111111111111:role/plan";
const APPLY_ROLE = "arn:aws:iam::111111111111:role/apply";

type Step = { name?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> };
type AnyJob = Omit<GitlabJob, "rules"> & { if?: string; needs?: string | (string | { job: string })[]; permissions?: Record<string, string>; env?: Record<string, string>; variables?: Record<string, string>; steps: Step[]; rules?: { if?: string; when?: string }[] };

/** Every job of every file `written` gave, with its workflow's own environment. */
const everyJob = (forge: ForgeName, files: Record<string, string>): { name: string; job: AnyJob; env: Record<string, string> }[] =>
  forge === "gitlab"
    ? gitlabJobs(files).map(([name, job]) => ({ name, job: job as AnyJob, env: {} }))
    : Object.entries(files)
        .filter(([f]) => /^\.(github|forgejo)\/workflows\//.test(f))
        .flatMap(([, text]) => {
          const doc = parseYAML(text) as { env?: Record<string, string>; permissions?: Record<string, string>; jobs: Record<string, AnyJob> };
          return Object.entries(doc.jobs).map(([name, job]) => ({ name, job: { ...job, permissions: job.permissions ?? doc.permissions ?? {} }, env: doc.env ?? {} }));
        });

/**
 * The jobs that run a pull request's code, on every forge: the command that starts it, the cloud role the job may take,
 * the job that approved the commit and its plan before a job takes the apply role, and the key of the job's own model.
 * `applied`: the commits a review environment was applied from, each approved when it was applied.
 */
const CHANGE: Record<string, { code: RegExp; role?: string; gate?: string; applied?: true; own?: string }> = {
  check: { code: /terragucci check-/ },
  fmt: { code: /terragucci commit run/ },
  plan: { code: /terragucci plan --out/, role: PLAN_ROLE },
  replan: { code: /terragucci plan --out/, role: PLAN_ROLE },
  "apply-wave-1-plan": { code: /terragucci run wave .*--phase plan/, role: PLAN_ROLE },
  "apply-wave-1-plan-run": { code: /terragucci run wave .*--phase plan/, role: PLAN_ROLE },
  "apply-wave-1": { code: /terragucci run wave .*--phase apply/, role: APPLY_ROLE, gate: "apply-wave-1-gate" },
  "ephemeral-plan": { code: /terragucci ephemeral up --plan-only/, role: PLAN_ROLE },
  ephemeral: { code: /terragucci ephemeral up/, role: APPLY_ROLE, gate: "ephemeral-check" },
  "ephemeral-down": { code: /terragucci ephemeral down/, role: APPLY_ROLE, applied: true },
  sweep: { code: /terragucci ephemeral sweep/, role: APPLY_ROLE, applied: true },
  "ephemeral-sweep": { code: /terragucci ephemeral sweep/, role: APPLY_ROLE, applied: true },
  "terragucci-commit": { code: /terragucci commit run/ },
  "terragucci-commit-run": { code: /terragucci commit run/ },
  "terragucci-agent": { code: /terragucci agent run/, own: "AGENT_KEY" },
};
/** The job that starts a wave's machine, on the default branch's code. */
const STARTER = "apply-wave-1-share-1";
/** The jobs that run the default branch's code alone. */
const DEFAULT_BRANCH = [...RUNS_NONE, ...RUNS_MERGED, "check-report", "plan-start", "replan-start", "replan-note", "apply-comment", "sweep-record", "terragucci-drift-agent", "terragucci-drift-agent-push"];

/** GitLab: the variables the merge job and the push jobs write with, which every job of a project that left them unscoped has. */
const PUSH_TOKENS = ["MERGE_TOKEN", "AGENT_TOKEN", "TERRAGUCCI_COMMIT_TOKEN"];
const FORGE_TOKEN = /\$\{\{[^}]*(github\.token|secrets\.(GITHUB_TOKEN|AGENT_TOKEN|MERGE_TOKEN|TERRAGUCCI_COMMIT_TOKEN))/;
const tokensIn = (env: Record<string, unknown> | undefined): string[] => Object.entries(env ?? {}).filter(([k, v]) => k === "CHANT_GIT_TOKEN" || (FORGE_TOKEN_VARS as readonly string[]).includes(k) || FORGE_TOKEN.test(String(v))).map(([k]) => k);
const needsOf = (job: AnyJob): string[] => [job.needs ?? []].flat().map((n) => (typeof n === "string" ? n : n.job));
/** A checkout of the pull request's head into the job's tree. */
const TAKES_HEAD = /git checkout [^\n]*"\$(HEAD_SHA|CHANT_BEFORE_MERGE_HEAD)"/;

describe.each(["github", "forgejo", "gitlab"] as const)("apply before merge on %s", (forge) => {
  it.each([["in the forge's own jobs", false], ["on a runtime", true]] as const)("%s: each job that runs the pull request's code holds no token that writes and no model key, and takes the apply role after its gate alone", async (_, onRuntime) => {
    const { apply } = BEFORE_MERGE(forge);
    const files = await written(forge, onRuntime ? { ephemeral: undefined, apply: { ...apply, runtime: { on: "fly", secrets: ["FLY_API_TOKEN"] } } } : { apply });
    const jobs = everyJob(forge, files);
    const named = (name: string): AnyJob => jobs.find((j) => j.name === name)!.job;
    // Forgejo: the job that takes the identity of a job that runs the change's code, and hands on its short-lived credentials.
    const takes = (n: string): string | undefined => (forge === "forgejo" && n.endsWith("-identity") && n.replace(/-identity$/, "") in CHANGE ? n.replace(/-identity$/, "") : undefined);
    expect(jobs.map((j) => j.name).filter((n) => !(n in CHANGE) && takes(n) === undefined && !DEFAULT_BRANCH.includes(n) &&!(onRuntime && n === STARTER)), "a job this test does not know: say whether it runs a pull request's code").toEqual([]);
    const applying = onRuntime ? STARTER : "apply-wave-1";
    for (const n of ["plan", "apply-wave-1-plan", "apply-wave-1-gate", applying]) expect(jobs.map((j) => j.name)).toContain(n);

    for (const { name, job, env } of jobs) {
      // On GitLab terragucci-commit starts the merge request's pipeline, and terragucci-commit-run runs the code there.
      const known = forge === "gitlab" && name === "terragucci-commit" ? undefined : CHANGE[name];
      const text = JSON.stringify(job) + Object.entries(files).filter(([f]) => f.endsWith(".sh") && JSON.stringify(job).includes(f)).map(([, t]) => t).join("\n");
      if (takes(name) !== undefined) {
        const { role } = CHANGE[takes(name)!]!;
        for (const r of [PLAN_ROLE, APPLY_ROLE]) expect(text.includes(r), `${name} takes ${r}`).toBe(r === role);
        // chant's own check of the run, the first step, reads the forge with the job's token.
        const steps = (job.steps as { name?: string }[]).filter((s, i) => !(i === 0 && s.name?.startsWith("Check the job runs where")));
        expect(JSON.stringify(steps), `${name} runs none of the change's code`).not.toMatch(/git (clone|fetch|checkout)|terragucci (plan|run|ephemeral)|\{\{ *(github\.token|secrets\.)/);
        continue;
      }
      if (!known) {
        expect(text, `${name} takes the apply role`).not.toContain(APPLY_ROLE);
        expect(text, `${name} checks the change out`).not.toMatch(/git checkout [^"\\]*\\"\$(HEAD_SHA|CHANT_BEFORE_MERGE_HEAD)\\"/);
        continue;
      }
      const handed = jobs.some((j) => takes(j.name) === name);
      if (handed) expect(JSON.stringify(job), name).not.toContain("enable-openid-connect");
      for (const role of [PLAN_ROLE, APPLY_ROLE]) expect(text.includes(role), `${name} takes ${role}`).toBe(role === known.role && !handed);
      if (known.role === APPLY_ROLE && !known.applied) {
        expect(needsOf(job), name).toContain(known.gate!);
        expect(known.gate! in CHANGE, `${known.gate} runs the default branch's code`).toBe(false);
        // The job does not start where its gate refused.
        if (forge === "gitlab") expect((job.rules ?? []).some((r) => r.when === "always"), name).toBe(false);
        else expect(job.if, name).toMatch(new RegExp(`needs\\.${known.gate}\\.(result == 'success'|outputs\\.\\w+ == 'true')`));
      }
      if (forge === "gitlab") {
        const lines = linesOf(job.script);
        const code = lines.findIndex((l) => known.code.test(l));
        expect(code, `${name} runs ${known.code}`).toBeGreaterThan(0);
        for (const v of [...FORGE_TOKEN_VARS, ...PUSH_TOKENS, ...KEYS.filter((k) => k !== known.own), ...(onRuntime ? ["FLY_API_TOKEN"] : [])]) expect(lines.slice(0, code).some((l) => drops(l, v)), `${name} drops ${v}`).toBe(true);
        expect(tokensIn(job.variables), name).toEqual([]);
        continue;
      }
      // GitHub holds the job's token to these; Forgejo reads no `permissions:`, so there the steps alone hold it off.
      if (forge === "github") for (const scope of ["contents", "actions", "packages"]) expect(job.permissions?.[scope], `${name} ${scope}`).not.toBe("write");
      expect([...tokensIn(job.env), ...tokensIn(env)], `${name}'s environment`).toEqual([]);
      const code = job.steps.findIndex((s) => known.code.test(s.run ?? ""));
      expect(code, `${name} runs ${known.code}`).toBeGreaterThan(0);
      for (const s of job.steps) {
        if (/actions\/checkout@/.test(s.uses ?? "")) expect(s.with?.["persist-credentials"], `${name} keeps the checkout's token`).toBe(false);
        expect(s.run ?? "", `${name} keeps the checkout's token`).not.toMatch(/git config [^\n]*extraheader/i);
      }
      for (const s of job.steps.slice(code)) expect(tokensIn(s.env), `${name}: ${s.name}`).toEqual([]);
      const run = linesOf([job.steps[code]!.run!]);
      const starts = run.slice(0, run.findIndex((l) => known.code.test(l)));
      for (const v of FORGE_TOKEN_VARS) expect(starts.some((l) => new RegExp(`unset [^\\n]*\\b${v}\\b`).test(l)), `${name} drops ${v}`).toBe(true);
      for (const key of [...KEYS, "DRIFT_KEY"]) expect(JSON.stringify([job, env]).includes(`secrets.${key}`), `${name} ${key}`).toBe(key === known.own);
    }

    // Each token stays with the job that writes with it.
    if (forge === "gitlab") {
      for (const [name, token] of [["comments", "MERGE_TOKEN"], ["terragucci-agent-push", "AGENT_TOKEN"], ["terragucci-commit-push", "TERRAGUCCI_COMMIT_TOKEN"]] as const) {
        expect(JSON.stringify(named(name)), name).toContain(`$${token}`);
        expect(linesOf(named(name).script).some((l) => drops(l, token)), name).toBe(false);
      }
    }
    if (!onRuntime) return;
    // No job of the forge holds the apply role: the machine's profile does.
    expect(jobs.filter(({ job }) => JSON.stringify(job).includes(APPLY_ROLE)).map((j) => j.name)).toEqual([]);
    const starter = named(STARTER);
    expect(needsOf(starter)).toContain("apply-wave-1-gate");
    const lines = linesOf(forge === "gitlab" ? starter.script : starter.steps.map((s) => s.run ?? ""));
    expect(lines.filter((l) => TAKES_HEAD.test(l))).toEqual([]);
    expect(lines.filter((l) => /terragucci run wave/.test(l))).toEqual([expect.stringMatching(/--on fly .*--phase apply/)]);
    // The machine starts with the job's variables: at most a token that reads the repository.
    if (forge === "gitlab") {
      expect(tokensIn(starter.variables)).toEqual([]);
      const start = lines.findIndex((l) => /terragucci run wave/.test(l));
      for (const v of [...FORGE_TOKEN_VARS, ...PUSH_TOKENS, ...KEYS]) expect(lines.slice(0, start).some((l) => drops(l, v)), v).toBe(true);
      expect(lines.slice(0, start).some((l) => drops(l, "FLY_API_TOKEN"))).toBe(false);
      return;
    }
    expect(starter.if).toContain("needs.apply-wave-1-gate.result == 'success'");
    const start = starter.steps.find((s) => /terragucci run wave/.test(s.run ?? ""))!;
    expect(tokensIn(starter.env)).toEqual([]);
    expect(start.env ?? {}).toEqual(forge === "github" ? { CHANT_GIT_READ_TOKEN: "${{ github.token }}" } : {});
    if (forge === "github") expect(starter.permissions).toEqual({ contents: "read" });
    expect(JSON.stringify(starter)).not.toMatch(/secrets\.(REVIEW|AGENT|SUMMARY|DRIFT)_KEY/);
  });
});

/** The jobs that hold the refused-wave summary's key: those whose block names it, the lines that drop or refuse it aside. */
const summaryJobs = (files: Record<string, string>): string[] =>
  Object.entries(files)
    .filter(([f]) => /(^|\/)\.?(github\/workflows|forgejo\/workflows|gitlab)\/.*\.ya?ml$/.test(f))
    .flatMap(([f, text]) => {
      const doc = parseYAML(text) as Record<string, unknown>;
      return Object.entries((f.startsWith(".gitlab/") ? doc : doc.jobs) as Record<string, unknown>);
    })
    .filter(([, job]) => JSON.stringify(job).replace(/unset [^"\\]*/g, "").replaceAll("${SUMMARY_KEY:+ SUMMARY_KEY}", "").includes("SUMMARY_KEY"))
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
