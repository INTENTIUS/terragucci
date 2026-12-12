import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TOOL_VERSIONS } from "../src/images";
import { parseYAML } from "@intentius/chant/yaml";
import { dashboardSettings, renderDashboards } from "../src/dashboards";
import { init } from "../src/init";
import { MARKER } from "../src/render";
import { git, tmp, twoRootRepo, write } from "./helpers";

/** The waves spec init writes, which chant's wave jobs read (its gate and approval per wave). */
const specOf = (dir: string): { waves: { runs: { target: string }[]; gate: string; approval: string }[] } =>
  JSON.parse(readFileSync(join(dir, ".chant/op-waves/tf-apply.spec.json"), "utf-8"));
const gatesOf = (dir: string): string[] => specOf(dir).waves.map((w) => w.gate);

function withRemote(remote: string): string {
  const dir = twoRootRepo();
  git(dir, "init", "-q");
  git(dir, "remote", "add", "origin", remote);
  return dir;
}

describe("init", () => {
  it.each([
    ["https://github.com/acme/infra.git", ".github/workflows/terragucci.yml", "github"],
    ["https://codeberg.org/acme/infra.git", ".forgejo/workflows/terragucci.yml", "forgejo"],
    ["git@gitlab.com:acme/infra.git", ".gitlab/terragucci.yml", "gitlab"],
  ])("own_jobs from a file in %s: init writes the jobs into the pipeline as they are, and again on the next init", async (remote, file, forge) => {
    const job = forge === "gitlab"
      ? 'explain:\n  stage: apply\n  needs: [apply-wave-1]\n  rules:\n    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH\n      when: on_failure\n  script:\n    - echo "wave 1 was refused: ${CI_JOB_ID}"\n'
      : 'explain:\n  needs: apply-wave-1\n  if: failure()\n  runs-on: ubuntu-latest\n  steps:\n    - run: echo "${{ github.run_id }}"\n      env: { KEY: "${{ secrets.KEY }}" }\n';
    const dir = write(withRemote(remote), { "terragucci.yml": "own_jobs: ci/own-jobs.yml\n", "ci/own-jobs.yml": job });
    const first = await init(dir, { binary: "tofu" });
    const text = readFileSync(join(dir, file), "utf-8");
    const doc = parseYAML(text) as Record<string, any>;
    const jobs = forge === "gitlab" ? doc : doc.jobs;
    expect(jobs.explain).toEqual(parseYAML(job).explain);
    expect(text).toContain("# Your own jobs, from own_jobs in terragucci.yml, as they are there.");
    // The next init writes the same file, own job and all.
    const again = await init(dir, { binary: "tofu" });
    expect(again.files.find((f) => f.path.endsWith(file))?.status).toBe("unchanged");
    expect(readFileSync(join(dir, file), "utf-8")).toBe(text);
    expect(first.files.find((f) => f.path.endsWith(file))?.status).toBe("created");
  });

  it("drift with binary: choudoufu runs for roots under live resource markers and for roots without them", async () => {
    const live = `terraform {\n  live {\n    estate = "shop-app"\n  }\n}\n\nresource "terraform_data" "x" {\n  input = 1\n}\n`;
    const stock = `terraform {\n  backend "s3" {\n    bucket = "b"\n    key    = "net.tfstate"\n  }\n}\n`;
    const repo = (files: Record<string, string>) => write(withRemote("https://codeberg.org/acme/infra.git"), files);
    await expect(init(repo({ "terragucci.yml": 'binary: choudoufu\ndrift: "0 6 * * *"\n', "app/main.tf": live, "net/main.tf": stock }), { dryRun: true })).resolves.toBeDefined();
    await expect(init(repo({ "terragucci.yml": 'binary: choudoufu\ndrift: "0 6 * * *"\n', "net/main.tf": stock, "net/estate.chdf.hcl": 'estate = "net"\n' }), { dryRun: true })).resolves.toBeDefined();
  });

  it("own_jobs refuses a missing file, a file that holds no jobs, and a name terragucci gives a job", async () => {
    const gh = (files: Record<string, string>) => write(withRemote("https://github.com/acme/infra.git"), files);
    await expect(init(gh({ "terragucci.yml": "own_jobs: ci/none.yml\n" }), { binary: "tofu", dryRun: true })).rejects.toThrow("own_jobs names ci/none.yml, which the repo does not have");
    await expect(init(gh({ "terragucci.yml": "own_jobs: ci/j.yml\n", "ci/j.yml": "- a\n- b\n" }), { binary: "tofu", dryRun: true })).rejects.toThrow("own_jobs (ci/j.yml) must be a map of job name to job");
    await expect(init(gh({ "terragucci.yml": "own_jobs: ci/j.yml\n", "ci/j.yml": "explain: []\n" }), { binary: "tofu", dryRun: true })).rejects.toThrow("own_jobs (ci/j.yml).explain must be a job");
    await expect(init(gh({ "terragucci.yml": "own_jobs:\n  check:\n    runs-on: ubuntu-latest\n" }), { binary: "tofu", dryRun: true })).rejects.toThrow("own_jobs.check: terragucci writes a job of that name");
    const gl = write(withRemote("git@gitlab.com:acme/infra.git"), { "terragucci.yml": "own_jobs:\n  variables:\n    script: [x]\n" });
    await expect(init(gl, { binary: "tofu", dryRun: true })).rejects.toThrow("own_jobs.variables: GitLab reads variables as a keyword");
  });

  it("comments on GitLab: the pipeline gets the comments job, and the note names the schedule and its variable", async () => {
    const dir = write(withRemote("git@gitlab.com:acme/infra.git"), { "terragucci.yml": "comments: \"*/5 * * * *\"\n" });
    const r = await init(dir, { binary: "tofu", dryRun: true });
    const pipeline = r.files.find((f) => f.path.endsWith(".gitlab/terragucci.yml"))!;
    expect(parseYAML(pipeline.content.split("\n").filter((l) => !l.startsWith("#")).join("\n")).comments).toBeDefined();
    expect(r.notes.join("\n")).toMatch(/comments is set: add a pipeline schedule with the cron \*\/5 \* \* \* \* and the variable TERRAGUCCI_SCHEDULE set to comments/);
    const gh = write(withRemote("https://github.com/acme/infra.git"), { "terragucci.yml": "comments: \"*/5 * * * *\"\n" });
    await expect(init(gh, { binary: "tofu", dryRun: true })).rejects.toThrow(/comments is for GitLab/);
  });

  it("rollouts writes the rollout workflow beside the pipeline, respond.rollout: off leaves it out, and init removes the one it wrote", async () => {
    const dir = write(withRemote("https://github.com/acme/infra.git"), { "terragucci.yml": 'rollouts: "*/15 * * * *"\n' });
    const before = await init(dir, { binary: "tofu", dryRun: true });
    let r = await init(dir, { binary: "tofu" });
    const path = join(dir, ".github/workflows/terragucci-rollout.yml");
    expect(r.files.map((f) => [f.path.slice(dir.length + 1), f.status])).toContainEqual([".github/workflows/terragucci-rollout.yml", "created"]);
    expect(readFileSync(path, "utf-8")).toContain("terragucci respond rollout --mode apply");
    // The pipeline is the one a repo without rollouts gets.
    const plain = await init(write(withRemote("https://github.com/acme/infra.git"), {}), { binary: "tofu", dryRun: true });
    expect(before.files[0]!.content).toBe(plain.files[0]!.content);

    write(dir, { "terragucci.yml": 'rollouts: "*/15 * * * *"\nrespond:\n  rollout: "off"\n' });
    r = await init(dir, { binary: "tofu", dryRun: true });
    expect(r.files.find((f) => f.path === path)?.status).toBe("removed");
    expect(r.notes).toContain("rollouts is set and respond.rollout is off, so no rollout job is written");
    r = await init(dir, { binary: "tofu" });
    expect(existsSync(path)).toBe(false);
    r = await init(dir, { binary: "tofu" });
    expect(r.files.some((f) => f.path === path)).toBe(false);
  });

  it("review.agent writes the review workflow beside the pipeline, refuses one it did not write, and removes the one it wrote once review is off", async () => {
    const dir = write(withRemote("https://github.com/acme/infra.git"), { "terragucci.yml": "review:\n  agent: true\n" });
    const path = join(dir, ".github/workflows/terragucci-review.yml");
    let r = await init(dir, { binary: "tofu" });
    expect(r.files.find((f) => f.path === path)?.status).toBe("created");
    expect(readFileSync(path, "utf-8")).toContain("workflow_run:");
    write(dir, { "terragucci.yml": "review:\n  agent: false\n" });
    r = await init(dir, { binary: "tofu" });
    expect(r.files.find((f) => f.path === path)?.status).toBe("removed");
    expect(existsSync(path)).toBe(false);
    write(dir, { "terragucci.yml": "review:\n  agent: true\n", ".github/workflows/terragucci-review.yml": "name: mine\n" });
    await expect(init(dir, { binary: "tofu", dryRun: true })).rejects.toThrow(/terragucci-review.yml exists and terragucci did not write it/);
  });

  it("rollouts as a map with a schedule and watch rules writes the same rollout workflow on that cron", async () => {
    const dir = write(withRemote("https://github.com/acme/infra.git"), { "terragucci.yml": 'rollouts:\n  schedule: "*/20 * * * *"\n  watch:\n    - module: "acme/*/aws"\n' });
    await init(dir, { binary: "tofu" });
    const text = readFileSync(join(dir, ".github/workflows/terragucci-rollout.yml"), "utf-8");
    expect(text).toContain("terragucci respond rollout --mode apply");
    expect(text).toContain("*/20 * * * *");
  });

  it("rollouts refuses to overwrite a rollout workflow it did not write, and on GitLab names the schedule to add", async () => {
    const dir = write(withRemote("https://github.com/acme/infra.git"), { "terragucci.yml": 'rollouts: "*/15 * * * *"\n', ".github/workflows/terragucci-rollout.yml": "name: mine\n" });
    await expect(init(dir, { binary: "tofu", dryRun: true })).rejects.toThrow(/terragucci-rollout.yml exists and terragucci did not write it/);
    const gl = write(withRemote("git@gitlab.com:acme/infra.git"), { "terragucci.yml": 'rollouts: "*/15 * * * *"\n' });
    const r = await init(gl, { binary: "tofu", dryRun: true });
    expect(r.notes.join("\n")).toMatch(/rollouts is set: add a pipeline schedule with the cron \*\/15 \* \* \* \* and the variable TERRAGUCCI_SCHEDULE set to rollouts/);
  });

  it("apply.resume writes the resume workflow beside the pipeline, refuses one it did not write, and removes the one it wrote once apply.resume goes", async () => {
    const dir = write(withRemote("https://github.com/acme/infra.git"), { "terragucci.yml": "apply:\n  resume: 10\n" });
    const path = join(dir, ".github/workflows/terragucci-resume.yml");
    let r = await init(dir, { binary: "tofu" });
    expect(r.files.find((f) => f.path === path)?.status).toBe("created");
    expect(readFileSync(path, "utf-8").startsWith(MARKER)).toBe(true);
    write(dir, { "terragucci.yml": "gate: on-destructive\n" });
    r = await init(dir, { binary: "tofu", dryRun: true });
    expect(r.files.find((f) => f.path === path)?.status).toBe("removed");
    r = await init(dir, { binary: "tofu" });
    expect(existsSync(path)).toBe(false);
    r = await init(dir, { binary: "tofu" });
    expect(r.files.some((f) => f.path === path)).toBe(false);
    // A resume workflow terragucci did not write is neither overwritten nor removed.
    write(dir, { "terragucci.yml": "apply:\n  resume: 10\n", ".github/workflows/terragucci-resume.yml": "name: mine\n" });
    await expect(init(dir, { binary: "tofu", dryRun: true })).rejects.toThrow(/terragucci-resume.yml exists and terragucci did not write it/);
    write(dir, { "terragucci.yml": "gate: on-destructive\n" });
    r = await init(dir, { binary: "tofu", dryRun: true });
    expect(r.files.some((f) => f.path === path)).toBe(false);
  });

  it("apply.resume and ephemeral on GitLab: the notes name each schedule's cron and its TERRAGUCCI_SCHEDULE variable", async () => {
    const gl = write(withRemote("git@gitlab.com:acme/infra.git"), { "terragucci.yml": 'apply:\n  resume: 10\nephemeral:\n  roots: ["app"]\n  sweep: 15\n' });
    const notes = (await init(gl, { binary: "tofu", dryRun: true })).notes.join("\n");
    expect(notes).toMatch(/apply\.resume is set: add a pipeline schedule with the cron \*\/10 \* \* \* \* and the variable TERRAGUCCI_SCHEDULE set to resume/);
    expect(notes).toMatch(/ephemeral is set: add a pipeline schedule with the cron \*\/15 \* \* \* \* and the variable TERRAGUCCI_SCHEDULE set to ephemeral/);
    // The default sweep, 30 minutes.
    const dflt = write(withRemote("git@gitlab.com:acme/infra.git"), { "terragucci.yml": 'ephemeral:\n  roots: ["app"]\n' });
    expect((await init(dflt, { binary: "tofu", dryRun: true })).notes.join("\n")).toMatch(/cron \*\/30 \* \* \* \* and the variable TERRAGUCCI_SCHEDULE set to ephemeral/);
    // GitHub schedules both in workflows of its own, so no note asks for one.
    const gh = write(withRemote("https://github.com/acme/infra.git"), { "terragucci.yml": "apply:\n  resume: 10\n" });
    expect((await init(gh, { binary: "tofu", dryRun: true })).notes.join("\n")).not.toMatch(/TERRAGUCCI_SCHEDULE set to resume/);
  });

  it("gitlab.token: protected says how to protect the variable, and needs no comments schedule", async () => {
    const dir = write(withRemote("git@gitlab.com:acme/infra.git"), { "terragucci.yml": "gitlab:\n  token: protected\n" });
    const r = await init(dir, { binary: "tofu", dryRun: true });
    const doc = parseYAML(r.files.find((f) => f.path.endsWith(".gitlab/terragucci.yml"))!.content.split("\n").filter((l) => !l.startsWith("#")).join("\n")) as Record<string, any>;
    expect(doc.plan.variables.TG_TOKEN).toBeUndefined();
    expect(r.notes.join("\n")).toMatch(/gitlab\.token is protected: under Settings > CI\/CD > Variables, edit GITLAB_TOKEN and tick Protect variable and Mask variable/);
    // The default names no protection.
    expect((await init(withRemote("git@gitlab.com:acme/infra.git"), { binary: "tofu", dryRun: true })).notes.join("\n")).not.toMatch(/gitlab\.token/);
  });

  it("on GitLab, names the plan notes schedule chant's plan-note job runs in (terragucci issue 1411)", async () => {
    const r = await init(withRemote("git@gitlab.com:acme/infra.git"), { binary: "tofu", dryRun: true });
    expect(r.notes).toContain("plan notes: add a pipeline schedule on the default branch with the cron */5 * * * * and the variables CHANT_PLAN_NOTES set to 1 and TERRAGUCCI_SCHEDULE set to plan-notes under CI/CD > Schedules, and give GITLAB_TOKEN the api scope: its plan-note job posts each open merge request's plan note and terragucci/plan once the merge request's plan job ends");
    expect((await init(withRemote("git@github.com:acme/infra.git"), { binary: "tofu", dryRun: true })).notes.join("\n")).not.toContain("plan notes");
  });

  it("on GitLab, apply.when pull-request needs comments and a merge token, and then writes chant's split waves and pr-merge", async () => {
    const dir = withRemote("git@gitlab.com:acme/infra.git");
    write(dir, { "terragucci.yml": "apply:\n  when: pull-request\n" });
    await expect(init(dir, { binary: "tofu" })).rejects.toThrow(/pull-request on GitLab needs comments: <cron>.*needs apply\.merge_token_env/);
    expect(existsSync(join(dir, ".gitlab-ci.yml"))).toBe(false);
    write(dir, { "terragucci.yml": "comments: \"*/5 * * * *\"\napply:\n  when: pull-request\n  merge: auto\n  merge_token_env: MERGE_TOKEN\n" });
    const r = await init(dir, { binary: "tofu", dryRun: true });
    const doc = parseYAML(r.files.find((f) => f.path.endsWith(".gitlab/terragucci.yml"))!.content.split("\n").filter((l) => !l.startsWith("#")).join("\n"));
    // Before merge each wave plans, gates, applies and records in jobs of its own; mr-apply is gone.
    expect(Object.keys(doc)).toEqual(expect.arrayContaining(["apply-wave-1-plan", "apply-wave-1-gate", "apply-wave-1", "apply-wave-1-record", "pr-merge", "confirm", "comments"]));
    expect(doc["mr-apply"]).toBeUndefined();
  });

  it.each([
    ["https://github.com/acme/infra.git", ".github/workflows/terragucci.yml"],
    ["git@gitlab.com:acme/infra.git", ".gitlab/terragucci.yml"],
    ["https://codeberg.org/acme/infra.git", ".forgejo/workflows/terragucci.yml"],
  ])("a repo whose origin is %s gets %s", async (remote, path) => {
    const dir = withRemote(remote);
    const r = await init(dir, { binary: "tofu" });
    // approval: ledger is the default, and it needs no chant.workspace.json. On GitLab the repo's .gitlab-ci.yml includes the pipeline.
    const gitlab = path.startsWith(".gitlab/");
    expect(r.files.map((f) => [f.path.slice(dir.length + 1), f.status])).toEqual([[path, "created"], ...(gitlab ? [] : [[".chant/op-waves/tf-apply.spec.json", "created"]]), ["chant.config.ts", "created"], ...(gitlab ? [[".gitlab-ci.yml", "created"]] : []), ["terragucci.components.json", "created"]]);
    const text = readFileSync(join(dir, path), "utf-8");
    expect(text.startsWith(MARKER)).toBe(true);
    const parsed = parseYAML(text.split("\n").filter((l) => !l.startsWith("#")).join("\n")) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(expect.arrayContaining(gitlab ? ["stages", "check", "apply-wave-1"] : ["name", "on", "jobs"]));
  });

  it("the pipeline applies the network before the app, and validates both", async () => {
    const dir = withRemote("https://github.com/acme/infra.git");
    const r = await init(dir, { binary: "tofu" });
    expect(r.layers).toEqual([["network"], ["app"]]);
    const text = readFileSync(r.files[0].path, "utf-8");
    expect(text).toContain("for dir in 'app' 'network'; do");
    // One chant wave job per wave: the network's wave first, and the app's needs it.
    expect(specOf(dir).waves.map((w) => w.runs.map((x) => x.target))).toEqual([["network"], ["app"]]);
    expect(text).toContain("terragucci run wave --spec .chant/op-waves/tf-apply.spec.json --wave 1 --render-spec");
    expect(text).toContain("terragucci run wave --spec .chant/op-waves/tf-apply.spec.json --wave 2 --render-spec");
    expect(text).toMatch(/apply-wave-2:\n(?:.*\n)*? {4}needs:\n {6}- apply-wave-1\n/);
  });

  it("a second run changes nothing", async () => {
    const dir = withRemote("https://github.com/acme/infra.git");
    await init(dir, { binary: "tofu" });
    const again = await init(dir, { binary: "tofu" });
    expect(again.files.map((f) => f.status)).toEqual(["unchanged", "unchanged", "unchanged", "unchanged"]);
  });

  it("refuses to overwrite a pipeline file it did not write, unless forced", async () => {
    const dir = write(withRemote("https://github.com/acme/infra.git"), { ".github/workflows/terragucci.yml": "name: mine\n" });
    await expect(init(dir, { binary: "tofu" })).rejects.toThrow(/terragucci did not write it/);
    const forced = await init(dir, { binary: "tofu", force: true });
    expect(forced.files[0].status).toBe("updated");
  });

  it("an undetectable forge needs --forge, which is then saved to terragucci.yml", async () => {
    const dir = withRemote("https://git.example.com/acme/infra.git");
    await expect(init(dir)).rejects.toThrow(/pass --forge/);
    const r = await init(dir, { forge: "gitlab" });
    expect(r.configNote).toMatch(/records forge/);
    expect(readFileSync(join(dir, "terragucci.yml"), "utf-8")).toBe("forge: gitlab\n");
    expect((await init(dir)).files.map((f) => f.status)).toEqual(["unchanged", "unchanged", "unchanged", "unchanged"]);
  });

  it("a detectable choice is not written to terragucci.yml", async () => {
    const dir = withRemote("https://github.com/acme/infra.git");
    const r = await init(dir, { forge: "github" });
    expect(r.configNote).toBe("no terragucci.yml needed (defaults fit)");
    expect(existsSync(join(dir, "terragucci.yml"))).toBe(false);
  });

  it("a --binary that the config contradicts is noted, and one it lacks names the line to add", async () => {
    const dir = write(withRemote("https://github.com/acme/infra.git"), { "terragucci.yml": "binary: terraform\n" });
    const r = await init(dir, { binary: "tofu", dryRun: true });
    expect(r.notes.join("\n")).toMatch(/--binary tofu is ignored: terragucci.yml sets binary: terraform/);
    const bare = write(withRemote("https://github.com/acme/infra.git"), { "terragucci.yml": "roots: [network]\n" });
    await expect(init(bare, { binary: "choudoufu", dryRun: true })).rejects.toThrow(/terragucci.yml exists and init does not edit it; add binary: choudoufu to it/);
  });

  it("terragucci.yml roots, binary, version and env reach the pipeline", async () => {
    const dir = write(withRemote("https://github.com/acme/infra.git"), {
      "terragucci.yml": `roots: ["network"]\nbinary: terraform\nversion: "${TOOL_VERSIONS.terraform}"\nenv:\n  AWS_REGION: eu-west-1\n`,
    });
    const r = await init(dir);
    expect(r.roots).toEqual(["network"]);
    const text = readFileSync(r.files[0].path, "utf-8");
    expect(text).toContain("ghcr.io/intentius/terragucci-terraform:");
    expect(text).not.toContain("terragucci install");
    expect(text).toContain("AWS_REGION: eu-west-1");
    expect(text).not.toContain("'app'");
  });

  it("the canary wave and the gate policy reach the apply jobs", async () => {
    const dir = write(withRemote("https://github.com/acme/infra.git"), { "terragucci.yml": 'gate: always\nwaves:\n  canary: ["app"]\n' });
    const r = await init(dir, { binary: "tofu" });
    expect(r.notes.join("\n")).not.toMatch(/gated waves/);
    const text = readFileSync(r.files[0].path, "utf-8");
    // The waves spec chant's wave jobs read: the canary wave first, every wave under gate: always.
    expect(specOf(dir).waves.map((w) => [w.runs.map((x) => x.target), w.gate])).toEqual([[["app"], "always"], [["network"], "always"]]);
    expect(text).toContain("apply-wave-2:");
    expect(text).not.toContain("apply-wave-3:");
  });

  it("under approval: sealed, chant.workspace.json lists every wave gate under identity.gates, so each needs a sealed approval", async () => {
    const dir = write(withRemote("https://github.com/acme/infra.git"), { "terragucci.yml": 'approval: sealed\nwaves:\n  canary: ["app"]\n' });
    await init(dir, { binary: "tofu" });
    expect(JSON.parse(readFileSync(join(dir, "chant.workspace.json"), "utf-8"))).toEqual({
      name: "infra",
      schema: 1,
      minReader: "0.102.0",
      members: [],
      identity: { gates: { "wave-1": {}, "wave-2": {} } },
    });
  });

  it("an existing chant.workspace.json keeps what it has and gains the gates it lacks", async () => {
    const mine = { name: "shop", schema: 1, minReader: "0.90.0", members: [{ name: "app", path: "app" }], identity: { gates: { "wave-1": { class: "human" } } } };
    const dir = write(withRemote("https://github.com/acme/infra.git"), { "chant.workspace.json": JSON.stringify(mine) });
    const r = await init(dir, { binary: "tofu" });
    expect(r.files.map((f) => f.status)).toEqual(["created", "created", "created", "updated", "created"]);
    expect(JSON.parse(readFileSync(join(dir, "chant.workspace.json"), "utf-8"))).toEqual({
      ...mine,
      minReader: "0.102.0",
      identity: { gates: { "wave-1": { class: "human" }, "wave-2": {} } },
    });
    expect((await init(dir, { binary: "tofu" })).files.map((f) => f.status)).toEqual(["unchanged", "unchanged", "unchanged", "unchanged", "unchanged"]);
  });

  it("under approval: ledger, the default, init writes no chant.workspace.json and the pipeline carries no --approval", async () => {
    const dir = withRemote("https://github.com/acme/infra.git");
    const r = await init(dir, { binary: "tofu" });
    expect(existsSync(join(dir, "chant.workspace.json"))).toBe(false);
    expect(readFileSync(r.files[0].path, "utf-8")).not.toContain("--approval");
  });

  it("approval: ledger drops the wave gates an earlier init listed and keeps the rest of the declaration", async () => {
    const mine = { name: "shop", schema: 1, minReader: "0.102.0", members: [], identity: { attribution: "identified", gates: { "wave-1": {}, "wave-2": {}, "deploy-prod": {} } } };
    const dir = write(withRemote("https://github.com/acme/infra.git"), { "terragucci.yml": "approval: ledger\n", "chant.workspace.json": JSON.stringify(mine) });
    const r = await init(dir, { binary: "tofu" });
    expect(r.files.map((f) => f.status)).toEqual(["created", "created", "created", "updated", "created"]);
    expect(JSON.parse(readFileSync(join(dir, "chant.workspace.json"), "utf-8"))).toEqual({ ...mine, identity: { attribution: "identified", gates: { "deploy-prod": {} } } });
    expect((await init(dir, { binary: "tofu" })).files.map((f) => f.status)).toEqual(["unchanged", "unchanged", "unchanged", "unchanged", "unchanged"]);
  });

  it("with no approval key, a declaration that lists wave gates stays sealed, and --approval ledger is saved and drops them", async () => {
    const mine = { name: "shop", schema: 1, minReader: "0.102.0", members: [], identity: { gates: { "wave-1": {}, "wave-2": {} } } };
    const dir = write(withRemote("https://github.com/acme/infra.git"), { "chant.workspace.json": JSON.stringify(mine) });
    expect((await init(dir, { binary: "tofu" })).files.map((f) => f.status)).toEqual(["created", "created", "created", "unchanged", "created"]);
    const r = await init(dir, { binary: "tofu", approval: "ledger" });
    expect(readFileSync(join(dir, "terragucci.yml"), "utf-8")).toBe("approval: ledger\n");
    expect(r.configNote).toMatch(/records approval/);
    expect(JSON.parse(readFileSync(join(dir, "chant.workspace.json"), "utf-8"))).toEqual({ name: "shop", schema: 1, minReader: "0.102.0", members: [] });
  });

  it("--approval sealed is saved to terragucci.yml and lists the wave gates", async () => {
    const dir = withRemote("https://github.com/acme/infra.git");
    await init(dir, { binary: "tofu", approval: "sealed" });
    expect(readFileSync(join(dir, "terragucci.yml"), "utf-8")).toBe("approval: sealed\n");
    expect(JSON.parse(readFileSync(join(dir, "chant.workspace.json"), "utf-8")).identity.gates).toEqual({ "wave-1": {}, "wave-2": {} });
  });

  it.each([
    ["never", "never"],
    ["on-destructive", "on-destructive"],
    ["always", "always"],
  ] as const)("--gate %s renders the pipeline with it and writes gate: into a new terragucci.yml", async (gate, want) => {
    const dir = withRemote("https://github.com/acme/infra.git");
    const r = await init(dir, { binary: "tofu", gate });
    expect(gatesOf(dir)).toEqual([want, want]);
    expect(readFileSync(join(dir, "terragucci.yml"), "utf-8")).toBe(`gate: ${want}\n`);
    expect(r.configNote).toBe(`terragucci.yml records gate: ${want}`);
    // The next run reads the key, and changes nothing.
    const again = await init(dir, { binary: "tofu", gate });
    expect(again.files.every((f) => f.status === "unchanged")).toBe(true);
    expect(gatesOf(dir)).toEqual([want, want]);
  });

  it("--gate adds gate: to an existing terragucci.yml and keeps the rest of it", async () => {
    const dir = write(withRemote("https://github.com/acme/infra.git"), { "terragucci.yml": "# ours\nbinary: tofu\n" });
    const dry = await init(dir, { gate: "never", dryRun: true });
    expect(dry.files.find((f) => f.path === join(dir, "terragucci.yml"))).toMatchObject({ status: "updated", content: "# ours\nbinary: tofu\ngate: never\n" });
    expect(readFileSync(join(dir, "terragucci.yml"), "utf-8")).toBe("# ours\nbinary: tofu\n");
    const r = await init(dir, { gate: "never" });
    expect(readFileSync(join(dir, "terragucci.yml"), "utf-8")).toBe("# ours\nbinary: tofu\ngate: never\n");
    expect(gatesOf(dir)).toEqual(["never", "never"]);
    expect(r.configNote).toBe("terragucci.yml records gate: never");
  });

  it("--gate that differs from the config's gate is refused without --force, and with it replaces the line", async () => {
    const dir = write(withRemote("https://github.com/acme/infra.git"), { "terragucci.yml": "gate: always\nbinary: tofu\n" });
    await expect(init(dir, { gate: "never" })).rejects.toThrow("--gate never differs from terragucci.yml, which sets gate: always; pass --force to write gate: never into it, or drop --gate");
    expect(readFileSync(join(dir, "terragucci.yml"), "utf-8")).toBe("gate: always\nbinary: tofu\n");
    await init(dir, { gate: "never", force: true });
    expect(readFileSync(join(dir, "terragucci.yml"), "utf-8")).toBe("gate: never\nbinary: tofu\n");
    expect(gatesOf(dir)).toEqual(["never", "never"]);
  });

  it("--gate on-destructive agrees with a config that spells it on-destroy, and leaves the file alone", async () => {
    const dir = write(withRemote("https://github.com/acme/infra.git"), { "terragucci.yml": "gate: on-destroy\n" });
    const r = await init(dir, { binary: "tofu", gate: "on-destructive" });
    expect(r.files.some((f) => f.path === join(dir, "terragucci.yml"))).toBe(false);
    expect(readFileSync(join(dir, "terragucci.yml"), "utf-8")).toBe("gate: on-destroy\n");
  });

  it("a control repo's project carries its approval in the waves spec, since it has no config of its own to read at base", async () => {
    const dir = withRemote("https://github.com/acme/infra.git");
    await init(dir, { settings: { gate: "on-destructive", drift: false, runtime: "forge", tips: true, env: {}, binary: "tofu", approval: "sealed" } });
    expect(specOf(dir).waves.map((w) => [w.gate, w.approval])).toEqual([["on-destructive", "sealed"], ["on-destructive", "sealed"]]);
    expect(JSON.parse(readFileSync(join(dir, "chant.workspace.json"), "utf-8")).identity.gates).toEqual({ "wave-1": {}, "wave-2": {} });
  });

  it("a repo with no roots is an error that says what a root is", async () => {
    const dir = write(tmp(), { "README.md": "x" });
    await expect(init(dir, { forge: "github" })).rejects.toThrow(/backend or a provider block/);
  });

  it("writes the dashboards the declarations render, from the template the bundle carries (#163)", async () => {
    const dir = write(withRemote("https://codeberg.org/acme/infra.git"), {
      "terragucci.yml": "binary: tofu\ndashboards: true\nreports:\n  bucket: s3://terragucci-reports\n  prefix: reports\n  url: http://localhost:4580/terragucci-reports\n",
    });
    const r = await init(dir, { dryRun: true });
    const written = r.files.filter((f) => f.path.includes("/observability/terragucci/")).map((f) => [f.path.slice(dir.length + 1), f.content]);
    const want = renderDashboards(dashboardSettings(true)!, { reports: "http://localhost:4580/terragucci-reports/reports" }).map((f) => [f.path, f.content]);
    expect(written).toEqual(want);
  });

  it("a control repo config is refused", async () => {
    const dir = write(withRemote("https://github.com/acme/infra.git"), { "terragucci.yml": "projects:\n  github.com/a/b: {}\n" });
    await expect(init(dir)).rejects.toThrow(/run terragucci reconcile instead/);
  });
});

describe("describeInit", async () => {
  const { describeInit } = await import("../src/init");
  it("a dry run says would write, and writes nothing", async () => {
    const dir = withRemote("https://github.com/acme/infra.git");
    const r = await init(dir, { binary: "tofu", dryRun: true });
    expect(describeInit(dir, r, true)).toContain("would write .github/workflows/terragucci.yml");
    expect(existsSync(join(dir, ".github"))).toBe(false);
  });
});

describe("init for roots whose only state block is cloud", async () => {
  const { describeInit } = await import("../src/init");
  const { BucketCheckError } = await import("@intentius/chant/bucket-check");
  const cloud = (name: string) => `terraform {\n  cloud {\n    organization = "acme"\n    workspaces {\n      name = "${name}"\n    }\n  }\n}\n`;
  const live = `terraform {\n  live {\n    estate = "kept"\n  }\n}\n`;
  const env = { AWS_REGION: "eu-west-1" } as NodeJS.ProcessEnv;
  const ok = async (_t: unknown, o: { namespaces: string[] }) => ({ store: "s3" as const, bucket: "records", namespaces: o.namespaces, correct: true, settings: [] });
  const repo = (files: Record<string, string> = {}) => write(withRemote("https://github.com/acme/infra.git"), { "shop/main.tf": cloud("shop"), "billing/main.tf": cloud("billing"), "kept/main.tf": live, ...files });
  const stub = (out: string) => async () => ({ status: 0, stdout: out, stderr: "" });
  const base = { binary: "choudoufu" as const, env, records: "s3://records", coldStart: { check: ok as never, onPath: () => true } };

  it("with --records writes an estate file beside each cloud root: distinct literal names and the bucket; a root with a live block is untouched", async () => {
    const dir = repo();
    await init(dir, { ...base, liveExec: stub("{}") });
    const shop = readFileSync(join(dir, "shop/estate.chdf.hcl"), "utf-8");
    const billing = readFileSync(join(dir, "billing/estate.chdf.hcl"), "utf-8");
    expect(shop).toContain('estate = "infra-shop"');
    expect(billing).toContain('estate = "infra-billing"');
    for (const t of [shop, billing]) {
      expect(t).toContain('record_store "s3" {');
      expect(t).toContain('bucket = "records"');
      expect(t).toContain('region = "eu-west-1"');
    }
    // The cloud block stays, and the root with a live block gets no file.
    expect(readFileSync(join(dir, "shop/main.tf"), "utf-8")).toContain("cloud {");
    expect(existsSync(join(dir, "kept/estate.chdf.hcl"))).toBe(false);
    expect(readFileSync(join(dir, "kept/main.tf"), "utf-8")).toBe(live);
  });

  it("never edits an estate file or a live block that is there, and says so", async () => {
    const dir = repo({ "shop/estate.chdf.hcl": 'estate = "mine"\n', "billing/live.tf": live });
    const r = await init(dir, { ...base, liveExec: stub("{}") });
    expect(readFileSync(join(dir, "shop/estate.chdf.hcl"), "utf-8")).toBe('estate = "mine"\n');
    expect(r.cold?.roots.map((x) => [x.root, x.status])).toEqual([["billing", "kept"], ["shop", "kept"]]);
    expect(describeInit(dir, r)).toContain("estate: shop: kept as it is, estate.chdf.hcl is there; init never edits one");
  });

  it("a cloud root without --records refuses, naming the flag, and writes nothing", async () => {
    const dir = repo();
    await expect(init(dir, { ...base, records: undefined as never, liveExec: stub("{}") })).rejects.toThrow(/add --records s3:\/\/<bucket>/);
    expect(existsSync(join(dir, "shop/estate.chdf.hcl"))).toBe(false);
    expect(existsSync(join(dir, ".github"))).toBe(false);
  });

  it("a named bucket that does not exist stops init before any write, and nothing creates it", async () => {
    const dir = repo();
    const missing = async () => {
      throw new BucketCheckError("s3: bucket records does not exist; the check creates no bucket");
    };
    await expect(init(dir, { ...base, coldStart: { check: missing as never, onPath: () => true }, liveExec: stub("{}") })).rejects.toThrow(/s3:\/\/records cannot be used.*does not exist.*creates and changes no bucket/);
    // The message names each setting the bucket needs, with the command that sets it.
    const msg = await init(dir, { ...base, coldStart: { check: missing as never, onPath: () => true }, liveExec: stub("{}") }).then(() => "", (e: Error) => e.message);
    expect(msg).toContain("versioning: aws s3api put-bucket-versioning --bucket records --versioning-configuration Status=Enabled");
    expect(msg).toContain("lifecycle: aws s3api put-bucket-lifecycle-configuration --bucket records");
    expect(msg).toContain("NoncurrentVersionExpiration");
    expect(msg).toContain("public_access_block: aws s3api put-public-access-block --bucket records");
    expect(existsSync(join(dir, "shop/estate.chdf.hcl"))).toBe(false);
    expect(existsSync(join(dir, ".github"))).toBe(false);
  });

  it("a bucket that fails the check stops init with the setting and its fix", async () => {
    const dir = repo();
    const failing = async () => ({ store: "s3" as const, bucket: "records", namespaces: [], correct: false, settings: [{ setting: "versioning" as const, verdict: "fail" as const, found: "versioning is Suspended", unwaivable: false, fix: "aws s3api put-bucket-versioning --bucket records --versioning-configuration Status=Enabled" }] });
    await expect(init(repo(), { ...base, coldStart: { check: failing as never, onPath: () => true }, liveExec: stub("{}") })).rejects.toThrow(/versioning is Suspended; fix: aws s3api put-bucket-versioning/);
  });

  it("--records names the region it needs, and is for choudoufu", async () => {
    await expect(init(repo(), { ...base, env: {}, liveExec: stub("{}") })).rejects.toThrow(/export AWS_REGION=<the bucket's region>/);
    await expect(init(repo(), { binary: "tofu", records: "s3://records", dryRun: true })).rejects.toThrow(/--records is for --binary choudoufu/);
  });

  it("--records under a stock binary from terragucci.yml says the file wins and to run init before import", async () => {
    await expect(init(repo({ "terragucci.yml": "binary: terraform\n" }), { ...base, dryRun: true, liveExec: stub("{}") })).rejects.toThrow(/terragucci\.yml sets binary: terraform\. That setting wins over --binary\. Set binary: choudoufu there.*Run init --binary choudoufu --records before import/);
  });

  it("prints what live-check says each root still asks of the platform, with file and line, and prints a kind it does not know generically", async () => {
    const doc = JSON.stringify({ hosted_service: { host: "app.terraform.io", findings: [
      { kind: "module_source", file: "main.tf", line: 10, address: "module.vpc", message: "the module comes from the private registry", replacement: "vendor it or use a git source" },
      { kind: "brand_new_kind", file: "vars.tf", line: 3, message: "something new" },
    ] } });
    const dir = repo();
    const r = await init(dir, { ...base, dryRun: true, liveExec: stub(doc) });
    const text = describeInit(dir, r, true);
    expect(text).toContain("platform: shop/main.tf:10 module_source module.vpc: the module comes from the private registry; instead: vendor it or use a git source");
    expect(text).toContain("platform: billing/vars.tf:3 brand_new_kind: something new");
  });

  it("says nothing about the platform when live-check prints no such section", async () => {
    const dir = repo();
    const r = await init(dir, { ...base, dryRun: true, liveExec: stub("{}") });
    expect(describeInit(dir, r, true)).not.toContain("platform:");
  });

  it("fetches the engine when it is not on the path, and prints its directory and the PATH line", async () => {
    const dir = repo();
    const r = await init(dir, { ...base, coldStart: { check: ok as never, onPath: () => false, fetchEngine: async (v) => `/opt/choudoufu-${v}` }, dryRun: false });
    const text = describeInit(dir, r);
    expect(text).toContain(`fetched choudoufu ${TOOL_VERSIONS.choudoufu} into /opt/choudoufu-${TOOL_VERSIONS.choudoufu}`);
    expect(text).toContain(`export PATH="/opt/choudoufu-${TOOL_VERSIONS.choudoufu}:$PATH"`);
  });

  describe("estate names", () => {
    // The estate each root's file names; a root with no file is left out.
    const named = (dir: string) => Object.fromEntries(["shop", "billing"].filter((r) => existsSync(join(dir, r, "estate.chdf.hcl"))).map((r) => [r, /estate = "([^"]+)"/.exec(readFileSync(join(dir, r, "estate.chdf.hcl"), "utf-8"))?.[1]]));

    it("carry the repository's name, so two repositories with the same root path get different estates", async () => {
      const a = write(withRemote("https://github.com/acme/infra.git"), { "shop/main.tf": cloud("shop") });
      const b = write(withRemote("https://github.com/acme/platform.git"), { "shop/main.tf": cloud("shop") });
      await init(a, { ...base, liveExec: stub("{}") });
      await init(b, { ...base, liveExec: stub("{}") });
      expect(named(a).shop).toBe("infra-shop");
      expect(named(b).shop).toBe("platform-shop");
    });

    it("start with estate_prefix when the config sets one", async () => {
      const dir = repo({ "terragucci.yml": "binary: choudoufu\nestate_prefix: acme-prod\n" });
      await init(dir, { ...base, liveExec: stub("{}") });
      expect(named(dir)).toEqual({ shop: "acme-prod-shop", billing: "acme-prod-billing" });
    });

    it("give each instance of a directory its own name, written in no file: one estate file with no estate line", async () => {
      const dir = repo({ "terragucci.yml": "binary: choudoufu\ninstances:\n  shop: [canary, prod]\n", "billing/main.tf": cloud("billing") });
      const r = await init(dir, { ...base, liveExec: stub("{}") });
      const file = readFileSync(join(dir, "shop/estate.chdf.hcl"), "utf-8");
      expect(file).not.toMatch(/^estate\s*=/m);
      expect(file).toContain('bucket = "records"');
      expect(r.cold?.roots.find((x) => x.root === "shop")?.instances).toEqual([
        { root: "shop@canary", estate: "infra-shop-canary" },
        { root: "shop@prod", estate: "infra-shop-prod" },
      ]);
      const text = describeInit(dir, r);
      expect(text).toContain("estate: shop@canary: infra-shop-canary (passed as -estate=infra-shop-canary on its plan and apply)");
      expect(text).toContain("estate: shop@prod: infra-shop-prod");
      expect(named(dir).billing).toBe("infra-billing");
    });

    it("refuse a cloud block that picks workspaces by tags, with file and line, until instances names them", async () => {
      const tagged = `# the workspaces\nterraform {\n  cloud {\n    organization = "acme"\n    workspaces {\n      tags = ["shop"]\n    }\n  }\n}\n`;
      const dir = repo({ "shop/main.tf": tagged });
      await expect(init(dir, { ...base, liveExec: stub("{}") })).rejects.toThrow(/shop\/main\.tf:3: the cloud block picks workspaces by tags.*instances: \{ shop: \[<name>, <name>\] \}/);
      expect(existsSync(join(dir, "shop/estate.chdf.hcl"))).toBe(false);
      const withInstances = repo({ "shop/main.tf": tagged, "terragucci.yml": "binary: choudoufu\ninstances:\n  shop: [canary, prod]\n" });
      const r = await init(withInstances, { ...base, liveExec: stub("{}") });
      expect(r.cold?.roots.find((x) => x.root === "shop")?.instances?.map((i) => i.estate)).toEqual(["infra-shop-canary", "infra-shop-prod"]);
    });

    it("refuse a name outside the marker grammar, and a records prefix beside instances", async () => {
      await expect(init(repo({ "terragucci.yml": `estate_prefix: ${"a".repeat(63)}\n`, ["x".repeat(70) + "/main.tf"]: cloud("x") }), { ...base, liveExec: stub("{}") })).rejects.toThrow(/outside the marker grammar/);
      const dir = repo({ "terragucci.yml": "binary: choudoufu\ninstances:\n  shop: [canary, prod]\n" });
      await expect(init(dir, { ...base, records: "s3://records/team", liveExec: stub("{}") })).rejects.toThrow(/prefix team.*shop runs as instances/);
    });
  });
});
