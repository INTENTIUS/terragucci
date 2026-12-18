/**
 * Policy as code: the opt-in `policy:` key runs conftest or OPA over each
 * planned root's plan JSON, and a violation fails the root in `tf-plan`.
 * The engine's argv and the reading of its answer are chant's
 * (`@intentius/chant/gate-policy`): both engines count `deny`, `violation`
 * and `deny_*` rules, as conftest does, and read `warn` rules as warnings
 * that fail nothing. This module is the Terraform adapter around it: the
 * input (`input: hcp` wraps the plan as `{plan, run}`, the shape HCP
 * Terraform's OPA policies read), an HCP policy set's `policies.hcl`, the
 * redaction, the pinned engine install, and `allow_unattended`, which chant
 * does not have.
 *
 * The check reads the unredacted `show -json` of each root, writes it to a
 * temporary file, and runs the engine on that file. Nothing here reads a
 * respond mode or an agent setting, and a policy that cannot run (no engine,
 * a policy that does not compile) fails the root too, so no path waives it.
 * A pull request's plan reads the policy, and the `policy:` key (a `.ts`
 * config folded at the base), from the base branch (`governingPolicy`,
 * `trustedPolicy`), so a change that edits or deletes the policy cannot
 * waive its own violation. `tf-apply` applies the same check to a wave's
 * plans, with the policy of the checkout it runs from (main) or of TG_BASE.
 *
 * A namespace that names no package fails the root by name. Denial and
 * warning messages have the plan's sensitive values replaced, as the stored
 * plan does. With `input: hcp`, a `policies.hcl` in the policy directory is
 * read as HCP Terraform reads it: each policy's query, and its enforcement
 * level (advisory policies warn, mandatory ones deny).
 *
 * With `source:` the Rego comes from a shared repo at a pinned ref, fetched
 * into a temporary directory for each run (`fetchPolicySource`), and `path`
 * is the directory inside that repo. The key itself is still read at the
 * base, so a pull request cannot point it at another repo or ref.
 *
 * `policy.source` and `policy.path` map onto chant's `ci.policy.source`
 * (`policySourceOf` in ../config.ts), and chant core fetches it
 * (`@intentius/chant/policy-source`, chant#4613).
 *
 * Two engines read no Rego of terragucci's (terragucci#1578): `chant` runs
 * `chant plan policy <path>` (TypeScript plan policies, in chant's sandbox)
 * with the chant installed with terragucci, and `choudoufu` runs
 * `choudoufu policy-check -policies=<dir> -json` (`.policy.hcl` and Rego).
 * Each reads the root's unredacted `show -json` on stdin and prints
 * `{"denials":[...],"warnings":[...]}` (`planVerdict`). A denial fails the
 * root, and is hard-mandatory, since the verdict carries no enforcement level
 * (`planEngineHardWhy`, terragucci#1583); they give no holds and no
 * `allow_unattended`. Anything else (the engine missing or too old, an exit
 * the contract does not have, output that is not exactly the document, the
 * time limit) fails the root with the engine's own words. The Rego-only
 * checks (`rulesProblem`, `namespaceProblem`, the hard-mandatory annotation)
 * are not theirs: each engine refuses a directory it reads no policy from,
 * and a policy it cannot evaluate, itself.
 */
import { fetchGatePolicySource } from "@intentius/chant/policy-source";
import { isEmptyBase } from "@intentius/chant/gate-decision";
import type { WorkspaceTree } from "@intentius/chant/workspace/tree";
import type { PolicyCost as ChantPolicyCost } from "@intentius/chant/ci-product";
import type { ChangeRisk } from "@intentius/chant/change-risk";
import type { PolicyReview } from "../review-agent";
import type { Actor } from "../actor";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { CONFIG_NAMES, isRegoEngine, loadConfig, policySourceOf, resolveProject, resolveRepo, type PolicyEngine, type PolicyInput, type PolicyOutcome, type PolicySettings, type RegoEngine, type TerragucciConfig } from "../config";
import {
  conftestFindings as chantConftestFindings,
  DENY_RULE,
  gatePolicyArgv,
  gatePolicyUnreadRulesProblem,
  HOLD_RULE,
  regoRules,
  WARN_RULE,
  opaFindings as chantOpaFindings,
  type GatePolicyFindings,
  type GatePolicySettings,
  type RegoHead,
  type RegoRules,
} from "@intentius/chant/gate-policy";
import { policyEngineBinary } from "@intentius/chant/policy-engine";
import { binaryEnv } from "../binary-env";
import { redactPlan } from "./redact";
import { REDACTED, type ReportPolicy, type ReportRootPolicy } from "./schema";

/** What one run of an engine printed and how it exited. */
export interface PolicyRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

export type PolicyExec = (file: string, args: string[], cwd: string) => Promise<PolicyRun>;

/** The most a Rego engine, or `check-root`'s validate and live-check, may print on stdout or on stderr before terragucci stops it. */
export const EXEC_OUTPUT_LIMIT = 64 * 1024 * 1024;

/** Collects one stream of a child up to `limit` bytes; `over` is called once when it passes the limit. */
function capped(limit: number, over: () => void): { push: (d: Buffer) => void; text: () => string; overflowed: () => boolean } {
  const parts: Buffer[] = [];
  let size = 0;
  let overflow = false;
  return {
    push: (d) => {
      if (overflow) return;
      size += d.length;
      if (size > limit) {
        overflow = true;
        over();
        return;
      }
      parts.push(d);
    },
    text: () => Buffer.concat(parts).toString("utf-8"),
    overflowed: () => overflow,
  };
}

/** The size a limit is, in words. */
const sizeText = (bytes: number): string => (bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MiB` : `${bytes} bytes`);

/** Runs the policy engine, and in `check-root` the binary's validate and live-check, with the job's environment less its forge tokens. */
export const defaultPolicyExec: PolicyExec = (file, args, cwd) =>
  new Promise((done) => {
    const child = spawn(file, args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: binaryEnv(process.env) });
    let stopped: string | undefined;
    const stop = (stream: string) => () => {
      stopped ??= `${file} printed more than ${sizeText(EXEC_OUTPUT_LIMIT)} on ${stream}, so terragucci stopped it`;
      child.kill("SIGKILL");
    };
    const out = capped(EXEC_OUTPUT_LIMIT, stop("stdout"));
    const err = capped(EXEC_OUTPUT_LIMIT, stop("stderr"));
    let failed: Error | undefined;
    child.stdout.on("data", out.push);
    child.stderr.on("data", err.push);
    child.on("error", (e) => (failed = e));
    child.on("close", (code, signal) => {
      const why = failed ? failed.message : stopped ?? (code === null && signal ? `${file} was killed by ${signal}` : "");
      done({ status: failed || stopped ? null : code, stdout: out.text(), stderr: `${err.text()}${why}` });
    });
  });

/** What a run of a plan engine printed and how it exited, and what stopped it, when something did. */
export interface PolicyPipeRun extends PolicyRun {
  /** Its time limit stopped it. */
  timedOut?: boolean;
  /** The signal that ended it, when one did and terragucci did not send it. */
  signal?: string;
  /** The stream it printed more than PLAN_ENGINE_OUTPUT_LIMIT on, so terragucci stopped it. */
  overflow?: "stdout" | "stderr";
  /** It exited and a process it started kept its output open, so terragucci stopped that process and read no more. */
  lingered?: boolean;
}

/**
 * Runs a policy engine with `stdin` as its input, killed after `timeoutMs`,
 * or once it prints more than `outputLimit` (default PLAN_ENGINE_OUTPUT_LIMIT)
 * on stdout or on stderr.
 */
export type PolicyPipe = (file: string, args: string[], cwd: string, stdin: string, timeoutMs: number, outputLimit?: number) => Promise<PolicyPipeRun>;

/** How long any policy engine (conftest, opa, chant, choudoufu) may run on one root before terragucci kills it and fails the root. */
export const PLAN_ENGINE_TIMEOUT_MS = 180_000;

/** The most a plan engine may print on stdout, or on stderr, before terragucci stops it and fails the root. */
export const PLAN_ENGINE_OUTPUT_LIMIT = 16 * 1024 * 1024;

/** How long terragucci waits for an engine's output to close once the engine has exited or been killed. */
export const PLAN_ENGINE_GRACE_MS = 2_000;

/** Kill a child and every process it started: it leads its own process group (detached), so chant's sandboxed child goes too. */
function killTree(child: ChildProcess): void {
  try {
    if (child.pid !== undefined && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/**
 * Runs a plan engine with the job's environment less its forge tokens, the
 * plan on stdin, a time limit and a cap on what it prints. The check ends on
 * the first of: the engine's output closing; the time limit, or the cap, each
 * killing its process group; or the engine exiting while a process it started
 * outside that group keeps its output open. In the last two cases terragucci
 * waits PLAN_ENGINE_GRACE_MS for the output, then reads no more.
 */
export const defaultPolicyPipe: PolicyPipe = (file, args, cwd, stdin, timeoutMs, outputLimit = PLAN_ENGINE_OUTPUT_LIMIT) =>
  new Promise((done) => {
    let child: ChildProcess;
    try {
      child = spawn(file, args, { cwd, stdio: ["pipe", "pipe", "pipe"], env: binaryEnv(process.env), detached: process.platform !== "win32" });
    } catch (e) {
      done({ status: null, stdout: "", stderr: (e as Error).message });
      return;
    }
    let failed: Error | undefined;
    let timedOut = false;
    let overflow: PolicyPipeRun["overflow"];
    let lingered = false;
    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let finished = false;
    let grace: NodeJS.Timeout | undefined;
    const stopping = (why: () => void) => {
      why();
      killTree(child);
      grace ??= setTimeout(() => finish(exited?.code ?? null, exited?.signal ?? null), PLAN_ENGINE_GRACE_MS);
    };
    const out = capped(outputLimit, () => stopping(() => (overflow ??= "stdout")));
    const err = capped(outputLimit, () => stopping(() => (overflow ??= "stderr")));
    const timer = setTimeout(() => stopping(() => (timedOut = true)), timeoutMs);
    function finish(code: number | null, signal: NodeJS.Signals | null): void {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (grace) clearTimeout(grace);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const stoppedByUs = timedOut || overflow !== undefined || lingered;
      done({
        status: failed || stoppedByUs ? null : code,
        stdout: out.text(),
        stderr: `${err.text()}${failed ? failed.message : ""}`,
        ...(timedOut ? { timedOut } : {}),
        ...(overflow ? { overflow } : {}),
        ...(lingered && !timedOut && !overflow ? { lingered } : {}),
        ...(!stoppedByUs && !failed && code === null && signal ? { signal } : {}),
      });
    }
    child.stdout!.on("data", out.push);
    child.stderr!.on("data", err.push);
    // An engine that refuses before it reads its input closes stdin early; its exit says why.
    child.stdin!.on("error", () => {});
    child.on("error", (e) => {
      failed = e;
      // A child that never started has no output to close.
      if (child.pid === undefined) finish(null, null);
    });
    child.on("exit", (code, signal) => {
      exited = { code, signal };
      // Its output should close at once; a process it started that holds it open is stopped after the grace.
      grace ??= setTimeout(() => {
        lingered = true;
        killTree(child);
        finish(code, signal);
      }, PLAN_ENGINE_GRACE_MS);
    });
    child.on("close", (code, signal) => finish(code, signal));
    child.stdin!.end(stdin);
  });

/** The one root's verdict: what the policy denied, or why it could not run. */
export interface PolicyVerdict {
  violations: string[];
  /** The ids of the rules that denied, sorted, each once: what an override names (ruleId). */
  rules?: string[];
  /** The denying rules among `rules` that are hard-mandatory: no override can pass them. */
  hard?: string[];
  /** `warn` messages: shown in the note and the report, and never fail the root. */
  warnings?: string[];
  /** Set when the engine did not run or did not answer; the root fails all the same. */
  error?: string;
  /** With `hold` in `policy.outcomes`: each `hold` rule that matched, and its message. Its wave waits for an approval. */
  holds?: { rule: string; message: string }[];
  /** With `allow_unattended` in `policy.outcomes`: the ids of the `allow_unattended` rules that matched, sorted. */
  allows?: string[];
}

export interface PolicyOptions {
  exec?: PolicyExec;
  /** Fetches a release file. Default: Node's fetch. */
  download?: (url: string) => Promise<Uint8Array>;
  /** Where an engine installed on demand is kept. Default: chant's tool cache. */
  cache?: string;
  /** The CPU of the Linux release to fetch. Default: this process's platform. */
  arch?: string;
  /** Runs a plan engine (`chant`, `choudoufu`). Default: defaultPolicyPipe. */
  pipe?: PolicyPipe;
  /** Every engine's time limit on one root. Default PLAN_ENGINE_TIMEOUT_MS. */
  timeoutMs?: number;
  /** The chant CLI script `engine: chant` runs with this Node. Default: the bin of the chant installed with terragucci. */
  chant?: string;
  /** The choudoufu `engine: choudoufu` runs: the job's binary, which the roots plan with, when it is choudoufu. Unset, engine: choudoufu fails every root. */
  choudoufu?: string;
}

/** The Rego engine a policy names (unset: conftest). A plan engine here is a bug: they take another path (checkPlanEngine). */
export function regoEngine(policy: PolicySettings): RegoEngine {
  const engine = policy.engine;
  if (!isRegoEngine(engine)) throw new Error(`engine: ${engine} reads no Rego through conftest or opa`);
  return engine ?? "conftest";
}

/**
 * The engine's executable: the one on the path, else conftest or OPA at
 * chant's pinned release, fetched once and checked against its sha256
 * (`@intentius/chant/policy-engine`, chant#4774). The path is asked through
 * `exec`, so the probe runs as the engine does.
 */
export async function engineBinary(policy: PolicySettings, repo: string, options: PolicyOptions = {}): Promise<string> {
  const name = regoEngine(policy);
  const limit = options.timeoutMs ?? PLAN_ENGINE_TIMEOUT_MS;
  const probe = [name, name === "opa" ? "version" : "--version"];
  const onPath = await runRego(name, probe.slice(1), repo, options, Date.now() + limit);
  const stopped = stoppedWhy(`\`${probe.join(" ")}\``, onPath, limit, EXEC_OUTPUT_LIMIT);
  if (stopped) throw new Error(`engine: ${name} cannot run: ${stopped}`);
  if (onPath.status === 0) return name;
  return policyEngineBinary(name, {
    pinnedOnly: true,
    ...(options.download ? { download: options.download } : {}),
    ...(options.cache ? { cache: options.cache } : {}),
    ...(options.arch ? { platform: options.arch === "arm64" ? "linux-arm64" : "linux-x64" } : {}),
  });
}

/**
 * Runs a Rego engine (conftest, opa) with the time left before `deadline` and
 * EXEC_OUTPUT_LIMIT on what it prints, in its own process group, which the
 * limit kills whole. `options.exec`, when given, runs it instead.
 */
function runRego(file: string, args: string[], cwd: string, options: PolicyOptions, deadline: number): Promise<PolicyPipeRun> {
  if (options.exec) return options.exec(file, args, cwd);
  return defaultPolicyPipe(file, args, cwd, "", Math.max(1, deadline - Date.now()), EXEC_OUTPUT_LIMIT);
}

/** Why terragucci stopped an engine's run, or what signal ended it, naming the command; undefined when it ended on its own. */
function stoppedWhy(command: string, r: PolicyPipeRun, limit: number, cap: number): string | undefined {
  const said = planEngineSaid(r.stderr);
  if (r.timedOut) return `${command} did not finish within ${Math.round(limit / 1000)}s, so terragucci stopped it${said ? `: ${said}` : ""}`;
  if (r.overflow) return `${command} printed more than ${sizeText(cap)} on ${r.overflow}, so terragucci stopped it`;
  if (r.lingered) return `${command} exited, and a process it started kept its output open, so terragucci read no verdict from it`;
  if (r.signal) return `${command} was killed by ${r.signal}${said ? `: ${said}` : ""}`;
  return undefined;
}

export { DENY_RULE, HOLD_RULE, WARN_RULE } from "@intentius/chant/gate-policy";
/** A rule that lets the root's plan apply without an approval (`policy.outcomes`): `allow_unattended`, `allow_unattended_<name>`. terragucci's alone: chant's policy step has no unattended outcome. */
export const ALLOW_RULE = /^allow_unattended(_[A-Za-z0-9]+)*$/;

/** What an engine's answer holds: messages that fail the root, and advice that does not. */
export interface PolicyFindings {
  violations: string[];
  warnings: string[];
  /** The id of the rule behind each violation, in the same order. */
  rules: string[];
  /** Each `hold` rule that holds and its message (opa only). */
  holds?: { rule: string; message: string }[];
  /** The id of each `allow_unattended` rule that holds (opa only). */
  allows?: string[];
  /** The deny and hold rules whose value is a shape no check reads, such as an object, each `<rule> is <what it is>` (chant's). The root then fails. */
  problems?: string[];
}

/**
 * A rule's id: its package and name, `main.deny_public_bucket`, from the query
 * the engine ran (`data.main.deny_public_bucket`). An HCP policy set's rule is
 * its policy's name.
 */
export const ruleId = (query: string): string => query.replace(/^data\./, "");

/** chant's findings (`@intentius/chant/gate-policy`) in terragucci's terms: each denial's message and rule, in order. */
function fromChant(found: GatePolicyFindings): PolicyFindings {
  return {
    violations: found.denials.map((d) => d.message),
    warnings: [...found.warnings],
    rules: found.denials.map((d) => d.rule),
    ...(found.holds.length ? { holds: found.holds.map((h) => ({ ...h })) } : {}),
    ...(found.problems?.length ? { problems: [...found.problems] } : {}),
  };
}

/** Every message a conftest JSON result denies with (failures; conftest counts `deny`, `violation` and `deny_*` there). */
export function conftestViolations(stdout: string): string[] | undefined {
  return conftestFindings(stdout)?.violations;
}

/** conftest's failures and warnings, from `conftest test --output json`, as chant reads them. */
export function conftestFindings(stdout: string): PolicyFindings | undefined {
  const found = chantConftestFindings(stdout);
  return found && fromChant(found);
}

/**
 * The findings in an `opa eval` JSON result of the query `data.<namespace>`,
 * as chant reads them: `deny`, `violation` and `deny_*` fail the root, `hold`
 * and `hold_*` hold its wave, `warn` and `warn_*` are advice, in the package
 * and the packages one level under it. An array value is a deny set. No
 * result means no rule holds. terragucci adds `allow_unattended` rules
 * (unattendedRules), which chant reads as no rule. A deny or hold rule whose
 * value is another shape, such as the object `deny[k] := msg` gives, is in
 * `problems`. `options.rule`: the namespace names a rule, not a package
 * (`namespaceIsRule`), and its value is read as one deny rule's.
 */
export function opaFindings(stdout: string, namespace = "main", options: { rule?: boolean } = {}): PolicyFindings | undefined {
  const found = chantOpaFindings(stdout, namespace, options);
  if (!found) return undefined;
  // A namespace that names a rule gives that rule's value, which is no package of allow_unattended rules.
  const allows = options.rule ? [] : unattendedRules(opaAnswer(stdout)?.value, namespace);
  return { ...fromChant(found), ...(allows.length ? { allows } : {}) };
}

/** The value of an `opa eval` JSON result's query: `{}` when the query is undefined, `undefined` when the output is not a result. */
export function opaAnswer(stdout: string): { value?: unknown } | undefined {
  let parsed: { result?: { expressions?: { value?: unknown }[] }[]; errors?: unknown };
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || parsed.errors !== undefined) return undefined;
  const value = parsed.result?.[0]?.expressions?.[0]?.value;
  return value === undefined ? {} : { value };
}

/** The `allow_unattended` rules that hold in a package's value, and in the packages one level under it, as chant reads the other rules. */
function unattendedRules(value: unknown, pkg: string, nested = true): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
  const out: string[] = [];
  for (const [name, v] of Object.entries(value as Record<string, unknown>)) {
    if (ALLOW_RULE.test(name)) {
      if (v === true || (typeof v === "string" && v !== "") || (Array.isArray(v) && v.length > 0)) out.push(`${pkg}.${name}`);
    } else if (nested) {
      out.push(...unattendedRules(v, `${pkg}.${name}`, false));
    }
  }
  return out;
}

/** What an engine said it could not do: the `errors` messages of `opa eval` JSON output (a failing builtin among them), else the last lines of stderr or stdout. */
export function engineSaid(r: PolicyRun): string {
  try {
    const errors = (JSON.parse(r.stdout) as { errors?: { message?: unknown }[] }).errors;
    const messages = (Array.isArray(errors) ? errors : []).map((e) => e?.message).filter((m): m is string => typeof m === "string");
    if (messages.length > 0) return [...new Set(messages)].join("; ");
  } catch {
    // not JSON: fall through to the raw text
  }
  return (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ");
}

/** Every message an `opa eval` JSON result denies with. */
export function opaViolations(stdout: string): string[] | undefined {
  return opaFindings(stdout)?.violations;
}

/** The facts of the run a plan belongs to, for `input: hcp`'s `input.run`. */
export interface PolicyRunContext {
  /** The root's path in the repo: HCP Terraform's workspace. */
  root: string;
  stage?: "tf-plan" | "tf-apply";
  /** `<host>/<path>` of the repo. */
  project?: string;
  commit?: string;
  /** The pull or merge request, by number. */
  pullRequest?: string;
  /** The root's and its wave's monthly cost, when `cost` is on: `input.cost`, and with `input: hcp` also `input.run.cost_estimate`. */
  cost?: PolicyCost;
  /** The review of the merged pull request's head, in a `tf-apply` wave with `review.agent` on: `input.review`. */
  review?: PolicyReview;
  /** Who proposed the change, from the forge identity (../actor.ts): `input.actor`. */
  actor?: Actor;
  /**
   * The wave's change risk, in a `tf-apply` wave whose `holds.risk` scored it: `input.risk`, chant's record as its
   * after-plan hook hands it (chant#5422), the one `holds.policy` reads. A policy may deny or hold on it; an
   * `allow_unattended` rule is read from the input without it (checkPlans), so a low score lets nothing through.
   */
  risk?: ChangeRisk;
}

/** One set of monthly figures, in the estimator's currency. Null where the estimator gave none. */
export interface PolicyCostFigures {
  monthly_delta: number | null;
  monthly_total: number | null;
  past_monthly_total: number | null;
}

/**
 * What a policy reads as `input.cost`: chant's record (`monthlyDelta`,
 * `approveAbove`, `members`, `member`, ...), and beside it, for one release,
 * terragucci's own snake_case fields: the root's monthly cost, its wave's,
 * and `cost.approve_above` at base (../cost.ts).
 */
export interface PolicyCost extends ChantPolicyCost {
  root: PolicyCostFigures;
  /** The wave the root applies in, with the sums over its roots estimated. Absent when the run cuts no waves. */
  wave?: PolicyCostFigures & { number: number };
  /** `cost.approve_above` at base; null when unset. */
  approve_above: number | null;
}

/** HCP Terraform's `run.cost_estimate`, from the root's figures: decimal strings, as HCP gives them. */
export function hcpCostEstimate(cost: PolicyCost): Record<string, string> {
  const money = (n: number | null): string => (n === null ? "" : n.toFixed(2));
  return { prior_monthly_cost: money(cost.root.past_monthly_total), proposed_monthly_cost: money(cost.root.monthly_total), delta_monthly_cost: money(cost.root.monthly_delta) };
}

/**
 * HCP Terraform's `input.run`, filled with what terragucci knows: the
 * workspace is the root, the organization is the repo's owner, a pull
 * request's plan is speculative. Fields terragucci has no value for keep
 * HCP's types (empty lists, false), so a policy that reads them still runs.
 */
export function hcpRun(context: PolicyRunContext): Record<string, unknown> {
  const parts = (context.project ?? "").split("/");
  const owner = parts.length >= 3 ? parts.slice(1, -1).join("/") : "";
  const name = parts.length >= 3 ? parts[parts.length - 1] : (context.project ?? "");
  return {
    id: "",
    message: context.pullRequest ? `pull request ${context.pullRequest}` : "",
    commit_sha: context.commit ?? "",
    is_destroy: false,
    refresh: true,
    refresh_only: false,
    replace_addrs: [],
    speculative: context.stage !== "tf-apply",
    target_addrs: [],
    variables: {},
    organization: { name: owner },
    project: { id: "", name },
    workspace: {
      id: "",
      name: context.root,
      description: "",
      execution_mode: "agent",
      auto_apply: false,
      tags: [],
      working_directory: context.root,
      vcs_repo: { identifier: [owner, name].filter(Boolean).join("/"), display_identifier: [owner, name].filter(Boolean).join("/"), branch: "", ingress_submodules: false },
    },
  };
}

/** What the engine reads as `input`: the plan as it is, or `{plan, run}` with `input: hcp`. */
export function policyInput(policy: PolicySettings, planJson: string, context?: PolicyRunContext): string {
  const cost = context?.cost;
  const review = context?.review;
  const actor = context?.actor;
  const risk = context?.risk;
  if ((policy.input ?? "plan") !== "hcp") {
    if (!cost && !review && !actor && !risk) return planJson;
    // The plan JSON has no `cost`, `review`, `actor` or `risk` key of its own: they sit beside the plan's keys, where a policy reads `input.cost`, `input.review`, `input.actor` and `input.risk`.
    const plan = JSON.parse(planJson) as Record<string, unknown>;
    return JSON.stringify({ ...plan, ...(cost ? { cost } : {}), ...(review ? { review } : {}), ...(actor ? { actor } : {}), ...(risk ? { risk } : {}) });
  }
  const run = hcpRun(context ?? { root: "" });
  if (cost) run.cost_estimate = hcpCostEstimate(cost);
  return `{"plan":${planJson},"run":${JSON.stringify(run)}${cost ? `,"cost":${JSON.stringify(cost)}` : ""}${review ? `,"review":${JSON.stringify(review)}` : ""}${actor ? `,"actor":${JSON.stringify(actor)}` : ""}${risk ? `,"risk":${JSON.stringify(risk)}` : ""}}`;
}

/**
 * The engine's arguments for one input file: chant's argv (`gatePolicyArgv`), less the command, which is the binary
 * terragucci installed. `checks` is the directory of `conftestItemChecks`, which conftest reads beside the policy.
 */
export function policyArgs(policy: PolicySettings, path: string, file: string, checks?: string): string[] {
  const engine = regoEngine(policy);
  const namespace = engine === "opa" ? opaNamespace(policy) : policy.namespace;
  const settings: GatePolicySettings = { engine, ...(namespace ? { namespace } : {}) };
  return gatePolicyArgv(settings, { policy: path, input: file, ...(checks && engine === "conftest" ? { checks } : {}) }).slice(1);
}

/**
 * The deny rule chant's own conftest run adds beside a policy (chant's `checkGatePolicy`), which terragucci adds to
 * its run too: conftest skips a set item that is not a message (a number, `true`, `null`, an array, `""`, an object
 * whose `msg` is `""`), so a rule whose items are all such passes even when it matches. It gives one message for
 * each such item, and the root then fails.
 */
export const CONFTEST_ITEM_CHECK = "deny_chant_unread_item";

/**
 * The Rego of CONFTEST_ITEM_CHECK for each deny and violation rule conftest reads under `namespace` (every package
 * when unset), by package, as chant writes it; undefined when there is none or the source cannot be read. The rules
 * are named from the source (chant's `regoRules`), so the rule list is chant's.
 */
export function conftestItemChecks(path: string, namespace: string | undefined): Map<string, string> | undefined {
  const files = declaredRules(path);
  if (files === undefined) return undefined;
  const byPackage = new Map<string, Set<string>>();
  for (const { declared } of files) {
    for (const head of declared.heads) {
      const name = ruleName(head.rule);
      const pkg = head.rule.slice(0, head.rule.lastIndexOf("."));
      if ((namespace !== undefined && pkg !== namespace) || !DENY_RULE.test(name) || name === CONFTEST_ITEM_CHECK) continue;
      if (head.kind !== "set" && head.kind !== "collection") continue;
      (byPackage.get(pkg) ?? byPackage.set(pkg, new Set()).get(pkg)!).add(name);
    }
  }
  if (byPackage.size === 0) return undefined;
  const lit = (s: string): string => JSON.stringify(s);
  const out = new Map<string, string>();
  for (const [pkg, names] of [...byPackage].sort(([a], [b]) => (a < b ? -1 : 1))) {
    // The item goes through JSON so the type checker, which knows the rule's item type, refuses none of the tests.
    const each = (name: string): string => `some x in data.${pkg}[${lit(name)}]\n\titem := json.unmarshal(json.marshal(x))`;
    const bodies = [...names].sort().flatMap((name) => {
      const id = `${pkg}.${name}`;
      return [
        `${CONFTEST_ITEM_CHECK} contains sprintf("%s gives %s, an item that is not a message", [${lit(id)}, json.marshal(item)]) if {\n\t${each(name)}\n\tnot is_string(item)\n\tnot is_object(item)\n}`,
        `${CONFTEST_ITEM_CHECK} contains ${lit(`${id} gives "", an empty message`)} if {\n\t${each(name)}\n\titem == ""\n}`,
        `${CONFTEST_ITEM_CHECK} contains ${lit(`${id} gives an object whose msg is ""`)} if {\n\t${each(name)}\n\tis_object(item)\n\titem.msg == ""\n}`,
      ];
    });
    out.set(pkg, `package ${pkg}\n\nimport rego.v1\n\n${bodies.join("\n\n")}\n`);
  }
  return out;
}

/** The package the opa engine queries: the namespace, else `main`, else (with `input: hcp`) HCP's `terraform.policies`. */
export function opaNamespace(policy: PolicySettings): string {
  return policy.namespace ?? (policy.input === "hcp" ? "terraform.policies" : "main");
}

/** One `policy` block of an HCP Terraform `policies.hcl`. */
export interface HcpPolicy {
  name: string;
  /** The Rego query, such as `data.terraform.policies.public_buckets.deny`. */
  query: string;
  /** `advisory` (HCP's default) warns; `mandatory` denies; `hard-mandatory` denies and no override can pass it. */
  level: "advisory" | "mandatory" | "hard-mandatory";
}

/** The file HCP Terraform reads a policy set's policies and enforcement levels from. */
export const HCP_POLICY_FILE = "policies.hcl";

/**
 * The policies an HCP Terraform `policies.hcl` declares: each `policy "<name>"`
 * block's `query` and `enforcement_level`. A string is the reason the file
 * cannot be read, which fails the root; `undefined` means there is no file.
 */
export function hcpPolicySet(dir: string): HcpPolicy[] | string | undefined {
  const file = join(dir, HCP_POLICY_FILE);
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf-8").replace(/^\s*(#|\/\/).*$/gm, "");
  const out: HcpPolicy[] = [];
  for (const m of text.matchAll(/policy\s+"([^"]+)"\s*\{([^}]*)\}/g)) {
    const attrs = Object.fromEntries([...m[2].matchAll(/([A-Za-z_]+)\s*=\s*"((?:[^"\\]|\\.)*)"/g)].map((a) => [a[1], a[2].replace(/\\(.)/g, "$1")]));
    if (!attrs.query) return `${HCP_POLICY_FILE}: policy "${m[1]}" has no query`;
    const level = attrs.enforcement_level ?? "advisory";
    if (level !== "advisory" && level !== "mandatory" && level !== "hard-mandatory") return `${HCP_POLICY_FILE}: policy "${m[1]}" has enforcement_level ${level}; HCP Terraform reads advisory, mandatory or hard-mandatory`;
    out.push({ name: m[1], query: attrs.query, level });
  }
  if (out.length === 0) return `${HCP_POLICY_FILE} declares no policy block`;
  return out;
}

/** The policies of a `policies.hcl` that a check runs: every one, or those whose query is inside `namespace`. */
function hcpPoliciesToRun(set: HcpPolicy[], namespace: string | undefined): HcpPolicy[] {
  if (namespace === undefined) return set;
  const prefix = `data.${namespace}`;
  return set.filter((p) => p.query === prefix || p.query.startsWith(`${prefix}.`));
}

/** Run each policy of a `policies.hcl` by its own query: a mandatory policy's messages deny, an advisory one's warn. */
async function checkHcpSet(binary: string, set: HcpPolicy[], policy: PolicySettings, path: string, file: string, cwd: string, options: PolicyOptions, deadline: number, limit: number): Promise<PolicyVerdict> {
  const run = hcpPoliciesToRun(set, policy.namespace);
  if (run.length === 0) return { violations: [], error: `no policy in ${HCP_POLICY_FILE} has a query under data.${policy.namespace}` };
  const out: PolicyFindings = { violations: [], warnings: [], rules: [] };
  const hard: string[] = [];
  for (const p of run) {
    const r = await runRego(binary, ["eval", "--format", "json", "--strict-builtin-errors", "--data", path, "--input", file, p.query], cwd, options, deadline);
    const stopped = stoppedWhy(`opa (policy ${p.name})`, r, limit, EXEC_OUTPUT_LIMIT);
    if (stopped) return { violations: [], error: stopped };
    const answer = opaAnswer(r.stdout);
    if (answer === undefined) return { violations: [], error: `opa gave no verdict for policy ${p.name} (exit ${r.status}): ${engineSaid(r)}` };
    if (answer.value === undefined) return { violations: [], error: `policy ${p.name}: its query ${p.query} matches no rule` };
    const found = opaFindings(r.stdout, ruleId(p.query));
    if (found === undefined) return { violations: [], error: `policy ${p.name}: its query ${p.query} gives ${JSON.stringify(answer.value)}, not a set of messages` };
    if (found.problems?.length) return { violations: [], error: `policy ${p.name}: ${unreadValues("opa", found.problems)}` };
    // HCP reads the query's messages as the policy's result, whatever the rule is named; the level decides what they do.
    const messages = [...found.violations, ...found.warnings].map((m) => `${p.name}: ${m}`);
    (p.level === "advisory" ? out.warnings : out.violations).push(...messages);
    if (p.level !== "advisory") out.rules.push(...messages.map(() => p.name));
    if (p.level === "hard-mandatory" && messages.length > 0) hard.push(p.name);
  }
  return { violations: out.violations, ...ruleList(out.rules), ...hardList(hard), ...(out.warnings.length > 0 ? { warnings: out.warnings } : {}) };
}

/**
 * The Rego files the engines read under `path`, as chant's scanner reads them: every `.rego` file in it and its
 * subdirectories, dot entries and `_test.rego` files included, through links, each directory once. A path that is a
 * file is that file. Throws when the path cannot be read.
 */
export function policyRegoFiles(path: string, seen = new Set<string>()): string[] {
  if (!statSync(path).isDirectory()) return [path];
  const real = realpathSync(path);
  if (seen.has(real)) return [];
  seen.add(real);
  const out: string[] = [];
  for (const name of readdirSync(path).sort()) {
    const full = join(path, name);
    let dir: boolean;
    try {
      dir = statSync(full).isDirectory();
    } catch {
      continue;
    }
    if (dir) out.push(...policyRegoFiles(full, seen));
    else if (name.endsWith(".rego")) out.push(full);
  }
  return out;
}

/** Each Rego file under `path` (policyRegoFiles) with what chant's `regoRules` reads it to declare, or undefined when the path cannot be read. */
function declaredRules(path: string): { file: string; declared: RegoRules }[] | undefined {
  try {
    return policyRegoFiles(path).map((f) => ({ file: f, declared: regoRules(readFileSync(f, "utf-8")) }));
  } catch {
    return undefined;
  }
}

const ruleName = (rule: string): string => rule.slice(rule.lastIndexOf(".") + 1);

/** Whether an opa namespace names a rule the policy's source declares, not a package: opa then gives that rule's value, read as one deny rule's. */
export function namespaceIsRule(path: string, namespace: string | undefined): boolean {
  if (namespace === undefined) return false;
  return (declaredRules(path) ?? []).some((f) => f.declared.heads.some((h) => h.rule === namespace && h.kind !== "function"));
}

/**
 * The rule names an engine reads, given `policy.outcomes`: `deny`, `violation`
 * and `warn` for both; `hold` and `allow_unattended` only for opa, and only
 * when `outcomes` names them. conftest reads neither (terragucci#1584).
 */
export function countedRuleNames(engine: RegoEngine, outcomes: readonly PolicyOutcome[] | undefined): string[] {
  const more = engine === "opa" ? (["hold", "allow_unattended"] as const).filter((o) => outcomes?.includes(o)) : [];
  return ["deny", "violation", "warn", ...more];
}

/**
 * Why a deny or hold rule in a package the engine reads would pass even when it matches, as chant's
 * `gatePolicyUnreadRulesProblem` finds it: under opa an object rule; under conftest a deny or violation rule whose
 * value is not a set or an array, and any hold rule. Undefined when there is none or the path cannot be read.
 */
export function unreadRulesProblem(dir: string, engine: RegoEngine, namespace: string | undefined): string | undefined {
  const problem = gatePolicyUnreadRulesProblem(dir, { engine, ...(namespace !== undefined ? { namespace } : {}) });
  return problem?.replace(/^ci\.policy cannot read/, "terragucci cannot read");
}

/**
 * Why `dir` holds no rule the engine reads, or a rule it would pass even when it matches (`unreadRulesProblem`, which
 * is checked first), or undefined when neither, or when it cannot be read (the engine then says why). A rule counts
 * when its name is one of `countedRuleNames`, or one of them with a `_<name>` suffix, in a package the engine reads
 * (opa: the namespace and the packages one level under it, or the rule the namespace names; conftest: every package,
 * or the namespace when set), and the engine reads its kind: conftest a set rule, or a rule whose value is written as
 * an array or a set; opa any rule but a function or an object rule. A `default` head alone never matches, so it does
 * not count. The rules are read from the `.rego` source with chant's `regoRules`, over the files the engines read
 * (`policyRegoFiles`), so a rule that exists and does not match is no problem.
 *
 * `matched`: a hold or allow_unattended rule the settings read matched, so only the unread-rule check applies.
 */
export function rulesProblem(dir: string, engine: RegoEngine, namespace: string | undefined, outcomes?: readonly PolicyOutcome[], matched = false): string | undefined {
  const unread = unreadRulesProblem(dir, engine, namespace);
  if (unread || matched) return unread;
  const files = declaredRules(dir);
  if (files === undefined) return undefined;
  const names = countedRuleNames(engine, outcomes);
  const named = (name: string): boolean =>
    DENY_RULE.test(name) || WARN_RULE.test(name) || (names.includes("hold") && HOLD_RULE.test(name)) || (names.includes("allow_unattended") && ALLOW_RULE.test(name));
  const reads = (rule: string): boolean => {
    const pkg = rule.slice(0, rule.lastIndexOf("."));
    if (namespace === undefined || pkg === namespace) return true;
    return engine === "opa" && ((pkg.startsWith(`${namespace}.`) && !pkg.slice(namespace.length + 1).includes(".")) || rule === namespace);
  };
  const kindRead = (head: RegoHead): boolean => (engine === "conftest" ? head.kind === "set" || head.kind === "collection" : head.kind !== "function" && head.kind !== "object");
  const packages = new Set<string>();
  const unreadOutcomes = new Set<string>();
  for (const { declared } of files) {
    for (const p of declared.packages) packages.add(p);
    for (const head of declared.heads) {
      const name = ruleName(head.rule);
      if (!reads(head.rule) || head.kind === "function") continue;
      if (!head.default && named(name) && kindRead(head)) return undefined;
      if (HOLD_RULE.test(name) || ALLOW_RULE.test(name)) unreadOutcomes.add(name);
    }
  }
  const where = namespace === undefined ? "every package" : `package ${namespace}`;
  const listed = `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
  const kinds =
    engine === "conftest"
      ? "; conftest reads only set rules (deny contains msg if { ... }) and rules whose value is an array or a set"
      : "; opa reads set and complete rules, and no function or object rule";
  const has = packages.size === 0 ? "the policy directory holds no Rego package" : `the policy directory defines package${packages.size === 1 ? "" : "s"} ${[...packages].sort().join(", ")}`;
  const why = unreadOutcomes.size === 0 ? "" : `; a hold or allow_unattended rule (here ${[...unreadOutcomes].sort().join(", ")}) counts only with engine: opa and that outcome in policy.outcomes`;
  return `${has}, and none has a rule terragucci reads: ${engine} reads ${where}, and counts rules named ${listed}, or one of them with a _<name> suffix such as deny_public_bucket, other than a default alone${kinds}${why}`;
}

/** The engines that read the plan on stdin and print chant's plan verdict: no Rego of terragucci's. */
export type PlanEngine = "chant" | "choudoufu";

/** Whether an engine is a plan engine (`chant`, `choudoufu`), not one terragucci runs Rego through. */
export const isPlanEngine = (engine: PolicyEngine | undefined): engine is PlanEngine => !isRegoEngine(engine);

/** The command a plan engine is, in messages. */
const engineCommand = (engine: PlanEngine): string => (engine === "chant" ? "chant plan policy" : "choudoufu policy-check");

/** One finding of a plan verdict. */
interface PlanFinding {
  rule: string;
  resource: string;
  message: string;
}

/** Why `v` is not one finding `{rule, resource, message}`, or undefined when it is. */
function findingProblem(v: unknown, at: string): string | undefined {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return `${at} is not an object`;
  const keys = Object.keys(v);
  const extra = keys.filter((k) => k !== "rule" && k !== "resource" && k !== "message");
  if (extra.length) return `${at} has ${extra.map((k) => JSON.stringify(k)).join(", ")}, which terragucci does not read`;
  const f = v as Record<string, unknown>;
  if (typeof f.rule !== "string" || f.rule.trim() === "") return `${at}.rule is not a rule name`;
  if (typeof f.resource !== "string") return `${at}.resource is not a string`;
  if (typeof f.message !== "string" || f.message.trim() === "") return `${at}.message is not a message`;
  return undefined;
}

/**
 * The first key an object in a JSON document holds twice, with the path of
 * that object (`""` for the document itself), or undefined. `text` must parse: JSON.parse keeps the last of
 * two equal keys, so `{"denials":[...],"denials":[]}` would read as a pass.
 */
export function duplicateJsonKey(text: string): { key: string; at: string } | undefined {
  type Frame = { kind: "object"; keys: Set<string>; expectKey: boolean; key?: string; at: string } | { kind: "array"; index: number; at: string };
  const stack: Frame[] = [];
  const childAt = (): string => {
    const top = stack[stack.length - 1];
    if (!top) return "";
    return top.kind === "object" ? (top.at ? `${top.at}.${top.key}` : `${top.key}`) : `${top.at}[${top.index}]`;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top?.kind === "object" && top.expectKey) {
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (top.keys.has(key)) return { key, at: top.at };
        top.keys.add(key);
        top.key = key;
        top.expectKey = false;
      }
      i = j;
    } else if (c === "{") {
      stack.push({ kind: "object", keys: new Set(), expectKey: true, at: childAt() });
    } else if (c === "[") {
      stack.push({ kind: "array", index: 0, at: childAt() });
    } else if (c === "}" || c === "]") {
      stack.pop();
    } else if (c === ",") {
      const top = stack[stack.length - 1];
      if (top?.kind === "object") top.expectKey = true;
      else if (top?.kind === "array") top.index++;
    }
  }
  return undefined;
}

/**
 * A plan verdict, `{"denials":[{rule,resource,message}],"warnings":[...]}`,
 * exactly: one JSON document, both arrays, nothing else, and no key twice in
 * any object. Anything more or less is the reason it does not conform, which
 * fails the root.
 */
export function planVerdict(stdout: string): { denials: PlanFinding[]; warnings: PlanFinding[] } | { problem: string } {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout);
  } catch {
    return { problem: stdout.trim() === "" ? "it printed nothing" : "what it printed is not one JSON document" };
  }
  const twice = duplicateJsonKey(stdout);
  if (twice) return { problem: `its verdict holds the key ${JSON.stringify(twice.key)} twice in ${twice.at === "" ? "the document" : twice.at}, and terragucci reads no verdict that could be read two ways` };
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return { problem: "what it printed is not a JSON object" };
  const extra = Object.keys(doc).filter((k) => k !== "denials" && k !== "warnings");
  if (extra.length) return { problem: `its verdict has ${extra.map((k) => JSON.stringify(k)).join(", ")}, which terragucci does not read` };
  const d = doc as { denials?: unknown; warnings?: unknown };
  if (!Array.isArray(d.denials) || !Array.isArray(d.warnings)) return { problem: "its verdict lacks the denials and warnings arrays" };
  for (const [name, list] of [["denials", d.denials], ["warnings", d.warnings]] as const) {
    for (let i = 0; i < list.length; i++) {
      const problem = findingProblem(list[i], `${name}[${i}]`);
      if (problem) return { problem: `its verdict's ${problem}` };
    }
  }
  return { denials: d.denials as PlanFinding[], warnings: d.warnings as PlanFinding[] };
}

/** The characters a plan engine's rule id keeps as they are; every other one is escaped. */
const RULE_ID_SAFE = /^[A-Za-z0-9_.:/-]$/u;

/**
 * A plan engine's rule as the report and the ledger name it: one word (no
 * space or comma, since a rule id is split at commas and given as
 * `--rule <id>`), and one id for one rule. Every character outside letters,
 * digits and `_ . : / -` is written as `%` and its UTF-8 bytes in hex, `%`
 * itself among them, so two distinct rules never share an id
 * (terragucci#1583). chant's rule is the policy's name (`file_permission`);
 * choudoufu's `.policy.hcl` rule, `f.policy.hcl: resource_policy "t" "l"`,
 * becomes `f.policy.hcl:%20resource_policy%20%22t%22%20%22l%22`.
 */
export const planRuleId = (rule: string): string =>
  [...rule].map((c) => (RULE_ID_SAFE.test(c) ? c : [...Buffer.from(c, "utf-8")].map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join(""))).join("");

/**
 * Why a plan engine's denials are hard-mandatory, or undefined for a Rego
 * engine: the verdict `chant plan policy` and `choudoufu policy-check` print
 * carries no enforcement level, so terragucci cannot tell a denial its author
 * meant to be overridable from one that is not, and treats every one as not
 * (terragucci#1583).
 */
export function planEngineHardWhy(engine: string | undefined): string | undefined {
  return engine === "chant" || engine === "choudoufu" ? `engine ${engine} reports no enforcement level, so terragucci reads every denial it gives as hard-mandatory` : undefined;
}

/** A finding as the report shows it: the resource it is about, then the engine's message. */
const findingText = (f: PlanFinding): string => (f.resource.trim() ? `${f.resource}: ${f.message}` : f.message);

/**
 * What a plan engine wrote on stderr, without colour or box drawing: the text
 * an error carries. choudoufu writes each diagnostic in a box (`╷ … ╵`), its
 * experimental warning among them on every run; when a box holds an error,
 * the error boxes alone are kept.
 */
export function planEngineSaid(stderr: string): string {
  const plain = stderr.replace(/\u001b\[[0-9;]*m/g, "");
  const boxes = plain.split(/^╷.*$/mu).map((b) => b.replace(/^╵.*$/mu, ""));
  const errors = boxes.filter((b) => /^[│\s]*Error: /mu.test(b));
  return (errors.length > 0 ? errors.join("\n") : plain)
    .split("\n")
    .map((l) => l.replace(/^[\s│╷╵]+/u, "").trimEnd())
    .filter((l) => l !== "")
    .join(" ")
    .slice(0, 2000);
}

/** The chant CLI installed with terragucci, or why `chant plan policy` cannot run with it. */
export function installedChant(from: string = import.meta.url): { cli: string } | { error: string } {
  let dir: string;
  try {
    dir = dirname(createRequire(from).resolve("@intentius/chant"));
  } catch (e) {
    return { error: `chant is not installed beside terragucci: ${(e as Error).message.split("\n")[0]}` };
  }
  for (;;) {
    const file = join(dir, "package.json");
    if (existsSync(file)) {
      const pkg = JSON.parse(readFileSync(file, "utf-8")) as { name?: string; version?: string; bin?: string | Record<string, string> };
      if (pkg.name === "@intentius/chant") {
        const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.chant;
        const cli = bin ? join(dir, bin) : undefined;
        if (!cli || !existsSync(cli)) return { error: `the chant installed with terragucci (${pkg.version}) has no chant command` };
        if (!existsSync(join(dir, "dist", "plan-policy", "command.js")) && !existsSync(join(dir, "src", "plan-policy", "command.ts"))) return { error: `the chant installed with terragucci (${pkg.version}) has no \`chant plan policy\`` };
        return { cli };
      }
    }
    const up = dirname(dir);
    if (up === dir) return { error: "chant is not installed beside terragucci: no @intentius/chant package.json above its entry" };
    dir = up;
  }
}

/**
 * The command a plan engine runs for one root: for chant, this Node and the
 * chant CLI installed with terragucci; for choudoufu, the choudoufu the
 * roots plan with (`options.choudoufu`, the job's binary), asked first
 * whether it has `policy-check`, and none when they plan with another.
 * Nothing is downloaded. Throws with the reason, which fails every root.
 */
export async function planEngineBinary(engine: PlanEngine, repo: string, options: PolicyOptions = {}): Promise<string> {
  if (engine === "chant") {
    if (options.chant) return options.chant;
    const found = installedChant();
    if ("error" in found) throw new Error(`engine: chant cannot run: ${found.error}`);
    return found.cli;
  }
  // The roots' own choudoufu checks their plans; with none, terragucci cannot tell which release would (terragucci#1590).
  const bin = options.choudoufu;
  if (!bin) throw new Error("engine: choudoufu cannot run: it checks each plan with the choudoufu that plans the roots, and they do not plan with choudoufu, so terragucci cannot tell which release would check; set binary: choudoufu");
  const pipe = options.pipe ?? defaultPolicyPipe;
  const limit = options.timeoutMs ?? PLAN_ENGINE_TIMEOUT_MS;
  const help = await pipe(bin, ["policy-check", "-help"], repo, "", limit);
  if (help.timedOut) throw new Error(`engine: choudoufu cannot run: \`${bin} policy-check -help\` did not finish within ${Math.round(limit / 1000)}s`);
  if (help.signal) throw new Error(`engine: choudoufu cannot run: \`${bin} policy-check -help\` was killed by ${help.signal}`);
  if (help.status === null) throw new Error(`engine: choudoufu cannot run: ${bin} is not installed or cannot be started (${planEngineSaid(help.stderr) || "no message"}); terragucci runs the choudoufu the roots plan with, and downloads none for policy`);
  if (!/-policies\b/.test(`${help.stdout}\n${help.stderr}`)) {
    const version = await pipe(bin, ["version"], repo, "", limit);
    const shown = planEngineSaid(version.stdout).split(" on ")[0] || "an unknown version";
    throw new Error(`engine: choudoufu cannot run: ${bin} (${shown}) has no policy-check command, so it is older than engine: choudoufu needs; install a choudoufu release with policy-check`);
  }
  return bin;
}

/**
 * Run a plan engine over one plan and read its verdict. chant exits 0 when
 * the policies ran, denying or not; choudoufu exits 0 with no denial and 1
 * with a document that denies. Every other case (an exit with no document, a
 * document that does not conform or disagrees with the exit, the time limit)
 * is an error naming the engine and carrying what it said.
 */
async function checkPlanEngine(engine: PlanEngine, binary: string, policy: PolicySettings, repo: string, planJson: string, options: PolicyOptions): Promise<PolicyVerdict> {
  const path = resolve(repo, policy.path ?? "policy");
  const pipe = options.pipe ?? defaultPolicyPipe;
  const limit = options.timeoutMs ?? PLAN_ENGINE_TIMEOUT_MS;
  const [file, args] = engine === "chant"
    ? [process.execPath, [binary, "plan", "policy", path]]
    : [binary, ["policy-check", `-policies=${path}`, ...(policy.namespace ? [`-policy-package=${policy.namespace}`] : []), "-json"]];
  // The engine runs in an empty temporary directory, so nothing in the checkout is read as its working directory's.
  const cwd = mkdtempSync(join(tmpdir(), "terragucci-planengine-"));
  let r: PolicyPipeRun;
  try {
    r = await pipe(file, args, cwd, planJson, limit);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  const command = engineCommand(engine);
  const said = planEngineSaid(r.stderr);
  const stopped = stoppedWhy(command, r, limit, PLAN_ENGINE_OUTPUT_LIMIT);
  if (stopped) return { violations: [], error: stopped };
  if (r.status === null) return { violations: [], error: `${command} could not be started: ${said || "no message"}` };
  const failed = (why: string): PolicyVerdict => ({ violations: [], error: `${command} ${why}${said ? `: ${said}` : ""}` });
  // No document: the engine could not run the policy (a missing file, a load or parse error, a policy that threw).
  if (r.stdout.trim() === "") return failed(r.status === 0 ? "exited 0 and printed no verdict" : `could not run the policy (exit ${r.status})`);
  const verdict = planVerdict(r.stdout);
  if ("problem" in verdict) return failed(`exited ${r.status}, and ${verdict.problem}`);
  const denies = verdict.denials.length > 0;
  const agrees = engine === "chant" ? r.status === 0 : r.status === (denies ? 1 : 0);
  if (!agrees) return failed(`exited ${r.status} with ${verdict.denials.length} denial${verdict.denials.length === 1 ? "" : "s"}, which its contract does not have`);
  // Every denial is hard: the verdict has no enforcement level to say otherwise (planEngineHardWhy).
  const rules = verdict.denials.map((d) => planRuleId(d.rule));
  return {
    violations: verdict.denials.map(findingText),
    ...ruleList(rules),
    ...hardList(rules),
    ...(verdict.warnings.length > 0 ? { warnings: verdict.warnings.map(findingText) } : {}),
  };
}

/**
 * Why settings `terragucci config check` refuses with a plan engine reached
 * the check all the same, or undefined: `input: hcp`, and a `namespace` with
 * engine `chant`. A check that met them fails closed.
 */
export function planEngineSettingsProblem(policy: PolicySettings): string | undefined {
  if (!isPlanEngine(policy.engine)) return undefined;
  if (policy.input === "hcp") return `engine: ${policy.engine} reads the bare plan, and input: hcp builds HCP Terraform's {plan, run} for Rego; leave input out`;
  if (policy.engine === "chant" && policy.namespace !== undefined) return "engine: chant runs TypeScript plan policies, which have no Rego package; leave namespace out";
  return undefined;
}

/**
 * Whether a TypeScript policy may import from the repo's `node_modules`: only
 * when the policy itself is read from the checkout because there is no base
 * (a push, a schedule, a repository's first commit). A policy read from the
 * base or from a shared `source` imports from terragucci's own install alone,
 * so a pull request cannot commit a lexicon that decides the base policy's
 * verdict (terragucci#1581). A base that is named and cannot be read is not
 * "no base": `trustedPolicy` fails every root on it before this is asked.
 */
export function repoModulesTrusted(base: string | undefined, resolved: { from: "checkout" | "base"; settings: PolicySettings }): boolean {
  return (base === undefined || isEmptyBase(base)) && resolved.from === "checkout" && !resolved.settings.source;
}

/**
 * Why a policy path the engine would read holds a colon, or undefined. opa
 * (and conftest, and choudoufu's Rego through opa) reads the text before a
 * colon in a data path as a prefix, and loads the rest from its working
 * directory, not the policy directory. `config check` refuses it too.
 */
export function colonProblem(engine: PolicyEngine | undefined, dir: string, shown: string): string | undefined {
  if (engine === "chant" || !dir.includes(":")) return undefined;
  return `the policy path ${shown} holds a colon, which ${engine ?? "conftest"} reads as a prefix and not as part of the directory's name; rename it without one`;
}

/** The directory under `dir`, or above it up to `top`, whose `node_modules` holds the terraform lexicon, if any. */
function lexiconModulesAbove(dir: string, top: string): string | undefined {
  for (let d = dir; ; d = dirname(d)) {
    const modules = join(d, "node_modules");
    if (existsSync(join(modules, "@intentius", "chant-lexicon-terraform", "package.json"))) return modules;
    if (d === top || dirname(d) === d || !d.startsWith(top)) return undefined;
  }
}

/** The `node_modules` terragucci's own chant is installed in, where the terraform lexicon and esbuild sit beside it. */
export function ownModules(from: string = import.meta.url): string | undefined {
  const found = installedChant(from);
  if ("error" in found) return undefined;
  // <modules>/@intentius/chant/bin/chant
  return dirname(dirname(dirname(dirname(found.cli))));
}

/** Why a TypeScript policy given as one file at the repository root is refused, by `config check` too. */
export function rootPolicyFileProblem(path: string): string {
  return `policy.path ${path} is a file at the repository root, and terragucci copies a policy file's directory with it, which would be the whole repository; put the policy in a directory, such as policy/${basename(path)}`;
}

/** Where a staged TypeScript policy's imports resolve from (stageChantPolicy). */
export interface StagedChantPolicy {
  /** The settings to run, `path` pointing into the staged copy. */
  policy: PolicySettings;
  /** The `node_modules` the copy links to: terragucci's own, or the repo's when that may be read and holds the lexicon; undefined when none was found. */
  modules?: string;
  /** `repo` or `terragucci`, for the log. */
  from?: "repo" | "terragucci";
  cleanup: () => void;
}

/** What `stageChantPolicy` may read besides the policy. */
export interface ChantStageOptions {
  /** Whether the repo's `node_modules` may be linked (repoModulesTrusted). Default false: terragucci's own install only. */
  repoModules?: boolean;
}

/**
 * Copy a TypeScript policy into a temporary directory beside a `node_modules`
 * link, so its `@intentius/chant-lexicon-terraform/plan-policy` import
 * resolves wherever the policy came from (the checkout, the base's copy, a
 * shared `source`) and nothing is written into the repo. The link is
 * terragucci's own install, where the lexicon sits at the version of the
 * chant that runs it (terragucci#1580). With `repoModules` (a policy read
 * from the checkout because there is no base, repoModulesTrusted), the repo's
 * `node_modules` wins when one at or above the policy path holds the lexicon;
 * otherwise the checkout's `node_modules` is never read (terragucci#1581).
 * A directory is copied whole, less `node_modules` and dot entries; a file
 * with its directory, so its relative imports come along. A `package.json`
 * and a `tsconfig.json` of terragucci's sit beside the copy, so the bundler's
 * walk up from the policy stops there and reads nothing above the temporary
 * directory.
 */
export function stageChantPolicy(repo: string, policy: PolicySettings, shownPath: string, own: string | undefined = ownModules(), options: ChantStageOptions = {}): StagedChantPolicy {
  const source = resolve(repo, policy.path ?? "policy");
  const isFile = existsSync(source) && statSync(source).isFile();
  const from = isFile ? dirname(source) : source;
  const top = resolve(repo);
  // A file's directory is copied with it: at the repository root that is the whole repository (terragucci#1582).
  if (isFile && from === top) throw new Error(rootPolicyFileProblem(shownPath));
  const repoModules = options.repoModules ? (lexiconModulesAbove(resolve(repo, shownPath), top) ?? lexiconModulesAbove(top, top)) : undefined;
  const modules = repoModules ?? own;
  const dest = mkdtempSync(join(tmpdir(), "terragucci-chantpolicy-"));
  const cleanup = () => rmSync(dest, { recursive: true, force: true });
  try {
    const copy = join(dest, "policy");
    cpSync(from, copy, { recursive: true, filter: (src) => src === from || (basename(src) !== "node_modules" && !basename(src).startsWith(".")) });
    writeFileSync(join(dest, "package.json"), `${JSON.stringify({ private: true, description: "terragucci's staged copy of a TypeScript plan policy" })}\n`);
    writeFileSync(join(dest, "tsconfig.json"), "{}\n");
    if (modules) symlinkSync(modules, join(dest, "node_modules"), "dir");
    return { policy: { ...policy, path: isFile ? join(copy, basename(source)) : copy }, ...(modules ? { modules, from: repoModules ? "repo" : "terragucci" } : {}), cleanup };
  } catch (e) {
    cleanup();
    throw e;
  }
}

/** Check one plan. `planJson` is the unredacted `show -json` text; `context` fills `input.run` with `input: hcp`. */
export async function checkPlan(binary: string, policy: PolicySettings, repo: string, planJson: string, options: PolicyOptions = {}, context?: PolicyRunContext): Promise<PolicyVerdict> {
  // chant and choudoufu read the bare plan, and give denials and warnings alone: no input.run, cost, review, actor or risk, no holds, no allow_unattended.
  if (isPlanEngine(policy.engine)) return checkPlanEngine(policy.engine, binary, policy, repo, planJson, options);
  // conftest and opa have the time limit chant and choudoufu have, across every run for this root.
  const limit = options.timeoutMs ?? PLAN_ENGINE_TIMEOUT_MS;
  const deadline = Date.now() + limit;
  const dir = mkdtempSync(join(tmpdir(), "terragucci-policy-"));
  const file = join(dir, "plan.json");
  const path = resolve(repo, policy.path ?? "policy");
  const engine = policy.engine ?? "conftest";
  try {
    writeFileSync(file, policyInput(policy, planJson, context));
    const opa = engine === "opa";
    // An HCP policy set's policies.hcl names each policy's query and enforcement level; opa runs them as HCP does.
    if (opa && policy.input === "hcp") {
      const set = hcpPolicySet(path);
      if (typeof set === "string") return { violations: [], error: set };
      if (set && outcomesBeyondDeny(policy)) return { violations: [], error: `policy.outcomes names ${outcomesBeyondDeny(policy)}, read from the namespace's package, and ${HCP_POLICY_FILE} runs each policy's own query; keep hold and allow_unattended rules out of a policy set, or drop them from outcomes` };
      if (set) return await checkHcpSet(binary, set, policy, path, file, dir, options, deadline, limit);
    }
    // Under conftest, the check chant's own conftest run adds, of the set items conftest would skip, runs beside the policy.
    const itemChecks = opa ? undefined : conftestItemChecks(path, policy.namespace);
    let checks: string | undefined;
    if (itemChecks) {
      checks = join(dir, "item-checks");
      mkdirSync(checks);
      [...itemChecks.values()].forEach((rego, i) => writeFileSync(join(checks!, `items_${i}.rego`), rego));
    }
    // The engine runs in the temporary directory, not the checkout: conftest reads a conftest.toml in its working
    // directory (data, parser, ignore), and a pull request must not be able to add one that changes the verdict.
    const r = await runRego(binary, policyArgs(policy, path, file, checks), dir, options, deadline);
    const stopped = stoppedWhy(engine, r, limit, EXEC_OUTPUT_LIMIT);
    if (stopped) return { violations: [], error: stopped };
    // chant reads the namespace's package and the packages one level under it: with input: hcp and no namespace, each package under terraform.policies is one policy of the set.
    const found = opa ? opaFindings(r.stdout, opaNamespace(policy), { rule: namespaceIsRule(path, opaNamespace(policy)) }) : conftestFindings(r.stdout);
    if (found === undefined) return { violations: [], error: `${engine} gave no verdict (exit ${r.status}): ${engineSaid(r)}` };
    const skipped = found.violations.filter((_m, i) => ruleName(found.rules[i] ?? "") === CONFTEST_ITEM_CHECK);
    if (checks && skipped.length > 0) {
      return {
        violations: [],
        error: `conftest skips ${skipped.length === 1 ? "a set item" : "set items"} that ${skipped.length === 1 ? "is" : "are"} not a message, and passes the rule even when it matches: ${skipped.join("; ")}. A deny or violation item is read when it is a non-empty string or an object with a non-empty string msg; write it as deny contains msg if { ... } with msg a string`,
      };
    }
    if (found.problems?.length) return { violations: [], error: unreadValues(engine, found.problems) };
    // conftest exits 1 on a denial and 2 or more when it could not run; opa exits 0 or 1 on a query it ran.
    if (found.violations.length === 0 && r.status !== 0) return { violations: [], error: `${engine} exited ${r.status}: ${r.stderr.trim().split("\n").slice(-3).join(" ")}` };
    // hold and allow_unattended count only when policy.outcomes, read at base, names them.
    const holds = policy.outcomes?.includes("hold") && found.holds?.length ? { holds: found.holds } : {};
    const allows = policy.outcomes?.includes("allow_unattended") && found.allows?.length ? { allows: [...new Set(found.allows)].sort() } : {};
    // A policy that passes only because no rule exists for the engine to read is not a pass (#1577); a hold or
    // allow_unattended rule counts only where the settings read it (#1584); and a deny or hold rule the engine would
    // pass even when it matches is no pass either, whatever else matched (#1591).
    if (found.violations.length === 0) {
      const problem = rulesProblem(path, engine, opa ? opaNamespace(policy) : policy.namespace, policy.outcomes, Boolean(holds.holds || allows.allows));
      if (problem) return { violations: [], error: problem };
    }
    // A rule annotated hard-mandatory in the Rego denies like any other, and no override can pass it.
    const annotated = hardMandatoryRules(path);
    const hard = found.rules.filter((id) => annotated.has(id));
    return { violations: found.violations, ...ruleList(found.rules), ...hardList(hard), ...(found.warnings.length > 0 ? { warnings: found.warnings } : {}), ...holds, ...allows };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The error for deny or hold rules whose value is a shape no check reads (chant's `problems`), such as an object. */
const unreadValues = (engine: string, problems: string[]): string =>
  `${engine} gave ${problems.length === 1 ? "a rule value" : "rule values"} terragucci does not read: ${problems.join("; ")}. A deny, violation or hold rule is read when its value is a set or an array of messages, true, or a message; write it as deny contains msg if { ... }`;

/** The outcomes besides deny that `policy.outcomes` names, in words, or undefined when it names none. */
const outcomesBeyondDeny = (policy: PolicySettings): string | undefined => {
  const more = (policy.outcomes ?? []).filter((o) => o !== "deny");
  return more.length ? more.join(" and ") : undefined;
};

/** A verdict's `rules`: each id once, sorted; nothing when no rule denied. */
const ruleList = (rules: string[]): { rules?: string[] } => (rules.length > 0 ? { rules: [...new Set(rules)].sort() } : {});

/** A verdict's `hard`: each hard-mandatory rule that denied, once, sorted; nothing when none did. */
const hardList = (rules: string[]): { hard?: string[] } => (rules.length > 0 ? { hard: [...new Set(rules)].sort() } : {});

/** What a Rego rule carries to be hard-mandatory: this comment on the line above its head (more comment lines may sit between). */
const HARD_ANNOTATION = /^\s*#\s*terragucci:\s*hard-mandatory(?![\w-])/;

/**
 * The ids (`<package>.<rule>`, as an override names them) of the rules under
 * `dir` annotated `# terragucci: hard-mandatory` on the line above their head.
 * The annotation marks the rule name in its package, so every body of
 * `deny_x` shares it.
 */
export function hardMandatoryRules(dir: string): Set<string> {
  const ids = new Set<string>();
  for (const { text } of regoFiles(dir)) {
    const pkg = /^\s*package\s+(\S+)/m.exec(text)?.[1];
    if (!pkg) continue;
    let marked = false;
    for (const line of text.split("\n")) {
      if (HARD_ANNOTATION.test(line)) marked = true;
      else if (/^\s*#/.test(line)) continue;
      else {
        const head = marked ? /^\s*(?:default\s+)?([A-Za-z_][A-Za-z0-9_]*)/.exec(line)?.[1] : undefined;
        if (head && !/^package$|^import$/.test(head)) ids.add(`${pkg}.${head}`);
        marked = false;
      }
    }
  }
  return ids;
}

/** Every rule id the policy under `dir` declares hard-mandatory: Rego annotations, and the policies of a `policies.hcl` at that level. */
export function declaredHardMandatory(dir: string): Set<string> {
  const ids = hardMandatoryRules(dir);
  const set = hcpPolicySet(dir);
  if (Array.isArray(set)) for (const p of set) if (p.level === "hard-mandatory") ids.add(p.name);
  return ids;
}

/** The error a failed root carries, which the report and the note show as the reason. */
export function describeVerdict(engine: string, v: PolicyVerdict): string {
  if (v.error) return `policy could not be checked, so the root fails: ${v.error}`;
  const why = planEngineHardWhy(engine);
  const hard = v.hard?.length ? `\n${v.hard.join(", ")} ${v.hard.length === 1 ? "is" : "are"} hard-mandatory${why ? ` (${why})` : ""}: no override, approval or agent action can pass ${v.hard.length === 1 ? "it" : "them"}` : "";
  return `policy violation (${engine}):\n${v.violations.map((m) => `- ${m}`).join("\n")}${hard}`;
}

/** A verdict as the report keeps it under the root. */
export function rootPolicy(v: PolicyVerdict): ReportRootPolicy {
  const result = v.error !== undefined ? "error" : v.violations.length > 0 ? "denied" : "passed";
  const held = [...new Set((v.holds ?? []).map((h) => h.rule))].sort();
  return {
    result,
    denials: v.violations,
    ...(v.rules?.length ? { rules: v.rules } : {}),
    ...(v.hard?.length ? { hard_mandatory: v.hard } : {}),
    warnings: v.warnings ?? [],
    ...(v.error !== undefined ? { error: v.error } : {}),
    ...(held.length ? { held_by: held, holds: (v.holds ?? []).map((h) => h.message) } : {}),
    ...(v.allows?.length ? { allowed_by: v.allows } : {}),
  };
}

/** Every `.rego` file the engines read under `path` (policyRegoFiles: a file path is that file) that is not a test, with its text; none when it cannot be read. */
function regoFiles(path: string): { file: string; text: string }[] {
  try {
    return policyRegoFiles(path)
      .filter((f) => !f.endsWith("_test.rego"))
      .map((file) => ({ file, text: readFileSync(file, "utf-8") }));
  } catch {
    return [];
  }
}

/** A rule head that counts: `deny`, `violation`, `warn` and their `_<name>` forms, at the start of a line. */
const COUNTED_HEAD = /^\s*(?:default\s+)?(deny|violation|warn)(_[A-Za-z0-9]+)*\b/m;
/** With engine opa and `hold` or `allow_unattended` in `policy.outcomes`, that outcome's rule heads count too. */
const OUTCOME_HEADS = /^\s*(?:default\s+)?(hold|allow_unattended)(_[A-Za-z0-9]+)*\b/gm;

/**
 * Why the namespace the engine reads matches nothing: no Rego file under
 * `dir` declares that package (a child package too, for opa's HCP default),
 * or none of its files has a `deny`, `violation` or `warn` rule. Undefined
 * when it matches, when conftest reads every namespace, or when a package
 * name is written in a form this does not parse. `shown` names the
 * directory in the message.
 */
export function namespaceProblem(policy: PolicySettings, dir: string, shown: string): string | undefined {
  const engine = policy.engine ?? "conftest";
  if (engine === "conftest" && policy.namespace === undefined) return undefined;
  if (engine === "opa" && policy.input === "hcp" && existsSync(join(dir, HCP_POLICY_FILE))) return undefined;
  const target = engine === "opa" ? opaNamespace(policy) : policy.namespace!;
  const nested = engine === "opa" && policy.input === "hcp" && policy.namespace === undefined;
  const packages = new Map<string, boolean>();
  for (const { text } of regoFiles(dir)) {
    const m = /^\s*package\s+(\S+)/m.exec(text);
    if (!m) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(m[1])) return undefined;
    // hold and allow_unattended count only for opa, each when policy.outcomes names it (#1584).
    const counts = COUNTED_HEAD.test(text) || (engine === "opa" && [...text.matchAll(OUTCOME_HEADS)].some((m) => policy.outcomes?.includes(m[1] as PolicyOutcome) === true));
    packages.set(m[1], (packages.get(m[1]) ?? false) || counts);
  }
  const matched = [...packages.keys()].filter((p) => p === target || (nested && p.startsWith(`${target}.`)));
  const named = nested ? `package ${target} or a package under it` : `package ${target}`;
  const known = packages.size > 0 ? ` (the packages there: ${[...packages.keys()].sort().join(", ")})` : "";
  if (matched.length === 0) return `the namespace ${target} matches no policy: no Rego file in ${shown} declares ${named}${known}`;
  if (!matched.some((p) => packages.get(p))) return `the namespace ${target} matches no rule: ${named} in ${shown} has no deny, violation or warn rule`;
  return undefined;
}

/** Every sensitive value in a plan, as text, longest first: what `redactPlan` replaces. */
export function sensitiveTexts(plan: unknown): string[] {
  const found = new Set<string>();
  const leaves = (v: unknown) => {
    if (typeof v === "string") {
      if (v !== "") found.add(v);
    } else if (typeof v === "number") {
      found.add(String(v));
    } else if (v !== null && typeof v === "object") {
      found.add(JSON.stringify(v));
      for (const c of Object.values(v)) leaves(c);
    }
  };
  const walk = (orig: unknown, red: unknown) => {
    if (red === REDACTED && orig !== REDACTED) return leaves(orig);
    if (orig === null || typeof orig !== "object" || red === null || typeof red !== "object") return;
    for (const k of Object.keys(orig)) walk((orig as Record<string, unknown>)[k], (red as Record<string, unknown>)[k]);
  };
  walk(plan, redactPlan(plan).plan);
  return [...found].sort((a, b) => b.length - a.length);
}

/** `text` with every sensitive value replaced, as the stored plan has it. */
export function redactText(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (out.includes(s)) out = out.split(s).join(REDACTED);
  return out;
}

/** A verdict whose messages carry no sensitive value of the plan it judged. */
export function redactVerdict(v: PolicyVerdict, plan: unknown): PolicyVerdict {
  const secrets = sensitiveTexts(plan);
  if (secrets.length === 0) return v;
  const clean = (m: string) => redactText(m, secrets);
  return {
    violations: v.violations.map(clean),
    ...(v.rules ? { rules: v.rules } : {}),
    ...(v.hard ? { hard: v.hard } : {}),
    ...(v.warnings ? { warnings: v.warnings.map(clean) } : {}),
    ...(v.error !== undefined ? { error: clean(v.error) } : {}),
    ...(v.holds ? { holds: v.holds.map((h) => ({ rule: h.rule, message: clean(h.message) })) } : {}),
    ...(v.allows ? { allows: v.allows } : {}),
  };
}

/** Whether the policy path exists in the repo, so a typo fails loudly and not as a pass. */
export function policyPathExists(policy: PolicySettings, repo: string): boolean {
  return existsSync(resolve(repo, policy.path ?? "policy"));
}

/** What `trustedPolicy` hands the check: the settings to run, and a cleanup for the base copy it made. */
export interface TrustedPolicy {
  policy: PolicySettings;
  /** Set when the policy could not be read from the base; every root fails with it. */
  error?: string;
  /** Where the policy key came from, for the log. */
  from: "checkout" | "base";
  /** With `source:`, the commit of the shared repo the Rego was read at. */
  sourceCommit?: string;
  cleanup: () => void;
}

/** A URL with any user name and password taken out, for a log line or an error. */
export function shownUrl(url: string): string {
  return url.replace(/^([a-z+]+:\/\/)[^/@]*@/, "$1");
}

/**
 * Fetch `policy.source` at its ref through chant (chant#4613), and copy its
 * policy directory into a temporary directory: the settings with `path`
 * pointing at it, and the commit read. A source that cannot be fetched, or
 * has no such directory at that ref, is an error that fails every root.
 */
export function fetchPolicySource(policy: PolicySettings, from: TrustedPolicy["from"]): TrustedPolicy {
  const own: TrustedPolicy = { policy, from, cleanup: () => {} };
  const ci = policySourceOf(policy);
  if (!ci) return { ...own, error: `policy.source ${policy.source} is not git+https://<host>/<path>@<ref>` };
  const shown = `${shownUrl(ci.repo)}@${ci.ref}`;
  const got = fetchGatePolicySource(ci);
  if ("error" in got) return { ...own, error: `could not read the policy from ${shown}: ${got.error.replace(/^ci\.policy\.source: could not read \S+: /, "")}` };
  const path = ci.path ?? "policy";
  if (got.tree.stat(path) !== "dir") {
    got.cleanup();
    return { ...own, error: `could not read the policy from ${shown}: the policy directory ${policy.path ?? "policy"} does not exist at ${ci.ref}` };
  }
  const dest = mkdtempSync(join(tmpdir(), "terragucci-policysource-"));
  try {
    copyTree(got.tree, path, join(dest, path));
  } finally {
    got.cleanup();
  }
  return { policy: { ...policy, path: join(dest, path) }, from, sourceCommit: got.source.commit, cleanup: () => rmSync(dest, { recursive: true, force: true }) };
}

/** terragucci's `policy.source` and `policy.path` as chant's `ci.policy.source` (chant#4613). */
export const ciPolicySource = policySourceOf;

/** Copy the tree under `dir` into `dest`; the file count. */
function copyTree(tree: WorkspaceTree, dir: string, dest: string): number {
  let count = 0;
  for (const e of tree.list(dir) ?? []) {
    const at = `${dir}/${e.name}`;
    if (e.type === "dir") count += copyTree(tree, at, join(dest, e.name));
    else {
      mkdirSync(dest, { recursive: true });
      writeFileSync(join(dest, e.name), tree.bytes ? tree.bytes(at) : tree.read(at));
      count++;
    }
  }
  return count;
}

function gitOut(repo: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** Copy the tree under `path` at `ref` into `dest`. Returns the file count, or the reason it failed. */
function exportTree(repo: string, ref: string, path: string, dest: string): number | string {
  const rel = `./${path.replace(/^\.\//, "").replace(/\/+$/, "")}`;
  const ls = gitOut(repo, ["ls-tree", "-r", "-z", ref, "--", rel]);
  if (ls.status !== 0) return `git ls-tree ${ref} ${path}: ${ls.stderr.trim().split("\n")[0]}`;
  let count = 0;
  for (const entry of ls.stdout.split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    const [mode] = entry.slice(0, tab).split(" ");
    const file = entry.slice(tab + 1);
    // A symlink would point into the checkout, the pull request's own files, and leaving it out would drop rules
    // silently: either changes the verdict, so the policy is refused.
    if (mode === "120000") return `${file} is a symlink, which terragucci does not follow in a policy read at ${ref}; commit the file it points at in its place`;
    if (mode === "160000") return `${file} is a submodule, which terragucci does not read in a policy read at ${ref}; commit its files in the policy directory`;
    const shown = gitOut(repo, ["show", `${ref}:./${file}`]);
    if (shown.status !== 0) return `git show ${ref}:./${file}: ${shown.stderr.trim().split("\n")[0]}`;
    const out = join(dest, file);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, shown.stdout);
    count++;
  }
  return count;
}

/** Copy the `.ts` files beside `rel` at `ref` (its directory, not below it) into `dest`. Returns the count, or the reason it failed. */
function exportSiblingsTs(repo: string, ref: string, rel: string, dest: string): number | string {
  const parent = dirname(rel);
  const ls = gitOut(repo, ["ls-tree", "-z", ref, "--", parent === "." ? "./" : `./${parent}/`]);
  if (ls.status !== 0) return `git ls-tree ${ref} ${parent}: ${ls.stderr.trim().split("\n")[0]}`;
  let count = 0;
  for (const entry of ls.stdout.split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    const [mode, type] = entry.slice(0, tab).split(" ");
    const file = entry.slice(tab + 1);
    const name = file.split("/").pop()!;
    if (type !== "blob" || mode === "120000" || !name.endsWith(".ts") || name.endsWith(".d.ts") || name.endsWith(".test.ts")) continue;
    const shown = gitOut(repo, ["show", `${ref}:./${file}`]);
    if (shown.status !== 0) return `git show ${ref}:./${file}: ${shown.stderr.trim().split("\n")[0]}`;
    writeFileSync(join(dest, name), shown.stdout);
    count++;
  }
  return count;
}

export interface TrustedOptions {
  /** The config file the run reads; its base copy supplies the `policy:` key. */
  config?: string;
  /** The control repo project the run reads, if any. */
  project?: string;
}

/** What the base branch's config says about policy. */
type BaseConfig =
  /** The base has no config file (or no ref by that name, `missing`): nothing was in force there that terragucci can read. */
  | { kind: "none"; missing?: string }
  /** The config at the base, read: its `policy:` key, if any, and the whole config. */
  | { kind: "read"; policy?: PolicySettings; config: TerragucciConfig }
  /** The config is there and cannot be read. `mentions` is whether its text names `policy` at all. */
  | { kind: "error"; error: string; mentions: boolean };

/**
 * The config file's path at the base: the one the run reads, else the first
 * of CONFIG_NAMES beside it that the base has, since a pull request may
 * delete or rename it. Undefined when the base has none.
 */
function baseConfigPath(repo: string, base: string, options: TrustedOptions): string | undefined {
  const rel = options.config ? relative(repo, options.config) : undefined;
  const dir = rel ? dirname(rel) : ".";
  const candidates = [...(rel ? [rel] : []), ...CONFIG_NAMES.map((n) => (dir === "." ? n : `${dir}/${n}`))];
  return candidates.find((c) => gitOut(repo, ["cat-file", "-e", `${base}:./${c}`]).status === 0);
}

/**
 * Why `base` cannot be read in this checkout, naming the fetch it needs, or
 * undefined when it can. The empty tree (a first commit's base) is no base,
 * and reads as one that holds nothing.
 */
export function unreadableBase(repo: string, base: string): string | undefined {
  if (isEmptyBase(base)) return undefined;
  if (gitOut(repo, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]).status === 0) return undefined;
  const branch = /^origin\/(.+)$/.exec(base)?.[1];
  return `${base} is not a commit in this checkout; fetch the base before the run (a checkout with the full history${branch ? `, or git fetch origin ${branch}` : ""})`;
}

/** Read the config at `base` and take its `policy:` key, folding a `.ts` config from the base's own files. */
async function readBaseConfig(repo: string, base: string, options: TrustedOptions): Promise<BaseConfig> {
  // A repository's first commit has the empty tree as its base (chant's baseCommit): no config was in force before it.
  if (isEmptyBase(base)) return { kind: "none" };
  const missing = unreadableBase(repo, base);
  if (missing) return { kind: "none", missing };
  const rel = baseConfigPath(repo, base, options);
  if (rel === undefined) return { kind: "none" };
  const shown = gitOut(repo, ["show", `${base}:./${rel}`]);
  if (shown.status !== 0) {
    // No config file at the base: nothing was in force there.
    if (/exists on disk, but not in|does not exist in|path .* does not exist/.test(shown.stderr)) return { kind: "none" };
    return { kind: "error", error: `could not read ${rel} at ${base}: ${shown.stderr.trim().split("\n")[0]}`, mentions: true };
  }
  const dir = mkdtempSync(join(tmpdir(), "terragucci-baseconfig-"));
  let text = shown.stdout;
  try {
    const file = join(dir, rel.split("/").pop()!);
    if (/\.ts$/.test(rel)) {
      // A TypeScript config is folded, never run, from the base's own files: every .ts file beside it, as the folder reads them at the checkout.
      const copied = exportSiblingsTs(repo, base, rel, dir);
      if (typeof copied === "string") return { kind: "error", error: `could not read ${rel} at ${base}: ${copied}`, mentions: true };
      text = readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf-8")).join("\n");
    } else {
      writeFileSync(file, shown.stdout);
    }
    const config = await loadConfig(file);
    return { kind: "read", policy: (options.project ? resolveProject(config, options.project) : resolveRepo(config)).policy, config };
  } catch (e) {
    return { kind: "error", error: `could not read the config at ${base}: ${(e as Error).message}`, mentions: /\bpolicy\b/.test(text) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The whole config at `base`, read the way the policy key is: a `.ts` config
 * folded from the base's own files, never run. A base with no config file
 * gives the empty config, since nothing was set there. A base ref the
 * checkout does not have, or a config there that cannot be read, gives the
 * reason instead. `tf-apply` reads a pull request's settings from here when
 * it applies the pull request before it merges.
 */
export async function configAtBase(repo: string, base: string, options: TrustedOptions = {}): Promise<{ config: TerragucciConfig } | { error: string }> {
  const read = await readBaseConfig(repo, base, options);
  if (read.kind === "error") return { error: read.error };
  if (read.kind === "none") return read.missing ? { error: read.missing } : { config: {} };
  return { config: read.config };
}

/** Which `policy:` key governs a run, and the trust options that read it again for the check. */
export interface GoverningPolicy {
  /** The settings to check with; undefined when no policy is in force. */
  policy?: PolicySettings;
  /** Where the key came from. */
  from: "checkout" | "base";
  /** The options for `checkPlans` and `trustedPolicy`: the config path at the base, when the checkout has none. */
  trust: TrustedOptions;
  /** A line for the log, when the base was not read. */
  note?: string;
}

/**
 * Whether policy runs, and with which `policy:` key. Without a base that is
 * the checkout's key. With one, the base's key governs: a pull request that
 * deletes or edits `policy:` is checked against the base's. A base with no
 * key leaves the checkout's in force, since there is nothing to waive. A base
 * whose config cannot be read keeps the check on (and `trustedPolicy` then
 * fails every root), unless the checkout has no key and the base's config
 * never names `policy`. A base that is named and that the checkout does not
 * have keeps the check on whether or not the checkout has a key, and
 * `trustedPolicy` then fails every root, saying to fetch the base: a pull
 * request that deletes `policy:` is never checked by nothing because its job
 * did not fetch the base (terragucci#1586). The empty tree, a first commit's
 * base, is no base: the checkout's key governs.
 */
export async function governingPolicy(repo: string, checkout: PolicySettings | undefined, base: string | undefined, options: TrustedOptions = {}): Promise<GoverningPolicy> {
  if (!base) return { ...(checkout ? { policy: checkout } : {}), from: "checkout", trust: options };
  const rel = baseConfigPath(repo, base, options);
  const trust = rel ? { ...options, config: join(repo, rel) } : options;
  const read = await readBaseConfig(repo, base, trust);
  const own = { ...(checkout ? { policy: checkout } : {}), from: "checkout" as const, trust };
  if (read.kind === "none") return read.missing ? { policy: checkout ?? {}, from: "checkout", trust, note: `policy: ${read.missing}; the policy in force there cannot be read, so every root fails` } : own;
  if (read.kind === "read") return read.policy ? { policy: read.policy, from: "base", trust } : own;
  if (checkout || read.mentions) return { policy: checkout ?? {}, from: "checkout", trust };
  return { ...own, note: `policy: ${read.error}; it never names policy, so no policy was in force there` };
}

/**
 * The policy a plan is checked against. Without a base (a push to main, a
 * schedule) that is the checkout's. With one (a pull request's target branch)
 * the `policy:` key is read from the config at the base, and its directory is
 * exported from the base into a temporary directory, so the pull request's own
 * edits to either change nothing. A base that has no `policy:` key leaves the
 * checkout's in force: there is nothing there to waive. A base that cannot be
 * read fails closed.
 */
export async function trustedPolicy(repo: string, checkout: PolicySettings, base: string | undefined, options: TrustedOptions = {}): Promise<TrustedPolicy> {
  // A shared source is fetched whichever side the key came from; the key, and so the repo and ref, is the trusted one.
  const own: TrustedPolicy = { policy: checkout, from: "checkout", cleanup: () => {} };
  const ownOrSource = (): TrustedPolicy => (checkout.source ? fetchPolicySource(checkout, "checkout") : own);
  if (!base) return ownOrSource();
  // A named base the checkout lacks fails closed, whichever config path the run was given (terragucci#1586).
  const missing = unreadableBase(repo, base);
  if (missing) return { ...own, error: `could not read the policy at ${base}: ${missing}` };
  let atBase: PolicySettings | undefined = checkout;
  if (options.config) {
    const read = await readBaseConfig(repo, base, options);
    if (read.kind === "none" && !read.missing) return ownOrSource();
    if (read.kind === "none") return { ...own, error: `could not read the policy at ${base}: ${read.missing}` };
    if (read.kind === "error") return { ...own, error: read.error };
    atBase = read.policy;
  }
  if (!atBase) return ownOrSource();
  if (atBase.source) return fetchPolicySource(atBase, "base");
  const path = atBase.path ?? "policy";
  const rel = path.replace(/^\.\//, "").replace(/\/+$/, "");
  // A TypeScript policy given as one file brings its directory, so its relative imports come along (terragucci#1582).
  let exported = path;
  if (atBase.engine === "chant" && gitOut(repo, ["cat-file", "-t", `${base}:./${rel}`]).stdout.trim() === "blob") {
    if (!rel.includes("/")) return { ...own, error: rootPolicyFileProblem(path) };
    exported = posix.dirname(rel);
  }
  const dest = mkdtempSync(join(tmpdir(), "terragucci-basepolicy-"));
  const cleanup = () => rmSync(dest, { recursive: true, force: true });
  const n = exportTree(repo, base, exported, dest);
  if (typeof n === "string" || n === 0) {
    cleanup();
    return { ...own, error: typeof n === "string" ? `could not read the policy at ${base}: ${n}` : `the policy directory ${path} does not exist at ${base}` };
  }
  return { policy: { ...atBase, path: join(dest, rel) }, from: "base", cleanup };
}

/**
 * The policy settings a check runs with, once read from the trusted ref: the
 * directory (a temporary copy of the base's, for a pull request), the engine,
 * the namespace and the input mode. `tf-check` reads it to test the same
 * policy the plan is checked against. Call `cleanup` when done.
 */
export interface ResolvedPolicy {
  /** The policy directory, absolute. */
  dir: string;
  engine: PolicyEngine;
  /** The namespace set in the config, if any (conftest then reads every namespace; opa reads `opaNamespace`). */
  namespace?: string;
  input: PolicyInput;
  /** The settings as read, `path` pointing at `dir`, for `engineBinary` and `checkPlan`. */
  settings: PolicySettings;
  from: "checkout" | "base";
  /** With `source:`, the commit of the shared repo the Rego was read at. */
  sourceCommit?: string;
  /** Set when the policy could not be read from the base, or its directory is missing; a check fails closed on it. */
  error?: string;
  cleanup: () => void;
}

/** Resolve the policy a run is checked against: `trustedPolicy`, with every default filled in. */
export async function resolvePolicySettings(repo: string, checkout: PolicySettings, base: string | undefined, options: TrustedOptions = {}): Promise<ResolvedPolicy> {
  const trusted = await trustedPolicy(repo, checkout, base, options);
  const settings = trusted.policy;
  const dir = resolve(repo, settings.path ?? "policy");
  const missing = trusted.error === undefined && !existsSync(dir) ? `the policy directory ${checkout.path ?? "policy"} does not exist` : undefined;
  const error = trusted.error ?? missing;
  return {
    dir,
    engine: settings.engine ?? "conftest",
    ...(settings.namespace !== undefined ? { namespace: settings.namespace } : {}),
    input: settings.input ?? "plan",
    settings,
    from: trusted.from,
    ...(trusted.sourceCommit ? { sourceCommit: trusted.sourceCommit } : {}),
    ...(error !== undefined ? { error } : {}),
    cleanup: trusted.cleanup,
  };
}

/** What `checkPlans` found: the run's settings for the report, and each root's verdict. */
export interface PolicyCheck {
  /** The run's policy, as the report keeps it. */
  policy: ReportPolicy;
  /** Each checked root's verdict, by path. */
  roots: Map<string, ReportRootPolicy>;
  /** The error of every root that fails, as the report and the note show it. */
  failed: Map<string, string>;
}

/**
 * Check each plan against the project's policy. A denial fails the root and
 * lists the messages; a policy that cannot be read or run fails it too, as
 * does a namespace that names no package; warnings fail nothing.
 * For a pull request (`base` set) the policy comes from the base branch, so
 * the change under review cannot edit it away; `governingPolicy` decides
 * whether it runs at all. Messages have the plan's sensitive values
 * replaced. Nothing reads a response or agent setting, so no path waives it.
 */
export async function checkPlans(
  repo: string,
  policy: PolicySettings,
  items: { path: string; plan: unknown; cost?: PolicyCost }[],
  base: string | undefined,
  trust: TrustedOptions,
  options: PolicyOptions,
  log: (line: string) => void,
  run: Omit<PolicyRunContext, "root" | "cost"> = {},
): Promise<PolicyCheck> {
  const roots = new Map<string, ReportRootPolicy>();
  const failed = new Map<string, string>();
  const engine = policy.engine ?? "conftest";
  const summary = (from: ReportPolicy["from"], settings: PolicySettings): ReportPolicy => ({
    engine: settings.engine ?? engine,
    input: settings.input ?? "plan",
    ...(settings.namespace !== undefined ? { namespace: settings.namespace } : {}),
    from,
    denied: [...failed.keys()].sort(),
    warnings: [...roots.values()].reduce((n, r) => n + r.warnings.length, 0),
  });
  if (items.length === 0) return { policy: summary("checkout", policy), roots, failed };
  const resolved = await resolvePolicySettings(repo, policy, base, trust);
  const cleanups: (() => void)[] = [];
  try {
    if (resolved.settings.source && resolved.sourceCommit) log(`policy: read from ${shownUrl(resolved.settings.source)} at commit ${resolved.sourceCommit.slice(0, 12)}${resolved.from === "base" ? `, as the policy key at ${base} names it` : ""}`);
    else if (resolved.from === "base") log(`policy: read from ${base}, not from this checkout`);
    let binary: string | undefined;
    const planEngine = isPlanEngine(resolved.engine) ? resolved.engine : undefined;
    let setup: string | undefined = resolved.error ?? colonProblem(resolved.engine, resolved.dir, policy.path ?? "policy") ?? (planEngine ? planEngineSettingsProblem(resolved.settings) : namespaceProblem(resolved.settings, resolved.dir, policy.path ?? "policy"));
    if (setup === undefined && resolved.engine === "conftest" && resolved.input === "hcp" && existsSync(join(resolved.dir, HCP_POLICY_FILE))) {
      log(`policy: conftest does not read ${HCP_POLICY_FILE}, so every policy is mandatory; set engine: opa for its enforcement levels`);
    }
    // A TypeScript policy runs from a staged copy whose imports resolve from terragucci's own install, and from the repo's
    // node_modules only when the policy itself is read from the checkout because there is no base (terragucci#1581).
    let settings = resolved.settings;
    if (setup === undefined && planEngine === "chant") {
      try {
        const repoModules = repoModulesTrusted(base, resolved);
        const staged = stageChantPolicy(repo, resolved.settings, policy.path ?? "policy", undefined, { repoModules });
        cleanups.push(staged.cleanup);
        settings = staged.policy;
        const readFrom = resolved.settings.source ? "a shared source" : resolved.from === "base" ? base : "this checkout of a pull request";
        log(
          staged.from === "repo"
            ? `policy: the TypeScript policy imports from the repo's node_modules (${relative(repo, staged.modules!) || "."})`
            : staged.from === "terragucci"
              ? repoModules
                ? "policy: the TypeScript policy imports @intentius/chant-lexicon-terraform from terragucci's own install, as the repo has none"
                : `policy: the TypeScript policy imports only from terragucci's own install: it is read from ${readFrom}, so the checkout's node_modules is not used`
              : "policy: terragucci's install has no @intentius/chant-lexicon-terraform",
        );
      } catch (e) {
        setup = `could not stage the TypeScript policy: ${(e as Error).message}`;
      }
    }
    if (setup === undefined) {
      try {
        binary = planEngine ? await planEngineBinary(planEngine, repo, options) : await engineBinary(resolved.settings, repo, options);
      } catch (e) {
        setup = (e as Error).message;
      }
    }
    let denied = 0;
    for (const item of items) {
      // The engine reads the unredacted plan; what it prints back is redacted as the stored plan is.
      let verdict: PolicyVerdict = setup !== undefined || binary === undefined
        ? { violations: [], error: setup ?? "no engine" }
        : redactVerdict(await checkPlan(binary, settings, repo, JSON.stringify(item.plan), options, { ...run, root: item.path, ...(item.cost ? { cost: item.cost } : {}) }), item.plan);
      // Risk only adds approvals (chant#5325): allow_unattended is read from the input without input.risk, so a low score lets nothing through.
      if (run.risk && verdict.allows?.length && binary !== undefined) {
        const { risk: _risk, ...bare } = run;
        const without = await checkPlan(binary, settings, repo, JSON.stringify(item.plan), options, { ...bare, root: item.path, ...(item.cost ? { cost: item.cost } : {}) });
        const { allows: _allows, ...rest } = verdict;
        verdict = { ...rest, ...(without.allows?.length ? { allows: without.allows } : {}) };
      }
      roots.set(item.path, rootPolicy(verdict));
      for (const w of verdict.warnings ?? []) log(`${item.path}: policy warns: ${w}`);
      for (const h of verdict.holds ?? []) log(`${item.path}: policy holds its wave for an approval (${h.rule}): ${h.message}`);
      if (verdict.allows?.length) log(`${item.path}: policy allows its plan to apply without an approval (${verdict.allows.join(", ")})`);
      if (verdict.error === undefined && verdict.violations.length === 0) {
        log(`${item.path}: policy passed`);
        continue;
      }
      denied += verdict.violations.length;
      failed.set(item.path, describeVerdict(resolved.engine, verdict));
      log(`${item.path}: ${verdict.error ? "policy could not be checked" : `policy denied ${verdict.violations.length}${verdict.rules?.length ? ` (${verdict.rules.join(", ")})` : ""}`}`);
      for (const m of verdict.violations) log(`  ${m}`);
    }
    if (failed.size > 0) log(`policy: ${failed.size} root${failed.size === 1 ? "" : "s"} failed${denied ? `, ${denied} violation${denied === 1 ? "" : "s"}` : ""}`);
    return { policy: summary(resolved.from, resolved.settings), roots, failed };
  } finally {
    for (const c of cleanups) c();
    resolved.cleanup();
  }
}
