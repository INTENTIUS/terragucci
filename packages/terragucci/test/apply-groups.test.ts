// One apply job per identity (#948, #974, #975): with environments, or roles by glob that tell roots apart,
// each wave of plain roots plans every root in a job of its own with the plan identities and decides its gate,
// then applies in one job per group, each with only its group's identities, runner, forge environment and
// audience. With neither, a wave applies in one job, as it always has.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseYAML } from "@intentius/chant/yaml";
import { ConfigError, validateConfig, type ForgeName, type ProjectSettings } from "../src/config";
import { configSchemaProblems } from "../src/config-schema";
import { applyGroups, cloudDeclaration, groupOidc, groupsArg, rootsByGroup } from "../src/cloud-identity";
import { SHARED_SUBJECT_TIP, sharedSubjectTip } from "../src/environment-tips";
import { main } from "../src/cli";
import { parseGroups } from "../src/apply";
import { wavesSpec, waveCallArgv } from "../src/chant-waves";
import { renderPipeline, RenderError, type PipelineInput } from "../src/render";
import { withEnvironmentRoles } from "../src/environments";
import { shapeProblems } from "../src/refusals";
import { beforeMergePipeline, groupedPipeline, runMigrations } from "../src/migrate";
import { PIPELINE_PATHS } from "../src/render";
import { backend, tmp, write } from "./helpers";

const PROD = { plan_role: "arn:aws:iam::222222222222:role/prod-plan", apply_role: "arn:aws:iam::222222222222:role/prod-apply" };
const DEV = { plan_role: "arn:aws:iam::111111111111:role/dev-plan", apply_role: "arn:aws:iam::111111111111:role/dev-apply" };
const TOP = { plan_role: "arn:aws:iam::333333333333:role/plan", apply_role: "arn:aws:iam::333333333333:role/apply" };
const layers = [["envs/dev/network", "envs/prod/network", "shared/dns"], ["envs/dev/app", "envs/prod/app"]];
const ENVS: ProjectSettings = {
  oidc: TOP,
  environments: {
    prod: { roots: ["envs/prod/**"], gate: "always", oidc: { ...PROD, audience: "sts.amazonaws.com/prod" }, runner: { apply: ["self-hosted", "prod"] } },
    dev: { roots: ["envs/dev/**"], oidc: DEV, forge_environment: "development" },
  },
};

const input = (forge: ForgeName, settings: ProjectSettings = ENVS, extra: Partial<PipelineInput> = {}): PipelineInput => {
  const groups = applyGroups(settings, layers.flat());
  return { forge, binary: "tofu", version: "1.13.1", image: "img:1", layers, env: {}, oidc: withEnvironmentRoles(settings.oidc, settings.environments), ...(groups ? { applyGroups: groups } : {}), ...extra } as PipelineInput;
};
const jobsOf = (text: string): Record<string, any> => {
  const doc = parseYAML(text.split("\n").filter((l) => !l.startsWith("#")).join("\n")) as Record<string, any>;
  return doc.jobs ?? Object.fromEntries(Object.entries(doc).filter(([, v]) => v && typeof v === "object" && !Array.isArray(v) && "script" in v));
};
const script = (job: any): string => (job.steps ? job.steps.map((s: any) => s.run ?? "").join("\n") : job.script.join("\n"));

/** Compare to test/golden/<name>; UPDATE_GOLDEN=1 rewrites it. */
function golden(name: string, text: string): void {
  const path = join(__dirname, "golden", name);
  if (process.env.UPDATE_GOLDEN || !existsSync(path)) writeFileSync(path, text);
  expect(text).toBe(readFileSync(path, "utf-8"));
}

function problems(raw: unknown): string[] {
  try {
    validateConfig(raw, "config");
    return [];
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    return e.problems ?? [e.message];
  }
}

describe("apply groups", () => {
  it("with environments: one group per environment with roots, and default for the rest", () => {
    const g = applyGroups(ENVS, layers.flat())!;
    expect(g.map((x) => [x.name, x.roots])).toEqual([
      ["prod", ["envs/prod/app", "envs/prod/network"]],
      ["dev", ["envs/dev/app", "envs/dev/network"]],
      ["default", ["shared/dns"]],
    ]);
    const [prod, dev, rest] = g;
    expect(prod).toMatchObject({ environment: "prod", selectors: ["envs/prod/**"], runner: ["self-hosted", "prod"], forgeEnvironment: "prod", audience: "sts.amazonaws.com/prod" });
    expect(dev).toMatchObject({ environment: "dev", forgeEnvironment: "development" });
    expect(dev.runner).toBeUndefined();
    // Each group carries its own roles alone; a group whose every root has a role drops the job's own.
    expect(prod.oidc).toEqual({ roles: { "envs/prod/**": { plan: PROD.plan_role, apply: PROD.apply_role } } });
    expect(dev.oidc).toEqual({ roles: { "envs/dev/**": { plan: DEV.plan_role, apply: DEV.apply_role } } });
    // The roots in no environment keep the job's own identity, and no environment's role.
    expect(rest.oidc).toEqual(TOP);
    expect(rest.forgeEnvironment).toBeUndefined();
    expect(groupsArg(g)).toBe("prod=envs/prod/**;dev=envs/dev/**");
  });

  it("an environment with no root has no group; no root in any environment, no groups", () => {
    const g = applyGroups({ environments: { ...ENVS.environments, stage: { roots: ["envs/stage/**"] } } }, layers.flat())!;
    expect(g.map((x) => x.name)).toEqual(["prod", "dev", "default"]);
    expect(applyGroups({ environments: { stage: { roots: ["envs/stage/**"] } } }, layers.flat())).toBeUndefined();
  });

  it("without environments: roots that take the same identities by glob are a group, and one set alone splits nothing", () => {
    const oidc = { ...TOP, roles: { "envs/prod/*": { plan: PROD.plan_role, apply: PROD.apply_role }, "envs/dev/*": { plan: DEV.plan_role, apply: DEV.apply_role } } };
    const g = applyGroups({ oidc }, layers.flat())!;
    expect(g.map((x) => [x.name, x.selectors])).toEqual([
      ["envs-dev", ["envs/dev/app", "envs/dev/network"]],
      ["envs-prod", ["envs/prod/app", "envs/prod/network"]],
      ["default", []],
    ]);
    // No forge environment: an identity group is no environment, and a GitHub environment would change the token's subject.
    expect(g.every((x) => x.forgeEnvironment === undefined)).toBe(true);
    expect(applyGroups({ oidc: { ...TOP, roles: { "**": { plan: PROD.plan_role, apply: PROD.apply_role } } } }, layers.flat())).toBeUndefined();
    expect(applyGroups({ oidc: TOP }, layers.flat())).toBeUndefined();
    expect(applyGroups({}, layers.flat())).toBeUndefined();
  });

  it("GCP and Azure: a group whose every root has its own identity takes the first as the job's", () => {
    const gcp = { workload_identity_provider: "projects/1/locations/global/workloadIdentityPools/p/providers/q", plan_service_account: "plan@p.iam.gserviceaccount.com", apply_service_account: "apply@p.iam.gserviceaccount.com", roles: { "envs/prod/*": { plan: "prod-plan@p.iam.gserviceaccount.com", apply: "prod-apply@p.iam.gserviceaccount.com" } } };
    const o = groupOidc({ gcp }, cloudDeclaration({ oidc: { gcp } }), ["envs/prod/app"])!;
    expect(o.gcp).toMatchObject({ plan_service_account: "prod-plan@p.iam.gserviceaccount.com", apply_service_account: "prod-apply@p.iam.gserviceaccount.com", roles: gcp.roles });
    expect(groupOidc({ gcp }, cloudDeclaration({ oidc: { gcp } }), ["shared/dns"])!.gcp).toEqual({ workload_identity_provider: gcp.workload_identity_provider, plan_service_account: gcp.plan_service_account, apply_service_account: gcp.apply_service_account });
  });

  it("the stage finds each root's group by the selectors --groups carries", () => {
    const sel = parseGroups("prod=envs/prod/**;dev=envs/dev/**");
    expect(rootsByGroup(layers[1], sel)).toEqual([{ name: "prod", roots: ["envs/prod/app"] }, { name: "dev", roots: ["envs/dev/app"] }]);
    expect(rootsByGroup(layers[0], sel).map((g) => g.name)).toEqual(["prod", "dev", "default"]);
    expect(() => parseGroups("prod")).toThrow(/--groups takes/);
  });

  it("the spec splits the wave into job groups, each with its roots and shares", () => {
    const spec = wavesSpec({ waves: layers, gate: "on-destructive", approval: "ledger", call: waveCallArgv, migrations: false, jobs: { wave: 2, groups: [{ name: "prod", runs: ["envs/prod/app"], shares: 1 }, { name: "dev", runs: ["envs/dev/app"], shares: 2 }] } });
    expect(spec.waves[0]!.jobs).toBeUndefined();
    expect(spec.waves[1]!.jobs).toEqual([{ name: "prod", runs: ["envs/prod/app"] }, { name: "dev", runs: ["envs/dev/app"], shares: 2 }]);
    expect(spec.waves[1]!.shares).toBeUndefined();
  });
});

describe("apply groups: chant's ci.identity.cloud rules", () => {
  it("the config's keys become rules: each glob, then each environment's pair over its globs, then the job's pair", () => {
    const decl = cloudDeclaration({ ...ENVS, oidc: { ...TOP, roles: { "shared/**": { plan: "arn:aws:iam::444444444444:role/shared-plan", apply: "arn:aws:iam::444444444444:role/shared-apply" } } } })!;
    expect(decl.aws!.rules).toEqual([
      { targets: ["shared/**"], name: "shared", plan: "arn:aws:iam::444444444444:role/shared-plan", apply: "arn:aws:iam::444444444444:role/shared-apply" },
      { targets: ["envs/prod/**"], name: "prod", plan: PROD.plan_role, apply: PROD.apply_role },
      { targets: ["envs/dev/**"], name: "dev", plan: DEV.plan_role, apply: DEV.apply_role },
      { plan: TOP.plan_role, apply: TOP.apply_role },
    ]);
    expect(decl.gcp).toBeUndefined();
    expect(cloudDeclaration({})).toBeUndefined();
  });

  it("two globs with the same identities apply in one job", () => {
    const g = applyGroups({ oidc: { ...TOP, roles: { "envs/dev/*": { plan: DEV.plan_role, apply: DEV.apply_role }, "envs/prod/*": { plan: DEV.plan_role, apply: DEV.apply_role } } } }, layers.flat())!;
    expect(g.map((x) => [x.name, x.roots])).toEqual([
      ["envs-dev", ["envs/dev/app", "envs/dev/network", "envs/prod/app", "envs/prod/network"]],
      ["default", ["shared/dns"]],
    ]);
  });

  it("an environment whose roots take two identities applies in a job per identity, each in the environment", () => {
    const shared = { plan: "arn:aws:iam::444444444444:role/net-plan", apply: "arn:aws:iam::444444444444:role/net-apply" };
    const g = applyGroups({ oidc: { ...TOP, roles: { "envs/prod/network": shared } }, environments: { prod: { roots: ["envs/prod/**"] } } }, layers.flat())!;
    expect(g.map((x) => [x.name, x.selectors, x.environment, x.forgeEnvironment])).toEqual([
      ["prod-envs-prod-network", ["envs/prod/network"], "prod", "prod"],
      ["prod", ["envs/prod/app"], "prod", "prod"],
      ["default", [], undefined, undefined],
    ]);
    expect(g[0]!.oidc).toEqual({ roles: { "envs/prod/network": shared } });
    expect(g[1]!.oidc).toEqual(TOP);
  });
});

describe("apply groups: the pipeline", () => {
  it("with neither environments nor roles that tell roots apart, nothing changes", () => {
    for (const forge of ["github", "gitlab", "forgejo"] as const) {
      const plain = { forge, binary: "tofu", version: "1.13.1", image: "img:1", layers, env: {}, oidc: TOP } as PipelineInput;
      expect(renderPipeline(input(forge, { oidc: TOP })).content).toBe(renderPipeline(plain).content);
    }
  });

  it("github: a deciding job with the plan identities, then a job per group with its own roles, runner and environment", () => {
    const jobs = jobsOf(renderPipeline(input("github")).content);
    expect(Object.keys(jobs).filter((n) => n.startsWith("apply-")).sort()).toEqual(["apply-comment", "apply-done", "apply-wave-1", "apply-wave-1-default", "apply-wave-1-dev", "apply-wave-1-prod", "apply-wave-1-status", "apply-wave-2", "apply-wave-2-dev", "apply-wave-2-prod"]);
    // chant's deciding job, then a job per group: the groups are the spec's, so each job names its group alone.
    // The job as text: chant's trade step carries the roles in its env, and the run lines are its steps'.
    const whole = (job: any): string => JSON.stringify(job).replace(/\\"/g, '"');
    const decide = whole(jobs["apply-wave-1"]);
    expect(decide).toContain("terragucci run wave --spec .chant/op-waves/tf-apply.spec.json --wave 1 --render-spec --decide");
    expect(decide).not.toContain("--group ");
    // The deciding job plans every root: every group's plan role, and no apply role at all.
    for (const r of [PROD.plan_role, DEV.plan_role, TOP.plan_role]) expect(decide).toContain(r);
    for (const r of [PROD.apply_role, DEV.apply_role, TOP.apply_role]) expect(decide).not.toContain(r);
    expect(jobs["apply-wave-1"].environment).toBeUndefined();
    const prod = jobs["apply-wave-1-prod"];
    expect(prod.environment).toEqual({ name: "prod" });
    expect(prod["runs-on"]).toEqual(["self-hosted", "prod"]);
    expect(prod.needs).toEqual(["apply-wave-1"]);
    const p = whole(prod);
    expect(p).toContain("terragucci run wave --spec .chant/op-waves/tf-apply.spec.json --wave 1 --render-spec --group prod");
    expect(p).toContain(PROD.apply_role);
    for (const r of [DEV.apply_role, DEV.plan_role, TOP.apply_role, PROD.plan_role]) expect(p).not.toContain(r);
    // An environment's audience: the job trades its token for its audience, and the apply drops the token-request variables.
    expect(p).toContain('"audience":"sts.amazonaws.com/prod"');
    expect(p).toContain("unset ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL");
    expect(jobs["apply-wave-1-dev"].environment).toEqual({ name: "development" });
    // Roots outside every environment apply in chant's apply environment, which the apply role's trust names.
    expect(jobs["apply-wave-1-default"].environment).toEqual({ name: "terragucci-apply" });
    expect(whole(jobs["apply-wave-1-default"])).toContain(TOP.apply_role);
    // The next wave needs every group's job of this one; the last status comes after the last wave's jobs.
    expect(jobs["apply-wave-2"].needs).toEqual(["apply-wave-1-prod", "apply-wave-1-dev", "apply-wave-1-default"]);
    expect(jobs["apply-done"].needs).toEqual(["apply-wave-2", "apply-wave-2-prod", "apply-wave-2-dev"]);
    // The comment job holds no cloud credential: it re-runs the wave jobs, each with its own identities.
    expect(jobs["apply-comment"].permissions["id-token"]).toBeUndefined();
    for (const r of [PROD.apply_role, DEV.apply_role, TOP.apply_role]) expect(whole(jobs["apply-comment"])).not.toContain(r);
  });

  it("gitlab: each group's job declares its own audience and runs in its environment", () => {
    const jobs = jobsOf(renderPipeline(input("gitlab")).content);
    expect(jobs["apply-wave-1"].id_tokens).toEqual({ CHANT_ID_TOKEN_AWS: { aud: "sts.amazonaws.com" } });
    // The deciding job reads the project's forge token, so it names the environment the token is scoped to.
    expect(jobs["apply-wave-1"].environment).toEqual({ name: "terragucci-forge", action: "access" });
    // An audience the config names for prod's apply alone is asked for as it is; one the plan shares gets the apply's suffix.
    expect(jobs["apply-wave-1-prod"].id_tokens).toEqual({ CHANT_ID_TOKEN_AWS: { aud: "sts.amazonaws.com/prod" } });
    expect(jobs["apply-wave-1-prod"].environment).toEqual({ name: "prod" });
    expect(jobs["apply-wave-1-prod"].tags).toEqual(["self-hosted", "prod"]);
    expect(jobs["apply-wave-1-dev"].environment).toEqual({ name: "development" });
    expect(jobs["apply-wave-1-dev"].id_tokens).toEqual({ CHANT_ID_TOKEN_AWS: { aud: "sts.amazonaws.com/apply" } });
    expect(jobs["apply-wave-1-prod"].needs).toEqual(["apply-wave-1"]);
  });

  it.each(["github", "gitlab"] as const)("%s: only the apply jobs run in a forge environment, on GitHub each of them; plan jobs carry none", (forge) => {
    const jobs = jobsOf(renderPipeline(input(forge)).content);
    expect(jobs.plan).toBeDefined();
    expect(jobs.plan.environment).toBeUndefined();
    // On GitLab a job that only reads a variable scoped to an environment names it with `action: access`.
    const named = Object.entries(jobs).filter(([, j]) => (j as any).environment !== undefined && (j as any).environment.action !== "access").map(([n]) => n).sort();
    expect(named).toEqual([...(forge === "github" ? ["apply-wave-1-default"] : []), "apply-wave-1-dev", "apply-wave-1-prod", "apply-wave-2-dev", "apply-wave-2-prod"]);
  });

  it("forgejo: no environment on any job", () => {
    const jobs = jobsOf(renderPipeline(input("forgejo", { ...ENVS, environments: { prod: ENVS.environments!.prod, dev: { roots: ["envs/dev/**"], oidc: DEV } } })).content);
    expect(jobs["apply-wave-1-prod"]).toBeDefined();
    expect(Object.values(jobs).some((j: any) => j.environment !== undefined)).toBe(false);
  });

  it("waves.jobs spreads each group's roots across share jobs of its own", () => {
    const wave1 = (j: Record<string, any>) => Object.keys(j).filter((n) => n.startsWith("apply-wave-1") && !n.endsWith("-status"));
    const jobs = jobsOf(renderPipeline(input("github", ENVS, { waveJobs: 2 })).content);
    expect(wave1(jobs)).toEqual(["apply-wave-1", "apply-wave-1-prod", "apply-wave-1-dev", "apply-wave-1-default"]);
    const wide = { ...ENVS, environments: { prod: { roots: ["envs/prod/**", "shared/**"] } } };
    const w = jobsOf(renderPipeline(input("github", wide, { waveJobs: 2 })).content);
    expect(wave1(w)).toEqual(["apply-wave-1", "apply-wave-1-prod-share-1", "apply-wave-1-prod-share-2", "apply-wave-1-default"]);
    expect(script(w["apply-wave-1-prod-share-2"])).toContain("--wave 1 --render-spec --group prod --share 2");
  });

  it("refuses what applies every wave in one job", () => {
    expect(() => renderPipeline(input("github", ENVS, { applyWhen: "pull-request" }))).toThrow(RenderError);
    expect(() => renderPipeline(input("github", ENVS, { resume: 10 }))).toThrow(/apply.resume/);
    expect(() => renderPipeline(input("gitlab", ENVS, { resume: 10 }))).not.toThrow();
    expect(() => renderPipeline(input("github", ENVS, { ephemeral: { sweep: 30 } }))).toThrow(/ephemeral/);
  });

  for (const forge of ["github", "gitlab", "forgejo"] as const) {
    it(`${forge}: an environments repo with prod and dev (golden)`, () => {
      golden(`environments-${forge}.yml`, renderPipeline(input(forge)).content);
    });
  }
});

describe("apply groups: config", () => {
  it("takes an environment's apply runner, forge environment and audience, and the schema agrees", () => {
    const raw = { environments: { prod: { roots: ["envs/prod/**"], runner: { apply: ["self-hosted", "prod"] }, forge_environment: "production", oidc: { ...PROD, audience: "sts.amazonaws.com/prod" } }, dev: { roots: ["envs/dev/**"], runner: "dev-runner" } } };
    expect(problems(raw)).toEqual([]);
    expect(configSchemaProblems(raw as never)).toEqual([]);
  });

  it("refuses a plan runner, a bad forge environment, an empty audience and a reserved name", () => {
    const p = problems({ environments: { prod: { roots: ["envs/prod/**"], runner: { plan: "x", apply: "y" }, forge_environment: "has space", oidc: { ...PROD, audience: " " } }, default: { roots: ["other/**"] } } });
    expect(p).toContain("config.environments.prod.runner.plan: a plan job plans the roots of every environment, so an environment's runner is its apply jobs' alone; set runner: { apply: <runner> }, and runner.plan at the top level");
    expect(p.some((x) => x.startsWith("config.environments.prod.forge_environment must be"))).toBe(true);
    expect(p.some((x) => x.startsWith("config.environments.prod.oidc.audience must be"))).toBe(true);
    expect(p.some((x) => x.startsWith("config.environments: default is one of the names"))).toBe(true);
    expect(configSchemaProblems({ environments: { prod: { roots: ["a/**"], runner: { plan: "x" } } } } as never)).not.toEqual([]);
    expect(configSchemaProblems({ environments: { decide: { roots: ["a/**"] } } } as never)).not.toEqual([]);
  });

  it("refuses apply.when: pull-request, ephemeral, apply.resume off GitLab, and forge_environment on Forgejo beside environments", () => {
    const env = { prod: { roots: ["envs/prod/**"] } };
    expect(problems({ environments: env, apply: { when: "pull-request" } })).toEqual([expect.stringContaining("config.apply.when: with environments")]);
    expect(problems({ environments: env, ephemeral: { roots: ["envs/prod/app"] } })).toEqual([expect.stringContaining("config.ephemeral: with environments")]);
    expect(problems({ environments: env, forge: "github", apply: { resume: 10 } })).toEqual([expect.stringContaining("config.apply.resume: with environments")]);
    expect(problems({ environments: env, forge: "gitlab", apply: { resume: 10 } })).toEqual([]);
    expect(problems({ forge: "forgejo", environments: { prod: { roots: ["envs/prod/**"], forge_environment: "prod" } } })).toEqual([expect.stringContaining("config.environments.prod.forge_environment: Forgejo Actions has no deployment environments")]);
  });

  it("a Terragrunt repo refuses an environment's runner and forge_environment", () => {
    const p = shapeProblems("terragrunt", { environments: { prod: { roots: ["live/prod/**"], forge_environment: "prod" } } }, "config");
    expect(p).toEqual([expect.stringContaining("config.environments: Terragrunt applies a wave's units in one job")]);
  });
});

describe("apply groups: state migrations", () => {
  const MIGRATION = "moves:\n  - from: envs/dev/network\n    to: envs/dev/app\n    addresses: [aws_s3_bucket.logs]\n";

  it("a pull request's plan refuses a migration in a repo whose pipeline applies a job per identity, naming the file", async () => {
    for (const forge of ["github", "gitlab", "forgejo"] as const) {
      const dir = write(tmp(), { [PIPELINE_PATHS[forge]]: renderPipeline(input(forge)).content, "migrations/move-logs.yml": MIGRATION });
      expect(groupedPipeline(dir)).toBe(PIPELINE_PATHS[forge]);
      const lines: string[] = [];
      const r = await runMigrations(dir, { binary: "tofu", planOnly: true, log: (l) => void lines.push(l), exec: async () => ({ code: 1, stdout: "", out: "no binary should run" }) });
      expect(r).toEqual({ code: 1, records: [] });
      expect(lines.join("\n")).toContain(`migrations: migrations/move-logs.yml is a state migration, and ${PIPELINE_PATHS[forge]} applies each wave in a job per identity: wave 1's deciding job runs a migration, and it holds the plan roles alone`);
    }
  });

  it("a pull request's plan refuses a migration where each wave applies before the merge, whose plan job holds the plan identities", async () => {
    for (const forge of ["gitlab", "forgejo"] as const) {
      const before = { applyWhen: "pull-request", ...(forge === "gitlab" ? { comments: "*/5 * * * *", applyMergeTokenEnv: "MERGE_TOKEN" } : {}) } as never;
      const text = renderPipeline(input(forge, { oidc: TOP }, before)).content;
      const lines: string[] = [];
      const run = (dir: string) => runMigrations(dir, { binary: "tofu", planOnly: true, log: (l) => void lines.push(l), exec: async () => ({ code: 1, stdout: "", out: "no binary should run" }) });
      expect(await run(write(tmp(), { [PIPELINE_PATHS[forge]]: text, "migrations/move-logs.yml": MIGRATION }))).toEqual({ code: 1, records: [] });
      expect(lines.join("\n")).toContain(`migrations: migrations/move-logs.yml is a state migration, and ${PIPELINE_PATHS[forge]} applies before the merge: wave 1's plan job runs a migration, and it holds the plan identities alone`);
      // With no cloud identity the plan job holds what the wave does, so nothing is refused for it.
      expect(beforeMergePipeline(write(tmp(), { [PIPELINE_PATHS[forge]]: renderPipeline(input(forge, {}, before)).content }))).toBeUndefined();
    }
  });

  it("a pipeline with one apply job per wave is not grouped", () => {
    const dir = write(tmp(), { [PIPELINE_PATHS.gitlab]: renderPipeline(input("gitlab", { oidc: TOP })).content });
    expect(groupedPipeline(dir)).toBeUndefined();
  });
});

describe("apply groups: the shared-subject tip", () => {
  const ROLES = { ...TOP, roles: { "envs/prod/**": { plan: PROD.plan_role, apply: PROD.apply_role }, "envs/dev/**": { plan: DEV.plan_role, apply: DEV.apply_role } } };

  it("identity groups share the job's subject on every forge; environments only on Forgejo", () => {
    const identity = applyGroups({ oidc: ROLES }, layers.flat());
    expect(sharedSubjectTip(identity, "github")).toBe("the apply jobs of the groups envs-dev, envs-prod and default carry the same OIDC token subject, so a role's trust cannot tell one group's jobs from another's; on GitHub or GitLab, name each group's roots in environments, each with a forge_environment, and have each apply role trust its environment alone");
    expect(sharedSubjectTip(identity, undefined)).toContain("name each group's roots in environments");
    expect(sharedSubjectTip(identity, "forgejo")).toContain("Forgejo has no deployment environments");
    const envs = applyGroups(ENVS, layers.flat());
    expect(sharedSubjectTip(envs, "github")).toBeUndefined();
    expect(sharedSubjectTip(envs, "gitlab")).toBeUndefined();
    expect(sharedSubjectTip(envs, "forgejo")).toMatch(/^the apply jobs of the groups prod, dev and default carry the same OIDC token subject/);
    expect(sharedSubjectTip(applyGroups({ oidc: TOP }, layers.flat()), "github")).toBeUndefined();
  });

  async function check(dir: string): Promise<{ code: number; out: string; err: string }> {
    const cwd = process.cwd();
    const out: string[] = [];
    const err: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    const error = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
    process.chdir(dir);
    try {
      return { code: await main(["config", "check", "--json"]), out: out.join("\n"), err: err.join("\n") };
    } finally {
      process.chdir(cwd);
      log.mockRestore();
      error.mockRestore();
    }
  }
  const roots = Object.fromEntries(layers.flat().map((r) => [`${r}/main.tf`, backend(`${r}.tfstate`)]));

  it("config check gives it as a tip, never a warning, and exits 0", async () => {
    const yml = `oidc:\n  roles:\n    "envs/prod/**": { plan: ${PROD.plan_role}, apply: ${PROD.apply_role} }\n    "envs/dev/**": { plan: ${DEV.plan_role}, apply: ${DEV.apply_role} }\n  plan_role: ${TOP.plan_role}\n  apply_role: ${TOP.apply_role}\n`;
    const r = await check(write(tmp(), { ...roots, "terragucci.yml": `forge: github\n${yml}` }));
    expect(r.code).toBe(0);
    const results = JSON.parse(r.out).results;
    expect(results.tips).toEqual([{ rule: SHARED_SUBJECT_TIP, message: expect.stringContaining("the groups envs-dev, envs-prod and default") }]);
    expect(JSON.stringify(results.warnings ?? [])).not.toContain("carry the same OIDC token subject");
    const forgejo = await check(write(tmp(), { ...roots, "terragucci.yml": "forge: forgejo\nenvironments:\n  prod: { roots: [\"envs/prod/**\"] }\n  dev: { roots: [\"envs/dev/**\"] }\n" }));
    expect(forgejo.code).toBe(0);
    expect(JSON.parse(forgejo.out).results.tips).toEqual([{ rule: SHARED_SUBJECT_TIP, message: expect.stringContaining("Forgejo has no deployment environments") }]);
    // Two environments: the wave order's notice is a warning, and the tip is not beside it.
    expect(JSON.parse(forgejo.out).results.warnings).toEqual([expect.stringContaining("init orders the waves by environment")]);
    const github = await check(write(tmp(), { ...roots, "terragucci.yml": "forge: github\nenvironments:\n  prod: { roots: [\"envs/prod/**\"] }\n" }));
    expect(JSON.parse(github.out).results.tips).toBeUndefined();
  });
});
