/**
 * `runner.apply.require: ephemeral` (terragucci issue 1154): an apply job
 * runs only on a runner started for that job.
 *
 * The provisioner that starts a runner signs a runner-start statement for the
 * job it started it for, with a key the job never holds. The statement, where
 * a job finds it and how it is verified are chant's
 * (`@intentius/chant/runner-start`). terragucci renders the check as the
 * first step of each job that applies ({@link requireRunnerStart}) and runs it
 * as `terragucci check-runner` ({@link checkRunner}): before the checkout and
 * before any token is traded with a cloud. A refusal exits 9 (`misplaced`),
 * as `check-job` does, and the job's later steps do not run.
 *
 * chant compares the statement with the job the forge names: GITHUB_REPOSITORY,
 * GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_JOB, GITHUB_SHA and RUNNER_NAME, or
 * on GitLab CI_PROJECT_PATH, CI_PIPELINE_ID, CI_JOB_ID and CI_COMMIT_SHA.
 *
 * The keys that count come from `.chant/trust.json` in the forge's copy of
 * the repository, never from the job's workspace:
 *
 *   a push         the commit the branch was at before it, so a key a change
 *                  adds does not count for that change's own apply
 *   anything else  the default branch
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_RUNNER_START_FILE, verifyRunnerStartForJob } from "@intentius/chant/runner-start";
import { readTrustPolicy } from "@intentius/chant/workspace/trust/policy";
import type { ForgeName } from "./config";

type Env = Record<string, string | undefined>;

/** The directory on the runner's host a GitHub or Forgejo job's container sees the statement in. */
export const STATEMENT_VOLUME = `${DEFAULT_RUNNER_START_FILE.slice(0, DEFAULT_RUNNER_START_FILE.lastIndexOf("/"))}:${DEFAULT_RUNNER_START_FILE.slice(0, DEFAULT_RUNNER_START_FILE.lastIndexOf("/"))}:ro`;

const LINE = "cd / && terragucci check-runner";
const STEP_NAME = "Check the runner was started for this job";

/** A full commit id that is not all zeros, which a forge gives for a branch's first push. */
const commitId = (v: unknown): string | undefined => (typeof v === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v) && !/^0+$/.test(v) ? v : undefined);

/** The commit a push moved its branch from, or undefined when the job was not started by one. */
function pushedFrom(env: Env): string | undefined {
  if (env.GITLAB_CI === "true") return env.CI_PIPELINE_SOURCE === "push" ? commitId(env.CI_COMMIT_BEFORE_SHA) : undefined;
  if (env.GITHUB_EVENT_NAME !== "push" || !env.GITHUB_EVENT_PATH) return undefined;
  return commitId((JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf-8")) as { before?: unknown }).before);
}

/** `.chant/trust.json` at the job's base, fetched from the forge into a directory of its own. Throws when the forge does not give it. */
function trustAtBase(env: Env) {
  const gitlab = env.GITLAB_CI === "true";
  const [server, repo, user, token] = gitlab ? [env.CI_SERVER_URL, env.CI_PROJECT_PATH, "gitlab-ci-token", env.CI_JOB_TOKEN] : [env.GITHUB_SERVER_URL, env.GITHUB_REPOSITORY, "x-access-token", env.TG_TOKEN];
  if (!server || !repo) throw new Error(`the job's environment does not set ${gitlab ? "CI_SERVER_URL and CI_PROJECT_PATH" : "GITHUB_SERVER_URL and GITHUB_REPOSITORY"}`);
  const dir = mkdtempSync(join(tmpdir(), "terragucci-check-runner-"));
  // The token goes to git in its environment, never on a command line or in a config file.
  const n = Number(env.GIT_CONFIG_COUNT ?? "0") || 0;
  const auth = token ? { GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: "http.extraHeader", [`GIT_CONFIG_VALUE_${n}`]: `Authorization: Basic ${Buffer.from(`${user}:${token}`).toString("base64")}` } : {};
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: dir, encoding: "utf-8", env: { ...env, ...auth, GIT_TERMINAL_PROMPT: "0" } as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }).trim();
  git("init", "-q");
  // HEAD is the forge's default branch.
  git("fetch", "-q", "--no-tags", "--depth", "1", `${server}/${repo}.git`, pushedFrom(env) ?? "HEAD");
  const base = git("rev-parse", "FETCH_HEAD");
  const policy = readTrustPolicy(
    {
      label: ` at ${base.slice(0, 8)}`,
      list: (d) => git("ls-tree", "-z", "--name-only", base, "--", `${d}/`).split("\0").filter(Boolean).map((p) => p.slice(d.length + 1)),
      read: (p) => git("show", `${base}:${p}`),
      bytes: (p) => Buffer.from(git("show", `${base}:${p}`)),
    },
    base,
  );
  if (policy.problems.length > 0) throw new Error(`.chant/trust.json at ${base.slice(0, 12)} cannot be read: ${policy.problems.join("; ")}`);
  return policy;
}

/** What the check prints, and whether the job may go on. Anything it cannot read is a refusal. */
export function checkRunner(env: Env = process.env): { ok: boolean; lines: string[] } {
  const refused = (status: string, reason: string) => ({
    ok: false,
    lines: [`terragucci check-runner: refused (${status}): ${reason}`, "terragucci check-runner: runner.apply.require is ephemeral, so this job stops before it takes any cloud credentials"],
  });
  try {
    const { runners, roles } = trustAtBase(env);
    const v = verifyRunnerStartForJob({ runners, roles, env });
    return v.status === "verified" ? { ok: true, lines: [`terragucci check-runner: ${v.reason}`] } : refused(v.status, v.reason);
  } catch (e) {
    const stderr = (e as { stderr?: unknown }).stderr;
    return refused("untrusted", `the keys to check the runner with could not be read: ${(typeof stderr === "string" && stderr.trim()) || (e as Error).message}`);
  }
}

type Job = Record<string, unknown>;

/** `job` with the check in front of everything else it runs, and on GitHub and Forgejo the statement's directory in its container. */
export function requireRunnerStart(job: Job, forge: ForgeName): Job {
  if (forge === "gitlab") return { ...job, script: [LINE, ...(job.script as unknown[])] };
  const container = typeof job.container === "string" ? { image: job.container } : (job.container as Job);
  return {
    ...job,
    container: { ...container, volumes: [...((container.volumes as string[] | undefined) ?? []), STATEMENT_VOLUME] },
    steps: [{ name: STEP_NAME, env: { TG_TOKEN: "${{ github.token }}" }, run: LINE }, ...(job.steps as unknown[])],
  };
}

/** Whether one of chant's wave jobs runs a wave from its spec: it plans, decides, applies or records one. The status, merge, note and evidence jobs, which hold no cloud credentials, do not. */
export const runsWave = (job: Job): boolean => JSON.stringify(job.steps ?? job.script ?? []).includes("terragucci run wave --spec ");

/**
 * {@link requireRunnerStart} for each `promote-<env>` job of the promote
 * workflow, and each `recheck-<env>` job, which applies a release a soak
 * held, which chant writes as text. The lines go in under the keys chant
 * writes for every job, and a job without them is an error, so a promote
 * never goes out without its check.
 */
export function requireRunnerStartInPromotes(yaml: string, forge: ForgeName): string {
  const pad = forge === "gitlab" ? "" : "  ";
  const job = new RegExp(`^${pad}(?:promote|recheck)-[^\\n]*:\\n(?:(?:${pad}  [^\\n]*)?\\n)*`, "gm");
  let found = 0;
  const out = yaml.replace(job, (block) => {
    found++;
    const once = (text: string, at: RegExp, lines: (m: string) => string): string => {
      if (!at.test(text)) throw new Error(`the promote workflow's jobs have no line like ${at.source}, so runner.apply.require: ephemeral cannot be checked in them`);
      return text.replace(at, lines);
    };
    if (forge === "gitlab") return once(block, /^ {2}script:\n/m, (m) => `${m}    - ${LINE}\n`);
    const mounted = once(block, /^ {4}container: (\S+)\n/m, (m) => `    container:\n      image: ${m.trim().slice("container: ".length)}\n      volumes:\n        - ${STATEMENT_VOLUME}\n`);
    return once(mounted, /^ {4}steps:\n/m, (m) => `${m}      - name: ${STEP_NAME}\n        env:\n          TG_TOKEN: '\${{ github.token }}'\n        run: ${LINE}\n`);
  });
  if (found === 0) throw new Error("the promote workflow has no promote job to check the runner in");
  return out;
}
