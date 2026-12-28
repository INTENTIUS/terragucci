/**
 * terragucci.yml: one schema for one repo or many.
 *
 * In a repo, the file sits at the root and its keys are that repo's settings.
 * In a control repo, `projects:` maps `<host>/<path>` keys to settings, and
 * `defaults:` applies to every project. A project's own keys override the
 * defaults, which override terragucci's built-in defaults. With no file at
 * all, the built-in defaults apply.
 *
 * The file may be YAML, JSON, or TypeScript. A `.ts` file is folded to its
 * value without running it (the data-host profile of typescript-as-data), so
 * a config that reads the environment is refused with its line.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertGatePolicySource, type GatePolicySource } from "@intentius/chant/policy-source";
import { parseYAMLDocument } from "@intentius/chant/yaml";
import { changeRiskProblems, type ChangeRiskQuestion } from "@intentius/chant/change-risk";
import { productConfigProblems } from "@intentius/chant/ci-product";
import { APPLY_TRUST_CONFIRMED } from "@intentius/chant/forge-check";
import { pipelineFromConfig, type PipelineEnvironmentConfig, type StageHookConfig } from "@intentius/chant/pipeline";
import { productApprovalSource, productDefault } from "@intentius/chant/product/defaults";
import { type BucketRef } from "@intentius/chant/object-store";
import { parseReportsBucket } from "./report/object-store";
import { checkGenerate, combineGenerate, type GenerateSettings } from "./generate-config";
import { declaredKind, shapeProblems } from "./refusals";
import { commentAllowForgeProblems, commentAllowProblems, type CommentAllow } from "./comment-allow";
import { noteRootConfig } from "./root-config";
import { readVocabulary } from "./config-vocabulary";
import { prowProblems, type ProwSettings } from "./prow-config";
import { applyRuntimeNeeds, applyRuntimeProblems, type ApplyRuntimeSettings } from "./apply-runtime";
export { PROW_JOBS_PATH, PROW_KEYS, PROW_TOKEN_KEY, type ProwSettings } from "./prow-config";
export { ROOTS_NOT_ATMOS, ROOTS_NOT_TERRAGRUNT, SYNTH_DRIFT_PR, SYNTH_DRIFT_PR_SHORT, SYNTH_GENERATE, SYNTH_ROLLOUTS } from "./refusals";

export const BINARIES = ["terraform", "tofu", "choudoufu"] as const;
export const FORGES = ["github", "gitlab", "forgejo"] as const;
export const GATES = ["always", "on-destructive", "never"] as const;
/** Older spellings of a gate policy, still accepted from terragucci.yml and --gate: `on-destroy` is `on-destructive`. */
export const GATE_ALIASES = { "on-destroy": "on-destructive" } as const satisfies Record<string, Gate>;
/** Every gate name terragucci accepts: the policies and their older spellings. */
export const GATE_NAMES: readonly GateName[] = [...GATES, ...(Object.keys(GATE_ALIASES) as (keyof typeof GATE_ALIASES)[])];
/** The policy a gate name means, or undefined when it names none. */
export function normalizeGate(v: unknown): Gate | undefined {
  if (typeof v !== "string") return undefined;
  if ((GATES as readonly string[]).includes(v)) return v as Gate;
  return Object.hasOwn(GATE_ALIASES, v) ? GATE_ALIASES[v as keyof typeof GATE_ALIASES] : undefined;
}
/**
 * What counts as the approval of a waiting wave (`approval:`). `ledger` (the
 * default without `approval_rules`): any `chant approve` of the wave's set digest on chant/lifecycle,
 * signed or not. `pr-review`: also the merged pull request's approving review
 * of its head (on GitLab, an approval after its latest push), when the plans
 * have not moved since (./review.ts). `sealed`: only one sealed with a key the signers file at base
 * lists for its approver. `prow-labels` (runtime: prow): also the merged pull
 * request's lgtm and approved labels, from people with no hand in the
 * change, when the plan the plan presubmit posted on its head is the plan
 * the wave makes now (./prow-labels.ts). Every mode binds the digest.
 */
export const APPROVALS = ["ledger", "pr-review", "sealed", "prow-labels"] as const;
/** The keys of `approval:` as a map: the mode, and whether a ledger approval must be signed. */
export const APPROVAL_KEYS = ["mode", "require_signed"] as const;

/**
 * `approval:` as a map, in place of the mode alone. `require_signed: true`
 * refuses an unsigned approval on the ledger: only a signed one can be tied
 * to the person whose principal signed it, so only a signed one can be
 * checked against the people behind the change (./involved.ts).
 */
export interface ApprovalSettings {
  mode?: Approval;
  require_signed?: boolean;
}

/** The mode an `approval:` value names: the string, or the map's `mode`. */
export function approvalModeOf(v: Approval | ApprovalSettings | undefined): Approval | undefined {
  if (typeof v === "string") return v;
  return v && typeof v === "object" && typeof v.mode === "string" ? v.mode : undefined;
}

/**
 * The mode of a config whose `approval` is unset: chant's default, the pull
 * request's review where `approval_rules` has a rule, else the ledger. A
 * Prow flow has no review to read, so there it is the ledger's either way,
 * and so it is for `approval` as a map with no `mode`, which was written
 * against the ledger.
 */
export function defaultApprovalOf(c: Pick<ProjectSettings, "approval" | "approval_rules" | "runtime">): "ledger" | "pr-review" {
  return productApprovalSource(c.approval === undefined && c.runtime !== "prow" && Array.isArray(c.approval_rules) ? c.approval_rules : undefined);
}

/** Whether an `approval:` value refuses unsigned ledger approvals. */
export function requireSignedOf(v: Approval | ApprovalSettings | undefined): boolean {
  return !!v && typeof v === "object" && v.require_signed === true;
}

/** The keys of a scoped `policy.override` entry. */
export const OVERRIDE_ENTRY_KEYS = ["roots", "who", "roles", "rules"] as const;

/**
 * A scoped `policy.override` entry (./override.ts): `who` (forge identities
 * or signers) and the holders of `roles` in `.chant/trust.json` at base may
 * override a denial of a root a glob of `roots` matches, for any rule, or
 * with `rules` only when every rule the override names is one of them.
 */
export interface OverrideEntry {
  roots: string[];
  who?: string[];
  roles?: string[];
  rules?: string[];
}

/** The keys of one `approval_rules` entry. */
export const APPROVAL_RULE_KEYS = ["roots", "count", "roles", "not_author", "proven", "name"] as const;

/**
 * One `approval_rules` entry, judged as chant's `approvals.quorum` rule (../approval.ts quorumOf): a wave with a root a glob
 * of `roots` matches waits for `count` distinct approvers of its set digest
 * (default 1), each holding one of `roles` in `.chant/trust.json` at base when
 * `roles` is set, and at least one who is not the change's author unless
 * `not_author` is false. Read at base, like `approval:`.
 */
export interface ApprovalRuleSettings {
  roots: string[];
  count?: number;
  roles?: string[];
  not_author?: boolean;
  /** Only approvers a seal or a review proves count toward `count` (chant's `proven`). */
  proven?: boolean;
  /** The rule's name, shown in its progress line, the plan note and the pending fact. */
  name?: string;
}
/** The keys of an `approval_rules` group. */
export const APPROVAL_GROUP_KEYS = ["name", "all", "any"] as const;
/**
 * A group of rules (chant's `GateQuorumAll` and `GateQuorumAny`): `all` is
 * met when every rule in it is, `any` when one is. A wave takes the rules of
 * the group its roots match, and a group none of whose rules it takes asks
 * for nothing.
 */
export type ApprovalGroupSettings = { name?: string; all: ApprovalRuleNode[] } | { name?: string; any: ApprovalRuleNode[] };
/** An `approval_rules` entry: a rule, or an `all`/`any` group of them. */
export type ApprovalRuleNode = ApprovalRuleSettings | ApprovalGroupSettings;
/** Where the stages run: the forge's CI, or ProwJobs on a Prow installation in front of a GitHub repository (./prow-config.ts). */
export const RUNTIMES = ["forge", "prow"] as const;
export const DEPENDENTS = ["follow", "plan"] as const;
/** What a pull request does with the dependents of a changed unit when terragrunt.dependents is unset. */
export const DEFAULT_DEPENDENTS: Dependents = "plan";
/**
 * The policy engines. `conftest` and `opa` read Rego (REGO_ENGINES); `chant`
 * runs TypeScript plan policies through `chant plan policy`, and `choudoufu`
 * reads `.policy.hcl` files (and Rego) through `choudoufu policy-check`
 * (./report/policy.ts, terragucci#1578).
 */
export const POLICY_ENGINES = ["conftest", "opa", "chant", "choudoufu"] as const;
/** The engines terragucci runs Rego through itself: every Rego-only setting and check is theirs alone. */
export const REGO_ENGINES = ["conftest", "opa"] as const;
/** Whether an engine (unset: conftest) is one terragucci runs Rego through itself. */
export const isRegoEngine = (engine: PolicyEngine | undefined): engine is RegoEngine | undefined => (REGO_ENGINES as readonly string[]).includes(engine ?? "conftest");
/**
 * What a policy rule can do to a root's wave (./report/policy.ts): `deny`
 * fails the root, `hold` makes its wave wait for an approval whatever `gate`
 * says, `allow_unattended` lets a wave whose every changing root it allows
 * apply without one.
 */
export const POLICY_OUTCOMES = ["deny", "hold", "allow_unattended"] as const;
export type PolicyOutcome = (typeof POLICY_OUTCOMES)[number];
export const POLICY_INPUTS = ["plan", "hcp"] as const;
/**
 * When a pull request takes its root locks (`locks:`). `apply` (the default):
 * when it applies before merge, or a writer comments `/terragucci lock`.
 * `plan`: from its first plan, through the `pr-lock` job (GitHub and Forgejo;
 * NO_GITLAB_PLAN_LOCKS), until it merges or closes, or a writer comments
 * `/terragucci unlock`.
 */
export const LOCKS = ["apply", "plan"] as const;
/**
 * When a change applies: from a release each environment of `promotion` takes
 * by a promote, after it merges, or from its open pull request before it
 * merges.
 */
export const APPLY_WHEN = ["release", "merge", "pull-request"] as const;
/** `apply.when` where `promotion` is set and the key is not. A repo with no `promotion` applies on merge, and so does one that uses a setting only a merge carries (./delivery.ts). */
export const DEFAULT_APPLY_WHEN = "release" as const;
/**
 * `promote.approval`: what one approval of a promote covers. `per-wave`: each
 * wave's own plan. `promotion`: the plans of every wave of the stage at once.
 * `pull-request`: the merged pull request's approval, for the plans it named.
 * The default is chant's, `per-wave`: an unset key is left out of
 * `.chant/pipeline.ts`, so terragucci holds no default of its own.
 */
export const PROMOTE_APPROVALS = ["per-wave", "pull-request", "promotion"] as const;
/**
 * `apply.approval`: the waves one approval of a merged pull request covers.
 * `per-wave` (chant's default for every CI product): each wave's own plan.
 * `pull-request`: every wave whose plan the pull request's approval covers
 * (./approve-pull-request.ts), and a wave whose plan moved waits at its own gate.
 */
export const MERGE_APPROVALS = ["per-wave", "pull-request"] as const;
export type MergeApproval = (typeof MERGE_APPROVALS)[number];
/** With `apply.when: pull-request`, who merges once every wave applied: a person (default), or terragucci. */
export const APPLY_MERGE = ["manual", "auto"] as const;
/** `apply.merge_method`: how `merge: auto` merges. GitLab's API has no rebase merge. Unset, the forge's own default. */
export const APPLY_MERGE_METHODS = ["merge", "squash", "rebase"] as const;
/**
 * With `apply.when: pull-request`, what an open pull request needs before a
 * comment applies it: a reviewer's approval of its head (`approved`), a
 * forge that says it can merge (`mergeable`: no conflicts, and on GitHub no
 * branch protection blocking it), a head that contains the default branch
 * (`undiverged`), and every status and check on the head passed (`checks`).
 * All four by default.
 */
export const APPLY_REQUIRES = ["approved", "mergeable", "undiverged", "checks"] as const;

export type Binary = (typeof BINARIES)[number];
export type ForgeName = (typeof FORGES)[number];

/**
 * The forge terragucci runs on, from a forge kind chant hands it. chant
 * knows more forges than terragucci does; any other kind is refused here, the
 * one place terragucci takes chant's kind, so the rest of the code keeps
 * `ForgeName`.
 */
export function supportedForge(kind: string): ForgeName {
  if ((FORGES as readonly string[]).includes(kind)) return kind as ForgeName;
  throw new ConfigError(`terragucci does not run on ${kind}; it supports ${FORGES.join(", ")}`);
}
export type Gate = (typeof GATES)[number];
/** A gate as terragucci.yml or --gate may spell it: a policy, or an older name for one. */
export type GateName = Gate | keyof typeof GATE_ALIASES;
export type Approval = (typeof APPROVALS)[number];

/**
 * `gitlab.token`: how a GitLab project keeps its forge token. `unprotected`
 * (the default): the plan job posts its note with the token at once, so a
 * merge request's code, which can rewrite the job, can use the token too.
 * `protected`: the token is a protected variable that no merge request or
 * branch pipeline sees, and the comments schedule's job posts the plan notes.
 */
export const TOKEN_PROTECTIONS = ["unprotected", "protected"] as const;
export type GitLabToken = (typeof TOKEN_PROTECTIONS)[number];
export type Runtime = (typeof RUNTIMES)[number];
export type Dependents = (typeof DEPENDENTS)[number];
export type PolicyEngine = (typeof POLICY_ENGINES)[number];
export type RegoEngine = (typeof REGO_ENGINES)[number];
export type PolicyInput = (typeof POLICY_INPUTS)[number];
export type ApplyWhen = (typeof APPLY_WHEN)[number];
export type PromoteApprovalSetting = (typeof PROMOTE_APPROVALS)[number];

/** How the repo delivers: `apply.when` as set, else a release where `promotion` orders the environments, else the merge. */
export function applyWhenOf(settings: Pick<ProjectSettings, "apply" | "promotion">): ApplyWhen {
  return settings.apply?.when ?? (settings.promotion?.length ? DEFAULT_APPLY_WHEN : "merge");
}
export type Locks = (typeof LOCKS)[number];
export type ApplyMerge = (typeof APPLY_MERGE)[number];
export type ApplyMergeMethod = (typeof APPLY_MERGE_METHODS)[number];
export type ApplyRequire = (typeof APPLY_REQUIRES)[number];

/**
 * `apply:`: when a change applies. `when: release` (the default with
 * `promotion`) cuts a release on a merge and applies nothing there: each
 * environment, the first one included, takes the release by a promote through
 * its waves. `when: merge` (the default with no `promotion`) applies the
 * default branch after a merge. `when: pull-request` applies an open pull
 * request's head on `/terragucci apply`, under the same waves and gates, and
 * the push after the merge plans and reports drift without applying.
 * `merge: auto` merges the pull request once every wave applied, in a job of
 * its own, with the token in the secret `merge_token_env` names when it is
 * set (required on Forgejo, whose job token cannot push to the default
 * branch). `requires` lists what an open pull request needs before it
 * applies (APPLY_REQUIRES, all by default). On every forge, for plain
 * roots and Terragrunt units alike. On GitLab a merge request note starts no
 * pipeline, so `when: pull-request` needs `comments:` (the schedule whose
 * job reads `/terragucci apply`) and `merge_token_env`, a variable whose
 * token may run pipelines on the default branch and merge there, with
 * `merge: manual` too (PR_APPLY_NEEDS_ON_GITLAB).
 */
export interface ApplySettings {
  when?: ApplyWhen;
  /** With `when: merge`, the waves one approval covers (MERGE_APPROVALS). */
  approval?: MergeApproval;
  merge?: ApplyMerge;
  merge_token_env?: string;
  /** With `merge: auto`, how the merge is made (APPLY_MERGE_METHODS). */
  merge_method?: ApplyMergeMethod;
  requires?: ApplyRequire[];
  /**
   * Minutes between runs of the resume job, which applies a waiting wave once
   * an approval of its digest is on chant/lifecycle (resume.ts). Off when
   * unset. 5 to 60.
   */
  resume?: number;
  /**
   * Roots that apply from a branch other than the default: branch name to
   * root globs. A push to a named branch applies only the roots its globs
   * match, in waves behind the same gate; a push to the default branch, and
   * the apply a comment starts from a merge into it, skip every root a glob
   * here matches. Plain roots only, with `when: merge`.
   */
  branches?: Record<string, string[]>;
  /**
   * The workspace decision point every wave gate asks instead of waiting for
   * `terragucci approve` (chant's "A gate that asks a decision point"). The
   * point declares `gate.planDigest`, so each plan is its own question, and
   * its deciders and quorum decide. Read at base, like `approval:`, which
   * stays `ledger`.
   */
  point?: string;
  /**
   * The waves of a merge apply on a machine of the team's own, through one of
   * chant's op runtimes, and no job of the forge takes an apply identity
   * (./apply-runtime.ts). Off when unset.
   */
  runtime?: ApplyRuntimeSettings;
}

/**
 * Policy as code, off unless set. `tf-plan` runs the engine over each planned
 * root's plan JSON and fails the root on a denial. No response, agent or
 * comment can waive it.
 */
export interface PolicySettings {
  /**
   * The engine. Default `conftest`, which terragucci installs on demand when
   * it is not on the path, as it does `opa`. `chant` runs TypeScript plan
   * policies with the chant installed with terragucci; `choudoufu` reads
   * `.policy.hcl` and Rego files through `choudoufu policy-check`, with the
   * choudoufu that plans the roots, so it needs `binary: choudoufu`.
   * Neither is downloaded.
   */
  engine?: PolicyEngine;
  /** The policy directory (with `engine: chant`, a file or a directory), relative to the repo root, or to the root of `source` when that is set. Default `policy`. */
  path?: string;
  /**
   * A shared policy repo, `git+https://<host>/<path>@<ref>`, read at that ref
   * instead of the repo's own directory. The ref is a tag, a branch or a
   * commit. Like the rest of the key, it is read at the base.
   */
  source?: string;
  /** The Rego package whose `deny`, `violation`, `deny_*` and `warn` rules count. conftest default: every namespace. opa default: `main`, or every package under `terraform.policies` with `input: hcp`. choudoufu: its `-policy-package`, the package of the `*.rego` files it reads. Not with engine `chant`. */
  namespace?: string;
  /** What `input` holds: `plan`, the bare plan JSON (default); `hcp`, `{plan, run}` as HCP Terraform's OPA policies read it (engines `conftest` and `opa` only). */
  input?: PolicyInput;
  /**
   * Who may override a denial: the forge identities or signers whose recorded
   * override (`terragucci override`) lets `tf-apply` apply one denied plan,
   * each for every root and rule, or scoped entries (OverrideEntry) for the
   * roots a glob names. Read at base, like `approval:`. Unset, no override
   * counts.
   */
  override?: (string | OverrideEntry)[];
  /**
   * The forge app or bot identities that are agents, such as `my-agent[bot]`.
   * A change proposed through one is an agent's: `input.actor.kind` is
   * `agent` (./actor.ts). Read at base, like `override`. Unset, every change
   * is a person's.
   */
  agents?: string[];
  /**
   * The rule outcomes the policy has: `deny` always, and `hold` and
   * `allow_unattended` when listed, read from `hold`, `hold_*`,
   * `allow_unattended` and `allow_unattended_*` rules (engine `opa`). Read
   * at base. Default `[deny]`.
   */
  outcomes?: PolicyOutcome[];
}

/**
 * The jobs' cloud identities over the forge's OIDC token. `plan_role` and
 * `apply_role` are AWS roles; `gcp` and `azure` set those clouds, beside AWS
 * or instead of it.
 */
export interface OidcSettings {
  plan_role?: string;
  apply_role?: string;
  /**
   * AWS roles by root glob (plain roots): a root takes the pair of the first
   * glob it matches, so each environment's roots plan and apply with roles
   * that reach that environment's state alone. A root no glob matches takes
   * `plan_role` and `apply_role`. In a Terragrunt repo, `terragrunt.credentials`
   * does this.
   */
  roles?: Record<string, RolePair>;
  /**
   * The AWS token's audience. Default `sts.amazonaws.com`. A map gives each
   * stage its own (`plan`, `apply`, `drift`); a stage it leaves out keeps the
   * default.
   */
  audience?: string | Partial<Record<AudienceStage, string>>;
  /** GCP Workload Identity Federation: the provider's resource name and a service account per stage. */
  gcp?: {
    workload_identity_provider: string;
    plan_service_account: string;
    apply_service_account: string;
    /** Default `https://sts.googleapis.com/v1/token`; a regional endpoint such as `https://sts.europe-west3.rep.googleapis.com/v1/token`. */
    token_url?: string;
    /**
     * Service accounts by root glob (plain roots): a root's binary, and what
     * reads its state, impersonate the pair of the first glob it matches, so
     * each environment's roots reach that environment's state alone. A root no
     * glob matches takes plan_service_account and apply_service_account.
     */
    roles?: Record<string, RolePair>;
  };
  /** An Entra app registration or managed identity per stage, with a federated credential for the forge. */
  azure?: {
    tenant_id: string;
    subscription_id: string;
    plan_client_id: string;
    apply_client_id: string;
    /** The token's audience. Default `api://AzureADTokenExchange`; `api://AzureADTokenExchangeUSGov` for Azure US Government, `api://AzureADTokenExchangeChina` for Azure China. */
    audience?: string;
    /**
     * Client ids by root glob (plain roots), as `gcp.roles` gives service
     * accounts; each client needs a federated credential for the forge. A root
     * no glob matches takes plan_client_id and apply_client_id.
     */
    roles?: Record<string, RolePair>;
  };
  /**
   * The identities the jobs of a pull request's copy (`ephemeral`) apply and
   * destroy it with, one per cloud: an AWS role, a GCP service account, an
   * Azure client id. They run the pull request's code, so each reaches the
   * copies alone. A cloud with none here takes the apply identity, and
   * `forge check` fails on it.
   */
  ephemeral?: Partial<Record<"aws" | "gcp" | "azure", string>>;
  /**
   * `separate` once the clouds hold the trust `config identities` prints,
   * which accepts an apply job's own token and refuses a plan job's. Until
   * then `init`, `ci` and `config check` print it, and `forge check` fails.
   */
  apply_trust?: ApplyTrust;
}

/** `identity.apply_trust`'s one value: chant's word for a cloud that holds the new trust. */
export type ApplyTrust = "separate";

/** A plan role and an apply role, for the units under one path. */
export interface RolePair {
  plan: string;
  apply: string;
}

/**
 * Terragrunt settings. Terragrunt mode is detected (`root.hcl`,
 * `terragrunt.hcl` or `terragrunt.stack.hcl`); this block only tunes it.
 */
export interface TerragruntSettings {
  /** The Terragrunt release the pipeline installs. Default: the one terragucci's image carries. */
  version?: string;
  /** Unit globs discovery leaves out, beside `catalog/**` and the module cache. */
  exclude?: string[];
  /** How many units one `run --all` runs at once. Default: from the state backend. */
  parallelism?: number;
  /** Units that depend on a changed unit: `plan` (the default) previews them at pull-request time as well as planning them in later waves, `follow` only plans them in later waves. */
  dependents?: Dependents;
  /**
   * Plan and apply roles by unit path glob, assumed over OIDC through a
   * generated auth-provider-cmd. A unit that sets its own `iam_role` keeps it.
   */
  credentials?: Record<string, RolePair>;
}

/** Atmos settings. Atmos mode is detected (`atmos.yaml` at the repo root); this block only tunes it. */
/** `check`: what tf-check runs beyond its own checks. */
export interface CheckSettings {
  /**
   * Run the repo's `.pre-commit-config.yaml` in tf-check, as a chant check
   * hook (./pre-commit.ts), with `PCT_TFPATH` set to the binary and
   * `terraform_fmt` skipped. Off by default; init never turns it on.
   */
  pre_commit?: boolean;
}

export const CHECK_KEYS = ["pre_commit"] as const;

/**
 * `evidence`: the runner identity the generated jobs sign check evidence
 * with, as chant's generators take it (`PipelineEvidence`). The plan note
 * job signs `plan` and `policy`, and each wave signs `plan:<wave>` and
 * `policy:<wave>`. `init` writes `.chant/trust.json` from it, with the ref
 * gate's rule for the default branch. Absent: nothing is signed.
 */
export interface EvidenceSettings {
  /** `oidc`: sign keyless from each job's OIDC token. */
  identity?: "oidc";
  /** With `identity`: the token's audience. Default chant's, `sigstore`. */
  audience?: string;
  /** The secret (GitHub, Forgejo) or CI/CD variable (GitLab) holding the runner key. Not with `identity`. */
  runner_key_secret?: string;
  /** `true`: init names the check hooks under `local.checks`, so a hook proven on a person's machine is skipped in CI. */
  local?: boolean;
}

export const EVIDENCE_KEYS = ["identity", "audience", "runner_key_secret", "local"] as const;

/** chant's `PipelineEvidence` for `evidence`, or undefined without it. */
export function pipelineEvidence(e: EvidenceSettings | undefined): { identity: "oidc"; audience?: string } | { runnerKeySecret: string } | undefined {
  if (!e) return undefined;
  if (e.identity === "oidc") return { identity: "oidc", ...(e.audience ? { audience: e.audience } : {}) };
  return e.runner_key_secret ? { runnerKeySecret: e.runner_key_secret } : undefined;
}

function checkEvidence(e: unknown, where: string, problems: string[]): void {
  if (!isObject(e)) {
    problems.push(`${where} must be a map with identity or runner_key_secret`);
    return;
  }
  for (const k of Object.keys(e)) if (!(EVIDENCE_KEYS as readonly string[]).includes(k)) problems.push(`${where}.${k} is not a setting (settings: ${EVIDENCE_KEYS.join(", ")})`);
  if (e.identity !== undefined && e.identity !== "oidc") problems.push(`${where}.identity must be oidc, the one identity chant signs keyless with`);
  if (e.identity !== undefined && e.runner_key_secret !== undefined) problems.push(`${where} sets identity and runner_key_secret; the jobs sign with one of them`);
  if (e.identity === undefined && e.runner_key_secret === undefined) problems.push(`${where} sets neither identity nor runner_key_secret; give one, or leave evidence out`);
  if (e.runner_key_secret !== undefined && (typeof e.runner_key_secret !== "string" || !SECRET_NAME.test(e.runner_key_secret))) problems.push(`${where}.runner_key_secret must be a secret name: letters, digits and _, not starting with a digit`);
  if (e.audience !== undefined) {
    if (e.identity === undefined) problems.push(`${where}.audience goes with identity: oidc`);
    else if (typeof e.audience !== "string" || !/^[\x21-\x7e]+$/.test(e.audience)) problems.push(`${where}.audience must be printable ASCII with no space`);
  }
  if (e.local !== undefined && typeof e.local !== "boolean") problems.push(`${where}.local must be true or false`);
}

export interface AtmosSettings {
  /** The Atmos release every job installs. Default: the one this terragucci release pins. */
  version?: string;
}

/**
 * Pipeline events and the responses each takes. The first mode is the
 * default and needs no model. The drift issue is kept under every `drift` response: `issue` is that alone, `pull-request`
 * also opens the pull request that codifies the drift, and `attribute` does both and names who changed each drifted
 * attribute (a known-writes table, then the audit log, then a typed decision when `decide:` is set).
 */
export const RESPONSES = {
  plan: ["summary"],
  /** summary: chant's note on a refused wave carries a model's summary above the diff, with `agent.wave-refused`'s settings. */
  "wave-refused": ["diff", "summary", "off"],
  "apply-failed": ["triage", "off"],
  drift: ["issue", "pull-request", "attribute", "off"],
  tips: ["pull-request", "off"],
  fmt: ["commit", "off"],
  publish: ["notes", "off"],
  /** next-wave: with `rollouts:` set, init writes a job that runs `respond rollout` on that schedule, so a merged and applied wave's next one opens within one interval. off leaves the job out. */
  rollout: ["next-wave", "off"],
  "version-bump": ["off", "suggest"],
  /** terragucci#30: a typed decision flags a pull request whose description leaves out what its plan destroys or replaces. Needs `decide:`. */
  description: ["off", "check"],
} as const;
export type RespondEvent = keyof typeof RESPONSES;

/**
 * `respond:`. Beside the events' responses, `commit: true` answers
 * `/terragucci fmt` on a pull request with a commit of what the formatter
 * changes (./render-commit.ts). `respond.fmt` is the response to a push whose
 * check found formatting, and is on without a comment.
 */
export type RespondSettings = Partial<Record<RespondEvent, string>> & { commit?: boolean };
export const AGENT_VIA = ["forge"] as const;

/** The services `decide:` can name; each speaks the Jev request and response shape. */
export const DECIDE_BACKENDS = ["laya", "von", "decider", "jev"] as const;
export type DecideBackend = (typeof DECIDE_BACKENDS)[number];
export const QUESTION_TYPES = ["noul", "choice", "score"] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];

/**
 * `decide:`: the typed-decision service the opt-in uses ask (terragucci#28).
 * With no `decide:`, every use runs its deterministic response.
 */
export interface DecideSettings {
  /** Which service answers: laya (the terragucci-decide image), von, decider or jev. */
  backend: DecideBackend;
  /** The service's base URL; `/v1/systemone` is appended. Required except for jev, which defaults to TypeSafe's. */
  url?: string;
  /** The pinned model version. Required except for laya, which defaults to the version terragucci-decide serves. */
  model?: string;
  /** The environment variable holding the service's bearer token. Required for jev. */
  token_env?: string;
  /** The probability an answer needs before a use acts on it, per question type, between 0 and 1. */
  thresholds?: Partial<Record<QuestionType, number>>;
}

/** `dashboards:` in terragucci.yml, as a map. `true` takes every default. */
export interface DashboardSettings {
  /** Where the files go, relative to the repo. Default `observability/terragucci`. */
  dir?: string;
  /** The uid of the Grafana datasource that reads the Prometheus holding the metrics. Default `prometheus`. */
  prometheus?: string;
  /** The uid of the Grafana datasource that reads Tempo. Default `tempo`. */
  tempo?: string;
  /** The Grafana folder the dashboards and Grafana-managed rules go in. Default `terragucci`. */
  folder?: string;
  /** Where Grafana's container finds the dashboard files. Default `/var/lib/grafana/dashboards/terragucci`. */
  path?: string;
  /** Alert when a project's drift is older than this. Default `1d`. */
  drift_age?: string;
  /** Alert when a wave has waited for its approval longer than this. Default `4h`. */
  wave_wait?: string;
  /** Alert when a project's drift run has not run for this long. Default `2d`. */
  schedule?: string;
}

export const DASHBOARD_KEYS = ["dir", "prometheus", "tempo", "folder", "path", "drift_age", "wave_wait", "schedule"] as const;
export const DASHBOARD_DURATION_KEYS = ["drift_age", "wave_wait", "schedule"] as const;

/**
 * `agent.wave-refused`: the model chant's refused-wave note runs with
 * `respond.wave-refused: summary` (chant's `waveSummary`). Read with
 * `summary` only. The model gets the diff on stdin and its key alone.
 */
export interface WaveRefusedAgentSettings {
  /** The model's command line, prompt on stdin and summary on stdout. Default: chant's review command with `--output-format json`. */
  command?: string;
  /** The secret holding the model's key. Default `ANTHROPIC_API_KEY`. */
  key_secret?: string;
  /** Minutes the command may run. Default 10. */
  timeout?: number;
  /** The most summaries a day. */
  max_runs?: number;
  /** The most US dollars the summaries may cost a day. */
  max_cost_usd?: number;
}

/** The settings of `agent.wave-refused`. */
export const AGENT_WAVE_REFUSED_KEYS = ["command", "key_secret", "timeout", "max_runs", "max_cost_usd"] as const;

/**
 * `agent.comment`: the `/terragucci agent <ask>` pull request comment, off
 * unless set. The comment starts a job that runs a coding agent on the pull
 * request's head branch and pushes what it changes with `agent.token_env`'s
 * token. The job gets no cloud credentials: no `oidc` role. `true` takes every
 * default.
 */
export interface AgentCommentSettings {
  /** The agent's command line, run in the checkout with the prompt on stdin. Default: Claude Code in print mode with file tools only (AGENT_COMMAND in agent-comment.ts). */
  command?: string;
  /** The secret holding the model's API key, mapped into the agent's step alone. Default `ANTHROPIC_API_KEY`. */
  key_secret?: string;
  /** The most turns the agent takes, as `$TG_AGENT_MAX_TURNS`. Default 30. */
  max_turns?: number;
  /** The most the agent may spend, in US dollars, as `$TG_AGENT_MAX_COST_USD`. The agent job is stopped and nothing is pushed when the cost it reports is above it. No default: without it there is no money limit. */
  max_cost_usd?: number;
  /** Minutes before the agent's job is stopped. Default 30. */
  timeout?: number;
}

/**
 * `image` as a map: the base of terragucci's own images, the image every job
 * runs in, and whether it is a prepared image carrying a provider mirror
 * (`terragucci image recipe` writes one). With `mirror` set, tf-check checks
 * the mirror covers every lock file.
 */
export interface ImageSettings {
  /** The image reference, built FROM the terragucci image for the binary. Without it the jobs run in terragucci's own image. */
  name?: string;
  /** The provider mirror's directory in the image; `true` is the one the recipe writes (MIRROR_DIR). Needs `name`. */
  mirror?: string | true;
  /** The set of terragucci's images the jobs run in, and the recipe builds FROM: `debian` (the default) or `chainguard`. */
  base?: "debian" | "chainguard";
}

export const IMAGE_KEYS = ["name", "mirror", "base"] as const;

/** The values `image.base` takes. */
export const IMAGE_BASE_VALUES = ["debian", "chainguard"] as const;

/**
 * `control`: after a member repo's apply on the default branch succeeds, its pipeline sends a dispatch to the
 * control repo (a repository_dispatch on GitHub, a pipeline trigger on GitLab, a workflow dispatch on Forgejo),
 * and the control repo runs the member's dependents with `chant workspace run --dependents-of`. The token the
 * member holds is for that one call.
 */
export interface ControlSettings {
  /** The control repo, as a project key: `<host>/<owner>/<name>`. Its host says which forge's dispatch is sent. */
  repo: string;
  /** The control repo's forge, when its host does not say (forgeFromHost). */
  forge?: ForgeName;
  /** The Op the control repo runs on the member's dependents (`chant workspace run --op`). */
  op: string;
  /** The member's name in the control repo's workspace. Default: the repo's name. */
  member?: string;
  /** The secret holding the token that may dispatch to the control repo. Default `TERRAGUCCI_CONTROL_TOKEN`. */
  token_env?: string;
  /** The secret holding a read-only token for the control repo, which the generated tf-plan job checks it out with. Default `TERRAGUCCI_CONTROL_READ_TOKEN`; the job's own token is used when the secret is not set. Never the dispatch token. */
  read_token_env?: string;
  /** The branch of the control repo a GitLab pipeline or a Forgejo workflow runs on. Default `main`; GitHub's dispatch always runs the default branch. */
  ref?: string;
  /**
   * `control.release`: the dispatch carries the release digest the applied commit was cut into (chant's `release`
   * of `ControlSettingsInput`, sent as `CHANT_CONTROL_RELEASE`), so a downstream run reads that release's artifacts.
   * Off unless `true`.
   */
  release?: boolean;
}

/** `templates`' settings. */
export const TEMPLATES_KEYS = ["registry", "apps", "require", "token_env"] as const;
/** `templates.require`: `signed` takes a signed or verified version, `any` an unsigned one too. */
export const TEMPLATES_REQUIRE = ["signed", "any"] as const;
export const WATCH_KEYS = ["module", "provider", "follow", "min_age"] as const;
export const ROLLOUTS_KEYS = ["schedule", "watch", "soak", "repositories", "canary", "token_env"] as const;
/** A repository's path on its forge, as `rollouts.repositories` lists it. */
export const ROLLOUTS_REPOSITORY = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/;
/**
 * `rollouts.soak` takes the stage soak's words (`environments.<name>.soak`,
 * chant's soak): `duration` and `checks`, each check a `kind` and `on_fail`.
 * `after` and `conditions` are the earlier spelling, still read.
 */
export const SOAK_KEYS = ["duration", "checks", "overrides", "after", "conditions"] as const;
export const SOAK_OVERRIDE_KEYS = ["module", "provider", "duration", "checks", "after", "conditions"] as const;
/** A soak check's `on_fail`, as chant's soak takes it: `restart` (chant's default) or `hold`. */
export const SOAK_ON_FAIL = ["restart", "hold"] as const;
/** What a soak checks on the wave's roots before the next wave opens: an open drift issue, a failed apply, a policy denial. */
export const SOAK_CONDITIONS = ["drift", "apply", "policy"] as const;
export type SoakCondition = (typeof SOAK_CONDITIONS)[number];
export const FOLLOW_BUMPS = ["patch", "minor", "major"] as const;
export type FollowBump = (typeof FOLLOW_BUMPS)[number];
/** The bumps a watch rule follows when it names none: a major release changes an interface, so it is a person's to start. */
export const FOLLOW_DEFAULT: readonly FollowBump[] = ["patch", "minor"];

/**
 * One `rollouts.watch` rule: a module glob or a provider glob, which bumps of
 * it to follow, and how old a release is before it is picked up.
 */
export interface WatchRule {
  /** A glob over the module's source, with or without its registry host: `terraform-aws-modules/vpc/aws`, or `terraform-aws-modules/*` for each of the namespace's. */
  module?: string;
  /** A glob over the provider's address, with or without its registry host: `hashicorp/*`. */
  provider?: string;
  /** Default patch and minor. */
  follow?: FollowBump[];
  /** A duration in minutes, hours or days (`3d`): a release younger than it waits. */
  min_age?: string;
}

/** One check of a rollout's soak, in chant's soak words: a kind a rollout reads, and what a failing one does. */
export interface RolloutSoakCheck {
  kind: SoakCondition;
  on_fail?: (typeof SOAK_ON_FAIL)[number];
}

/** `rollouts.soak` for the rollouts a module or provider glob names; the other keys fall back to the soak's own. */
export interface SoakOverride {
  module?: string;
  provider?: string;
  /** A duration in minutes, hours or days (`6h`), or `0` for no wait. `duration` as written; `after` is its earlier spelling. */
  after?: string;
  /** The kinds of `checks`; `conditions` as written is the earlier spelling, each a check with `on_fail: hold`. */
  conditions?: SoakCondition[];
  /** `checks` as written, in chant's soak words. */
  checks?: RolloutSoakCheck[];
}

/** How long a wave applied before the next one opens, and what must hold on its roots meanwhile, read onto one shape by rolloutsSoak. */
export interface SoakSettings {
  /** A duration in minutes, hours or days (`24h`), counted from when the wave's pull request merged. `0` waits for the checks alone. `duration` as written; `after` is its earlier spelling. */
  after: string;
  /** The kinds of `checks`, checked on every run once `after` has passed. Default none. */
  conditions?: SoakCondition[];
  /** `checks` as written, in chant's soak words; absent with the earlier `conditions`, whose checks hold on a failure. */
  checks?: RolloutSoakCheck[];
  /** Per module or provider: the first rule that names the rollout decides. */
  overrides?: SoakOverride[];
}

/** The soak as terragucci.yml writes it, in either spelling. */
type SoakWritten = { duration?: string; after?: string; checks?: RolloutSoakCheck[]; conditions?: SoakCondition[] };

/** One soak map, either spelling, on the shape the rollout reads: `after`, `conditions`, and `checks` when they were written. */
function soakRead<T extends SoakWritten>(s: T): Omit<T, "duration"> {
  const { duration, ...rest } = s;
  const after = s.after ?? duration;
  const conditions = s.conditions ?? s.checks?.map((c) => c.kind);
  return { ...rest, ...(after !== undefined ? { after } : {}), ...(conditions !== undefined ? { conditions } : {}) };
}

export interface RolloutsSettings {
  /** The cron of the job that continues each rollout, and starts one for a watched release. */
  schedule: string;
  watch?: WatchRule[];
  /** A duration (`24h`) for the whole soak, or its map in either spelling (rolloutsSoak reads it). */
  soak?: string | (Partial<SoakSettings> & SoakWritten);
  /** The other repositories on this forge whose roots a rollout moves, by path (`acme/orders`). */
  repositories?: string[];
  /** The ones of `repositories` whose roots move in the first wave. */
  canary?: string[];
  /** The variable holding the token the rollout's pull requests are opened with. Default: `token_env`. */
  token_env?: string;
}

/** The settings a rollout's or a request's pull request is opened with: `rollouts.token_env` or `templates.token_env` in place of `token_env`. */
export function deliverySettings<S extends Pick<ProjectSettings, "token_env" | "rollouts" | "templates">>(settings: S, of: "rollouts" | "templates"): S {
  const own = settings[of];
  const tokenEnv = own && typeof own === "object" ? own.token_env : undefined;
  return tokenEnv ? { ...settings, token_env: tokenEnv } : settings;
}

/** The other repositories a rollout moves roots in, and whether each is a canary. */
export const rolloutsRepositories = (r: ResolvedSettings["rollouts"]): { path: string; canary: boolean }[] =>
  r && typeof r === "object" ? (r.repositories ?? []).map((path) => ({ path, canary: r.canary?.includes(path) ?? false })) : [];

/** The cron `rollouts` names, in either of its forms. */
export const rolloutsSchedule = (r: ResolvedSettings["rollouts"]): string | undefined => (typeof r === "string" ? r : r && typeof r === "object" ? r.schedule : undefined);

/** The rules `rollouts.watch` names; none when `rollouts` is the cron alone. */
export const rolloutsWatch = (r: ResolvedSettings["rollouts"]): WatchRule[] => (r && typeof r === "object" ? (r.watch ?? []) : []);

/** The soak `rollouts` names, in either of its forms: a duration is the soak with no conditions. */
export const rolloutsSoak = (r: ResolvedSettings["rollouts"]): SoakSettings | undefined => {
  const soak = r && typeof r === "object" ? r.soak : undefined;
  if (soak === undefined) return undefined;
  if (typeof soak === "string") return { after: soak };
  const read = soakRead(soak as SoakSettings & SoakWritten) as SoakSettings;
  return { ...read, ...(soak.overrides ? { overrides: soak.overrides.map((o) => soakRead(o as SoakOverride & SoakWritten)) } : {}) };
};

/** A soak duration: a TTL, or `0`. Milliseconds, or undefined when it is neither. */
export const soakMs = (v: string): number | undefined => (v === "0" ? 0 : ttlMs(v));

function soakProblems(v: unknown, where: string): string[] {
  if (typeof v === "string") return soakMs(v) === undefined ? [`${where} must be a duration in minutes, hours or days, such as 24h, or a map (settings: ${SOAK_KEYS.join(", ")})`] : [];
  if (!isObject(v)) return [`${where} must be a duration such as 24h, or a map (settings: ${SOAK_KEYS.join(", ")})`];
  const out: string[] = [];
  const dur = (x: unknown, at: string) => {
    if (!(typeof x === "string" && soakMs(x) !== undefined)) out.push(`${at} must be a duration in minutes, hours or days, such as 24h, or 0`);
  };
  const conds = (x: unknown, at: string) => {
    if (!(Array.isArray(x) && x.length > 0 && x.every((c) => (SOAK_CONDITIONS as readonly unknown[]).includes(c)))) out.push(`${at} must be a list of ${SOAK_CONDITIONS.join(", ")}`);
  };
  // chant's soak words, as environments.<name>.soak takes them: each check a kind a rollout reads, and on_fail.
  const checks = (x: unknown, at: string) => {
    if (!Array.isArray(x) || x.length === 0) return void out.push(`${at} must be a list of checks, each a map with kind (${SOAK_CONDITIONS.join(", ")}) and on_fail (${SOAK_ON_FAIL.join(", ")})`);
    x.forEach((c, i) => {
      const ci = `${at}[${i}]`;
      if (!isObject(c)) return void out.push(`${ci} must be a map with kind and on_fail`);
      for (const k of Object.keys(c)) if (k !== "kind" && k !== "on_fail") out.push(`${ci}.${k} is not a setting of a rollout's soak check (settings: kind, on_fail)`);
      if (!(SOAK_CONDITIONS as readonly unknown[]).includes(c.kind)) out.push(`${ci}.kind must be one of ${SOAK_CONDITIONS.join(", ")}, the checks a rollout reads on its projects; environments.<name>.soak takes the other kinds of chant's soak`);
      if (c.on_fail !== undefined && !(SOAK_ON_FAIL as readonly unknown[]).includes(c.on_fail)) out.push(`${ci}.on_fail must be one of ${SOAK_ON_FAIL.join(", ")}`);
    });
  };
  // One map takes one spelling of each: the key, or its earlier spelling.
  const spelling = (m: Record<string, unknown>, at: string) => {
    if (m.duration !== undefined && m.after !== undefined) out.push(`${at} sets duration and after; after is the earlier spelling of duration, so keep duration`);
    if (m.checks !== undefined && m.conditions !== undefined) out.push(`${at} sets checks and conditions; conditions is the earlier spelling of checks, so keep checks`);
  };
  for (const k of Object.keys(v)) if (!(SOAK_KEYS as readonly string[]).includes(k)) out.push(`${where}.${k} is not a setting (settings: ${SOAK_KEYS.join(", ")})`);
  spelling(v, where);
  if (v.duration !== undefined) dur(v.duration, `${where}.duration`);
  else dur(v.after, `${where}.duration`);
  if (v.checks !== undefined) checks(v.checks, `${where}.checks`);
  if (v.conditions !== undefined) conds(v.conditions, `${where}.conditions`);
  if (v.overrides !== undefined) {
    if (!Array.isArray(v.overrides) || v.overrides.length === 0) out.push(`${where}.overrides must be a list of rules`);
    else {
      v.overrides.forEach((rule, i) => {
        const at = `${where}.overrides[${i}]`;
        if (!isObject(rule)) return void out.push(`${at} must be a map (settings: ${SOAK_OVERRIDE_KEYS.join(", ")})`);
        for (const k of Object.keys(rule)) if (!(SOAK_OVERRIDE_KEYS as readonly string[]).includes(k)) out.push(`${at}.${k} is not a setting (settings: ${SOAK_OVERRIDE_KEYS.join(", ")})`);
        const named = (["module", "provider"] as const).filter((k) => rule[k] !== undefined);
        if (named.length !== 1) out.push(`${at} names a module or a provider glob, and one of them`);
        for (const k of named) if (!(typeof rule[k] === "string" && (rule[k] as string).trim() !== "")) out.push(`${at}.${k} must be a glob such as terraform-aws-modules/*/aws`);
        spelling(rule, at);
        if (rule.after === undefined && rule.duration === undefined && rule.conditions === undefined && rule.checks === undefined) out.push(`${at} sets duration, checks, or both`);
        if (rule.duration !== undefined) dur(rule.duration, `${at}.duration`);
        if (rule.after !== undefined) dur(rule.after, `${at}.after`);
        if (rule.checks !== undefined) checks(rule.checks, `${at}.checks`);
        if (rule.conditions !== undefined) conds(rule.conditions, `${at}.conditions`);
      });
    }
  }
  return out;
}

/** The problems in a `rollouts` value: a cron, false, or a map of the cron and the watch rules. */
export function rolloutsProblems(v: unknown, where: string): string[] {
  if (v === false || (typeof v === "string" && v.trim() !== "")) return [];
  if (!isObject(v)) return [`${where} must be a cron schedule, false, or a map (settings: ${ROLLOUTS_KEYS.join(", ")})`];
  const out: string[] = [];
  for (const k of Object.keys(v)) if (!(ROLLOUTS_KEYS as readonly string[]).includes(k)) out.push(`${where}.${k} is not a setting (settings: ${ROLLOUTS_KEYS.join(", ")})`);
  if (!(typeof v.schedule === "string" && v.schedule.trim() !== "")) out.push(`${where}.schedule must be a cron schedule`);
  if (v.watch !== undefined) {
    if (!Array.isArray(v.watch) || v.watch.length === 0) out.push(`${where}.watch must be a list of rules`);
    else {
      v.watch.forEach((rule, i) => {
        const at = `${where}.watch[${i}]`;
        if (!isObject(rule)) return void out.push(`${at} must be a map (settings: ${WATCH_KEYS.join(", ")})`);
        for (const k of Object.keys(rule)) if (!(WATCH_KEYS as readonly string[]).includes(k)) out.push(`${at}.${k} is not a setting (settings: ${WATCH_KEYS.join(", ")})`);
        const named = (["module", "provider"] as const).filter((k) => rule[k] !== undefined);
        if (named.length !== 1) out.push(`${at} names a module or a provider glob, and one of them`);
        for (const k of named) if (!(typeof rule[k] === "string" && (rule[k] as string).trim() !== "")) out.push(`${at}.${k} must be a glob such as terraform-aws-modules/*/aws`);
        if (rule.follow !== undefined && !(Array.isArray(rule.follow) && rule.follow.length > 0 && rule.follow.every((b) => (FOLLOW_BUMPS as readonly unknown[]).includes(b)))) out.push(`${at}.follow must be a list of ${FOLLOW_BUMPS.join(", ")}`);
        if (rule.min_age !== undefined && !(typeof rule.min_age === "string" && ttlMs(rule.min_age) !== undefined)) out.push(`${at}.min_age must be a duration in minutes, hours or days, such as 3d`);
      });
    }
  }
  if (v.token_env !== undefined && !(typeof v.token_env === "string" && SECRET_NAME.test(v.token_env))) out.push(`${where}.token_env must name the secret holding the token a rollout's pull requests are opened with, such as ROLLOUT_TOKEN`);
  if (v.soak !== undefined) out.push(...soakProblems(v.soak, `${where}.soak`));
  for (const k of ["repositories", "canary"] as const) {
    const list = v[k];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length === 0 || !list.every((p) => typeof p === "string" && ROLLOUTS_REPOSITORY.test(p))) out.push(`${where}.${k} must list repositories by their path on this forge, such as [acme/orders]`);
    else if (new Set(list).size !== list.length) out.push(`${where}.${k} names a repository twice`);
  }
  if (Array.isArray(v.canary)) for (const c of v.canary) if (typeof c === "string" && !(Array.isArray(v.repositories) && v.repositories.includes(c))) out.push(`${where}.canary names ${c}, which ${where}.repositories does not list`);
  return out;
}

/** Where a requested app's root goes by default. */
export const TEMPLATES_APPS = "apps/{name}";

export interface TemplatesSettings {
  /** The registry URL whose release catalog lists the templates. Default `modules.registry.url`. */
  registry?: string;
  /** The path of a requested app's root, with `{name}` in it. Default `apps/{name}`. */
  apps?: string;
  /** The lowest attestation a template version needs. Default `signed`. */
  require?: (typeof TEMPLATES_REQUIRE)[number];
  /** The variable holding the token a request's pull request is opened with. Default: `token_env`. */
  token_env?: string;
}

/** The problems of a `templates` value. */
export function templatesProblems(v: unknown, where: string): string[] {
  if (!isObject(v)) return [`${where} must be a map (settings: ${TEMPLATES_KEYS.join(", ")})`];
  const out: string[] = [];
  for (const k of Object.keys(v)) if (!(TEMPLATES_KEYS as readonly string[]).includes(k)) out.push(`${where}.${k} is not a setting (settings: ${TEMPLATES_KEYS.join(", ")})`);
  if (v.registry !== undefined && !(typeof v.registry === "string" && /^https?:\/\/[^\s/]+/.test(v.registry))) out.push(`${where}.registry must be the registry's URL, such as https://modules.example.com`);
  if (v.apps !== undefined) {
    if (typeof v.apps !== "string" || !v.apps.includes("{name}")) out.push(`${where}.apps must be a path with {name} in it, such as apps/{name}`);
    else if (v.apps.startsWith("/") || v.apps.split("/").some((p) => p === ".." || p === "")) out.push(`${where}.apps must be a relative path inside the repo, such as apps/{name}`);
  }
  if (v.require !== undefined && !(TEMPLATES_REQUIRE as readonly string[]).includes(v.require as string)) out.push(`${where}.require must be one of ${TEMPLATES_REQUIRE.join(", ")}`);
  if (v.token_env !== undefined && !(typeof v.token_env === "string" && SECRET_NAME.test(v.token_env))) out.push(`${where}.token_env must name the secret holding the token a request's pull request is opened with, such as REQUEST_TOKEN`);
  return out;
}

export const CONTROL_KEYS = ["repo", "op", "forge", "member", "token_env", "read_token_env", "ref", "release"] as const;
/** The token a member holds for the dispatch when `control.token_env` is unset. */
export const CONTROL_TOKEN_ENV = "TERRAGUCCI_CONTROL_TOKEN";
/** The secret the plan job reads the control repo with when `control.read_token_env` is unset: read-only, and not the dispatch token. */
export const CONTROL_READ_TOKEN_ENV = "TERRAGUCCI_CONTROL_READ_TOKEN";
/** A member name or Op name as the control repo's workspace spells them; the dispatch carries both into a shell line. */
export const CONTROL_NAME = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,127}$/;
/** A branch name the dispatch may carry into a URL and a shell line. */
export const CONTROL_REF = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,127}$/;

function forgeFromHostSafe(repo: string): ForgeName | undefined {
  try {
    return forgeFromHost(parseProjectKey(repo).host);
  } catch {
    return undefined;
  }
}

/** The problems with `control`. */
export function controlProblems(v: unknown, where: string): string[] {
  if (!isObject(v)) return [`${where} must be a map (settings: ${CONTROL_KEYS.join(", ")})`];
  const out: string[] = [];
  for (const k of Object.keys(v)) if (!(CONTROL_KEYS as readonly string[]).includes(k)) out.push(`${where}.${k} is not a setting (settings: ${CONTROL_KEYS.join(", ")})`);
  if (typeof v.repo !== "string") out.push(`${where}.repo must be the control repo's project key, such as github.com/acme/control`);
  else {
    try {
      parseProjectKey(v.repo);
    } catch {
      out.push(`${where}.repo must be the control repo's project key, such as github.com/acme/control`);
    }
  }
  if (!(typeof v.op === "string" && CONTROL_NAME.test(v.op))) out.push(`${where}.op must name the Op the control repo runs on this repo's dependents, such as deploy`);
  oneOf(v.forge, FORGES, `${where}.forge`, out);
  if (typeof v.repo === "string" && v.forge === undefined && !forgeFromHostSafe(v.repo)) out.push(`${where}.forge is needed: ${v.repo}'s host does not say which forge it is`);
  if (v.member !== undefined && !(typeof v.member === "string" && CONTROL_NAME.test(v.member))) out.push(`${where}.member must be this repo's name in the control repo's workspace`);
  if (v.token_env !== undefined && !(typeof v.token_env === "string" && SECRET_NAME.test(v.token_env))) out.push(`${where}.token_env must name the secret holding the dispatch token, such as ${CONTROL_TOKEN_ENV}`);
  if (v.read_token_env !== undefined && !(typeof v.read_token_env === "string" && SECRET_NAME.test(v.read_token_env))) out.push(`${where}.read_token_env must name the secret holding a read-only token for the control repo, such as ${CONTROL_READ_TOKEN_ENV}`);
  else if (typeof v.read_token_env === "string" && v.read_token_env === (v.token_env ?? CONTROL_TOKEN_ENV)) out.push(`${where}.read_token_env must not be the dispatch token's secret (${v.read_token_env}): the plan job runs the change's code`);
  if (v.ref !== undefined && !(typeof v.ref === "string" && CONTROL_REF.test(v.ref))) out.push(`${where}.ref must be a branch name`);
  if (v.release !== undefined && typeof v.release !== "boolean") out.push(`${where}.release must be true or false`);
  return out;
}

/** Where `terragucci image recipe` puts the provider mirror in the image. */
export const MIRROR_DIR = "/usr/share/terragucci/providers";

const IMAGE_REF = /^[^\s]+$/;

/** The image reference `image` names, in either form. */
export function imageName(image: string | ImageSettings | undefined): string | undefined {
  return typeof image === "string" ? image : image?.name;
}

/** The set of terragucci's images `image` picks: `debian` unless it says `base: chainguard`. */
export function imageBase(image: string | ImageSettings | undefined): "debian" | "chainguard" {
  return typeof image === "object" && image !== null && image.base === "chainguard" ? "chainguard" : "debian";
}

/** The provider mirror's directory in the image `image` names, when it carries one. */
export function imageMirror(image: string | ImageSettings | undefined): string | undefined {
  if (typeof image !== "object" || image === null || image.mirror === undefined) return undefined;
  return image.mirror === true ? MIRROR_DIR : image.mirror;
}

/** The problems with `image`: a reference, or a map of `name`, `mirror` and `base`. */
export function imageProblems(v: unknown, where: string): string[] {
  const refProblem = `must be an image reference, such as registry.example.com/infra/terragucci-tofu:1.2.3, built FROM the terragucci image for the binary`;
  if (typeof v === "string") return IMAGE_REF.test(v) ? [] : [`${where} ${refProblem}`];
  if (!isObject(v)) return [`${where} must be an image reference, or a map (settings: ${IMAGE_KEYS.join(", ")})`];
  const out: string[] = [];
  for (const k of Object.keys(v)) if (!(IMAGE_KEYS as readonly string[]).includes(k)) out.push(`${where}.${k} is not a setting (settings: ${IMAGE_KEYS.join(", ")})`);
  if (v.name === undefined) {
    if (v.base === undefined) out.push(`${where} as a map needs name (the image to run in) or base (${IMAGE_BASE_VALUES.join(" or ")})`);
    if (v.mirror !== undefined) out.push(`${where}.mirror needs ${where}.name: the mirror is in the image you built and pushed, which name gives`);
  } else if (!(typeof v.name === "string" && IMAGE_REF.test(v.name))) out.push(`${where}.name ${refProblem}`);
  if (v.base !== undefined && !(IMAGE_BASE_VALUES as readonly unknown[]).includes(v.base)) out.push(`${where}.base must be ${IMAGE_BASE_VALUES.join(" or ")}`);
  if (v.mirror !== undefined && v.mirror !== true && !(typeof v.mirror === "string" && v.mirror.startsWith("/"))) {
    out.push(`${where}.mirror must be true (the recipe's ${MIRROR_DIR}) or the mirror's absolute directory in the image`);
  }
  return out;
}

export const AGENT_COMMENT_KEYS = ["command", "key_secret", "max_turns", "max_cost_usd", "timeout"] as const;

/**
 * `agent.alert` and `agent.apply-failed`: an agent that opens a pull request for the facts chant records, the
 * production alerts its relay verified and the applies that failed. Chant's agent job reads them from
 * `chant/lifecycle` on a schedule and when the relay (alerts) starts its workflow. The run shape is
 * `agent.comment`'s, with the minutes in which one member's facts join a run and the secret the facts are signed with.
 * Off unless set; `true` takes every default.
 */
export interface AgentFactsSettings extends AgentCommentSettings {
  /** The minutes in which one member's facts join one run, 1 to 1440. Default 15. */
  window?: number;
  /** The secret holding the relay key the facts are signed and checked with. Default `CHANT_RELAY_KEY`. */
  relay_key_secret?: string;
}

/** `agent.schedule`: an agent that does a recurring task on a cron and opens a pull request. Needs `cron` and `task`. */
export interface AgentScheduleSettings extends AgentCommentSettings {
  /** When the agent runs, a five-field cron. */
  cron: string;
  /** What the agent does on each run, at most 4000 characters. */
  task: string;
  /** The minutes inside which a run started again joins the run already made, 1 to 1440. Default 15. */
  window?: number;
}

export const AGENT_FACTS_KEYS = [...AGENT_COMMENT_KEYS, "window", "relay_key_secret"] as const;
export const AGENT_SCHEDULE_KEYS = [...AGENT_COMMENT_KEYS, "window", "cron", "task"] as const;
/** The most characters of a scheduled agent's task (chant's AGENT_TASK_MAX). */
export const AGENT_TASK_MAX = 4000;

/**
 * `agent.drift`: when the drift job opens the drift issue, a job runs a coding
 * agent on the default branch with the drift report, and a second job opens a
 * pull request with what it changed, with `agent.token_env`'s token. The
 * agent's job holds no forge token and no cloud role. Its settings are
 * `agent.comment`'s (AgentCommentSettings); `true` takes every default.
 */
export const AGENT_DRIFT_KEYS = AGENT_COMMENT_KEYS;

/** Why `agent.drift` and `respond.drift: pull-request` do not go together. */
export const AGENT_DRIFT_RESPOND = "agent.drift opens the drift pull request itself, so the codified one would be a second; set respond.drift to issue, attribute or off";

/**
 * `review`: a model reviews each pull request's intent against its plan
 * (review-agent.ts), off unless `agent` is true. It posts a note and never
 * approves; a `tf-apply` wave's policy reads its risk as `input.review`.
 */
export interface ReviewSettings {
  /** Turns the review on. */
  agent?: boolean;
  /** The command line, run with the prompt on stdin; it prints the review. Default: Claude Code in print mode with no tools (REVIEW_COMMAND in chant's op/activities/review-agent.ts). */
  command?: string;
  /** The secret holding the model's API key, mapped into the review command's step alone. Default `ANTHROPIC_API_KEY`. */
  key_secret?: string;
  /** The instructions file, read from the default branch. Default `.chant/review.md`, then `.terragucci/review.md`. */
  instructions?: string;
  /** Minutes before the review job is stopped. Default 10. */
  timeout?: number;
}

export const REVIEW_KEYS = ["agent", "command", "key_secret", "instructions", "timeout"] as const;

/** The settings one project (or one repo) can carry. Every key is optional. */
export interface ProjectSettings {
  /** Globs of root directories. Detected when absent. */
  roots?: string[];
  /**
   * Root glob to the `-backend-config` file or files the root's init takes,
   * relative to the root's directory. A root a glob matches reads its state
   * from them, and init, plan, apply, drift and the locks all use them.
   */
  backend_config?: Record<string, string | string[]>;
  /** Root glob to the `-var-file` file or files the root's plan takes, relative to the root's directory. An apply uses the plan it made. */
  var_files?: Record<string, string | string[]>;
  /**
   * A root directory to the names it runs under. Each name is a root called
   * `<directory>@<name>`, planned and applied in that directory with the
   * `backend_config` and `var_files` its own glob gives it, and ordered by
   * `waves.canary` and `waves.after` like any root.
   */
  instances?: Record<string, string[]>;
  /** The binary the pipeline runs. Detected when absent. */
  binary?: Binary;
  /**
   * The binary's version. Read from the roots' `required_version` when it pins one. As a map of root
   * glob to release, the version each root it matches runs (tofu and terraform, plain roots only).
   */
  version?: string | Record<string, string>;
  /** Each plain root's backend, provider and version files, which `terragucci generate` writes; see generate.ts. */
  generate?: GenerateSettings;
  /** The forge, for a host terragucci cannot name. */
  forge?: ForgeName;
  /** Where the project lives, for a forge not on https or the default port. */
  url?: string;
  /** When a wave waits for an approval. A loaded config holds the policy's current name: on-destroy reads as on-destructive. */
  gate?: GateName;
  /** What counts as a waiting wave's approval; see APPROVALS, or a map with the mode and `require_signed` (ApprovalSettings). Read from the config at base, never the applied commit's own. */
  approval?: Approval | ApprovalSettings;
  /** More approvers, or approvers with a role, for the waves whose roots a glob names; see ApprovalRuleSettings. Read from the config at base. */
  approval_rules?: ApprovalRuleNode[];
  /** When a change applies; see ApplySettings. */
  apply?: ApplySettings;
  /** A pull request label to root globs: a pull request that carries one plans only the roots they match (./plan-labels.ts). Read from the config at base. */
  labels?: Record<string, string[]>;
  /** When a pull request takes its root locks; see LOCKS. */
  locks?: Locks;
  /**
   * `canary`: globs for the wave that applies first. `jobs`: the most jobs one wave's roots or units spread across (GitHub and Forgejo).
   * `after`: plain roots only, for a root or glob the roots or globs it applies after, beside the order its `terraform_remote_state` reads give.
   * `compose`: plain roots only, opt-in beside the waves: the roots a change reaches plan as one composed run and apply as one (./compose.ts). Default false.
   * `compose_max`: the most roots one composed run covers; a change that reaches more applies in waves. Default 10.
   */
  waves?: { canary?: string[]; jobs?: number; after?: Record<string, string[]>; compose?: boolean; compose_max?: number };
  /** A cron schedule for tf-drift, or false. */
  drift?: string | false;
  /**
   * The command that writes the roots before any job reads them, such as
   * CDK Terrain's `npx cdktn synth`. Run from the repo's root, in the check,
   * plan, apply and drift jobs, on their own checkout.
   */
  synth?: string;
  /**
   * The image every job runs in, in place of terragucci's: one built FROM
   * the terragucci image for the binary, so the job still has terragucci and
   * the binary, plus what the `ci.hooks` need. A map names it under `name`
   * and says, with `mirror`, that it carries a provider mirror, and picks
   * with `base` which of terragucci's two image sets the jobs run in or the
   * recipe builds FROM (ImageSettings).
   */
  image?: string | ImageSettings;
  /**
   * Notifications: the names of the secrets holding a Slack or Teams
   * incoming webhook, and a generic webhook's address with the key that
   * signs its body. An apply job whose wave waits, is refused or fails posts
   * to each (notify.ts), and the drift job posts drift to Slack and Teams.
   * `relay` names the customer's relay (relay-host.ts) and `relay_key` the
   * secret holding the key it checks buttons with: a waiting wave's Slack
   * message gets chant's Approve and Decline buttons, its Teams card the
   * reply `@<relay> approve <reference>`, each signed with that key
   * (chant#4611).
   */
  notify?: { slack?: string; teams?: string; webhook?: string; webhook_key?: string; relay?: string; relay_key?: string };
  /**
   * Cost estimates per root in the plan note: Infracost on the customer's
   * own key (`key_secret`, default INFRACOST_API_KEY), or a `command` that
   * prints Infracost's JSON (report/cost.ts).
   */
  cost?: CostSettings;
  /**
   * GitLab only: the cron of the comments schedule, or false. The pipeline
   * gets a `comments` job that reads new merge request notes on that
   * schedule (comment-gitlab.ts), since GitLab starts no pipeline for a note.
   */
  comments?: string | false;
  /**
   * A cron schedule, or false: init writes a job that runs `terragucci respond
   * rollout --mode apply` on it, which opens the next wave of every rollout in
   * flight once the last one merged and applied. A single repo's key: a
   * control repo's rollout spans its projects, so it is continued from the
   * control repo. `respond.rollout: off` leaves the job out.
   */
  rollouts?: string | false | RolloutsSettings;
  /**
   * Apps from templates (`terragucci templates`, `terragucci request`): the
   * registry whose catalog lists the templates, where a requested app's root
   * goes, and the lowest attestation a template version needs.
   */
  templates?: TemplatesSettings;
  /**
   * The control repo to tell once the default branch's apply succeeded (ControlSettings). The pipeline gets a
   * job that sends the control repo a dispatch, and the control repo runs this project's dependents.
   */
  control?: ControlSettings;
  /** GitLab only: how the project keeps its forge token; see TOKEN_PROTECTIONS. */
  gitlab?: { token?: GitLabToken };
  runtime?: Runtime;
  /** With `runtime: prow`: the build clusters, the pods' service accounts, the token's Secret and where the job config goes (ProwSettings). */
  prow?: ProwSettings;
  /**
   * A bucket for plan reports: `s3://<bucket>`, `gs://<bucket>` or
   * `az://<account>/<container>`. `url` is the address that serves the bucket's
   * objects to a browser (a static site, a CDN, the store's public endpoint);
   * with it, the note, the index and the dashboards link the bucket's copy.
   * `role` is an AWS role the job assumes with its OIDC token to write the
   * reports, apart from the job's own role.
   */
  reports?: { bucket: string; endpoint?: string; prefix?: string; url?: string; role?: string };
  /** The environment variable holding the forge token. */
  token_env?: string;
  /** Environment variables every job gets. Values only, never secrets. */
  env?: Record<string, string>;
  /**
   * The runner each generated job runs on: a label, a list of labels the
   * runner must all carry, or on GitHub a runner group; or a map of
   * `default`, `plan`, `apply` and `drift` to one of those. Rendered as
   * `runs-on` on GitHub and Forgejo and as `tags` on GitLab. Unset, the jobs
   * run where they always have.
   */
  runner?: RunnerSettings;
  /**
   * The names of CI secrets and variables the jobs that plan, apply and check
   * drift get as environment variables of the same name, such as
   * TF_VAR_db_password: never their values. GitHub and Forgejo; GitLab hands
   * every job its CI/CD variables already, so there the key changes nothing.
   */
  pass?: PassSettings;
  /**
   * Values fetched at job time from a cloud's secret store, by root glob,
   * with the identity the root plans or applies with (./root-secrets.ts), and
   * set in that root's binary environment alone. Read from the project's
   * terragucci.yml by the stage.
   */
  secrets?: SecretSource[];
  /**
   * `endpoint`, the collector's OTLP/HTTP base URL, which the jobs get as
   * `OTEL_EXPORTER_OTLP_ENDPOINT` ({@link jobEnvOf}); `headers_secret`, the
   * secret holding `OTEL_EXPORTER_OTLP_HEADERS`, such as a collector's API
   * key, and `trace_url`: a link to a run's trace with `{trace_id}` in it
   * (Grafana's Explore, Tempo, Jaeger), which the report links.
   */
  telemetry?: { endpoint?: string; headers_secret?: string; trace_url?: string };
  tips?: boolean;
  modules?: ModulesSettings;
  /**
   * Cloud identities the pipeline takes over OIDC, so no long-lived keys sit in CI.
   * Plan runs pull-request code and gets the read-only identity; apply gets the
   * write one. The two must differ, on every cloud set.
   */
  oidc?: OidcSettings;
  /** How many roots of one dependency layer plan at once. Default: from the state backend. */
  parallelism?: number;
  /** Terragrunt settings, for a repo terragucci finds Terragrunt in. */
  terragrunt?: TerragruntSettings;
  /** Atmos settings, for a repo with an `atmos.yaml` at its root. */
  atmos?: AtmosSettings;
  /** Opt-in policy checks over each plan; see PolicySettings. */
  policy?: PolicySettings;
  /** The module and provider sources a root may use, checked before init, for every root or by root glob; see SourcesSettings and SourcesByRoot. Off when absent. */
  sources?: SourcesConfig;
  /** What tf-check runs beyond its own checks: the repo's pre-commit hooks; see CheckSettings. */
  check?: CheckSettings;
  /** The runner identity the jobs sign check evidence with; see EvidenceSettings. Off when absent. */
  evidence?: EvidenceSettings;
  /**
   * `atlantis plan` and `atlantis apply` comments read as `/terragucci plan`
   * and `/terragucci apply`. Off by default. The alias changes the words
   * only: the same checks decide (comment.ts).
   */
  atlantis_comments?: boolean;
  /**
   * Who may run each comment command, beyond write access: a list of logins
   * and `team:<org>/<team>` entries per command (`plan`, `apply`, `lock`,
   * `unlock`, `agent`, `action`, `skip-soak`) and `default` for the rest. Read
   * from the default branch (comment-allow.ts).
   */
  comment_allow?: CommentAllow;
  /** The response to each pipeline event; see RESPONSES. */
  respond?: RespondSettings;
  /**
   * The agent integration behind `agent.comment` and `agent.drift`. Its token
   * can comment, push a branch and open a pull request; the agent itself never
   * holds it.
   */
  agent?: { via?: (typeof AGENT_VIA)[number]; token_env?: string; login?: string; comment?: boolean | AgentCommentSettings; drift?: boolean | AgentCommentSettings; alert?: boolean | AgentFactsSettings; "apply-failed"?: boolean | AgentFactsSettings; "verify-failed"?: boolean | AgentFactsSettings; schedule?: AgentScheduleSettings; "wave-refused"?: WaveRefusedAgentSettings };
  /** The AI review of a pull request's intent against its plan; see ReviewSettings. Off when absent. */
  review?: ReviewSettings;
  /** The typed-decision service; see DecideSettings. Off when absent. A project's `decide` replaces the defaults' whole. */
  decide?: DecideSettings;
  /** The AWS region whose CloudTrail drift attribution reads. Default: the region the aws CLI already uses. */
  audit_region?: string;
  /**
   * The CloudWatch Logs group a CloudTrail trail delivers the state buckets'
   * S3 data events to, in `audit_region`: `terragucci audit record` reads it to name
   * who wrote a state version no wave or migration recorded. Read by the
   * audit job where it runs; no project's jobs read it.
   */
  audit_log_group?: string;
  /** Dashboards and alert rules written next to the pipeline. Off unless set. */
  dashboards?: boolean | DashboardSettings;
  /**
   * Jobs of your own that `init` and `reconcile` write into the generated
   * pipeline as they are: a map of job name to the job, in the forge's own
   * syntax, or the path of a YAML file in the repo that holds that map.
   */
  own_jobs?: string | Record<string, Record<string, unknown>>;
  /** Roots each pull request gets a copy of, under a state key of its own, destroyed on close or once its TTL passes; see EphemeralSettings. */
  ephemeral?: EphemeralSettings;
  /**
   * Named environments: each names its roots by glob and sets the keys that
   * vary for them (./environments.ts). A root in no environment takes the
   * top-level values. Read at base, like `gate`. A control repo's `defaults`
   * and project blocks merge them per environment name.
   */
  environments?: Record<string, EnvironmentSettings>;
  /**
   * The order a release moves through the environments, first to last: names
   * of `environments`, each once. `init` writes it into chant.config.ts
   * `environments` and writes the roots as chant components
   * (./promotion.ts), which `terragucci promote` and `rollback` deploy. With
   * it, `terragucci ci` writes `.chant/pipeline.ts`, one stage per name
   * (./pipeline.ts).
   */
  promotion?: string[];
  /**
   * `risk.approve_above`: the change risk score, from 0 to 1, above which a
   * wave needs an approval of its own, whatever its gate says. chant scores
   * each wave's change set (`holds.risk`); the score only adds approvals.
   */
  risk?: RiskSettings;
  /**
   * `replan_dependents`: the roots whose dependents are planned again when an
   * output they read changes after an apply. chant's wave job runs the step
   * (`replanDependents` in the waves spec).
   */
  replan_dependents?: string[];
  /** `config_sets.<set>`: shared sets of config and secrets that environments import (chant's `EnvironmentSets.configSets`). */
  config_sets?: Record<string, EnvironmentSetSettings>;
  /** `release.cut` and `release.label`: the release a merge cuts once the first stage applied (`.chant/pipeline.ts` `release`). */
  release?: ReleaseSettings;
  /** `promote.approval`: what an approval of a promote covers (`.chant/pipeline.ts` `promote`). */
  promote?: PromoteSettings;
  /** `recheck.schedule`: the cron line a promotion a soak holds is tried again on (`.chant/pipeline.ts` `recheck`). */
  recheck?: { schedule: string };
}

/** `risk` at the top level or under an environment, in the words of chant's vocabulary. */
export interface RiskSettings {
  /** The score, from 0 to 1, above which a plan needs an approval of its own. */
  approve_above?: number;
  /** Under an environment only: the approval rules the stage's gate takes on top of its own when the risk is over its score. */
  approval_rules?: StageApprovalRule[];
  /** At the top level only: questions the review of each pull request answers, whose answers count in the score. */
  questions?: RiskQuestion[];
}

/** One of `risk.questions`: chant's change risk question in the config's words. */
export interface RiskQuestion {
  id: string;
  text: string;
  /** Its weight in the score, from 0 to 1. */
  weight: number;
  /** An answer above this asks for an approval whatever the score; so does no answer. */
  approve_above?: number;
}

/** `risk.questions` in chant's words. */
export const riskQuestionsOf = (s: Pick<ProjectSettings, "risk">): ChangeRiskQuestion[] =>
  (s.risk?.questions ?? []).map(({ approve_above, ...q }) => ({ ...q, ...(approve_above !== undefined ? { approveAbove: approve_above } : {}) }));

/** What is wrong with `risk.questions`: chant's own checks, then what has to be set for them to be answered and read. */
export function riskQuestionProblems(s: Record<string, unknown>, where: string): string[] {
  const risk = isObject(s.risk) ? s.risk : {};
  if (risk.questions === undefined) return [];
  const words = Array.isArray(risk.questions) ? risk.questions.map((q) => (isObject(q) ? Object.fromEntries(Object.entries(q).map(([k, v]) => [k === "approve_above" ? "approveAbove" : k, v])) : q)) : risk.questions;
  const out = changeRiskProblems("risk", { questions: words }, { quorum: false, questions: true }).map((p) => `${where}.${p.replaceAll("`", "").replaceAll("approveAbove", "approve_above")}`);
  if (!(isObject(s.review) && s.review.agent === true)) out.push(`${where}.risk.questions: the review answers them, so set review.agent to true`);
  if (risk.approve_above === undefined) out.push(`${where}.risk.questions: an answer counts in the risk score, so set risk.approve_above, the score above which a wave waits for an approval`);
  return out;
}

/** `release`: whether a merge cuts a release once the first stage applied, and its label. */
export interface ReleaseSettings {
  cut?: boolean;
  /** A label, or `auto` for the next version. */
  label?: string;
  /** The version an `auto` cut starts from in a repo with no release. */
  first?: string;
}

/** `promote`: how a promote takes a release into an environment under `apply.when: release`. */
export interface PromoteSettings {
  /** What one approval covers (PROMOTE_APPROVALS). Unset: each wave's gate decides its own plan. */
  approval?: PromoteApprovalSetting;
}

/** One environment's or shared set's config and secrets (chant's `EnvironmentSet`, in snake_case). */
export interface EnvironmentSetSettings {
  imports?: string[];
  config?: Record<string, string>;
  /** A forge secret's name, or a map with one of `forge_secret`, `aws_secrets_manager` (with `json_key`, `region`), `gcp_secret_manager`, `azure_key_vault`. */
  secrets?: Record<string, string | Record<string, string>>;
}

/** A stage's approval rule (chant's quorum rule, in the vocabulary's words) or an `all`/`any` group of them. */
export type StageApprovalRule =
  | { name?: string; count: number; roles?: string[]; not_author?: boolean; proven?: boolean; roots?: string[] }
  | { name?: string; all: StageApprovalRule[] }
  | { name?: string; any: StageApprovalRule[] };

/** An environment's name: lower-case letters, digits, `-` and `_`. */
export const ENVIRONMENT_NAME = /^[a-z0-9_-]+$/;
/**
 * The keys of an environment that set how its stage behaves. terragucci passes
 * each to chant unchanged (./pipeline.ts), in the words of chant's
 * vocabulary page, and chant checks their values when it folds the pipeline.
 */
export const ENVIRONMENT_STAGE_KEYS = [
  "approval",
  "approval_rules",
  "hold",
  "freeze",
  "failure_tolerance",
  "after",
  "queue",
  "urgent",
  "pause_after_rollback",
  "on_verify_fail",
  "canary",
  "soak",
  "publish",
  "reads",
  "agent_steps",
  "hooks",
  "risk",
  "replan_dependents",
  "config",
  "secrets",
  "imports",
] as const;
/** The moments of `environments.<name>.hooks.<when>`, chant's wave hook moments as its vocabulary spells them. */
export const STAGE_HOOK_MOMENTS = ["before-observe", "before-plan", "after-plan", "after-gate", "before-apply", "after-apply"] as const;
/** The keys of one stage hook. */
export const STAGE_HOOK_KEYS = ["command", "name", "on_failure", "per_run", "targets"] as const;

/** The keys an environment takes. */
export const ENVIRONMENT_KEYS = ["roots", "targets", "gate", "oidc", "runner", "parallelism", "forge_environment", ...ENVIRONMENT_STAGE_KEYS] as const;
/** The keys of an environment's `oidc`. */
export const ENVIRONMENT_OIDC_KEYS = ["plan_role", "apply_role", "audience", "gcp", "azure"] as const;

/**
 * One environment of `environments:`. `roots` are root globs; a root matches
 * at most one environment. Each other key, when set, replaces the top-level
 * key's value for the environment's roots.
 */
export interface EnvironmentSettings {
  roots: string[];
  /** `targets.<component>`: the root a release applies for a component here, where two roots of the environment make the same component. */
  targets?: Record<string, string>;
  /** The gate of a wave that holds the environment's roots. A wave of roots in several environments takes the strictest of their gates. */
  gate?: GateName;
  /** The environment's identities: its roots plan and apply with them, as `oidc.roles` gives a root glob a pair. */
  oidc?: EnvironmentOidc;
  /** The runner the environment's apply jobs run on: a runner, or `{ apply: <runner> }`. A plan job plans every environment's roots, so it keeps the top-level runner. */
  runner?: RunnerSpec | { apply?: RunnerSpec };
  /** How many of the environment's roots of one dependency layer plan at once. */
  parallelism?: number;
  /** The forge environment its apply jobs run in, on GitHub and GitLab. Default: the environment's name. Forgejo has none. */
  forge_environment?: string;
  /** The stage's approval mode, in place of `approval`. */
  approval?: Approval;
  /** The stage's approval rules, in place of `approval_rules`: rules with `count`, `roles`, `not_author`, `proven` and `name`, and `all`/`any` groups. */
  approval_rules?: StageApprovalRule[];
  /** A manual hold: `true`, or a map with `reason`, `until` and `description`. */
  hold?: boolean | { reason?: string; until?: string; description?: string };
  /** Freeze windows: maps with `from`, `until` and `reason`. */
  freeze?: { from: string; until: string; reason?: string }[];
  /** The failed runs a wave of many roots lets through: a whole number, or a share such as `10%`. */
  failure_tolerance?: number | `${number}%`;
  /** The stages a release applies in before this one opens. */
  after?: string[];
  /** `replace`: a newer release waiting replaces an older one. */
  queue?: "replace";
  /** `urgent.role`: the role whose one proven approval passes the stage's gate on an urgent promote. */
  urgent?: { role: string };
  /** A rollback of the stage pauses it until it is resumed. */
  pause_after_rollback?: boolean;
  /** `hold` or `rollback`: the stage's answer to a failed verify or soak check. */
  on_verify_fail?: "hold" | "rollback";
  /** The canary stage, whose soak holds every stage after it. */
  canary?: boolean;
  /** The stage's soak: `duration`, `checks` and `overrides`, as chant's soak takes them. */
  soak?: { duration: string; checks?: Record<string, unknown>[]; overrides?: { members: string[]; duration?: string; checks?: Record<string, unknown>[] }[] };
  /** Release artifacts the stage publishes once it applied: `{ member, output }` or `{ secret }`. */
  publish?: Record<string, { member?: string; output?: string; secret?: unknown }>;
  /** Artifacts of earlier stages the stage's deploy reads: `{ stage, artifact }`. */
  reads?: Record<string, { stage: string; artifact: string }>;
  /** Agent steps of the stage: `prompt`, `schema`, `reads`, `command`, `key_secret`, `timeout`, `max_runs`, `max_cost_usd`. */
  agent_steps?: Record<string, { prompt: string; schema: Record<string, unknown>; reads?: Record<string, { stage: string; artifact: string } | { step: string }>; command?: string; key_secret?: string; timeout?: number; max_runs?: number; max_cost_usd?: number }>;
  /**
   * `hooks.<when>` (chant#5421): commands the stage's waves run at a moment, `<when>` one of STAGE_HOOK_MOMENTS. Each
   * takes `command` (a list), `name`, `on_failure`, `per_run` and `targets`, as chant's wave hooks do.
   */
  hooks?: Partial<Record<(typeof STAGE_HOOK_MOMENTS)[number], StageHookConfig[]>>;
  /** The stage's risk threshold and the rules an over score adds. */
  risk?: RiskSettings;
  /** The stage's `replanDependents`, in place of the top-level `replan_dependents`. */
  replan_dependents?: string[];
  /** Plain values the stage's jobs get as variables. */
  config?: Record<string, string>;
  /** Secrets the stage's jobs get as variables, named by where each is kept. */
  secrets?: Record<string, string | Record<string, string>>;
  /** The `config_sets` the environment's set takes first, in order. */
  imports?: string[];
}

/** An environment's identities: an AWS role pair, and a GCP service account pair or an Azure client pair under the project's `oidc.gcp` or `oidc.azure`. */
export interface EnvironmentOidc {
  plan_role?: string;
  apply_role?: string;
  /** The AWS token audience of the environment's apply jobs, over `oidc.audience`. */
  audience?: string;
  gcp?: { plan_service_account: string; apply_service_account: string };
  azure?: { plan_client_id: string; apply_client_id: string };
}

/**
 * Ephemeral environments: each open pull request gets its own copy of the
 * roots `roots` matches, applied from its head under the state key with
 * `-pr-<n>` added (ephemeral.ts). Closing the pull request, or `ttl` passing
 * since its last apply, destroys the copy through a planned destroy that the
 * audit trail lists. A Terragrunt unit's copy takes the suffix through its
 * remote_state key, which reads TERRAGUCCI_EPHEMERAL_SUFFIX; with synth the
 * command writes the roots in the copy's checkout first.
 */
export interface EphemeralSettings {
  /** Root globs. */
  roots: string[];
  /** How long a copy lives after its last apply: `<n>m`, `<n>h` or `<n>d`. Default 24h. */
  ttl?: string;
  /** Minutes between the sweep's runs, which destroy the copies whose TTL passed or whose pull request closed. 5 to 60; default 30. */
  sweep?: number;
  /**
   * When a job takes the apply identity. `plan-then-apply` (the default): one
   * job plans the head with the plan identity, one asks whether a person
   * approved that head commit with that plan, and the apply job starts only
   * then. `apply`: one job plans and applies with the apply identity, and an
   * approval names the plan's digest alone.
   */
  identity?: EphemeralIdentity;
}

/** `ephemeral.identity`'s values, as chant's pull request environments take them. */
export const EPHEMERAL_IDENTITIES = ["plan-then-apply", "apply"] as const;
export type EphemeralIdentity = (typeof EPHEMERAL_IDENTITIES)[number];
/** The output of the job that reads the approval, which the job that applies a pull request's copy starts on. The name is chant's own pull request environments'. */
export const EPHEMERAL_APPROVED_VAR = "CHANT_PR_ENV_APPROVED";
/** GitLab's exit code for a copy's run that failed and left a record: the job allows it, so the pipeline goes on to the job that pushes the record. */
export const EPHEMERAL_UNRECORDED = 10;
/** `ephemeral.identity`, or chant's default for it. */
export const ephemeralIdentity = (e: { identity?: EphemeralIdentity } | undefined): EphemeralIdentity => e?.identity ?? productDefault<EphemeralIdentity>("credential.ephemeral", "terragucci")!;

/** `ephemeral.ttl` when unset. */
export const EPHEMERAL_TTL = "24h";
/** `ephemeral.sweep` when unset. */
export const EPHEMERAL_SWEEP = 30;

/** A TTL in milliseconds: `<n>m`, `<n>h` or `<n>d`; undefined when it is none of them. */
export function ttlMs(ttl: string): number | undefined {
  const m = /^([1-9]\d*)([mhd])$/.exec(ttl);
  if (!m) return undefined;
  return Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"];
}

/** Why ephemeral environments are refused on GitLab with gitlab.token: protected. */
export const EPHEMERAL_NOT_PROTECTED = "a merge request pipeline applies the copy and records it on chant/lifecycle with the project token, and with gitlab.token: protected no merge request pipeline holds it; leave ephemeral unset or the token unprotected";

/** The whole file: one repo's settings, or `defaults` and `projects` for many repos. */
export interface TerragucciConfig extends ProjectSettings {
  defaults?: ProjectSettings;
  projects?: Record<string, ProjectSettings>;
}

/** The response a project takes to an event: its setting, or the event's default. */
export function responseTo(settings: ProjectSettings, event: RespondEvent): string {
  return settings.respond?.[event] ?? RESPONSES[event][0];
}

/** Whether the drift job also opens the drift pull request: `respond.drift: pull-request`, or `attribute`, which adds who changed each attribute. */
export const opensDriftPr = (settings: Pick<ProjectSettings, "respond">): boolean => ["pull-request", "attribute"].includes(responseTo(settings, "drift"));

/** One runner: a label, every label of a list, or a GitHub runner group with any labels its runners must also carry. */
export type RunnerSpec = string | string[] | { group: string; labels?: string[] };

/** `runner.apply` with `require: ephemeral`: the apply jobs refuse a runner that was not started for them (./check-runner.ts). `group` and `labels` place them; with neither they keep `runner.default`. */
export interface RequiredRunner {
  require: "ephemeral";
  group?: string;
  labels?: string[];
}

/** `runner`: one runner for every job, or one per stage over a default. */
export type RunnerSettings = RunnerSpec | StageRunners;
export type StageRunners = Partial<Record<Exclude<RunnerStage, "apply"> | "default", RunnerSpec>> & { apply?: RunnerSpec | RequiredRunner };

/** The stages `runner` can name apart; every other job runs on `default`. */
export const JOB_STAGES = ["plan", "apply", "drift"] as const;
export type RunnerStage = (typeof JOB_STAGES)[number];

/** `pass`: secret and variable names handed to the jobs as environment variables. */
export interface PassSettings {
  secrets?: string[];
  vars?: string[];
}

/** The clouds whose secret store `secrets` reads. */
export const SECRET_STORES = ["aws", "gcp", "azure"] as const;
export type SecretStore = (typeof SECRET_STORES)[number];
/** The keys of one `secrets` entry. */
export const SECRET_SOURCE_KEYS = ["roots", "from", "values"];

/**
 * One `secrets` entry: the roots its globs match get each of `values`, an
 * environment variable name mapped to where the value is in `from`'s secret
 * store, with `#<key>` to take one key of a JSON secret:
 *
 *   aws    a Secrets Manager secret's name or ARN: `prod/app/db#password`
 *   gcp    a Secret Manager secret, its version `latest` unless named:
 *          `projects/<project>/secrets/<secret>[/versions/<version>]`
 *   azure  a Key Vault secret, its current version unless named:
 *          `<vault>/<secret>[/<version>]`, the vault a name or a host
 */
export interface SecretSource {
  roots: string[];
  from: SecretStore;
  values: Record<string, string>;
}

/** Where a value is in each store, as `secrets` takes it. */
export const SECRET_PATH: Record<SecretStore, string> = {
  aws: "^[^\\s#]+(#[^\\s#]+)?$",
  gcp: "^projects/[^/\\s#]+/secrets/[^/\\s#]+(/versions/[^/\\s#]+)?(#[^\\s#]+)?$",
  azure: "^[A-Za-z0-9.-]+/[A-Za-z0-9-]+(/[A-Za-z0-9]+)?(#[^\\s#]+)?$",
};
const SECRET_PATH_FORM: Record<SecretStore, string> = {
  aws: "the Secrets Manager secret's name or ARN, and #<key> for one key of a JSON secret",
  gcp: "projects/<project>/secrets/<secret>, then /versions/<version> for one version and #<key> for one key of a JSON secret",
  azure: "<vault>/<secret>, then /<version> for one version and #<key> for one key of a JSON secret",
};
const SECRET_PATH_EXAMPLE: Record<SecretStore, string> = { aws: "prod/app/db#password", gcp: "projects/acme-prod/secrets/db-password", azure: "acme-prod-kv/db-password" };
/** Names `secrets` refuses beside `pass`'s: the variables a root's binary takes its cloud identity from. */
export const SECRET_IDENTITY_PREFIXES = ["AWS_", "ARM_", "AZURE_", "GOOGLE_", "CLOUDSDK_"];

/** Why `secrets` is refused beside `waves.compose`: a composed run plans its roots in one binary environment. */
export const SECRETS_COMPOSE = "a composed run plans and applies its roots in one run, and secrets sets each value in its own root's binary environment alone; leave waves.compose unset";
/** Why `secrets` is refused beside `ephemeral`: a pull request's copies plan and apply without the store's values. */
export const SECRETS_EPHEMERAL = "an ephemeral copy plans and applies without the values secrets fetches; leave ephemeral unset, or keep the copies' values in pass.secrets";

/** Whether `oidc` gives the jobs an AWS identity: a pair for every root, roles by root glob, or an environment's pair. */
function hasAwsIdentity(s: ProjectSettings): boolean {
  const o = s.oidc;
  if (isObject(o) && ((o.plan_role && o.apply_role) || (isObject(o.roles) && Object.keys(o.roles).length > 0))) return true;
  return Object.values(s.environments ?? {}).some((e) => isObject(e) && isObject(e.oidc) && Boolean(e.oidc.plan_role));
}

/**
 * The problems with `secrets`: a list of entries, each with root globs, a
 * store and names mapped to paths in it. `whole` when `s` is a repo's own
 * file: then a name `pass` or `env` sets too, a store whose cloud `oidc`
 * does not configure, and the keys that plan or apply a root without its
 * values are refused as well.
 */
export function secretsProblems(v: unknown, where: string, s: ProjectSettings, whole: boolean): string[] {
  if (!Array.isArray(v) || v.length === 0) return [`${where} must be a list of entries, each with roots, from (${SECRET_STORES.join(", ")}) and values`];
  const out: string[] = [];
  const passed = new Map<string, string>();
  for (const k of ["secrets", "vars"] as const) for (const n of s.pass?.[k] ?? []) passed.set(n, `pass.${k}`);
  for (const n of Object.keys(s.env ?? {})) passed.set(n, "env");
  const stores = new Set<string>();
  v.forEach((e, i) => {
    const at = `${where}[${i}]`;
    if (!isObject(e)) {
      out.push(`${at} must be a map with roots, from and values`);
      return;
    }
    for (const k of Object.keys(e)) if (!SECRET_SOURCE_KEYS.includes(k)) out.push(`${at}.${k} is not a setting (settings: ${SECRET_SOURCE_KEYS.join(", ")})`);
    if (!Array.isArray(e.roots) || e.roots.length === 0 || !e.roots.every((g) => typeof g === "string" && g.trim() !== "")) out.push(`${at}.roots must be a list of root globs, such as ["envs/prod/**"]`);
    const from = typeof e.from === "string" && (SECRET_STORES as readonly string[]).includes(e.from) ? (e.from as SecretStore) : undefined;
    if (!from) out.push(`${at}.from must be aws, gcp or azure: the cloud whose secret store holds the values`);
    else stores.add(from);
    if (!isObject(e.values) || Object.keys(e.values).length === 0) {
      out.push(`${at}.values must map each environment variable name to where its value is, such as TF_VAR_db_password: ${SECRET_PATH_EXAMPLE[from ?? "aws"]}`);
      return;
    }
    for (const [name, path] of Object.entries(e.values)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) out.push(`${at}.values: ${JSON.stringify(name)} is not a variable name, such as TF_VAR_db_password`);
      else if (PASS_RESERVED_PREFIXES.some((p) => name.toUpperCase().startsWith(p)) || PASS_RESERVED.includes(name)) out.push(`${at}.values: ${name} is reserved: terragucci and the forge set ${[...PASS_RESERVED_PREFIXES.map((p) => `${p}...`), ...PASS_RESERVED].join(", ")} themselves`);
      else if (SECRET_IDENTITY_PREFIXES.some((p) => name.toUpperCase().startsWith(p))) out.push(`${at}.values: ${name} would replace the cloud identity the root runs with; ${SECRET_IDENTITY_PREFIXES.map((p) => `${p}...`).join(", ")} are the identity's`);
      else if (whole && passed.has(name)) out.push(`${at}.values: ${name} is set by ${passed.get(name)} too; a root's binary gets one variable of that name, so take it from the store or from the forge, not both`);
      if (typeof path !== "string" || path.trim() === "") out.push(`${at}.values.${name} must be where the value is, such as ${SECRET_PATH_EXAMPLE[from ?? "aws"]}`);
      else if (from && !new RegExp(SECRET_PATH[from]).test(path)) out.push(`${at}.values.${name}: ${JSON.stringify(path)} is not where a ${from} secret is: give ${SECRET_PATH_FORM[from]}, such as ${SECRET_PATH_EXAMPLE[from]}`);
    }
  });
  if (!whole) return out;
  const configured: Record<SecretStore, boolean> = { aws: hasAwsIdentity(s), gcp: isObject(s.oidc) && isObject(s.oidc.gcp), azure: isObject(s.oidc) && isObject(s.oidc.azure) };
  const needs: Record<SecretStore, string> = { aws: "oidc with an AWS role (plan_role and apply_role, roles, or an environment's)", gcp: "oidc.gcp", azure: "oidc.azure" };
  for (const c of SECRET_STORES) if (stores.has(c) && !configured[c]) out.push(`${where}: from ${c} needs ${needs[c]}: each root reads the store with the identity it plans and applies with`);
  if (s.waves?.compose === true) out.push(`${where}: ${SECRETS_COMPOSE}`);
  if (s.ephemeral !== undefined) out.push(`${where}: ${SECRETS_EPHEMERAL}`);
  return out;
}

/** Whether `runner` is a map of stage to runner, rather than one runner. */
export function runnerByStage(v: RunnerSettings): v is StageRunners {
  return isObject(v) && !("group" in v);
}

export const JOB_LABEL = /^[^\s,]+$/;
export const JOB_STAGE_KEYS = ["default", ...JOB_STAGES];

function runnerSpecProblems(v: unknown, where: string, forge: unknown): string[] {
  const label = (x: unknown): boolean => typeof x === "string" && JOB_LABEL.test(x);
  const labels = (x: unknown): boolean => Array.isArray(x) && x.length > 0 && x.every(label) && new Set(x).size === x.length;
  if (typeof v === "string") return label(v) ? [] : [`${where} must be a runner label, such as self-hosted, with no spaces or commas`];
  if (Array.isArray(v)) return labels(v) ? [] : [`${where} must be a list of distinct runner labels, such as [self-hosted, linux]`];
  if (!isObject(v) || !("group" in v)) return [`${where} must be a runner label, a list of labels, or a map with group`];
  const out: string[] = [];
  for (const k of Object.keys(v)) if (k !== "group" && k !== "labels") out.push(`${where}.${k} is not a setting (settings: group, labels)`);
  if (!(typeof v.group === "string" && v.group.trim() !== "")) out.push(`${where}.group must name a GitHub runner group`);
  if (v.labels !== undefined && !labels(v.labels)) out.push(`${where}.labels must be a list of distinct runner labels`);
  if (forge !== undefined && forge !== "github") out.push(`${where}.group: runner groups are GitHub's; on ${String(forge)} give a label or a list of labels`);
  return out;
}

/** Whether the apply jobs refuse a runner that was not started for them: `runner.apply.require: ephemeral`. */
export function requiresStartedRunner(v: RunnerSettings | undefined): boolean {
  return v !== undefined && runnerByStage(v) && isObject(v.apply) && "require" in v.apply;
}

/** Whether `at`, a runner spec, is one the forge hosts: none named (Forgejo has no hosted runners), or a hosted label. */
function hostedRunner(at: unknown, forge: unknown): boolean {
  const labels = typeof at === "string" ? [at] : Array.isArray(at) ? at : undefined;
  if (forge === "forgejo") return false;
  return forge === "gitlab" ? labels?.every((l) => typeof l === "string" && l.startsWith("saas-")) === true : at === undefined || labels?.some((l) => typeof l === "string" && /^(ubuntu|windows|macos)-/.test(l)) === true;
}

/**
 * Whether the wave jobs check their runner's start statement. Under
 * `apply.runtime` nothing applies on the forge's runner: each run gets a
 * machine started for it alone, which is what `require: ephemeral` asks for,
 * so the check stays only where the wave jobs are placed on runners of the
 * team's own, whose provisioner signs a statement.
 */
export function checksRunnerStart(v: RunnerSettings | undefined, forge: ForgeName, onRuntime: boolean): boolean {
  if (!requiresStartedRunner(v)) return false;
  if (!onRuntime) return true;
  const { apply, default: fallback } = v as { apply: { group?: string; labels?: string[] }; default?: unknown };
  if (apply.group !== undefined) return true;
  const at = apply.labels ?? fallback;
  return at !== undefined && !hostedRunner(at, forge);
}

/**
 * The problems with `runner.apply` when it sets `require`: `ephemeral` alone,
 * with `group` and `labels` as a runner has them, on runners the team starts
 * itself. The forge's hosted runners start clean for each job already, and
 * nothing signs a runner-start statement on one. With `apply.runtime`
 * (`onRuntime`) a wave applies on a machine started for it alone, so the
 * forge's own jobs may run on any runner.
 */
function requiredRunnerProblems(v: Record<string, unknown>, fallback: unknown, where: string, forge: unknown, onRuntime: boolean): string[] {
  const { require, ...placed } = v;
  const out: string[] = [];
  if (require !== "ephemeral") out.push(`${where}.require must be ephemeral`);
  for (const k of Object.keys(placed)) if (k !== "group" && k !== "labels") out.push(`${where}.${k} is not a setting (settings: require, group, labels)`);
  if (out.length > 0) return out;
  const spec = "group" in placed ? placed : "labels" in placed ? placed.labels : undefined;
  if (spec !== undefined && !("group" in placed) && !Array.isArray(spec)) return [`${where}.labels must be a list of distinct runner labels`];
  if (spec !== undefined) out.push(...runnerSpecProblems(spec, "group" in placed ? where : `${where}.labels`, forge));
  if (!onRuntime && hostedRunner(spec ?? fallback, forge)) out.push(`${where}.require: ephemeral needs runners of your own, whose provisioner signs a statement for each job it starts one for; name them with ${where}.labels${forge === "gitlab" ? "" : ` or ${where}.group`}. The forge's hosted runners start clean for each job and carry no statement`);
  return out;
}

/** The problems with `runner`, for `forge` when it is known; `onRuntime` when `apply.runtime` is set. */
export function runnerProblems(v: unknown, where: string, forge?: unknown, onRuntime = false): string[] {
  if (!runnerByStage(v as RunnerSettings)) return runnerSpecProblems(v, where, forge);
  const m = v as Record<string, unknown>;
  if (Object.keys(m).length === 0) return [`${where} must name a runner, or map ${JOB_STAGE_KEYS.join(", ")} to one`];
  return Object.entries(m).flatMap(([k, spec]) => (k === "apply" && isObject(spec) && "require" in spec ? requiredRunnerProblems(spec, m.default, `${where}.apply`, forge, onRuntime) : JOB_STAGE_KEYS.includes(k) ? runnerSpecProblems(spec, `${where}.${k}`, forge) : [`${where}.${k} is not a setting (settings: ${JOB_STAGE_KEYS.join(", ")}, or group and labels for one GitHub runner group)`]));
}

/** Names `pass` refuses: the forges refuse a secret under these prefixes, and terragucci sets the rest in the jobs itself. */
export const PASS_RESERVED_PREFIXES = ["GITHUB_", "GITEA_", "FORGEJO_", "TG_", "TERRAGUCCI_"];
export const PASS_RESERVED = ["TF_IN_AUTOMATION", "TF_INPUT"];

/** The problems with `pass`: lists of secret and variable names, each a name a job's environment takes, none listed twice or set by `env` too. */
export function passProblems(v: unknown, where: string, env?: unknown): string[] {
  if (!isObject(v)) return [`${where} must be a map (settings: secrets, vars)`];
  const out: string[] = [];
  for (const k of Object.keys(v)) if (!PASS_KEYS.includes(k)) out.push(`${where}.${k} is not a setting (settings: secrets, vars)`);
  const seen = new Set<string>();
  for (const k of ["secrets", "vars"] as const) {
    const list = v[k];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length === 0) {
      out.push(`${where}.${k} must be a list of ${k === "secrets" ? "secret" : "variable"} names, such as [TF_VAR_db_password]`);
      continue;
    }
    for (const name of list) {
      if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) out.push(`${where}.${k}: ${JSON.stringify(name)} is not a name; give the name of the ${k === "secrets" ? "secret" : "variable"}, such as TF_VAR_db_password, never its value`);
      else if (PASS_RESERVED_PREFIXES.some((p) => name.toUpperCase().startsWith(p)) || PASS_RESERVED.includes(name)) out.push(`${where}.${k}: ${name} is reserved: the forge refuses a secret named ${PASS_RESERVED_PREFIXES.slice(0, 3).join(", ")}..., and terragucci sets ${PASS_RESERVED_PREFIXES.slice(3).join(", ")}..., ${PASS_RESERVED.join(" and ")} itself`);
      else if (seen.has(name)) out.push(`${where}: ${name} is listed twice; a job gets one variable of that name`);
      else if (isObject(env) && name in env) out.push(`${where}: env sets ${name} too; set it in env or pass it, not both`);
      seen.add(name as string);
    }
  }
  if (v.secrets === undefined && v.vars === undefined) out.push(`${where} must list secrets or vars`);
  return out;
}

/** The JSON a `cost.command` prints, as chant reads it: Infracost's document, or chant's own `{ monthlyDelta, monthlyTotal?, pastMonthlyTotal?, currency? }`. */
export const COST_FORMATS = ["infracost", "chant"] as const;
/** A currency's three-letter code. */
export const CURRENCY = /^[A-Z]{3}$/;

/** `cost: true`, or the secret holding the estimator's key, the command to run instead of Infracost and the JSON it prints (`format`, infracost by default), the currency its amounts are in, and the monthly change a wave waits over. */
export type CostSettings = true | { key_secret?: string; command?: string; format?: (typeof COST_FORMATS)[number]; currency?: string; approve_above?: number };

/** The secret Infracost's key is read from when `cost.key_secret` is unset; the job gets it as this variable too. */
export const COST_KEY_SECRET = "INFRACOST_API_KEY";

/** Settings with terragucci's defaults filled in. Detection fills `roots`, `binary` and `forge` later. */
export interface ResolvedSettings extends ProjectSettings {
  gate: Gate;
  drift: string | false;
  runtime: Runtime;
  tips: boolean;
  env: Record<string, string>;
}

export const BUILT_IN: ResolvedSettings = {
  gate: "on-destructive",
  drift: false,
  runtime: "forge",
  tips: true,
  env: {},
};

/**
 * The keys a project's jobs read from the project's own terragucci.yml: the
 * plan and apply stages, `respond`, `approve` and `check-policy` read them
 * there, and no pipeline flag carries them. A control repo's `reconcile`
 * writes each one its settings give the project, other than the built-in
 * value, into that file (init.ts). Every other key reaches a project through
 * the pipeline init writes (flags, the job's environment, its steps and
 * files, such as `apply.resume` and `notify.webhook`). `url` is the project's
 * own clone URL and `rollouts` belongs to a single repo, so `defaults`
 * refuses both.
 */
export const PROJECT_FILE_KEYS = [
  "policy",
  "sources",
  "comment_allow",
  "reports",
  "approval",
  "approval_rules",
  "labels",
  "gate",
  "roots",
  "backend_config",
  "var_files",
  "instances",
  "waves",
  "parallelism",
  "synth",
  "drift",
  "cost",
  "tips",
  "runtime",
  "prow",
  "telemetry",
  "respond",
  "review",
  "decide",
  "audit_region",
  "modules",
  "terragrunt",
  "token_env",
  "generate",
  "ephemeral",
  "environments",
  "secrets",
] as const satisfies ReadonlyArray<keyof ProjectSettings>;

export class ConfigError extends Error {
  /** Every problem found, when the error is a validation failure. */
  readonly problems?: string[];
  constructor(message: string, problems?: string[]) {
    super(message);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

/** A `--mode` value: dry-run or apply. */
export function checkMode(mode: string): "dry-run" | "apply" {
  if (mode !== "dry-run" && mode !== "apply") throw new ConfigError("--mode must be dry-run or apply");
  return mode;
}

export const CONFIG_NAMES = ["terragucci.yml", "terragucci.yaml", "terragucci.json", "terragucci.ts"];

/** The config file in `dir`, or undefined. Two of them is an error. */
export function findConfig(dir: string): string | undefined {
  const found = CONFIG_NAMES.filter((n) => existsSync(join(dir, n)));
  if (found.length > 1) throw new ConfigError(`${dir} has ${found.join(" and ")}; keep one`);
  return found.length ? join(dir, found[0]) : undefined;
}

// ── validation ───────────────────────────────────────────────────────────────

export const SETTING_KEYS = new Set([
  "roots", "binary", "version", "forge", "url", "forge_url", "gate", "approval", "approval_rules", "apply", "branches", "labels", "locks", "waves", "drift", "comments", "gitlab", "runtime",
  "reports", "token_env", "env", "telemetry", "tips", "modules", "oidc", "identity", "parallelism", "terragrunt", "atmos", "policy", "sources", "comment_allow", "check", "evidence", "respond", "agent", "decide", "audit_region", "audit_log_group", "dashboards", "synth", "image", "notify", "cost", "rollouts", "control", "atlantis_comments", "generate", "review", "own_jobs", "ephemeral", "runner", "pass", "environments", "promotion", "risk", "replan_dependents", "config_sets", "release", "promote", "recheck", "secrets", "templates", "backend_config", "var_files", "instances", "prow",
]);

export const TERRAGRUNT_KEYS = ["version", "exclude", "parallelism", "dependents", "credentials"];

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function oneOf(v: unknown, allowed: readonly string[], where: string, problems: string[]): void {
  if (v !== undefined && !allowed.includes(v as string)) {
    problems.push(`${where} is ${JSON.stringify(v)}; use one of ${allowed.join(", ")}`);
  }
}

function stringList(v: unknown, where: string, problems: string[]): void {
  if (v !== undefined && !(Array.isArray(v) && v.every((x) => typeof x === "string"))) {
    problems.push(`${where} must be a list of strings`);
  }
}

export const RELEASE_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;

/** `version`: one release for the repo, or, in a repo's own file, a map of root glob to the release those roots run. */
function checkVersion(v: unknown, binary: unknown, where: string, problems: string[]): void {
  if (v === undefined || typeof v === "string") return;
  if (!isObject(v)) {
    problems.push(`${where}.version must be a release version, or a map of root glob to release version`);
    return;
  }
  if (where !== "config") {
    problems.push(`${where}.version: a version per root glob goes in the project's own terragucci.yml, which its jobs read; here, give one release version`);
    return;
  }
  if (binary === "choudoufu") problems.push(`${where}.version: choudoufu runs one release for every root; give one release version`);
  for (const [glob, release] of Object.entries(v)) {
    if (typeof release !== "string" || !RELEASE_VERSION.test(release)) {
      problems.push(`${where}.version["${glob}"] must be a release version such as 1.10.6, quoted when YAML would read it as a number`);
    }
  }
}

/** Why `backend_config`, `var_files` and `instances` are refused beside `waves.compose`: a composed run plans and applies its roots as one root. */
export const ROOT_INPUTS_COMPOSE = "a composed run plans and applies its roots as one root, with one init, and backend_config, var_files and instances give each root its own; leave waves.compose unset";
/** Why they are refused beside `ephemeral`: a pull request's copy rewrites the root's backend key, which a `-backend-config` file would set over. */
export const ROOT_INPUTS_EPHEMERAL = "an ephemeral copy gets its own state key by rewriting the root's backend block, and a -backend-config file sets the key over it, and a copy of an instance has no directory of its own; leave ephemeral unset, or keep these roots out of it";

/** Why `instances` is refused beside `generate` and `rollouts`, which edit a root's own files: an instance shares its directory's. */
export const INSTANCES_GENERATE = "generate writes a backend, provider and version file into each root's directory, and the instances of one directory share it; set the backend with backend_config and leave generate unset";
export const INSTANCES_ROLLOUTS = "a rollout moves a pin in a root's own files, and the instances of one directory share them, so no instance can move a pin alone; leave rollouts unset and move the pin in the directory";

/** A path in `backend_config` or `var_files`: a file name relative to the root's directory, or an absolute one. */
const INPUT_FILE_OK = (f: unknown): f is string => typeof f === "string" && f.trim() !== "" && !/[\n\r\0]/.test(f);

/** The problems with `backend_config`, `var_files` and `instances`. */
function rootInputProblems(s: Record<string, unknown>, where: string, problems: string[]): void {
  for (const key of ["backend_config", "var_files"] as const) {
    const v = s[key];
    if (v === undefined) continue;
    if (!isObject(v) || Object.keys(v).length === 0) {
      problems.push(`${where}.${key} must map a root glob to a file or a list of files, such as { "envs/prod/**": "prod.tfbackend" }`);
      continue;
    }
    for (const [glob, files] of Object.entries(v)) {
      const list = typeof files === "string" ? [files] : files;
      if (glob.trim() === "") problems.push(`${where}.${key} has an empty root glob`);
      else if (!Array.isArray(list) || list.length === 0 || !list.every(INPUT_FILE_OK)) {
        problems.push(`${where}.${key}[${JSON.stringify(glob)}] must be a file or a list of files, relative to the root's directory, such as ["prod.tfvars"]`);
      }
    }
  }
  const inputs = [s.backend_config, s.var_files, s.instances].some((v) => isObject(v) && Object.keys(v).length > 0);
  if (inputs && isObject(s.waves) && s.waves.compose === true) problems.push(`${where}: ${ROOT_INPUTS_COMPOSE}`);
  if (inputs && s.ephemeral !== undefined) problems.push(`${where}: ${ROOT_INPUTS_EPHEMERAL}`);
  if (isObject(s.instances) && Object.keys(s.instances).length > 0) {
    if (s.generate !== undefined) problems.push(`${where}: ${INSTANCES_GENERATE}`);
    if (s.rollouts) problems.push(`${where}: ${INSTANCES_ROLLOUTS}`);
  }
  const inst = s.instances;
  if (inst === undefined) return;
  if (!isObject(inst) || Object.keys(inst).length === 0) {
    problems.push(`${where}.instances must map a root directory to the names it runs under, such as { "prow-build-cluster": ["canary", "prod"] }`);
    return;
  }
  for (const [dir, names] of Object.entries(inst)) {
    if (dir.trim() === "" || /[*?[\]{}@]/.test(dir)) problems.push(`${where}.instances: ${JSON.stringify(dir)} must be the path of one root directory, with no glob and no "@"`);
    else if (!Array.isArray(names) || names.length < 2 || !names.every((n) => typeof n === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(n)) || new Set(names).size !== names.length) {
      problems.push(`${where}.instances[${JSON.stringify(dir)}] must list at least two different names, each letters, digits, "_", "." or "-", such as ["canary", "prod"]`);
    }
  }
}

function checkSettings(s: unknown, where: string, problems: string[]): void {
  if (!isObject(s)) {
    problems.push(`${where} must be a map of settings`);
    return;
  }
  for (const k of Object.keys(s)) {
    if (k === "steps") problems.push(`${where}.steps: ${STEPS_MOVED}`);
    else if (!SETTING_KEYS.has(k)) problems.push(`${where}.${k} is not a setting (settings: ${[...SETTING_KEYS].join(", ")})`);
  }
  stringList(s.roots, `${where}.roots`, problems);
  rootInputProblems(s, where, problems);
  oneOf(s.binary, BINARIES, `${where}.binary`, problems);
  oneOf(s.forge, FORGES, `${where}.forge`, problems);
  if (s.gate !== undefined && normalizeGate(s.gate) === undefined) problems.push(`${where}.gate is ${JSON.stringify(s.gate)}; use one of ${GATES.join(", ")}`);
  if (isObject(s.approval)) {
    for (const k of Object.keys(s.approval)) if (!(APPROVAL_KEYS as readonly string[]).includes(k)) problems.push(`${where}.approval.${k} is not a key of approval (keys: ${APPROVAL_KEYS.join(", ")})`);
    oneOf(s.approval.mode, APPROVALS, `${where}.approval.mode`, problems);
    if (s.approval.require_signed !== undefined && typeof s.approval.require_signed !== "boolean") problems.push(`${where}.approval.require_signed must be true or false`);
  } else oneOf(s.approval, APPROVALS, `${where}.approval`, problems);
  const mode = isObject(s.approval) ? s.approval.mode : s.approval;
  if (s.apply !== undefined) checkApply(s.apply, `${where}.apply`, problems, s.forge, mode);
  if (isObject(s.apply) && s.apply.approval !== undefined) problems.push(...mergeApprovalProblems(s, s.apply, `${where}.apply.approval`, mode));
  if (s.labels !== undefined) {
    if (!isObject(s.labels) || Object.keys(s.labels).length === 0) problems.push(`${where}.labels must map pull request labels to lists of root globs, such as prod: ["envs/prod/**"]`);
    else for (const [label, globs] of Object.entries(s.labels)) {
      if (!PLAN_LABEL.test(label)) problems.push(`${where}.labels: ${JSON.stringify(label)} is not a label terragucci reads: one line, with no comma`);
      else if (!Array.isArray(globs) || globs.length === 0 || !globs.every((g) => typeof g === "string" && g.trim() !== "" && !/[\s,;=']/.test(g))) problems.push(`${where}.labels.${label} must be a list of root globs, such as ["envs/prod/**"]`);
    }
  }
  if (s.approval_rules !== undefined) checkApprovalRules(s.approval_rules, `${where}.approval_rules`, problems, mode ?? defaultApprovalOf(s as ProjectSettings), isObject(s.apply) && s.apply.point !== undefined);
  if (s.forge === "gitlab") problems.push(...gitlabPrApplyProblems(s, where));
  oneOf(s.locks, LOCKS, `${where}.locks`, problems);
  if (s.forge === "gitlab" && s.locks === "plan") problems.push(`${where}.locks: ${NO_GITLAB_PLAN_LOCKS}`);
  if (s.runtime === "fountain") problems.push(`${where}.runtime: fountain is not supported; the stages run on the forge's CI or on Prow, so remove runtime or set it to prow`);
  else oneOf(s.runtime, RUNTIMES, `${where}.runtime`, problems);
  problems.push(...prowProblems(s, where));
  for (const k of ["url", "token_env"] as const) {
    if (s[k] !== undefined && typeof s[k] !== "string") problems.push(`${where}.${k} must be a string`);
  }
  checkVersion(s.version, s.binary, where, problems);
  checkGenerate(s.generate, `${where}.generate`, problems);
  if (s.audit_region !== undefined && !(typeof s.audit_region === "string" && /^[a-z]{2}(-[a-z]+)+-\d+$/.test(s.audit_region))) {
    problems.push(`${where}.drift.audit_log must be aws or aws:<region>, such as aws:us-east-1: drift attribution reads CloudTrail (audit_region: us-east-1 says the same)`);
  }
  if (s.audit_log_group !== undefined && !(typeof s.audit_log_group === "string" && /^[A-Za-z0-9._\-/#]{1,512}$/.test(s.audit_log_group))) {
    problems.push(`${where}.audit_log_group must be a CloudWatch Logs group name, such as aws-cloudtrail-logs-state`);
  }
  if (s.notify !== undefined) {
    const n = s.notify;
    const keys = NOTIFY_KEYS;
    if (!isObject(n) || Object.keys(n).length === 0) problems.push(`${where}.notify must be a map naming the secret of a webhook (settings: ${keys.join(", ")})`);
    else {
      for (const [k, v] of Object.entries(n)) {
        if (!keys.includes(k)) problems.push(`${where}.notify.${k} is not a setting (settings: ${keys.join(", ")})`);
        else if (k === "relay") {
          // The relay's name, as Teams shows its outgoing webhook: not a secret.
          if (typeof v !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(v)) problems.push(`${where}.notify.relay must name your relay as your Teams outgoing webhook is named, such as terragucci`);
          else if (n.slack === undefined && n.teams === undefined) problems.push(`${where}.notify.relay needs notify.slack or notify.teams: the buttons go on their messages`);
          else if (n.relay_key === undefined) problems.push(`${where}.notify.relay needs notify.relay_key, the secret holding the key the buttons are signed with, which the relay holds as CHANT_RELAY_KEY`);
        }
        else if (typeof v !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v)) problems.push(`${where}.notify.${k} must name the secret that holds the ${k === "webhook_key" ? "key that signs the webhook's body, such as WEBHOOK_KEY; never the key" : k === "relay_key" ? "key the relay's buttons are signed with, such as RELAY_KEY; never the key" : `webhook, such as ${k.toUpperCase()}_WEBHOOK_URL; never the address`} itself`);
      }
      // A generic webhook is always signed, so its receiver can tell terragucci's posts from anyone's.
      if (n.relay_key !== undefined && n.relay === undefined) problems.push(`${where}.notify.relay_key goes with notify.relay: the key signs the relay's buttons`);
      if ((n.webhook === undefined) !== (n.webhook_key === undefined)) problems.push(`${where}.notify.webhook and notify.webhook_key go together: the key signs every body posted to the webhook`);
    }
  }
  if (s.cost !== undefined && s.cost !== true) {
    if (!isObject(s.cost)) problems.push(`${where}.cost must be true or a map (settings: ${COST_KEYS.join(", ")})`);
    else {
      for (const k of Object.keys(s.cost)) if (!COST_KEYS.includes(k)) problems.push(`${where}.cost.${k} is not a setting (settings: ${COST_KEYS.join(", ")})`);
      oneOf(s.cost.format, COST_FORMATS, `${where}.cost.format`, problems);
      if (s.cost.format === "chant" && s.cost.command === undefined) problems.push(`${where}.cost.format is chant, and with no cost.command the estimator is Infracost, which prints its own JSON; name the command that prints chant's, or drop format`);
      if (s.cost.currency !== undefined && !(typeof s.cost.currency === "string" && CURRENCY.test(s.cost.currency))) problems.push(`${where}.cost.currency must be a three-letter currency code, such as USD`);
      if (s.cost.approve_above !== undefined && !(typeof s.cost.approve_above === "number" && Number.isFinite(s.cost.approve_above) && s.cost.approve_above >= 0)) problems.push(`${where}.cost.approve_above must be an amount of 0 or more, in the estimator's currency a month, such as 100`);
      if (s.cost.key_secret !== undefined && !(typeof s.cost.key_secret === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(s.cost.key_secret))) problems.push(`${where}.cost.key_secret must name the secret that holds the estimator's key, such as INFRACOST_API_KEY`);
      if (s.cost.command !== undefined && !(typeof s.cost.command === "string" && s.cost.command.trim() !== "")) problems.push(`${where}.cost.command must be a command that prints Infracost's JSON, or chant's with format: chant`);
    }
  }
  if (s.atlantis_comments !== undefined && typeof s.atlantis_comments !== "boolean") problems.push(`${where}.atlantis_comments must be true or false`);
  if (s.comment_allow !== undefined) {
    const own = commentAllowProblems(s.comment_allow, `${where}.comment_allow`);
    problems.push(...own, ...(own.length === 0 ? commentAllowForgeProblems(s.comment_allow as CommentAllow, s as Parameters<typeof commentAllowForgeProblems>[1], `${where}.comment_allow`) : []));
  }
  if (s.synth !== undefined && !(typeof s.synth === "string" && s.synth.trim() !== "")) {
    problems.push(`${where}.synth must be the command that writes the roots, such as npx cdktn synth`);
  }
  // What the shape these keys declare refuses (./refusals.ts); config check adds the shape detection finds in the repo.
  problems.push(...shapeProblems(declaredKind(s as ProjectSettings), s as ProjectSettings, where));
  if (s.own_jobs !== undefined) problems.push(...ownJobsProblems(s.own_jobs, `${where}.own_jobs`));
  if (s.ephemeral !== undefined) checkEphemeral(s.ephemeral, `${where}.ephemeral`, problems, s);
  if (s.runner !== undefined) problems.push(...runnerProblems(s.runner, `${where}.runner`, s.forge, isObject(s.apply) && s.apply.runtime !== undefined && !(isObject(s.apply.runtime) && s.apply.runtime.environments !== undefined)));
  if (s.pass !== undefined) problems.push(...passProblems(s.pass, `${where}.pass`, s.env));
  if (s.secrets !== undefined) problems.push(...secretsProblems(s.secrets, `${where}.secrets`, s as ProjectSettings, where === "config"));
  if (s.image !== undefined) problems.push(...imageProblems(s.image, `${where}.image`));
  if (s.drift !== undefined && s.drift !== false && typeof s.drift !== "string") {
    problems.push(`${where}.drift must be a cron schedule or false`);
  }
  if (s.comments !== undefined && s.comments !== false && typeof s.comments !== "string") {
    problems.push(`${where}.comments must be a cron schedule or false`);
  }
  if (s.comments && s.forge !== undefined && s.forge !== "gitlab") problems.push(`${where}.comments: ${COMMENTS_GITLAB_ONLY}`);
  if (s.rollouts !== undefined) problems.push(...rolloutsProblems(s.rollouts, `${where}.rollouts`));
  if (s.control !== undefined) problems.push(...controlProblems(s.control, `${where}.control`));
  if (s.templates !== undefined) problems.push(...templatesProblems(s.templates, `${where}.templates`));
  if (s.gitlab !== undefined) {
    if (!isObject(s.gitlab)) problems.push(`${where}.gitlab must be a map (settings: token)`);
    else {
      for (const k of Object.keys(s.gitlab)) if (!TOKEN_PROTECTION_KEYS.includes(k)) problems.push(`${where}.gitlab.${k} is not a setting (settings: token)`);
      oneOf(s.gitlab.token, TOKEN_PROTECTIONS, `${where}.gitlab.token`, problems);
    }
    if (s.forge !== undefined && s.forge !== "gitlab") problems.push(`${where}.gitlab is for GitLab projects; leave it unset on ${String(s.forge)}`);
  }
  if (s.tips !== undefined && typeof s.tips !== "boolean") problems.push(`${where}.tips must be true or false`);
  if (s.waves !== undefined) {
    if (!isObject(s.waves)) problems.push(`${where}.waves must be a map`);
    else {
      stringList(s.waves.canary, `${where}.waves.canary`, problems);
      const after = s.waves.after;
      if (after !== undefined) {
        if (!isObject(after)) problems.push(`${where}.waves.after must map a root or glob to the roots or globs it applies after`);
        else for (const [k, v] of Object.entries(after)) {
          if (!(Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x !== ""))) problems.push(`${where}.waves.after.${k} must be a list of roots or globs`);
        }
      }
      const jobs = s.waves.jobs;
      if (jobs !== undefined && !(Number.isInteger(jobs) && (jobs as number) >= 1)) problems.push(`${where}.waves.jobs must be a whole number of 1 or more`);
      else if (typeof jobs === "number" && jobs > 1) {
        if (isObject(s.apply) && s.apply.when === "pull-request") problems.push(`${where}.waves.jobs: ${WAVE_JOBS_NOT_PR_APPLY}`);
      }
      if (s.waves.compose !== undefined && typeof s.waves.compose !== "boolean") problems.push(`${where}.waves.compose must be true or false`);
      const max = s.waves.compose_max;
      if (max !== undefined && !(Number.isInteger(max) && (max as number) >= 2)) problems.push(`${where}.waves.compose_max must be a whole number of 2 or more`);
      if (s.waves.compose === true) {
        if (s.terragrunt !== undefined) problems.push(`${where}.waves.compose: ${COMPOSE_NOT_TERRAGRUNT}`);
      }
    }
  }
  if (s.env !== undefined) {
    if (!isObject(s.env) || !Object.values(s.env).every((x) => typeof x === "string")) {
      problems.push(`${where}.env must map names to string values`);
    }
  }
  if (s.telemetry !== undefined) {
    const t = s.telemetry;
    if (!isObject(t)) problems.push(`${where}.telemetry must be a map (settings: ${TELEMETRY_KEYS.join(", ")})`);
    else {
      for (const k of Object.keys(t)) if (!TELEMETRY_KEYS.includes(k)) problems.push(`${where}.telemetry.${k} is not a setting (settings: ${TELEMETRY_KEYS.join(", ")})`);
      if (TELEMETRY_KEYS.every((k) => t[k] === undefined)) problems.push(`${where}.telemetry must set one or more of ${TELEMETRY_KEYS.join(", ")}`);
      if (t.endpoint !== undefined && !(typeof t.endpoint === "string" && OTLP_ENDPOINT.test(t.endpoint))) {
        problems.push(`${where}.telemetry.endpoint must be the collector's OTLP/HTTP base URL, such as https://otel-collector.example.com:4318`);
      } else if (typeof t.endpoint === "string" && /@|[?&](?:token|key)=/i.test(t.endpoint)) {
        problems.push(`${where}.telemetry.endpoint carries a credential; put it in a secret and name the secret in ${where}.telemetry.headers_secret`);
      }
      if (t.headers_secret !== undefined && (typeof t.headers_secret !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(t.headers_secret))) {
        problems.push(`${where}.telemetry.headers_secret must name the secret holding the OTLP headers, such as OTLP_HEADERS`);
      }
      if (t.trace_url !== undefined && !(typeof t.trace_url === "string" && /^https?:\/\/[^\s]+$/.test(t.trace_url) && t.trace_url.includes("{trace_id}"))) {
        problems.push(`${where}.telemetry.trace_url must be an http(s) URL with {trace_id} in it, such as https://grafana.example/explore?left=...{trace_id}...`);
      }
    }
  }
  if (s.reports !== undefined) {
    if (!(isObject(s.reports) && typeof s.reports.bucket === "string")) problems.push(`${where}.reports must name a bucket`);
    else if (s.reports.url !== undefined && !(typeof s.reports.url === "string" && /^https?:\/\/[^\s?#]+$/.test(s.reports.url))) {
      problems.push(`${where}.reports.url must be the http(s) address that serves the bucket, such as https://reports.example.com`);
    }
    let store: BucketRef | undefined;
    if (isObject(s.reports) && typeof s.reports.bucket === "string") {
      try {
        store = parseReportsBucket(s.reports.bucket);
      } catch (e) {
        problems.push(`${where}.${(e as Error).message}`);
      }
    }
    if (isObject(s.reports) && s.reports.role !== undefined) {
      if (store && store.kind !== "s3") problems.push(`${where}.reports.role is an AWS role, and ${s.reports.bucket} is not an S3 bucket: the job writes it with its own oidc identity`);
      else if (typeof s.reports.role !== "string" || !/^arn:aws[\w-]*:iam::\d{12}:role\/\S+$/.test(s.reports.role)) problems.push(`${where}.reports.role must be an AWS role ARN, such as arn:aws:iam::123456789012:role/terragucci-reports`);
      else if (isObject(s.oidc) && (s.reports.role === s.oidc.plan_role || s.reports.role === s.oidc.apply_role || (isObject(s.oidc.roles) && Object.values(s.oidc.roles).some((p) => isObject(p) && isObject(s.reports) && (p.plan === s.reports.role || p.apply === s.reports.role))))) {
        problems.push(`${where}.reports.role is a job's own role; give reports a role of its own that can write only under the bucket's prefix`);
      }
    }
  }
  if (s.oidc !== undefined) checkOidc(s.oidc, `${where}.oidc`, problems, (isObject(s.terragrunt) && s.terragrunt.credentials !== undefined) || (isObject(s.environments) && Object.values(s.environments).some((e) => isObject(e) && isObject(e.oidc))), isObject(s.apply) && isObject(s.apply.runtime) && Array.isArray(s.apply.runtime.secrets) && s.apply.runtime.secrets.length > 0);
  if (isObject(s.apply) && s.apply.when === "pull-request") problems.push(...beforeMergePlanProblems(s.oidc).map((p) => `${where}.apply.when: ${p}`));
  // A repo's own file holds whole environments; a control repo's defaults and projects may each hold part of one, merged by name (resolveProject).
  if (s.environments !== undefined) checkEnvironments(s.environments, `${where}.environments`, problems, s);
  if (where === "config" && isObject(s.environments)) problems.push(...environmentNeeds(s as ProjectSettings, where));
  if (where === "config") problems.push(...applyRuntimeNeeds(s as ProjectSettings, where));
  if (s.promotion !== undefined) checkPromotion(s.promotion, `${where}.promotion`, problems, s);
  if (s.promote !== undefined) checkPromote(s.promote, `${where}.promote`, problems);
  if (where === "config") problems.push(...promotionNeeds(s as ProjectSettings, where), ...forgeNeeds(s as ProjectSettings, where));
  if (where === "config") problems.push(...stageKeyProblems(s), ...riskQuestionProblems(s, where));
  if (s.parallelism !== undefined && !(Number.isInteger(s.parallelism) && (s.parallelism as number) >= 1)) {
    problems.push(`${where}.parallelism must be a whole number of 1 or more`);
  }
  if (s.terragrunt !== undefined) checkTerragrunt(s.terragrunt, `${where}.terragrunt`, problems);
  if (s.atmos !== undefined) checkAtmos(s.atmos, `${where}.atmos`, problems);
  if (s.atmos !== undefined && s.terragrunt !== undefined) problems.push(`${where}.atmos: ${ATMOS_NOT_TERRAGRUNT}`);
  if (s.policy !== undefined) checkPolicy(s.policy, `${where}.policy`, problems, mode);
  // A repo's own file holds both keys; a control repo's project is checked once its defaults are merged in (resolveProject).
  if (where === "config") {
    const choudoufu = choudoufuEngineProblem(s, where);
    if (choudoufu) problems.push(choudoufu);
  }
  if (s.sources !== undefined) checkSources(s.sources, `${where}.sources`, problems);
  if (s.check !== undefined) {
    if (!isObject(s.check)) problems.push(`${where}.check must be a map (settings: ${CHECK_KEYS.join(", ")})`);
    else {
      for (const k of Object.keys(s.check)) if (!(CHECK_KEYS as readonly string[]).includes(k)) problems.push(`${where}.check.${k} is not a setting (settings: ${CHECK_KEYS.join(", ")})`);
      if (s.check.pre_commit !== undefined && typeof s.check.pre_commit !== "boolean") problems.push(`${where}.check.pre_commit must be true or false`);
    }
  }
  if (s.evidence !== undefined) checkEvidence(s.evidence, `${where}.evidence`, problems);
  if (s.respond !== undefined) {
    if (!isObject(s.respond)) problems.push(`${where}.respond must map events to responses`);
    else {
      for (const [event, mode] of Object.entries(s.respond)) {
        const modes = (RESPONSES as Record<string, readonly string[]>)[event];
        if (event === "commit") {
          if (typeof mode !== "boolean") problems.push(`${where}.respond.commit must be true or false; the response to a push whose check found formatting is respond.fmt`);
        } else if (event === "question") problems.push(`${where}.respond.question is not supported; remove it`);
        else if (!modes) problems.push(`${where}.respond.${event} is not an event (events: ${Object.keys(RESPONSES).join(", ")}, and commit)`);
        else if (mode === "agent") problems.push(`${where}.respond.${event}: agent is not supported; remove it, and ${event} takes its default response, ${modes[0]}`);
        else oneOf(mode, modes, `${where}.respond.${event}`, problems);
      }
    }
  }
  if (s.agent !== undefined) {
    const a = s.agent;
    if (!isObject(a)) problems.push(`${where}.agent must be a map with via and token_env`);
    else {
      for (const k of Object.keys(a)) if (!AGENT_KEYS.includes(k)) problems.push(`${where}.agent.${k} is not a setting (settings: ${AGENT_KEYS.join(", ")})`);
      if (a["wave-refused"] !== undefined) checkWaveRefusedAgent(a["wave-refused"], `${where}.agent.wave-refused`, problems);
      // agent.wave-refused alone needs no forge token: chant posts the note with the wave job's own.
      const forgeAgent = Object.keys(a).some((k) => k !== "wave-refused");
      if (forgeAgent) {
        if (a.login !== undefined && (typeof a.login !== "string" || !AGENT_LOGIN.test(a.login))) problems.push(`${where}.agent.login must be the forge login the agent's token acts as`);
        if (a.via === undefined) problems.push(`${where}.agent.via is missing; use forge`);
        else if (a.via === "fountain") problems.push(`${where}.agent.via: fountain is not supported; the agent runs in a forge job, so use forge`);
        else oneOf(a.via, AGENT_VIA, `${where}.agent.via`, problems);
        if (typeof a.token_env !== "string" || a.token_env === "") problems.push(`${where}.agent.token_env must name the variable holding the agent's forge token`);
      }
      if (a.comment !== undefined) checkAgentComment(a.comment, a.token_env, `${where}.agent.comment`, problems);
      if (a.alert !== undefined) checkAgentComment(a.alert, a.token_env, `${where}.agent.alert`, problems, "alert");
      if (a["apply-failed"] !== undefined) checkAgentComment(a["apply-failed"], a.token_env, `${where}.agent.apply-failed`, problems, "apply-failed");
      if (a["verify-failed"] !== undefined) checkAgentComment(a["verify-failed"], a.token_env, `${where}.agent.verify-failed`, problems, "verify-failed");
      // One relay key signs every fact a wave job records, so the two fact agents the wave jobs feed name the same secret.
      const relayOf = (v: unknown): string => (isObject(v) && typeof v.relay_key_secret === "string" ? v.relay_key_secret : "CHANT_RELAY_KEY");
      if (a["apply-failed"] && a["verify-failed"] && relayOf(a["apply-failed"]) !== relayOf(a["verify-failed"])) problems.push(`${where}.agent.verify-failed.relay_key_secret must be agent.apply-failed's (${relayOf(a["apply-failed"])}): the wave jobs sign both kinds of fact with one relay key`);
      if (a.schedule !== undefined) checkAgentComment(a.schedule, a.token_env, `${where}.agent.schedule`, problems, "schedule");
      if (a.drift !== undefined) {
        checkAgentComment(a.drift, a.token_env, `${where}.agent.drift`, problems);
        // A control repo's defaults and projects are checked apart; init checks the merged settings (render.ts).
        if (a.drift !== false && where === "config") {
          if (!s.drift) problems.push(`${where}.agent.drift runs when the drift job opens the drift issue; set drift to a cron schedule`);
          else if (responseTo(s as ProjectSettings, "drift") === "pull-request") problems.push(`${where}.respond.drift: ${AGENT_DRIFT_RESPOND}`);
        }
      }
    }
  }
  if (s.review !== undefined) checkReview(s.review, `${where}.review`, problems);
  if (s.decide !== undefined) checkDecide(s.decide, `${where}.decide`, problems);
  if (s.dashboards !== undefined) checkDashboards(s.dashboards, `${where}.dashboards`, problems);
  if (s.modules !== undefined) {
    if (!isObject(s.modules)) problems.push(`${where}.modules must be a map`);
    else {
      checkModules(s.modules as Record<string, unknown>, `${where}.modules`, problems);
      if (s.modules.test === true && s.binary === "choudoufu") problems.push(`${where}.modules.test runs the binary's test command on each module, and choudoufu has none; set binary to tofu or terraform`);
    }
  }
}

/** The settings of `notify`, `policy`, `oidc`, `telemetry`, `gitlab`, `cost`, `pass` and `agent`. */
export const NOTIFY_KEYS = ["slack", "teams", "webhook", "webhook_key", "relay", "relay_key"];
export const POLICY_KEYS = ["engine", "path", "namespace", "input", "source", "override", "outcomes", "agents"];
export const SOURCES_KEYS = ["modules", "providers", "proxies"];
/** The settings of one `sources.proxies` entry. */
export const SOURCE_PROXY_KEYS = ["artifactory", "nexus", "repo", "upstream", "host"];
/** One `sources` entry: a glob with no whitespace, commas, semicolons or quotes. */
export const SOURCE_GLOB = "^[^\\s,;'\"]+$";
export const OIDC_KEYS = ["plan_role", "apply_role", "audience", "roles", "gcp", "azure", "ephemeral", "apply_trust"];
/** The clouds `oidc.ephemeral` names an identity in. */
export const EPHEMERAL_CLOUDS = ["aws", "gcp", "azure"] as const;
/** The stages `oidc.audience` takes as a map: the jobs that plan a change, the jobs that apply (confirm among them), and drift. */
export const AUDIENCE_STAGES = ["plan", "apply", "drift"] as const;
export type AudienceStage = (typeof AUDIENCE_STAGES)[number];
export const TELEMETRY_KEYS = ["endpoint", "headers_secret", "trace_url"];
/** A collector's base URL, as `telemetry.endpoint` takes one: http(s), with no space, quote or `$` a job's environment would read. */
export const OTLP_ENDPOINT = /^https?:\/\/[^\s"'`$\\]+$/;

/**
 * The environment every generated job gets: `env`, with
 * `OTEL_EXPORTER_OTLP_ENDPOINT` from `telemetry.endpoint` unless `env` sets
 * it, the way configs named the collector before the key.
 */
export function jobEnvOf(settings: Pick<ResolvedSettings, "env" | "telemetry">): Record<string, string> {
  return { ...(settings.telemetry?.endpoint ? { OTEL_EXPORTER_OTLP_ENDPOINT: settings.telemetry.endpoint } : {}), ...settings.env };
}
export const TOKEN_PROTECTION_KEYS = ["token"];
export const COST_KEYS = ["key_secret", "command", "format", "currency", "approve_above"];
export const PASS_KEYS = ["secrets", "vars"];
export const AGENT_KEYS = ["via", "token_env", "login", "comment", "drift", "alert", "apply-failed", "verify-failed", "schedule", "wave-refused"];

/** A forge login, as `agent.login` takes it. */
export const AGENT_LOGIN = /^[A-Za-z0-9][A-Za-z0-9._-]*(\[bot\])?$/;

/**
 * `config check`'s warning when `agent.token_env` is set without
 * `agent.login`: a pull request's author can use the agent's secret to post a
 * review as the agent's account, and without its login nothing excludes it.
 */
export function agentLoginWarning(agent: { token_env?: unknown; login?: unknown } | undefined): string | undefined {
  if (!agent || typeof agent.token_env !== "string" || !agent.token_env || (typeof agent.login === "string" && agent.login)) return undefined;
  return `agent.token_env is set without agent.login, so the agent's account isn't excluded from approving a change: set agent.login to the login ${agent.token_env}'s token acts as`;
}

/** Why terragucci.yml takes no `steps:`: chant runs them, from chant.workspace.json. */
export const STEPS_MOVED =
  "steps are ci.hooks in chant.workspace.json now, each with a command list and perRun: true (before: init or drift is before.observe, after: init is before.plan, after: drift is after.plan, roots is targets, on_failure is onFailure); see https://intentius.io/terragucci/guides/run-steps/";

export const MODULES_KEYS = new Set(["path", "publish", "attest", "require", "trusted", "test", "registry", "gitlab_token"]);
export const REGISTRY_KEYS = ["bucket", "dir", "endpoint", "prefix", "url", "namespace", "namespaces", "system", "download", "edge", "auth", "tokens", "tokens_name", "tokens_region", "providers", "catalog"];
/** `modules.registry.providers`: `mirror` serves the providers the lock files pin as a network mirror under `providers/` (chant#4564). */
export const REGISTRY_PROVIDERS = ["mirror"] as const;
/** `modules.registry.catalog`: the release catalog under `catalog/` beside the registry's files (terragucci#1297). `on` by default; `off` writes none. */
export const REGISTRY_CATALOG = ["on", "off"] as const;
/**
 * `modules.registry.edge`: what sends Terraform the X-Terraform-Get header a
 * stored download answer cannot carry (terragucci#1287). `cloudflare` is a
 * Worker, `cloudfront` a Lambda@Edge function, `pages` a `_headers` file for
 * Cloudflare Pages or Netlify, and `none` serves the files as they are, which
 * OpenTofu reads and Terraform does not.
 */
export const REGISTRY_EDGES = ["cloudflare", "cloudfront", "pages", "none"] as const;
export type RegistryEdge = (typeof REGISTRY_EDGES)[number];
/** `modules.registry.auth`: `token` has the edge function check each reader's bearer token. Default `off`. */
export const REGISTRY_AUTHS = ["off", "token"] as const;
export type RegistryAuth = (typeof REGISTRY_AUTHS)[number];
/**
 * `modules.registry.tokens`: where Lambda@Edge reads the accepted tokens
 * (chant#4590). `zip` builds them into the function's options file (the
 * default); `ssm` reads an SSM parameter and `secrets-manager` a secret at run
 * time, so rotation needs no redeploy and no token reaches `registry-edge.json`.
 */
export const REGISTRY_TOKENS = ["zip", "ssm", "secrets-manager"] as const;
export type RegistryTokens = (typeof REGISTRY_TOKENS)[number];
/** The region the token store is read from when `tokens_region` is unset: where Lambda@Edge functions are created. */
export const REGISTRY_TOKENS_REGION = "us-east-1";
/** The edge functions that can check a token; a `_headers` file or plain files cannot. */
const TOKEN_EDGES: readonly RegistryEdge[] = ["cloudflare", "cloudfront"];

/**
 * The edge preset a registry gets when `edge` is unset, picked by where its
 * files are: a dir deploys to a Pages site, so `pages`; an R2 bucket (an
 * endpoint on r2.cloudflarestorage.com) and a GCS or Azure bucket get a
 * Cloudflare Worker; any other S3 bucket gets CloudFront's Lambda@Edge.
 */
export function registryEdge(reg: Pick<RegistrySettings, "edge" | "dir" | "bucket" | "endpoint">): RegistryEdge {
  if (reg.edge) return reg.edge;
  if (reg.dir !== undefined) return "pages";
  if (reg.endpoint && /(^|\.)r2\.cloudflarestorage\.com(?::\d+)?(\/|$)/i.test(reg.endpoint.replace(/^https?:\/\//i, ""))) return "cloudflare";
  return /^(gs|az):\/\//.test(reg.bucket ?? "") ? "cloudflare" : "cloudfront";
}
/** A registry namespace or module name, as the Terraform module registry protocol allows them. */
export const REGISTRY_NAME = /^[0-9A-Za-z](?:[0-9A-Za-z_-]{0,62}[0-9A-Za-z])?$/;
/** A registry module's system (its target provider): lower-case letters and digits. */
export const REGISTRY_SYSTEM = /^[0-9a-z]{1,64}$/;

function checkRegistry(r: unknown, where: string, targets: unknown[], problems: string[]): void {
  if (!isObject(r)) return void problems.push(`${where} must be a map with url, namespace, and a bucket or a dir`);
  for (const k of Object.keys(r)) if (!REGISTRY_KEYS.includes(k)) problems.push(`${where}.${k} is not a setting; use ${REGISTRY_KEYS.join(", ")}`);
  if ((r.bucket === undefined) === (r.dir === undefined)) problems.push(`${where} writes its files to a bucket or a dir; set one of them`);
  if (r.bucket !== undefined) {
    if (typeof r.bucket !== "string") problems.push(`${where}.bucket must be s3://<bucket>, gs://<bucket> or az://<account>/<container>`);
    else {
      try {
        parseReportsBucket(r.bucket);
      } catch {
        problems.push(`${where}.bucket must be s3://<bucket>, gs://<bucket> or az://<account>/<container>, not ${r.bucket}`);
      }
    }
  }
  if (r.dir !== undefined && (typeof r.dir !== "string" || r.dir === "" || r.dir.startsWith("/") || r.dir.split("/").includes(".."))) problems.push(`${where}.dir must be a directory in the repo, such as public`);
  for (const k of ["endpoint", "prefix"] as const) if (r[k] !== undefined && typeof r[k] !== "string") problems.push(`${where}.${k} must be a string`);
  if (r.endpoint !== undefined && r.bucket === undefined) problems.push(`${where}.endpoint is the bucket's address; it needs ${where}.bucket`);
  if (typeof r.url !== "string" || !/^https:\/\/[^/\s?#]+\/?$/.test(r.url)) {
    problems.push(`${where}.url must be the https address, with no path, that serves the files, such as https://modules.example.com: Terraform and OpenTofu find a registry at its host's root over https`);
  } else if (!new URL(r.url).hostname.includes(".")) {
    problems.push(`${where}.url's host is the first part of each module source, and Terraform and OpenTofu read a registry host only when it has a dot, such as modules.example.com`);
  }
  if (typeof r.namespace !== "string" || !REGISTRY_NAME.test(r.namespace)) problems.push(`${where}.namespace must be a registry namespace: letters, digits, - and _, such as acme`);
  if (r.namespaces !== undefined) {
    if (!isObject(r.namespaces)) problems.push(`${where}.namespaces must map a tag prefix (a path in the repo, such as platform/) to a namespace`);
    else for (const [prefix, ns] of Object.entries(r.namespaces)) {
      if (prefix === "" || prefix.startsWith("/")) problems.push(`${where}.namespaces: ${JSON.stringify(prefix)} must be a path in the repo, such as platform/`);
      if (typeof ns !== "string" || !REGISTRY_NAME.test(ns)) problems.push(`${where}.namespaces.${prefix} must be a registry namespace: letters, digits, - and _`);
    }
  }
  if (r.system !== undefined && (typeof r.system !== "string" || !REGISTRY_SYSTEM.test(r.system))) problems.push(`${where}.system must be lower-case letters and digits, such as aws`);
  if (r.download !== undefined) {
    if (!["tarball", "git-tags", "oci"].includes(r.download as string)) problems.push(`${where}.download is ${JSON.stringify(r.download)}; use tarball, git-tags or oci`);
    else if (r.download === "git-tags" && !targets.includes("git-tags")) problems.push(`${where}.download: git-tags points each version at its git tag, so publish needs git-tags too`);
    else if (r.download === "oci" && !targets.some((t) => typeof t === "string" && t.startsWith("oci://"))) problems.push(`${where}.download: oci points each version at its OCI artifact, so publish needs an oci:// target too`);
  }
  if (r.edge !== undefined) {
    if (!REGISTRY_EDGES.includes(r.edge as RegistryEdge)) problems.push(`${where}.edge is ${JSON.stringify(r.edge)}; use ${REGISTRY_EDGES.join(", ")}`);
    else if (r.edge === "pages" && r.dir === undefined) problems.push(`${where}.edge: pages writes a _headers file beside the files a Pages site deploys, so it needs ${where}.dir`);
  }
  if (r.providers !== undefined && !REGISTRY_PROVIDERS.includes(r.providers as (typeof REGISTRY_PROVIDERS)[number])) problems.push(`${where}.providers is ${JSON.stringify(r.providers)}; the one setting is mirror`);
  if (r.catalog !== undefined && !REGISTRY_CATALOG.includes(r.catalog as (typeof REGISTRY_CATALOG)[number])) problems.push(`${where}.catalog is ${JSON.stringify(r.catalog)}; use on or off`);
  if (r.auth !== undefined) {
    if (!REGISTRY_AUTHS.includes(r.auth as RegistryAuth)) problems.push(`${where}.auth is ${JSON.stringify(r.auth)}; use off or token`);
    else if (r.auth === "token" && (r.edge === undefined || REGISTRY_EDGES.includes(r.edge as RegistryEdge))) {
      const edge = registryEdge(r as Pick<RegistrySettings, "edge" | "dir" | "bucket" | "endpoint">);
      if (!TOKEN_EDGES.includes(edge)) problems.push(`${where}.auth: token needs an edge function to check each token, and edge ${edge} serves the files as they are; set ${where}.edge to cloudflare or cloudfront, or keep the registry on a private network`);
    }
  }
  checkRegistryTokens(r, where, problems);
}

function checkRegistryTokens(r: Record<string, unknown>, where: string, problems: string[]): void {
  const { tokens, tokens_name: name, tokens_region: region } = r;
  if (tokens !== undefined && !REGISTRY_TOKENS.includes(tokens as RegistryTokens)) {
    problems.push(`${where}.tokens is ${JSON.stringify(tokens)}; use ${REGISTRY_TOKENS.join(", ")}`);
    return;
  }
  const store = tokens === "ssm" || tokens === "secrets-manager";
  if (store) {
    if (r.auth !== "token") problems.push(`${where}.tokens: ${tokens} is where the edge function reads its tokens, so it needs ${where}.auth: token`);
    const edge = registryEdge(r as Pick<RegistrySettings, "edge" | "dir" | "bucket" | "endpoint">);
    if (edge !== "cloudfront") problems.push(`${where}.tokens: ${tokens} is read by Lambda@Edge, and this registry's edge is ${edge}; set ${where}.edge to cloudfront`);
    if (typeof name !== "string" || name === "") problems.push(`${where}.tokens_name must be ${tokens === "ssm" ? "the SSM parameter's name, such as /registry/tokens" : "the secret's name or ARN"}`);
  } else if (name !== undefined) {
    problems.push(`${where}.tokens_name names the token store; set ${where}.tokens to ssm or secrets-manager`);
  }
  if (region !== undefined) {
    if (!store) problems.push(`${where}.tokens_region is the token store's region; set ${where}.tokens to ssm or secrets-manager`);
    else if (typeof region !== "string" || !/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) problems.push(`${where}.tokens_region must be an AWS region, such as us-east-1`);
  }
}

/**
 * A GitLab module registry in `modules.publish` (terragucci#1300): `gitlab`,
 * the project a GitLab CI job runs in, or `gitlab://<host>/<project path>`.
 */
export const gitlabPublishForm = /^gitlab:\/\/[^/\s]+\/[^/\s?#]+\/[^\s?#]+$/;
export const isGitlabTarget = (t: string): boolean => t === "gitlab" || gitlabPublishForm.test(t);
/** HCP Terraform's private registry in `modules.publish` (terragucci#1301): `hcp://<org>`, or `hcp://<host>/<org>` for Terraform Enterprise. */
export const hcpPublishForm = /^hcp:\/\/(?:[^/\s]+\.[^/\s]+\/)?[A-Za-z0-9_-]+$/;
/** An Artifactory or Nexus hosted repository in `modules.publish` (terragucci#1302): `<kind>://<host>/<repository>[/<namespace>]`. */
export const repositoryPublishForm = /^(artifactory|nexus):\/\/[^/\s]+\/[A-Za-z0-9._-]+(\/[A-Za-z0-9_-]+)?$/;

function checkModules(m: Record<string, unknown>, where: string, problems: string[]): void {
  for (const k of Object.keys(m)) if (!MODULES_KEYS.has(k)) problems.push(`${where}.${k} is not a setting; use ${[...MODULES_KEYS].join(", ")}`);
  if (m.path !== undefined && typeof m.path !== "string") problems.push(`${where}.path must be a glob`);
  const targets = Array.isArray(m.publish) ? m.publish : m.publish === undefined ? [] : [m.publish];
  for (const t of targets) {
    if (typeof t !== "string" || !(t === "git-tags" || /^oci:\/\/[^/]+\/.+/.test(t) || isGitlabTarget(t) || hcpPublishForm.test(t) || repositoryPublishForm.test(t))) {
      problems.push(`${where}.publish is ${JSON.stringify(t)}; use an oci:// registry address, git-tags, gitlab (in GitLab CI), gitlab://<host>/<group>/<project>, hcp://<organization> or hcp://<host>/<organization>, artifactory://<host>/<repository>[/<namespace>] or nexus://<host>/<repository>[/<namespace>]`);
    }
  }
  if (m.registry !== undefined) checkRegistry(m.registry, `${where}.registry`, targets, problems);
  if (m.test !== undefined && typeof m.test !== "boolean") problems.push(`${where}.test must be true or false`);
  if (m.gitlab_token !== undefined && !(typeof m.gitlab_token === "string" && SECRET_NAME.test(m.gitlab_token))) problems.push(`${where}.gitlab_token must name the secret holding a GitLab token with the api scope, such as GITLAB_TOKEN`);
  if (m.attest !== undefined) {
    // true reads the public key at cosign.pub.
    if (isObject(m.attest)) {
      const keyless = m.attest.identity !== undefined;
      const allowed = keyless ? ["identity", "issuer", "subject", "trusted_root", "audience", "fulcio", "timestamp"] : ["key"];
      for (const k of Object.keys(m.attest)) {
        if (!allowed.includes(k)) problems.push(keyless || !["issuer", "subject", "trusted_root", "audience", "fulcio", "timestamp"].includes(k) ? `${where}.attest.${k} is not a setting; use ${allowed.join(", ")}` : `${where}.attest.${k} goes with identity: oidc`);
      }
      if (keyless && m.attest.identity !== "oidc") problems.push(`${where}.attest.identity must be oidc, the one identity a job signs keyless with`);
      if (keyless && m.attest.key !== undefined) problems.push(`${where}.attest sets key and identity; releases are signed with one of them`);
      const key = m.attest.key;
      if (key !== undefined && (typeof key !== "string" || key === "")) problems.push(`${where}.attest.key must be the path of the public key, such as cosign.pub`);
      for (const k of ["issuer", "subject", "trusted_root", "audience"]) {
        const v = m.attest[k];
        if (v !== undefined && (typeof v !== "string" || v === "")) problems.push(`${where}.attest.${k} must be a non-empty string`);
      }
      for (const k of ["fulcio", "timestamp"]) {
        const v = m.attest[k];
        if (v !== undefined && !(typeof v === "string" && /^https?:\/\/.+/.test(v))) problems.push(`${where}.attest.${k} must be an http(s) URL`);
      }
      if ((m.attest.issuer === undefined) !== (m.attest.subject === undefined)) problems.push(`${where}.attest sets one of issuer and subject; set both, or neither to use the generated workflow's identity`);
    } else if (typeof m.attest !== "boolean") problems.push(`${where}.attest must be true or a map with key, or with identity: oidc`);
    if (m.attest !== false && m.publish === undefined && m.registry === undefined) problems.push(`${where}.attest signs what publish writes, so set ${where}.publish or ${where}.registry too`);
  }
  if (m.trusted !== undefined) {
    if (!Array.isArray(m.trusted)) problems.push(`${where}.trusted must be a list of sources, each with source, ledger and a key or an identity`);
    else {
      m.trusted.forEach((t, i) => {
        const at = `${where}.trusted[${i}]`;
        if (!isObject(t)) return void problems.push(`${at} must be a map with source, ledger and a key or an identity`);
        for (const k of Object.keys(t)) if (!["source", "key", "identity", "trusted_root", "ledger"].includes(k)) problems.push(`${at}.${k} is not a setting; use source, key, identity, trusted_root, ledger`);
        if (typeof t.source !== "string" || !/^(oci:\/\/[^/]+\/.+|(git::)?(https?|ssh):\/\/.+)$/.test(t.source)) problems.push(`${at}.source must be an oci:// prefix or a git URL, as the roots' module sources begin`);
        if ((t.key === undefined) === (t.identity === undefined)) problems.push(`${at} needs one of key (the publisher's cosign public key) and identity (the issuer and subject they sign keyless with)`);
        if (t.key !== undefined && (typeof t.key !== "string" || t.key === "")) problems.push(`${at}.key must be the path of the publisher's cosign public key`);
        if (t.identity !== undefined) {
          const id = t.identity;
          if (!isObject(id) || typeof id.issuer !== "string" || !id.issuer || typeof id.subject !== "string" || !id.subject) problems.push(`${at}.identity must be a map with issuer and subject`);
          else for (const k of Object.keys(id)) if (k !== "issuer" && k !== "subject") problems.push(`${at}.identity.${k} is not a setting; use issuer, subject`);
        }
        if (t.trusted_root !== undefined && (t.identity === undefined || typeof t.trusted_root !== "string" || t.trusted_root === "")) problems.push(`${at}.trusted_root is the path of a sigstore trusted root and goes with identity`);
        if (typeof t.ledger !== "string" || !/^(https?|ssh|file):\/\/.+/.test(t.ledger)) problems.push(`${at}.ledger must be the URL of the git repository whose chant/lifecycle branch holds the release ledger`);
      });
    }
  }
  if (m.require !== undefined) {
    if (m.require !== "attested") problems.push(`${where}.require is ${JSON.stringify(m.require)}; the one setting is attested`);
    else if (!m.attest && !(Array.isArray(m.trusted) && m.trusted.length > 0)) {
      problems.push(`${where}.require: attested checks the releases this repo attests and the sources ${where}.trusted lists; set ${where}.attest or ${where}.trusted`);
    }
  }
}

/**
 * `modules.attest: { identity: oidc }`: each release is signed with the
 * publish job's OIDC identity, and nothing goes to a transparency log.
 * `issuer` and `subject` name the identity the job's certificate carries;
 * left out, they are the generated workflow's on GitHub and GitLab, at the
 * default branch.
 */
export interface KeylessAttest {
  identity: "oidc";
  /** The OIDC issuer the publish job's certificate names. */
  issuer?: string;
  /** The certificate's subject: the repository, the workflow file and the ref, such as `https://github.com/acme/infra/.github/workflows/terragucci.yml@refs/heads/main`. */
  subject?: string;
  /** A sigstore `trusted_root.json` in the repo, which the releases verify against. Default `.chant/trusted_root.json`. */
  trusted_root?: string;
  /** The token's audience. Default `sigstore`. */
  audience?: string;
  /** Another Fulcio certificate authority than sigstore's. */
  fulcio?: string;
  /** Another RFC 3161 timestamp authority than sigstore's. */
  timestamp?: string;
}

/** The identity a trusted publisher's releases are signed with, in place of a key. */
export interface TrustedIdentity {
  /** The OIDC issuer the publisher's certificates name. */
  issuer: string;
  /** The certificate subject: the publisher's repository, workflow file and ref. A `*` matches within one `/` part, `**` across parts. */
  subject: string;
}

/** A publisher in another repo whose releases `modules.require: attested` checks. */
export interface TrustedModuleSource {
  /** How the roots' module sources begin: an `oci://` prefix, or the publisher's git URL with or without `git::`. */
  source: string;
  /** The publisher's cosign public key, a path in this repo. Exactly one of `key` and `identity`. */
  key?: string;
  /** The identity the publisher signs keyless with. Exactly one of `key` and `identity`. */
  identity?: TrustedIdentity;
  /** With `identity`: a sigstore `trusted_root.json` in this repo. Default `.chant/trusted_root.json`. */
  trusted_root?: string;
  /** The git repository whose `chant/lifecycle` branch holds the publisher's release ledger. */
  ledger: string;
}

export interface ModulesSettings {
  path?: string;
  publish?: string | string[];
  /** Sign each release, write its provenance and SBOM, and record it in the release ledger. `true` reads the key at cosign.pub; `{ identity: oidc }` signs with the publish job's OIDC identity instead of a key. */
  attest?: boolean | { key?: string } | KeylessAttest;
  /** `attested`: tf-check and tf-plan refuse a root that pins a release of a checked source unless it verifies. */
  require?: "attested";
  /** Publishers in other repos whose releases `require` checks. */
  trusted?: TrustedModuleSource[];
  /** Run the binary's `test` on each module before a release of it publishes; a module with no tests, or one that fails them, is refused. */
  test?: boolean;
  /** Write each release as the Terraform module registry protocol, as static files a bucket or a Pages site serves. */
  registry?: RegistrySettings;
  /** The secret holding a GitLab token with the api scope, which a GitHub or Forgejo publish job passes as `GITLAB_TOKEN` for a `gitlab://` target. Default `GITLAB_TOKEN`. */
  gitlab_token?: string;
}

/** The secret a GitHub or Forgejo publish job reads the GitLab token from, when `modules.publish` names a `gitlab://` project; undefined when it names none. */
export function gitlabPublishToken(m: ModulesSettings | undefined): string | undefined {
  const targets = Array.isArray(m?.publish) ? m.publish : m?.publish === undefined ? [] : [m.publish];
  return targets.some((t) => gitlabPublishForm.test(t)) ? (m?.gitlab_token ?? "GITLAB_TOKEN") : undefined;
}

/**
 * The lists one root's sources are checked against. A list that is set
 * refuses every source of its kind that no glob in it matches, before `init`
 * downloads anything; a list that is not set checks nothing of its kind.
 */
export interface SourceLists {
  /** Globs of module sources, as written and without their `?` query, such as `./**` for local paths. */
  modules?: string[];
  /** Globs of provider addresses, such as `hashicorp/*` or `registry.example.com/acme/*`. */
  providers?: string[];
}

/**
 * `sources`: the module and provider sources a root may use (./sources.ts),
 * one set of lists for every root. Read at base, as `policy` is.
 */
export interface SourcesSettings extends SourceLists {
  /** Registry proxies a source may be written through, each standing for its upstream (terragucci#1302). */
  proxies?: SourceProxy[];
}

/**
 * `sources` by root glob: each key but `proxies` and `default` is a root glob
 * mapped to the lists the roots it matches are checked against (the first
 * glob in the file that matches a root gives it its lists), and `default`
 * holds the lists of a root no glob matches and of a root the pull request
 * adds. `proxies` stays one list for the repo.
 */
export type SourcesByRoot = { proxies?: SourceProxy[]; default?: SourceLists } & { [glob: string]: SourceLists | SourceProxy[] | undefined };

/** What `sources` takes: the lists for every root, or the lists by root glob. */
export type SourcesConfig = SourcesSettings | SourcesByRoot;

/** Whether `sources` is the by-root form: some key beyond `modules`, `providers` and `proxies`. */
export function isSourcesByRoot(s: SourcesConfig | undefined): s is SourcesByRoot {
  return s !== undefined && Object.keys(s).some((k) => !SOURCES_KEYS.includes(k));
}

/** The registry proxies `sources` names, in either form. */
export function sourceProxiesOf(s: SourcesConfig | undefined): SourceProxy[] | undefined {
  const p = s?.proxies;
  return Array.isArray(p) && p.length > 0 ? (p as SourceProxy[]) : undefined;
}

/**
 * One `sources.proxies` entry: an Artifactory remote or virtual Terraform
 * repository (`artifactory: <host>`), or a Nexus proxy or group Terraform
 * repository (`nexus: <https url>`), each with its repository and the
 * upstream it stands for. A source written through one matches the globs as
 * its upstream form, and `modules.require` reads through it.
 */
export interface SourceProxy {
  artifactory?: string;
  nexus?: string;
  repo: string;
  /** The registry host the proxy stands for. Default registry.terraform.io. */
  upstream?: string;
  /** Nexus: the label of the consumers' CLI `host` block. Default the upstream. */
  host?: string;
}

/** `modules.registry`: the module registry protocol as static files. */
export interface RegistrySettings {
  /** The bucket the files go to: `s3://<bucket>`, `gs://<bucket>` or `az://<account>/<container>`. */
  bucket?: string;
  /** Or a directory in the repo, for a Pages site to serve. */
  dir?: string;
  /** The bucket's API address, for an S3-compatible store. */
  endpoint?: string;
  /** Where the files go in the bucket. The prefix is served as the host's root. */
  prefix?: string;
  /** The https address, with no path, that serves the files; its host is the one module sources name. */
  url: string;
  /** The namespace a module is published under, unless `namespaces` maps its path. */
  namespace: string;
  /** A tag prefix (a path in the repo, such as `platform/`) to the namespace its modules go under. The longest match wins. */
  namespaces?: Record<string, string>;
  /** The system (target provider) in each module's address. Default `generic`. */
  system?: string;
  /** What a version's download points at: a tarball beside it (the default), its git tag, or its OCI artifact. */
  download?: "tarball" | "git-tags" | "oci";
  /** What adds the X-Terraform-Get header Terraform reads: a Cloudflare Worker, CloudFront's Lambda@Edge, a Pages `_headers` file, or nothing. Default: picked from `bucket`, `endpoint` or `dir` (registryEdge). */
  edge?: RegistryEdge;
  /** `token`: the edge function refuses a read without one of its bearer tokens and signs tarball URLs. Default `off`. */
  auth?: RegistryAuth;
  /** Where CloudFront's Lambda@Edge reads the accepted tokens with `auth: token`: `zip` (built into the function, the default), `ssm` or `secrets-manager`. */
  tokens?: RegistryTokens;
  /** The SSM parameter's name or the secret's name or ARN, for `tokens: ssm` or `secrets-manager`. */
  tokens_name?: string;
  /** The token store's region. Default us-east-1. */
  tokens_region?: string;
  /** `mirror`: publish also serves every provider the lock files pin as a provider network mirror under `providers/`. */
  providers?: (typeof REGISTRY_PROVIDERS)[number];
  /** `off`: publish writes no release catalog under `catalog/`. Default `on`. */
  catalog?: (typeof REGISTRY_CATALOG)[number];
}

/** Why a control repo's projects take no `rollouts` job: each project's pipeline sees only its own roots. */
/** Why `waves.compose` is refused in a Terragrunt repo. */
export const COMPOSE_NOT_TERRAGRUNT = "a Terragrunt repo's units apply through terragrunt, one run per unit, so they cannot compose; leave waves.compose unset";
export const WAVE_JOBS_NOT_PR_APPLY = "apply.when: pull-request applies every wave in the one job a comment starts, so a wave has no jobs to spread across; leave waves.jobs unset";
/** Why a control repo's projects take no `rollouts` job: each project's pipeline sees only its own roots. */
export const ROLLOUTS_SINGLE_REPO = "a control repo's rollout plans its waves across every project, and a project's pipeline sees only its own roots; leave rollouts unset and run terragucci respond rollout --mode apply on a schedule in the control repo";

/** The problems `synth` finds in one project's settings: a drift schedule whose response is the pull request, a rollouts schedule, and generate. */
export function synthProblems(s: ProjectSettings, where: string): string[] {
  return s.synth ? shapeProblems("synth", s, where) : [];
}

/** Why `comments` is GitLab's alone: the other forges start a job for each comment. */
export const COMMENTS_GITLAB_ONLY = "comments is for GitLab, which starts no pipeline for a merge request note; GitHub and Forgejo start the comment jobs from the comment itself, so leave comments unset";

/**
 * What GitLab's apply before merge needs. A merge request's own pipeline
 * runs its own `.gitlab-ci.yml`, so the apply runs in a pipeline of the
 * default branch, which the comments job starts on a `/terragucci apply`
 * note: so `comments:` must be set, and `apply.merge_token_env` must name the
 * variable whose token may start a pipeline on the protected default branch
 * (and, with `merge: auto`, merge there).
 */
export const PR_APPLY_NEEDS_ON_GITLAB = {
  comments: "pull-request on GitLab needs comments: <cron>: a merge request note starts no pipeline, so the comments schedule's job is what reads `/terragucci apply`",
  token: "pull-request on GitLab needs apply.merge_token_env: the comments job starts the apply pipeline on the default branch with that variable's token, which must be allowed to merge there, so name a protected, masked variable holding one",
};

/**
 * Why `agent.comment` and `review` need `comments:` on GitLab: a merge
 * request note starts no pipeline, and a merge request's own pipeline runs
 * its own pipeline file, so the comments schedule's job starts the agent's and
 * the review's pipelines on the default branch.
 */
export const NEEDS_COMMENTS_ON_GITLAB = {
  agent: "agent.comment on GitLab needs comments: <cron>: a merge request note starts no pipeline, so the comments schedule's job reads `/terragucci agent` and starts the agent's pipeline on the default branch",
  commit: "respond.commit on GitLab needs comments: <cron>: a merge request note starts no pipeline, so the comments schedule's job reads `/terragucci fmt` and starts the commit's pipeline on the default branch",
  review: "review on GitLab needs comments: <cron>: a merge request's own pipeline runs the merge request's own pipeline file, so the comments schedule's job starts each review in a pipeline of the default branch",
};

/** The problems with a GitLab project's `apply.when: pull-request`, `gitlab.token: protected`, `agent.comment` and `review`, when it has any. */
export function gitlabPrApplyProblems(s: Record<string, unknown>, where: string): string[] {
  const agentOn = isObject(s.agent) && s.agent.comment !== undefined && s.agent.comment !== false;
  const reviewOn = isObject(s.review) && s.review.agent === true;
  const token = [
    ...(agentOn && !s.comments ? [`${where}.agent.comment: ${NEEDS_COMMENTS_ON_GITLAB.agent}`] : []),
    ...(isObject(s.respond) && s.respond.commit === true && !s.comments ? [`${where}.respond.commit: ${NEEDS_COMMENTS_ON_GITLAB.commit}`] : []),
    ...(reviewOn && !s.comments ? [`${where}.review: ${NEEDS_COMMENTS_ON_GITLAB.review}`] : []),
  ];
  const a = s.apply;
  if (!isObject(a) || a.when !== "pull-request") return token;
  return [
    ...token,
    ...(s.comments ? [] : [`${where}.apply.when: ${PR_APPLY_NEEDS_ON_GITLAB.comments}`]),
    ...(a.merge_token_env ? [] : [`${where}.apply.when: ${PR_APPLY_NEEDS_ON_GITLAB.token}`]),
  ];
}

/** Why GitLab has no plan-time locks: no merge request event runs a pipeline from the default branch. */
export const NO_GITLAB_PLAN_LOCKS = "plan is not supported on GitLab, where no merge request event runs a job from the default branch that could hold the lock; leave locks unset, and with apply.when: pull-request a merge request locks its roots on `/terragucci apply` or `/terragucci lock`";

/**
 * The problems with `apply.approval`. It is for the waves of a merge, and
 * `pull-request` is an approval on the ledger for the pull request's plans, so
 * a setting that says otherwise who approves a wave is refused beside it.
 */
function mergeApprovalProblems(s: Record<string, unknown>, a: Record<string, unknown>, where: string, mode: unknown): string[] {
  const problems: string[] = [];
  oneOf(a.approval, MERGE_APPROVALS, where, problems);
  if (a.when !== undefined && a.when !== "merge") problems.push(`${where} is for the waves a merge applies; set apply.when to merge, or drop it${a.when === "release" ? " and set promote.approval" : ""}`);
  if (a.approval !== "pull-request") return problems;
  const no = (key: string, why: string): void => void problems.push(`${where}: pull-request and ${key} do not go together: ${why}`);
  if (mode === "pr-review") no("approval: pr-review", "a review of the pull request's head already covers every wave whose plan it saw; drop one of them");
  else if (mode !== undefined && mode !== "ledger") no(`approval: ${String(mode)}`, "the pull request's approval is one line on the ledger; set approval to ledger, or keep per-wave");
  if (isObject(s.approval) && s.approval.require_signed === true) no("approval.require_signed", "the pull request's approval is one line on the ledger; drop require_signed, or keep per-wave");
  // The rules judge the pull request's approvals too. With approval unset they make it pr-review, whose approval is a review.
  if (mode === undefined && defaultApprovalOf(s as ProjectSettings) === "pr-review") no("approval_rules with approval unset", "the rules then count reviews, and the pull request's approval is on the ledger; set approval to ledger, or keep per-wave");
  if (a.point !== undefined) no("apply.point", "the point's answer decides each wave; drop one of them");
  if (isObject(s.waves) && s.waves.compose === true) no("waves.compose", "a composed wave plans its roots as one, which no root's plan in the pull request covers; drop one of them");
  if (s.runtime === "prow") no("runtime: prow", "Prow keeps the plan report in its own storage, where terragucci approve does not read it; keep per-wave");
  return problems;
}

function checkApply(a: unknown, where: string, problems: string[], forge?: unknown, approval?: unknown): void {
  if (!isObject(a)) {
    problems.push(`${where} must be a map (settings: ${APPLY_KEYS.join(", ")})`);
    return;
  }
  for (const k of Object.keys(a)) if (!APPLY_KEYS.includes(k)) problems.push(`${where}.${k} is not a setting (settings: ${APPLY_KEYS.join(", ")})`);
  oneOf(a.when, APPLY_WHEN, `${where}.when`, problems);
  oneOf(a.merge, APPLY_MERGE, `${where}.merge`, problems);
  // GitHub runs a schedule at most every 5 minutes.
  if (a.resume !== undefined && !(Number.isInteger(a.resume) && (a.resume as number) >= 5 && (a.resume as number) <= 60)) problems.push(`${where}.resume must be the minutes between the resume job's runs, from 5 to 60`);
  if (a.merge !== undefined && a.when !== "pull-request") problems.push(`${where}.merge is set, and only a pull request applied before it merges is merged by terragucci; set ${where}.when to pull-request or drop merge`);
  if (a.merge_token_env !== undefined) {
    if (!(typeof a.merge_token_env === "string" && SECRET_NAME.test(a.merge_token_env))) problems.push(`${where}.merge_token_env must name the secret holding the token the merge is made with, such as MERGE_TOKEN`);
    // On GitLab the token also starts the apply pipeline, so it is set with merge: manual too.
    else if (a.merge !== "auto" && forge !== "gitlab") problems.push(`${where}.merge_token_env is set, and only apply.merge: auto merges; set ${where}.merge to auto or drop merge_token_env (on GitLab, where the token also starts the apply pipeline, set forge: gitlab)`);
  }
  oneOf(a.merge_method, APPLY_MERGE_METHODS, `${where}.merge_method`, problems);
  if (a.merge_method !== undefined && a.merge !== "auto") problems.push(`${where}.merge_method is set, and only apply.merge: auto merges; set ${where}.merge to auto or drop merge_method`);
  if (a.merge_method === "rebase" && forge === "gitlab") problems.push(`${where}.merge_method is rebase, and GitLab's API has no rebase merge; use merge or squash`);
  if (a.point !== undefined) {
    if (typeof a.point !== "string" || !POINT_NAME.test(a.point)) problems.push(`${where}.point must name a decision point the workspace declares: lower case letters, digits and hyphens, starting with a letter`);
    else if (approval !== undefined && approval !== "ledger") problems.push(`${where}.point is set, and a wave gate that asks a decision point takes its quorum from the point; set approval to ledger or drop ${where}.point`);
  }
  if (a.runtime !== undefined) problems.push(...applyRuntimeProblems(a.runtime, `${where}.runtime`));
  if (a.branches !== undefined) checkApplyBranches(a.branches, `${where}.branches`, problems, a.when);
  if (a.requires !== undefined) {
    if (!Array.isArray(a.requires) || a.requires.some((r) => !(APPLY_REQUIRES as readonly unknown[]).includes(r))) problems.push(`${where}.requires must be a list of ${APPLY_REQUIRES.join(", ")}`);
    else if (new Set(a.requires).size !== a.requires.length) problems.push(`${where}.requires names a requirement twice`);
    else if (a.when !== "pull-request") problems.push(`${where}.requires is set, and only a pull request applied before it merges is checked against it; set ${where}.when to pull-request or drop requires`);
    // pr-merge merges only a head a reviewer approved, so an auto merge without the approval would never merge.
    else if (a.merge === "auto" && !a.requires.includes("approved")) problems.push(`${where}.requires leaves out approved, and apply.merge: auto merges only an approved head; add approved or set ${where}.merge to manual`);
  }
}

/** A job name `own_jobs` takes: one every forge's YAML reads as a plain key. */
export const OWN_JOB_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** The problems with `own_jobs`: a map of job name to job, or the path of a YAML file in the repo that holds one. */
export function ownJobsProblems(v: unknown, where: string): string[] {
  if (typeof v === "string") {
    return v !== "" && !v.startsWith("/") && !v.split("/").includes("..") && /\.ya?ml$/.test(v)
      ? []
      : [`${where} must be a map of job name to job, or the path of a .yml file in the repo that holds one, such as .forgejo/own-jobs.yml`];
  }
  if (!isObject(v) || Object.keys(v).length === 0) return [`${where} must be a map of job name to job, or the path of a .yml file in the repo that holds one, such as .forgejo/own-jobs.yml`];
  const problems: string[] = [];
  for (const [name, job] of Object.entries(v)) {
    if (!OWN_JOB_NAME.test(name)) problems.push(`${where}: ${JSON.stringify(name)} is not a job name terragucci writes as it is; use letters, digits, "_" and "-"`);
    else if (!isObject(job) || Object.keys(job).length === 0) problems.push(`${where}.${name} must be a job: a map of its keys, in the forge's own syntax`);
  }
  return problems;
}

export const EPHEMERAL_KEYS = ["roots", "ttl", "sweep", "identity"];

function checkEphemeral(e: unknown, where: string, problems: string[], s: Record<string, unknown>): void {
  if (!isObject(e)) {
    problems.push(`${where} must be a map (settings: ${EPHEMERAL_KEYS.join(", ")})`);
    return;
  }
  for (const k of Object.keys(e)) if (!EPHEMERAL_KEYS.includes(k)) problems.push(`${where}.${k} is not a setting (settings: ${EPHEMERAL_KEYS.join(", ")})`);
  if (!Array.isArray(e.roots) || e.roots.length === 0 || !e.roots.every((g) => typeof g === "string" && g.trim() !== "" && !/[\s,;=']/.test(g))) {
    problems.push(`${where}.roots must be a list of root globs, such as ["envs/preview/*"]`);
  }
  if (e.ttl !== undefined && !(typeof e.ttl === "string" && ttlMs(e.ttl) !== undefined)) problems.push(`${where}.ttl must be a duration in minutes, hours or days, such as 30m, 24h or 3d`);
  if (e.sweep !== undefined && !(Number.isInteger(e.sweep) && (e.sweep as number) >= 5 && (e.sweep as number) <= 60)) problems.push(`${where}.sweep must be a whole number of minutes from 5 to 60`);
  if (e.identity !== undefined && !(EPHEMERAL_IDENTITIES as readonly unknown[]).includes(e.identity)) problems.push(`${where}.identity must be ${EPHEMERAL_IDENTITIES.join(" or ")}`);
  if (s.forge === "gitlab" && isObject(s.gitlab) && s.gitlab.token === "protected") problems.push(`${where}: ${EPHEMERAL_NOT_PROTECTED}`);
}

export const APPLY_KEYS = ["when", "approval", "merge", "merge_token_env", "merge_method", "requires", "resume", "branches", "point", "runtime"];

/** A decision point's name, as chant's points file declares it. */
export const POINT_NAME = /^[a-z][a-z0-9-]*$/;

/** A branch name `apply.branches` may name: what a forge's rule and the job's shell both take as it is. */
export const APPLY_BRANCH = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/;

/** A pull request label `labels` may name. GitLab hands a job its merge request's labels in one line, split by commas, so a label holds neither. */
export const PLAN_LABEL = /^[^\s,](?:[^\r\n,]*[^\s,])?$/;

/** Why `apply.branches` is refused with `apply.when: pull-request`. */
export const BRANCHES_NOT_PR_APPLY = "apply.when: pull-request applies an open pull request into the default branch, and a push applies nothing, so no branch could apply its roots; leave apply.branches unset";

function checkApplyBranches(b: unknown, where: string, problems: string[], when: unknown): void {
  if (!isObject(b) || Object.keys(b).length === 0) {
    problems.push(`${where} must map branch names to lists of root globs, such as release: ["envs/prod/*"]`);
    return;
  }
  if (when === "pull-request") problems.push(`${where}: ${BRANCHES_NOT_PR_APPLY}`);
  const seen = new Map<string, string>();
  for (const [branch, globs] of Object.entries(b)) {
    if (!APPLY_BRANCH.test(branch) || branch.split("/").some((part) => part === "" || part === "..") || branch.endsWith(".lock")) {
      problems.push(`${where}: ${JSON.stringify(branch)} is not a branch name terragucci takes; use letters, digits, ".", "_", "-" and "/"`);
      continue;
    }
    if (!Array.isArray(globs) || globs.length === 0 || !globs.every((g) => typeof g === "string" && g.trim() !== "" && !/[\s,;=']/.test(g))) {
      problems.push(`${where}.${branch} must be a list of root globs, such as ["envs/prod/*"]`);
      continue;
    }
    for (const g of globs as string[]) {
      const other = seen.get(g);
      if (other !== undefined) problems.push(`${where}: ${g} is under both ${other} and ${branch}; a root applies from one branch`);
      else seen.set(g, branch);
    }
  }
}

/** A role name, as `.chant/trust.json` names one under `roles`. */
export const TRUST_ROLE = /^[a-z][a-z0-9-]*$/;

/** Why `roles` and `not_author` need a mode that proves who approved. */
export const LEDGER_PROVES_NOBODY = "approval: ledger does not prove who wrote an approval, so it cannot tell a role or the author; set approval to sealed or pr-review";

/** A rule's or group's name (chant's `GateQuorumNode.name`). */
export const RULE_NAME = /^[a-z0-9_-]+$/;
/** chant's deepest nesting of `all` and `any` groups (its `QUORUM_MAX_DEPTH`). */
export const RULE_GROUP_DEPTH = 3;

function checkApprovalRules(v: unknown, where: string, problems: string[], mode: unknown, point: boolean): void {
  if (!Array.isArray(v) || v.length === 0) {
    problems.push(`${where} must be a list of rules, each with roots and count, roles or not_author, such as - roots: ["envs/prod/**"], or of all or any groups of them`);
    return;
  }
  if (point) problems.push(`${where} is set, and apply.point is too: a wave gate that asks a decision point takes its deciders and quorum from the point; drop one of them`);
  const proves = mode === "sealed" || mode === "pr-review";
  const names = new Set<string>();
  const nameProblem = (r: Record<string, unknown>, at: string): void => {
    if (r.name === undefined) return;
    if (!(typeof r.name === "string" && RULE_NAME.test(r.name))) problems.push(`${at}.name must be lowercase letters, digits, "-" and "_"`);
    else if (names.has(r.name)) problems.push(`${at}.name is ${r.name}, which another rule already names`);
    else names.add(r.name);
  };
  const check = (r: unknown, at: string, depth: number): void => {
    if (!isObject(r)) {
      problems.push(`${at} must be a map (keys: ${APPROVAL_RULE_KEYS.join(", ")}; or a group: ${APPROVAL_GROUP_KEYS.join(", ")})`);
      return;
    }
    if (r.all !== undefined || r.any !== undefined) {
      const kind = r.all !== undefined ? "all" : "any";
      nameProblem(r, at);
      for (const k of Object.keys(r)) if (!(APPROVAL_GROUP_KEYS as readonly string[]).includes(k)) problems.push(`${at}.${k} is not a key of an approval group (keys: ${APPROVAL_GROUP_KEYS.join(", ")})`);
      if (r.all !== undefined && r.any !== undefined) problems.push(`${at} names both all and any; a group is one of them`);
      const rules = r[kind];
      if (depth >= RULE_GROUP_DEPTH) problems.push(`${at} nests groups deeper than ${RULE_GROUP_DEPTH}`);
      else if (!Array.isArray(rules) || rules.length === 0) problems.push(`${at}.${kind} must be a list of rules or groups`);
      else rules.forEach((n, i) => check(n, `${at}.${kind}[${i}]`, depth + 1));
      return;
    }
    for (const k of Object.keys(r)) if (!(APPROVAL_RULE_KEYS as readonly string[]).includes(k)) problems.push(`${at}.${k} is not a key of an approval rule (keys: ${APPROVAL_RULE_KEYS.join(", ")})`);
    if (!Array.isArray(r.roots) || r.roots.length === 0 || !r.roots.every((g) => typeof g === "string" && g.trim() !== "" && !/[\s,;=']/.test(g))) {
      problems.push(`${at}.roots must be a list of root globs, such as ["envs/prod/**"]`);
    }
    if (r.count !== undefined && !(Number.isInteger(r.count) && (r.count as number) >= 1)) problems.push(`${at}.count must be a whole number of 1 or more: how many distinct people approve the wave`);
    if (r.roles !== undefined && !(Array.isArray(r.roles) && r.roles.length > 0 && r.roles.every((x) => typeof x === "string" && TRUST_ROLE.test(x)))) {
      problems.push(`${at}.roles must be a list of role names .chant/trust.json gives under roles, such as [platform]`);
    }
    if (r.not_author !== undefined && typeof r.not_author !== "boolean") problems.push(`${at}.not_author must be true or false`);
    if (r.proven !== undefined && typeof r.proven !== "boolean") problems.push(`${at}.proven must be true or false`);
    nameProblem(r, at);
    if (r.proven === true && !proves) problems.push(`${at}.proven: ${LEDGER_PROVES_NOBODY}`);
    // A rule leaves out the author unless it says otherwise, so only one that lets the author count can ask for nothing.
    if (r.count === undefined && r.roles === undefined && r.not_author === false && r.proven !== true) problems.push(`${at} asks for nothing more than one approval; give count or roles, or drop not_author: false`);
    if (!proves && (r.roles !== undefined || r.not_author === true)) problems.push(`${at}: ${LEDGER_PROVES_NOBODY}`);
  };
  v.forEach((r, i) => check(r, `${where}[${i}]`, 0));
}

/** Why an override's role needs `approval: sealed`. */
export const OVERRIDE_ROLE_NEEDS_SEALED = "an override names whoever wrote it, and only approval: sealed proves who that was, so a role cannot be checked; set approval to sealed, or name the people in who";

function checkOverride(o: unknown, where: string, problems: string[], mode: unknown): void {
  const flat = (x: unknown): boolean => typeof x === "string" && x.trim() !== "" && !/[\r\n]/.test(x);
  if (!Array.isArray(o) || o.length === 0 || !o.every((x) => flat(x) || isObject(x))) {
    problems.push(`${where} must be a list of the forge identities or signers who may override a denial, such as [github:alice], or of entries with roots and who or roles`);
    return;
  }
  o.forEach((e, i) => {
    if (!isObject(e)) return;
    const at = `${where}[${i}]`;
    for (const k of Object.keys(e)) if (!(OVERRIDE_ENTRY_KEYS as readonly string[]).includes(k)) problems.push(`${at}.${k} is not a key of an override entry (keys: ${OVERRIDE_ENTRY_KEYS.join(", ")})`);
    if (!Array.isArray(e.roots) || e.roots.length === 0 || !e.roots.every((g) => typeof g === "string" && g.trim() !== "" && !/[\s,;=']/.test(g))) problems.push(`${at}.roots must be a list of root globs, such as ["envs/dev/**"]`);
    if (e.who !== undefined && !(Array.isArray(e.who) && e.who.length > 0 && e.who.every(flat))) problems.push(`${at}.who must be a list of forge identities or signers, such as [github:alice]`);
    if (e.roles !== undefined && !(Array.isArray(e.roles) && e.roles.length > 0 && e.roles.every((r) => typeof r === "string" && TRUST_ROLE.test(r)))) problems.push(`${at}.roles must be a list of role names .chant/trust.json gives under roles, such as [platform]`);
    if (e.rules !== undefined && !(Array.isArray(e.rules) && e.rules.length > 0 && e.rules.every((r) => typeof r === "string" && /^\S+$/.test(r)))) problems.push(`${at}.rules must be a list of rule ids, such as [main.deny_untagged]`);
    if (e.who === undefined && e.roles === undefined) problems.push(`${at} names nobody; give who, roles or both`);
    if (e.roles !== undefined && mode !== "sealed") problems.push(`${at}.roles: ${OVERRIDE_ROLE_NEEDS_SEALED}`);
  });
}

/**
 * `engine: choudoufu` checks each plan with the choudoufu that plans the
 * roots: the job's binary, which `binary: choudoufu` names (a root pins no
 * choudoufu of its own). With any other binary, or none, terragucci cannot
 * tell which choudoufu release would check, so the config is refused
 * (terragucci#1590). `where` names the settings that hold `policy`.
 */
export function choudoufuEngineProblem(settings: { binary?: unknown; policy?: unknown }, where: string): string | undefined {
  const engine = isObject(settings.policy) ? settings.policy.engine : undefined;
  if (engine !== "choudoufu" || settings.binary === "choudoufu") return undefined;
  return `${where}.policy.engine is choudoufu, which checks each plan with the choudoufu that plans the roots, and ${settings.binary === undefined ? "binary is not set" : `binary is ${String(settings.binary)}`}, so terragucci cannot tell which choudoufu release would check; set binary: choudoufu, or another engine`;
}

function checkPolicy(p: unknown, where: string, problems: string[], mode?: unknown): void {
  if (!isObject(p)) {
    problems.push(`${where} must be a map (settings: ${POLICY_KEYS.join(", ")})`);
    return;
  }
  for (const k of Object.keys(p)) if (!POLICY_KEYS.includes(k)) problems.push(`${where}.${k} is not a setting (settings: ${POLICY_KEYS.join(", ")})`);
  if (p.override !== undefined) checkOverride(p.override, `${where}.override`, problems, mode);
  if (p.agents !== undefined && !(Array.isArray(p.agents) && p.agents.length > 0 && p.agents.every((a) => typeof a === "string" && /^\S+$/.test(a)))) {
    problems.push(`${where}.agents must be a list of forge app or bot identities, such as [my-agent[bot]]`);
  }
  oneOf(p.engine, POLICY_ENGINES, `${where}.engine`, problems);
  oneOf(p.input, POLICY_INPUTS, `${where}.input`, problems);
  if (p.outcomes !== undefined) {
    const o = p.outcomes;
    if (!Array.isArray(o) || o.length === 0 || !o.every((x) => (POLICY_OUTCOMES as readonly unknown[]).includes(x))) problems.push(`${where}.outcomes must be a list of ${POLICY_OUTCOMES.join(", ")}`);
    else if (new Set(o).size !== o.length) problems.push(`${where}.outcomes names an outcome twice`);
    else if (!o.includes("deny")) problems.push(`${where}.outcomes leaves out deny, and a deny rule always fails its root; list deny first, such as [deny, hold]`);
    else if (o.some((x) => x !== "deny") && p.engine !== "opa") problems.push(`${where}.outcomes names ${o.filter((x) => x !== "deny").join(" and ")}, which only engine: opa reads (${p.engine === "chant" || p.engine === "choudoufu" ? `${p.engine} reports denials and warnings alone` : "conftest reports deny, violation and warn rules alone"}); set engine to opa`);
  }
  // The plan engines read the bare plan, and chant reads no Rego package (terragucci#1578).
  if ((p.engine === "chant" || p.engine === "choudoufu") && p.input === "hcp") {
    problems.push(`${where}.input is hcp, the {plan, run} input of HCP Terraform's Rego, which only engines conftest and opa build; engine: ${p.engine} reads the bare plan, so leave input out or set it to plan`);
  }
  // Their verdict carries no enforcement level, so every denial is hard-mandatory and none can be overridden (terragucci#1583).
  if ((p.engine === "chant" || p.engine === "choudoufu") && p.override !== undefined) {
    problems.push(`${where}.override names who may override a denial, and engine: ${p.engine} reports no enforcement level, so terragucci reads every denial it gives as hard-mandatory and none can be overridden; leave override out`);
  }
  if (p.engine === "chant" && p.namespace !== undefined) {
    problems.push(`${where}.namespace names a Rego package, and engine: chant runs TypeScript plan policies, which have none; leave namespace out`);
  }
  if (p.path !== undefined && (typeof p.path !== "string" || p.path === "" || p.path.startsWith("/") || p.path.split("/").includes(".."))) {
    problems.push(`${where}.path must be a path inside the repo: the policy directory, such as policy, or with engine: chant a policy file or its directory, such as policy/main.ts`);
  } else if (typeof p.path === "string" && p.path.includes(":") && p.engine !== "chant") {
    problems.push(`${where}.path holds a colon, which ${typeof p.engine === "string" ? p.engine : "conftest"} reads as a prefix and not as part of the directory's name; rename it without one`);
  } else if (typeof p.path === "string") {
    // A file path (terragucci#1582): chant's policy files end in .ts, .mts, .js or .mjs.
    const rel = p.path.replace(/^\.\//, "").replace(/\/+$/, "");
    const file = /\.(m|c)?[jt]s$|\.rego$|\.hcl$/.test(rel.split("/").pop() ?? "");
    if (file && p.source !== undefined) problems.push(`${where}.path names a file, and with source it names the policy directory inside the shared repo; give that directory`);
    else if (file && p.engine === "chant" && !rel.includes("/")) problems.push(`${where}.path names a file at the repository root, and terragucci copies a policy file's directory with it, which would be the whole repository; put the policy in a directory, such as policy/${rel}`);
  }
  if (p.source !== undefined && !(typeof p.source === "string" && policySourceOf({ source: p.source }))) {
    problems.push(`${where}.source must be a git repo and a ref, git+https://<host>/<path>@<ref>, such as git+https://github.com/acme/policy.git@v1`);
  }
  if (p.namespace !== undefined && !(typeof p.namespace === "string" && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(p.namespace))) {
    problems.push(`${where}.namespace must be a Rego package name, such as terraform.plan`);
  }
}

function checkSources(v: unknown, where: string, problems: string[]): void {
  if (!isObject(v) || Object.keys(v).length === 0) {
    problems.push(`${where} must be a map with modules, providers or both, each a list of globs, such as modules: ["./**"], or a map of root glob to those lists`);
    return;
  }
  if (v.proxies !== undefined) checkSourceProxies(v.proxies, `${where}.proxies`, problems);
  const globs = Object.keys(v).filter((k) => !SOURCES_KEYS.includes(k));
  if (globs.length === 0) {
    checkSourceLists(v, where, problems);
    return;
  }
  // By root glob: modules and providers at the top would be a second, repo-wide list beside the entries.
  for (const k of ["modules", "providers"]) {
    if (v[k] !== undefined) problems.push(`${where}.${k} is beside root globs: put the list for every other root under default, and write a root directory called ${k} as a glob such as "${k}/"`);
  }
  for (const k of globs) {
    if (Array.isArray(v[k])) {
      problems.push(`${where}.${k} is not a setting (settings: ${SOURCES_KEYS.join(", ")}); a root glob maps to a map of modules and providers lists`);
      continue;
    }
    if (k.trim() === "" || /[\s,;'"]/.test(k)) problems.push(`${where}[${JSON.stringify(k)}] is not a root glob: no whitespace, commas, semicolons or quotes`);
    checkSourceEntry(v[k], k === "default" ? `${where}.default` : `${where}[${JSON.stringify(k)}]`, problems);
  }
  if (v.default === undefined) {
    problems.push(`${where}.default is missing: it holds the lists of a root no glob matches and of a root a pull request adds, so no root goes unchecked`);
  }
}

/** One by-root entry: a map of `modules` and `providers`, at least one. */
function checkSourceEntry(v: unknown, where: string, problems: string[]): void {
  if (!isObject(v) || Object.keys(v).length === 0) {
    problems.push(`${where} must be a map with modules, providers or both, each a list of globs`);
    return;
  }
  for (const k of Object.keys(v)) if (k !== "modules" && k !== "providers") problems.push(`${where}.${k} is not a setting (settings: modules, providers)`);
  checkSourceLists(v, where, problems);
}

function checkSourceLists(v: Record<string, unknown>, where: string, problems: string[]): void {
  for (const k of Object.keys(v)) if (!SOURCES_KEYS.includes(k)) problems.push(`${where}.${k} is not a setting (settings: ${SOURCES_KEYS.join(", ")})`);
  const glob = new RegExp(SOURCE_GLOB);
  for (const k of ["modules", "providers"]) {
    const list = v[k];
    if (list === undefined) continue;
    if (!(Array.isArray(list) && list.length > 0 && list.every((g) => typeof g === "string" && glob.test(g)))) {
      problems.push(`${where}.${k} must be a list of source globs, such as ${k === "modules" ? '["./**", "registry.example.com/acme/*/*"]' : '["hashicorp/*", "registry.example.com/acme/*"]'}`);
    }
  }
}

const HOST_NAME = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*(:\d+)?$/;

function checkSourceProxies(v: unknown, where: string, problems: string[]): void {
  if (!Array.isArray(v) || v.length === 0) return void problems.push(`${where} must be a list of proxies, each with artifactory: <host> or nexus: <https url>, and repo`);
  v.forEach((p, i) => {
    const at = `${where}[${i}]`;
    if (!isObject(p)) return void problems.push(`${at} must be a map with artifactory or nexus, and repo`);
    for (const k of Object.keys(p)) if (!SOURCE_PROXY_KEYS.includes(k)) problems.push(`${at}.${k} is not a setting; use ${SOURCE_PROXY_KEYS.join(", ")}`);
    if ((p.artifactory === undefined) === (p.nexus === undefined)) problems.push(`${at} names one proxy: set artifactory: <host> or nexus: <https url>`);
    if (p.artifactory !== undefined && (typeof p.artifactory !== "string" || !HOST_NAME.test(p.artifactory))) problems.push(`${at}.artifactory must be the Artifactory host sources name, such as acme.jfrog.io`);
    if (p.nexus !== undefined && (typeof p.nexus !== "string" || !/^https?:\/\/[^/\s]+\/?$/.test(p.nexus))) problems.push(`${at}.nexus must be the Nexus base URL with no path, such as https://nexus.example.com`);
    if (typeof p.repo !== "string" || !/^[A-Za-z0-9._-]+$/.test(p.repo)) problems.push(`${at}.repo must be the repository's key or name`);
    if (p.upstream !== undefined && (typeof p.upstream !== "string" || !HOST_NAME.test(p.upstream))) problems.push(`${at}.upstream must be the registry host the proxy stands for, such as registry.terraform.io`);
    if (p.host !== undefined && (p.nexus === undefined || typeof p.host !== "string" || !HOST_NAME.test(p.host))) problems.push(`${at}.host is the label of a Nexus CLI host block; it needs nexus and must be a host name`);
  });
}

/**
 * `policy.source` and `policy.path` as chant's `ci.policy.source`
 * (`@intentius/chant/policy-source`, chant#4613), which fetches it. terragucci
 * writes the source as `git+<scheme>://<host>/<path>@<ref>`, with https, http
 * (a forge on a private network) or file (a repo on the job's disk); the ref
 * is what follows the last `@` after the host, so a user name in the URL
 * (`git+https://ci@host/...`) stays in the URL. chant's settings check decides
 * whether the repo and the ref are valid. Undefined when `policy.source` is
 * unset or not that shape.
 */
export function policySourceOf(policy: { source?: string; path?: string }): GatePolicySource | undefined {
  const source = policy.source ?? "";
  const m = /^git\+(https?|file):\/\//.exec(source);
  if (!m) return undefined;
  const rest = source.slice(4);
  const hostEnd = rest.indexOf("/", m[1]!.length + 3);
  const at = rest.lastIndexOf("@");
  if (hostEnd < 0 || at <= hostEnd + 1) return undefined;
  const repoRef = { repo: rest.slice(0, at), ref: rest.slice(at + 1) };
  try {
    assertGatePolicySource("policy.source", repoRef);
  } catch {
    return undefined;
  }
  return { ...repoRef, path: (policy.path ?? "policy").replace(/^\.\//, "").replace(/\/+$/, "") };
}

export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** `agent.wave-refused`: a map of AGENT_WAVE_REFUSED_KEYS, each optional. */
function checkWaveRefusedAgent(c: unknown, where: string, problems: string[]): void {
  if (!isObject(c)) {
    problems.push(`${where} must be a map (settings: ${AGENT_WAVE_REFUSED_KEYS.join(", ")})`);
    return;
  }
  for (const k of Object.keys(c)) if (!(AGENT_WAVE_REFUSED_KEYS as readonly string[]).includes(k)) problems.push(`${where}.${k} is not a setting (settings: ${AGENT_WAVE_REFUSED_KEYS.join(", ")})`);
  if (c.command !== undefined && (typeof c.command !== "string" || c.command.trim() === "" || /[\r\n]/.test(c.command))) problems.push(`${where}.command must be one command line that reads the prompt on stdin`);
  if (c.key_secret !== undefined && !(typeof c.key_secret === "string" && SECRET_NAME.test(c.key_secret))) problems.push(`${where}.key_secret must name the secret holding the model's API key, such as ANTHROPIC_API_KEY`);
  for (const k of ["timeout", "max_runs"] as const) if (c[k] !== undefined && !(Number.isInteger(c[k]) && (c[k] as number) >= 1)) problems.push(`${where}.${k} must be a whole number of 1 or more`);
  if (c.max_cost_usd !== undefined && !(typeof c.max_cost_usd === "number" && Number.isFinite(c.max_cost_usd) && c.max_cost_usd > 0)) problems.push(`${where}.max_cost_usd must be a number of US dollars above 0`);
}

/** `agent.comment`: true, false, or a map of AGENT_COMMENT_KEYS. Its token is `agent.token_env`, read as a secret of that name. `agent.alert`, `agent.apply-failed`, `agent.verify-failed` and `agent.schedule` add keys (AGENT_FACTS_KEYS, AGENT_SCHEDULE_KEYS). */
function checkAgentComment(c: unknown, tokenEnv: unknown, where: string, problems: string[], kind: "comment" | "alert" | "apply-failed" | "verify-failed" | "schedule" = "comment"): void {
  const keys: readonly string[] = kind === "schedule" ? AGENT_SCHEDULE_KEYS : kind === "comment" ? AGENT_COMMENT_KEYS : AGENT_FACTS_KEYS;
  if (typeof c === "boolean") {
    if (kind === "schedule") {
      problems.push(`${where} must be a map with cron and task (settings: ${keys.join(", ")})`);
      return;
    }
    if (!c) return;
  } else if (!isObject(c)) {
    problems.push(`${where} must be ${kind === "schedule" ? "a map with cron and task" : "true, false or a map"} (settings: ${keys.join(", ")})`);
    return;
  } else {
    for (const k of Object.keys(c)) {
      if (!keys.includes(k)) problems.push(`${where}.${k} is not a setting (settings: ${keys.join(", ")})`);
    }
    if (c.command !== undefined && (typeof c.command !== "string" || c.command.trim() === "" || /[\r\n]/.test(c.command))) {
      problems.push(`${where}.command must be one command line, such as claude -p --max-turns "$TG_AGENT_MAX_TURNS"`);
    }
    if (c.key_secret !== undefined && !(typeof c.key_secret === "string" && SECRET_NAME.test(c.key_secret))) {
      problems.push(`${where}.key_secret must name the secret holding the model's API key, such as ANTHROPIC_API_KEY`);
    }
    for (const k of ["max_turns", "timeout"] as const) {
      if (c[k] !== undefined && !(Number.isInteger(c[k]) && (c[k] as number) >= 1)) problems.push(`${where}.${k} must be a whole number of 1 or more`);
    }
    if (c.max_cost_usd !== undefined && !(typeof c.max_cost_usd === "number" && Number.isFinite(c.max_cost_usd) && c.max_cost_usd > 0)) problems.push(`${where}.max_cost_usd must be a number of US dollars above 0`);
    if (kind !== "comment") {
      if (c.window !== undefined && !(Number.isInteger(c.window) && (c.window as number) >= 1 && (c.window as number) <= 1440)) problems.push(`${where}.window must be a whole number of minutes from 1 to 1440`);
    }
    if (kind === "alert" || kind === "apply-failed" || kind === "verify-failed") {
      if (c.relay_key_secret !== undefined && !(typeof c.relay_key_secret === "string" && SECRET_NAME.test(c.relay_key_secret))) problems.push(`${where}.relay_key_secret must name the secret holding the relay key, such as CHANT_RELAY_KEY`);
      else if (typeof c.relay_key_secret === "string" && c.relay_key_secret === (c.key_secret ?? "ANTHROPIC_API_KEY")) problems.push(`${where}.relay_key_secret must not be the model's key (${c.relay_key_secret}): the model never holds the relay key`);
    }
    if (kind === "schedule") {
      if (!(typeof c.cron === "string" && c.cron.trim().split(/\s+/).length === 5)) problems.push(`${where}.cron must be a five-field cron, such as 0 7 * * 1`);
      if (!(typeof c.task === "string" && c.task.trim() !== "" && c.task.length <= AGENT_TASK_MAX)) problems.push(`${where}.task must say what the agent does on each run, in at most ${AGENT_TASK_MAX} characters`);
    }
  }
  if (typeof tokenEnv === "string" && tokenEnv !== "" && !SECRET_NAME.test(tokenEnv)) {
    problems.push(`${where} reads agent.token_env as a secret name, so token_env must be one, such as AGENT_FORGE_TOKEN`);
  }
}

/** `review`: a map of REVIEW_KEYS. */
function checkReview(r: unknown, where: string, problems: string[]): void {
  if (!isObject(r)) {
    problems.push(`${where} must be a map (settings: ${REVIEW_KEYS.join(", ")})`);
    return;
  }
  for (const k of Object.keys(r)) {
    if (!(REVIEW_KEYS as readonly string[]).includes(k)) problems.push(`${where}.${k} is not a setting (settings: ${REVIEW_KEYS.join(", ")})`);
  }
  if (r.agent !== undefined && typeof r.agent !== "boolean") problems.push(`${where}.agent must be true or false`);
  if (r.command !== undefined && (typeof r.command !== "string" || r.command.trim() === "" || /[\r\n]/.test(r.command))) {
    problems.push(`${where}.command must be one command line that reads the prompt on stdin and prints the review, such as claude -p`);
  }
  if (r.key_secret !== undefined && !(typeof r.key_secret === "string" && SECRET_NAME.test(r.key_secret))) {
    problems.push(`${where}.key_secret must name the secret holding the model's API key, such as ANTHROPIC_API_KEY`);
  }
  if (r.instructions !== undefined) {
    const p = typeof r.instructions === "string" ? r.instructions.replace(/^\.\//, "") : "";
    if (!p || p.startsWith("/") || p.split("/").some((x) => x === ".." || x === "") || !/^[A-Za-z0-9_.\/-]+$/.test(p)) {
      problems.push(`${where}.instructions must be a file path inside the repository, such as .chant/review.md`);
    }
  }
  if (r.timeout !== undefined && !(Number.isInteger(r.timeout) && (r.timeout as number) >= 1)) problems.push(`${where}.timeout must be a whole number of 1 or more`);
  if (r.agent === undefined && Object.keys(r).length > 0) problems.push(`${where}.agent is missing, so no review runs; set ${where}.agent: true`);
}

export const DECIDE_KEYS = ["backend", "url", "model", "token_env", "thresholds"];

function checkDecide(d: unknown, where: string, problems: string[]): void {
  if (!isObject(d)) {
    problems.push(`${where} must be a map (settings: ${DECIDE_KEYS.join(", ")})`);
    return;
  }
  for (const k of Object.keys(d)) {
    if (!DECIDE_KEYS.includes(k)) problems.push(`${where}.${k} is not a setting (settings: ${DECIDE_KEYS.join(", ")})`);
  }
  if (d.backend === undefined) problems.push(`${where}.backend is missing; use one of ${DECIDE_BACKENDS.join(", ")}`);
  else oneOf(d.backend, DECIDE_BACKENDS, `${where}.backend`, problems);
  for (const k of ["url", "model", "token_env"] as const) {
    if (d[k] !== undefined && (typeof d[k] !== "string" || d[k] === "")) problems.push(`${where}.${k} must be a string`);
  }
  if (typeof d.url === "string" && !/^https?:\/\/[^/\s]+/.test(d.url)) problems.push(`${where}.url must be an http or https URL, such as http://localhost:8790`);
  if (d.url === undefined && d.backend !== "jev" && d.backend !== undefined) problems.push(`${where}.url is missing; name the service's base URL`);
  if (d.model === undefined && d.backend !== "laya" && d.backend !== undefined) {
    problems.push(`${where}.model is missing; pin the model version the ${String(d.backend)} service answers as`);
  }
  if (typeof d.model === "string" && /(^|[-_.])(latest|preview)$/.test(d.model)) {
    problems.push(`${where}.model is ${d.model}, an alias that moves when a new version ships; pin a versioned id, such as jev-1.13.0`);
  }
  if (d.backend === "jev" && d.token_env === undefined) problems.push(`${where}.token_env is missing; name the variable holding the Jev API key`);
  if (typeof d.token_env === "string" && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(d.token_env)) problems.push(`${where}.token_env must name an environment variable`);
  if (d.thresholds !== undefined) {
    if (!isObject(d.thresholds)) problems.push(`${where}.thresholds must map question types (${QUESTION_TYPES.join(", ")}) to a probability`);
    else {
      for (const [k, v] of Object.entries(d.thresholds)) {
        if (!(QUESTION_TYPES as readonly string[]).includes(k)) problems.push(`${where}.thresholds.${k} is not a question type (types: ${QUESTION_TYPES.join(", ")})`);
        else if (typeof v !== "number" || !(v > 0 && v <= 1)) problems.push(`${where}.thresholds.${k} must be a probability above 0 and at most 1`);
      }
    }
  }
}

export const DURATION = /^(\d+(ms|s|m|h|d|w|y))+$/;

function checkDashboards(d: unknown, where: string, problems: string[]): void {
  if (typeof d === "boolean") return;
  if (!isObject(d)) {
    problems.push(`${where} must be true, false or a map (settings: ${DASHBOARD_KEYS.join(", ")})`);
    return;
  }
  for (const k of Object.keys(d)) {
    if (!(DASHBOARD_KEYS as readonly string[]).includes(k)) problems.push(`${where}.${k} is not a setting (settings: ${DASHBOARD_KEYS.join(", ")})`);
  }
  for (const k of DASHBOARD_KEYS) {
    const v = d[k];
    if (v === undefined) continue;
    if (typeof v !== "string" || v === "") problems.push(`${where}.${k} must be a string`);
    else if (/[\r\n]/.test(v)) problems.push(`${where}.${k} must be one line`);
    else if ((DASHBOARD_DURATION_KEYS as readonly string[]).includes(k) && !DURATION.test(v)) problems.push(`${where}.${k} is ${JSON.stringify(v)}; use a duration such as 4h or 1d`);
  }
  if (typeof d.dir === "string" && (d.dir.startsWith("/") || d.dir.split("/").includes(".."))) problems.push(`${where}.dir must be a path inside the repo`);
}

export const ATMOS_KEYS = ["version"];
/** Why a config with both an atmos and a terragrunt block is refused. */
export const ATMOS_NOT_TERRAGRUNT = "terragucci runs an Atmos repo or a Terragrunt repo, not both; keep the block of the one this repo is";

function checkAtmos(a: unknown, where: string, problems: string[]): void {
  if (!isObject(a)) {
    problems.push(`${where} must be a map (settings: ${ATMOS_KEYS.join(", ")})`);
    return;
  }
  for (const k of Object.keys(a)) {
    if (!ATMOS_KEYS.includes(k)) problems.push(`${where}.${k} is not a setting (settings: ${ATMOS_KEYS.join(", ")})`);
  }
  if (a.version !== undefined && (typeof a.version !== "string" || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(a.version))) {
    problems.push(`${where}.version must be a release version such as 1.230.1`);
  }
}

function checkTerragrunt(t: unknown, where: string, problems: string[]): void {
  if (!isObject(t)) {
    problems.push(`${where} must be a map (settings: ${TERRAGRUNT_KEYS.join(", ")})`);
    return;
  }
  for (const k of Object.keys(t)) {
    if (!TERRAGRUNT_KEYS.includes(k)) problems.push(`${where}.${k} is not a setting (settings: ${TERRAGRUNT_KEYS.join(", ")})`);
  }
  if (t.version !== undefined) {
    const m = typeof t.version === "string" ? /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.]+)?$/.exec(t.version) : null;
    if (!m) problems.push(`${where}.version must be a release version such as 1.1.6`);
    else if (Number(m[1]) < 1 || (Number(m[1]) === 1 && Number(m[2]) < 1)) {
      problems.push(`${where}.version is ${t.version}; terragucci needs Terragrunt 1.1 or later`);
    }
  }
  stringList(t.exclude, `${where}.exclude`, problems);
  if (t.parallelism !== undefined && !(Number.isInteger(t.parallelism) && (t.parallelism as number) >= 1)) {
    problems.push(`${where}.parallelism must be a whole number of 1 or more`);
  }
  oneOf(t.dependents, DEPENDENTS, `${where}.dependents`, problems);
  if (t.credentials !== undefined) {
    if (!isObject(t.credentials)) {
      problems.push(`${where}.credentials must map unit path globs to a plan role and an apply role`);
      return;
    }
    for (const [glob, pair] of Object.entries(t.credentials)) {
      const at = `${where}.credentials["${glob}"]`;
      if (!isObject(pair)) {
        problems.push(`${at} must be a map with plan and apply`);
        continue;
      }
      for (const k of Object.keys(pair)) {
        if (k !== "plan" && k !== "apply") problems.push(`${at}.${k} is not a setting (settings: plan, apply)`);
      }
      for (const k of ["plan", "apply"] as const) {
        if (typeof pair[k] !== "string" || pair[k] === "") problems.push(`${at}.${k} must name a role`);
      }
      if (typeof pair.plan === "string" && pair.plan === pair.apply) {
        problems.push(`${at} uses one role for plan and apply; plan runs pull-request code, so give it a read-only role of its own`);
      }
    }
  }
}

/**
 * Why `apply.when: pull-request` refuses an apply identity with no plan
 * identity beside it, a line per cloud. Each wave's plan job runs the pull
 * request's code before anyone approved it, so it never takes the apply one.
 */
export function beforeMergePlanProblems(oidc: unknown): string[] {
  if (!isObject(oidc)) return [];
  const set = (v: unknown): boolean => typeof v === "string" && v !== "";
  const pairs: Array<[cloud: string, plan: unknown, apply: unknown]> = [
    ["aws", oidc.plan_role, oidc.apply_role],
    ["gcp", isObject(oidc.gcp) ? oidc.gcp.plan_service_account : undefined, isObject(oidc.gcp) ? oidc.gcp.apply_service_account : undefined],
    ["azure", isObject(oidc.azure) ? oidc.azure.plan_client_id : undefined, isObject(oidc.azure) ? oidc.azure.apply_client_id : undefined],
  ];
  return pairs
    .filter(([, plan, apply]) => set(apply) && !set(plan))
    .map(([cloud]) => `an apply before merge plans with the plan identity, and identity.plan.${cloud} names none; set identity.plan.${cloud} to a read-only identity (the apply identity serves an approved plan)`);
}

/** Whether `oidc` holds `apply_trust` and no identity. */
export const trustAlone = (o: object): boolean => Object.keys(o).length === 1 && "apply_trust" in o;

/** The GCP Workload Identity Federation provider's resource name. */
export const WIF_PROVIDER = /^projects\/[0-9]+\/locations\/global\/workloadIdentityPools\/[^/\s]+\/providers\/[^/\s]+$/;

/**
 * `credentialed`: `terragrunt.credentials` or an environment names the roles, so `oidc` may hold what goes beside them alone.
 * `starts`: a secret of `apply.runtime` starts the machine that applies, so `apply_trust` may stand alone.
 */
function checkOidc(o: unknown, where: string, problems: string[], credentialed = false, starts = false): void {
  if (!isObject(o)) {
    problems.push(`${where} must be a map with plan_role and apply_role (AWS), gcp, azure, or several`);
    return;
  }
  for (const k of Object.keys(o)) {
    if (!OIDC_KEYS.includes(k)) problems.push(`${where}.${k} is not a setting (settings: ${OIDC_KEYS.join(", ")})`);
  }
  const pairSet = o.plan_role !== undefined || o.apply_role !== undefined;
  const aws = pairSet || o.audience !== undefined || o.roles !== undefined;
  if (!aws && o.gcp === undefined && o.azure === undefined && !credentialed && !(starts && trustAlone(o))) problems.push(`${where} must set plan_role and apply_role (AWS), gcp, azure, or several`);
  if (o.roles !== undefined) checkRoles(o.roles, `${where}.roles`, problems);
  if (isObject(o.audience)) {
    for (const [k, v] of Object.entries(o.audience)) {
      if (!(AUDIENCE_STAGES as readonly string[]).includes(k)) problems.push(`${where}.audience.${k} is not a stage (stages: ${AUDIENCE_STAGES.join(", ")})`);
      else if (typeof v !== "string" || v === "") problems.push(`${where}.audience.${k} must be a non-empty audience`);
    }
  } else if (o.audience !== undefined && typeof o.audience !== "string") problems.push(`${where}.audience must be a string, or a map of stage (${AUDIENCE_STAGES.join(", ")}) to audience`);
  // With roles, a pair is optional: the roots no glob matches take it, and config check names any root left with no role.
  if (aws && (pairSet || o.roles === undefined)) {
    for (const k of ["plan_role", "apply_role"] as const) {
      if (typeof o[k] !== "string" || o[k] === "") problems.push(`${where}.${k} must name a role, one for plan and one for apply`);
    }
    if (typeof o.plan_role === "string" && o.plan_role === o.apply_role) {
      problems.push(`${where}.plan_role and apply_role are the same role; plan runs pull-request code, so give it a read-only role of its own`);
    }
  }
  const pair = (cloud: string, c: unknown, keys: string[], stages: [string, string], what: string, optional: string[] = []): Record<string, unknown> | undefined => {
    if (!isObject(c)) {
      problems.push(`${where}.${cloud} must be a map with ${keys.join(", ")}`);
      return undefined;
    }
    const all = [...keys, ...optional, "roles"];
    if (c.roles !== undefined) checkRoles(c.roles, `${where}.${cloud}.roles`, problems, what);
    for (const k of Object.keys(c)) if (!all.includes(k)) problems.push(`${where}.${cloud}.${k} is not a setting (settings: ${all.join(", ")})`);
    for (const k of optional) if (c[k] !== undefined && (typeof c[k] !== "string" || c[k] === "")) problems.push(`${where}.${cloud}.${k} must be a non-empty string`);
    for (const k of keys) if (typeof c[k] !== "string" || c[k] === "") problems.push(`${where}.${cloud}.${k} must be set`);
    if (typeof c[stages[0]] === "string" && c[stages[0]] !== "" && c[stages[0]] === c[stages[1]]) {
      problems.push(`${where}.${cloud}.${stages[0]} and ${stages[1]} are the same ${what}; plan runs pull-request code, so give it a read-only ${what} of its own`);
    }
    return c;
  };
  if (o.gcp !== undefined) {
    const g = pair("gcp", o.gcp, ["workload_identity_provider", "plan_service_account", "apply_service_account"], ["plan_service_account", "apply_service_account"], "service account", ["token_url"]);
    if (g && typeof g.token_url === "string" && g.token_url !== "" && !/^https:\/\/[^\s/]+\/\S*$/.test(g.token_url)) problems.push(`${where}.gcp.token_url must be an https URL, such as https://sts.googleapis.com/v1/token`);
    if (g && typeof g.workload_identity_provider === "string" && g.workload_identity_provider !== "" && !WIF_PROVIDER.test(g.workload_identity_provider)) {
      problems.push(`${where}.gcp.workload_identity_provider must be the provider's resource name, projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>`);
    }
    for (const k of ["plan_service_account", "apply_service_account"]) {
      if (g && typeof g[k] === "string" && g[k] !== "" && !/^[^@\s]+@[^@\s]+$/.test(g[k] as string)) problems.push(`${where}.gcp.${k} must be a service account's email`);
    }
    for (const [glob, p] of g && isObject(g.roles) ? Object.entries(g.roles) : []) {
      for (const k of ["plan", "apply"]) {
        const v = isObject(p) ? p[k] : undefined;
        if (typeof v === "string" && v !== "" && !/^[^@\s]+@[^@\s]+$/.test(v)) problems.push(`${where}.gcp.roles["${glob}"].${k} must be a service account's email`);
      }
    }
  }
  if (o.azure !== undefined) pair("azure", o.azure, ["tenant_id", "subscription_id", "plan_client_id", "apply_client_id"], ["plan_client_id", "apply_client_id"], "client", ["audience"]);
  if (o.apply_trust !== undefined && o.apply_trust !== APPLY_TRUST_CONFIRMED) problems.push(`${where}.apply_trust must be ${APPLY_TRUST_CONFIRMED}, set once the clouds hold the trust terragucci config identities prints`);
  if (o.ephemeral !== undefined) checkEphemeralIdentities(o, `${where}.ephemeral`, problems);
}

/** `oidc.ephemeral`: an identity per cloud `oidc` configures, none of them one a plan or an apply takes. */
function checkEphemeralIdentities(o: Record<string, unknown>, where: string, problems: string[]): void {
  const e = o.ephemeral;
  if (!isObject(e) || Object.keys(e).length === 0) {
    problems.push(`${where} must map a cloud (${EPHEMERAL_CLOUDS.join(", ")}) to the identity a pull request's copy applies with there`);
    return;
  }
  for (const [cloud, id] of Object.entries(e)) {
    if (!(EPHEMERAL_CLOUDS as readonly string[]).includes(cloud)) {
      problems.push(`${where}.${cloud} is not a cloud (clouds: ${EPHEMERAL_CLOUDS.join(", ")})`);
      continue;
    }
    if (typeof id !== "string" || id === "") {
      problems.push(`${where}.${cloud} must name an identity`);
      continue;
    }
    if (cloud === "gcp" && !/^[^@\s]+@[^@\s]+$/.test(id)) problems.push(`${where}.gcp must be a service account's email`);
    if (cloud !== "aws" && !isObject(o[cloud])) problems.push(`${where}.${cloud} needs ${where.replace(/\.ephemeral$/, "")}.${cloud}`);
    const own = cloud === "aws" ? o : isObject(o[cloud]) ? (o[cloud] as Record<string, unknown>) : {};
    const [plan, apply] = cloud === "aws" ? ["plan_role", "apply_role"] : cloud === "gcp" ? ["plan_service_account", "apply_service_account"] : ["plan_client_id", "apply_client_id"];
    const taken = [own[plan!], own[apply!], ...(isObject(own.roles) ? Object.values(own.roles).flatMap((p) => (isObject(p) ? [p.plan, p.apply] : [])) : [])];
    if (taken.includes(id)) problems.push(`${where}.${cloud} is an identity the plan or the apply takes; a copy runs a pull request's code, so give it one of its own`);
  }
}

/** `oidc.roles`, `oidc.gcp.roles`, `oidc.azure.roles`: a plan and an apply identity per root glob, the two different. */
function checkRoles(r: unknown, where: string, problems: string[], what = "role"): void {
  if (!isObject(r) || Object.keys(r).length === 0) {
    problems.push(`${where} must map root globs to a plan and an apply ${what}, such as "envs/prod/**": { plan: <${what}>, apply: <${what}> }`);
    return;
  }
  for (const [glob, pair] of Object.entries(r)) {
    const at = `${where}["${glob}"]`;
    if (!isObject(pair)) {
      problems.push(`${at} must be a map with plan and apply`);
      continue;
    }
    for (const k of Object.keys(pair)) if (k !== "plan" && k !== "apply") problems.push(`${at}.${k} is not a setting (settings: plan, apply)`);
    for (const k of ["plan", "apply"] as const) if (typeof pair[k] !== "string" || pair[k] === "") problems.push(`${at}.${k} must name a ${what}`);
    if (typeof pair.plan === "string" && pair.plan !== "" && pair.plan === pair.apply) problems.push(`${at}: plan and apply are the same ${what}; plan runs pull-request code, so give it a read-only ${what} of its own`);
  }
}

/** The apply group of the roots in no environment, or that no glob gives an identity (./cloud-identity.ts). */
export const DEFAULT_GROUP = "default";
/** Names an apply group cannot take: the rest group's, and chant's own job names (decide, share-<i>). */
export const reservedGroupName = (name: string): boolean => name === DEFAULT_GROUP || name === "decide" || /^share-\d+$/.test(name);
/** A release component's name, as init writes it into terragucci.component.ts. */
export const COMPONENT_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** The per-environment keys config check accepts, as its problems list them. */
const ENVIRONMENT_ACCEPTED: readonly string[] = ENVIRONMENT_KEYS;
/** Why an environment's `runner.plan` is refused: a plan job plans the roots of every environment. */
export const ENVIRONMENT_PLAN_RUNNER = "a plan job plans the roots of every environment, so an environment's runner is its apply jobs' alone; set runner: { apply: <runner> }, and runner.plan at the top level";
/** A forge environment's name, as GitHub and GitLab both take it. */
export const FORGE_ENVIRONMENT_NAME = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;
/** Why an environment cannot take a name the apply jobs use for their own. */
export const ENVIRONMENT_RESERVED = "names the apply jobs use for their own (default holds the roots in no environment; decide and share-<n> are a wave's own jobs)";
/** Why `environments` refuses `apply.when: pull-request`: a comment's one job applies every environment's roots. */
export const ENVIRONMENTS_PR_APPLY = "with environments each environment's roots apply in jobs of their own, with their own identities, and apply.when: pull-request applies every wave in the one job a comment starts; set apply.when to merge, or to release with promotion";
/** Why `environments` refuses `apply.resume` on GitHub and Forgejo: the resume job applies every wave in one job. */
export const ENVIRONMENTS_RESUME = "with environments each environment's roots apply in jobs of their own, and on GitHub and Forgejo the resume job applies every wave in one job; leave apply.resume unset and re-run the waiting wave's job once it is approved";
/** Why `environments` refuses `ephemeral`: a pull request's copies apply in one job with the apply identities. */
export const ENVIRONMENTS_EPHEMERAL = "with environments each environment's roots apply in jobs of their own, and an ephemeral copy applies in the pull request's one job; leave ephemeral unset";
/** Why an environment's `forge_environment` is refused on Forgejo. */
export const FORGE_ENVIRONMENT_NOT_FORGEJO = "Forgejo Actions has no deployment environments, so a job cannot run in one; leave forge_environment out of each environment";

const isGlob = (g: unknown): boolean => typeof g === "string" && g.trim() !== "" && !/[\s,;=']/.test(g);

/**
 * `environments`: a map of environment name to its roots and the keys that
 * vary for them. A control repo's defaults and projects may each hold part
 * of one, so what a whole environment needs (its roots, the project's
 * `oidc.gcp`) is environmentNeeds', on a repo's own file and on a control
 * repo's merged project.
 */
function checkEnvironments(v: unknown, where: string, problems: string[], s: Record<string, unknown>): void {
  if (!isObject(v) || Object.keys(v).length === 0) {
    problems.push(`${where} must map environment names to their roots and settings, such as prod: { roots: ["envs/prod/**"], gate: always }`);
    return;
  }
  const globOwner = new Map<string, string>();
  const oidc = isObject(s.oidc) ? s.oidc : undefined;
  for (const [name, e] of Object.entries(v)) {
    const at = `${where}.${name}`;
    if (!ENVIRONMENT_NAME.test(name)) problems.push(`${where}: ${JSON.stringify(name)} is not an environment name; use lower-case letters, digits, "-" and "_"`);
    else if (reservedGroupName(name)) problems.push(`${where}: ${name} is one of the ${ENVIRONMENT_RESERVED}; name the environment another way`);
    if (!isObject(e)) {
      problems.push(`${at} must be a map (settings: ${ENVIRONMENT_ACCEPTED.join(", ")})`);
      continue;
    }
    for (const k of Object.keys(e)) {
      if (!(ENVIRONMENT_KEYS as readonly string[]).includes(k)) problems.push(`${at}.${k} is not a per-environment setting (settings: ${ENVIRONMENT_ACCEPTED.join(", ")})`);
    }
    if (e.runner !== undefined) {
      // A runner for the environment's apply jobs: one runner, or { apply: <runner> }.
      if (isObject(e.runner) && !("group" in e.runner)) {
        for (const k of Object.keys(e.runner)) {
          if (k === "plan") problems.push(`${at}.runner.plan: ${ENVIRONMENT_PLAN_RUNNER}`);
          else if (k !== "apply") problems.push(`${at}.runner.${k} is not a setting (settings: apply)`);
        }
        if (isObject(e.runner.apply) && "require" in e.runner.apply) problems.push(`${at}.runner.apply.require: runner.apply.require at the top level covers every environment's apply jobs; set it there`);
        else if (e.runner.apply === undefined) problems.push(`${at}.runner must name the apply jobs' runner, such as { apply: [self-hosted, ${name}] }`);
        else problems.push(...runnerProblems(e.runner.apply, `${at}.runner.apply`, s.forge));
      } else problems.push(...runnerProblems(e.runner, `${at}.runner`, s.forge));
    }
    if (e.forge_environment !== undefined) {
      if (typeof e.forge_environment !== "string" || !FORGE_ENVIRONMENT_NAME.test(e.forge_environment)) problems.push(`${at}.forge_environment must be a forge environment's name: letters, digits, "_", ".", "/" and "-"`);
      else if (s.forge === "forgejo") problems.push(`${at}.forge_environment: ${FORGE_ENVIRONMENT_NOT_FORGEJO}`);
    }
    // A missing roots is environmentNeeds': required once the environment is whole.
    if (e.roots !== undefined && (!Array.isArray(e.roots) || e.roots.length === 0 || !e.roots.every(isGlob))) {
      problems.push(`${at}.roots must be a list of root globs, such as ["envs/${name}/**"]`);
    } else if (Array.isArray(e.roots)) {
      for (const g of e.roots as string[]) {
        const other = globOwner.get(g);
        if (other !== undefined && other !== name) problems.push(`${where}: ${g} is a root glob of both ${other} and ${name}; a root belongs to one environment`);
        else globOwner.set(g, name);
      }
    }
    if (e.targets !== undefined) {
      if (!isObject(e.targets) || Object.keys(e.targets).length === 0 || !Object.values(e.targets).every((r) => typeof r === "string" && r.trim() !== "" && !r.startsWith("/") && !r.split("/").includes(".."))) {
        problems.push(`${at}.targets must map a component of a release to its root here, such as { network: envs/${name}/net }`);
      } else for (const c of Object.keys(e.targets)) if (!COMPONENT_NAME.test(c)) problems.push(`${at}.targets: ${JSON.stringify(c)} is not a component name; use lower-case letters, digits and "-"`);
    }
    if (e.gate !== undefined && normalizeGate(e.gate) === undefined) problems.push(`${at}.gate is ${JSON.stringify(e.gate)}; use one of ${GATES.join(", ")}`);
    if (e.parallelism !== undefined && !(Number.isInteger(e.parallelism) && (e.parallelism as number) >= 1)) problems.push(`${at}.parallelism must be a whole number of 1 or more`);
    if (e.oidc !== undefined) checkEnvironmentOidc(e.oidc, `${at}.oidc`, problems);
    // One place for each root's identities: an environment's, or a glob-keyed setting's, never both for the same glob.
    if (isObject(e.oidc) && Array.isArray(e.roots)) {
      const eo = e.oidc;
      const keyed: [string, unknown, unknown][] = [
        ["oidc.roles", eo.plan_role, oidc?.roles],
        ["oidc.gcp.roles", eo.gcp, isObject(oidc?.gcp) ? oidc.gcp.roles : undefined],
        ["oidc.azure.roles", eo.azure, isObject(oidc?.azure) ? oidc.azure.roles : undefined],
      ];
      for (const [key, mine, roles] of keyed) {
        if (mine === undefined || !isObject(roles)) continue;
        for (const g of e.roots) if (typeof g === "string" && g in roles) problems.push(`${at}.oidc: ${g} has identities in both ${at}.oidc and ${key}; set them in one place`);
      }
    }
  }
}

function checkEnvironmentOidc(o: unknown, where: string, problems: string[]): void {
  if (!isObject(o) || Object.keys(o).length === 0) {
    problems.push(`${where} must set plan_role and apply_role (AWS), gcp, azure, or several`);
    return;
  }
  for (const k of Object.keys(o)) {
    if (!(ENVIRONMENT_OIDC_KEYS as readonly string[]).includes(k)) problems.push(`${where}.${k} is not a setting (settings: ${ENVIRONMENT_OIDC_KEYS.join(", ")})`);
  }
  if (o.audience !== undefined && (typeof o.audience !== "string" || o.audience.trim() === "")) problems.push(`${where}.audience must be the audience of the environment's apply jobs' AWS token, such as sts.amazonaws.com/prod`);
  if (o.plan_role !== undefined || o.apply_role !== undefined) {
    for (const k of ["plan_role", "apply_role"] as const) if (typeof o[k] !== "string" || o[k] === "") problems.push(`${where}.${k} must name a role, one for plan and one for apply`);
    if (typeof o.plan_role === "string" && o.plan_role !== "" && o.plan_role === o.apply_role) problems.push(`${where}.plan_role and apply_role are the same role; plan runs pull-request code, so give it a read-only role of its own`);
  }
  const pair = (cloud: "gcp" | "azure", keys: [string, string], what: string, shape?: RegExp): void => {
    const c = o[cloud];
    if (c === undefined) return;
    if (!isObject(c)) return void problems.push(`${where}.${cloud} must be a map with ${keys.join(" and ")}`);
    for (const k of Object.keys(c)) if (!keys.includes(k)) problems.push(`${where}.${cloud}.${k} is not a setting (settings: ${keys.join(", ")})`);
    for (const k of keys) {
      if (typeof c[k] !== "string" || c[k] === "") problems.push(`${where}.${cloud}.${k} must be set`);
      else if (shape && !shape.test(c[k] as string)) problems.push(`${where}.${cloud}.${k} must be a service account's email`);
    }
    if (typeof c[keys[0]] === "string" && c[keys[0]] !== "" && c[keys[0]] === c[keys[1]]) problems.push(`${where}.${cloud}.${keys[0]} and ${keys[1]} are the same ${what}; plan runs pull-request code, so give it a read-only ${what} of its own`);
  };
  pair("gcp", ["plan_service_account", "apply_service_account"], "service account", /^[^@\s]+@[^@\s]+$/);
  pair("azure", ["plan_client_id", "apply_client_id"], "client");
}

/**
 * What a whole set of environments needs from the settings around it: a
 * root glob in each, and the project's `oidc.gcp` or `oidc.azure` for an
 * environment that names a GCP or Azure pair, since the provider, the tenant
 * and the token come from there. A repo's own file is checked whole in
 * checkSettings; a control repo's project once its defaults are merged in.
 */
export function environmentNeeds(s: ProjectSettings, where: string): string[] {
  const out: string[] = [];
  // Each environment's roots apply in jobs of their own (./cloud-identity.ts): what applies every wave in one job is refused beside them.
  if (s.environments && isObject(s.environments) && Object.keys(s.environments).length > 0) {
    if (s.apply?.when === "pull-request") out.push(`${where}.apply.when: ${ENVIRONMENTS_PR_APPLY}`);
    if (s.apply?.resume !== undefined && s.forge !== undefined && s.forge !== "gitlab") out.push(`${where}.apply.resume: ${ENVIRONMENTS_RESUME}`);
    if (s.ephemeral !== undefined) out.push(`${where}.ephemeral: ${ENVIRONMENTS_EPHEMERAL}`);
  }
  for (const [name, e] of Object.entries(s.environments ?? {})) {
    if (!isObject(e)) continue;
    const at = `${where}.environments.${name}`;
    if (e.roots === undefined) out.push(`${at}.roots is missing; name the environment's roots by glob, such as ["envs/${name}/**"]`);
    if (isObject(e.oidc) && e.oidc.gcp !== undefined && !isObject(s.oidc?.gcp)) out.push(`${at}.oidc.gcp needs oidc.gcp: the workload identity provider and the token come from there`);
    if (isObject(e.oidc) && e.oidc.azure !== undefined && !isObject(s.oidc?.azure)) out.push(`${at}.oidc.azure needs oidc.azure: the tenant, the subscription and the token come from there`);
  }
  return out;
}

/** Why `promotion` is refused beside Terragrunt or Atmos: a release deploys roots that chant.config.ts names, and those shapes have none. */
export const PROMOTION_PLAIN_ROOTS = "a release moves plain roots, each a terraform.roots entry of chant.config.ts, and Terragrunt units and Atmos instances are not";

/** Why `apply.when: release` is refused with no `promotion`. */
export const RELEASE_NEEDS_PROMOTION = "release needs promotion, the environments a release moves through in order; list them under promotion, or set apply.when to merge";

/** `promote`: one key, `approval`, with one of its three values. */
function checkPromote(v: unknown, where: string, problems: string[]): void {
  if (!isObject(v)) return void problems.push(`${where} must be a map (settings: approval)`);
  for (const k of Object.keys(v)) if (k !== "approval") problems.push(`${where}.${k} is not a setting (settings: approval)`);
  oneOf(v.approval, PROMOTE_APPROVALS, `${where}.approval`, problems);
}

/** Something only the waves of a merge do: the setting or file, the work they do for it, and what moves the repo to releases. */
export interface MergeOnly {
  at: string;
  why: string;
  move: string;
}

/**
 * The settings a release cannot carry, whose work the merge's waves do. Beside
 * `apply.when: release` they are refused; with `promotion` and no
 * `apply.when` they keep the repo on merge (./delivery.ts, which adds what
 * the repo's files and roots say).
 */
export function mergeOnlySettings(s: ProjectSettings): MergeOnly[] {
  const out: MergeOnly[] = [];
  const no = (key: string, why: string): void => void out.push({ at: `config.${key}`, why, move: `drop ${key}` });
  if (s.apply?.branches && Object.keys(s.apply.branches).length > 0) no("apply.branches", "a push to a named branch applies its roots");
  if (s.apply?.resume !== undefined) no("apply.resume", "the resume job applies a waiting wave of a merge");
  if (s.apply?.approval !== undefined) no("apply.approval", "it says which waves of a merge one approval covers, and promote.approval says it for a release");
  if ((s.waves?.jobs ?? 1) > 1) no("waves.jobs", "a wide wave of a merge applies in several jobs");
  if (s.control !== undefined) no("control", "the control repo is told once the waves of a merge applied");
  if (s.agent?.["apply-failed"]) no("agent.apply-failed", "the agent reads the failed applies the waves of a merge record");
  if (s.runtime === "prow") no("runtime", "Prow's jobs apply the waves of a merge");
  return out;
}

/** `promotion`'s own shape: a list of environment names, each once. Whether each is an environment is promotionNeeds'. */
function checkPromotion(v: unknown, where: string, problems: string[], s: Record<string, unknown>): void {
  if (!Array.isArray(v) || v.length < 2 || !v.every((n) => typeof n === "string" && ENVIRONMENT_NAME.test(n))) {
    problems.push(`${where} must list two or more environment names in the order a release moves through them, such as [dev, staging, prod]`);
    return;
  }
  const seen = new Set<string>();
  for (const n of v as string[]) {
    if (seen.has(n)) problems.push(`${where} lists ${n} twice; a release reaches each environment once`);
    seen.add(n);
  }
  if (s.terragrunt !== undefined || s.atmos !== undefined) problems.push(`${where}: ${PROMOTION_PLAIN_ROOTS}`);
}

/** What `promotion` and `apply.when: release` need once the settings are whole: a release has a promotion order, and each name in it is a key of `environments`. */
export function promotionNeeds(s: ProjectSettings, where: string): string[] {
  if (!Array.isArray(s.promotion)) return isObject(s.apply) && s.apply.when === "release" ? [`${where}.apply.when: ${RELEASE_NEEDS_PROMOTION}`] : [];
  const names = isObject(s.environments) ? Object.keys(s.environments) : [];
  if (names.length === 0) return [`${where}.promotion needs environments: each name it lists is an environment with its own roots`];
  return s.promotion.filter((n) => typeof n === "string" && !names.includes(n)).map((n) => `${where}.promotion lists ${n}, which is not one of environments (${names.join(", ")})`);
}

/** The top-level keys whose values chant checks: the stage keys of its vocabulary page. */
const STAGE_TOP_KEYS = ["promotion", "risk", "replan_dependents", "config_sets", "release", "promote", "recheck", "approval_rules"];

/**
 * The problems chant finds with the stage keys (./pipeline.ts maps them onto
 * `.chant/pipeline.ts`): `productConfigProblems` for each key's words, and,
 * with `promotion`, chant's own check of the declaration they make, folded
 * with one placeholder wave per stage since the roots are not known here.
 * terragucci checks none of these values itself.
 */
export function stageKeyProblems(s: Record<string, unknown>): string[] {
  const envs = isObject(s.environments) ? s.environments : {};
  const stageEnvs = Object.fromEntries(
    Object.entries(envs).flatMap(([name, e]) => {
      if (!isObject(e)) return [];
      // Every environment, its stage keys or none: chant checks promotion's names against environments.
      const keys = (ENVIRONMENT_STAGE_KEYS as readonly string[]).filter((k) => e[k] !== undefined);
      return [[name, Object.fromEntries(keys.map((k) => [k, e[k]]))]];
    }),
  );
  const top = Object.fromEntries(STAGE_TOP_KEYS.filter((k) => s[k] !== undefined).map((k) => [k, s[k]]));
  if (Object.keys(stageEnvs).length === 0 && Object.keys(top).length === 0) return [];
  const words = productConfigProblems({ ...top, ...(Object.keys(stageEnvs).length ? { environments: stageEnvs } : {}) }, { product: "terragucci" });
  const out = words.filter((p) => p.level === "error").map((p) => `config.${p.path} ${p.message}`);
  if (Array.isArray(s.promotion) && s.promotion.every((n) => typeof n === "string")) {
    const promotion = s.promotion as string[];
    try {
      pipelineFromConfig({
        name: "tf-apply",
        promotion,
        environments: stageEnvs as Record<string, PipelineEnvironmentConfig>,
        waves: Object.fromEntries(promotion.map((n) => [n, [{ name: "wave-1", runs: [{ target: n }] }]])),
      });
    } catch (e) {
      out.push(`config.promotion: the pipeline it makes does not check in chant (${(e as Error).message})`);
    }
  }
  return out;
}

/** Why the agents that a job's fact or schedule starts are refused on GitLab. */
export const notOnGitlab = (key: string): string => `runs on GitHub and Forgejo; leave agent.${key} unset on GitLab`;
/** Why `apply.merge: auto` on Forgejo is refused with no token of its own. */
export const AUTO_MERGE_NEEDS_TOKEN = "auto on Forgejo needs apply.merge_token_env: Forgejo refuses a merge made with the job's own token, so name the secret holding the token of a user who may push to the default branch";

/** What a repo's settings cannot ask of its forge, read once the settings are whole. */
function forgeNeeds(s: ProjectSettings, where: string): string[] {
  const out: string[] = [];
  if (s.forge === "gitlab" && isObject(s.agent)) {
    const agent = s.agent as Record<string, unknown>;
    for (const key of ["drift", "alert", "apply-failed", "verify-failed", "schedule"]) if (agent[key] !== undefined && agent[key] !== false) out.push(`${where}.agent.${key} ${notOnGitlab(key)}`);
  }
  if (s.forge === "forgejo" && s.apply?.when === "pull-request" && s.apply.merge === "auto" && !s.apply.merge_token_env) out.push(`${where}.apply.merge: ${AUTO_MERGE_NEEDS_TOKEN}`);
  return out;
}

/** The problems with one repo's whole settings, as its own config file has them or a control repo's project resolves to. */
export function wholeSettingsProblems(s: ProjectSettings, where = "config"): string[] {
  const problems: string[] = [];
  checkSettings(s, "config", problems);
  return where === "config" ? problems : problems.map((p) => (p.startsWith("config") ? `${where}${p.slice("config".length)}` : p));
}

/** Check a parsed config and return it typed, or throw with every problem listed. */
export function validateConfig(given: unknown, where: string): TerragucciConfig {
  const problems: string[] = [];
  if (given === undefined || given === null) return {};
  if (!isObject(given)) {
    const got = Array.isArray(given) ? "a list" : `a ${typeof given}`;
    throw new ConfigError(`${where}: the config must be a mapping of setting names to values (key: value at the top level), and this file holds ${got}`);
  }
  // chant's vocabulary keys: a key set beside its earlier spelling is refused, and each key moves onto the spelling the checks below read.
  const { config: raw, warnings, pairs } = readVocabulary(given);
  if (pairs.length) throw new ConfigError(`${where} has ${pairs.length} problem(s):\n  ${pairs.join("\n  ")}`, pairs);
  const { defaults, projects, ...rest } = raw;
  if (projects !== undefined) {
    if (!isObject(projects)) problems.push(`${where}: projects must map <host>/<path> to settings`);
    else {
      for (const [key, s] of Object.entries(projects)) {
        try {
          parseProjectKey(key);
        } catch (e) {
          problems.push(`${where}: ${(e as Error).message}`);
        }
        checkSettings(s ?? {}, `projects["${key}"]`, problems);
        if (isObject(s) && s.rollouts) problems.push(`projects["${key}"].rollouts: ${ROLLOUTS_SINGLE_REPO}`);
      }
    }
    if (Object.keys(rest).length) {
      problems.push(`${where}: a control repo keeps shared settings under defaults; move ${Object.keys(rest).join(", ")} there`);
    }
  } else {
    checkSettings(rest, "config", problems);
  }
  if (defaults !== undefined) checkSettings(defaults, "defaults", problems);
  if (isObject(defaults) && defaults.rollouts) problems.push(`defaults.rollouts: ${ROLLOUTS_SINGLE_REPO}`);
  if (isObject(defaults) && defaults.url !== undefined) {
    problems.push(`${where}: defaults.url would clone one repo for every project; set url on each project that needs one`);
  }
  if (defaults !== undefined && projects === undefined) problems.push(`${where}: defaults only makes sense with projects`);
  if (problems.length) throw new ConfigError(`${where} has ${problems.length} problem(s):\n  ${problems.join("\n  ")}`, problems);
  // JSON's view: an undefined property is the same as an absent one.
  const out = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;
  // An older gate name becomes the policy it names here, so every later comparison sees one value.
  const settings = [out, out.defaults, ...(isObject(out.projects) ? Object.values(out.projects) : [])];
  for (const s of settings) {
    if (isObject(s) && s.gate !== undefined) s.gate = normalizeGate(s.gate);
    if (isObject(s) && isObject(s.environments)) for (const e of Object.values(s.environments)) if (isObject(e) && e.gate !== undefined) e.gate = normalizeGate(e.gate);
  }
  const config = out as TerragucciConfig;
  vocabularyNotes.set(config, warnings);
  return config;
}

/** The warnings chant's vocabulary check had for a validated config's earlier spellings, each naming the key. */
const vocabularyNotes = new WeakMap<object, string[]>();
export function configWarnings(config: TerragucciConfig): string[] {
  return vocabularyNotes.get(config) ?? [];
}

// ── loading ──────────────────────────────────────────────────────────────────

export type ConfigMode = "fold" | "run" | "check";

function projectFiles(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const abs = join(dir, name);
      if (statSync(abs).isDirectory()) continue;
      if (name.endsWith(".ts") && !name.endsWith(".d.ts") && !name.endsWith(".test.ts")) {
        files.set(relative(root, abs).split("\\").join("/"), readFileSync(abs, "utf-8"));
      }
    }
  };
  walk(root);
  return files;
}

/** The TypeScript folder ships separately; only a `.ts` config needs it. */
export const TSAD_INSTALL = "npm i -D @intentius/tsad-reference";

async function foldConfig(path: string): Promise<unknown> {
  let tsad: typeof import("@intentius/tsad-reference");
  try {
    tsad = await import("@intentius/tsad-reference");
  } catch {
    throw new ConfigError(`${path} is TypeScript, which needs the TypeScript folder: ${TSAD_INSTALL}`);
  }
  const { foldProject, EMPTY_HOST } = tsad;
  const root = dirname(resolve(path));
  const key = relative(root, resolve(path)).split("\\").join("/");
  const verdict = foldProject(projectFiles(root), { ...EMPTY_HOST, profile: "data-host" }).verdicts.get(key);
  if (!verdict) throw new ConfigError(`${path}: not found`);
  if (verdict.kind === "run") throw new ConfigError(`${path} is not data (${verdict.rule}): ${verdict.reason}`);
  const exports = Object.fromEntries(verdict.exports);
  if (!("default" in exports)) throw new ConfigError(`${path} must export the config as \`export default\``);
  return exports.default;
}

async function runConfig(path: string): Promise<unknown> {
  const mod = (await import(pathToFileURL(resolve(path)).href)) as Record<string, unknown>;
  if (!("default" in mod)) throw new ConfigError(`${path} must export the config as \`export default\``);
  return mod.default;
}

const canonical = (v: unknown): string => {
  const sort = (x: unknown): unknown =>
    x === null || typeof x !== "object"
      ? x
      : Array.isArray(x)
        ? x.map(sort)
        : Object.fromEntries(Object.keys(x as object).sort().map((k) => [k, sort((x as Record<string, unknown>)[k])]));
  return JSON.stringify(sort(JSON.parse(JSON.stringify(v ?? {}))));
};

/** Load and validate a config file. A `.ts` file is folded unless `mode` says otherwise. */
export async function loadConfig(path: string, mode: ConfigMode = "fold"): Promise<TerragucciConfig> {
  if (!existsSync(path)) throw new ConfigError(`${path} does not exist`);
  if (path.endsWith(".ts")) {
    if (mode === "run") {
      const ran = await runConfig(path);
      noteRootConfig(dirname(resolve(path)), ran);
      return validateConfig(ran, path);
    }
    const folded = await foldConfig(path);
    noteRootConfig(dirname(resolve(path)), folded);
    if (mode === "check") {
      const ran = await runConfig(path);
      if (canonical(folded) !== canonical(ran)) {
        throw new ConfigError(`${path}: folding and running the config disagree, so it is not data`);
      }
    }
    return validateConfig(folded, path);
  }
  const text = readFileSync(path, "utf-8");
  let raw: unknown;
  try {
    raw = path.endsWith(".json") ? JSON.parse(text) : text.trim() === "" ? {} : parseYAMLDocument(text);
  } catch (e) {
    throw new ConfigError(`${path}: ${(e as Error).message}`);
  }
  return validateConfig(raw, path);
}

// ── projects ─────────────────────────────────────────────────────────────────

export interface ProjectKey {
  key: string;
  host: string;
  /** Everything after the host: owner/name, or a GitLab group path and name. */
  path: string;
  owner: string;
  name: string;
}

/** Split `<host>/<path>`. The host is the first segment; the path needs an owner and a name. */
export function parseProjectKey(key: string): ProjectKey {
  const clean = key.replace(/^https?:\/\//, "").replace(/\.git$/, "").replace(/\/+$/, "");
  const parts = clean.split("/");
  if (parts.length < 3 || parts.some((p) => p === "")) {
    throw new ConfigError(`project key "${key}" must be <host>/<owner>/<name>, such as github.com/acme/infra`);
  }
  const [host, ...rest] = parts;
  return { key, host, path: rest.join("/"), owner: rest.slice(0, -1).join("/"), name: rest[rest.length - 1] };
}

/** The forge a host belongs to, when the host says so. */
export function forgeFromHost(host: string): ForgeName | undefined {
  const h = host.toLowerCase().replace(/:\d+$/, "");
  if (h === "github.com" || h.startsWith("github.")) return "github";
  if (h === "gitlab.com" || h.startsWith("gitlab.") || h.includes(".gitlab.")) return "gitlab";
  if (h === "codeberg.org" || h.startsWith("forgejo.") || h.startsWith("gitea.") || h.includes("forgejo")) return "forgejo";
  return undefined;
}

/** One repo's settings: built-in defaults, then the file's own keys. */
export function resolveRepo(config: TerragucciConfig): ResolvedSettings {
  if (config.projects) {
    throw new ConfigError("this config lists projects, so it belongs to a control repo; run terragucci control reconcile instead");
  }
  return merge(BUILT_IN, config);
}

/** A control repo's project: built-in defaults, then `defaults`, then the project's own keys. */
export function resolveProject(config: TerragucciConfig, key: string): ResolvedSettings {
  const project = config.projects?.[key];
  if (project === undefined) throw new ConfigError(`no project "${key}" in the config`);
  const out = merge(merge(BUILT_IN, config.defaults ?? {}), project ?? {});
  // Each environment is whole once the defaults' part and the project's are merged: its roots, and no glob in two environments.
  const needs: string[] = [];
  if (out.environments) {
    checkEnvironments(out.environments, `projects["${key}"].environments`, needs, out as unknown as Record<string, unknown>);
    needs.push(...environmentNeeds(out, `projects["${key}"]`));
  }
  needs.push(...promotionNeeds(out, `projects["${key}"]`));
  needs.push(...applyRuntimeNeeds(out, `projects["${key}"]`));
  const choudoufu = choudoufuEngineProblem(out, `projects["${key}"]`);
  if (choudoufu) needs.push(choudoufu);
  if (needs.length) throw new ConfigError(`projects["${key}"] has ${needs.length} problem(s) once the defaults are merged in:\n  ${needs.join("\n  ")}`, needs);
  return out;
}

/** `environments` merged per environment name: an environment both name takes `over`'s keys over `base`'s. */
export function mergeEnvironments(base: Record<string, EnvironmentSettings> | undefined, over: Record<string, EnvironmentSettings> | undefined): Record<string, EnvironmentSettings> | undefined {
  if (!base || !over) return over ?? base;
  const out: Record<string, EnvironmentSettings> = { ...base };
  for (const [name, e] of Object.entries(over)) out[name] = { ...base[name], ...e } as EnvironmentSettings;
  return out;
}

function merge(base: ResolvedSettings, over: ProjectSettings): ResolvedSettings {
  const { defaults: _d, projects: _p, ...settings } = over as TerragucciConfig;
  const out: ResolvedSettings = { ...base, ...settings, gate: normalizeGate(settings.gate) ?? base.gate, env: { ...base.env, ...(settings.env ?? {}) } };
  if (settings.oidc) out.oidc = { ...base.oidc, ...settings.oidc };
  if (base.terragrunt || settings.terragrunt) out.terragrunt = { ...base.terragrunt, ...settings.terragrunt };
  if (base.respond || settings.respond) out.respond = { ...base.respond, ...settings.respond };
  if (base.policy || settings.policy) out.policy = { ...base.policy, ...settings.policy };
  if (base.waves || settings.waves) out.waves = { ...base.waves, ...settings.waves };
  if (base.apply || settings.apply) out.apply = { ...base.apply, ...settings.apply };
  if (base.generate || settings.generate) out.generate = combineGenerate(base.generate, settings.generate);
  if (base.environments || settings.environments) out.environments = mergeEnvironments(base.environments, settings.environments);
  return out;
}
