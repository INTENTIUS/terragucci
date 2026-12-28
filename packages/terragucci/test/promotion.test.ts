// promotion in terragucci.yml, terragucci promote and terragucci rollback (terragucci#1492):
// the roots of each environment as chant components, and a release moved
// through the environments on chant's components promote and rollback.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chantConfigText } from "../src/chant-config";
import { ConfigError, resolveRepo, validateConfig } from "../src/config";
import {
  componentGateEnvironments,
  PROMOTION_COMPONENTS,
  promotionComponentsText,
  promotionPlan,
  releaseApproval,
  releaseArgv,
  releaseRefusal,
  releaseWords,
  stageRollbackArgv,
} from "../src/promotion";
import { rootComponent } from "@intentius/chant-lexicon-terraform/release-targets";
import { committedPipeline, pipelineGatedStages, pipelineText, pipelineWrittenByTerragucci } from "../src/pipeline";
import { TERRAGUCCI_WORDS } from "../src/ci-words";
import { parseComment } from "../src/comment";
import { planEnv } from "../src/product-plan";
import { renderPipeline } from "../src/render";
import { renderProwJobs } from "../src/render-prow";
import { parseYAML } from "@intentius/chant/yaml";
import { git, tmp, twoRootRepo, write } from "./helpers";
import { init } from "../src/init";

/** The problems validateConfig finds in `raw`. */
function checkConfig(raw: unknown): { problems: string[] } {
  try {
    validateConfig(raw, "terragucci.yml");
    return { problems: [] };
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    return { problems: e.problems ?? [e.message] };
  }
}

const DIST = join(import.meta.dirname, "../dist/terragucci.mjs");
/** A root init finds: a backend block. */
const TF = 'terraform {\n  backend "s3" {}\n}\n';
const CHANT = join(import.meta.dirname, "../../../node_modules/.bin/chant");
const hasTofu = spawnSync("tofu", ["version"], { encoding: "utf-8" }).status === 0;

describe("promotion in terragucci.yml", () => {
  const environments = { dev: { roots: ["envs/dev/**"] }, staging: { roots: ["envs/staging/**"] }, prod: { roots: ["envs/prod/**"] } };

  it("is a list of two or more environments, each once, each a key of environments", () => {
    expect(checkConfig({ environments, promotion: ["dev", "staging", "prod"] }).problems).toEqual([]);
    expect(checkConfig({ environments, promotion: ["dev"] }).problems.join("\n")).toMatch(/promotion must list two or more environment names/);
    expect(checkConfig({ environments, promotion: ["dev", "dev"] }).problems.join("\n")).toMatch(/lists dev twice/);
    expect(checkConfig({ environments, promotion: ["dev", "qa"] }).problems.join("\n")).toMatch(/lists qa, which is not one of environments \(dev, staging, prod\)/);
    expect(checkConfig({ promotion: ["dev", "prod"] }).problems.join("\n")).toMatch(/promotion needs environments/);
    expect(checkConfig({ environments, promotion: ["dev", "prod"], terragrunt: {} }).problems.join("\n")).toMatch(/plain roots/);
  });

  it("names a root's component by its path without the environment's segment", () => {
    expect(rootComponent("envs/dev/network", "dev")).toBe("envs-network");
    expect(rootComponent("live/prod/us-east-1/app", "prod")).toBe("live-us-east-1-app");
    expect(rootComponent("prod", "prod")).toBe("prod");
    expect(rootComponent("Stacks/QA_web", "dev")).toBe("stacks-qa-web");
  });

  it("with no pipeline, writes each environment's own roots, its order inside the environment, and a gate unless the environment's gate is never", () => {
    const roots = ["envs/dev/app", "envs/dev/net", "envs/staging/app", "envs/staging/net", "shared/dns"];
    const order = new Map([
      ["envs/dev/app", new Set(["envs/dev/net"])],
      ["envs/staging/app", new Set(["envs/staging/net", "shared/dns"])],
    ]);
    const plan = promotionPlan({ promotion: ["dev", "staging"], roots, settings: { environments: { dev: { roots: ["envs/dev/**"], gate: "never" }, staging: { roots: ["envs/staging/**"] } } }, order });
    expect(plan.problems).toEqual([]);
    expect(plan.gated).toEqual(["staging"]);
    expect(plan.components).toEqual([
      { name: "envs-app", byEnv: { dev: { root: "envs/dev/app", dependsOn: ["envs-net"] }, staging: { root: "envs/staging/app", dependsOn: ["envs-net"] } } },
      { name: "envs-net", byEnv: { dev: { root: "envs/dev/net", dependsOn: [] }, staging: { root: "envs/staging/net", dependsOn: [] } } },
    ]);
    const text = promotionComponentsText(plan, ["dev", "staging"]);
    expect(text).toContain('{ kind: "gate", gate: "release", environments: { "staging": { gate: "staging", description: "approve with terragucci approve release staging" } } }');
    expect(text).toContain('environments: { "dev": { root: "envs/dev/net" }, "staging": { root: "envs/staging/net" } }');
    expect(text).not.toContain("CHANT_ENV");
    expect(text).not.toContain("shared/dns");
    expect(text).toContain("chant-disable COMP004");
    expect(plan.componentGated).toEqual(["staging"]);
    expect(componentGateEnvironments(text)).toEqual(["staging"]);
  });

  // terragucci#1532: a stage the pipeline gates is approved once, at its stage gate.
  it("with the pipeline, writes no component gate for an environment the pipeline gates", () => {
    const settings = { gate: "on-destructive" as const, environments: { dev: { roots: ["envs/dev/**"], gate: "never" as const }, staging: { roots: ["envs/staging/**"], gate: "always" as const }, prod: { roots: ["envs/prod/**"] } } };
    const plan = promotionPlan({ promotion: ["dev", "staging", "prod"], roots: ["envs/dev/net", "envs/staging/net", "envs/prod/net"], settings, order: new Map(), pipeline: true });
    expect(plan.gated).toEqual(["staging", "prod"]);
    expect(pipelineGatedStages({ ...settings, promotion: ["dev", "staging", "prod"] })).toEqual(["staging", "prod"]);
    expect(plan.componentGated).toEqual([]);
    const text = promotionComponentsText(plan, ["dev", "staging", "prod"]);
    expect(text).not.toContain('kind: "gate"');
    expect(text).not.toContain("COMP004");
    expect(text).toContain("// Approved once, at the stage's gate in .chant/pipeline.ts: staging, prod; terragucci approve release <env>");
    expect(componentGateEnvironments(text)).toEqual([]);
  });

  it("refuses two roots of one environment that make one component, and an environment with no roots", () => {
    const plan = promotionPlan({ promotion: ["dev", "prod"], roots: ["dev/net", "net/dev"], settings: { environments: { dev: { roots: ["dev/**", "net/**"] }, prod: { roots: ["prod/**"] } } }, order: new Map() });
    expect(plan.problems.join("\n")).toMatch(/net is dev\/net and net\/dev in environment dev, and a release applies one root of a component there; name one under environments\.dev\.targets\.net/);
    expect(plan.problems.join("\n")).toMatch(/environment prod has no root, so a release applies nothing there/);
  });

  it("takes the root environments.<name>.targets names where two roots make one component", () => {
    const plan = promotionPlan({ promotion: ["dev", "prod"], roots: ["dev/net", "net/dev", "prod/net"], settings: { environments: { dev: { roots: ["dev/**", "net/**"], targets: { net: "dev/net" } }, prod: { roots: ["prod/**"] } } }, order: new Map() });
    expect(plan.problems).toEqual([]);
    expect(plan.components).toEqual([{ name: "net", byEnv: { dev: { root: "dev/net", dependsOn: [] }, prod: { root: "prod/net", dependsOn: [] } } }]);
  });

  it("lists the environments in promotion's order in chant.config.ts, with the terraform lexicon", () => {
    const text = chantConfigText(["envs/dev/net"], "tofu", ["dev", "staging", "prod"]);
    const config = JSON.parse(text.slice(text.indexOf("export default ") + 15).replace(/;\s*$/, ""));
    expect(config.environments).toEqual(["dev", "staging", "prod"]);
    expect(config.lexicons).toEqual(["terraform"]);
    expect(chantConfigText(["envs/dev/net"], "tofu")).not.toContain("environments");
  });

  it("sets the forge-checks release gate under promotion alone, after the environments", () => {
    const text = chantConfigText(["envs/dev/net"], "tofu", ["dev", "prod"]);
    const config = JSON.parse(text.slice(text.indexOf("export default ") + 15).replace(/;\s*$/, ""));
    expect(config.release).toEqual({ green: "forge-checks" });
    expect(Object.keys(config)).toEqual(["lexicons", "environments", "release", "terraform"]);
    expect(chantConfigText(["envs/dev/net"], "tofu")).not.toContain("release");
    expect(chantConfigText(["envs/dev/net"], "tofu", [])).not.toContain("forge-checks");
  });

  it("gives GitHub's wave jobs read on checks, statuses and actions when the merge cuts a release, and nothing more otherwise", () => {
    const jobs = (releaseCut: boolean): Record<string, any> =>
      (parseYAML(renderPipeline({ forge: "github", binary: "tofu", version: "1.13.1", image: "img:1", layers: [["envs/dev/net"]], env: {}, ...(releaseCut ? { releaseCut } : {}) }).content.split("\n").filter((l) => !l.startsWith("#")).join("\n")) as Record<string, any>).jobs;
    expect(jobs(true)["apply-wave-1"].permissions).toMatchObject({ contents: "write", checks: "read", statuses: "read", actions: "read" });
    expect(jobs(false)["apply-wave-1"].permissions.checks).toBeUndefined();
    expect(jobs(false)["apply-wave-1"].permissions.actions).toBeUndefined();
  });
});

describe("the /terragucci reject comment", () => {
  const jobsOf = (forge: "github" | "forgejo", promoted: boolean): Record<string, any> => {
    const r = renderPipeline({ forge, binary: "tofu", version: "1.13.1", image: "img:1", layers: [["envs/dev/net"]], env: {}, ...(promoted ? { planEnv: "dev" } : {}) });
    return (parseYAML(r.content.split("\n").filter((l) => !l.startsWith("#")).join("\n")) as { jobs: Record<string, any> }).jobs;
  };

  it("is chant's comment job on GitHub and Forgejo, with a token for the record and the reply, and the re-plan job leaves it alone", () => {
    for (const forge of ["github", "forgejo"] as const) {
      const jobs = jobsOf(forge, true);
      const job = jobs["reject-comment"];
      expect(job.if).toContain("startsWith(github.event.comment.body, '/terragucci reject')");
      expect(job.steps.at(-1).run).toBe(`npx --no-install terragucci components pr-comment --forge ${forge}`);
      expect(job.steps.find((s: any) => String(s.uses).includes("/checkout@")).with["fetch-depth"]).toBe(0);
      // Forgejo's dialect has no permissions; its job token has the repository's.
      if (forge === "github") expect(job.permissions).toEqual({ contents: "write", "pull-requests": "write" });
      expect(jobs["replan-start"].if).toContain("!startsWith(github.event.comment.body, '/terragucci reject')");
      expect(jobs.replan.needs).toContain("replan-start");
      expect(jobs["apply-comment"].if).not.toContain("reject");
    }
  });

  it("has no job without promotion, where no release waits at a stage", () => {
    expect(jobsOf("github", false)["reject-comment"]).toBeUndefined();
  });

  it("answers a GitLab note with the line that records a rejection", () => {
    expect(parseComment("/terragucci reject --stage prod bad release")).toMatchObject({ kind: "refused", reason: expect.stringContaining("terragucci reject <op> <gate> --plan <digest>") });
  });
});

describe("the plan environment under promotion", () => {
  /** Every line of the rendered files that names an environment to `pr-post` or `plan-handoff`. */
  const envLines = (files: string[]): string[] => files.flatMap((f) => f.split("\n")).filter((l) => /(pr-post|plan-handoff)\b.*--env /.test(l));
  const envsOf = (files: string[]): string[] => [...new Set(envLines(files).map((l) => /--env (\S+)/.exec(l)![1]!))];
  const pipeline = (forge: "github" | "gitlab" | "forgejo", promotion?: string[]): string[] => {
    const r = renderPipeline({ forge, binary: "tofu", version: "1.13.1", image: "img:1", layers: [["envs/dev/net"]], env: {}, ...(promotion ? { planEnv: planEnv(promotion) } : {}) });
    return [r.content, ...(r.extra ?? []).map((e) => e.content)];
  };

  it("is the first stage of promotion, else default", () => {
    expect(planEnv(["dev", "staging", "prod"])).toBe("dev");
    expect(planEnv(undefined)).toBe("default");
    expect(planEnv([])).toBe("default");
  });

  it.each(["github", "gitlab", "forgejo"] as const)("names the first stage in every pr-post and plan-handoff on %s, the plan note and stale-notes among them", (forge) => {
    const files = pipeline(forge, ["dev", "staging", "prod"]);
    const lines = envLines(files);
    expect(lines.some((l) => l.includes("pr-post") && l.includes("--stale"))).toBe(true);
    expect(lines.some((l) => l.includes("plan-handoff"))).toBe(true);
    expect(envsOf(files)).toEqual(["dev"]);
  });

  it.each(["github", "gitlab", "forgejo"] as const)("names default with no promotion on %s", (forge) => {
    const files = pipeline(forge);
    expect(envLines(files).some((l) => l.includes("pr-post") && l.includes("--stale"))).toBe(true);
    expect(envsOf(files)).toEqual(["default"]);
  });

  it("is what init writes into the workflow: the first stage with promotion, default without", async () => {
    const workflow = async (config?: string): Promise<string[]> => {
      const dir = twoRootRepo();
      write(dir, { "terragucci.yml": `forge: forgejo\n${config ?? ""}` });
      git(dir, "init", "-q", "-b", "main");
      await init(dir, { binary: "tofu" });
      return [readFileSync(join(dir, ".forgejo/workflows/terragucci.yml"), "utf-8")];
    };
    const promoted = await workflow('environments:\n  dev:\n    roots: ["network"]\n  prod:\n    roots: ["app"]\npromotion: [dev, prod]\n');
    expect(envLines(promoted).some((l) => l.includes("pr-post") && l.includes("--stale"))).toBe(true);
    expect(envsOf(promoted)).toEqual(["dev"]);
    expect(envsOf(await workflow())).toEqual(["default"]);
  });

  it("is what init writes into the components and .chant/pipeline.ts: one gate per stage, the pipeline's", async () => {
    const dir = tmp();
    write(dir, {
      "terragucci.yml": 'forge: github\nenvironments:\n  dev: { roots: ["envs/dev/**"], gate: never }\n  staging: { roots: ["envs/staging/**"], gate: always }\n  prod: { roots: ["envs/prod/**"], gate: always }\npromotion: [dev, staging, prod]\n',
      "envs/dev/net/main.tf": TF, "envs/staging/net/main.tf": TF, "envs/prod/net/main.tf": TF,
    });
    git(dir, "init", "-q", "-b", "main");
    await init(dir, { binary: "tofu" });
    const components = readFileSync(join(dir, PROMOTION_COMPONENTS), "utf-8");
    expect(componentGateEnvironments(components)).toEqual([]);
    const pipeline = readFileSync(join(dir, ".chant/pipeline.ts"), "utf-8");
    expect(pipelineWrittenByTerragucci(pipeline)).toBe(true);
    // The pipeline init writes is the one terragucci ci writes, and it gates staging and prod.
    expect(pipeline).toBe(pipelineText(dir, resolveRepo(parseYAML(readFileSync(join(dir, "terragucci.yml"), "utf-8")) as never)));
    const stages = committedPipeline(dir)!.stages;
    expect(stages.map((s) => [s.name, s.gate?.policy])).toEqual([["dev", "never"], ["staging", "always"], ["prod", "always"]]);
  });

  it("keeps the components' gates beside a .chant/pipeline.ts the repo wrote itself", async () => {
    const dir = tmp();
    const own = "// the repo's own pipeline\nexport default {};\n";
    write(dir, {
      "terragucci.yml": 'forge: github\nenvironments:\n  dev: { roots: ["envs/dev/**"], gate: never }\n  prod: { roots: ["envs/prod/**"], gate: always }\npromotion: [dev, prod]\napply: { when: merge }\n',
      "envs/dev/net/main.tf": TF, "envs/prod/net/main.tf": TF,
      ".chant/pipeline.ts": own,
    });
    git(dir, "init", "-q", "-b", "main");
    const r = await init(dir, { binary: "tofu" });
    expect(readFileSync(join(dir, ".chant/pipeline.ts"), "utf-8")).toBe(own);
    expect(componentGateEnvironments(readFileSync(join(dir, PROMOTION_COMPONENTS), "utf-8"))).toEqual(["prod"]);
    expect(r.notes.join("\n")).toMatch(/\.chant\/pipeline\.ts is the repo's own, so terragucci left it/);
  });

  it("names the first stage in prow's plan note and stale mark", () => {
    const prow = (env?: string): string[] => [renderProwJobs({
      repo: "acme/infra",
      defaultBranch: "main",
      prow: { cluster: "untrusted", trusted_cluster: "trusted", service_accounts: { plan: "tf-plan", apply: "tf-apply" }, token_secret: { name: "t" }, plan_before_merge: true },
      binary: "tofu",
      image: "img:1",
      layers: [["envs/dev/net"]],
      env: {},
      check: {},
      report: {},
      ...(env ? { planEnv: env } : {}),
    }).content];
    expect(envLines(prow("dev")).filter((l) => l.includes("pr-post")).length).toBe(2);
    expect(envsOf(prow("dev"))).toEqual(["dev"]);
    expect(envsOf(prow())).toEqual(["default"]);
  });
});

describe("terragucci promote and rollback's command lines", () => {
  it("map onto chant's components promote and rollback", () => {
    expect(releaseArgv("promote", { args: [], flags: { to: "staging", release: "v1.2.0", "dry-run": true } })).toEqual(["components", "promote", "--to", "staging", "--release", "v1.2.0", "--dry-run"]);
    expect(releaseArgv("promote", { args: [], flags: { to: "prod", from: "dev", "allow-skip": true } })).toEqual(["components", "promote", "--to", "prod", "--from", "dev", "--allow-skip"]);
    expect(releaseArgv("promote", { args: [], flags: { to: "prod", release: "v1.2.0", "checkout-release": true } })).toEqual(["components", "promote", "--to", "prod", "--release", "v1.2.0", "--checkout-release"]);
    expect(() => releaseArgv("rollback", { args: ["prod"], flags: { release: "v1", "checkout-release": true } })).toThrow(/does not take --checkout-release/);
    expect(releaseArgv("rollback", { args: ["prod"], flags: { release: "v1.1.0", json: true } })).toEqual(["components", "rollback", "prod", "--release", "v1.1.0", "--json"]);
  });

  it("refuse what chant's commands would read otherwise", () => {
    expect(() => releaseArgv("promote", { args: [], flags: {} })).toThrow(/promote needs --to <env>/);
    expect(() => releaseArgv("promote", { args: ["prod"], flags: { to: "prod" } })).toThrow(/names its environment with --to/);
    expect(() => releaseArgv("rollback", { args: ["prod"], flags: {} })).toThrow(/rollback needs --release <label>/);
    expect(() => releaseArgv("rollback", { args: ["prod"], flags: { release: "v1", "allow-skip": true } })).toThrow(/does not take --allow-skip/);
    expect(() => releaseArgv("promote", { args: [], flags: { to: "prod", component: "x" } })).toThrow(/does not take --component/);
  });

  it("refuse a repo with no components file, and say how to install the terraform lexicon", () => {
    const repo = tmp();
    expect(releaseRefusal(repo)).toMatch(/terragucci.component.ts is missing: set promotion/);
    write(repo, { [PROMOTION_COMPONENTS]: "" });
    expect(releaseRefusal(repo, [join(repo, "package.json")])).toMatch(/npm i -D @intentius\/chant-lexicon-terraform@\d/);
    expect(releaseRefusal(repo)).toBeUndefined();
  });

  it("take a stage's one approval at its pipeline gate, and refuse when the pipeline chant reads does not gate it", () => {
    const settings = { environments: { dev: { roots: ["envs/dev/**"], gate: "never" as const }, prod: { roots: ["envs/prod/**"], gate: "always" as const } } };
    const plan = promotionPlan({ promotion: ["dev", "prod"], roots: ["envs/dev/net", "envs/prod/net"], settings, order: new Map(), pipeline: true });
    const repo = tmp();
    write(repo, { [PROMOTION_COMPONENTS]: promotionComponentsText(plan, ["dev", "prod"]) });
    git(repo, "init", "-q", "-b", "main");
    const commit = () => git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-am", "c");
    git(repo, "add", "-A");
    commit();
    // No pipeline on the default branch: prod waits for nobody, so the promote is refused.
    expect(releaseApproval(repo, "prod", settings)).toEqual({ refused: expect.stringMatching(/prod's approval is its stage gate in \.chant\/pipeline\.ts.*there is no \.chant\/pipeline\.ts at [0-9a-f]{12}/) });
    // dev's gate is never: it deploys as it did, with no approval.
    expect(releaseApproval(repo, "dev", settings)).toEqual({ via: "component" });
    // A pipeline whose prod gate is never is refused too.
    const pipeline = (gate: string, extra = "") => `import { pipeline } from "@intentius/chant/pipeline";\nexport default pipeline({ name: "tf-apply", stages: [{ name: "dev", waves: [{ name: "wave-1", runs: [{ target: "envs/dev/net" }] }], gate: { policy: "never" } }, { name: "prod", waves: [{ name: "wave-1", runs: [{ target: "envs/prod/net" }] }], gate: { policy: "${gate}" }${extra} }] });\n`;
    write(repo, { ".chant/pipeline.ts": pipeline("never") });
    git(repo, "add", "-A");
    commit();
    expect(releaseApproval(repo, "prod", settings)).toEqual({ refused: expect.stringMatching(/sets prod's gate to never/) });
    write(repo, { ".chant/pipeline.ts": pipeline("always", ", pauseAfterRollback: true") });
    git(repo, "add", "-A");
    commit();
    expect(releaseApproval(repo, "prod", settings)).toEqual({ via: "stage", pauseAfterRollback: true });
    // Components that carry prod's gate take it there, pipeline or not.
    write(repo, { [PROMOTION_COMPONENTS]: promotionComponentsText({ ...plan, componentGated: ["prod"] }, ["dev", "prod"]) });
    expect(releaseApproval(repo, "prod", settings)).toEqual({ via: "component" });
  });

  it("roll back into a stage the pipeline gates as a promote of the earlier release, through the stage's gate", () => {
    expect(stageRollbackArgv(releaseArgv("rollback", { args: ["prod"], flags: { release: "r1", "dry-run": true } }))).toEqual(["components", "promote", "--to", "prod", "--release", "r1", "--dry-run"]);
  });

  it("print the release gate's approve line", () => {
    expect(releaseWords(TERRAGUCCI_WORDS).approve).toBe("terragucci approve release {target} {sign}");
  });
});

/**
 * A repo with one root per environment, each keeping its state behind an
 * HTTP backend this test serves: a release cut, deployed to dev, promoted to
 * staging behind staging's gate, and rolled back there.
 */
describe.skipIf(!hasTofu || !existsSync(DIST))("a release through dev and staging, with the real tofu", () => {
  // The backend runs in a process of its own: the steps below run with spawnSync, which holds this one.
  let server: ChildProcess;
  let port = 0;
  const stateDir = tmp("terragucci-promote-state-");
  beforeAll(async () => {
    const script = [
      'const { createServer } = require("node:http"); const { readFileSync, writeFileSync, existsSync } = require("node:fs");',
      "const dir = process.argv[1];",
      'const file = (u) => dir + "/" + u.replace(/[^a-z0-9-]/gi, "_");',
      "const s = createServer((req, res) => {",
      '  if (req.method === "GET") { const f = file(req.url); if (!existsSync(f)) { res.writeHead(404); return res.end(); } res.writeHead(200); return res.end(readFileSync(f)); }',
      '  if (req.method === "POST") { const b = []; req.on("data", (c) => b.push(c)); req.on("end", () => { writeFileSync(file(req.url), Buffer.concat(b)); res.writeHead(200); res.end(); }); return; }',
      "  res.writeHead(200); res.end();",
      '}).listen(0, "127.0.0.1", () => console.log(s.address().port));',
    ].join("\n");
    server = spawn(process.execPath, ["-e", script, stateDir], { stdio: ["ignore", "pipe", "inherit"] });
    port = await new Promise<number>((done) => server.stdout!.once("data", (d: Buffer) => done(Number(d.toString().trim()))));
  });
  afterAll(() => {
    server.kill();
  });

  const value = (env: string): string | undefined => {
    const f = join(stateDir, `_${env}`);
    return existsSync(f) ? /"(net-[a-z]+-v\d)"/.exec(readFileSync(f, "utf-8"))?.[1] : undefined;
  };
  const root = (env: string, v: string) => `terraform {\n  backend "http" { address = "http://127.0.0.1:${port}/${env}" }\n}\nresource "terraform_data" "net" { input = "net-${env}-${v}" }\n`;

  it("promote --to staging applies the staging root behind its gate, refuses a skip, and rollback restores an earlier release", () => {
    const repo = tmp("terragucci-promote-");
    const origin = tmp("terragucci-promote-origin-");
    const env = { ...process.env, CHANT_ACTOR: "tester", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", NO_COLOR: "1" };
    const run = (bin: string, ...args: string[]) => {
      const r = spawnSync(bin === "chant" ? CHANT : process.execPath, bin === "chant" ? args : [DIST, ...args], { cwd: repo, encoding: "utf-8", env });
      return { code: r.status, out: `${r.stdout}${r.stderr}` };
    };
    const commitGreen = (message: string) => {
      git(repo, "add", "-A");
      git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", message);
      git(repo, "push", "-q", "origin", "main");
      git(repo, "tag", `ci/green/${git(repo, "rev-parse", "HEAD").trim()}`);
    };
    const cut = (label: string) => {
      const r = run("chant", "release", "cut", label, "--yes");
      expect(r.code, r.out).toBe(0);
      git(repo, "push", "-q", "origin", `release/${label}`);
    };

    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    write(repo, {
      "terragucci.yml": "forge: github\nbinary: tofu\nenvironments:\n  dev: { roots: [\"envs/dev/**\"], gate: never }\n  staging: { roots: [\"envs/staging/**\"], gate: always, pause_after_rollback: true }\n  prod: { roots: [\"envs/prod/**\"], gate: always }\npromotion: [dev, staging, prod]\napply: { when: merge }\n",
      "envs/dev/net/main.tf": root("dev", "v1"),
      "envs/staging/net/main.tf": root("staging", "v1"),
      "envs/prod/net/main.tf": root("prod", "v1"),
      ".gitignore": ".terraform/\n.terraform.lock.hcl\n*.tfplan\nchant.tfplan*\n.chant/release-templates/\n.chant/promote/\n",
    });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "remote", "add", "origin", origin);
    // A CI runner has no git identity; the test's own commits need one.
    git(repo, "config", "user.name", "t");
    git(repo, "config", "user.email", "t@t");
    const init = run("node", "init", "--no-bucket-check");
    expect(init.code, init.out).toBe(0);
    expect(readFileSync(join(repo, PROMOTION_COMPONENTS), "utf-8")).toContain('root: "envs/staging/net"');
    // init wrote the forge-checks gate; this origin is a bare directory with no forge, so the cuts here read the ci/green tags commitGreen writes.
    const configFile = join(repo, "chant.config.ts");
    expect(readFileSync(configFile, "utf-8")).toContain('"green": "forge-checks"');
    writeFileSync(configFile, readFileSync(configFile, "utf-8").replace('"green": "forge-checks"', '"green": "chant"'));
    commitGreen("init");
    cut("r1");

    // dev, the first environment, deploys the release with chant's run; its gate is never.
    const dev = run("chant", "run", "--components", "all", "--env", "dev", "--release", "r1");
    expect(dev.code, dev.out).toBe(0);
    expect(value("dev")).toBe("net-dev-v1");

    // Skipping staging is refused.
    const skip = run("node", "promote", "--to", "prod", "--release", "r1");
    expect(skip.code).not.toBe(0);
    expect(skip.out).toMatch(/--allow-skip/);
    expect(value("prod")).toBeUndefined();

    // init wrote .chant/pipeline.ts beside the components: staging waits once, at its stage gate, and nothing applies until it is approved.
    expect(existsSync(join(repo, ".chant/pipeline.ts"))).toBe(true);
    const waiting = run("node", "promote", "--to", "staging", "--release", "r1");
    expect(waiting.code, waiting.out).toBe(3);
    expect(waiting.out).toContain("tf-apply staging waits for an approval of");
    expect(waiting.out).toContain("terragucci approve release staging");
    expect(value("staging")).toBeUndefined();
    expect(run("node", "approve", "release", "staging").code).toBe(0);
    const promoted = run("node", "promote", "--to", "staging", "--release", "r1");
    expect(promoted.code, promoted.out).toBe(0);
    // The staging root applied, with its own files; dev's state is as dev left it.
    expect(value("staging")).toBe("net-staging-v1");
    expect(value("dev")).toBe("net-dev-v1");
    // The promote recorded the release staging runs.
    const ledger = git(repo, "show", "chant/lifecycle:staging/releases.jsonl");
    expect(ledger).toMatch(/"releaseDigest":"jcs1-sha256:/);

    // A second release, through dev and staging.
    write(repo, { "envs/dev/net/main.tf": root("dev", "v2"), "envs/staging/net/main.tf": root("staging", "v2"), "envs/prod/net/main.tf": root("prod", "v2") });
    commitGreen("v2");
    cut("r2");
    expect(run("chant", "run", "--components", "all", "--env", "dev", "--release", "r2").code).toBe(0);
    expect(run("node", "promote", "--to", "staging", "--release", "r2").code).toBe(3);
    expect(run("node", "approve", "release", "staging").code).toBe(0);
    expect(run("node", "promote", "--to", "staging", "--release", "r2").code).toBe(0);
    expect(value("staging")).toBe("net-staging-v2");

    // Roll staging back to r1, behind the same gate: the stage's, once.
    const rollbackWaits = run("node", "rollback", "staging", "--release", "r1");
    expect(rollbackWaits.code, rollbackWaits.out).toBe(3);
    expect(rollbackWaits.out).toContain("tf-apply staging waits for an approval of");
    expect(value("staging")).toBe("net-staging-v2");
    expect(run("node", "approve", "release", "staging").code).toBe(0);
    const back = run("node", "rollback", "staging", "--release", "r1");
    expect(back.code, back.out).toBe(0);
    expect(value("staging")).toBe("net-staging-v1");
    expect(value("dev")).toBe("net-dev-v2");
    // pause_after_rollback: the rollback paused staging, so a promote into it waits until the stage is resumed.
    expect(back.out).toContain("paused stage staging");
    const paused = run("node", "promote", "--to", "staging", "--release", "r2");
    expect(paused.code, paused.out).toBe(3);
    expect(paused.out).toMatch(/paused/);
    expect(value("staging")).toBe("net-staging-v1");
  }, 300_000);

  // terragucci#1532: with .chant/pipeline.ts a stage is approved once, at its gate, which `terragucci approve release <env>` answers.
  it("with the pipeline terragucci ci writes, a promote into staging and then prod waits once, at the stage's gate", () => {
    const repo = tmp("terragucci-promote-pipeline-");
    const origin = tmp("terragucci-promote-pipeline-origin-");
    const env = { ...process.env, CHANT_ACTOR: "tester", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", NO_COLOR: "1" };
    const run = (bin: string, ...args: string[]) => {
      const r = spawnSync(bin === "chant" ? CHANT : process.execPath, bin === "chant" ? args : [DIST, ...args], { cwd: repo, encoding: "utf-8", env });
      return { code: r.status, out: `${r.stdout}${r.stderr}` };
    };
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    write(repo, {
      "terragucci.yml": "forge: github\nbinary: tofu\nenvironments:\n  dev: { roots: [\"envs/dev/**\"], gate: never }\n  staging: { roots: [\"envs/staging/**\"], gate: always }\n  prod: { roots: [\"envs/prod/**\"], gate: always }\npromotion: [dev, staging, prod]\napply: { when: merge }\nrelease:\n  cut: false\n",
      // Each root keeps its state at a path of its own, beside the test above's.
      "envs/dev/net/main.tf": root("dev", "v1").replace("/dev", "/pdev"),
      "envs/staging/net/main.tf": root("staging", "v1").replace("/staging", "/pstaging"),
      "envs/prod/net/main.tf": root("prod", "v1").replace("/prod", "/pprod"),
      ".gitignore": ".terraform/\n.terraform.lock.hcl\n*.tfplan\nchant.tfplan*\n.chant/release-templates/\n.chant/promote/\n",
    });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "remote", "add", "origin", origin);
    git(repo, "config", "user.name", "t");
    git(repo, "config", "user.email", "t@t");
    const init = run("node", "init", "--no-bucket-check");
    expect(init.code, init.out).toBe(0);
    const ci = run("node", "ci");
    expect(ci.code, ci.out).toBe(0);
    expect(existsSync(join(repo, ".chant/pipeline.ts"))).toBe(true);
    const configFile = join(repo, "chant.config.ts");
    writeFileSync(configFile, readFileSync(configFile, "utf-8").replace('"green": "forge-checks"', '"green": "chant"'));
    git(repo, "add", "-A");
    git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
    git(repo, "push", "-q", "origin", "main");
    git(repo, "tag", `ci/green/${git(repo, "rev-parse", "HEAD").trim()}`);
    const cut = run("chant", "release", "cut", "r1", "--yes");
    expect(cut.code, cut.out).toBe(0);
    git(repo, "push", "-q", "origin", "release/r1");
    const dev = run("chant", "run", "--components", "all", "--env", "dev", "--release", "r1");
    expect(dev.code, dev.out).toBe(0);

    // One approval per stage: the promote stops at the stage's gate, tf-apply staging, and names approve release for it.
    const waiting = run("node", "promote", "--to", "staging", "--release", "r1");
    expect(waiting.code, waiting.out).toBe(3);
    expect(waiting.out).toContain("tf-apply staging waits for an approval of");
    expect(waiting.out).toContain("terragucci approve release staging");
    expect(value("pstaging")).toBeUndefined();
    const stage = run("node", "approve", "release", "staging");
    expect(stage.code, stage.out).toBe(0);
    expect(stage.out).toContain("running: chant approve tf-apply staging --env staging");
    // That one approval lets the same promote through: the components carry no gate of their own.
    const promoted = run("node", "promote", "--to", "staging", "--release", "r1");
    expect(promoted.code, promoted.out).toBe(0);
    expect(promoted.out).toContain("stage staging: tf-apply staging approved by");
    expect(value("pstaging")).toBe("net-staging-v1");

    // prod does the same.
    const prodWaits = run("node", "promote", "--to", "prod", "--release", "r1");
    expect(prodWaits.code, prodWaits.out).toBe(3);
    expect(prodWaits.out).toContain("tf-apply prod waits for an approval of");
    expect(value("pprod")).toBeUndefined();
    const prodStage = run("node", "approve", "release", "prod");
    expect(prodStage.code, prodStage.out).toBe(0);
    expect(prodStage.out).toContain("running: chant approve tf-apply prod --env prod");
    const prod = run("node", "promote", "--to", "prod", "--release", "r1");
    expect(prod.code, prod.out).toBe(0);
    expect(value("pprod")).toBe("net-prod-v1");
  }, 300_000);

  // terragucci#1600: apply.when: release, the default with promotion.
  /** A repo whose roots keep their states under `prefix`, with a bare origin, committed after init. */
  const releaseRepo = (prefix: string, config: string, waves = false) => {
    const repo = tmp(`terragucci-release-${prefix}-`);
    const origin = tmp(`terragucci-release-${prefix}-origin-`);
    const vars: Record<string, string> = {};
    const run = (...args: string[]) => {
      const r = spawnSync(process.execPath, [DIST, ...args], { cwd: repo, encoding: "utf-8", env: { ...process.env, CHANT_ACTOR: "tester", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", NO_COLOR: "1", ...vars } });
      return { code: r.status, out: `${r.stdout}${r.stderr}` };
    };
    const ok = (...args: string[]) => {
      const r = run(...args);
      expect(r.code, `terragucci ${args.join(" ")}\n${r.out}`).toBe(0);
      return r.out;
    };
    const roots = (v: string) => Object.fromEntries(["dev", "staging", "prod"].flatMap((env) => [
      [`envs/${env}/net/main.tf`, `${root(env, v).replace(`/${env}"`, `/${prefix}-${env}"`).replace(`-${v}"`, `-${v}${"${var.extra}"}"`)}variable "extra" { default = "" }\n`],
      ...(waves ? [[`envs/${env}/app/main.tf`, `terraform {\n  backend "http" { address = "http://127.0.0.1:${port}/${prefix}-${env}-app" }\n}\ndata "terraform_remote_state" "net" {\n  backend = "http"\n  config = { address = "http://127.0.0.1:${port}/${prefix}-${env}" }\n}\nresource "terraform_data" "app" { input = "net-app-${v}" }\n`]] : []),
    ]));
    /** Commit to the default branch as a merge whose checks passed, and cut its release. */
    const merge = (label: string, files: Record<string, string>) => {
      write(repo, files);
      git(repo, "add", "-A");
      git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", label);
      git(repo, "push", "-q", "origin", "HEAD:main");
      git(repo, "tag", `ci/green/${git(repo, "rev-parse", "HEAD").trim()}`);
      ok("release", "cut", label, "--yes");
    };
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    write(repo, { "terragucci.yml": `forge: github\nbinary: tofu\nenvironments:\n  dev: { roots: ["envs/dev/**"], gate: never }\n  staging: { roots: ["envs/staging/**"], gate: always }\n  prod: { roots: ["envs/prod/**"], gate: always }\npromotion: [dev, staging, prod]\n${config}`, ...roots("v1"), ".gitignore": ".terraform/\n.terraform.lock.hcl\n*.tfplan\nchant.tfplan*\n.chant/release-templates/\n.chant/promote/\n.chant/op-waves/*\n!.chant/op-waves/tf-apply.spec.json\nterragucci-report/\n" });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "remote", "add", "origin", origin);
    git(repo, "config", "user.name", "t");
    git(repo, "config", "user.email", "t@t");
    /** init, with the release cut reading the ci/green tags: this origin is a bare directory with no forge. */
    const setUp = () => {
      const out = ok("init", "--no-bucket-check");
      const file = join(repo, "chant.config.ts");
      writeFileSync(file, readFileSync(file, "utf-8").replace('"green": "forge-checks"', '"green": "chant"'));
      return out;
    };
    setUp();
    return { repo, run, ok, roots, merge, setUp, vars };
  };
  const at = (name: string): string | undefined => {
    const f = join(stateDir, `_${name}`);
    return existsSync(f) ? /"(net-[a-z]+-v\d[a-z-]*)"/.exec(readFileSync(f, "utf-8"))?.[1] : undefined;
  };

  it("with no apply.when, a merge applies nothing and each environment takes the release through its waves", () => {
    const r = releaseRepo("rel", "", true);
    expect(readFileSync(join(r.repo, ".github/workflows/terragucci.yml"), "utf-8")).not.toContain("apply-wave-");
    r.merge("r1", {});
    expect(at("rel-dev")).toBeUndefined();
    const dev = r.ok("promote", "--to", "dev", "--release", "r1");
    expect(at("rel-dev"), dev).toBe("net-dev-v1");
    expect(at("rel-dev-app")).toBe("net-app-v1");
    // The record goes under the root's component, which a rollback finds in any environment.
    expect(git(r.repo, "show", "chant/lifecycle:dev/releases.jsonl")).toContain('"component":"envs-net"');

    /** Run the line until it applies, approving each wave it stops at: 3 for one nobody approved, 4 for one whose plan moved since its approval. */
    const approveUntilApplied = (env: string, ...line: string[]) => {
      const codes: (number | null)[] = [];
      for (let i = 0; i < 8; i++) {
        const done = r.run(...line);
        codes.push(done.code);
        if (done.code === 4) expect(done.out).toMatch(/moved since they were approved: \S+ approved \S*sha256:[0-9a-f]+, and the wave now plans \S*sha256:[0-9a-f]+/);
        else if (done.code !== 3) {
          expect(done.code, done.out).toBe(0);
          return codes;
        }
        expect(done.out).toContain(`terragucci approve release ${env}`);
        r.ok("approve", "release", env);
      }
      throw new Error(`still waiting after ${codes.length} runs`);
    };
    const waits = r.run("promote", "--to", "staging", "--release", "r1");
    expect(waits.code, waits.out).toBe(3);
    expect(at("rel-staging")).toBeUndefined();
    // The stage's gate, then each wave's for its own plan.
    expect(approveUntilApplied("staging", "promote", "--to", "staging", "--release", "r1")).toEqual([3, 3, 3, 0]);
    expect(at("rel-staging")).toBe("net-staging-v1");
    expect(at("rel-prod")).toBeUndefined();

    r.merge("r2", r.roots("v2"));
    // The checkout is past r1 now: its promote stops, and --checkout-release runs it on r1's commit and comes back.
    const past = r.run("promote", "--to", "prod", "--release", "r1");
    expect(past.code, past.out).toBe(1);
    expect(past.out).toContain("add --checkout-release, or run git checkout release/r1 first");
    expect(past.out).not.toContain("Node.js v");
    expect(at("rel-prod")).toBeUndefined();
    r.vars.GITHUB_SHA = "";
    approveUntilApplied("prod", "promote", "--to", "prod", "--release", "r1", "--checkout-release");
    expect(at("rel-prod")).toBe("net-prod-v1");
    expect(git(r.repo, "symbolic-ref", "--short", "HEAD").trim()).toBe("main");
    // The wave reports are of the release's files.
    expect(JSON.parse(readFileSync(join(r.repo, "terragucci-report/report.json"), "utf-8")).run.commit).toBe(git(r.repo, "rev-parse", "release/r1^{commit}").trim());

    r.ok("promote", "--to", "dev", "--release", "r2");
    // Each wave plans other changes than it did for r1, which no approval of r2 covers: it waits.
    expect(approveUntilApplied("staging", "promote", "--to", "staging", "--release", "r2")).not.toContain(4);
    expect(at("rel-staging")).toBe("net-staging-v2");

    // The earlier release's files are at its own commit, so a rollback runs there.
    const elsewhere = r.run("rollback", "staging", "--release", "r1");
    expect(elsewhere.code).toBe(1);
    expect(elsewhere.out).toContain("run git checkout release/r1 first");
    git(r.repo, "checkout", "-q", "release/r1");
    // Staging applied r1 before, under approvals of the plans it had then. A wave that plans anything else stops with 4.
    expect(approveUntilApplied("staging", "rollback", "staging", "--release", "r1")).toContain(4);
    expect(at("rel-staging")).toBe("net-staging-v1");
    expect(at("rel-dev")).toBe("net-dev-v2");
  }, 600_000);

  it("with promote.approval: promotion, one approval covers every wave's plans, and a promote whose plans moved stops", () => {
    const r = releaseRepo("one", "", true);
    const yml = join(r.repo, "terragucci.yml");
    // The first release goes wave by wave: the app root reads the state the net root's wave writes.
    r.merge("r1", {});
    r.ok("promote", "--to", "dev", "--release", "r1");
    for (let i = 0, code: number | null = 3; code !== 0 && i < 6; i++) {
      code = r.run("promote", "--to", "staging", "--release", "r1").code;
      if (code === 3) r.ok("approve", "release", "staging");
    }
    expect(at("one-staging-app")).toBe("net-app-v1");

    writeFileSync(yml, `${readFileSync(yml, "utf-8")}promote: { approval: promotion }\n`);
    r.setUp();
    r.merge("r2", r.roots("v2"));
    r.ok("promote", "--to", "dev", "--release", "r2");
    const line = ["promote", "--to", "staging", "--release", "r2"];
    expect(r.run(...line).code).toBe(3);
    r.ok("approve", "release", "staging");
    // The plans of the target environment differ from the approved ones: nothing applies, exit 4.
    r.vars.TF_VAR_extra = "-moved";
    const moved = r.run(...line);
    expect(moved.code, moved.out).toBe(4);
    expect(moved.out).toContain("[pipeline-plan-moved]");
    expect(at("one-staging")).toBe("net-staging-v1");
    // A moved plan starts the approval again. Approved plans that match apply, both waves under the one approval.
    delete r.vars.TF_VAR_extra;
    expect(r.run(...line).code).toBe(3);
    r.ok("approve", "release", "staging");
    r.ok(...line);
    expect(at("one-staging")).toBe("net-staging-v2");
    expect(at("one-staging-app")).toBe("net-app-v2");
  }, 600_000);

  it("where a command writes the roots, --checkout-release and the scheduled recheck plan the roots it writes on the release's commit", async () => {
    const r = releaseRepo("synth", "synth: sh synth.sh\n");
    const sources = (v: string) => Object.fromEntries(Object.entries(r.roots(v) as Record<string, string>).map(([path, text]) => [`src/${path.split("/")[1]}.tf`, text]));
    r.merge("r1", {
      ".gitignore": `${readFileSync(join(r.repo, ".gitignore"), "utf-8")}envs/\n`,
      "synth.sh": "for e in dev staging prod; do mkdir -p envs/$e/net; cp src/$e.tf envs/$e/net/main.tf; done\n",
      ...sources("v1"),
    });
    r.merge("r2", sources("v2"));
    // The roots on disk are the default branch's, as an earlier step of a job would leave them.
    execFileSync("sh", ["synth.sh"], { cwd: r.repo });
    const past = r.run("promote", "--to", "dev", "--release", "r1");
    expect(past.code, past.out).toBe(1);
    expect(past.out).toContain("add --checkout-release");
    r.ok("promote", "--to", "dev", "--release", "r1", "--checkout-release");
    expect(at("synth-dev")).toBe("net-dev-v1");
    expect(git(r.repo, "symbolic-ref", "--short", "HEAD").trim()).toBe("main");

    // The soak of dev held r1's promotion into staging; the recheck job's line names no release.
    const { releaseDigest } = JSON.parse(git(r.repo, "show", "chant/lifecycle:dev/releases.jsonl").trim().split("\n").at(-1)!) as { releaseDigest: string };
    const ledger = (await import(pathToFileURL(join(import.meta.dirname, "../../../node_modules/@intentius/chant/dist/lifecycle/gate-ledger.js")).href)) as { appendPendingGate(fact: unknown, o: { cwd: string }): Promise<unknown> };
    const now = Date.now();
    await ledger.appendPendingGate({ op: committedPipeline(r.repo)!.name, gate: "dev-soak", timestamp: new Date(now).toISOString(), expiresAt: new Date(now + 86_400_000).toISOString(), releaseDigest, soak: { stage: "dev", to: "staging", clockStart: null, due: null, holds: ["soaking"] } }, { cwd: r.repo });
    git(r.repo, "push", "-q", "origin", "chant/lifecycle");
    execFileSync("sh", ["synth.sh"], { cwd: r.repo });
    const recheck = ["components", "promote", "--to", "staging", "--pending", "--checkout-release", "--after-checkout", "sh synth.sh"];
    let done = r.run(...recheck);
    for (let i = 0; i < 6 && done.code !== 0; i++) {
      expect([3, 4], done.out).toContain(done.code);
      r.ok("approve", "release", "staging");
      done = r.run(...recheck);
    }
    expect(done.code, done.out).toBe(0);
    expect(at("synth-staging")).toBe("net-staging-v1");
  }, 600_000);

  it("a repo that moves from merge to release promotes and rolls back to a release cut before the move", () => {
    const r = releaseRepo("move", "apply: { when: merge }\n");
    const yml = join(r.repo, "terragucci.yml");
    r.merge("r1", {});
    // As the merge's waves and a promote by components record them.
    const chant = (...args: string[]) => {
      const done = spawnSync(CHANT, args, { cwd: r.repo, encoding: "utf-8", env: { ...process.env, CHANT_ACTOR: "tester", NO_COLOR: "1" } });
      expect(done.status, `${done.stdout}${done.stderr}`).toBe(0);
    };
    chant("run", "--components", "all", "--env", "dev", "--release", "r1");
    expect(r.run("promote", "--to", "staging", "--release", "r1").code).toBe(3);
    r.ok("approve", "release", "staging");
    r.ok("promote", "--to", "staging", "--release", "r1");
    expect(at("move-staging")).toBe("net-staging-v1");

    writeFileSync(yml, readFileSync(yml, "utf-8").replace("apply: { when: merge }\n", ""));
    const said = r.ok("config", "check");
    expect(said).toContain("delivery changes from merge to release");
    expect(said).toContain("set apply: { when: merge } in terragucci.yml");
    expect(r.run("ci", "--check").out).toContain("delivery changes from merge to release");
    expect(r.setUp()).toContain("delivery changes from merge to release");
    expect(r.ok("config", "check")).not.toContain("delivery changes");
    r.merge("r2", r.roots("v2"));
    r.ok("promote", "--to", "dev", "--release", "r2");
    const through = (...line: string[]) => {
      for (let i = 0; i < 4; i++) {
        const done = r.run(...line);
        if (done.code === 0) return;
        expect(done.code, done.out).toBe(3);
        r.ok("approve", "release", "staging");
      }
      throw new Error("still waiting");
    };
    through("promote", "--to", "staging", "--release", "r2");
    expect(at("move-staging")).toBe("net-staging-v2");
    git(r.repo, "checkout", "-q", "release/r1");
    through("rollback", "staging", "--release", "r1");
    expect(at("move-staging")).toBe("net-staging-v1");
  }, 600_000);
});
