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
import { configIdentities, describeIdentities, forgeCheckContract, runtimeRows } from "../src/identities";
import { init } from "../src/init";
import { runWave } from "../src/run-wave";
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

describe("apply.runtime in the pipeline", () => {
  for (const forge of ["github", "gitlab", "forgejo"] as const) {
    it(`gives the machine's job no apply identity on ${forge}`, async () => {
      const { pipeline, job } = await rendered(forge, IDENTITY + FLY);
      expect(pipeline).not.toContain(APPLY);
      const decide = job("apply-wave-1");
      expect(decide).toContain(PLAN);
      expect(decide).toContain("--decide");
      expect(decide).not.toContain("FLY_API_TOKEN");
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
    for (const name of ["dev", "prod"]) {
      expect(job(`apply-wave-1-${name}`)).toContain(`--on fly --profile prod --group ${name}`);
      expect(job(`apply-wave-1-${name}`)).toContain(`environment:\n      name: ${name}`);
      expect(job(`apply-wave-1-${name}`)).not.toMatch(TAKES_IDENTITY);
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
    ["an apply before the merge", "apply:\n  when: pull-request\n  runtime:\n    on: fly\n", "an open pull request applies in the forge's own jobs"],
    ["resume on GitHub", "forge: github\napply:\n  resume: 5\n  runtime:\n    on: fly\n", "leave apply.resume unset"],
    ["roles by root", `identity:\n  plan_role: ${PLAN}\n  apply_role: ${APPLY}\n  roles:\n    "prod/*":\n      plan_role: ${PLAN}\n      apply_role: ${APPLY}\napply:\n  runtime:\n    on: fly\n`, "one runtime profile"],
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
    const machines = opWaveMachines({ ...spec, waves: [{ ...spec.waves[0]!, jobs: [{ name: "dev", runs: ["envs/dev/net"] }, { name: "prod", runs: ["envs/prod/net"] }] }] }, "https://github.com/acme/infra");
    expect(c.environments.map((e) => e.stages.apply!.token.subject)).toEqual(machines.map((m) => `acme:acme-apply:${m.machine}`));
    const apply = c.environments[1]!.stages.apply!;
    expect(apply.token.issuer).toBe("https://oidc.fly.io/acme");
    expect(JSON.parse(apply.aws!.assume_role_policy).Statement).toEqual([
      expect.objectContaining({
        Principal: { Federated: "arn:aws:iam::111111111111:oidc-provider/oidc.fly.io/acme" },
        Condition: { StringEquals: { "oidc.fly.io/acme:aud": "sts.amazonaws.com", "oidc.fly.io/acme:sub": `acme:acme-apply:${machines[1]!.machine}` } },
      }),
    ]);
    expect(describeIdentities(c)).toContain(`(wave 1 prod): sub acme:acme-apply:${machines[1]!.machine}`);
    // forge check compares the apply role's trust with the machine, and the plan role's with the forge's jobs.
    const jobs = forgeCheckContract(c, resolveRepo(await loadConfig(join(dir, "terragucci.yml")))).jobs;
    expect(jobs.filter((j) => j.identity === "apply").map((j) => [j.token.subject, j.aws?.roles])).toEqual(machines.map((m) => [`acme:acme-apply:${m.machine}`, [APPLY]]));
    expect(jobs.filter((j) => j.identity === "plan").every((j) => j.token.subject.startsWith("repo:acme/infra:"))).toBe(true);
    expect(runtimeRows(c)).toEqual([]);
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
    expect(apply.token.subject).toBe("repo:acme/infra:ref:refs/heads/main");
    expect(apply.aws).toMatchObject({ role: start });
    expect(describeIdentities(c)).toContain("service role of CodeBuild project infra-apply");
    expect(runtimeRows(c)).toEqual([expect.objectContaining({ subject: "CodeBuild project infra-apply", status: "unknown" })]);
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
  }, 180_000);
});

it.each([
  ["the roots come from a command", { "terragrunt.hcl": "", "live/a/terragrunt.hcl": "include \"root\" {\n  path = find_in_parent_folders()\n}\n", "terragucci.yml": "forge: github\napply:\n  runtime:\n    on: fly\n" }, "apply.runtime takes plain roots"],
  ["the repo has state migrations", { "a/main.tf": "terraform {}\n", "migrations/001.yml": "moves: []\n", "terragucci.yml": "forge: github\napply:\n  runtime:\n    on: fly\n" }, "a state migration runs in the wave's deciding job"],
  ["a release applies", { "dev/main.tf": "terraform {}\n", "prod/main.tf": "terraform {}\n", "terragucci.yml": "forge: github\npromotion: [dev, prod]\nenvironments:\n  dev:\n    roots: [dev]\n  prod:\n    roots: [prod]\napply:\n  when: release\n  runtime:\n    on: fly\n" }, "apply.runtime"],
])("config check refuses it where %s", async (_name, files, why) => {
  const dir = tmp("tg-runtime-check-");
  write(dir, files as unknown as Record<string, string>);
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
  expect(await main(["config", "check", "--config", join(dir, "terragucci.yml")])).not.toBe(0);
  expect(lines.join("\n")).toContain(why);
});
