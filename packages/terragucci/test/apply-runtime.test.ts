// terragucci issue 1609: apply.runtime, a merge's waves applied on a machine of the team's own through a chant op runtime.
// Every machine here is chant's fake: a process on this computer. Nothing talks to Fly, AWS or a cluster.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { opWaveMachines } from "@intentius/chant/cli/handlers/wave-host";
import { runOpWave, type OpWavesSpec } from "@intentius/chant/op";
import { createMachinePerRunRuntime, type RunMachine, type RunMachineExit, type RunMachineHost } from "@intentius/chant/op/host/machine-runtime";
import { applyWave } from "../src/apply";
import { runtimeVariables } from "../src/apply-runtime";
import { CHANT_CONFIG, CHANT_CONFIG_MARKER, chantConfigObject, chantConfigText } from "../src/chant-config";
import { waveCallArgv, WAVES_SPEC, wavesSpecText, wavesStepSpec } from "../src/chant-waves";
import { main } from "../src/cli";
import { ConfigError, loadConfig, resolveRepo } from "../src/config";
import { configIdentities, describeIdentities, forgeCheckContract, identities, runtimeRows } from "../src/identities";
import { init } from "../src/init";
import { stageRunSpec } from "@intentius/chant/pipeline";
import { parseYAML } from "@intentius/chant/yaml";
import { committedPipeline } from "../src/pipeline";
import { runRelease } from "../src/release-run";
import { CHANT_DRIFT_PATHS } from "../src/render-chant-drift";
import { RELEASE_PATHS } from "../src/render-release";
import { HOSTED_CHECK_ENV } from "@intentius/chant/op/host/scripts";
import { MACHINE_CHECK_ENV, runWave } from "../src/run-wave";
import { wavesSpecAt } from "../src/waves-spec";
import { git, tmp, write } from "./helpers";
import { setup, STEP_FAKE } from "./apply-helpers";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const PLAN = "arn:aws:iam::111111111111:role/plan";
const APPLY = "arn:aws:iam::111111111111:role/apply";
const IDENTITY = `identity:\n  plan_role: ${PLAN}\n  apply_role: ${APPLY}\n`;
const FLY = "apply:\n  runtime:\n    on: fly\n    profile: prod\n    secrets: [FLY_API_TOKEN]\n";
const ENVIRONMENTS = "environments:\n  dev:\n    roots: [\"envs/dev/*\"]\n  prod:\n    roots: [\"envs/prod/*\"]\n";
const FLY_PROFILE = { profiles: { prod: { app: "acme-apply", region: "iad", image: "registry.fly.io/acme-apply:1", identity: { aws: { roleArn: APPLY } } } } };
const PIPELINE = { github: ".github/workflows/terragucci.yml", gitlab: ".gitlab/terragucci.yml", forgejo: ".forgejo/workflows/terragucci.yml" } as const;
type Forge = keyof typeof PIPELINE;
/** A job's own keys that give it an identity. chant's guard script, inlined in every wave job, names the permission in a message. */
const TAKES_IDENTITY = /^\s+(id-token|id_tokens|CHANT_CLOUD_TRADE):|arn:aws/m;

/** A repo with two plain roots, set up by init; `profiles` are the runtime's, written in chant.config.ts beforehand. */
async function rendered(forge: Forge, config: string, o: { profiles?: { name: string; settings: unknown } } = {}) {
  const dir = tmp("tg-runtime-");
  git(dir, "init", "-q", "-b", "main");
  const tf = (key: string) => `terraform {\n  backend "s3" {\n    bucket = "state"\n    key    = "${key}"\n  }\n}\n`;
  write(dir, {
    "envs/dev/net/main.tf": tf("dev"),
    "envs/prod/net/main.tf": tf("prod"),
    "terragucci.yml": `forge: ${forge}\n${config}`,
    ...(o.profiles ? { [CHANT_CONFIG]: chantConfigText([], "tofu", undefined, o.profiles) } : {}),
  });
  const result = await init(dir, { binary: "tofu", bucketCheck: false } as Parameters<typeof init>[1]);
  const pipeline = readFileSync(join(dir, PIPELINE[forge]), "utf-8");
  /** One job's text: from its name to the next job's. */
  const job = (name: string): string => {
    const pad = forge === "gitlab" ? "" : "  ";
    const at = pipeline.indexOf(`\n${pad}${name}:\n`);
    if (at < 0) throw new Error(`no job ${name}`);
    const rest = pipeline.slice(at + 1);
    const end = rest.slice(1).search(new RegExp(`\\n${pad}[A-Za-z]`));
    return end < 0 ? rest : rest.slice(0, end + 1);
  };
  return { dir, pipeline, job, result };
}

async function problemsOf(config: string): Promise<string> {
  const dir = tmp("tg-runtime-config-");
  write(dir, { "terragucci.yml": config });
  try {
    resolveRepo(await loadConfig(join(dir, "terragucci.yml"), "check"));
    return "";
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    return [e.message, ...(e.problems ?? [])].join("\n");
  }
}

/** A job's text without the lines that end it when a variable that starts a machine reaches it. */
const unrefused = (job: string): string => job.replace(/chant_start=[\s\S]*?exit 9(?:\\n|\s)+fi/g, "");

describe("apply.runtime in the pipeline", () => {
  it("renders the same pipeline once identity.apply_trust stands alone", async () => {
    const [plain, confirmed] = [await rendered("github", FLY), await rendered("github", `identity: { apply_trust: separate }\n${FLY}`)];
    expect(confirmed.pipeline).toBe(plain.pipeline);
  });

  for (const forge of ["github", "gitlab", "forgejo"] as const) {
    it(`gives the machine's job no apply identity on ${forge}`, async () => {
      const { pipeline, job } = await rendered(forge, IDENTITY + FLY);
      expect(pipeline).not.toContain(APPLY);
      const decide = job("apply-wave-1");
      expect(decide).toContain(PLAN);
      expect(decide).toContain("--decide");
      expect(unrefused(decide)).not.toContain("FLY_API_TOKEN");
      expect(decide.includes("chant_start=")).toBe(forge === "gitlab");
      const share = job("apply-wave-1-share-1");
      expect(share).toContain("run wave --spec .chant/op-waves/tf-apply.spec.json --wave 1 --render-spec --on fly --profile prod --share 1");
      expect(share).not.toMatch(TAKES_IDENTITY);
      expect(share).toContain(forge === "gitlab" ? "CHANT_GIT_TOKEN: '$GITLAB_TOKEN'" : "CHANT_GIT_TOKEN: '${{ github.token }}'");
      if (forge !== "gitlab") expect(share).toContain("FLY_API_TOKEN: '${{ secrets.FLY_API_TOKEN }}'");
    });
  }

  it("starts a machine per environment, in its forge environment", async () => {
    const { pipeline, job } = await rendered("github", IDENTITY + ENVIRONMENTS + FLY);
    expect(pipeline).not.toContain(APPLY);
    // The waves go by environment: dev's is the first, prod's the second.
    for (const [name, wave] of [["dev", 1], ["prod", 2]] as const) {
      expect(job(`apply-wave-${wave}-${name}`)).toContain(`--on fly --profile prod --group ${name}`);
      expect(job(`apply-wave-${wave}-${name}`)).toContain(`environment:\n      name: ${name}`);
      expect(job(`apply-wave-${wave}-${name}`)).not.toMatch(TAKES_IDENTITY);
    }
  });

  it("takes the role that starts a build on aws, and names no git token", async () => {
    const start = "arn:aws:iam::111111111111:role/start-apply";
    const { pipeline, job } = await rendered("github", `${IDENTITY}apply:\n  runtime:\n    on: aws\n    role: ${start}\n`);
    expect(pipeline).not.toContain(APPLY);
    const share = job("apply-wave-1-share-1");
    expect(share).toContain(start);
    expect(share).toContain("id-token: write");
    expect(share).toContain("--on aws --share 1");
    expect(share).not.toContain("CHANT_GIT_TOKEN");
  });

  it("names a git token of the repo's own once", () => {
    expect(runtimeVariables({ on: "fly", secrets: ["CHANT_GIT_TOKEN", "FLY_API_TOKEN"] }, "github", undefined)).toEqual({ CHANT_GIT_TOKEN: "${{ secrets.CHANT_GIT_TOKEN }}", FLY_API_TOKEN: "${{ secrets.FLY_API_TOKEN }}" });
  });

  it("before a merge, names no token that writes and passes the one that reads", () => {
    expect(runtimeVariables({ on: "fly", secrets: ["FLY_API_TOKEN"] }, "github", undefined, true)).toEqual({ FLY_API_TOKEN: "${{ secrets.FLY_API_TOKEN }}" });
    expect(runtimeVariables({ on: "fly", secrets: ["CHANT_GIT_READ_TOKEN", "FLY_API_TOKEN"] }, "forgejo", undefined, true)).toEqual({ CHANT_GIT_READ_TOKEN: "${{ secrets.CHANT_GIT_READ_TOKEN }}", FLY_API_TOKEN: "${{ secrets.FLY_API_TOKEN }}" });
    expect(runtimeVariables({ on: "fly", secrets: ["CHANT_GIT_READ_TOKEN"] }, "gitlab", "PROJECT_TOKEN", true)).toEqual({});
  });

  it("commits the runtime with the waves, and keeps the profiles chant.config.ts holds", async () => {
    const { dir, result } = await rendered("github", IDENTITY + FLY, { profiles: { name: "fly", settings: FLY_PROFILE } });
    const spec = JSON.parse(readFileSync(join(dir, WAVES_SPEC), "utf-8")) as OpWavesSpec;
    expect(spec.waves.map((w) => w.runtime)).toEqual([{ name: "fly", profile: "prod" }]);
    const text = readFileSync(join(dir, CHANT_CONFIG), "utf-8");
    expect(text.startsWith(CHANT_CONFIG_MARKER)).toBe(true);
    expect(chantConfigObject(text)).toMatchObject({ lexicons: ["fly"], fly: FLY_PROFILE, terraform: { roots: { "envs/dev/net": {} } } });
    expect(result.notes.join("\n")).not.toContain("write the profile prod");
    expect(result.notes.join("\n")).toContain("@intentius/chant-lexicon-fly");
  });
});

describe("apply.runtime's refusals", () => {
  const cases: [string, string, string][] = [
    ["an unknown runtime", "apply:\n  runtime:\n    on: lambda\n", "apply.runtime.on must be one of fly, k8s, aws"],
    ["a role off aws", `apply:\n  runtime:\n    on: fly\n    role: ${APPLY}\n`, "drop role"],
    ["an issuer that is not Fly's", "apply:\n  runtime:\n    on: fly\n    issuer: https://example.com\n", "must be https://oidc.fly.io/<organization>"],
    ["an issuer on aws", "apply:\n  runtime:\n    on: aws\n    issuer: https://example.com\n", "presents no token"],
    ["a token that writes, on a machine that runs an open change", "forge: github\napply:\n  when: pull-request\n  runtime:\n    on: fly\n    secrets: [FLY_API_TOKEN, CHANT_GIT_TOKEN]\n", "apply.runtime.secrets: CHANT_GIT_TOKEN can write to the repository"],
    ["resume on GitHub", "forge: github\napply:\n  resume: 5\n  runtime:\n    on: fly\n", "leave apply.resume unset"],
    ["roles by root", `identity:\n  plan_role: ${PLAN}\n  apply_role: ${APPLY}\n  roles:\n    "prod/*":\n      plan_role: ${PLAN}\n      apply_role: ${APPLY}\napply:\n  runtime:\n    on: fly\n`, "give each a profile under apply.runtime.profile"],
    ["a start token every plan job reads", "pass:\n  secrets: [FLY_API_TOKEN]\napply:\n  runtime:\n    on: fly\n    secrets: [FLY_API_TOKEN]\n", "gives every plan job the token"],
  ];
  for (const [name, config, why] of cases) it(`refuses ${name}`, async () => expect(await problemsOf(config)).toContain(why));

  it("reads name, the earlier spelling of on, with a line that names the key", async () => {
    const dir = tmp("tg-runtime-earlier-");
    write(dir, { "terragucci.yml": FLY.replace("on: fly", "name: fly") });
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((l: unknown) => void lines.push(String(l)));
    vi.spyOn(console, "log").mockImplementation((l: unknown) => void lines.push(String(l)));
    expect(resolveRepo(await loadConfig(join(dir, "terragucci.yml"))).apply?.runtime).toEqual({ on: "fly", profile: "prod", secrets: ["FLY_API_TOKEN"] });
    await main(["config", "check", "--config", join(dir, "terragucci.yml")]);
    expect(lines.filter((l) => l.includes("apply.runtime.on"))).toHaveLength(1);
    expect(await problemsOf("apply:\n  runtime:\n    on: fly\n    name: fly\n")).toContain("apply.runtime");
  });

  it("refuses state migrations, at init and at config check", async () => {
    await expect(rendered("github", `${IDENTITY}${FLY}`).then(async ({ dir }) => {
      write(dir, { "migrations/001.yml": "moves: []\n" });
      await init(dir, { binary: "tofu", bucketCheck: false } as Parameters<typeof init>[1]);
    })).rejects.toThrow("a state migration runs in the wave's deciding job");
  });

  it("takes a machine per run as an ephemeral apply runner on a hosted runner", async () => {
    const ephemeral = "forge: github\nrunner:\n  apply:\n    require: ephemeral\n";
    expect(await problemsOf(ephemeral)).not.toBe("");
    expect(await problemsOf(`${ephemeral}apply:\n  runtime:\n    on: fly\n`)).toBe("");
  });

  it("stops stage tf-apply, which would apply in the job", async () => {
    const { work, log } = setup({ [CHANT_CONFIG]: chantConfigText(["a"], "tofu"), "terragucci.yml": "gate: never\napply:\n  runtime:\n    on: fly\n" });
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: unknown) => void lines.push(String(l)));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await applyWave(work, { wave: 1, layers: [["a"]], gate: "never" } as Parameters<typeof applyWave>[1])).toBe(1);
    expect(lines.join("\n")).toContain("--on fly");
    expect(existsSync(log) ? readFileSync(log, "utf-8") : "").not.toContain("applied a");
  });
});

describe("the machine's identity", () => {
  const ids = (dir: string) => configIdentities(join(dir, "terragucci.yml"), "terragucci.yml", { repo: "acme/infra" });
  const issuer = (config: string): string => config.replace("    profile: prod\n", "    profile: prod\n    issuer: https://oidc.fly.io/acme\n");

  it("prints each machine's subject on fly, as chant names the machine", async () => {
    const { dir } = await rendered("github", IDENTITY + ENVIRONMENTS + issuer(FLY), { profiles: { name: "fly", settings: FLY_PROFILE } });
    const c = await ids(dir);
    // The names chant gives the machines of the spec the jobs run, over the origin a GitHub job checks out.
    const spec = JSON.parse(readFileSync(join(dir, WAVES_SPEC), "utf-8")) as OpWavesSpec;
    const machines = opWaveMachines({ ...spec, waves: [{ ...spec.waves[0]!, jobs: [{ name: "dev", runs: ["envs/dev/net"] }] }, { ...spec.waves[1]!, jobs: [{ name: "prod", runs: ["envs/prod/net"] }] }] }, "https://github.com/acme/infra");
    expect(c.environments.map((e) => e.stages.apply!.token.subject)).toEqual(machines.map((m) => `acme:acme-apply:${m.machine}`));
    const apply = c.environments[1]!.stages.apply!;
    expect(apply.token.issuer).toBe("https://oidc.fly.io/acme");
    // dev and prod take one role here, and a role has one policy: it names both machines, and no job of the forge.
    expect(JSON.parse(apply.aws!.assume_role_policy).Statement).toEqual(machines.map((m) =>
      expect.objectContaining({
        Principal: { Federated: "arn:aws:iam::111111111111:oidc-provider/oidc.fly.io/acme" },
        Condition: { StringEquals: { "oidc.fly.io/acme:aud": "sts.amazonaws.com", "oidc.fly.io/acme:sub": `acme:acme-apply:${m.machine}` } },
      })));
    expect(describeIdentities(c)).toContain(`(wave 2 prod): sub acme:acme-apply:${machines[1]!.machine}`);
    // forge check compares the apply role's trust with the machine, and the plan role's with the forge's jobs.
    const jobs = forgeCheckContract(c, resolveRepo(await loadConfig(join(dir, "terragucci.yml")))).jobs;
    expect(jobs.filter((j) => j.identity === "apply").map((j) => [j.token.subject, j.aws?.roles])).toEqual(machines.map((m) => [`acme:acme-apply:${m.machine}`, [APPLY]]));
    expect(jobs.filter((j) => j.identity === "plan").every((j) => j.token.subject.startsWith("repo:acme/infra:"))).toBe(true);
    expect(runtimeRows(c)).toEqual([]);
  });

  it("writes the trust of the profile's role and service account with no identity block", async () => {
    const provider = "projects/1/locations/global/workloadIdentityPools/fly/providers/fly";
    const cloud = { aws: { roleArn: APPLY }, gcp: { provider, serviceAccount: "apply@acme.iam.gserviceaccount.com" } };
    const { dir } = await rendered("github", issuer(FLY), { profiles: { name: "fly", settings: { profiles: { prod: { ...FLY_PROFILE.profiles.prod, identity: cloud } } } } });
    const { apply, plan } = (await ids(dir)).environments[0]!.stages;
    const subject = apply!.token.subject;
    expect(subject).toMatch(/^acme:acme-apply:/);
    expect(apply!.aws).toMatchObject({ role: APPLY, audience: "sts.amazonaws.com", trusts: ["apply"] });
    expect(JSON.parse(apply!.aws!.assume_role_policy).Statement[0].Condition.StringEquals["oidc.fly.io/acme:sub"]).toBe(subject);
    expect(apply!.gcp).toMatchObject({ service_account: cloud.gcp.serviceAccount, workload_identity_provider: provider, trusts: ["apply"] });
    expect(apply!.gcp!.attribute_condition).toContain(subject);
    // The plan jobs still have none: nothing names an identity for them.
    expect([plan!.aws, plan!.gcp]).toEqual([null, null]);
  });

  it.each([["github", "terragucci-apply"], ["gitlab", "terragucci-apply"], ["forgejo", null]] as const)("on %s, names the environment the start secret belongs to", async (forge, environment) => {
    const { dir, result } = await rendered(forge, issuer(FLY), { profiles: { name: "fly", settings: FLY_PROFILE } });
    const { apply, plan } = (await ids(dir)).environments[0]!.stages;
    expect([apply!.forge_environment, plan!.forge_environment]).toEqual([environment, null]);
    const notes = result.notes.join("\n");
    expect(notes.includes("terragucci-apply or an environment's own")).toBe(environment !== null);
    expect(notes.includes("the applying jobs use the project token")).toBe(forge === "gitlab");
  });

  it("before a merge, prints the plan role for each wave's plan job and the apply role for the machine", async () => {
    const { dir } = await rendered("github", IDENTITY + issuer(FLY).replace("apply:\n", "apply:\n  when: pull-request\n"), { profiles: { name: "fly", settings: FLY_PROFILE } });
    const { decide, apply } = (await ids(dir)).environments[0]!.stages;
    expect(decide!.token.subject).toBe("repo:acme/infra:ref:refs/heads/main");
    expect(decide!.aws).toMatchObject({ role: PLAN, trusts: ["plan", "replan", "decide", "confirm"] });
    expect(apply!.token.subject).toMatch(/^acme:acme-apply:/);
    expect(apply!.aws).toMatchObject({ role: APPLY, trusts: ["apply"] });
    expect(apply!.aws!.assume_role_policy).not.toContain("repo:acme/infra");
  });

  it("names every machine a profile keeps, since any of them may take the job", async () => {
    const { dir } = await rendered("github", IDENTITY + issuer(FLY), { profiles: { name: "fly", settings: FLY_PROFILE } });
    const settings = resolveRepo(await loadConfig(join(dir, "terragucci.yml")));
    const c = identities(settings, ["envs/dev/net", "envs/prod/net"], { file: "terragucci.yml", repo: "acme/infra", repoDir: dir, kept: () => ["keep-1", "keep-2"] });
    const apply = c.environments[0]!.stages.apply!;
    expect(apply.runtime!.machines.map((m) => m.subject)).toEqual(["acme:acme-apply:keep-1", "acme:acme-apply:keep-2"]);
    expect(JSON.parse(apply.aws!.assume_role_policy).Statement).toHaveLength(2);
  });

  it("accepts every share's machine in one trust policy", async () => {
    const { dir } = await rendered("github", `${IDENTITY}waves:\n  jobs: 2\n${issuer(FLY)}`, { profiles: { name: "fly", settings: FLY_PROFILE } });
    const apply = (await ids(dir)).environments[0]!.stages.apply!;
    expect(apply.runtime!.machines.map((m) => m.share)).toEqual([1, 2]);
    expect(JSON.parse(apply.aws!.assume_role_policy).Statement).toHaveLength(2);
  });

  it("names a GitLab job's machine after the URL GitLab clones", async () => {
    const { dir } = await rendered("gitlab", IDENTITY + issuer(FLY), { profiles: { name: "fly", settings: FLY_PROFILE } });
    const spec = JSON.parse(readFileSync(join(dir, WAVES_SPEC), "utf-8")) as OpWavesSpec;
    const [m] = opWaveMachines(spec, "https://gitlab.com/acme/infra.git");
    const c = await ids(dir);
    expect(c.environments[0]!.stages.apply!.token).toMatchObject({ subject: `acme:acme-apply:${m!.machine}`, placeholders: [] });
    // One name with and without .git, and the text says to read the subject again after an upgrade.
    expect(opWaveMachines(spec, "https://gitlab.com/acme/infra")[0]!.machine).toBe(m!.machine);
    expect(describeIdentities(c)).toContain("after an upgrade of terragucci, compare these subjects with the role's trust");
  });

  it("says a subject it cannot settle is not compared, and calls it no mismatch", async () => {
    const { dir } = await rendered("github", IDENTITY + FLY, { profiles: { name: "fly", settings: FLY_PROFILE } });
    const c = await ids(dir);
    expect(c.environments[0]!.stages.apply!.token.placeholders).toEqual(["org"]);
    expect(forgeCheckContract(c, resolveRepo(await loadConfig(join(dir, "terragucci.yml")))).jobs.filter((j) => j.identity === "apply").every((j) => j.aws === undefined)).toBe(true);
    expect(runtimeRows(c)).toEqual([expect.objectContaining({ where: "aws", subject: APPLY, status: "unknown", found: expect.stringContaining("apply.runtime.issuer") })]);
  });

  it("prints the pod's service account on k8s", async () => {
    const { dir } = await rendered("github", `${IDENTITY}apply:\n  runtime:\n    on: k8s\n    profile: prod\n    issuer: https://oidc.eks.us-east-1.amazonaws.com/id/ABC\n`, { profiles: { name: "k8s", settings: { profiles: { prod: { context: "prod", run: { namespace: "infra", serviceAccount: "apply", image: "tg:1" } } } } } });
    expect((await ids(dir)).environments[0]!.stages.apply!.token).toMatchObject({ issuer: "https://oidc.eks.us-east-1.amazonaws.com/id/ABC", subject: "system:serviceaccount:infra:apply", placeholders: [] });
  });

  it("names the CodeBuild project's service role on aws, and the role the forge job starts it with", async () => {
    const start = "arn:aws:iam::111111111111:role/start-apply";
    const { dir } = await rendered("github", `${IDENTITY}apply:\n  runtime:\n    on: aws\n    profile: prod\n    role: ${start}\n`, { profiles: { name: "aws", settings: { profiles: { prod: { project: "infra-apply", region: "us-east-1" } } } } });
    const c = await ids(dir);
    const apply = c.environments[0]!.stages.apply!;
    expect(apply.runtime).toMatchObject({ name: "aws", project: "infra-apply" });
    expect(apply.token.subject).toBe("repo:acme/infra:environment:terragucci-apply");
    // The rendered job that starts the build runs in the environment its role's trust names.
    const workflow = parseYAML(readFileSync(join(dir, ".github/workflows/terragucci.yml"), "utf-8").split("\n").filter((l) => !l.startsWith("#")).join("\n")) as { jobs: Record<string, { environment?: unknown }> };
    const starts = Object.entries(workflow.jobs).filter(([, j]) => JSON.stringify(j).includes(start));
    expect(starts.length).toBeGreaterThan(0);
    for (const [name, job] of starts) expect(job.environment, name).toEqual({ name: "terragucci-apply" });
    expect(apply.aws).toMatchObject({ role: start });
    expect(describeIdentities(c)).toContain("service role of CodeBuild project infra-apply");
    // The service role's own policy, in the text and the JSON.
    const policy = '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"codebuild.amazonaws.com"},"Action":"sts:AssumeRole"}]}';
    expect(apply.runtime!.service_role_policy).toBe(policy);
    expect(describeIdentities(c)).toContain(policy);
    expect(runtimeRows(c)).toEqual([expect.objectContaining({ subject: "CodeBuild project infra-apply", status: "unknown" })]);
  });
});

describe("apply.runtime.environments: prod on a machine, dev on the forge's runner", () => {
  const role = (env: string, stage: "plan" | "apply") => `arn:aws:iam::111111111111:role/${env}-${stage}`;
  const own = (env: string) => `  ${env}:\n    roots: ["envs/${env}/*"]\n    oidc: { plan_role: "${role(env, "plan")}", apply_role: "${role(env, "apply")}" }\n`;
  const SPLIT = `${IDENTITY}environments:\n${own("dev")}${own("prod")}`;
  const PROD = "apply:\n  when: merge\n  runtime:\n    on: fly\n    environments: [prod]\n    profile: prod\n    issuer: https://oidc.fly.io/acme\n    secrets: [FLY_API_TOKEN]\n";
  const profiles = { name: "fly", settings: { profiles: { prod: { ...FLY_PROFILE.profiles.prod, identity: { aws: { roleArn: role("prod", "apply") } } } } } };
  const jobsIn = (dir: string, path: string, forge: Forge): Record<string, string> => {
    const doc = parseYAML(readFileSync(join(dir, path), "utf-8").split("\n").filter((l) => !l.startsWith("#")).join("\n")) as Record<string, unknown>;
    return Object.fromEntries(Object.entries((forge === "gitlab" ? doc : doc.jobs) as Record<string, unknown>).map(([n, j]) => [n, JSON.stringify(j)]));
  };

  for (const forge of ["github", "gitlab", "forgejo"] as const) {
    it(`on ${forge}, a merge gives dev's job its apply identity and prod's job what starts a machine`, async () => {
      const { dir, job, pipeline, result } = await rendered(forge, SPLIT + PROD, { profiles });
      const dev = job("apply-wave-1-dev");
      expect(dev).toContain(role("dev", "apply"));
      expect(unrefused(dev)).not.toMatch(/--on fly|FLY_API_TOKEN/);
      const prod = job("apply-wave-2-prod");
      expect(prod).toContain("--on fly --profile prod --group prod");
      expect(prod).not.toMatch(TAKES_IDENTITY);
      if (forge !== "gitlab") {
        expect(prod).toContain("secrets.FLY_API_TOKEN");
        expect(pipeline.split("secrets.FLY_API_TOKEN")).toHaveLength(2);
      }
      // No job of the forge names prod's apply role, and the jobs that decide hold the plan identities.
      for (const f of result.files.filter((x) => /\.ya?ml$/.test(x.path))) expect(f.content ?? "", f.path).not.toContain(role("prod", "apply"));
      for (const wave of [1, 2]) expect(job(`apply-wave-${wave}`)).not.toMatch(/role\/\w*-?apply/);
      const spec = JSON.parse(readFileSync(join(dir, WAVES_SPEC), "utf-8")) as OpWavesSpec;
      expect(spec.waves.map((w) => w.runtime)).toEqual([undefined, { name: "fly", profile: "prod" }]);
    });

    it(`on ${forge}, a release promotes dev in one job and prod on a machine`, async () => {
      const { dir } = await rendered(forge, `${SPLIT}promotion: [dev, prod]\n${PROD.replace("when: merge", "when: release")}`, { profiles });
      const jobs = jobsIn(dir, RELEASE_PATHS[forge].promote, forge);
      expect(jobs["promote-dev"]).toContain(role("dev", "apply"));
      expect(Object.keys(jobs).filter((n) => n.startsWith("promote-dev-wave"))).toEqual([]);
      const share = jobs["promote-prod-wave-1-wave-1-share-1"]!;
      expect(share).toContain("--on fly --profile prod");
      expect(share).not.toContain("arn:aws");
      for (const [name, text] of Object.entries(jobs)) {
        expect(text, name).not.toContain(role("prod", "apply"));
        if (!name.startsWith("promote-prod-wave-1-wave-1-share")) expect(unrefused(text), name).not.toContain("FLY_API_TOKEN");
      }
      expect(committedPipeline(dir)!.stages.map((s) => s.waves.map((w) => w.runtime?.name))).toEqual([[undefined], ["fly"]]);
    });

    it(`on ${forge}, config identities and forge check name a machine for prod alone`, async () => {
      const { dir } = await rendered(forge, SPLIT + PROD, { profiles });
      const c = await configIdentities(join(dir, "terragucci.yml"), "terragucci.yml", { repo: "acme/infra", ...(forge === "forgejo" ? { ownerId: "3", repoId: "17" } : {}) });
      const [dev, prod] = ["dev", "prod"].map((n) => c.environments.find((e) => e.name === n)!.stages);
      expect(dev!.apply!.runtime).toBeUndefined();
      expect(dev!.apply!.aws!.role).toBe(role("dev", "apply"));
      expect(dev!.apply!.token.issuer).not.toContain("fly.io");
      expect(prod!.apply!.runtime!.machines).toHaveLength(1);
      expect(prod!.apply!.token.subject).toMatch(/^acme:acme-apply:/);
      const jobs = forgeCheckContract(c, resolveRepo(await loadConfig(join(dir, "terragucci.yml")))).jobs.filter((j) => j.identity === "apply" && j.aws);
      for (const j of jobs) expect(j.token.subject.startsWith("acme:acme-apply:"), j.aws!.roles.join()).toBe(j.aws!.roles.includes(role("prod", "apply")));
      expect(new Set(jobs.flatMap((j) => j.aws!.roles))).toEqual(new Set([role("dev", "apply"), role("prod", "apply")]));
    });
  }

  it("config check warns about prod's apply identity alone", async () => {
    const { result } = await rendered("github", SPLIT + PROD, { profiles });
    const unread = result.notes.filter((n) => n.includes("no job takes"));
    expect(unread).toHaveLength(1);
    expect(unread[0]).toContain("environments.prod.identity.apply.aws is set");
    expect(unread[0]).not.toContain("dev");
  });

  it("refuses a list that is empty, that matches no environment, or beside an apply before merge", async () => {
    const problems = (environments: string, more = "") => problemsOf(`${SPLIT}apply:\n${more}  runtime:\n    on: fly\n    environments: ${environments}\n    profile: prod\n`);
    expect(await problems("[]")).toContain("apply.runtime.environments must list the environments");
    expect(await problems("prod")).toContain("apply.runtime.environments must list the environments");
    expect(await problems("[prod, prod]")).toContain("names an environment twice");
    expect(await problems("[prod, 'qa-*']")).toContain("apply.runtime.environments: qa-* matches none of environments (dev, prod)");
    expect(await problems("[prod]", "  when: pull-request\n")).toContain("apply.runtime.environments: apply.when: pull-request applies every root in one job per wave");
    expect(await problems("['pr*']")).toBe("");
  });

  it("asks for the profiles of the environments it covers", async () => {
    const problems = (environments: string, profile: string) => problemsOf(`${SPLIT}apply:\n  runtime:\n    on: fly\n    environments: ${environments}\n    profile: ${profile}\n`);
    expect(await problems("[prod]", "{ prod: one }")).toBe("");
    expect(await problems("[prod]", "{ dev: one, prod: two }")).toContain("names dev, which config.apply.runtime.environments leaves on the forge's runner");
    expect(await problems("[dev, prod]", "one")).toContain("map each environment to a profile");
  });

  it("needs runners of its own for require: ephemeral while a wave applies on the forge's runner", async () => {
    const runner = "forge: github\nrunner:\n  apply:\n    require: ephemeral\n";
    expect(await problemsOf(runner + SPLIT + PROD)).toContain("needs runners of your own");
    expect(await problemsOf(runner + SPLIT + PROD.replace("    environments: [prod]\n    profile: prod\n", "    profile: { dev: a, prod: b }\n"))).toBe("");
  });

  it("refuses a wave with roots of both kinds, naming the wave and the roots, at init and config check", async () => {
    // With one environment the waves go by dependency alone, so a root in none shares prod's.
    const config = `${IDENTITY}environments:\n${own("prod")}${PROD}`;
    const why = "wave 1 has roots that apply on a machine (envs/prod/net) and roots that apply on the forge's runner (envs/dev/net)";
    await expect(rendered("github", config)).rejects.toThrow(why);
    const { dir } = await rendered("github", SPLIT + PROD, { profiles });
    write(dir, { "terragucci.yml": `forge: github\n${config}` });
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((l: unknown) => void lines.push(String(l)));
    vi.spyOn(console, "log").mockImplementation((l: unknown) => void lines.push(String(l)));
    const was = process.cwd();
    process.chdir(dir);
    try {
      expect(await main(["config", "check"])).not.toBe(0);
    } finally {
      process.chdir(was);
    }
    expect(lines.join("\n")).toContain(why);
  });
});

describe("a wave on a machine, end to end on chant's fake host", () => {
  const TSX = resolve(import.meta.dirname, "../../../node_modules/.bin/tsx");
  const CLI = resolve(import.meta.dirname, "../src/cli.ts");
  const was = process.cwd();
  afterEach(() => process.chdir(was));

  /** A host whose machines are bash processes, each with a home of its own; `scripts` keeps what each was told to run. */
  function processHost(root: string, scripts: string[]): RunMachineHost {
    const machines = new Map<string, { m: RunMachine; exit: Promise<RunMachineExit>; out: string[]; child: ReturnType<typeof spawn> }>();
    return {
      async start(s) {
        scripts.push(s.command.join(" "));
        const child = spawn(s.command[0]!, s.command.slice(1), {
          env: { PATH: process.env.PATH!, PLANS: process.env.PLANS!, LOG: process.env.LOG!, HOME: mkdtempSync(join(root, "home-")), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "m", GIT_AUTHOR_EMAIL: "m@example.com", GIT_COMMITTER_NAME: "m", GIT_COMMITTER_EMAIL: "m@example.com", ...s.env, ...s.secretEnv },
        });
        const out: string[] = [];
        child.stdout!.on("data", (d) => void out.push(String(d)));
        child.stderr!.on("data", (d) => void out.push(String(d)));
        const exit = new Promise<RunMachineExit>((done) => child.on("close", (code) => done({ kind: "exited", exitCode: code ?? 1 })));
        const m: RunMachine = { id: `m-${machines.size}`, run: s.run };
        machines.set(m.id, { m, exit, out, child });
        return m;
      },
      list: async () => [...machines.values()].map(({ m }) => m),
      wait: ({ id }) => machines.get(id)!.exit,
      output: async ({ id }, { write: put }) => {
        const { exit, out } = machines.get(id)!;
        await exit;
        put(out.join(""));
      },
      stop: async ({ id }) => void machines.get(id)?.child.kill("SIGTERM"),
      remove: async ({ id }) => void machines.delete(id),
    };
  }

  it("runs terragucci's own line on the machine, which applies the decided plan", async () => {
    const runtime = { name: "fly" };
    const shape = wavesSpecText(wavesStepSpec({ waves: [["a"]], gate: "never", approval: "ledger", call: waveCallArgv, migrations: false, runtime }));
    const s = setup({ [CHANT_CONFIG]: chantConfigText(["a"], "tofu"), [WAVES_SPEC]: shape, "terragucci.yml": "binary: tofu\ngate: never\napply:\n  runtime:\n    on: fly\n" });
    writeFileSync(s.bin, STEP_FAKE);
    const bin = join(dirname(s.bin), "machine-bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "terragucci"), `#!/usr/bin/env bash\nexec '${TSX}' '${CLI}' "$@"\n`);
    chmodSync(join(bin, "terragucci"), 0o755);
    vi.stubEnv("PATH", `${bin}:${dirname(s.bin)}:${process.env.PATH}`);
    vi.stubEnv("CHANT_WAVES_SPEC_COMMAND", '["terragucci","waves-spec"]');
    vi.stubEnv("CHANT_WAVES_SPEC_RUNS", "head");
    write(s.work, { "a/main.tf": "# a\n" });
    git(s.work, "add", "a/main.tf");
    git(s.work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "change");
    git(s.work, "push", "-q", "origin", "main");
    git(s.work, "config", "user.name", "t");
    git(s.work, "config", "user.email", "t@t");
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: unknown) => void lines.push(String(l)));
    vi.spyOn(console, "error").mockImplementation((l: unknown) => void lines.push(String(l)));
    process.chdir(s.work);
    // The committed spec's runtime is in the one the jobs render at base.
    const spec = (await wavesSpecAt(s.work, { at: "HEAD^1", env: {} }))!;
    expect(spec.waves[0]!.runtime).toEqual(runtime);
    const line = ["--spec", WAVES_SPEC, "--wave", "1", "--base", "HEAD^1", "--render-spec"];
    expect(await runWave(s.work, [...line, "--decide"], { env: { ...process.env } }), lines.join("\n")).toBe(0);
    expect(existsSync(s.log) ? readFileSync(s.log, "utf-8") : "").not.toContain("applied a");

    const scripts: string[] = [];
    const provider = createMachinePerRunRuntime({ name: "fly", cwd: s.work, config: {} as never, env: {}, resolve: () => ({ host: processHost(dirname(s.bin), scripts) }), stderr: (c) => void lines.push(c) });
    const result = await runOpWave({ spec, specFile: WAVES_SPEC, wave: 1, base: "HEAD^1", cwd: s.work, share: 1, log: (l) => void lines.push(l), host: { provider, bin: "terragucci", args: ["--render-spec"], env: { CHANT_WAVES_SPEC_COMMAND: '["terragucci","waves-spec"]', CHANT_WAVES_SPEC_RUNS: "head" } } });
    expect(result, lines.join("\n")).toMatchObject({ exitCode: 0, applied: ["a"], failed: [], moved: [] });
    expect(readFileSync(s.log, "utf-8")).toContain("applied a");
    expect(scripts.join("\n")).toContain("terragucci run wave");
    expect(scripts.join("\n")).not.toContain("--on");
    // The machine first held the decision against the record terragucci's deciding job left on chant/lifecycle, and applied after it.
    const said = lines.join("\n");
    expect(said).toMatch(/the decision for \S+ is the one recorded for/);
    expect(said.split("applied a").length).toBeLessThanOrEqual(2);
  }, 180_000);

  it.each([
    ["a wave's line", ["--spec", WAVES_SPEC, "--wave", "1", "--render-spec", "--share", "1"]],
    ["a promote's line", ["--spec", WAVES_SPEC, "--wave", "1", "--share", "1", "--promotion", "promotion.json"]],
  ])("leaves the machine's check of its decision to chant for %s", async (_name, argv) => {
    expect(MACHINE_CHECK_ENV).toBe(HOSTED_CHECK_ENV);
    const dir = tmp("tg-runtime-checked-");
    for (const code of [0, 3, 4]) {
      const seen: unknown[] = [];
      const env = { ...process.env, [HOSTED_CHECK_ENV]: `run-1:${"a".repeat(40)}` };
      expect(await runWave(dir, argv, { env, chant: async (given, hook) => (seen.push(given, hook), code) })).toBe(code);
      expect(seen).toEqual([argv, undefined]);
    }
    expect(existsSync(join(dir, "terragucci-report"))).toBe(false);
  });
});

describe("a promote's waves on a machine", () => {
  const role = (env: string, stage: string) => `arn:aws:iam::${env === "dev" ? "333333333333" : "222222222222"}:role/${stage}-${env}`;
  const own = (env: string) => `  ${env}:\n    roots: ["envs/${env}/*"]\n    oidc: { plan_role: "${role(env, "plan")}", apply_role: "${role(env, "apply")}" }\n`;
  const RELEASED = `${IDENTITY}environments:\n${own("dev")}${own("prod")}promotion: [dev, prod]\n`;
  const PROFILES = "apply:\n  runtime:\n    on: fly\n    profile: { dev: machine-dev, prod: machine-prod }\n    secrets: [FLY_API_TOKEN]\n";
  const jobsOf = (dir: string, forge: Forge): Record<string, string> => {
    const doc = parseYAML(readFileSync(join(dir, RELEASE_PATHS[forge].promote), "utf-8")) as Record<string, unknown>;
    return Object.fromEntries(Object.entries((forge === "gitlab" ? doc : doc.jobs) as Record<string, unknown>).map(([n, j]) => [n, JSON.stringify(j)]));
  };
  const holds = (job: string) => [...new Set([...unrefused(job).matchAll(/role\/[a-z-]+|FLY_API_TOKEN|CHANT_GIT_TOKEN/g)].map(String))].sort();

  it.each(["github", "gitlab", "forgejo"] as const)("decides with the environment's plan identity and starts the machine with its own profile on %s", async (forge) => {
    const { dir } = await rendered(forge, RELEASED + PROFILES);
    const jobs = jobsOf(dir, forge);
    for (const env of ["dev", "prod"]) {
      const chain = [`promote-${env}`, `promote-${env}-wave-1-wave-1-decide`, `promote-${env}-wave-1-wave-1-share-1`, `promote-${env}-finish`];
      expect(Object.keys(jobs)).toEqual(expect.arrayContaining(chain));
      const [decide, plan, share, finish] = chain.map((n) => jobs[n]!) as [string, string, string, string];
      expect(decide).toContain("--checkout-release --decide");
      expect(holds(decide)).toEqual([`role/plan-${env}`]);
      expect(holds(plan)).toEqual([`role/plan-${env}`]);
      expect(share).toContain(`--on fly --profile machine-${env} --share 1 --promotion`);
      expect(holds(share)).toEqual(forge === "gitlab" ? ["CHANT_GIT_TOKEN"] : ["CHANT_GIT_TOKEN", "FLY_API_TOKEN"]);
      expect(share).not.toMatch(/"id-token"|"id_tokens"/);
      expect(finish).toContain(`components promote --to ${env} --finish`);
      expect(holds(finish)).toEqual([]);
    }
    expect(Object.values(jobs).join("\n")).not.toContain(":role/apply");
    const spec = committedPipeline(dir)!;
    expect(spec.stages.map((s) => s.waves.map((w) => w.runtime))).toEqual([[{ name: "fly", profile: "machine-dev" }], [{ name: "fly", profile: "machine-prod" }]]);
    // The components file names the job that applies each root, as the workflow does.
    const components = readFileSync(join(dir, "terragucci.components.json"), "utf-8");
    expect(components).toContain("promote-prod-wave-1-wave-1-share-1");
  });

  it("takes synth, which the machine runs with bash on the release's commit", async () => {
    const { dir } = await rendered("github", `${RELEASED}synth: node write.mjs\n${PROFILES}`);
    expect(jobsOf(dir, "github")["promote-prod"]).toContain("--after-checkout 'node write.mjs' --after-checkout-shell bash --decide");
  });

  it("gives GitLab's rechecks a schedule of their own, which drift sits out", async () => {
    const { dir, result, pipeline } = await rendered("gitlab", `${RELEASED}${PROFILES}drift: "0 6 * * *"\nrecheck: { schedule: "*/15 * * * *" }\n`);
    expect(jobsOf(dir, "gitlab")["recheck-prod"]).toContain('$TERRAGUCCI_SCHEDULE == \\"recheck\\"');
    expect(result.notes.join("\n")).toContain("the cron */15 * * * * and the variable TERRAGUCCI_SCHEDULE set to recheck");
    expect(pipeline + readFileSync(join(dir, CHANT_DRIFT_PATHS.gitlab), "utf-8")).toContain('$TERRAGUCCI_SCHEDULE != "recheck"');
  });

  it("names each environment's profile on a merge's jobs too", async () => {
    const { job, pipeline } = await rendered("github", `${RELEASED}${PROFILES.replace("apply:\n", "apply:\n  when: merge\n")}`);
    for (const [env, wave] of [["dev", 1], ["prod", 2]] as const) expect(job(`apply-wave-${wave}-${env}`)).toContain(`--on fly --profile machine-${env} --group ${env}`);
    expect(pipeline).not.toContain(":role/apply");
  });

  it("needs a profile for each environment with an identity of its own, and never shares one between two", async () => {
    const problems = (profile: string) => problemsOf(`${RELEASED}apply:\n  runtime:\n    on: fly\n${profile}`);
    expect(await problems("    profile: one\n")).toContain("map each environment to a profile");
    expect(await problems("    profile: { dev: one, prod: one }\n")).toContain("their identities differ");
    expect(await problems("    profile: { dev: one }\n")).toContain("names no profile for environments.prod");
    expect(await problems("    profile: { dev: one, prod: two, qa: three }\n")).toContain("names qa, which is not one of environments");
    expect(await problems("    profile: {}\n")).toContain("map each environment to one");
    expect(await problems("    profile: { dev: one, prod: two }\n")).toBe("");
  });

  it("prints the machines of each environment's promote, and the environment the deciding jobs run in", async () => {
    const settings = { profiles: Object.fromEntries(["dev", "prod"].map((e) => [`machine-${e}`, { app: `acme-${e}`, region: "iad", image: "i", identity: { aws: { roleArn: role(e, "apply") } } }])) };
    const { dir } = await rendered("github", RELEASED + PROFILES.replace("    secrets", "    issuer: https://oidc.fly.io/acme\n    secrets"), { profiles: { name: "fly", settings } });
    const c = await configIdentities(join(dir, "terragucci.yml"), "terragucci.yml", { repo: "acme/infra" });
    const spec = committedPipeline(dir)!;
    for (const [i, env] of ["dev", "prod"].entries()) {
      const { apply, decide } = c.environments[i]!.stages;
      const [m] = opWaveMachines(stageRunSpec(spec, env), "https://github.com/acme/infra");
      expect(apply!.token.subject).toBe(`acme:acme-${env}:${m!.machine}`);
      expect(apply!.runtime).toMatchObject({ profile: `machine-${env}` });
      expect(apply!.aws!.role).toBe(role(env, "apply"));
      expect(decide!.token.subject).toBe(`repo:acme/infra:environment:${env}`);
    }
  });

  const committed = async () => {
    const r = await rendered("github", RELEASED + PROFILES);
    git(r.dir, "add", ".");
    git(r.dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "infra");
    const head = git(r.dir, "rev-parse", "HEAD").trim();
    return { ...r, head };
  };

  it("runs a wave of the promotion file with the stage's waves at its base, and reports how the machine's run ended", async () => {
    const { dir, head } = await committed();
    write(dir, { "promotion.json": JSON.stringify({ version: 1, pipeline: "tf-apply", stage: "prod", base: head, release: { digest: "sha256:1", commit: head }, waves: [{ wave: 1, name: "wave-1" }], checkout: { move: true } }) });
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: unknown) => void lines.push(String(l)));
    const argv = ["--spec", ".chant/op-waves/tf-apply-prod.spec.json", "--wave", "1", "--on", "fly", "--share", "1", "--promotion", "promotion.json"];
    const code = await runWave(dir, argv, {
      env: { PATH: process.env.PATH },
      chant: async (given, hook) => {
        expect(given).toEqual(argv);
        await hook!.onEnd!({ spec: stageRunSpec(committedPipeline(dir)!, "prod"), wave: 1, job: "share", share: 1, result: { exitCode: 1, applied: ["envs/prod/net"], failed: ["envs/prod/db"], moved: [], hooks: [], targets: { "envs/prod/db": { startedAt: "2026-01-01T00:00:00Z", durationMs: 1, error: "Error: denied" } }, hosted: { runtime: "fly", runId: "run-1", state: "failed" } } as never });
        return 1;
      },
    });
    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("the wave ran on fly as run-1 (failed)");
    const report = JSON.parse(readFileSync(join(dir, "terragucci-report/report.json"), "utf-8")) as { roots: unknown[]; waves: { roots: string[]; state: string; outcomes: unknown[] }[] };
    expect(report.roots).toEqual([]);
    expect(report.waves[0]).toMatchObject({ state: "failed", outcomes: [{ root: "envs/prod/db", outcome: "failed", error: "Error: denied" }, { root: "envs/prod/net", outcome: "applied" }] });
  });

  it("refuses a promote that would apply here, since this process holds no apply identity", async () => {
    const { dir, head } = await committed();
    const pipeline = { base: head, spec: committedPipeline(dir)! };
    await expect(runRelease(dir, ["components", "promote", "--to", "prod", "--release", "1.0.0"], pipeline)).rejects.toThrow("prod's waves apply on machines the terragucci-promote workflow starts");
    await expect(runRelease(dir, ["components", "rollback", "prod", "--to", "1.0.0"], pipeline)).rejects.toThrow("start it with prod and 1.0.0");
  });
});

it.each([
  ["the roots come from a command", { "terragrunt.hcl": "", "live/a/terragrunt.hcl": "include \"root\" {\n  path = find_in_parent_folders()\n}\n", "terragucci.yml": "forge: github\napply:\n  runtime:\n    on: fly\n" }, "which are plain roots"],
  ["synth writes the roots of a merge", { "a/main.tf": "terraform {}\n", "terragucci.yml": "forge: github\nsynth: node write.mjs\napply:\n  runtime:\n    on: fly\n" }, "set apply.when to release"],
  ["the repo has state migrations", { "a/main.tf": "terraform {}\n", "migrations/001.yml": "moves: []\n", "terragucci.yml": "forge: github\napply:\n  runtime:\n    on: fly\n" }, "a state migration runs in the wave's deciding job"],
])("config check refuses it where %s", async (_name, files, why) => {
  const dir = tmp("tg-runtime-check-");
  write(dir, files as unknown as Record<string, string>);
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
  expect(await main(["config", "check", "--config", join(dir, "terragucci.yml")])).not.toBe(0);
  expect(lines.join("\n")).toContain(why);
});
