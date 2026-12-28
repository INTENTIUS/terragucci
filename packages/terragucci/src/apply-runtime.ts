/**
 * `apply.runtime` (terragucci issue 1609): the waves of a merge apply on a
 * machine of the team's own, through one of chant's op runtimes.
 *
 * The forge plans the wave with the plan identities, settles its gate and
 * posts. Each applying job then starts a machine (`terragucci run wave
 * --share <i> --on <name>`), which checks out the same commit, plans again
 * with the identity of the runtime's profile and applies the runs whose plan
 * the gate decided. No job of the forge takes an apply identity.
 *
 * With `apply.when: release` the waves of a promote do the same: the
 * environment's promote job decides whether the release may enter, each wave
 * has a deciding job and its applying jobs, and one job finishes the
 * promotion (./render-release.ts).
 *
 * With `apply.when: pull-request` a wave keeps its four jobs. The applying
 * job runs the default branch's code once the gate approved the head and its
 * plan, and the machine alone runs the change's code with the identity that
 * applies. The machine gets no forge token that writes.
 *
 * This file holds the key's shape, what it does not go with, and what the
 * applying jobs are given to start a machine. It imports types only from
 * config.ts, which uses it.
 *
 * `apply.runtime.environments` keeps the machines to the environments it
 * names. A wave is on a machine or in the forge's jobs as a whole, since
 * chant's `runtime` belongs to the wave, so a wave with roots of both kinds
 * is refused ({@link mixedWaveProblems}).
 */
import { startCredentialNames } from "@intentius/chant/ci-apply-stage";
import { FORGE_TOKEN_VARS, GIT_READ_TOKEN_ENV } from "@intentius/chant/ci-handover";
import type { ForgeName, ProjectSettings } from "./config";
import { globMatch } from "./detect";
import { environmentOf } from "./environments";

/** chant's runtimes that run a wave, each a machine of its own per run. */
export const APPLY_RUNTIMES = ["fly", "k8s", "aws"] as const;
export type ApplyRuntimeName = (typeof APPLY_RUNTIMES)[number];

export interface ApplyRuntimeSettings {
  /** The lexicon whose runtime starts the machines, one `chant.config.ts` lists. */
  on: ApplyRuntimeName;
  /**
   * The environments whose waves apply on a machine, by name or glob. The
   * others, and the roots in no environment, apply in the forge's jobs as
   * with no runtime. Unset: every wave applies on a machine.
   */
  environments?: string[];
  /**
   * The runtime's profile in `chant.config.ts`: the machine's identity, image
   * and region. One name for every wave, or a map from each environment to
   * its own. Default: the runtime's own default profile.
   */
  profile?: string | Record<string, string>;
  /**
   * The secrets (GitHub, Forgejo) or CI/CD variables (GitLab) the applying
   * jobs alone are given to start a machine, each under its own name, such as
   * `FLY_API_TOKEN`.
   */
  secrets?: string[];
  /** With `aws`: the role the applying jobs take to start the CodeBuild build, and no more than that. */
  role?: string;
  /**
   * With `fly` and `k8s`: the issuer of the machine's token, which its profile
   * does not name: `https://oidc.fly.io/<organization>`, or the cluster's.
   * `config identities` and `forge check` read it.
   */
  issuer?: string;
}

export const APPLY_RUNTIME_KEYS = ["on", "environments", "profile", "secrets", "issuer", "role"] as const;
/** The issuer of a machine's token: an https URL. */
export const RUNTIME_ISSUER = /^https:\/\/[^\s/?#]+(\/[^\s?#]*)?$/;
/** Fly's issuer, which ends in the organization a token's subject starts with. */
const FLY_ISSUER = /^https:\/\/oidc\.fly\.io\/([a-z0-9-]+)\/?$/;

/** A profile's name, as chant's op waves spec takes it. */
export const RUNTIME_PROFILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** A secret's name, as every forge takes it. */
const SECRET = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The variable the runtimes read the token the machine clones and pushes `chant/lifecycle` with. */
export const GIT_TOKEN_VARIABLE = "CHANT_GIT_TOKEN";
/** The variables that hold a forge token that may write, none of which starts a machine before a merge. */
const WRITE_TOKENS: readonly string[] = [GIT_TOKEN_VARIABLE, ...FORGE_TOKEN_VARS];

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The problems with `apply.runtime`'s own shape. */
export function applyRuntimeProblems(v: unknown, where: string): string[] {
  if (!isMap(v)) return [`${where} must be a map (settings: ${APPLY_RUNTIME_KEYS.join(", ")})`];
  const out: string[] = [];
  for (const k of Object.keys(v)) if (!(APPLY_RUNTIME_KEYS as readonly string[]).includes(k)) out.push(`${where}.${k} is not a setting (settings: ${APPLY_RUNTIME_KEYS.join(", ")})`);
  if (!(APPLY_RUNTIMES as readonly unknown[]).includes(v.on)) out.push(`${where}.on must be one of ${APPLY_RUNTIMES.join(", ")}`);
  if (v.environments !== undefined) {
    const names = v.environments;
    if (!Array.isArray(names) || names.length === 0 || !names.every((n) => typeof n === "string" && n.trim() !== "")) out.push(`${where}.environments must list the environments whose waves apply on a machine, by name or glob, such as [prod]; leave it out for every environment`);
    else if (new Set(names).size !== names.length) out.push(`${where}.environments names an environment twice`);
  }
  if (v.profile !== undefined) {
    const names = isMap(v.profile) ? Object.values(v.profile) : [v.profile];
    if (names.length === 0 || !names.every((p) => typeof p === "string" && RUNTIME_PROFILE.test(p))) out.push(`${where}.profile must name a profile of chant.config.ts: letters, digits, ".", "_" and "-", or map each environment to one`);
  }
  if (v.secrets !== undefined) {
    if (!Array.isArray(v.secrets) || v.secrets.length === 0 || !v.secrets.every((s) => typeof s === "string" && SECRET.test(s))) out.push(`${where}.secrets must list the secrets that start a machine, such as [FLY_API_TOKEN]`);
    else if (new Set(v.secrets).size !== v.secrets.length) out.push(`${where}.secrets names a secret twice`);
  }
  if (v.role !== undefined) {
    if (typeof v.role !== "string" || !/^arn:aws[\w-]*:iam::\d{12}:role\/\S+$/.test(v.role)) out.push(`${where}.role must be an AWS role ARN, such as arn:aws:iam::123456789012:role/start-apply`);
    else if (v.on !== "aws") out.push(`${where}.role is the role that starts a CodeBuild build, and ${where}.on is ${String(v.on)}; drop role`);
  }
  if (v.issuer !== undefined) {
    if (v.on === "aws") out.push(`${where}.issuer: a CodeBuild build takes its project's service role and presents no token; drop issuer`);
    else if (typeof v.issuer !== "string" || !(v.on === "fly" ? FLY_ISSUER : RUNTIME_ISSUER).test(v.issuer)) out.push(`${where}.issuer must be ${v.on === "fly" ? "https://oidc.fly.io/<organization>" : "the cluster's OIDC issuer, an https URL"}`);
  }
  return out;
}

/** One machine a wave's applying job starts, and the subject of the token it presents. */
export interface RuntimeMachine {
  wave: number;
  group?: string;
  share?: number;
  /** The machine's name, the same on every run; `<machine>` when the pipeline is not rendered or the repository is unknown. */
  name: string;
  /** Null on `aws`: a CodeBuild build presents no OIDC token. */
  subject: string | null;
}

/** The identity the machine applies with: its token's issuer and subject on `fly` and `k8s`, a service role on `aws`. `<name>` stands for a part this repo does not say. */
export interface RuntimeIdentity {
  issuer: string | null;
  machines: RuntimeMachine[];
  /** With `aws`, the CodeBuild project whose service role the build takes. */
  project: string | null;
  /** The role (AWS) and the service account (GCP) the profile names, on `fly`. */
  roleArn?: string;
  gcpServiceAccount?: string;
  /** The workload identity provider the profile names, on `fly`. */
  gcpProvider?: string;
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const at = (v: unknown, ...path: string[]): unknown => path.reduce<unknown>((o, k) => (isMap(o) ? o[k] : undefined), v);

/** {@link RuntimeIdentity} from the profile as chant.config.ts has it (undefined when it is not readable) and the machines of the waves. */
export function runtimeIdentity(r: ApplyRuntimeSettings, profile: Record<string, unknown> | undefined, machines: readonly Omit<RuntimeMachine, "subject">[]): RuntimeIdentity {
  if (r.on === "aws") return { issuer: null, project: text(profile?.project) ?? "<project>", machines: machines.map((m) => ({ ...m, subject: null })) };
  if (r.on === "k8s") {
    const account = `system:serviceaccount:${text(at(profile, "run", "namespace")) ?? "<namespace>"}:${text(at(profile, "run", "serviceAccount")) ?? (profile ? "default" : "<account>")}`;
    return { issuer: r.issuer ?? "https://<cluster-issuer>", project: null, machines: machines.map((m) => ({ ...m, subject: account })) };
  }
  const org = r.issuer ? FLY_ISSUER.exec(r.issuer)?.[1] : undefined;
  const app = text(profile?.app) ?? "<app>";
  const roleArn = text(at(profile, "identity", "aws", "roleArn"));
  const gcpServiceAccount = text(at(profile, "identity", "gcp", "serviceAccount"));
  const gcpProvider = text(at(profile, "identity", "gcp", "provider"));
  return {
    issuer: `https://oidc.fly.io/${org ?? "<org>"}`,
    project: null,
    machines: machines.map((m) => ({ ...m, subject: `${org ?? "<org>"}:${app}:${m.name}` })),
    ...(roleArn ? { roleArn } : {}),
    ...(gcpServiceAccount ? { gcpServiceAccount } : {}),
    ...(gcpProvider ? { gcpProvider } : {}),
  };
}

/** Why `apply.runtime` is refused beside each setting that applies in a job of the forge, or gives a root an identity the machine's profile does not hold. */
export const RUNTIME_REFUSALS = {
  prow: "runtime: prow applies in Prow's own pods; drop one of the two",
  resume: "on GitHub and Forgejo the resume job applies every wave in one job of the forge; leave apply.resume unset and run the waiting wave's job again once it is approved",
  ephemeral: "a pull request's copies apply in one job of the forge with the apply identities; drop ephemeral or apply.runtime",
  shape: "the machine applies the terraform.roots entries of chant.config.ts, which are plain roots; drop apply.runtime",
  synth: "a merge's machine checks out the commit and applies the roots it finds there, and synth writes them in the job; set apply.when to release, whose machines run synth on the release's commit, or drop apply.runtime",
  roles: "the machine applies with the identity of its runtime profile, which is named per environment; put the roots in environments and give each a profile under apply.runtime.profile, or drop apply.runtime",
  azure: "identity.azure signs in inside each job of a wave, the job that starts the machine included; drop apply.runtime",
  migrations: "a state migration runs in the wave's deciding job, which holds the plan identities; take migrations/ out once every migration ran, or drop apply.runtime",
} as const;

/**
 * What `apply.runtime` does not go with, once the settings are whole. `where`
 * names the settings, as every other problem does. The roots' shape as the
 * repo has it is checked where the repo is read (init, config check).
 */
export function applyRuntimeNeeds(s: ProjectSettings, where: string): string[] {
  if (!isMap(s.apply) || !isMap(s.apply.runtime)) return [];
  const at = `${where}.apply.runtime`;
  const out: string[] = [];
  const no = (why: string): void => void out.push(`${at}: ${why}`);
  if (s.runtime === "prow") no(RUNTIME_REFUSALS.prow);
  if (s.apply.resume !== undefined && s.forge !== undefined && s.forge !== "gitlab") no(RUNTIME_REFUSALS.resume);
  if (s.ephemeral !== undefined) no(RUNTIME_REFUSALS.ephemeral);
  if (s.terragrunt !== undefined || s.atmos !== undefined) no(RUNTIME_REFUSALS.shape);
  if (s.synth !== undefined && !byRelease(s)) no(RUNTIME_REFUSALS.synth);
  if (isMap(s.oidc)) {
    if (s.oidc.azure !== undefined) no(RUNTIME_REFUSALS.azure);
    const byRoot = [s.oidc.roles, (s.oidc.gcp as { roles?: unknown } | undefined)?.roles].some((r) => isMap(r) && Object.keys(r).length > 0);
    if (byRoot) no(RUNTIME_REFUSALS.roles);
  }
  // A start token is as powerful as the role the machine holds, so no other job is given it.
  const start = Array.isArray(s.apply.runtime.secrets) ? s.apply.runtime.secrets : [];
  const passed = start.filter((n) => isMap(s.pass) && Array.isArray(s.pass.secrets) && s.pass.secrets.includes(n));
  if (passed.length > 0) out.push(`${at}.secrets: ${passed.join(", ")} ${passed.length === 1 ? "is" : "are"} in ${where}.pass.secrets too, which gives every plan job the token that starts the machine; name it in one place, here`);
  // Before a merge the machine runs the change's code, so it is handed at most a token that reads.
  const writes = s.apply.when === "pull-request" ? start.filter((n) => WRITE_TOKENS.includes(n) || n === s.token_env || n === s.apply?.merge_token_env) : [];
  if (writes.length > 0) out.push(`${at}.secrets: ${writes.join(", ")} can write to the repository, and with apply.when: pull-request the machine runs the change's code; name a token that only reads the repository, as ${GIT_READ_TOKEN_ENV}`);
  out.push(...coverProblems(s, at));
  out.push(...profileProblems(s, at));
  return out;
}

/** The names and globs of `apply.runtime.environments`, or undefined when it is not set or not a list. */
const namedEnvironments = (r: unknown): string[] | undefined => {
  const v = isMap(r) ? r.environments : undefined;
  return Array.isArray(v) ? v.filter((n): n is string => typeof n === "string") : undefined;
};

/** Whether the waves of `environment` apply on a machine. A root in no environment does only when the runtime covers every one. */
export function runtimeCovers(r: Pick<ApplyRuntimeSettings, "environments">, environment: string | undefined): boolean {
  const named = namedEnvironments(r);
  return named === undefined || (environment !== undefined && named.some((g) => g === environment || globMatch(g, environment)));
}

/** `apply.runtime.environments` against the settings: each entry matches an environment, and each environment applies in jobs of its own. */
function coverProblems(s: ProjectSettings, at: string): string[] {
  const named = namedEnvironments(s.apply!.runtime);
  if (named === undefined) return [];
  if (s.apply!.when === "pull-request") return [`${at}.environments: apply.when: pull-request applies every root in one job per wave, whatever its environment; drop environments, or set apply.when to merge or release`];
  const names = Object.keys(isMap(s.environments) ? s.environments : {});
  const none = named.filter((g) => !names.some((n) => n === g || globMatch(g, n)));
  return none.length > 0 ? [`${at}.environments: ${none.join(", ")} ${none.length === 1 ? "matches" : "match"} none of environments (${names.length ? names.join(", ") : "none is set"})`] : [];
}

/** Whether the wave of `roots` applies on a machine: every root of it is in an environment the runtime covers. */
export function waveOnRuntime(s: Pick<ProjectSettings, "apply" | "environments">, roots: readonly string[]): boolean {
  const r = s.apply?.runtime;
  if (!r) return false;
  return r.environments === undefined || (roots.length > 0 && roots.every((root) => runtimeCovers(r, environmentOf(root, s))));
}

/** The waves with roots on both sides of `apply.runtime.environments`, each a problem that names the wave and its roots. */
export function mixedWaveProblems(s: Pick<ProjectSettings, "apply" | "environments">, waves: readonly (readonly string[])[], where: string): string[] {
  const r = s.apply?.runtime;
  if (!r?.environments) return [];
  return waves.flatMap((roots, i) => {
    const on = roots.filter((root) => runtimeCovers(r, environmentOf(root, s)));
    const off = roots.filter((root) => !on.includes(root));
    return on.length > 0 && off.length > 0
      ? [`${where}.apply.runtime.environments: wave ${i + 1} has roots that apply on a machine (${on.join(", ")}) and roots that apply on the forge's runner (${off.join(", ")}), and a wave applies in one place; put every root in one of environments, and let no root read the state of a root in a later one`]
      : [];
  });
}

/** `apply.when` as set, else a release where `promotion` orders the environments (config.ts `applyWhenOf`, which this file cannot import). */
const byRelease = (s: Pick<ProjectSettings, "apply" | "promotion">): boolean => (s.apply?.when ?? (Array.isArray(s.promotion) && s.promotion.length > 0 ? "release" : "merge")) === "release";

/** `apply.runtime.profile` against the environments: a map names each one, and two environments with identities of their own never share a machine's. */
function profileProblems(s: ProjectSettings, at: string): string[] {
  const every = isMap(s.environments) ? Object.entries(s.environments) : [];
  // apply.runtime.environments: the machine applies the covered environments alone.
  const environments = every.filter(([n]) => runtimeCovers(s.apply!.runtime!, n));
  const profile = (s.apply!.runtime as { profile?: unknown }).profile;
  const own = environments.filter(([, e]) => isMap(e) && e.oidc !== undefined).map(([n]) => n);
  const named = (names: readonly string[]): string => names.map((n) => `environments.${n}`).join(", ");
  // One covered environment has the one profile to itself.
  const alone = namedEnvironments(s.apply!.runtime) !== undefined && environments.length === 1;
  if (!isMap(profile)) return own.length > 0 && !alone ? [`${at}.profile: ${named(own)} ${own.length === 1 ? "has an identity of its own" : "have identities of their own"}, and the machine applies with its profile's; map each environment to a profile, such as { ${own[0]}: ${own[0]} }`] : [];
  const names = environments.map(([n]) => n);
  const out: string[] = [];
  const uncovered = Object.keys(profile).filter((n) => !names.includes(n) && every.some(([e]) => e === n));
  if (uncovered.length > 0) out.push(`${at}.profile names ${uncovered.join(", ")}, which ${at}.environments leaves on the forge's runner; name the profiles of the environments it covers`);
  const unknown = Object.keys(profile).filter((n) => !names.includes(n) && !uncovered.includes(n));
  if (unknown.length > 0) out.push(`${at}.profile names ${unknown.join(", ")}, which ${unknown.length === 1 ? "is" : "are"} not one of environments${names.length ? ` (${names.join(", ")})` : ""}`);
  const missing = names.filter((n) => !(n in profile));
  if (missing.length > 0) out.push(`${at}.profile names no profile for ${named(missing)}; a map names one for every environment${names.length < every.length ? " the runtime covers" : ""}`);
  const holder = new Map<unknown, [string, string]>();
  for (const [name, e] of environments) {
    if (!(name in profile)) continue;
    const { audience: _audience, ...identity } = isMap(e) && isMap(e.oidc) ? e.oidc : {};
    const key = JSON.stringify(identity);
    const held = holder.get(profile[name]);
    if (held === undefined) holder.set(profile[name], [name, key]);
    else if (held[1] !== key) out.push(`${at}.profile gives ${named([held[0], name])} the profile ${String(profile[name])}, and their identities differ; a machine applies with its profile's, so give each its own`);
  }
  return out;
}

/** What `apply.runtime` does not go with in the repo itself: roots that are not plain ones (`kind`, the repo's shape), and state migrations. */
export function applyRuntimeRepoProblems(s: Pick<ProjectSettings, "apply" | "promotion">, repo: { kind: string; migrations: boolean }, where: string): string[] {
  if (!s.apply?.runtime) return [];
  const at = `${where}.apply.runtime`;
  const shape = repo.kind === "roots" ? undefined : repo.kind !== "synth" ? RUNTIME_REFUSALS.shape : byRelease(s) ? undefined : RUNTIME_REFUSALS.synth;
  return [...(shape ? [`${at}: ${shape}`] : []), ...(repo.migrations ? [`${at}: ${RUNTIME_REFUSALS.migrations}`] : [])];
}

/** The runtime of the settings, when the waves apply on one. */
export const applyRuntimeOf = (s: Pick<ProjectSettings, "apply">): ApplyRuntimeSettings | undefined => s.apply?.runtime;

/** The profile's name for `environment`'s waves, or undefined for the runtime's default profile. */
export const profileFor = (r: Pick<ApplyRuntimeSettings, "profile">, environment?: string): string | undefined => (typeof r.profile === "string" ? r.profile : environment !== undefined ? r.profile?.[environment] : undefined);

/** Every profile `apply.runtime` names, each once; undefined stands for the runtime's default. */
const profilesOf = (r: ApplyRuntimeSettings): (string | undefined)[] => (isMap(r.profile) ? [...new Set(Object.values(r.profile))] : [r.profile]);

/** `runtime` as a spec's waves name it: the lexicon, and the profile of `environment`'s waves. */
export const waveRuntime = (r: ApplyRuntimeSettings, environment?: string): { name: string; profile?: string } => {
  const profile = profileFor(r, environment);
  return { name: r.on, ...(profile !== undefined ? { profile } : {}) };
};

/** The profile `apply.runtime` picks for `environment`, from the settings chant.config.ts holds under the lexicon's key: the named one, else its `defaultProfile`. */
export function runtimeProfile(r: ApplyRuntimeSettings, settings: unknown, environment?: string): Record<string, unknown> | undefined {
  return profileNamed(profileFor(r, environment), settings);
}

function profileNamed(given: string | undefined, settings: unknown): Record<string, unknown> | undefined {
  if (!isMap(settings)) return undefined;
  const name = given ?? settings.defaultProfile;
  const profile = typeof name === "string" && isMap(settings.profiles) ? settings.profiles[name] : undefined;
  return isMap(profile) ? profile : undefined;
}

/** What init says about a runtime the repo still has to set up: its profile in chant.config.ts, and the image the jobs and the machine run in. */
export function runtimeNotes(r: ApplyRuntimeSettings, o: { mine: boolean; profiles: unknown; image: boolean; forge: ForgeName; beforeMerge: boolean }): string[] {
  const out: string[] = [];
  for (const name of profilesOf(r)) {
    const profile = name !== undefined ? `profile ${name}` : "default profile";
    if (!o.mine && o.profiles === undefined) out.push(`apply.runtime is set and chant.config.ts is the repo's own: it needs ${JSON.stringify(r.on)} in its lexicons and the ${profile} under ${r.on}.profiles`);
    else if (!profileNamed(name, o.profiles)) out.push(`apply.runtime is set: write the ${profile} under ${r.on}.profiles in chant.config.ts, with the image and the identity the machine applies with; terragucci init keeps it`);
  }
  if (!o.image) out.push(`apply.runtime is set: the applying jobs load @intentius/chant-lexicon-${r.on}, so set image to one built FROM terragucci's that installs it`);
  if (r.secrets?.length) out.push(`apply.runtime.secrets: whoever holds ${r.secrets.join(", ")} can use the machine's identity, so keep ${r.secrets.length === 1 ? "it" : "them"} ${o.forge === "github" ? "in the environment the applying jobs run in, terragucci-apply or an environment's own, and nowhere else" : o.forge === "gitlab" ? "protected, masked and scoped to the environment the applying jobs run in, terragucci-apply or an environment's own" : "to this repository, with the default branch protected"}`);
  // GitLab gives a variable scoped to terragucci-forge to that environment's jobs alone. After a merge this job reads and records with the project token, and hands it to the machine.
  if (o.forge === "gitlab" && !o.beforeMerge) out.push("apply.runtime: the applying jobs use the project token, so add it for the environment they run in too, terragucci-apply or an environment's own");
  return out;
}

/** The secrets of `apply.runtime.secrets` that start a machine, by chant's rule (`startCredentialNames`): a git or forge token among them starts none. */
export const startNames = (r: Pick<ApplyRuntimeSettings, "secrets"> | undefined): string[] => startCredentialNames(Object.fromEntries((r?.secrets ?? []).map((s) => [s, `$${s}`])));

/**
 * The variables the applying jobs alone get: each secret of
 * `apply.runtime.secrets` under its name, and the job's own token as
 * `CHANT_GIT_TOKEN`, with which the machine clones the repository and pushes
 * its record to `chant/lifecycle`. A CodeBuild build reads a token its
 * profile names, so `aws` gets none. GitLab hands every job the project's
 * variables, so there only the git token is named.
 *
 * Before a merge (`beforeMerge`) no git token is named here. The machine
 * clones with `CHANT_GIT_READ_TOKEN`: on GitHub chant's applying job hands it
 * the job's token, held to `contents: read`; on GitLab and Forgejo a private
 * repository lists one of its own in `apply.runtime.secrets`.
 */
export function runtimeVariables(r: ApplyRuntimeSettings, forge: ForgeName, tokenEnv: string | undefined, beforeMerge = false): Record<string, string> {
  const secrets = r.secrets ?? [];
  const git: Record<string, string> = beforeMerge || r.on === "aws" || secrets.includes(GIT_TOKEN_VARIABLE) ? {} : { [GIT_TOKEN_VARIABLE]: forge === "gitlab" ? `$${tokenEnv ?? "GITLAB_TOKEN"}` : "${{ github.token }}" };
  return { ...(forge === "gitlab" ? {} : Object.fromEntries(secrets.map((s) => [s, `\${{ secrets.${s} }}`]))), ...git };
}
