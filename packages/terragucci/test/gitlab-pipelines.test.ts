/**
 * The jobs of each pipeline GitLab creates from the files `init` writes. A
 * job runs when its first matching rule is not `when: never`, and GitLab
 * creates a pipeline when at least one job runs and every job's `needs` are
 * in it: `.gitlab/terragucci.yml` holds no `workflow: rules`, so no other
 * rule decides. Each test reads the files merged, as GitLab does, and names
 * every job of one pipeline.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseYAML } from "@intentius/chant/yaml";
import { init } from "../src/init";
import { git, tmp, write } from "./helpers";

type Rule = { if?: string; when?: string };
type Job = { rules?: Rule[]; script?: unknown; needs?: (string | { job: string; optional?: boolean })[] };
type Vars = Record<string, string>;

/** Whether a rule's condition holds: the operators the pipeline writes. */
function holds(condition: string, vars: Vars): boolean {
  const js = condition
    .split(/("[^"]*"|\/\^(?:[^/\\]|\\.)*\/)/)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/=~/g, "~").replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name: string) => `v(${JSON.stringify(name)})`)))
    .join("")
    .replace(/(v\("[^"]+"\))\s*~\s*(\/\^(?:[^/\\]|\\.)*\/)/g, "$2.test($1 ?? '')");
  return Boolean(new Function("v", `return ${js};`)((name: string) => vars[name] ?? null));
}

const TF = (key: string) => `terraform {\n  backend "s3" {\n    bucket = "b"\n    key    = "${key}"\n    region = "us-east-1"\n  }\n}\nresource "terraform_data" "x" {}\n`;

/** The files `init` writes for a config, and the jobs a pipeline started with `vars` runs, in file order. Throws where GitLab refuses the pipeline. */
async function estate(config: string): Promise<(vars: Vars) => string[]> {
  const dir = tmp();
  write(dir, { "terragucci.yml": `forge: gitlab\n${config}`, "envs/dev/net/main.tf": TF("dev"), "envs/prod/net/main.tf": TF("prod") });
  git(dir, "init", "-q", "-b", "main");
  await init(dir, { binary: "tofu" });
  const read = (path: string) => parseYAML(readFileSync(join(dir, path), "utf-8")) as Record<string, unknown>;
  const root = read(".gitlab/terragucci.yml") as Record<string, unknown> & { include?: { local: string }[] };
  expect(root.workflow).toBeUndefined();
  for (const f of root.include ?? []) expect(existsSync(join(dir, f.local)), f.local).toBe(true);
  const docs = [root, ...(root.include ?? []).map((f) => read(f.local))];
  const jobs = Object.entries(Object.assign({}, ...docs) as Record<string, Job>).filter(([, j]) => j !== null && typeof j === "object" && "script" in j);
  return (vars) => {
    const all = { CI_DEFAULT_BRANCH: "main", CI_COMMIT_BRANCH: "main", ...vars };
    const running = jobs.filter(([, j]) => {
      if (!j.rules) return true;
      const hit = j.rules.find((r) => r.if === undefined || holds(r.if, all));
      return hit !== undefined && hit.when !== "never";
    });
    const names = running.map(([name]) => name);
    for (const [name, j] of running) {
      for (const n of j.needs ?? []) if (!names.includes(typeof n === "string" ? n : n.job) && !(typeof n === "object" && n.optional)) throw new Error(`${name} needs ${typeof n === "string" ? n : n.job}, which this pipeline does not hold`);
    }
    return names;
  };
}

const PUSH: Vars = { CI_PIPELINE_SOURCE: "push" };
const MERGE_REQUEST: Vars = { CI_PIPELINE_SOURCE: "merge_request_event", CI_COMMIT_BRANCH: "", CI_MERGE_REQUEST_SOURCE_PROJECT_PATH: "acme/infra", CI_PROJECT_PATH: "acme/infra" };
const schedule = (value?: string): Vars => ({ CI_PIPELINE_SOURCE: "schedule", ...(value ? { TERRAGUCCI_SCHEDULE: value } : {}) });
const NOTES = 'comments: "*/5 * * * *"\n';

describe("the pipelines of a repo whose merge applies the waves", () => {
  const CONFIG = `drift: "0 6 * * *"\n${NOTES}rollouts: { schedule: "*/15 * * * *" }\napply: { resume: 15 }\n`;

  it("runs the waves on a merge, the plan on a merge request and the check on a branch", async () => {
    const jobs = await estate(CONFIG);
    expect(jobs(PUSH)).toEqual(["check", "apply-wave-1", "apply-done", "stale-notes", "tips"]);
    expect(jobs(MERGE_REQUEST)).toEqual(["check", "plan"]);
    expect(jobs({ ...PUSH, CI_COMMIT_BRANCH: "feature" })).toEqual(["check", "fmt", "fmt-push"]);
  });

  it("runs one job for each schedule, the resume's among them", async () => {
    const jobs = await estate(CONFIG);
    expect(jobs(schedule())).toEqual(["terragucci-drift"]);
    expect(jobs(schedule("resume"))).toEqual(["resume"]);
    expect(jobs(schedule("comments"))).toEqual(["comments"]);
    expect(jobs(schedule("rollouts"))).toEqual(["rollout"]);
    expect(jobs({ ...schedule(), CHANT_PLAN_NOTES: "1" })).toEqual(["plan-note"]);
  });

  it("runs the check alone in a pipeline a person starts, which applies nothing", async () => {
    expect((await estate(CONFIG))({ CI_PIPELINE_SOURCE: "web" })).toEqual(["check"]);
  });
});

describe("the pipelines of a repo that applies before the merge", () => {
  it("runs the waves in the pipeline the comments job starts, and confirms on the merge", async () => {
    const jobs = await estate(`${NOTES}apply: { when: pull-request, merge: auto, merge_token_env: MERGE_TOKEN, resume: 15 }\n`);
    expect(jobs({ CI_PIPELINE_SOURCE: "api", CHANT_BEFORE_MERGE_HEAD: "a".repeat(40), CHANT_BEFORE_MERGE_PR: "7" })).toEqual(["apply-wave-1-plan", "apply-wave-1-gate", "apply-wave-1", "apply-wave-1-record", "pr-merge", "apply-done"]);
    expect(jobs(PUSH)).toEqual(["check", "confirm", "tips"]);
    expect(jobs(schedule("resume"))).toEqual(["resume"]);
  });
});

describe("the pipelines of a repo whose merge cuts a release", () => {
  const CONFIG = `environments:\n  dev: { roots: ["envs/dev/**"], soak: { duration: 1h } }\n  prod: { roots: ["envs/prod/**"] }\npromotion: [dev, prod]\ndrift: "0 6 * * *"\n${NOTES}recheck: { schedule: "*/15 * * * *" }\n`;

  it("cuts on the merge and promotes the one environment a person names", async () => {
    const jobs = await estate(CONFIG);
    expect(jobs(PUSH)).toEqual(["check", "stale-notes", "tips", "release-cut"]);
    const promotes = (env: string) => jobs({ CI_PIPELINE_SOURCE: "web", CHANT_PROMOTE_STAGE: env, CHANT_PROMOTE_RELEASE: "0.1.0" }).filter((j) => j.startsWith("promote-"));
    expect(promotes("dev")).toEqual(["promote-dev"]);
    expect(promotes("prod")).toEqual(["promote-prod"]);
    expect(promotes("elsewhere")).toEqual([]);
  });

  it("rechecks on a plain schedule, beside drift, and never on the comments schedule", async () => {
    const jobs = await estate(CONFIG);
    expect(jobs(schedule())).toEqual(["terragucci-drift", "recheck-dev", "recheck-prod"]);
    expect(jobs(schedule("comments"))).toEqual(["comments"]);
    expect(jobs({ ...schedule(), CHANT_PLAN_NOTES: "1" })).toEqual(["plan-note"]);
  });
});
