/**
 * Ephemeral environments: each open pull request gets its own copy of the
 * roots `ephemeral.roots` names, under a state key of its own, and loses it
 * when it closes or its TTL passes.
 *
 * chant runs the environment (`@intentius/chant/components/pr-env-run`): the
 * gate, the records, the TTL, the ownership check and the sweep. The
 * terraform lexicon's `terraformPrEnvAdapter` and `terraformPrEnvTeardown`
 * (`pr-env`, chant#4805) plan, apply and destroy each root's copy under its
 * suffixed key. This file supplies terragucci's part: the verbs, the
 * settings at base, the roots of the head's checkout with their binaries
 * and the Terragrunt preparation, the synth run, and the records and page.
 *
 *   terragucci ephemeral up --pr <n> --head <sha>
 *       From the pipeline's job for an opened, reopened or updated pull
 *       request. Its settings are terragucci.yml's at base (the default
 *       branch's checkout, or `--base`), never the pull request's own, so a
 *       pull request cannot name more roots or a longer TTL. The roots are
 *       the head's code, checked out apart. Each root is initialised with its
 *       backend's state key suffixed `-pr-<n>`, so the copy
 *       never shares a state with the root itself. A plan that changes
 *       something waits at gate `pr-env` of op `pr-<n>` until its set digest
 *       is approved (`terragucci approve ephemeral <n>`, which runs `chant approve
 *       pr-<n> pr-env --plan <digest>`); once it
 *       applies, `_pr-envs/records.jsonl` on chant/lifecycle records the
 *       copy, its roots and their state keys, its commit and its expiry.
 *       With `ephemeral.identity: plan-then-apply` (the default) the approval
 *       names the head commit with the plans, and the pipeline runs three jobs:
 *       `up --plan-only --report <file>` with the plan identity, `check`, and
 *       `up` with the apply identity once `check` answered yes. With
 *       `identity: apply` one job plans and applies, and the approval names the
 *       plans alone.
 *   terragucci ephemeral check --pr <n> --head <sha> --report <file> --out <file>
 *       Between the two: reads the plan job's report as data, runs none of the
 *       pull request's code and holds no cloud identity. It writes
 *       `CHANT_PR_ENV_APPROVED=true` or `=false` to `--out`, and exits 3 while
 *       nobody has approved that head with that plan.
 *   terragucci ephemeral down --pr <n> --reason closed|expired
 *       Destroys the live copy: each root's `plan -destroy`, then the apply of
 *       that plan, in reverse order, from the commit the copy was applied
 *       from. No gate holds it: closing the pull request, or the TTL the
 *       default branch set, is the decision.
 *   terragucci ephemeral sweep
 *       From the sweep schedule: destroys each live copy whose TTL passed, or
 *       whose pull request the forge says is closed or merged. On GitLab,
 *       which starts no pipeline when a merge request closes, this is how a
 *       closed merge request loses its copy.
 *
 * No command that runs a pull request's code (`up`, `down` and `sweep`) holds
 * a forge token in the generated pipeline. Two commands around it do, and
 * they run none of that code:
 *
 *   terragucci ephemeral prepare --out <file> [--pr <n> [--head <sha>]]
 *       First, in a step of its own: fetches chant/lifecycle and the commits
 *       the copies are at, and asks the forge which pull requests are open.
 *       `--prepared <file>` makes the next step read those and ask nobody.
 *   terragucci ephemeral record --outcome <file> [--pr <n> --head <sha>]
 *       Last, in a job of its own: `--outcome <file>` made `up`, `down` or
 *       `sweep` write its records there and push nothing. This reads them as
 *       data, writes each again from what the event, the settings at base and
 *       the ledger say, and pushes it to chant/lifecycle.
 *
 * A copy's marker is `{ stack: "terragucci", env: "pr-<n>" }`. The teardown
 * reads it back from each root's recorded state key, which carries the
 * suffix, so chant's ownership check holds before anything is destroyed.
 *
 * Copies applied before the switch are in `_gates/tf-ephemeral/done.jsonl`.
 * That file is read too, before chant's records, so those copies are still
 * destroyed on close or at expiry (legacyRecords).
 *
 * Why a key suffix and not a workspace: terragucci runs no CLI workspaces
 * (a root is a directory with one state; a comment's `-w` is refused), the
 * other stages read a root's state from its backend block, and a workspace
 * would put the copy in the same object namespace as the root under a name
 * only the binary resolves. A suffixed key is a state of its own that the
 * backend block, the lock file and the bucket listing all name plainly.
 *
 * A Terragrunt unit's key comes from its `remote_state` block, which
 * terragucci does not rewrite: the block's key reads
 * `get_env("TERRAGUCCI_EPHEMERAL_SUFFIX", "")`, which is empty everywhere but
 * here, where it is `-pr-<n>` (the terragucci.hcl that `generate` writes does
 * this for every unit). Each unit is prepared by Terragrunt (`terragrunt run
 * -- init`) with the suffix set, so a `dependency` block reads the copy of its
 * upstream too, and before anything plans the backend the binary was
 * initialised with must carry the suffix: a key that does not is refused, so
 * a copy never plans, applies or destroys at a unit's own key.
 *
 * With `synth` the roots are not in git: the synth command runs in the head's
 * checkout, as every other job runs it, before the roots are found, and again
 * in the applied commit's checkout before a destroy.
 *
 * With `reports` set, `ephemeral.json` beside the project's index lists the
 * live copies and their expiry, and the estate page shows them.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { waveSetDigest, type WaveMember } from "@intentius/chant/gated-waves";
import { samePlanDigest } from "@intentius/chant/lifecycle/plan-digest";
import {
  prEnvCheck,
  prEnvDown,
  prEnvHeadApprovalDigest,
  prEnvSweep,
  prEnvUp,
  type PrEnvAdapter,
  type PrEnvPlanned,
  type PrEnvPorts,
  type PrEnvRunResult,
} from "@intentius/chant/components/pr-env-run";
import { appendPrEnvRecord } from "@intentius/chant/components/pr-env-ledger";
import { pushLifecycleReport } from "@intentius/chant/lifecycle/git";
import { livePrEnvironments, parsePrEnvRecords, PR_ENV_GATE, PR_ENV_LEDGER_DIR, PR_ENV_LEDGER_FILE, type LivePrEnvironment, type PrEnvRecord, type PrEnvReportRow, type PrEnvTeardownAdapter } from "@intentius/chant/components/pr-environment";
import type { TeardownOutcome } from "@intentius/chant/lexicon";
import { plannerForBinary, terraformChangeSetPart } from "@intentius/chant-lexicon-terraform/change-set";
import { decideGate, fetchedLedger, LEDGER_READ_REF, lockTimeoutArgs, readLedger, refreshLedger } from "./apply";
import { approvalRule } from "./approval";
import { binaryEnv, runBinarySync } from "./binary-env";
import {
  ConfigError,
  EPHEMERAL_APPROVED_VAR,
  EPHEMERAL_TTL,
  EPHEMERAL_UNRECORDED,
  ephemeralIdentity,
  findConfig,
  loadConfig,
  resolveRepo,
  ttlMs,
  type Binary,
  type ForgeName,
  type ResolvedSettings,
  type TerragucciConfig,
} from "./config";
import { applyLayers, backendBlock, findRoots, globMatch } from "./detect";
import { detectShape, type Shape } from "./shape";
import { jobForgeTarget } from "@intentius/chant/forge-flags";
import { forgeClient } from "@intentius/chant/pr-forge";
import { actorOf } from "@intentius/chant/actor";
import type { Fetch } from "./forge";
import { isGitLabAddress, shownUrl, suffixedGitLabAddress } from "@intentius/chant-lexicon-terraform/state/gitlab";
import { unitPlace } from "./migrate";
import { RootBinaries } from "./pins";
import { storeFromEnv } from "./report/bucket";
import { configAtBase } from "./report/policy";
import { runFacts } from "./report/stage";
import { updateJson } from "./report/store";
import { rootRoleEnv } from "./cloud-identity";
import { sealRefusal } from "./seal";
import { discoverUnits, generateStacks, unitWaves } from "./terragrunt";
import { asyncExec } from "./gated-request";
import { CopyRefusedError, terraformPrEnvAdapter, terraformPrEnvTeardown, type CopyRoot } from "@intentius/chant-lexicon-terraform/pr-env";

/** chant's records of the copies, on chant/lifecycle. */
export const EPHEMERAL_RECORDS = `${PR_ENV_LEDGER_DIR}/${PR_ENV_LEDGER_FILE}`;
/** The records terragucci kept before chant ran the copies: read, never written. */
export const LEGACY_EPHEMERAL_DONE = "_gates/tf-ephemeral/done.jsonl";
/** The stack every copy's marker names, and the template its records name. */
export const EPHEMERAL_STACK = "terragucci";
export const EPHEMERAL_TEMPLATE = "ephemeral";
/** The name chant attributes a copy's teardown outcomes to, and the lexicon it stands in for. */
export const EPHEMERAL_ADAPTER = "terragucci";
/** The live copies, beside the project's index in the reports bucket. */
export const EPHEMERAL_FILE = "ephemeral.json";
export const EPHEMERAL_SCHEMA = "terragucci.ephemeral/v1";

/**
 * Exit codes, as chant's pr-env gives them. `unrecorded` is GitLab's alone,
 * with `--outcome`: the run failed and left a record for the record job, so
 * the pipeline goes on to that job, which ends as the run did.
 */
export const EPHEMERAL_EXIT = { done: 0, failed: 1, waiting: 3, unrecorded: EPHEMERAL_UNRECORDED } as const;

export const EPHEMERAL_PREPARED_SCHEMA = "terragucci.ephemeral-prepared/v1";
export const EPHEMERAL_OUTCOME_SCHEMA = "terragucci.ephemeral-outcome/v1";

/** What `ephemeral prepare` found with the job's token, for the step that holds none. */
interface Prepared {
  schema: typeof EPHEMERAL_PREPARED_SCHEMA;
  /** Each live copy's pull request, as the forge says it stands. One it could not read is left out, and its TTL decides. */
  states: Record<string, "open" | "closed" | "merged">;
}

/** What a run that holds no token hands to `ephemeral record`: how it ended, and the records it would have pushed. */
interface Outcome {
  schema: typeof EPHEMERAL_OUTCOME_SCHEMA;
  exit: number;
  records: PrEnvRecord[];
}

/** The suffix of a copy's state keys, which is also its environment's name. */
export const ephemeralSuffix = (pr: number): string => `pr-${pr}`;

/** The op a copy's gate is recorded under, and that op's ledger on chant/lifecycle. */
export const ephemeralOp = (pr: number): string => `pr-${pr}`;
export const ephemeralLedger = (pr: number): string => `_gates/${ephemeralOp(pr)}.jsonl`;

/** The command that approves a copy's plans; it runs `chant approve pr-<n> pr-env --plan <digest>`. */
export const ephemeralApproveCommand = (pr: number, digest: string, sealed = false): string => `terragucci approve ephemeral ${pr} --plan ${digest}${sealed ? " --sign" : ""}`;

/**
 * The variable a Terragrunt unit's `remote_state` key reads for the copy's
 * suffix: `-pr-<n>` while a copy plans, applies or is destroyed, and unset
 * (so empty) in every other job.
 */
export const EPHEMERAL_SUFFIX_ENV = "TERRAGUCCI_EPHEMERAL_SUFFIX";

/** What a unit's remote_state key adds to read the suffix: `get_env("TERRAGUCCI_EPHEMERAL_SUFFIX", "")`. */
export const SUFFIX_READ = `get_env("${EPHEMERAL_SUFFIX_ENV}", "")`;

/** How to make a Terragrunt repo's keys take the suffix, for an error that says they do not. */
export const SUFFIX_HOW = `make the remote_state block's key read the suffix, as in key = "\${path_relative_to_include()}/terraform\${${SUFFIX_READ}}.tfstate", or let terragucci generate write the backend into terragucci.hcl, which does`;

/**
 * Whether the remote_state blocks of a Terragrunt repo read the suffix: some
 * `.hcl` file holds a remote_state block, and every one that does names
 * TERRAGUCCI_EPHEMERAL_SUFFIX. The prepared backend is checked again per unit
 * (unitBackend), so this is the early, plain refusal.
 */
export function remoteStateReadsSuffix(repo: string): { ok: true } | { ok: false; why: string } {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name.startsWith(".") || name === "node_modules") continue;
      const abs = join(dir, name);
      if (statSync(abs).isDirectory()) walk(abs);
      else if (name.endsWith(".hcl")) files.push(abs);
    }
  };
  walk(repo);
  const blocks = files.filter((f) => /^\s*remote_state\s*\{/m.test(readFileSync(f, "utf-8").replace(/(^|[^:"$])(#|\/\/).*$/gm, "$1")));
  if (blocks.length === 0) return { ok: false, why: "no .hcl file in the repo holds a remote_state block, so no unit's key can take the suffix" };
  const missing = blocks.filter((f) => !readFileSync(f, "utf-8").includes(EPHEMERAL_SUFFIX_ENV)).map((f) => f.slice(repo.length + 1));
  return missing.length ? { ok: false, why: `the remote_state block in ${missing.join(", ")} does not read ${EPHEMERAL_SUFFIX_ENV}, so a copy would plan at the unit's own key` } : { ok: true };
}

// ── running the binary ───────────────────────────────────────────────────

export type EphemeralExec = (binary: string, args: string[], dir: string, env: NodeJS.ProcessEnv) => { status: number; stdout: string; out: string };

/** The engine runner's blocking run of the binary (`runBinarySync`), in the shape `EphemeralExec` takes. */
const runBinary: EphemeralExec = (binary, args, dir, env) => {
  const r = runBinarySync(binary, args, dir, env);
  return { status: r.code, stdout: r.stdout, out: r.out };
};

const tail = (s: string, n = 20): string => s.trim().split("\n").slice(-n).join("\n");

function git(repo: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const p = spawnSync("git", args, { cwd: repo, encoding: "utf-8" });
  return { status: p.status ?? 1, stdout: (p.stdout ?? "").trim(), stderr: (p.stderr ?? "").trim() };
}

/** The ref a forge keeps a pull request's head under. */
export const pullRef = (forge: ForgeName, pr: number): string => (forge === "gitlab" ? `refs/merge-requests/${pr}/head` : `refs/pull/${pr}/head`);

/** Where the checkout keeps the head of pull request `pr`. */
const pulledRef = (pr: number): string => `refs/terragucci/ephemeral/${pr}`;

/** The head {@link fetchPull} fetched; undefined when it fetched none. */
function pulledHead(repo: string, pr: number): string | undefined {
  const at = git(repo, ["rev-parse", "-q", "--verify", pulledRef(pr)]);
  return at.status === 0 && at.stdout ? at.stdout : undefined;
}

/** Fetch pull request `pr`'s head, and `commit` when the head does not hold it. Returns the head, undefined when it could not be fetched. */
function fetchPull(repo: string, forge: ForgeName, pr: number, commit: string | undefined): string | undefined {
  const f = git(repo, ["fetch", "-q", "origin", `+${pullRef(forge, pr)}:${pulledRef(pr)}`]);
  if (commit && git(repo, ["cat-file", "-e", `${commit}^{commit}`]).status !== 0) git(repo, ["fetch", "-q", "origin", commit]);
  return f.status === 0 ? pulledHead(repo, pr) : undefined;
}

/**
 * A detached worktree at `commit`, the code of pull request `pr`: fetched
 * from the forge's pull request ref when the checkout lacks it. Falls back to
 * the ref's head when the commit is gone (a force push), saying so. With
 * `prepared` an earlier step fetched them ({@link fetchPull}).
 */
function checkoutPull(repo: string, forge: ForgeName, pr: number, commit: string | undefined, log: (l: string) => void, prepared = false): { dir: string; commit: string; done: () => void } {
  const has = (c: string): boolean => git(repo, ["cat-file", "-e", `${c}^{commit}`]).status === 0;
  let head: string | undefined;
  if (!commit || !has(commit)) head = prepared ? pulledHead(repo, pr) : fetchPull(repo, forge, pr, commit);
  let at = commit;
  if (!at || !has(at)) {
    if (!head) throw new ConfigError(`the code of pull request ${pr} could not be fetched (${pullRef(forge, pr)}${commit ? ` or ${commit}` : ""})`);
    if (commit) log(`pull request ${pr}: ${commit.slice(0, 8)} is gone from origin, so its copy is destroyed from the pull request's head ${head.slice(0, 8)}`);
    at = head;
  }
  const dir = join(mkdtempSync(join(tmpdir(), "terragucci-ephemeral-")), "tree");
  const w = git(repo, ["worktree", "add", "-q", "--detach", dir, at]);
  if (w.status !== 0) throw new ConfigError(`could not check out ${at} for pull request ${pr}: ${w.stderr}`);
  return {
    dir,
    commit: at,
    done: () => {
      if (git(repo, ["worktree", "remove", "--force", dir]).status !== 0) rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A Terragrunt repo's copy: the units are prepared by Terragrunt with the suffix set. */
interface UnitCopy {
  terragrunt: string;
}

/**
 * The roots of a copy as chant's Terraform half takes them (CopyRoot): each
 * root's binary and role env, and for a Terragrunt unit its preparation:
 * `terragrunt run -- init` with the suffix in TERRAGUCCI_EPHEMERAL_SUFFIX,
 * after which chant checks that the backend the binary recorded carries it.
 */
async function copyRootsOf(code: string, roots: readonly string[], r: Ready, work: string): Promise<CopyRoot[]> {
  const binaries = new RootBinaries(code, r.binary, r.settings.version, r.env);
  const out: CopyRoot[] = [];
  for (const root of roots) {
    const env = rootRoleEnv(r.env, root);
    const binary = (await binaries.resolve(root)).path;
    const tg = r.terragrunt;
    out.push({
      root,
      dir: join(code, root),
      binary,
      env,
      ...(tg
        ? {
            prepare: async (suffix: string) => {
              const unitEnv: NodeJS.ProcessEnv = {
                ...env,
                [EPHEMERAL_SUFFIX_ENV]: `-${suffix}`,
                // The auth provider resolves a unit's path from the checkout it runs in, which is the head's, not the job's.
                TERRAGUCCI_REPO: code,
                TG_DOWNLOAD_DIR: mkdtempSync(join(work, "tg-")),
              };
              const place = await unitPlace(code, root, binary, unitEnv, work, { path: tg.terragrunt });
              return { dir: place.dir, env: place.env };
            },
          }
        : {}),
    });
  }
  return out;
}

/**
 * Run the synth command in a checkout, so its roots are there to copy: from
 * the checkout's root, with the job's environment less the forge's tokens.
 * Returns the output's tail when it fails.
 */
export function runSynth(command: string, dir: string, env: NodeJS.ProcessEnv): { ok: true } | { ok: false; out: string } {
  const p = spawnSync("sh", ["-c", command], { cwd: dir, encoding: "utf-8", env: binaryEnv(env), maxBuffer: 256 * 1024 * 1024 });
  return p.status === 0 ? { ok: true } : { ok: false, out: tail(`${p.stdout ?? ""}${p.stderr ?? ""}${p.error ? p.error.message : ""}`) };
}

// ── settings ──────────────────────────────────────────────────────────────

export interface EphemeralOptions {
  config?: string;
  /** The ref terragucci.yml is read from. Default: the checkout's own, which is the default branch's in the pipeline's jobs. */
  base?: string;
  binary?: string;
  /** The terragrunt executable, in a Terragrunt repo. Default: TERRAGUCCI_TERRAGRUNT, then terragrunt on the path. */
  terragrunt?: string;
  /** Who the record names. Default: the forge's actor for the job, else terragucci. */
  actor?: string;
  env?: NodeJS.ProcessEnv;
  now?: string;
  /** The forge's HTTP calls (the sweep's pull request states), for tests. */
  fetch?: Fetch;
  exec?: EphemeralExec;
  log?: (line: string) => void;
  /** What `ephemeral prepare` wrote: nothing is fetched and the forge is not asked, since the step holds no token. */
  prepared?: string;
  /** Where the run's records go, for `ephemeral record` to push: this run pushes nothing. */
  outcome?: string;
}

interface Ready {
  /** The `--prepared` file, read. */
  prepared?: Prepared;
  settings: ResolvedSettings;
  roots: string[];
  /** A Terragrunt repo: its units are copied through Terragrunt, with the suffix in TERRAGUCCI_EPHEMERAL_SUFFIX. */
  terragrunt?: UnitCopy;
  /** The command that writes the roots, run in each checkout before its roots are read. */
  synth?: string;
  /** `ephemeral.ttl` at base: `24h`, `90m`, `7d`. */
  ttl: string;
  /** `approval: sealed` at base: only a sealed approval counts at the gate. Set once the gate's port is built. */
  sealed?: boolean;
  forge: ForgeName;
  binary: string;
  configPath?: string;
  env: NodeJS.ProcessEnv;
  log: (l: string) => void;
  exec: EphemeralExec;
  actor: string;
}

/**
 * The binary a copy runs when the job passes none: terragucci.yml's, else the
 * one init detects for the repo's shape, as every other job runs (a Terragrunt
 * repo's from its version files and the path, never a fixed tofu).
 */
export function copyBinary(repo: string, settings: ResolvedSettings, shape: Shape = detectShape(repo, settings)): Binary {
  return settings.binary ?? shape.binary(shape.engine === "terragrunt" ? [] : findRoots(repo, settings.ephemeral?.roots)).value;
}

/** The settings at base, refused as a config error where a copy cannot be made. */
async function ready(repo: string, options: EphemeralOptions): Promise<Ready> {
  const env = options.env ?? process.env;
  const log = options.log ?? ((l: string) => console.log(l));
  const configPath = options.config ?? findConfig(repo);
  let config: TerragucciConfig;
  if (options.base) {
    const read = await configAtBase(repo, options.base, configPath ? { config: configPath } : {});
    if ("error" in read) throw new ConfigError(`ephemeral is read from terragucci.yml at ${options.base}, and it could not be read (${read.error})`);
    config = read.config;
  } else {
    config = configPath ? await loadConfig(resolve(configPath)) : {};
  }
  if (config.projects) throw new ConfigError("ephemeral runs in a project's own checkout, not a control repo");
  const settings = resolveRepo(config);
  const e = settings.ephemeral;
  if (!e || !Array.isArray(e.roots) || e.roots.length === 0) throw new ConfigError(`terragucci.yml${options.base ? ` at ${options.base}` : ""} names no ephemeral roots; set ephemeral.roots`);
  const shape = detectShape(repo, settings);
  const refused = shape.refuses("ephemeral");
  if (refused) throw new ConfigError(`ephemeral: ${refused}`);
  const terragrunt: UnitCopy | undefined = shape.engine === "terragrunt" ? { terragrunt: options.terragrunt ?? env.TERRAGUCCI_TERRAGRUNT ?? "terragrunt" } : undefined;
  const forge: ForgeName = settings.forge ?? (env.GITLAB_CI === "true" ? "gitlab" : env.GITEA_ACTIONS === "true" || env.FORGEJO_ACTIONS === "true" ? "forgejo" : "github");
  const binary = options.binary ?? copyBinary(repo, settings, shape);
  const actor = options.actor || actorOf({ env, login: false, fallback: "terragucci" });
  return { ...(options.prepared ? { prepared: readPrepared(options.prepared) } : {}), settings, roots: e.roots, ...(terragrunt ? { terragrunt } : {}), ...(shape.prepare ? { synth: shape.prepare } : {}), ttl: ttlMs(e.ttl ?? EPHEMERAL_TTL) ? (e.ttl ?? EPHEMERAL_TTL) : EPHEMERAL_TTL, forge, binary, ...(configPath ? { configPath } : {}), env, log, exec: options.exec ?? runBinary, actor };
}

function readPrepared(file: string): Prepared {
  let read: Partial<Prepared> | undefined;
  try {
    read = JSON.parse(readFileSync(resolve(file), "utf-8")) as Partial<Prepared>;
  } catch {
    read = undefined;
  }
  if (read?.schema !== EPHEMERAL_PREPARED_SCHEMA || typeof read.states !== "object" || read.states === null) throw new ConfigError(`${file} is not what terragucci ephemeral prepare writes`);
  return read as Prepared;
}

/** Write `value` as JSON at `file`, making its directory. */
function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(resolve(file)), { recursive: true });
  writeFileSync(resolve(file), `${JSON.stringify(value, null, 2)}\n`);
}

// ── the records ─────────────────────────────────────────────────────────────

/** One line of the legacy done.jsonl: a copy applied, or destroyed, before chant ran the copies. */
interface LegacyRecord {
  version: 1;
  kind: "ephemeral-apply" | "ephemeral-destroy";
  pr: number;
  roots: { root: string; location: string; result: string }[];
  planDigest?: string;
  by?: string;
  timestamp: string;
  result: string;
  commit: string;
  expiresAt?: string;
  approvedBy?: string;
  reason?: "closed" | "expired";
}

/**
 * The legacy done.jsonl text as chant's records: an apply is an `up` with
 * each root's state key as its location, a destroy that destroyed every root
 * is a `down` that ends the copy, and one that failed is an `incomplete`
 * down that leaves it live. Malformed lines are skipped.
 */
export function legacyRecords(text: string): PrEnvRecord[] {
  const out: PrEnvRecord[] = [];
  for (const line of text.split("\n").map((l) => l.trim()).filter(Boolean)) {
    let r: LegacyRecord;
    try {
      r = JSON.parse(line) as LegacyRecord;
    } catch {
      continue;
    }
    if (r?.version !== 1 || (r.kind !== "ephemeral-apply" && r.kind !== "ephemeral-destroy") || !Number.isInteger(r.pr) || !Array.isArray(r.roots) || typeof r.timestamp !== "string") continue;
    const env = ephemeralSuffix(r.pr);
    const roots = r.roots.filter((x) => typeof x?.root === "string");
    const up = r.kind === "ephemeral-apply";
    out.push({
      version: 1,
      kind: up ? "up" : "down",
      pr: r.pr,
      env,
      template: EPHEMERAL_TEMPLATE,
      marker: { stack: EPHEMERAL_STACK, env },
      commit: typeof r.commit === "string" ? r.commit : "",
      components: up ? roots.map((x) => x.root) : [EPHEMERAL_ADAPTER],
      ...(up ? { locations: Object.fromEntries(roots.filter((x) => typeof x.location === "string" && x.location).map((x) => [x.root, x.location])) } : {}),
      planDigest: typeof r.planDigest === "string" ? r.planDigest : "",
      result: up ? (r.result === "applied" ? "applied" : "failed") : r.result === "destroyed" ? "destroyed" : "incomplete",
      by: typeof r.by === "string" ? r.by : "terragucci",
      timestamp: r.timestamp,
      ...(up ? { expiresAt: r.expiresAt ?? r.timestamp } : {}),
      ...(up && r.approvedBy ? { approvedBy: [r.approvedBy] } : {}),
      ...(!up && r.reason ? { reason: r.reason } : {}),
      releaseTarget: false,
    });
  }
  return out;
}

/** A file on origin's chant/lifecycle, as fetched last. Empty when there is none. */
function lifecycleFile(repo: string, path: string): string {
  const show = git(repo, ["show", `${LEDGER_READ_REF}:${path}`]);
  return show.status === 0 ? show.stdout : "";
}

/** Every record of this repository's copies, oldest first: the legacy ones, then chant's. */
export function readRecords(repo: string, prepared = false): PrEnvRecord[] {
  // readLedger fetches chant/lifecycle into the ref the files are read from; `ephemeral prepare` did it already in a prepared job.
  if (!prepared) readLedger(repo, EPHEMERAL_RECORDS);
  return [...legacyRecords(lifecycleFile(repo, LEGACY_EPHEMERAL_DONE)), ...parsePrEnvRecords(lifecycleFile(repo, EPHEMERAL_RECORDS))];
}

/** The live copies of this repository, by pull request, as chant/lifecycle on origin records them. */
export function readLive(repo: string): Map<number, LivePrEnvironment> {
  return new Map([...livePrEnvironments(readRecords(repo)).values()].map((e) => [e.pr, e]));
}

// ── the ports ───────────────────────────────────────────────────────────────

/** Whether the forge says pull request `pr` is open. Throws when it cannot be read, so the TTL decides. */
async function pullState(fetchFn: Fetch, r: Ready, pr: number): Promise<"open" | "closed" | "merged"> {
  const t = jobForgeTarget({ forge: r.forge, tokenEnv: "TG_TOKEN" }, r.env, { tokenOptional: true });
  if (!t) throw new Error("no forge token or repository in the job");
  const forge = forgeClient(t, fetchFn);
  if (!forge.pullRequestState) throw new Error(`chant's ${t.kind} client reads no pull request's state`);
  return forge.pullRequestState(pr);
}

/**
 * A pull request environment's record through chant's writer
 * (`appendPrEnvRecord`, chant#4551), pushed. A push that did not land is
 * logged; the local commit stays and the next push carries it.
 */
async function chantAppendPrEnv(repo: string, record: PrEnvRecord, log: (line: string) => void): Promise<boolean> {
  await appendPrEnvRecord(record, { cwd: repo });
  const pushed = await pushLifecycleReport({ cwd: repo });
  if (!pushed.pushed) log(`pull request ${record.pr}: its ${record.kind} record was not pushed (${pushed.pushWarning ?? "no remote"})`);
  return pushed.pushed;
}

/**
 * chant's ports over chant/lifecycle in the checkout, kept with terragucci's
 * own ledger code: the records (the legacy ones read first), appended and
 * pushed, the gate decided from `_gates/pr-<n>.jsonl` (under `approval:
 * sealed`, only a sealed approval counts), and the pull request's state from
 * the forge. Nothing is posted on the pull request; the job's log says it.
 * With `--prepared` they read what an earlier step fetched, and with
 * `--outcome` a record is kept in `held` instead of pushed.
 */
async function ports(repo: string, r: Ready, options: EphemeralOptions, gate = false, held: PrEnvRecord[] = []): Promise<PrEnvPorts> {
  const prepared = r.prepared;
  const fetchFn = options.fetch ?? (globalThis.fetch);
  const rule = gate ? await approvalRule(repo, { at: options.base ?? "HEAD", ...(r.configPath ? { config: r.configPath } : {}) }) : undefined;
  r.sealed = rule?.mode === "sealed";
  return {
    readRecords: async () => [...readRecords(repo, prepared !== undefined), ...held],
    async appendRecord(record) {
      if (options.outcome) {
        held.push(record);
        return;
      }
      try {
        // chant's writer (chant#4551) appends under the member prefix and checks the record.
        await chantAppendPrEnv(repo, record, r.log);
      } catch (e) {
        r.log(`pull request ${record.pr}: its ${record.kind} was not recorded on chant/lifecycle: ${(e as Error).message}`);
      }
    },
    async decideGate({ op, gate: name, digest }) {
      const ledger = (prepared ? fetchedLedger : readLedger)(repo, `_gates/${op}.jsonl`);
      const resolutions = !r.sealed
        ? ledger.resolutions
        : ledger.resolutions.filter((x) => {
            if (x.gate !== name) return true;
            const why = sealRefusal(rule!.signers, x);
            if (why !== null && samePlanDigest(x.planDigest, digest)) r.log(`${op}: an approval does not count: ${why}`);
            return why === null;
          });
      const d = decideGate({ ...ledger, resolutions }, name, digest, options.now ?? new Date().toISOString());
      return d.status === "approved" ? { status: "approved", approvedBy: [d.by] } : { status: d.status === "refused" ? "changed" : "pending" };
    },
    async pullRequestState(pr) {
      if (!prepared) return pullState(fetchFn, r, pr);
      const state = prepared.states[String(pr)];
      if (state !== "open" && state !== "closed" && state !== "merged") throw new Error("the prepare step could not read it");
      return state;
    },
    log: r.log,
    warn: r.log,
  };
}

/** Hand a run's records to the record job when `--outcome` asks for it, and answer the exit code the job ends with. */
function handOver(r: Ready, options: EphemeralOptions, held: PrEnvRecord[], exit: number): number {
  if (!options.outcome) return exit;
  writeJson(options.outcome, { schema: EPHEMERAL_OUTCOME_SCHEMA, exit, records: held } satisfies Outcome);
  if (held.length > 0) r.log(`the record job keeps ${held.length === 1 ? "the record" : `${held.length} records`} on chant/lifecycle${r.forge === "gitlab" ? "; when you run this job again, run the record job again after it" : ""}`);
  return exit !== 0 && held.length > 0 && r.forge === "gitlab" ? EPHEMERAL_EXIT.unrecorded : exit;
}

// ── prepare ─────────────────────────────────────────────────────────────────

export interface PrepareOptions extends EphemeralOptions {
  /** Where what the forge said is written, for `--prepared`. */
  out: string;
  /** The one pull request the job is for. Default: every live copy's, as the sweep needs. */
  pr?: number;
  head?: string;
}

/**
 * What a job that runs a pull request's code needs from origin and the
 * forge, fetched with the token in a step before that code: chant/lifecycle,
 * the commits, and which pull requests are open. It runs none of the code.
 */
export async function ephemeralPrepare(repo: string, options: PrepareOptions): Promise<number> {
  const r = await ready(repo, options);
  refreshLedger(repo);
  const live = [...livePrEnvironments(readRecords(repo, true)).values()].filter((e) => options.pr === undefined || e.pr === options.pr);
  if (options.pr !== undefined) fetchPull(repo, r.forge, options.pr, options.head);
  for (const e of live) fetchPull(repo, r.forge, e.pr, e.commit || undefined);
  const states: Prepared["states"] = {};
  // GitLab's sweep: the job before it asked the forge with the project's token, and this one fetches with its own.
  if (r.prepared) Object.assign(states, r.prepared.states);
  else if (options.pr === undefined) {
    for (const e of live) {
      try {
        states[String(e.pr)] = await pullState(options.fetch ?? globalThis.fetch, r, e.pr);
      } catch (err) {
        r.log(`could not read whether pull request ${e.pr} is open (${(err as Error).message}), so its TTL decides`);
      }
    }
  }
  writeJson(options.out, { schema: EPHEMERAL_PREPARED_SCHEMA, states } satisfies Prepared);
  return EPHEMERAL_EXIT.done;
}

// ── record ──────────────────────────────────────────────────────────────────

export interface RecordOptions extends EphemeralOptions {
  /** The file `--outcome` named in the job that ran the pull request's code. */
  outcome: string;
  /** The pull request and head the event names. Unset, only destroys are recorded, as the sweep's are. */
  pr?: number;
  head?: string;
}

/**
 * Push the records a job that ran a pull request's code handed over. The
 * file is that code's to write, so each record is made again: the pull
 * request, commit, marker, expiry and actor come from the event and the
 * settings at base, the approvers from the ledger, and a root or state key
 * counts only when `ephemeral.roots` names it and the key carries `-pr-<n>`.
 * Ends as the run it records did, or 1 when a record was refused or did not
 * reach origin.
 */
export async function ephemeralRecord(repo: string, options: RecordOptions): Promise<number> {
  const r = await ready(repo, options);
  let handed: Partial<Outcome> | undefined;
  try {
    handed = JSON.parse(readFileSync(resolve(options.outcome), "utf-8")) as Partial<Outcome>;
  } catch {
    handed = undefined;
  }
  if (handed?.schema !== EPHEMERAL_OUTCOME_SCHEMA || !Array.isArray(handed.records)) {
    r.log("the job before this one handed over no outcome, so nothing is recorded; a copy it applied is not on chant/lifecycle, and running that job again records it");
    return EPHEMERAL_EXIT.failed;
  }
  const { outcome: _, ...own } = options;
  const p = await ports(repo, r, own, true);
  const live = livePrEnvironments(await p.readRecords());
  let failed = false;
  for (const raw of handed.records as unknown[]) {
    const made = await remade(repo, raw, r, options, p, live);
    if (typeof made === "string") {
      r.log(`a record was refused: ${made}`);
      failed = true;
      continue;
    }
    try {
      if (!(await chantAppendPrEnv(repo, made, r.log))) failed = true;
      else r.log(`pull request ${made.pr}: ${made.kind === "up" ? `its copy is recorded as ${made.result}, expiring ${made.expiresAt}` : `its destroy is recorded as ${made.result}`}`);
    } catch (e) {
      r.log(`pull request ${made.pr}: its ${made.kind} was not recorded on chant/lifecycle: ${(e as Error).message}`);
      failed = true;
    }
  }
  const { exit } = handed;
  return failed ? EPHEMERAL_EXIT.failed : typeof exit === "number" && Number.isInteger(exit) && exit >= 0 && exit < 126 ? exit : EPHEMERAL_EXIT.failed;
}

/** A handed record made again from what this job knows, or why it is refused. */
async function remade(repo: string, raw: unknown, r: Ready, options: RecordOptions, p: PrEnvPorts, live: ReturnType<typeof livePrEnvironments>): Promise<PrEnvRecord | string> {
  const h = (typeof raw === "object" && raw !== null ? raw : {}) as Partial<PrEnvRecord>;
  const pr = h.pr;
  if (typeof pr !== "number" || !Number.isInteger(pr) || pr < 1) return "it names no pull request";
  if (options.pr !== undefined && pr !== options.pr) return `it is pull request ${pr}'s, and this job is pull request ${options.pr}'s`;
  const env = ephemeralSuffix(pr);
  const now = options.now ?? new Date().toISOString();
  const runUrl = runUrlOf(repo, r);
  const common = { version: 1 as const, pr, env, template: EPHEMERAL_TEMPLATE, marker: { stack: EPHEMERAL_STACK, env }, by: r.actor, timestamp: now, releaseTarget: false as const, ...(runUrl ? { runUrl } : {}) };
  if (h.kind === "down") {
    const was = live.get(env);
    if (!was) return `pull request ${pr} has no live copy to destroy`;
    const count = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);
    const o = h.outcomes;
    return {
      ...common,
      kind: "down",
      commit: was.commit,
      components: [EPHEMERAL_ADAPTER],
      planDigest: "",
      result: h.result === "destroyed" ? "destroyed" : "incomplete",
      reason: h.reason === "expired" ? "expired" : "closed",
      outcomes: { deleted: count(o?.deleted), failed: count(o?.failed), retained: count(o?.retained), notPrunable: count(o?.notPrunable), skipped: count(o?.skipped), holes: count(o?.holes) },
    };
  }
  if (h.kind !== "up") return `pull request ${pr}: it is neither an apply nor a destroy`;
  if (options.pr === undefined || !options.head) return `pull request ${pr}: this job records no apply`;
  const components = [...new Set((Array.isArray(h.components) ? h.components : []).filter((c): c is string => typeof c === "string" && r.roots.some((g) => globMatch(g, c))))];
  if (components.length === 0) return `pull request ${pr}: it names no root ephemeral.roots names`;
  const suffixed = new RegExp(`-${env}(?![0-9])`);
  const locations = Object.fromEntries(components.flatMap((c) => {
    const at = h.locations?.[c];
    return typeof at === "string" && suffixed.test(at) ? [[c, at]] : [];
  }));
  if (typeof h.planDigest !== "string" || !/^[A-Za-z0-9:_-]{1,200}$/.test(h.planDigest)) return `pull request ${pr}: it names no plan digest`;
  const digest = ephemeralIdentity(r.settings.ephemeral) === "apply" ? h.planDigest : prEnvHeadApprovalDigest(options.head, h.planDigest);
  const approval = await p.decideGate({ op: ephemeralOp(pr), gate: PR_ENV_GATE, digest, description: env });
  if (approval.status !== "approved") r.log(`pull request ${pr}: no approval of ${digest} stands on the ledger, so the record names no approver`);
  return {
    ...common,
    kind: "up",
    commit: options.head,
    components,
    ...(Object.keys(locations).length > 0 ? { locations } : {}),
    planDigest: h.planDigest,
    result: h.result === "applied" ? "applied" : "failed",
    expiresAt: new Date(new Date(now).getTime() + ttlMs(r.ttl)!).toISOString(),
    ...(approval.status === "approved" ? { approvedBy: approval.approvedBy ?? [] } : {}),
  };
}

/** The run's page on the forge, for the record. */
const runUrlOf = (repo: string, r: Ready): string | undefined => runFacts(repo, r.env, r.forge).job_url;

// ── the bucket's list, for the estate page ───────────────────────────────

export interface EphemeralList {
  schema: typeof EPHEMERAL_SCHEMA;
  project: string;
  updated: string;
  environments: EphemeralRow[];
}

export interface EphemeralRow {
  pull_request: number;
  pull_request_url?: string;
  suffix: string;
  roots: { root: string; location: string }[];
  commit: string;
  applied: string;
  expires: string;
  approved_by?: string;
  /** `live`, or `destroy-failed` when a destroy of it failed and the sweep tries again. */
  status: "live" | "destroy-failed";
}

/** The list with `pr`'s row replaced by `row`, or dropped when `row` is undefined. */
export function updateList(existing: string | undefined, project: string, pr: number, row: EphemeralRow | undefined, now: string): EphemeralList {
  let rows: EphemeralRow[] = [];
  try {
    const was = existing ? (JSON.parse(existing) as Partial<EphemeralList>) : undefined;
    if (was && was.schema === EPHEMERAL_SCHEMA && Array.isArray(was.environments)) rows = was.environments;
  } catch {
    rows = [];
  }
  rows = rows.filter((r) => r.pull_request !== pr);
  if (row) rows.push(row);
  rows.sort((a, b) => a.pull_request - b.pull_request);
  return { schema: EPHEMERAL_SCHEMA, project, updated: now, environments: rows };
}

/** `<prefix>/<project>/ephemeral.json`. */
export const ephemeralKey = (project: string, prefix = ""): string => [prefix, project, EPHEMERAL_FILE].map((p) => p.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/");

/** A live copy's row, with who approved its last apply (the newest up record's approvers). */
export function rowOf(e: LivePrEnvironment, records: readonly PrEnvRecord[], prUrl?: string): EphemeralRow {
  const last = [...records].reverse().find((x) => x.kind === "up" && x.env === e.env);
  return {
    pull_request: e.pr,
    ...(prUrl ? { pull_request_url: prUrl } : {}),
    suffix: e.env,
    roots: e.components.map((root) => ({ root, location: e.locations?.[root] ?? "" })),
    commit: e.commit,
    applied: e.applied,
    expires: e.expiresAt,
    ...(last?.approvedBy?.length ? { approved_by: last.approvedBy.join(", ") } : {}),
    status: e.teardownIncomplete ? "destroy-failed" : "live",
  };
}

/** The bucket's row for pull request `pr`, as the records now stand: its live copy, or none. */
async function writeLive(repo: string, r: Ready, p: PrEnvPorts, pr: number, now: string): Promise<void> {
  if (!r.settings.reports?.bucket) return;
  const records = await p.readRecords();
  const live = livePrEnvironments(records).get(ephemeralSuffix(pr));
  await writeList(repo, r, pr, live ? rowOf(live, records, runFacts(repo, { ...r.env, TG_PR: String(pr) }, r.forge).pull_request_url) : undefined, now);
}

async function writeList(repo: string, r: Ready, pr: number, row: EphemeralRow | undefined, now: string): Promise<void> {
  const reports = r.settings.reports;
  if (!reports?.bucket) return;
  const project = runFacts(repo, r.env, r.forge).project;
  const key = ephemeralKey(project, reports.prefix ?? "");
  try {
    await updateJson(storeFromEnv(reports, r.env), key, (body) => updateList(body, project, pr, row, now), "the ephemeral environments");
    r.log(`pull request ${pr}: ${key} in ${reports.bucket} ${row ? `lists its copy, expiring ${row.expires}` : "no longer lists a copy"}`);
  } catch (e) {
    r.log(`pull request ${pr}: ${key} was not written to ${reports.bucket}: ${(e as Error).message}`);
  }
}

/**
 * The roots of a checkout that `ephemeral.roots` names, in the order they
 * apply: plain roots by their terraform_remote_state reads, Terragrunt units
 * by their dependency blocks (as discovery finds them, explicit stacks
 * generated first). With synth, the command runs first, since git holds no
 * root. Undefined, with why, when the synth command fails.
 */
async function copyRoots(dir: string, r: Ready, label: string): Promise<string[] | undefined> {
  if (r.synth) {
    r.log(`${label}: synth: ${r.synth}`);
    const ran = runSynth(r.synth, dir, r.env);
    if (!ran.ok) {
      r.log(`${label}: the synth command failed, so there are no roots to copy\n${ran.out}`);
      return undefined;
    }
  }
  if (r.terragrunt) {
    const found = await discoverUnits(dir, { exclude: r.settings.terragrunt?.exclude ?? [], binary: r.binary, terragrunt: r.terragrunt.terragrunt });
    const picked = new Set(found.units.filter((u) => r.roots.some((g) => globMatch(g, u.path))).map((u) => u.path));
    const units = found.units.filter((u) => picked.has(u.path)).map((u) => ({ path: u.path, dependencies: u.dependencies.filter((d) => picked.has(d)) }));
    return unitWaves(units).flat();
  }
  const found = findRoots(dir, r.roots);
  return found.length ? applyLayers(dir, found).flat() : [];
}

// ── up ────────────────────────────────────────────────────────────────────

export interface UpOptions extends EphemeralOptions {
  pr: number;
  /** The pull request's head. Default: the forge's pull request ref. */
  head?: string;
  /** Plan, read the gate and stop: the plan job's half of `identity: plan-then-apply`. Nothing applies or is recorded. */
  planOnly?: boolean;
  /** Where the run's report is written as JSON, for {@link ephemeralCheck}. */
  report?: string;
}

/**
 * The plan and apply of a copy as chant's adapter (the terraform lexicon's
 * `terraformPrEnvAdapter`): the roots of the head's checkout, in apply order,
 * each planned under its key suffixed `-pr-<n>` and applied in order,
 * stopping at the first that fails. A root no copy can be made of is kept in
 * `refused`, which the caller raises.
 */
function copyAdapter(r: Ready, code: { dir: string; commit: string }, work: string, label: string): PrEnvAdapter & { refused?: Error } {
  return terraformPrEnvAdapter({
    async roots(target) {
      const roots = await copyRoots(code.dir, r, label);
      // copyRoots said why; a failed synth is the job's failure, not a config error.
      if (!roots) throw new Error("the synth command failed, so there are no roots to copy");
      if (roots.length > 0 && r.terragrunt) {
        const reads = remoteStateReadsSuffix(code.dir);
        if (!reads.ok) throw new ConfigError(`ephemeral: ${reads.why}; ${SUFFIX_HOW}`);
      }
      if (roots.length > 0) r.log(`${label}: its copy of ${roots.join(", ")} under the state keys suffixed -${target.env}, from ${code.commit.slice(0, 8)}`);
      return copyRootsOf(code.dir, roots, r, work);
    },
    work,
    exec: asyncExec(r.exec),
    hint: SUFFIX_HOW,
    nothing: `no ${r.terragrunt ? "unit" : "root"} at ${code.commit.slice(0, 8)} matches ephemeral.roots (${r.roots.join(", ")}), so it gets no copy`,
    log: (line) => r.log(`${label}: ${line}`),
  });
}

/**
 * Apply pull request `pr`'s copy of the ephemeral roots from its head, once
 * chant's gate says it may. Returns the exit code.
 */
export async function ephemeralUp(repo: string, options: UpOptions): Promise<number> {
  const r = await ready(repo, options);
  const { pr } = options;
  const label = `pull request ${pr}`;
  const held: PrEnvRecord[] = [];
  const p = await ports(repo, r, options, true, held);
  const code = checkoutPull(repo, r.forge, pr, options.head, r.log, r.prepared !== undefined);
  const work = mkdtempSync(join(tmpdir(), "terragucci-ephemeral-plans-"));
  try {
    const adapter = copyAdapter(r, code, work, label);
    const runUrl = runUrlOf(repo, r);
    const result = await prEnvUp({
      pr,
      head: code.commit,
      template: EPHEMERAL_TEMPLATE,
      ttl: r.ttl,
      stack: EPHEMERAL_STACK,
      adapter,
      ports: p,
      actor: r.actor,
      approval: ephemeralIdentity(r.settings.ephemeral) === "apply" ? "plan" : "head",
      ...(options.planOnly ? { planOnly: true } : {}),
      ...(runUrl ? { runUrl } : {}),
      ...(options.now ? { now: () => new Date(options.now!) } : {}),
    });
    if (options.report) writeJson(options.report, result.report);
    const exit = handOver(r, options, held, result.exit);
    if (adapter.refused instanceof ConfigError || adapter.refused instanceof CopyRefusedError) throw adapter.refused instanceof ConfigError ? adapter.refused : new ConfigError(adapter.refused.message);
    if (adapter.refused) return EPHEMERAL_EXIT.failed;
    report(r, label, result, options.planOnly === true);
    if (result.record) await writeLive(repo, r, p, pr, options.now ?? new Date().toISOString());
    return exit;
  } finally {
    code.done();
    rmSync(work, { recursive: true, force: true });
  }
}

export interface CheckOptions extends EphemeralOptions {
  pr: number;
  /** The pull request's head, as the forge's event names it: a full commit sha. */
  head: string;
  /** The report `up --plan-only --report` wrote. */
  report: string;
  /** Where `CHANT_PR_ENV_APPROVED=true` or `=false` is written, for the apply job to start by. */
  out: string;
}

/**
 * Whether the apply job may take the apply identity and run: a person
 * approved this head commit with this plan (chant's `prEnvCheck`). It runs
 * none of the pull request's code. An empty plan starts no apply.
 */
export async function ephemeralCheck(repo: string, options: CheckOptions): Promise<number> {
  const r = await ready(repo, options);
  let handed: unknown;
  try {
    handed = JSON.parse(readFileSync(resolve(options.report), "utf-8"));
  } catch {
    handed = undefined;
  }
  const checked = await prEnvCheck({ pr: options.pr, head: options.head, report: handed, ports: await ports(repo, r, options, true) });
  mkdirSync(dirname(resolve(options.out)), { recursive: true });
  writeFileSync(resolve(options.out), `${EPHEMERAL_APPROVED_VAR}=${checked.approved}\n`);
  r.log(`pull request ${options.pr}: ${checked.message}`);
  return checked.exit;
}

/** What an up came to, in the job's log: the approve command while it waits. */
function report(r: Ready, label: string, result: PrEnvRunResult, planOnly = false): void {
  const { report: rep } = result;
  if (rep.status === "waiting" || rep.status === "changed") {
    const digest = rep.approvalDigest ?? rep.digest;
    if (rep.status === "changed") r.log(`${label}: an approval stands for another digest, and its copy ${rep.approvalDigest ? "is at another commit or planned" : "planned"} differently since, so nothing applied. Approve these plans with:`);
    else r.log(`${label}: its copy waits for an approval of digest ${digest}. Read its plans above, then approve them with:`);
    r.log(`  ${ephemeralApproveCommand(rep.pr, digest, r.sealed)}`);
    r.log(planOnly ? "Then run the pull request's failed ephemeral-check job again." : "Then run the pull request's ephemeral job again, or push to it.");
    return;
  }
  if (rep.status === "ready") {
    r.log(`${label}: ${rep.approvedBy ? `its plans are approved by ${rep.approvedBy.join(", ")}` : "its plans change nothing, so there is nothing to apply"}`);
    return;
  }
  if (rep.status === "applied") r.log(`${label}: its copy applied; it expires ${rep.expiresAt}, and closing the pull request destroys it before then`);
  else if (rep.status === "failed") r.log(`${label}: its copy failed part way${rep.expiresAt ? `; it expires ${rep.expiresAt}, and closing the pull request destroys what applied before then` : ""}${rep.message ? `: ${rep.message}` : ""}`);
  else if (rep.status === "plan-failed" && rep.message) r.log(`${label}: ${rep.message}`);
}

// ── down ──────────────────────────────────────────────────────────────────

export interface DownOptions extends EphemeralOptions {
  pr: number;
  reason: "closed" | "expired";
}

/**
 * A copy's teardown as chant's adapter (the terraform lexicon's
 * `terraformPrEnvTeardown`): a root whose recorded state key carries
 * `-pr-<n>` is destroyed through a planned destroy of its copy, in reverse
 * apply order; any other is a hole, so nothing at a root's own key is
 * destroyed. The roots are read from the commit the copy applied from, with
 * the synth command run and the stacks generated there first.
 */
export function ephemeralTeardown(repo: string, r: Ready, work: string): PrEnvTeardownAdapter {
  return terraformPrEnvTeardown({
    name: EPHEMERAL_ADAPTER,
    async checkout(live) {
      const label = `pull request ${live.pr}`;
      const code = checkoutPull(repo, r.forge, live.pr, live.commit || undefined, r.log, r.prepared !== undefined);
      const done = (): void => code.done();
      try {
        if (r.synth) {
          const ran = runSynth(r.synth, code.dir, r.env);
          if (!ran.ok) {
            r.log(`${label}: the synth command failed\n${ran.out}`);
            return { roots: [], done };
          }
        }
        if (r.terragrunt) {
          try {
            await generateStacks(code.dir, { binary: r.binary, terragrunt: r.terragrunt.terragrunt });
          } catch (e) {
            r.log(`${label}: ${(e as Error).message}`);
          }
        }
        const present = live.components.filter((root) => existsSync(join(code.dir, root)));
        return { roots: await copyRootsOf(code.dir, present, r, work), done };
      } catch (e) {
        done();
        throw e;
      }
    },
    work,
    exec: asyncExec(r.exec),
    hint: SUFFIX_HOW,
    log: r.log,
  });
}

/** The commit the job runs at, for a teardown's record. */
const headOf = (repo: string): string => git(repo, ["rev-parse", "HEAD"]).stdout;

/** Destroy pull request `pr`'s live copy through a planned destroy, and record it. No copy: nothing to do. */
export async function ephemeralDown(repo: string, options: DownOptions): Promise<number> {
  const r = await ready(repo, options);
  const held: PrEnvRecord[] = [];
  const p = await ports(repo, r, options, false, held);
  const live = livePrEnvironments(await p.readRecords()).get(ephemeralSuffix(options.pr));
  const runUrl = runUrlOf(repo, r);
  const work = mkdtempSync(join(tmpdir(), "terragucci-ephemeral-plans-"));
  const result = await prEnvDown({
    pr: options.pr,
    reason: options.reason,
    ports: p,
    adapters: [ephemeralTeardown(repo, r, work)],
    ...(live ? { live } : {}),
    commit: live?.commit || headOf(repo),
    actor: r.actor,
    ...(runUrl ? { runUrl } : {}),
    ...(options.now ? { now: () => new Date(options.now!) } : {}),
  }).finally(() => rmSync(work, { recursive: true, force: true }));
  downReport(r, options.pr, result, options.outcome !== undefined);
  const exit = handOver(r, options, held, result.exit);
  if (result.record) await writeLive(repo, r, p, options.pr, options.now ?? new Date().toISOString());
  return exit;
}

function downReport(r: Ready, pr: number, result: PrEnvRunResult, handed = false): void {
  const label = `pull request ${pr}`;
  const rep = result.report;
  if (rep.status === "absent") r.log(`${label} has no live ephemeral copy, so there is nothing to destroy`);
  else if (rep.status === "destroyed") r.log(`${label}: its copy is destroyed${handed ? "" : `, recorded in ${EPHEMERAL_RECORDS} on chant/lifecycle`}`);
  else if (rep.status === "refused") r.log(`${label}: ${rep.message ?? "its teardown was refused"}`);
  else r.log(`${label}: its copy was not wholly destroyed${rep.message ? ` (${rep.message})` : ""}; it stays live, and the next sweep tries again`);
}

// ── sweep ─────────────────────────────────────────────────────────────────

/** Destroy every live copy whose TTL passed or whose pull request closed. Returns the worst exit code. */
export async function ephemeralSweep(repo: string, options: EphemeralOptions = {}): Promise<number> {
  const r = await ready(repo, options);
  const held: PrEnvRecord[] = [];
  const p = await ports(repo, r, options, false, held);
  const runUrl = runUrlOf(repo, r);
  const work = mkdtempSync(join(tmpdir(), "terragucci-ephemeral-plans-"));
  const { exit, results } = await prEnvSweep({
    ports: p,
    adapters: [ephemeralTeardown(repo, r, work)],
    commit: headOf(repo),
    actor: r.actor,
    ...(runUrl ? { runUrl } : {}),
    ...(options.now ? { now: () => new Date(options.now!) } : {}),
  }).finally(() => rmSync(work, { recursive: true, force: true }));
  const now = options.now ?? new Date().toISOString();
  const ends = handOver(r, options, held, exit);
  for (const res of results) {
    downReport(r, res.report.pr, res, options.outcome !== undefined);
    if (res.record) await writeLive(repo, r, p, res.report.pr, now);
  }
  return ends;
}
