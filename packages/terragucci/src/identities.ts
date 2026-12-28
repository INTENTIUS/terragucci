/**
 * `terragucci config identities`: per environment and stage, the roots, the
 * runner, the forge environment, the cloud identities, and the exact OIDC
 * subject, claims and audience each forge's job presents, with the trust each
 * cloud needs to accept that job and no other. The provider's data sources
 * (terraform-provider-terragucci) run this command and pass its values
 * through, so the provider, the docs and the pipeline read one computation.
 *
 * Each environment of `environments:` is one entry, and the roots in no
 * environment are one more, `default`, when there are any. Each entry has a
 * stage per kind of job:
 *
 *   plan    the pull request's plan job: the plan identities
 *   replan  the re-plan a comment or a dispatch starts on GitHub and Forgejo, from
 *           the default branch's workflow: the plan identities. Null on GitLab,
 *           whose re-plan is the plan job again.
 *   decide  each wave's deciding job on the default branch, when the waves
 *           apply in a job per group (./cloud-identity.ts) or on a runtime, and each
 *           wave's plan job with `apply.when: pull-request`: the plan
 *           identities, on the plan audience. Null when a wave applies in one job.
 *   confirm with `apply.when: pull-request`, the job the push after a merge
 *           runs on the default branch: the plan identities, on the apply
 *           audience (loginSpec in ./render.ts). Null otherwise; environments refuse
 *           that setting, so only `default` has it.
 *   apply   the default branch's apply jobs: the apply identities, in the
 *           environment's forge environment on GitHub and GitLab, on its
 *           runner and with its audience when it sets them
 *   drift   the scheduled drift job, on the default branch: the plan
 *           identities. Null when `drift` is off.
 *   ephemeral-plan   the plan of a pull request's copy: the plan identities.
 *           Null without `ephemeral`, and with `ephemeral.identity: apply`.
 *   ephemeral        the jobs that apply and destroy the copy:
 *           `oidc.ephemeral`'s identities, else the apply identities
 *   ephemeral-sweep  Forgejo's scheduled destroy, whose token has the default
 *           branch's subject: as `ephemeral`. Null on the other forges, where
 *           the token `ephemeral` names covers it.
 *
 * An apply job's token is told from a plan job's by chant's rule
 * (./cloud-login.ts): the deployment environment `terragucci-apply` on
 * GitHub, or the environment's own, and an audience of its own on GitLab and
 * Forgejo. The tokens and the trust are chant's
 * (`@intentius/chant/product/trust-policy`), and `trust` holds what each
 * cloud must have, an entry per identity, for every job here.
 *
 * A role has one trust policy: each stage's AWS policy (and GCP condition)
 * accepts every job of the entry that takes the same identity, listed in
 * `trusts`, so the plan role's names the plan, deciding, confirm and drift jobs.
 *
 * Subjects, by forge:
 *
 *   GitHub   https://docs.github.com/en/actions/reference/security/oidc
 *            ("Example subject claims"):
 *              repo:ORG/REPO:pull_request
 *              repo:ORG/REPO:environment:ENVIRONMENT-NAME
 *              repo:ORG/REPO:ref:refs/heads/BRANCH-NAME
 *            issuer https://token.actions.githubusercontent.com
 *            (https://<host>/_services/token on GitHub Enterprise Server).
 *   GitLab   https://docs.gitlab.com/ci/secrets/id_token_authentication/:
 *            sub "defaults to project_path:{group}/{project}:ref_type:{type}:ref:{branch_name}";
 *            in a merge request pipeline project_path and ref are the source
 *            project's and branch's, so the plan job's subject is a pattern
 *            over every branch. `environment`, `environment_protected` and
 *            `ref_protected` are claims of their own, sent as the strings
 *            "true" and "false"; iss is the instance's URL.
 *   Forgejo  sub repo:<owner>-<owner id>/<repo>-<repo id>:ref:refs/heads/<branch>,
 *            and :pull_request for a pull request: Forgejo 16 names a repo
 *            by its owner's and its own numeric ids (claim oidc/forgejo).
 *            iss is <origin>/api/actions. Forgejo has no deployment
 *            environments, so no claim tells environments apart.
 */
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { opWaveKeptMachines, opWaveMachines, type OpWaveKeptMachines } from "@intentius/chant/cli/handlers/wave-host";
import type { OpWavesSpec } from "@intentius/chant/op";
import { shareCount } from "./apply";
import { stageRunSpec } from "@intentius/chant/pipeline";
import { applyRuntimeOf, profileFor, runtimeCovers, runtimeIdentity, runtimeProfile, startNames, waveOnRuntime, waveRuntime, type ApplyRuntimeSettings, type RuntimeMachine } from "./apply-runtime";
import { atmosInstances, describeStacks } from "./atmos";
import { CHANT_CONFIG, chantConfigObject } from "./chant-config";
import { WAVES_SPEC } from "./chant-waves";
import { globMatch, findRoots } from "./detect";
import { committedPipeline } from "./pipeline";
import { remoteRepository } from "./remote";
import { settingsForRoot, withEnvironmentRoles, type RootSettings } from "./environments";
import { applyWhenOf, ephemeralIdentity, ConfigError, COST_KEY_SECRET, FORGES, forgeFromHost, loadConfig, parseProjectKey, resolveProject, resolveRepo, type EnvironmentSettings, type ForgeName, type OidcSettings, type ProjectSettings, type RolePair, type RunnerSettings, type RunnerSpec } from "./config";
import { runnerOf } from "./render";
import { applyAudiences, appliedLogin, AZURE_AUDIENCE, ephemeralOidc, gcpAudience, jobEnvironment, stageAudience, startEnvironment } from "./cloud-login";
import { awsTrustPolicy, contractTrust, federatedCredential, gcpCondition, issuerOf, jobToken, type ContractTrust, type JobEvent, type TrustToken } from "@intentius/chant/product/trust-policy";
import { applyGroups, cloudDeclaration, environmentApplyRunner, rootIdentity, rootRoles } from "./cloud-identity";
import type { CloudLoginSpec } from "@intentius/chant/ci-login";
import { CLOUDS, type Cloud, type CloudIdentityDeclaration } from "@intentius/chant/ci-identity";
import {
  describeForgeCheck as chantDescribeForgeCheck,
  forgeCheck as chantForgeCheck,
  pipelineContract,
  readOnly,
  readRepository,
  type CheckRow,
  type ForgeCheckContract,
  type ForgeCheckJob,
  type ForgeCheckResult as ChantForgeCheckResult,
} from "@intentius/chant/forge-check";
import type { ForgeTarget as ChantForgeTarget } from "@intentius/chant/pr-forge";
import { APPLY_TRUST_SETTING, applyTrustValue } from "./apply-trust";
import { productWords } from "./ci-words";
import { DEFAULT_TOKEN_ENV, targetAt, type Fetch } from "./forge";
import { agentCommentInput } from "./agent-comment";
import { COMMIT_TOKEN } from "./render-commit";
import { reviewInput } from "./review-agent";
import { detectShape } from "./shape";
import { detectTerragrunt, walkUnits } from "./terragrunt";

/** The contract's name and version, in `results.schema`. It changes only when a field is removed or changes meaning. */
export const IDENTITIES_SCHEMA = "terragucci.identities/v1";

export const IDENTITY_STAGES = ["plan", "replan", "decide", "confirm", "apply", "drift", "ephemeral-plan", "ephemeral", "ephemeral-sweep"] as const;
export type IdentityStage = (typeof IDENTITY_STAGES)[number];
export { CLOUDS, type Cloud };

/** The name of the entry for the roots in no environment. */
export const DEFAULT_ENTRY = "default";

export interface Runner {
  labels: string[];
  /** A GitHub runner group, or null. */
  group: string | null;
}

/** What the forge's OIDC token says about the job. */
export interface Token {
  issuer: string;
  /** The `sub` claim. With `subject_pattern`, a pattern where `*` stands for any text. */
  subject: string;
  subject_pattern: boolean;
  /** Claims besides `sub` and `aud` that the job's token carries and a trust can check: GitLab's environment claims and GitHub's `ref` on a job in a forge environment. */
  claims: Record<string, string>;
  /** Parts of `subject` this command could not know, written as `<name>` (Forgejo's numeric ids without --owner-id and --repo-id, a repository it found no name for). */
  placeholders: string[];
}

export interface AwsIdentity {
  /** The role the stage's jobs take for the entry's roots; null when only `oidc.roles` names roles. */
  role: string | null;
  /** Roots whose role is not `role`, from `oidc.roles`. */
  root_roles: Record<string, string>;
  audience: string;
  /** The stages whose jobs take the same role, and which `assume_role_policy` accepts. */
  trusts: IdentityStage[];
  /** The role's trust policy, as a JSON string, for `aws_iam_role.assume_role_policy`: a statement per job in `trusts`. */
  assume_role_policy: string;
}

export interface GcpIdentity {
  service_account: string;
  root_service_accounts: Record<string, string>;
  workload_identity_provider: string;
  audience: string;
  /** The stages whose jobs take the same service account, and which `attribute_condition` accepts. */
  trusts: IdentityStage[];
  /** A CEL condition for the provider's `attribute_condition` that holds for the jobs of `trusts` alone. */
  attribute_condition: string;
}

export interface AzureIdentity {
  client_id: string;
  root_client_ids: Record<string, string>;
  tenant_id: string;
  /** A federated identity credential's issuer, subject and audiences. `subject` is null when the job's subject is a pattern; `claims_matching_expression` then holds it. */
  issuer: string;
  subject: string | null;
  audiences: string[];
  claims_matching_expression: string | null;
}

/**
 * Under `runtime: prow`, the identity of a stage's pod: its Kubernetes
 * service account on the trusted cluster, which the cluster binds to a cloud
 * identity, in place of a forge's OIDC token. Null on runtime: forge.
 */
export interface PodIdentity {
  cluster: string;
  /** `prow.namespace`, or null when the Prow installation's pod namespace applies. */
  namespace: string | null;
  service_account: string;
  /** The subject of the service account's tokens, which an EKS IRSA or AKS federated credential trust names: system:serviceaccount:<namespace>:<name>. */
  subject: string;
  /** The member GKE Workload Identity binds to the Google service account with roles/iam.workloadIdentityUser: serviceAccount:<project>.svc.id.goog[<namespace>/<name>]. */
  gke_member: string;
  /** The stages whose pods take the same service account. */
  trusts: IdentityStage[];
}

export interface StageIdentities {
  runner: Runner | null;
  /** The forge environment the jobs run in: an environment's own on GitHub and GitLab, else on GitHub `terragucci-apply` for an apply job with a cloud identity and `terragucci-review` for an ephemeral one. On GitHub and GitLab a job that starts a machine (`apply.runtime`) runs in `terragucci-apply` too, and a GitLab promote's in `<environment>-apply`. Null for every other job, and on Forgejo. */
  forge_environment: string | null;
  token: Token;
  aws: AwsIdentity | null;
  gcp: GcpIdentity | null;
  azure: AzureIdentity | null;
  pod: PodIdentity | null;
  /**
   * Under `apply.runtime`, on the apply stage alone: the machines the wave's
   * applying jobs start. `token` is then the first machine's, and the trust
   * fields accept every machine's. On `aws` a build presents no token: `token`
   * is the forge job's, and `aws` is the role that starts a build
   * (`apply.runtime.role`), or null.
   */
  runtime?: StageRuntime;
}

export interface StageRuntime {
  name: ApplyRuntimeSettings["on"];
  profile: string | null;
  /** The machine of each applying job, each with its token's subject; null on `aws`. */
  machines: RuntimeMachine[];
  /** With `aws`, the CodeBuild project whose service role applies. */
  project: string | null;
  /** With `aws`, the service role's trust policy, as a JSON string; null on the runtimes whose machine presents a token. */
  service_role_policy: string | null;
}

export interface EnvironmentIdentities {
  name: string;
  /** False for `default`, the roots in no environment. */
  environment: boolean;
  /** The environment's `roots` globs; for `default`, the top-level `roots`, or null when they are detected. */
  root_globs: string[] | null;
  /** The repo's roots in the entry; null when the repo's roots were not read (a control repo's project, or --no-roots). */
  roots: string[] | null;
  stages: Record<IdentityStage, StageIdentities | null>;
}

export interface Repository {
  host: string;
  /** owner/name, or a GitLab project's full path. */
  path: string;
  default_branch: string;
  /** Forgejo's numeric ids, when given. */
  owner_id?: string;
  repo_id?: string;
}

export interface Identities {
  schema: typeof IDENTITIES_SCHEMA;
  file: string;
  forge: ForgeName;
  repository: Repository;
  environments: EnvironmentIdentities[];
  /** The trust each cloud must hold for every job above, an entry per role, provider and client: chant's `contractTrust`. */
  trust: ContractTrust;
}

export interface IdentitiesOptions {
  /** The config file, as the envelope names it. */
  file: string;
  /** The repo's directory, whose roots are read; undefined to leave roots null. */
  repoDir?: string;
  forge?: ForgeName;
  /** owner/name, or a GitLab project's full path. */
  repo?: string;
  defaultBranch?: string;
  /** The project's key, for a control repo's project: it names the host and path. */
  projectKey?: string;
  ownerId?: string;
  repoId?: string;
  /** A Terragrunt repo: its waves of units apply in one job, with no apply groups. */
  terragrunt?: boolean;
  /** The machines a runtime's profile keeps for its runs to take turns on, any of which may take a job (chant's opWaveKeptMachines). */
  kept?: OpWaveKeptMachines;
}

// ── the repository ───────────────────────────────────────────────────────────

/** The origin remote's URL in `dir`, or "" when there is none. */
function originUrl(dir: string): string {
  try {
    return execFileSync("git", ["-C", dir, "remote", "get-url", "origin"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

const DEFAULT_HOST: Record<ForgeName, string> = { github: "github.com", gitlab: "gitlab.com", forgejo: "codeberg.org" };

/** The host of `url`, a forge origin such as https://git.example.com:8443. */
const hostOfUrl = (url: string): string | undefined => url.match(/^[a-z+]+:\/\/(?:[^@/]+@)?([^/]+)/i)?.[1];

// ── subjects ─────────────────────────────────────────────────────────────────

/** Where the job of a stage runs, as chant's token builder takes it: a pull request, or the default branch with the job's deployment environment. */
function eventOf(forge: ForgeName, stage: IdentityStage, forgeEnvironment: string | null): JobEvent {
  // A copy's plan and apply run on pull_request_target on GitHub, whose token has the default branch's subject.
  const onPull = stage === "plan" || (forge !== "github" && (stage === "ephemeral-plan" || stage === "ephemeral"));
  return onPull ? { on: "pull-request" } : { on: "branch", ...(forgeEnvironment ? { forgeEnvironment } : {}) };
}

/** The subject (and claims) the job of `stage` presents, on `forge`, in `forgeEnvironment`: chant's (`jobToken`), in the output's names. */
export function tokenOf(forge: ForgeName, repo: Repository, stage: IdentityStage, forgeEnvironment: string | null): Token {
  const r = { host: repo.host, path: repo.path, defaultBranch: repo.default_branch, ...(repo.owner_id ? { ownerId: repo.owner_id } : {}), ...(repo.repo_id ? { repoId: repo.repo_id } : {}) };
  const { pattern, ...token } = jobToken(forge, r, eventOf(forge, stage, forgeEnvironment));
  return { issuer: token.issuer, subject: token.subject, subject_pattern: pattern, claims: token.claims, placeholders: token.placeholders };
}

// ── trust ────────────────────────────────────────────────────────────────────

/** A token as chant's trust writers read it. */
const trustToken = (t: Token): TrustToken => ({ issuer: t.issuer, subject: t.subject, pattern: t.subject_pattern, claims: t.claims });

// ── settings ─────────────────────────────────────────────────────────────────

/** Not a root path: a glob only it matches stands for "a root of this environment". */
const SENTINEL = "\u0000terragucci-environment";

/** What a root of environment `name` runs with (settingsForRoot), whether or not the repo has one; `name` undefined for a root in none. */
function environmentSettings(name: string | undefined, settings: ProjectSettings): RootSettings {
  if (name === undefined) return settingsForRoot(SENTINEL, { ...settings, environments: undefined });
  const e = settings.environments![name]!;
  return settingsForRoot(SENTINEL, { ...settings, environments: { [name]: { ...e, roots: [SENTINEL] } } });
}

const runnerValue = (spec: RunnerSpec | undefined): Runner | null => {
  if (spec === undefined) return null;
  if (typeof spec === "string") return { labels: [spec], group: null };
  if (Array.isArray(spec)) return { labels: [...spec], group: null };
  return { labels: [...(spec.labels ?? [])], group: spec.group };
};

/**
 * The runner a job of `stage` takes: the top-level `runner` (runnerOf), and
 * for apply an environment's `runner.apply` (or its one runner) over it.
 */
function runnerFor(stage: IdentityStage, top: RunnerSettings | undefined, e: EnvironmentSettings | undefined): RunnerSpec | undefined {
  if (stage === "apply") {
    const own = e ? environmentApplyRunner(e.runner) : undefined;
    if (own !== undefined) return own;
  }
  // The deciding and confirm jobs are apply jobs (jobStage): they take the apply runner.
  return runnerOf(top, stage === "decide" || stage === "confirm" || isCopy(stage) ? "apply" : stage === "drift" ? "drift" : stage === "apply" ? "apply" : "plan");
}

/** The roots that take an identity of `cloud` other than `own` for `stage`, by the first rule of chant's declaration that covers each (resolveTargetCloudIdentity). */
function rootIdentities(roots: readonly string[] | null, decl: CloudIdentityDeclaration | undefined, cloud: "aws" | "gcp" | "azure", stage: "plan" | "apply", own: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!roots || !decl?.[cloud]) return out;
  for (const r of roots) {
    const id = rootIdentity(decl, r, stage)[cloud];
    if (id !== undefined && id !== own) out[r] = id;
  }
  return out;
}

/** The repo's roots, found as config check finds them: Terragrunt units, Atmos instances, or plain roots. */
export async function foundRoots(repoDir: string, settings: ProjectSettings & { gate?: unknown }): Promise<string[]> {
  const shape = detectShape(repoDir, settings as Parameters<typeof detectShape>[1]);
  if (shape.kind === "terragrunt") return walkUnits(repoDir, settings.terragrunt?.exclude).map((u) => u.path);
  if (shape.kind === "atmos") return atmosInstances(await describeStacks(repoDir)).map((i) => i.path);
  return findRoots(repoDir, settings.roots);
}

// ── the contract ─────────────────────────────────────────────────────────────

/** Where the repository's forge, host, path and branch come from: the flags, the project's key, the config, the origin remote. */
export function repositoryOf(settings: ProjectSettings, opts: IdentitiesOptions): { forge: ForgeName; repository: Repository } {
  const key = opts.projectKey ? parseProjectKey(opts.projectKey) : undefined;
  const remote = opts.repoDir ? remoteRepository(originUrl(opts.repoDir)) : undefined;
  const configHost = settings.url ? hostOfUrl(settings.url) : undefined;
  const forge = opts.forge ?? settings.forge ?? (key ? forgeFromHost(key.host) : undefined) ?? (configHost ? forgeFromHost(configHost) : undefined) ?? remote?.forge;
  if (!forge) throw new ConfigError("config identities cannot tell the forge: set forge in the config, or pass --forge github|gitlab|forgejo");
  // The origin remote names the repository only when it is on the forge's kind of host (or a host that names none).
  const fromRemote = remote !== undefined && (remote.forge ?? forge) === forge;
  const host = configHost ?? key?.host ?? (fromRemote ? remote.host : undefined) ?? DEFAULT_HOST[forge];
  const path = opts.repo ?? key?.path ?? (fromRemote ? remote.path : undefined) ?? "<owner>/<repo>";
  if (!/^[^/\s]+(\/[^/\s]+)+$/.test(path)) throw new ConfigError(`--repo is ${JSON.stringify(path)}; give owner/name, or a GitLab project's full path`);
  return {
    forge,
    repository: {
      host,
      path,
      default_branch: opts.defaultBranch ?? "main",
      // Forgejo's subjects hold both ids, and github.com's those of a repository with an immutable subject.
      ...(forge !== "gitlab" && opts.ownerId ? { owner_id: opts.ownerId } : {}),
      ...(forge !== "gitlab" && opts.repoId ? { repo_id: opts.repoId } : {}),
    },
  };
}

/** The stages of a pull request's copy that apply or destroy it. */
const isCopy = (stage: IdentityStage): boolean => stage === "ephemeral" || stage === "ephemeral-sweep";

/** The identities a job of `stage` takes: the jobs that apply the apply identities (a copy's its own when it has them), every other job the plan identities. */
const identityStage = (stage: IdentityStage): "plan" | "apply" => (stage === "apply" || isCopy(stage) ? "apply" : "plan");

/**
 * One stage of one entry. The trust fields hold this job alone; trustAcross
 * widens them to every job of the entry that takes the same identity.
 * `grouped`: the waves apply in a job per environment or identity group
 * (./cloud-identity.ts), so each wave has a deciding job.
 */
function stageOf(stage: IdentityStage, forge: ForgeName, repository: Repository, settings: ProjectSettings & { drift?: string | false }, name: string | undefined, roots: string[] | null, grouped: boolean, credentials?: Record<string, RolePair>): StageIdentities | null {
  if (stage === "drift" && !settings.drift) return null;
  if (stage === "replan" && (forge === "gitlab" || settings.runtime === "prow")) return null;
  const copies = stage === "ephemeral-plan" || isCopy(stage);
  // environments refuse ephemeral, so the copies are of roots in none.
  if (copies && (!settings.ephemeral || name !== undefined)) return null;
  if (stage === "ephemeral-plan" && ephemeralIdentity(settings.ephemeral) !== "plan-then-apply") return null;
  if (stage === "ephemeral-sweep" && forge !== "forgejo") return null;
  // With apply.when: pull-request each wave's plan job is one of its own, on the default branch, with the plan identities.
  if (stage === "decide" && !grouped && settings.apply?.when !== "pull-request") return null;
  // With apply.when: pull-request, the push after a merge runs confirm, which plans every root with the plan identities.
  if (stage === "confirm" && settings.apply?.when !== "pull-request") return null;
  const e = name === undefined ? undefined : settings.environments![name]!;
  const own = environmentSettings(name, settings);
  const oidc: OidcSettings | undefined = isCopy(stage) ? ephemeralOidc(own.oidc) : own.oidc;
  const folded = isCopy(stage) ? ephemeralOidc(settings.oidc) : withEnvironmentRoles(settings.oidc, settings.environments);
  const decl = cloudDeclaration(isCopy(stage) ? { ...(folded ? { oidc: folded } : {}) } : settings);
  // A Terragrunt repo's unit roles, unless the copies have a role of their own.
  const units = isCopy(stage) && settings.oidc?.ephemeral?.aws ? undefined : credentials;
  // An environment's apply jobs run in its forge environment (./cloud-identity.ts), when the waves apply by group; Forgejo has none.
  // Every job of a promote runs in it, so on a runtime the jobs that decide a promote's waves present its subject too.
  const machines = applyRuntimeOf(settings);
  const inEnvironment = stage === "apply" || (stage === "decide" && machines !== undefined && runtimeCovers(machines, name) && applyWhenOf(settings) === "release");
  const named = inEnvironment && grouped && forge !== "forgejo" ? own.forge_environment : undefined;
  const hasCloud = Boolean((oidc?.plan_role && oidc.apply_role) || (folded?.roles && Object.keys(folded.roles).length > 0) || oidc?.gcp || oidc?.azure || units);
  // A job that starts a machine runs in an environment whether or not it takes a cloud identity.
  const starts = stage === "apply" && machines !== undefined && runtimeCovers(machines, name);
  const forgeEnvironment = (starts ? startEnvironment(forge, named, applyWhenOf(settings) === "release") : inEnvironment || isCopy(stage) ? jobEnvironment(forge, isCopy(stage), hasCloud, named)?.name : undefined) ?? null;
  const token = tokenOf(forge, repository, stage, forgeEnvironment);
  const idStage = identityStage(stage);

  let aws: AwsIdentity | null = null;
  const roles = folded?.roles;
  if ((oidc?.plan_role && oidc.apply_role) || (roles && Object.keys(roles).length > 0) || units) {
    const role = (idStage === "plan" ? oidc?.plan_role : oidc?.apply_role) ?? null;
    // An environment's own audience is its apply jobs' (./cloud-identity.ts); the deciding job plans on the plan audience.
    const audience = idStage === "apply" ? applied("aws", applyAudiences(settings.oidc, grouped ? e?.oidc?.audience : undefined)) : stageAudience(settings.oidc, stage === "confirm" ? "apply" : stage === "drift" ? "drift" : "plan");
    const root_roles = { ...rootIdentities(roots, decl, "aws", idStage, role), ...unitRoles(roots, units, idStage) };
    aws = { role, root_roles, audience, trusts: [stage], assume_role_policy: awsTrustPolicy([{ token: trustToken(token), audience }], role ?? Object.values(root_roles)[0] ?? null) };
  }

  let gcp: GcpIdentity | null = null;
  if (oidc?.gcp) {
    const sa = idStage === "plan" ? oidc.gcp.plan_service_account : oidc.gcp.apply_service_account;
    gcp = {
      service_account: sa,
      root_service_accounts: rootIdentities(roots, decl, "gcp", idStage, sa),
      workload_identity_provider: oidc.gcp.workload_identity_provider,
      audience: idStage === "apply" ? applied("gcp", { audience: gcpAudience(oidc.gcp.workload_identity_provider) }) : gcpAudience(oidc.gcp.workload_identity_provider),
      trusts: [stage],
      attribute_condition: gcpCondition([trustToken(token)]),
    };
  }

  let azure: AzureIdentity | null = null;
  if (oidc?.azure) {
    const id = idStage === "plan" ? oidc.azure.plan_client_id : oidc.azure.apply_client_id;
    const own = oidc.azure.audience ?? AZURE_AUDIENCE;
    const audience = idStage === "apply" ? applied("azure", { audience: own }) : own;
    const credential = federatedCredential(trustToken(token), audience);
    azure = {
      client_id: id,
      root_client_ids: rootIdentities(roots, decl, "azure", idStage, id),
      tenant_id: oidc.azure.tenant_id,
      issuer: credential.issuer,
      subject: credential.subject,
      audiences: credential.audiences,
      claims_matching_expression: credential.expression,
    };
  }

  return { runner: runnerValue(runnerFor(stage, settings.runner, grouped ? e : undefined)), forge_environment: forgeEnvironment, token, aws, gcp, azure, pod: podOf(stage, settings) };

  /** The audience a job that applies asks for in one cloud: chant's, from the cloud's own. */
  function applied(cloud: Cloud, a: { audience: string; applyAudience?: string }): string {
    const spec = appliedLogin(forge, { [cloud]: { ...a, provider: "-" } } as unknown as CloudLoginSpec, isCopy(stage));
    return spec[cloud]!.audience!;
  }
}

/** A Terragrunt repo's role per unit, by the first glob of `terragrunt.credentials` that matches it; by glob while the units are not read. */
function unitRoles(roots: readonly string[] | null, credentials: Record<string, RolePair> | undefined, stage: "plan" | "apply"): Record<string, string> {
  if (!credentials) return {};
  const pairs = rootRoles(credentials, stage);
  if (roots === null) return Object.fromEntries(pairs);
  return Object.fromEntries(roots.flatMap((r) => { const id = pairs.find(([g]) => globMatch(g, r))?.[1]; return id === undefined ? [] : [[r, id]]; }));
}

/** Under runtime: prow, the pod a stage runs as: plan and drift the plan service account, apply the apply one (./render-prow.ts). */
function podOf(stage: IdentityStage, settings: ProjectSettings): PodIdentity | null {
  const prow = settings.runtime === "prow" ? settings.prow : undefined;
  if (!prow) return null;
  const sa = identityStage(stage) === "apply" ? prow.service_accounts.apply : prow.service_accounts.plan;
  const ns = prow.namespace ?? null;
  const shown = ns ?? "<namespace>";
  return { cluster: prow.trusted_cluster, namespace: ns, service_account: sa, subject: `system:serviceaccount:${shown}:${sa}`, gke_member: `serviceAccount:<project>.svc.id.goog[${shown}/${sa}]`, trusts: [stage] };
}

/** The URL a job's checkout has as its origin, which a machine's name is a digest of: GitLab's ends in .git. */
const cloneUrl = (forge: ForgeName, settings: ProjectSettings, r: Repository): string => `${originOf(settings, r.host)}/${r.path}${forge === "gitlab" ? ".git" : ""}`;

/**
 * The machine of each applying job, with its job group: chant's own names
 * (opWaveMachines) over the waves `terragucci init` committed, with the job
 * groups and shares the pipeline has. With `apply.when: release` they are the
 * machines of `environment`'s promote, over its stage of `.chant/pipeline.ts`.
 * One `<machine>` stands for them when the waves or the repository are not known.
 */
function runtimeMachines(runtime: ApplyRuntimeSettings, settings: ProjectSettings, forge: ForgeName, repository: Repository, repoDir: string | undefined, repoUrl: string | undefined, environment: string | undefined, kept: OpWaveKeptMachines | undefined): Omit<RuntimeMachine, "subject">[] {
  const unknown = [{ wave: 1, name: "<machine>" }];
  if (applyWhenOf(settings) === "release") {
    const pipeline = repoDir === undefined ? undefined : committedPipeline(repoDir);
    if (!pipeline || environment === undefined || !pipeline.stages.some((s) => s.name === environment) || (repoUrl === undefined && repository.path.includes("<"))) return unknown;
    return opWaveMachines(stageRunSpec(pipeline, environment), repoUrl ?? cloneUrl(forge, settings, repository), { kept }).map((m) => ({ wave: m.wave, ...(m.share !== undefined ? { share: m.share } : {}), name: m.machine }));
  }
  const file = repoDir === undefined ? undefined : join(repoDir, WAVES_SPEC);
  if (file === undefined || !existsSync(file) || (repoUrl === undefined && repository.path.includes("<"))) return unknown;
  const spec = JSON.parse(readFileSync(file, "utf-8")) as OpWavesSpec;
  const groups = applyGroups(settings, spec.waves.flatMap((w) => (w.runs ?? []).map((r) => r.target)));
  const jobs = settings.waves?.jobs ?? 1;
  const waves = spec.waves.map((w) => {
    const targets = (w.runs ?? []).map((r) => r.target);
    const { jobs: _jobs, shares: _shares, ...rest } = w;
    const split = groups?.map((g) => ({ name: g.name, runs: targets.filter((t) => g.roots.includes(t)) })).filter((g) => g.runs.length > 0);
    const { runtime: _runtime, ...own } = rest;
    return {
      ...own,
      ...(waveOnRuntime(settings, targets) ? { runtime: waveRuntime(runtime) } : {}),
      ...(split ? { jobs: split.map((g) => ({ ...g, ...(shareCount(g.runs, jobs) > 1 ? { shares: shareCount(g.runs, jobs) } : {}) })) } : { shares: shareCount(targets, jobs) }),
    };
  });
  return opWaveMachines({ ...spec, waves } as OpWavesSpec, repoUrl ?? cloneUrl(forge, settings, repository), { kept }).map((m) => ({
    wave: m.wave,
    ...(m.group !== undefined ? { group: m.group } : {}),
    ...(m.share !== undefined ? { share: m.share } : {}),
    name: m.machine,
  }));
}

/** The audience AWS expects of a machine's token. */
const MACHINE_AUDIENCE = "sts.amazonaws.com";

/** The `<name>` parts of a token's issuer and subject. */
const placeholdersOf = (...values: string[]): string[] => unique(values.flatMap((v) => [...v.matchAll(/<([^>]+)>/g)].map((m) => m[1]!)));

/** The tokens the jobs of a stage present: each machine's on a runtime with an issuer, else the forge job's one. */
function tokensOf(st: StageIdentities): Token[] {
  const seen = new Set<string>();
  return (st.runtime?.machines ?? []).flatMap((m) => {
    if (m.subject === null || seen.has(m.subject)) return [];
    seen.add(m.subject);
    return [{ ...st.token, subject: m.subject, placeholders: placeholdersOf(st.token.issuer, m.subject) }];
  }).concat(st.runtime && st.runtime.project === null ? [] : [st.token]);
}

/** The apply stage of an entry whose waves apply on a runtime: the machine's identity in place of the forge job's. */
function onRuntime(st: StageIdentities, runtime: ApplyRuntimeSettings, environment: string | undefined, profile: Record<string, unknown> | undefined, machines: readonly Omit<RuntimeMachine, "subject">[], startAudience: string): void {
  const id = runtimeIdentity(runtime, profile, machines);
  st.runtime = { name: runtime.on, profile: profileFor(runtime, environment) ?? null, machines: id.machines, project: id.project, service_role_policy: id.project === null ? null : codeBuildTrustPolicy() };
  if (id.issuer === null) {
    // CodeBuild's service role trusts codebuild.amazonaws.com. The forge's token is traded for the role that starts the build, when one is named.
    st.aws = runtime.role ? { role: runtime.role, root_roles: {}, audience: startAudience, trusts: ["apply"], assume_role_policy: "" } : null;
    st.gcp = null;
    return;
  }
  const subject = id.machines[0]?.subject ?? "<machine>";
  st.token = { issuer: id.issuer, subject, subject_pattern: false, claims: {}, placeholders: placeholdersOf(id.issuer, subject) };
  // The profile's own role and service account need a trust whether or not the config has an identity block. trustAcross writes the policies.
  if (st.aws || id.roleArn) st.aws = { root_roles: {}, trusts: ["apply"], assume_role_policy: "", ...st.aws, role: id.roleArn ?? st.aws?.role ?? null, audience: MACHINE_AUDIENCE };
  const provider = id.gcpProvider ?? st.gcp?.workload_identity_provider;
  const account = id.gcpServiceAccount ?? st.gcp?.service_account;
  if (provider && account) st.gcp = { root_service_accounts: {}, trusts: ["apply"], attribute_condition: "", ...st.gcp, service_account: account, workload_identity_provider: provider, audience: gcpAudience(provider) };
}

/** The audience of the token an applying job starts a build with (`apply.runtime.role`), as an apply job's. */
const startAudience = (forge: ForgeName, oidc: OidcSettings | undefined): string => appliedLogin(forge, { aws: applyAudiences(oidc) } as CloudLoginSpec).aws!.audience!;

/** The trust policy of a CodeBuild project's service role. */
function codeBuildTrustPolicy(): string {
  return JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { Service: "codebuild.amazonaws.com" }, Action: "sts:AssumeRole" }] });
}

/**
 * One role has one trust policy, and one service account one provider: each
 * stage's AWS policy and GCP condition accept every job of the entry that
 * takes the same identity. The plan identities serve the pull request's plan
 * job, each wave's deciding job and the drift job, so their trust names each
 * of those jobs' subject and audience.
 */
function trustAcross(entries: readonly EnvironmentIdentities[]): void {
  const jobs = entries.flatMap((e) => IDENTITY_STAGES.flatMap((s) => (e.stages[s] ? [{ entry: e.name, stage: s, st: e.stages[s]! }] : [])));
  for (const { entry, stage: s, st } of jobs) {
    // One identity may serve several entries, such as one plan role: its trust names the jobs of each, and `trusts` those of this one.
    const present = jobs.filter((o) => o.entry === entry).map((o) => o.stage);
    const stages = entries.find((e) => e.name === entry)!.stages;
    if (st.aws) {
      const aws = st.aws;
      const same = jobs.filter((o) => identityStage(o.stage) === identityStage(s) && o.st.aws?.role === aws.role && (aws.role !== null || (o.entry === entry && isDeepStrictEqual(o.st.aws?.root_roles, aws.root_roles))));
      aws.trusts = same.filter((o) => o.entry === entry).map((o) => o.stage);
      aws.assume_role_policy = awsTrustPolicy(same.flatMap((o) => tokensOf(o.st).map((token) => ({ token: trustToken(token), audience: o.st.aws!.audience }))), aws.role ?? Object.values(aws.root_roles)[0] ?? null);
    }
    if (st.pod) {
      const sa = st.pod.service_account;
      st.pod.trusts = present.filter((o) => stages[o]!.pod?.service_account === sa);
    }
    if (st.gcp) {
      const sa = st.gcp.service_account;
      const same = jobs.filter((o) => identityStage(o.stage) === identityStage(s) && o.st.gcp?.service_account === sa);
      st.gcp.trusts = same.filter((o) => o.entry === entry).map((o) => o.stage);
      st.gcp.attribute_condition = gcpCondition(same.flatMap((o) => tokensOf(o.st)).map(trustToken));
    }
  }
}

/** The contract for one repo's (or one control-repo project's) settings. `roots` null when the repo's roots were not read. */
export function identities(settings: ProjectSettings & { drift?: string | false }, roots: string[] | null, opts: IdentitiesOptions): Identities {
  const { forge, repository } = repositoryOf(settings, opts);
  const names = Object.keys(settings.environments ?? {});
  // The waves apply in a job per group, each wave decided by a job of its own, as init renders them (./cloud-identity.ts). Not in a Terragrunt
  // repo, whose waves of units apply in one job. With the roots unread, environments are taken to hold roots.
  const grouped = !opts.terragrunt && (roots === null ? names.length > 0 : applyGroups(settings, roots) !== undefined);
  // apply.runtime: the machines of every wave, whose names the committed waves and chant.config.ts settle.
  const runtime = applyRuntimeOf(settings);
  const configFile = runtime && opts.repoDir !== undefined ? join(opts.repoDir, CHANT_CONFIG) : undefined;
  const profiles = runtime && configFile !== undefined && existsSync(configFile) ? chantConfigObject(readFileSync(configFile, "utf-8"))?.[runtime.on] : undefined;
  const groupOf = (name: string | undefined): Set<string> => new Set((settings.environments && roots ? applyGroups(settings, roots) ?? [] : []).filter((g) => g.environment === name).map((g) => g.name));
  const inEnv = (r: string, name: string): boolean => (settings.environments![name]!.roots ?? []).some((g) => globMatch(g, r));
  const entries: EnvironmentIdentities[] = names.map((name) => {
    // A root belongs to the first environment whose glob it matches (environmentOf).
    const mine = roots === null ? null : roots.filter((r) => names.find((n) => inEnv(r, n)) === name);
    return entry(name, true, [...(settings.environments![name]!.roots ?? [])], mine);
  });
  const rest = roots === null ? null : roots.filter((r) => !names.some((n) => inEnv(r, n)));
  if (rest === null || rest.length > 0 || names.length === 0) entries.push(entry(DEFAULT_ENTRY, false, settings.roots ? [...settings.roots] : null, rest));
  trustAcross(entries);
  const c = { schema: IDENTITIES_SCHEMA, file: opts.file, forge, repository, environments: entries } as const;
  return { ...c, trust: contractTrust({ jobs: contractJobs(c) }) };

  function entry(name: string, environment: boolean, root_globs: string[] | null, mine: string[] | null): EnvironmentIdentities {
    const env = environment ? name : undefined;
    const stages = Object.fromEntries(IDENTITY_STAGES.map((s) => [s, stageOf(s, forge, repository, settings, env, mine, grouped, settings.terragrunt?.credentials)])) as Record<IdentityStage, StageIdentities | null>;
    if (runtime && stages.apply && runtimeCovers(runtime, env)) {
      const mineOf = groupOf(env);
      const profile = runtimeProfile(runtime, profiles, env);
      const profileRepo = [profile?.repo, (profile?.run as { repo?: unknown } | undefined)?.repo].find((v): v is string => typeof v === "string");
      const machines = runtimeMachines(runtime, settings, forge, repository, opts.repoDir, profileRepo, env, opts.kept);
      onRuntime(stages.apply, runtime, env, profile, machines.filter((m) => m.group === undefined || mineOf.has(m.group)), startAudience(forge, settings.oidc));
      // On a runtime every wave has a deciding job, whether or not it applies by group.
      stages.decide ??= stageOf("decide", forge, repository, settings, env, mine, true);
    }
    return { name, environment, root_globs, roots: mine, stages };
  }
}

/** The trust each cloud must hold, a block per role, provider and app, as chant writes it. */
function describeTrust(trust: ContractTrust): string[] {
  const json = (v: unknown): string[] => JSON.stringify(v, null, 2).split("\n").map((l) => `  ${l}`);
  return [
    ...trust.aws.flatMap((r) => ["", `trust policy of aws role ${r.role}:`, ...json(JSON.parse(r.policy))]),
    ...trust.gcp.flatMap((g) => [
      "",
      `trust of gcp provider ${g.provider}:`,
      `  allowed audiences: ${g.audiences.join(", ")}`,
      ...Object.entries(g.mapping).map(([k, v]) => `  attribute mapping: ${k} = ${v}`),
      `  attribute condition: ${g.condition}`,
      ...g.bindings.map((b) => `  ${b.serviceAccount}: roles/iam.workloadIdentityUser for ${b.members.join(", ")}`),
    ]),
    ...trust.azure.flatMap((a) => ["", `federated credentials of azure app ${a.clientId}:`, ...json(a.credentials)]),
  ];
}

/** The text `config identities` prints without --json: a block per entry and stage, then the trust each cloud must hold. */
export function describeIdentities(c: Identities): string {
  const out: string[] = [`${c.file}: ${c.forge} ${c.repository.host}/${c.repository.path} (default branch ${c.repository.default_branch})`];
  for (const e of c.environments) {
    out.push("", `${e.environment ? "environment" : "no environment"} ${e.name}: ${e.roots === null ? "roots not read" : e.roots.length ? e.roots.join(", ") : "no roots"}`);
    for (const s of IDENTITY_STAGES) {
      const st = e.stages[s];
      if (!st) continue;
      out.push(`  ${s}: sub ${st.token.subject}${st.token.subject_pattern ? " (pattern)" : ""}`);
      for (const [k, v] of Object.entries(st.token.claims)) out.push(`    ${k} ${v}`);
      if (st.forge_environment) out.push(`    forge environment ${st.forge_environment}`);
      if (st.runtime) {
        out.push(`    runtime ${st.runtime.name}${st.runtime.profile ? ` profile ${st.runtime.profile}` : ""}, issuer ${st.runtime.project ? "none" : st.token.issuer}`);
        if (st.runtime.project) out.push(`    applies with the service role of CodeBuild project ${st.runtime.project}, which trusts codebuild.amazonaws.com; the subject above starts the build`, `    the service role's trust policy: ${st.runtime.service_role_policy}`);
        else for (const m of st.runtime.machines) out.push(`    machine ${m.name} (wave ${m.wave}${m.group ? ` ${m.group}` : ""}${m.share ? ` share ${m.share}` : ""}): sub ${m.subject}`);
        // The trust names the machine, and chant sets the name: a release may change it, as it did for a clone URL that ends in .git.
        if (st.runtime.machines.some((m) => m.subject?.endsWith(`:${m.name}`))) out.push("    the trust names each machine: after an upgrade of terragucci, compare these subjects with the role's trust before a merge applies");
      }
      if (st.runner) out.push(`    runner ${st.runner.group ? `group ${st.runner.group} ` : ""}${st.runner.labels.join(", ")}`);
      if (st.aws) out.push(`    aws ${st.aws.role ?? "(by root)"} aud ${st.aws.audience}`);
      if (st.gcp) out.push(`    gcp ${st.gcp.service_account} aud ${st.gcp.audience}`);
      if (st.azure) out.push(`    azure ${st.azure.client_id} aud ${st.azure.audiences.join(", ")}`);
      if (st.pod) out.push(`    pod service account ${st.pod.service_account} on ${st.pod.cluster} (${st.pod.subject})`);
    }
  }
  out.push(...describeTrust(c.trust));
  const ph = new Set(c.environments.flatMap((e) => IDENTITY_STAGES.flatMap((s) => e.stages[s]?.token.placeholders ?? [])));
  if (ph.size) out.push("", `placeholders: ${[...ph].map((p) => `<${p}>`).join(", ")}`);
  return out.join("\n");
}

export interface ConfigIdentitiesFlags {
  /** A control repo's project. */
  project?: string;
  /** One environment, by name; `default` is the roots in none. */
  env?: string;
  forge?: string;
  repo?: string;
  defaultBranch?: string;
  ownerId?: string;
  repoId?: string;
  /** Leave the repo's roots unread: a config read away from its repo. */
  noRoots?: boolean;
}

/**
 * `config identities` over the config at `path` (`file` as the output names
 * it): a repo's own config, whose roots are read beside it, or with
 * `project` one project of a control repo's, whose roots are elsewhere.
 */
export async function configIdentities(path: string, file: string, flags: ConfigIdentitiesFlags): Promise<Identities> {
  const all = await allIdentities(path, file, flags);
  if (flags.env === undefined) return all;
  const environments = all.environments.filter((e) => e.name === flags.env);
  if (environments.length === 0) throw new ConfigError(`--env ${flags.env} is not an environment of ${file} (environments: ${all.environments.map((e) => e.name).join(", ")})`);
  return { ...all, environments };
}

async function allIdentities(path: string, file: string, flags: ConfigIdentitiesFlags): Promise<Identities> {
  if (flags.forge !== undefined && !FORGES.includes(flags.forge as ForgeName)) throw new ConfigError(`--forge must be one of ${FORGES.join(", ")}`);
  const config = await loadConfig(path);
  const opts: IdentitiesOptions = {
    file,
    ...(flags.forge ? { forge: flags.forge as ForgeName } : {}),
    ...(flags.repo ? { repo: flags.repo } : {}),
    ...(flags.defaultBranch ? { defaultBranch: flags.defaultBranch } : {}),
    ...(flags.ownerId ? { ownerId: flags.ownerId } : {}),
    ...(flags.repoId ? { repoId: flags.repoId } : {}),
  };
  if (config.projects) {
    const keys = Object.keys(config.projects);
    if (!flags.project) throw new ConfigError(`this config lists projects, so it belongs to a control repo; pass --project with one of ${keys.join(", ")}`);
    return identities(resolveProject(config, flags.project), null, { ...opts, projectKey: flags.project });
  }
  if (flags.project) throw new ConfigError("--project names a control repo's project, and this config lists none");
  const settings = resolveRepo(config);
  const roots = flags.noRoots ? null : await foundRoots(dirname(path), settings);
  const terragrunt = settings.terragrunt !== undefined || (!flags.noRoots && detectTerragrunt(dirname(path)) !== undefined);
  const kept = await keptMachines(settings, dirname(path));
  return identities(settings, roots, { ...opts, repoDir: dirname(path), ...(terragrunt ? { terragrunt } : {}), ...(kept ? { kept } : {}) });
}

/** The machines the repo's runtime profiles keep, read through the runtime's lexicon; undefined with no `apply.runtime`, or where the lexicon is not installed. */
async function keptMachines(settings: ProjectSettings, repoDir: string): Promise<OpWaveKeptMachines | undefined> {
  const runtime = applyRuntimeOf(settings);
  if (!runtime || !existsSync(join(repoDir, CHANT_CONFIG))) return undefined;
  try {
    return await opWaveKeptMachines({ name: "tf-apply", waves: [{ name: "wave-1", runtime: { name: runtime.on }, runs: [{ target: "." }] }] } as unknown as OpWavesSpec, { cwd: repoDir });
  } catch {
    return undefined;
  }
}

// ── forge check ──────────────────────────────────────────────────────────────

/**
 * `terragucci forge check`: the identities contract next to the live forge and
 * cloud setup, one row per expected setting. chant core reads the forge and the
 * clouds (`@intentius/chant/forge-check`), read-only; terragucci gives it the
 * contract built from these identities and prints the result under its own
 * schema, `terragucci.forge-check/v1`.
 */
export const FORGE_CHECK_SCHEMA = "terragucci.forge-check/v1";

export type { CheckRow };

/** What `forge check` returns: chant's rows with the repository as `config identities` names it (`default_branch`). */
export interface ForgeCheckResult {
  schema: string;
  file: string;
  forge: ForgeName;
  repository: Identities["repository"];
  rows: CheckRow[];
  counts: ChantForgeCheckResult["counts"];
  ok: boolean;
}

export interface ForgeCheckFlags extends ConfigIdentitiesFlags {
  requireClouds?: boolean;
}

export interface ForgeCheckDeps {
  fetch: Fetch;
  env: NodeJS.ProcessEnv;
  /** Reads the AWS shared credentials file; undefined when there is none. */
  readFile?: (path: string) => string | undefined;
  now?: () => Date;
}

const unique = <T>(xs: T[]): T[] => [...new Set(xs)];

/** The variables the apply jobs read: pass, the cost key and the notify secrets. */
export function applyVariables(s: ProjectSettings): string[] {
  const cost = s.cost === undefined ? [] : [s.cost === true ? COST_KEY_SECRET : (s.cost.key_secret ?? COST_KEY_SECRET)];
  const notify = s.notify ? [s.notify.slack, s.notify.teams, s.notify.webhook, s.notify.webhook_key, s.notify.relay_key].filter((x): x is string => typeof x === "string") : [];
  return unique([...(s.pass?.secrets ?? []), ...(s.pass?.vars ?? []), ...cost, ...notify]);
}

/**
 * The contract chant's check reads, from terragucci's identities: a job per
 * stage present in each entry, with its token, forge environment, runner and
 * identities per cloud. Only the apply stage counts as an apply job. On GitHub
 * `protectedBranches: []` asks for no protected-branch row; elsewhere the
 * default branch and each `apply.branches` branch are the branches to protect.
 */
function contractJobs(c: Pick<Identities, "environments">): ForgeCheckJob[] {
  const stages = c.environments.flatMap((e) => IDENTITY_STAGES.flatMap((stage) => (e.stages[stage] ? [{ entry: e.name, stage, st: e.stages[stage]! }] : [])));
  // On a runtime with an issuer, a job per machine: each presents a subject of its own, and the role must accept them all.
  // A subject with a part not known here is compared with nothing (runtimeRows says so).
  return stages.flatMap(({ entry, stage, st: one }) => tokensOf(one).map((token) => ({ entry, stage, st: one.runtime && token.placeholders.length > 0 && one.runtime.project === null ? { ...one, token, aws: null, gcp: null } : { ...one, token } }))).map(({ entry, stage, st }) => {
    const aws = st.aws ? unique([st.aws.role, ...Object.values(st.aws.root_roles)].filter((r): r is string => !!r)) : [];
    const azure = st.azure ? unique([st.azure.client_id, ...Object.values(st.azure.root_client_ids)]) : [];
    return {
      name: `${entry} ${stage}`,
      identity: identityStage(stage),
      ...(isCopy(stage) ? { review: true } : {}),
      token: { issuer: st.token.issuer, subject: st.token.subject, pattern: st.token.subject_pattern, claims: st.token.claims, placeholders: st.token.placeholders },
      ...(st.forge_environment ? { forgeEnvironment: st.forge_environment } : {}),
      ...(st.runner ? { runner: { labels: st.runner.labels, ...(st.runner.group ? { group: st.runner.group } : {}) } } : {}),
      ...(st.aws && aws.length ? { aws: { roles: aws, audience: st.aws.audience } } : {}),
      ...(st.gcp ? { gcp: { provider: st.gcp.workload_identity_provider, audience: st.gcp.audience, serviceAccounts: unique([st.gcp.service_account, ...Object.values(st.gcp.root_service_accounts)]) } } : {}),
      ...(st.azure ? { azure: { clientIds: azure, audience: st.azure.audiences[0] ?? AZURE_AUDIENCE } } : {}),
    } as ForgeCheckJob;
  });
}

/** `apply.runtime`: what starts a machine, once per forge environment of the jobs that start one. */
function startSecrets(c: Pick<Identities, "environments">, s: ProjectSettings): Array<{ names: string[]; environment?: string }> {
  const names = startNames(applyRuntimeOf(s));
  if (names.length === 0) return [];
  const starting = c.environments.flatMap((e) => (e.stages.apply?.runtime ? [e.stages.apply.forge_environment] : []));
  return unique(starting).map((environment) => ({ names, ...(environment !== null ? { environment } : {}) }));
}

/** The contract chant's check reads (contractJobs), with the branches and variables the forge guards. */
export function forgeCheckContract(c: Identities, s: ProjectSettings): ForgeCheckContract {
  const jobs = contractJobs(c);
  const r = c.repository;
  // chant's contract with terragucci's jobs as its own (chant#4966): every job is terragucci's, so there are no pipelines,
  // and no required status yet (the plan status and the ref gate's come with chant's plan jobs, terragucci issues 1411 and 1413).
  return pipelineContract({
    forge: c.forge,
    repository: { host: r.host, path: r.path, defaultBranch: r.default_branch, ...(r.owner_id ? { ownerId: r.owner_id } : {}), ...(r.repo_id ? { repoId: r.repo_id } : {}) },
    pipelines: [],
    jobs,
    protectedBranches: c.forge === "github" ? [] : unique([r.default_branch, ...Object.keys(s.apply?.branches ?? {})]),
    requiredStatuses: [],
    startSecrets: startSecrets(c, s),
    ...(c.forge === "gitlab" ? { gitlabVariables: applyVariables(s), gitlabSecrets: gitlabSecretVariables(s) } : {}),
  });
}

/**
 * GitLab: the CI/CD variables a merge request's code may never read, each of
 * which should be protected and scoped to the environment of the jobs that
 * read it: the models' keys, the tokens that push and merge, and what starts
 * a machine. The project's forge token is one of them where the project keeps
 * it protected (`gitlab.token: protected`): a branch's `fmt-push` and a merge
 * request's copies read it unprotected otherwise.
 */
export function gitlabSecretVariables(s: ProjectSettings): string[] {
  const comment = agentCommentInput(s);
  const summary = s.respond?.["wave-refused"] === "summary" ? (s.agent?.["wave-refused"]?.key_secret ?? "ANTHROPIC_API_KEY") : undefined;
  return unique([
    ...(s.gitlab?.token === "protected" ? [s.token_env ?? DEFAULT_TOKEN_ENV.gitlab] : []),
    ...[reviewInput(s)?.keySecret, comment?.keySecret, summary, comment?.tokenSecret, s.apply?.merge_token_env, s.respond?.commit ? COMMIT_TOKEN : undefined].filter((v): v is string => v !== undefined),
    ...(s.apply?.runtime?.secrets ?? []),
  ]);
}

/** A row for each apply identity `forge check` cannot compare: a machine's subject has a part neither the settings nor chant.config.ts names, or a CodeBuild project's own role applies. */
export function runtimeRows(c: Identities): CheckRow[] {
  const rows = new Map<string, CheckRow>();
  for (const e of c.environments) {
    const st = e.stages.apply;
    if (!st?.runtime) continue;
    if (st.runtime.project !== null) {
      rows.set(st.runtime.project, { where: "aws", check: "trust", subject: `CodeBuild project ${st.runtime.project}`, expected: "a service role that trusts codebuild.amazonaws.com", found: "could not read: forge check does not read CodeBuild projects", status: "unknown" });
      continue;
    }
    const missing = unique(tokensOf(st).flatMap((t) => t.placeholders));
    if (missing.length === 0) continue;
    const found = `could not compare: ${missing.map((p) => `<${p}>`).join(", ")} is not known; set apply.runtime.issuer, write the profile in ${CHANT_CONFIG} and run terragucci init`;
    for (const [where, subject] of [["aws", st.aws?.role], ["gcp", st.gcp?.workload_identity_provider]] as const) {
      if (subject) rows.set(`${where} ${subject}`, { where, check: "trust", subject, expected: `sub ${st.token.subject}`, found, status: "unknown" });
    }
  }
  return [...rows.values()];
}

/** The forge's address: the config's url, or https://<host>. */
function originOf(settings: ProjectSettings, host: string): string {
  if (settings.url) {
    try {
      return new URL(settings.url).origin;
    } catch {
      // Not a URL: the host it names.
    }
  }
  return `https://${host}`;
}

/**
 * `forge check` over the config at `path`: the contract, with the live default
 * branch (and on Forgejo the numeric ids the token's subject holds), read by
 * chant next to what the forge and each configured cloud answer.
 */
export async function forgeCheck(path: string, file: string, flags: ForgeCheckFlags, deps: ForgeCheckDeps): Promise<ForgeCheckResult> {
  const { requireClouds, ...idFlags } = flags;
  const first = await configIdentities(path, file, idFlags);
  const config = await loadConfig(path);
  const settings: ProjectSettings = config.projects ? resolveProject(config, idFlags.project!) : resolveRepo(config);
  const forge = first.forge;
  const tokenSource = settings.token_env ?? DEFAULT_TOKEN_ENV[forge];
  const own = targetAt(forge, originOf(settings, first.repository.host), first.repository.path, deps.env[tokenSource] ?? "");
  const target: ChantForgeTarget = { kind: forge, apiBase: own.apiBase, repo: own.repo, host: first.repository.host, token: own.token, tokenSource, ...(forge === "gitlab" ? { tokenHeader: "PRIVATE-TOKEN" as const } : {}) };
  // The subjects hold the live default branch and Forgejo's ids, so the repository is read before the contract is built.
  const repo = await readRepository(readOnly(deps.fetch, "terragucci forge check"), target);
  const live = repo.ok ? repo.value : {};
  const contract = await configIdentities(path, file, {
    ...idFlags,
    ...(idFlags.defaultBranch ?? live.defaultBranch ? { defaultBranch: idFlags.defaultBranch ?? live.defaultBranch } : {}),
    ...(idFlags.ownerId ?? live.ownerId ? { ownerId: idFlags.ownerId ?? live.ownerId } : {}),
    ...(idFlags.repoId ?? live.repoId ? { repoId: idFlags.repoId ?? live.repoId } : {}),
  });
  const applyTrust = applyTrustValue(contract, settings);
  const r = await chantForgeCheck(
    { target, contract: forgeCheckContract(contract, settings), ...(applyTrust === undefined ? {} : { applyTrust, applyTrustKey: APPLY_TRUST_SETTING }), words: productWords(), file: contract.file, ...(requireClouds ? { requireClouds: true } : {}) },
    { fetch: deps.fetch, env: deps.env, ...(deps.readFile ? { readFile: deps.readFile } : {}), ...(deps.now ? { now: deps.now } : {}) },
  );
  const unknown = runtimeRows(contract);
  return { schema: r.schema, file: contract.file, forge, repository: contract.repository, rows: [...r.rows, ...unknown], counts: { ...r.counts, unknown: r.counts.unknown + unknown.length }, ok: r.ok };
}

/** The exit code: 1 on a mismatch, or a cloud left unchecked with --require-clouds; 0 otherwise. */
export const forgeCheckExit = (r: ForgeCheckResult): number => (r.ok ? 0 : 1);

/** The table `forge check` prints without --json, and a line of counts: chant's. */
export function describeForgeCheck(r: ForgeCheckResult): string {
  const { default_branch, owner_id, repo_id, ...repository } = r.repository;
  return chantDescribeForgeCheck({ ...r, repository: { ...repository, defaultBranch: default_branch, ...(owner_id ? { ownerId: owner_id } : {}), ...(repo_id ? { repoId: repo_id } : {}) } });
}
