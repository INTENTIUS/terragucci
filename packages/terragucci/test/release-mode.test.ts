// apply.when: release, the default with promotion (terragucci#1600): the config keys, the pipeline declaration and
// the workflows init writes on the three forges. The promotes themselves run with the real tofu in promotion.test.ts.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseYAML as parse } from "@intentius/chant/yaml";
import { describe, expect, it, vi } from "vitest";
import { waitingStageWave } from "../src/approve";
import { main } from "../src/cli";
import { applyWhenOf, ConfigError, type ForgeName, mergeOnlySettings, promotionNeeds, validateConfig } from "../src/config";
import { committedDelivery, deliveryChange } from "../src/delivery";
import { init } from "../src/init";
import { committedPipeline, deliversByRelease } from "../src/pipeline";
import { SCHEDULE_VAR } from "../src/render";
import { afterCheckout, RELEASE_PATHS } from "../src/render-release";
import { cli } from "./cli-run";
import { git, tmp, write } from "./helpers";

const TF = 'terraform {\n  backend "s3" {\n    bucket = "b"\n    region = "us-east-1"\n  }\n}\nresource "terraform_data" "x" {}\n';
const WORKFLOW: Record<ForgeName, string> = { github: ".github/workflows/terragucci.yml", gitlab: ".gitlab/terragucci.yml", forgejo: ".forgejo/workflows/terragucci.yml" };
const FORGES = Object.keys(WORKFLOW) as ForgeName[];
const ENVIRONMENTS = 'environments:\n  dev: { roots: ["envs/dev/**"] }\n  prod: { roots: ["envs/prod/**"] }\n';

const estate = async (forge: ForgeName, config: string, environments = ENVIRONMENTS) => {
  const dir = tmp();
  write(dir, { "terragucci.yml": `forge: ${forge}\n${environments}${config}`, "envs/dev/net/main.tf": TF, "envs/prod/net/main.tf": TF });
  git(dir, "init", "-q", "-b", "main");
  const { notes } = await init(dir, { binary: "tofu" });
  const read = (path: string) => readFileSync(join(dir, path), "utf-8");
  return { dir, notes: notes.join("\n"), read, workflow: read(WORKFLOW[forge]) };
};
const PROMOTED = "promotion: [dev, prod]\n";
const problems = (raw: Record<string, unknown>): string => {
  try {
    validateConfig(raw, "config");
    return "";
  } catch (e) {
    if (e instanceof ConfigError) return (e.problems ?? [e.message]).join("\n");
    throw e;
  }
};
const environments = { dev: { roots: ["envs/dev/**"] }, prod: { roots: ["envs/prod/**"] } };
const promotion = ["dev", "prod"];

describe("the config of a release", () => {
  it("defaults to release with a promotion order, and to merge without one", () => {
    expect(applyWhenOf({ promotion })).toBe("release");
    expect(applyWhenOf({})).toBe("merge");
    expect(applyWhenOf({ promotion, apply: { when: "merge" } })).toBe("merge");
    expect(applyWhenOf({ promotion, apply: { when: "pull-request" } })).toBe("pull-request");
  });

  it("takes promote.approval's three values, release.first and an environment's targets", () => {
    for (const approval of ["per-wave", "pull-request", "promotion"]) expect(problems({ environments, promotion, promote: { approval }, release: { first: "1.0.0" } })).toBe("");
    expect(problems({ environments: { ...environments, dev: { ...environments.dev, targets: { net: "envs/dev/net" } } }, promotion })).toBe("");
    expect(problems({ environments, promotion, promote: { approval: "once" } })).toContain("promote.approval");
    expect(promotionNeeds({ environments, apply: { when: "release" } } as never, "config").join()).toContain("config.apply.when");
  });

  it.each([["alone", ""], ["with environments", ENVIRONMENTS]])("refuses apply.when: release with no promotion, %s, from config check, init and ci, and writes nothing", async (_, envs) => {
    const dir = write(tmp(), { "terragucci.yml": `forge: github\n${envs}apply: { when: release }\n`, "envs/dev/net/main.tf": TF, "envs/prod/net/main.tf": TF });
    git(dir, "init", "-q", "-b", "main");
    for (const argv of [["config", "check"], ["init", "--no-bucket-check"], ["ci"], ["ci", "--check"]]) {
      const r = await cli(dir, argv);
      expect(r.code, `${argv.join(" ")}: ${r.out}`).toBe(1);
      expect(r.err).toContain("config.apply.when: release needs promotion");
    }
    expect(existsSync(join(dir, ".github"))).toBe(false);
    expect(existsSync(join(dir, ".chant"))).toBe(false);
  });

  it("refuses it for a control repo's project once the defaults are merged in", async () => {
    const dir = write(tmp(), { "terragucci.yml": 'defaults: { apply: { when: release } }\nprojects:\n  "github.com/acme/infra": {}\n' });
    const r = await cli(dir, ["config", "check"]);
    expect(r.code, r.out).toBe(1);
    expect(r.err).toContain('projects["github.com/acme/infra"].apply.when: release needs promotion');
  });
});

describe("a repo with promotion that uses something only a merge's waves carry", () => {
  const TWO_ROLES = 'environments:\n  dev: { roots: ["envs/dev/**"] }\n  prod: { roots: ["envs/prod/**"] }\noidc:\n  roles:\n    "envs/prod/net": { plan: "arn:aws:iam::111111111111:role/p", apply: "arn:aws:iam::111111111111:role/a" }\n    "envs/prod/db": { plan: "arn:aws:iam::222222222222:role/p", apply: "arn:aws:iam::222222222222:role/a" }\n    "envs/dev/**": { plan: "arn:aws:iam::333333333333:role/p", apply: "arn:aws:iam::333333333333:role/a" }\n';
  /** [the place the messages name, terragucci.yml beside promotion, its environments, the files the repo has] */
  const CASES: [string, string, string, Record<string, string>][] = [
    ["config.apply.branches", 'apply: { branches: { release: ["envs/prod/**"] } }\n', ENVIRONMENTS, {}],
    ["config.waves.jobs", "waves: { jobs: 3 }\n", ENVIRONMENTS, {}],
    ["migrations/", "", ENVIRONMENTS, { "migrations/README.md": "moves\n" }],
    [".chant/pipeline.ts", "", ENVIRONMENTS, { ".chant/pipeline.ts": "export default {};\n" }],
    ["tools/dns", "", ENVIRONMENTS, { "tools/dns/main.tf": TF }],
    ["config.environments.prod", "", TWO_ROLES, { "envs/prod/db/main.tf": TF }],
  ];
  const repo = (config: string, envs: string, files: Record<string, string>) => {
    const dir = tmp();
    write(dir, { "terragucci.yml": `forge: github\n${envs}${PROMOTED}${config}`, "envs/dev/net/main.tf": TF, "envs/prod/net/main.tf": TF, ...files });
    git(dir, "init", "-q", "-b", "main");
    return dir;
  };
  /** The config with apply.when written into it. */
  const withWhen = (config: string, when: string) => (config.startsWith("apply: { ") ? config.replace("apply: { ", `apply: { when: ${when}, `) : `${config}apply: { when: ${when} }\n`);
  /** Every file init left in the repo but terragucci.yml, by path. */
  const written = (dir: string) => {
    const files = git(dir, "ls-files", "--others", "--cached").split("\n").filter((f) => f && f !== "terragucci.yml").sort();
    return Object.fromEntries(files.map((f) => [f, readFileSync(join(dir, f), "utf-8")]));
  };

  it.each(CASES)("stays on merge for %s, says so, and writes the files apply.when: merge writes", async (at, config, envs, files) => {
    const unset = repo(config, envs, files);
    const said = (await init(unset, { binary: "tofu" })).notes.join("\n");
    expect(said).toContain("delivery stays on merge: apply.when is not set");
    expect(said).toContain(`  ${at}: `);
    expect(said).toContain("to move to releases, ");
    expect(said).not.toContain("delivery changes");
    const merge = repo(withWhen(config, "merge"), envs, files);
    expect((await init(merge, { binary: "tofu" })).notes.join("\n")).not.toContain("delivery stays");
    expect(written(unset)).toEqual(written(merge));
    expect(written(unset)[WORKFLOW.github]).toContain("apply-wave-1");
  });

  it.each(CASES)("is refused for %s once it sets apply.when: release", async (at, config, envs, files) => {
    const refused = await init(repo(withWhen(config, "release"), envs, files), { binary: "tofu" }).then(() => "", (e: Error) => e.message);
    expect(refused).toContain(`${at}: `);
    expect(refused).toContain("with apply.when: release a merge applies nothing; set apply.when to merge to keep it, or ");
  });

  it("names apply.resume, control, agent.apply-failed and Prow too", () => {
    const at = (s: object) => mergeOnlySettings({ environments, promotion, ...s } as never).map((m) => m.at);
    expect(at({ apply: { resume: 15 } })).toEqual(["config.apply.resume"]);
    expect(at({ control: {} })).toEqual(["config.control"]);
    expect(at({ agent: { "apply-failed": {} } })).toEqual(["config.agent.apply-failed"]);
    expect(at({ runtime: "prow" })).toEqual(["config.runtime"]);
    expect(at({})).toEqual([]);
  });

  it("reads the same from ci, ci --check and config check", async () => {
    const dir = repo("waves: { jobs: 3 }\n", ENVIRONMENTS, {});
    await init(dir, { binary: "tofu" });
    const cwd = process.cwd();
    const out: string[] = [];
    const spies = (["log", "error", "warn"] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void out.push(a.join(" "))));
    const run = async (...argv: string[]) => {
      out.length = 0;
      const code = await main(argv);
      return { code, text: out.join("\n") };
    };
    process.chdir(dir);
    try {
      // ci writes the workflow back when it is not what terragucci.yml writes.
      const workflow = join(dir, ".github/workflows/terragucci.yml");
      const written = readFileSync(workflow, "utf-8");
      write(dir, { ".github/workflows/terragucci.yml": `${written}# stale\n` });
      expect((await run("ci")).text).toContain("terragucci ci: wrote .github/workflows/terragucci.yml");
      expect(readFileSync(workflow, "utf-8")).toBe(written);
      expect((await run("ci")).text).toContain("the CI files are already what terragucci.yml writes");
      for (const argv of [["ci"], ["ci", "--check"], ["config", "check"]]) {
        const r = await run(...argv);
        expect(r.text, argv.join(" ")).toContain("delivery stays on merge: apply.when is not set, and config.waves.jobs needs the waves of a merge");
        expect(r.text).toContain("to move to releases, drop waves.jobs");
        expect(r.code, r.text).toBe(0);
      }
      write(dir, { "terragucci.yml": `forge: github\n${ENVIRONMENTS}${PROMOTED}waves: { jobs: 3 }\napply: { when: release }\n` });
      const refused = await run("config", "check");
      expect(refused.code).not.toBe(0);
      expect(refused.text).toContain("config.waves.jobs: ");
    } finally {
      process.chdir(cwd);
      for (const s of spies) s.mockRestore();
    }
  });
});

describe.each(FORGES)("the workflows on %s", (forge) => {
  it("cut a release on a merge and give every environment a promote job, by default", async () => {
    const r = await estate(forge, PROMOTED);
    expect(r.workflow).not.toContain("apply-wave-");
    const promote = parse(r.read(RELEASE_PATHS[forge].promote)) as Record<string, unknown>;
    const jobs = (forge === "gitlab" ? promote : promote.jobs) as Record<string, unknown>;
    expect(Object.keys(jobs)).toEqual(expect.arrayContaining(["promote-dev", "promote-prod"]));
    for (const env of ["dev", "prod"]) {
      const job = JSON.stringify(jobs[`promote-${env}`]);
      // The waves plan the files checked out, so the promote takes the release's commit.
      expect(job).toMatch(new RegExp(`terragucci components promote --to ${env} --release \\S+ --checkout-release`));
      expect(job).not.toContain("git checkout --quiet --detach");
    }
    expect(r.read(RELEASE_PATHS[forge].release)).toContain("terragucci release cut auto --first 0.1.0 --yes --wait-checks");
    if (forge === "gitlab") for (const f of Object.values(RELEASE_PATHS.gitlab)) expect(r.workflow).toContain(`local: ${f}`);
    // The default of promote.approval is chant's, so an unset key stays unset.
    const spec = committedPipeline(r.dir)!;
    expect(deliversByRelease(spec)).toBe(true);
    expect(spec.promote).toEqual({ through: "waves", first: true });
    expect(spec.stages.flatMap((s) => s.waves.flatMap((w) => w.runs.map((x) => x.release)))).toEqual([{ env: "dev", component: "envs-net" }, { env: "prod", component: "envs-net" }]);
  });

  it("run each environment's promote and recheck on its own runner, and the rest on the pipeline's", async () => {
    const r = await estate(forge, `${PROMOTED}runner: { default: [linux], apply: [linux, apply] }\nrecheck: { schedule: "*/15 * * * *" }\n`, 'environments:\n  dev: { roots: ["envs/dev/**"], soak: { duration: 1h } }\n  prod: { roots: ["envs/prod/**"], runner: { apply: [linux, prod] } }\n');
    expect(r.notes).not.toContain("delivery stays on merge");
    const promote = parse(r.read(RELEASE_PATHS[forge].promote)) as Record<string, unknown>;
    const jobs = (forge === "gitlab" ? promote : promote.jobs) as Record<string, Record<string, unknown>>;
    const on = (name: string) => jobs[name]![forge === "gitlab" ? "tags" : "runs-on"];
    for (const verb of ["promote", "recheck"]) {
      expect(on(`${verb}-prod`)).toEqual(["linux", "prod"]);
      expect(on(`${verb}-dev`)).toEqual(["linux", "apply"]);
      expect(JSON.stringify(jobs[`${verb}-prod`])).toContain("--checkout-release");
    }
    expect(r.read(RELEASE_PATHS[forge].release)).not.toContain("prod");
  });

  it.runIf(forge === "gitlab")("start no recheck, dispatch or sweep job from the schedule that reads merge request notes", async () => {
    const r = await estate(forge, `${PROMOTED}comments: "*/5 * * * *"\nrecheck: { schedule: "*/15 * * * *" }\n`, 'environments:\n  dev: { roots: ["envs/dev/**"], soak: { duration: 1h } }\n  prod: { roots: ["envs/prod/**"] }\n');
    const jobs = parse(r.read(RELEASE_PATHS.gitlab.promote)) as Record<string, { rules?: { if?: string }[] }>;
    const scheduled = Object.entries(jobs).flatMap(([name, job]) => (job?.rules ?? []).flatMap((x) => (x.if?.includes('$CI_PIPELINE_SOURCE == "schedule"') ? [[name, x.if] as const] : [])));
    expect(scheduled.map(([name]) => name)).toContain("recheck-prod");
    // chant's rule takes a schedule that sets no TERRAGUCCI_SCHEDULE at all, so none of terragucci's named schedules starts one.
    for (const [name, rule] of scheduled) expect(rule, name).toContain(`&& $${SCHEDULE_VAR} == null`);
    // The comments job itself answers that schedule alone.
    const comments = (parse(r.workflow) as Record<string, { rules: { if: string }[] }>).comments!;
    expect(comments.rules.map((x) => x.if)).toEqual([`$CI_PIPELINE_SOURCE == "schedule" && $${SCHEDULE_VAR} == "comments"`]);
  });

  it("run the synth command on the release's commit, in a promote and in a recheck", async () => {
    const r = await estate(forge, `${PROMOTED}synth: node write.mjs\nrecheck: { schedule: "*/15 * * * *" }\n`, 'environments:\n  dev: { roots: ["envs/dev/**"], soak: { duration: 1h } }\n  prod: { roots: ["envs/prod/**"] }\n');
    const promote = parse(r.read(RELEASE_PATHS[forge].promote)) as Record<string, unknown>;
    const jobs = (forge === "gitlab" ? promote : promote.jobs) as Record<string, unknown>;
    for (const verb of ["promote", "recheck"]) {
      const job = JSON.stringify(jobs[`${verb}-prod`]);
      expect(job).toContain("--checkout-release --after-checkout 'node write.mjs'");
      // Nothing else in the job writes the roots or moves the checkout.
      expect(job.split("node write.mjs")).toHaveLength(2);
      expect(job).not.toContain("git checkout --quiet --detach");
    }
  });

  it("read the review's answers to risk.questions in a promote, and hold nothing more without them", async () => {
    const comments = forge === "gitlab" ? 'comments: "*/5 * * * *"\n' : "";
    const asked = await estate(forge, `${PROMOTED}${comments}review: { agent: true }\nrisk:\n  approve_above: 0.5\n  questions: [{ id: data-loss, text: Could this lose data?, weight: 0.6 }]\n`);
    expect(asked.notes).not.toContain("delivery stays on merge");
    const plain = await estate(forge, `${PROMOTED}${comments}review: { agent: true }\nrisk: { approve_above: 0.5 }\n`);
    const job = (r: typeof asked) => {
      const doc = parse(r.read(RELEASE_PATHS[forge].promote)) as Record<string, any>;
      return (forge === "gitlab" ? doc : doc.jobs)["promote-prod"] as { permissions?: Record<string, string> };
    };
    // On GitLab the job reads the review with the forge token it already has.
    if (forge === "gitlab") return void expect(job(asked)).toEqual(job(plain));
    expect(JSON.stringify(job(plain))).not.toContain("GITHUB_TOKEN");
    expect(JSON.stringify(job(asked))).toContain('"GITHUB_TOKEN":"${{ github.token }}"');
    // Forgejo ignores permissions, so its job writes none.
    if (forge === "forgejo") return void expect(job(asked).permissions).toBeUndefined();
    expect(job(asked).permissions).toEqual({ contents: "write", "pull-requests": "read", actions: "read" });
    expect(job(plain).permissions).toBeUndefined();
  });

  it("carry promote.approval as terragucci.yml sets it", async () => {
    const r = await estate(forge, `${PROMOTED}promote: { approval: promotion }\n`);
    expect(committedPipeline(r.dir)!.promote).toEqual({ through: "waves", first: true, approval: "promotion" });
  });

  it("apply on merge when chosen, and write no release files", async () => {
    const r = await estate(forge, `${PROMOTED}apply: { when: merge }\n`);
    expect(r.workflow).toContain("apply-wave-1");
    expect(committedPipeline(r.dir)!.promote).toBeUndefined();
    for (const f of Object.values(RELEASE_PATHS[forge])) expect(existsSync(join(r.dir, f))).toBe(false);
  });

  it("apply before the merge when chosen", async () => {
    const more = forge === "gitlab" ? 'comments: "*/5 * * * *"\napply: { when: pull-request, merge_token_env: MERGE_TOKEN }\n' : "apply: { when: pull-request }\n";
    // config check refuses it beside environments, whose roots apply in jobs of their own.
    const r = await estate(forge, more, "");
    // Its own jobs: the merge once every wave applied, and the plan after it that confirms nothing is left.
    expect(r.workflow).toMatch(/^ *pr-merge:$/m);
    expect(r.workflow).toMatch(/^ *confirm:$/m);
    for (const f of Object.values(RELEASE_PATHS[forge])) expect(existsSync(join(r.dir, f))).toBe(false);
  });

  it("stay on merge with no promotion, and init says why", async () => {
    const r = await estate(forge, "");
    expect(r.workflow).toContain("apply-wave-1");
    expect(r.notes).toContain("apply.when is merge: a release moves through environments");
  });
});

describe("a repo whose committed workflows apply on merge", () => {
  it("is told delivery changes and which key keeps it, and is quiet once the key is set", async () => {
    const r = await estate("github", `${PROMOTED}apply: { when: merge }\n`);
    expect(committedDelivery(r.dir)).toBe("merge");
    const said = deliveryChange(r.dir, { promotion })!;
    expect(said).toMatchObject({ from: "merge", to: "release" });
    expect(said.lines.join("\n")).toContain("set apply: { when: merge } in terragucci.yml");
    expect(deliveryChange(r.dir, { promotion, apply: { when: "merge" } })).toBeUndefined();
    expect(deliveryChange(tmp(), { promotion })).toBeUndefined();
  });
});

describe("afterCheckout", () => {
  it("keeps a synth of one line, and runs one of several lines whole", () => {
    expect(afterCheckout("npm ci && npx cdktn synth\n")).toBe("npm ci && npx cdktn synth");
    const line = afterCheckout("set -o pipefail\nx='a b'\necho \"$x\" | cat\n");
    expect(line).not.toContain("\n");
    expect(execFileSync("sh", ["-e", "-c", line], { encoding: "utf-8" })).toBe("a b\n");
  });
});

describe("promote --checkout-release", () => {
  /** The promote of r1 from a checkout one commit past it. */
  const promoted = async (config: string) => {
    const { dir } = await estate("github", config);
    const commit = (message: string) => git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", message);
    git(dir, "add", ".");
    commit("one");
    git(dir, "tag", "release/r1");
    commit("two");
    const cwd = process.cwd();
    const out: string[] = [];
    const spies = (["log", "error", "warn"] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void out.push(a.join(" "))));
    process.chdir(dir);
    try {
      return { code: await main(["promote", "--to", "dev", "--release", "r1", "--checkout-release"]), text: out.join("\n") };
    } finally {
      process.chdir(cwd);
      for (const s of spies) s.mockRestore();
    }
  };

  it("is for apply.when: release", async () => {
    const r = await promoted(`${PROMOTED}apply: { when: merge }\n`);
    expect(r.code, r.text).toBe(1);
    expect(r.text).toContain("--checkout-release is for apply.when: release");
  });
});

describe("approve release <env>", () => {
  it("finds the wave of that environment that waits, by its newest plan", () => {
    const fact = (gate: string, planDigest: string, timestamp: string) => ({ gate, planDigest, timestamp }) as never;
    const pending = [fact("tf-apply-prod-wave-1", "sha256:a", "2026-01-01T00:00:00Z"), fact("tf-apply-prod-wave-2", "sha256:b", "2026-01-01T00:02:00Z"), fact("tf-apply-dev-wave-1", "sha256:c", "2026-01-01T00:03:00Z")];
    const resolutions = [fact("tf-apply-prod-wave-1", "sha256:a", "2026-01-01T00:01:00Z")];
    expect(waitingStageWave({ pending, resolutions } as never, "prod")).toEqual({ gate: "tf-apply-prod-wave-2", digest: "sha256:b" });
    expect(waitingStageWave({ pending, resolutions } as never, "prod", "sha256:a")).toBeUndefined();
    expect(waitingStageWave({ pending, resolutions: [...resolutions, fact("tf-apply-prod-wave-2", "sha256:b", "2026-01-01T00:04:00Z")] } as never, "prod")).toBeUndefined();
  });
});
