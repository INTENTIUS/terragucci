// runner.apply.require: ephemeral (#1154): an apply job refuses a runner that no trusted provisioner says it started for
// the job, before it takes any cloud credentials. The statement and its verification are chant's
// (@intentius/chant/runner-start), which tests them; these tests run the jobs terragucci renders.
import { execFile, execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { CHANT_EXIT } from "@intentius/chant/exit-codes";
import { signRunnerStart, type CiJobIdentity } from "@intentius/chant/runner-start";
import { parseYAML } from "@intentius/chant/yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requireRunnerStartInPromotes, STATEMENT_VOLUME } from "../src/check-runner";
import { ConfigError, validateConfig, type ForgeName } from "../src/config";
import { configSchemaProblems } from "../src/config-schema";
import { planApplyRunnerTip } from "../src/environment-tips";
import { init } from "../src/init";
import { RELEASE_PATHS } from "../src/render-release";
import { renderPipeline, type PipelineInput } from "../src/render";
import { git, tmp, write } from "./helpers";

const FORGES = ["github", "gitlab", "forgejo"] as const;
const REQUIRED = { default: ["self-hosted"], apply: { require: "ephemeral" as const, labels: ["self-hosted", "prod"] } };
const LINE = "cd / && terragucci check-runner";

const problems = (runner: unknown, forge?: ForgeName, more: Record<string, unknown> = {}): string => {
  const raw = { ...(forge ? { forge } : {}), runner, ...more };
  try {
    validateConfig(raw, "config");
    return "";
  } catch (e) {
    if (e instanceof ConfigError) return (e.problems ?? [e.message]).join("\n");
    throw e;
  }
};

describe("runner.apply.require in terragucci.yml", () => {
  it("takes ephemeral, with labels, a group, or the default runner", () => {
    for (const forge of FORGES) expect(problems(REQUIRED, forge)).toBe("");
    expect(problems({ apply: { require: "ephemeral", group: "deployers", labels: ["prod"] } }, "github")).toBe("");
    expect(problems({ default: "self-hosted", apply: { require: "ephemeral" } }, "github")).toBe("");
    for (const runner of [REQUIRED, { apply: { require: "ephemeral", group: "g" } }]) expect(configSchemaProblems({ runner })).toEqual([]);
  });

  it("refuses another value, another stage, an environment's own, and the forge's hosted runners", () => {
    expect(problems({ apply: { require: "always", labels: ["prod"] } })).toContain("runner.apply.require must be ephemeral");
    expect(problems({ plan: { require: "ephemeral", labels: ["ci"] } })).toContain("runner.plan");
    expect(problems({ apply: { require: "ephemeral", group: "g" } }, "gitlab")).toContain("runner groups are GitHub's");
    expect(problems({ apply: { require: "ephemeral", labels: "prod" } })).toContain("runner.apply.labels must be a list");
    expect(problems({ apply: { labels: ["prod"] } })).toContain("runner.apply must be a runner label");
    expect(problems({ apply: { require: "ephemeral" } }, "github")).toContain("needs runners of your own");
    expect(problems({ apply: { require: "ephemeral", labels: ["ubuntu-latest"] } }, "github")).toContain("needs runners of your own");
    expect(problems({ apply: { require: "ephemeral", labels: ["saas-linux-small-amd64"] } }, "gitlab")).toContain("needs runners of your own");
    expect(problems(REQUIRED, "github", { environments: { prod: { roots: ["prod/*"], runner: { apply: { require: "ephemeral", labels: ["prod"] } } } } })).toContain("runner.apply.require at the top level covers every environment");
    for (const runner of [{ apply: { require: "always" } }, { apply: { labels: ["prod"] } }, { plan: { require: "ephemeral" } }]) expect(configSchemaProblems({ runner }), JSON.stringify(runner)).not.toEqual([]);
  });

  it("quiets the shared-runner tip, since an apply refuses a runner a plan ran on", () => {
    const shared = { default: ["self-hosted"], apply: ["self-hosted"] };
    expect(planApplyRunnerTip({ runner: shared }, "github")).toBeDefined();
    expect(planApplyRunnerTip({ runner: { ...shared, apply: { require: "ephemeral", labels: ["self-hosted"] } } }, "github")).toBeUndefined();
  });
});

type Job = { steps?: { name?: string; run?: string; env?: Record<string, string> }[]; script?: string[]; container?: { image: string; volumes?: string[] }; "runs-on"?: unknown; tags?: unknown; variables?: Record<string, string> };
const jobsOf = (text: string): Record<string, Job> => {
  const doc = parseYAML(text.split("\n").filter((l) => !l.startsWith("#")).join("\n")) as Record<string, unknown>;
  return (doc.jobs ?? Object.fromEntries(Object.entries(doc).filter(([, v]) => v && typeof v === "object" && "script" in v))) as Record<string, Job>;
};
const checked = (job: Job): boolean => (job.steps ? job.steps[0]!.run === LINE && job.container!.volumes!.includes(STATEMENT_VOLUME) : job.script![0] === LINE);
const everyJob = (forge: ForgeName, extra: Partial<PipelineInput>): Record<string, Job> => {
  const out = renderPipeline({ forge, binary: "terraform", version: "1.13.1", image: "img:1", layers: [["network"], ["app", "cache"]], env: {}, oidc: { plan_role: "arn:aws:iam::111111111111:role/plan", apply_role: "arn:aws:iam::111111111111:role/apply" }, ...extra } as PipelineInput);
  const files = [{ path: "", content: out.content }, ...(out.extra ?? []).filter((f) => f.path.endsWith(".yml"))];
  return Object.assign({}, ...files.map((f) => Object.fromEntries(Object.entries(jobsOf(f.content)).map(([n, j]) => [`${f.path.replace(/.*terragucci-|\.yml$/g, "")}${f.path ? "/" : ""}${n}`, j]))));
};

describe("the rendered jobs", () => {
  it.each(FORGES)("%s: every job that applies checks its runner first, and no other job does", (forge) => {
    const jobs = everyJob(forge, { runner: REQUIRED, ephemeral: { sweep: 30 }, drift: "0 6 * * *", resume: 10, waveJobs: 2 });
    const with_ = Object.entries(jobs).filter(([, j]) => checked(j)).map(([n]) => n).sort();
    const own = forge === "gitlab" ? ["ephemeral", "ephemeral-sweep"] : ["action/action", "ephemeral", "ephemeral-down", "ephemeral/sweep", "resume/action"];
    // Forgejo: a job of its own takes the identity of each job that runs a copy's code.
    const taking = forge === "forgejo" ? ["ephemeral-down-identity", "ephemeral-identity", "ephemeral/sweep-identity"] : [];
    expect(with_).toEqual([...own, ...taking, "apply-wave-1", "apply-wave-2", "apply-wave-2-share-1", "apply-wave-2-share-2"].sort());
    // Every job that names the apply role is among them, and each runs where runner.apply says.
    for (const [name, job] of Object.entries(jobs)) {
      if (JSON.stringify(job).includes("role/apply")) expect(with_, name).toContain(name);
      if (with_.includes(name)) expect(job["runs-on"] ?? job.tags, name).toEqual(["self-hosted", "prod"]);
    }
  });

  it.each(FORGES)("%s: without the key the pipeline carries no check", (forge) => {
    const jobs = everyJob(forge, { runner: { default: ["self-hosted"], apply: ["self-hosted", "prod"] }, ephemeral: { sweep: 30 } });
    expect(JSON.stringify(jobs)).not.toMatch(/check-runner|run\/chant/);
  });

  it.each(FORGES)("%s: before a merge, every job that takes the apply role checks its runner", (forge) => {
    const jobs = everyJob(forge, { runner: REQUIRED, applyWhen: "pull-request", ...(forge === "gitlab" ? { comments: "*/5 * * * *", applyMergeTokenEnv: "MERGE_TOKEN" } : {}) });
    const applying = Object.entries(jobs).filter(([, j]) => JSON.stringify(j).includes("role/apply"));
    expect(applying.length).toBeGreaterThan(0);
    for (const [name, job] of applying) expect(checked(job), name).toBe(true);
  });

  it.each(FORGES)("%s: a release's promote and recheck jobs check theirs before the trade, and the cut, which holds no cloud role, does not", async (forge) => {
    const dir = tmp();
    const tf = 'terraform {\n  backend "s3" {\n    bucket = "b"\n    region = "us-east-1"\n  }\n}\n';
    write(dir, {
      "terragucci.yml": JSON.stringify({ forge, runner: REQUIRED, environments: { dev: { roots: ["envs/dev/**"], soak: { duration: "1h" } }, prod: { roots: ["envs/prod/**"] } }, promotion: ["dev", "prod"], recheck: { schedule: "*/15 * * * *" }, identity: { plan_role: "arn:aws:iam::111111111111:role/plan", apply_role: "arn:aws:iam::111111111111:role/apply" } }),
      "envs/dev/net/main.tf": tf,
      "envs/prod/net/main.tf": tf,
    });
    git(dir, "init", "-q", "-b", "main");
    await init(dir, { binary: "tofu" });
    const read = (path: string) => jobsOf(execFileSync("cat", [join(dir, path)], { encoding: "utf-8" }));
    const promotes = read(RELEASE_PATHS[forge].promote);
    expect(Object.keys(promotes)).toEqual(["promote-dev", "recheck-dev", "promote-prod", "recheck-prod"]);
    for (const job of Object.values(promotes)) {
      expect(checked(job)).toBe(true);
      expect(JSON.stringify(job.steps?.slice(1) ?? job.script!.slice(1))).toContain("OIDC trade failed");
    }
    expect(JSON.stringify(read(RELEASE_PATHS[forge].release))).not.toContain("check-runner");
  });

  it("a promote workflow it cannot put the check in is an error, never a workflow without it", () => {
    expect(() => requireRunnerStartInPromotes("jobs:\n  other:\n    steps:\n", "github")).toThrow("no promote job");
    expect(() => requireRunnerStartInPromotes("jobs:\n  promote-dev:\n    container: img\n", "github")).toThrow("steps");
  });
});

describe("a rendered apply job, run", () => {
  // The forge's OIDC endpoint and AWS STS: every request is a credential trade under way.
  const asked: string[] = [];
  let server: Server;
  let url = "";
  let bin = "";
  beforeAll(async () => {
    server = createServer((req, res) => {
      asked.push(req.url ?? "");
      if (req.url?.startsWith("/token")) return void res.end(JSON.stringify({ value: `h.${Buffer.from("{}").toString("base64url")}.s` }));
      res.statusCode = 403;
      res.end("no role here");
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    bin = tmp();
    const repo = join(import.meta.dirname, "../../..");
    writeFileSync(join(bin, "terragucci"), `#!/bin/sh\nexec "${join(repo, "node_modules/.bin/tsx")}" "${join(repo, "packages/terragucci/src/cli.ts")}" "$@"\n`);
    chmodSync(join(bin, "terragucci"), 0o755);
  });
  afterAll(() => new Promise((done) => server.close(done)));

  const provisioner = () => {
    const pair = generateKeyPairSync("ed25519");
    const raw = pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    const field = (b: Buffer): Buffer => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
    return { principal: "ci:acme/provisioner", key: pair.privateKey, publicKey: `ssh-ed25519 ${Buffer.concat([field(Buffer.from("ssh-ed25519")), field(raw)]).toString("base64")}` };
  };
  const trust = (...signers: { principal: string; publicKey: string }[]): string =>
    `${JSON.stringify({ schema: 1, roles: { runner: signers.map((s) => s.principal) }, runners: signers.map((s) => ({ principal: s.principal, class: "runner", key: s.publicKey })) })}\n`;

  /** The forge's copy of acme/infra: `first` in the commit before the push, `second` in the pushed one. */
  const forgeRepo = (first: string, second = first): { root: string; before: string; sha: string } => {
    const work = tmp();
    git(work, "init", "-q", "-b", "main");
    write(work, { ".chant/trust.json": first, a: "1" });
    git(work, "add", ".");
    git(work, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "one");
    const before = execFileSync("git", ["rev-parse", "HEAD"], { cwd: work, encoding: "utf-8" }).trim();
    write(work, { ".chant/trust.json": second, a: "2" });
    git(work, "add", ".");
    git(work, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "two");
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: work, encoding: "utf-8" }).trim();
    const root = tmp();
    execFileSync("git", ["clone", "-q", "--bare", work, join(root, "acme/infra.git")], { stdio: "ignore" });
    git(join(root, "acme/infra.git"), "config", "uploadpack.allowAnySHA1InWant", "true");
    return { root, before, sha };
  };

  /** Runs a job's own lines in order until one fails, as the forge's runner does: a step (or a GitLab script line) per shell. */
  const runJob = async (forge: ForgeName, env: Record<string, string>): Promise<{ code: number; out: string; ran: number }> => {
    asked.length = 0;
    const job = everyJob(forge, { runner: REQUIRED, env: { AWS_ENDPOINT_URL_STS: url } })["apply-wave-1"]!;
    const lines = job.steps ? job.steps.filter((s) => s.run && !s.name?.startsWith("Check the job runs")).map((s) => ({ run: s.run!, env: s.env ?? {} })) : job.script!.filter((l) => !l.includes("chant-check-job")).map((run) => ({ run, env: job.variables ?? {} }));
    // The check, then the trade: what follows is the wave itself.
    let out = "";
    for (const [i, l] of lines.slice(0, 2).entries()) {
      const stepEnv = Object.fromEntries(Object.entries(l.env).map(([k, v]) => [k, v.replace("${{ github.token }}", "job-token")]));
      const cwd = tmp();
      const r = await new Promise<{ code: number; out: string }>((done) =>
        execFile("bash", ["-e", "-o", "pipefail", "-c", l.run], { cwd, env: { PATH: `${bin}:${process.env.PATH}`, HOME: cwd, GITHUB_ENV: join(cwd, "env"), ...env, ...stepEnv } }, (e, stdout, stderr) => done({ code: e ? Number(e.code) : 0, out: stdout + stderr })),
      );
      out += r.out;
      if (r.code !== 0) return { code: r.code, out, ran: i + 1 };
    }
    return { code: 0, out, ran: 2 };
  };

  const github = (repo: { root: string; before: string; sha: string }, dir = tmp()): Record<string, string> => {
    write(dir, { "event.json": JSON.stringify({ before: repo.before }) });
    return { GITHUB_ACTIONS: "true", GITHUB_SERVER_URL: `file://${repo.root}`, GITHUB_REPOSITORY: "acme/infra", GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "apply-wave-1", GITHUB_SHA: repo.sha, GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: join(dir, "event.json"), RUNNER_NAME: "jit-1", ACTIONS_ID_TOKEN_REQUEST_URL: `${url}/token?x=1`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t" };
  };
  const gitlab = (repo: { root: string; before: string; sha: string }): Record<string, string> => ({ GITLAB_CI: "true", CI_SERVER_URL: `file://${repo.root}`, CI_PROJECT_PATH: "acme/infra", CI_PIPELINE_ID: "42", CI_JOB_ID: "7", CI_COMMIT_SHA: repo.sha, CI_COMMIT_BEFORE_SHA: repo.before, CI_PIPELINE_SOURCE: "push", CI_JOB_TOKEN: "t", CHANT_ID_TOKEN_AWS: "h.e30.s" });
  const jobFor = (forge: ForgeName, sha: string, more: Partial<CiJobIdentity> = {}): CiJobIdentity =>
    forge === "gitlab" ? { system: "gitlab", repo: "acme/infra", run: "42", attempt: "1", job: "7", commit: sha, ...more } : { system: forge, repo: "acme/infra", run: "42", attempt: "1", job: "apply-wave-1", commit: sha, runner: "jit-1", ...more };
  const envOf = (forge: ForgeName, repo: { root: string; before: string; sha: string }): Record<string, string> => (forge === "gitlab" ? gitlab(repo) : { ...github(repo), ...(forge === "forgejo" ? { FORGEJO_ACTIONS: "true" } : {}) });

  it.each(FORGES)("%s: with no statement it stops at the check, and nothing asks for a token or a role", async (forge) => {
    const repo = forgeRepo(trust(provisioner()));
    const r = await runJob(forge, envOf(forge, repo));
    expect(r.out).toContain("terragucci check-runner: refused (missing)");
    expect({ code: r.code, ran: r.ran, asked }).toEqual({ code: CHANT_EXIT.misplaced, ran: 1, asked: [] });
  }, 60_000);

  it.each(FORGES)("%s: with the provisioner's statement for this job it goes on to the trade", async (forge) => {
    const p = provisioner();
    const repo = forgeRepo(trust(p));
    const r = await runJob(forge, { ...envOf(forge, repo), CHANT_RUNNER_START: JSON.stringify(signRunnerStart(jobFor(forge, repo.sha), p)) });
    expect(r.out).toContain("terragucci check-runner: runner started for this job, signed by ci:acme/provisioner");
    expect(r.ran).toBe(2);
    expect(asked.length).toBeGreaterThan(0);
  }, 60_000);

  it("refuses a statement for another job, another provisioner's, and a key the pushed change itself added", async () => {
    const p = provisioner();
    const repo = forgeRepo(trust(p));
    const start = (statement: unknown) => ({ ...github(repo), CHANT_RUNNER_START: JSON.stringify(statement) });
    const other = await runJob("github", start(signRunnerStart(jobFor("github", repo.sha, { run: "41" }), p)));
    expect(other.out).toContain("refused (mismatch)");
    const stranger = await runJob("github", start(signRunnerStart(jobFor("github", repo.sha), { ...provisioner(), principal: p.principal })));
    expect(stranger.out).toContain("refused (untrusted)");
    const late = provisioner();
    const added = forgeRepo(trust(p), trust(p, { ...late, principal: "ci:acme/late" }));
    const selfTrusted = await runJob("github", { ...github(added), CHANT_RUNNER_START: JSON.stringify(signRunnerStart(jobFor("github", added.sha), { ...late, principal: "ci:acme/late" })) });
    expect(selfTrusted.out).toContain("refused (untrusted)");
    // A dispatch names no earlier commit, so the default branch's keys count.
    const dispatched = await runJob("github", { ...github(added), GITHUB_EVENT_NAME: "workflow_dispatch", CHANT_RUNNER_START: JSON.stringify(signRunnerStart(jobFor("github", added.sha), { ...late, principal: "ci:acme/late" })) });
    expect(dispatched.out).toContain("signed by ci:acme/late");
    for (const r of [other, stranger, selfTrusted]) expect({ code: r.code, ran: r.ran }).toEqual({ code: CHANT_EXIT.misplaced, ran: 1 });
  }, 120_000);

  it("refuses when the forge does not give the keys", async () => {
    const repo = forgeRepo(trust(provisioner()));
    const r = await runJob("github", { ...github(repo), GITHUB_REPOSITORY: "acme/gone" });
    expect(r.out).toContain("the keys to check the runner with could not be read");
    expect({ code: r.code, asked }).toEqual({ code: CHANT_EXIT.misplaced, asked: [] });
  }, 60_000);
});
