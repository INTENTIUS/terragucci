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
 * This file holds the key's shape, what it does not go with, and what the
 * applying jobs are given to start a machine. It imports types only from
 * config.ts, which uses it.
 */
import type { ForgeName, ProjectSettings } from "./config";

/** chant's runtimes that run a wave, each a machine of its own per run. */
export const APPLY_RUNTIMES = ["fly", "k8s", "aws"] as const;
export type ApplyRuntimeName = (typeof APPLY_RUNTIMES)[number];

export interface ApplyRuntimeSettings {
  /** The lexicon whose runtime starts the machines, one `chant.config.ts` lists. */
  name: ApplyRuntimeName;
  /** The runtime's profile in `chant.config.ts`: the machine's identity, image and region. Default: the runtime's own default profile. */
  profile?: string;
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

export const APPLY_RUNTIME_KEYS = ["name", "profile", "secrets", "role", "issuer"] as const;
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

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The problems with `apply.runtime`'s own shape. */
export function applyRuntimeProblems(v: unknown, where: string): string[] {
  if (!isMap(v)) return [`${where} must be a map (settings: ${APPLY_RUNTIME_KEYS.join(", ")})`];
  const out: string[] = [];
  for (const k of Object.keys(v)) if (!(APPLY_RUNTIME_KEYS as readonly string[]).includes(k)) out.push(`${where}.${k} is not a setting (settings: ${APPLY_RUNTIME_KEYS.join(", ")})`);
  if (!(APPLY_RUNTIMES as readonly unknown[]).includes(v.name)) out.push(`${where}.name must be one of ${APPLY_RUNTIMES.join(", ")}`);
  if (v.profile !== undefined && !(typeof v.profile === "string" && RUNTIME_PROFILE.test(v.profile))) out.push(`${where}.profile must name a profile of chant.config.ts: letters, digits, ".", "_" and "-"`);
  if (v.secrets !== undefined) {
    if (!Array.isArray(v.secrets) || v.secrets.length === 0 || !v.secrets.every((s) => typeof s === "string" && SECRET.test(s))) out.push(`${where}.secrets must list the secrets that start a machine, such as [FLY_API_TOKEN]`);
    else if (new Set(v.secrets).size !== v.secrets.length) out.push(`${where}.secrets names a secret twice`);
  }
  if (v.role !== undefined) {
    if (typeof v.role !== "string" || !/^arn:aws[\w-]*:iam::\d{12}:role\/\S+$/.test(v.role)) out.push(`${where}.role must be an AWS role ARN, such as arn:aws:iam::123456789012:role/start-apply`);
    else if (v.name !== "aws") out.push(`${where}.role is the role that starts a CodeBuild build, and ${where}.name is ${String(v.name)}; drop role`);
  }
  if (v.issuer !== undefined) {
    if (v.name === "aws") out.push(`${where}.issuer: a CodeBuild build takes its project's service role and presents no token; drop issuer`);
    else if (typeof v.issuer !== "string" || !(v.name === "fly" ? FLY_ISSUER : RUNTIME_ISSUER).test(v.issuer)) out.push(`${where}.issuer must be ${v.name === "fly" ? "https://oidc.fly.io/<organization>" : "the cluster's OIDC issuer, an https URL"}`);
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
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const at = (v: unknown, ...path: string[]): unknown => path.reduce<unknown>((o, k) => (isMap(o) ? o[k] : undefined), v);

/** {@link RuntimeIdentity} from the profile as chant.config.ts has it (undefined when it is not readable) and the machines of the waves. */
export function runtimeIdentity(r: ApplyRuntimeSettings, profile: Record<string, unknown> | undefined, machines: readonly Omit<RuntimeMachine, "subject">[]): RuntimeIdentity {
  if (r.name === "aws") return { issuer: null, project: text(profile?.project) ?? "<project>", machines: machines.map((m) => ({ ...m, subject: null })) };
  if (r.name === "k8s") {
    const account = `system:serviceaccount:${text(at(profile, "run", "namespace")) ?? "<namespace>"}:${text(at(profile, "run", "serviceAccount")) ?? (profile ? "default" : "<account>")}`;
    return { issuer: r.issuer ?? "https://<cluster-issuer>", project: null, machines: machines.map((m) => ({ ...m, subject: account })) };
  }
  const org = r.issuer ? FLY_ISSUER.exec(r.issuer)?.[1] : undefined;
  const app = text(profile?.app) ?? "<app>";
  const roleArn = text(at(profile, "identity", "aws", "roleArn"));
  const gcpServiceAccount = text(at(profile, "identity", "gcp", "serviceAccount"));
  return {
    issuer: `https://oidc.fly.io/${org ?? "<org>"}`,
    project: null,
    machines: machines.map((m) => ({ ...m, subject: `${org ?? "<org>"}:${app}:${m.name}` })),
    ...(roleArn ? { roleArn } : {}),
    ...(gcpServiceAccount ? { gcpServiceAccount } : {}),
  };
}

/** Why `apply.runtime` is refused beside each setting that applies in a job of the forge, or gives a root an identity the machine's profile does not hold. */
export const RUNTIME_REFUSALS = {
  pullRequest: "an open pull request applies in the forge's own jobs; set apply.when to merge, or drop apply.runtime",
  prow: "runtime: prow applies in Prow's own pods; drop one of the two",
  resume: "on GitHub and Forgejo the resume job applies every wave in one job of the forge; leave apply.resume unset and run the waiting wave's job again once it is approved",
  ephemeral: "a pull request's copies apply in one job of the forge with the apply identities; drop ephemeral or apply.runtime",
  shape: "the machine checks out the repository and applies the roots it finds there, so apply.runtime takes plain roots, each committed as it is applied; drop apply.runtime",
  roles: "every wave applies with the identity of the one runtime profile; give the roots one identity, or drop apply.runtime",
  azure: "the applying jobs start a machine and sign in to no cloud, and identity.azure signs in inside each job; drop apply.runtime",
  migrations: "a state migration runs in the wave's deciding job, which holds the plan identities; take migrations/ out once every migration ran, or drop apply.runtime",
} as const;

/**
 * What `apply.runtime` does not go with, once the settings are whole. `where`
 * names the settings, as every other problem does. `apply.when: release` is
 * refused with the other settings only a merge's waves carry
 * (mergeOnlySettings), and the roots' shape as the repo has it where the
 * repo is read (init, config check).
 */
export function applyRuntimeNeeds(s: ProjectSettings, where: string): string[] {
  if (!isMap(s.apply) || !isMap(s.apply.runtime)) return [];
  const at = `${where}.apply.runtime`;
  const out: string[] = [];
  const no = (why: string): void => void out.push(`${at}: ${why}`);
  if (s.apply.when === "pull-request") no(RUNTIME_REFUSALS.pullRequest);
  if (s.runtime === "prow") no(RUNTIME_REFUSALS.prow);
  if (s.apply.resume !== undefined && s.forge !== undefined && s.forge !== "gitlab") no(RUNTIME_REFUSALS.resume);
  if (s.ephemeral !== undefined) no(RUNTIME_REFUSALS.ephemeral);
  if (s.terragrunt !== undefined || s.atmos !== undefined || s.synth !== undefined) no(RUNTIME_REFUSALS.shape);
  if (isMap(s.oidc)) {
    if (s.oidc.azure !== undefined) no(RUNTIME_REFUSALS.azure);
    const byRoot = [s.oidc.roles, (s.oidc.gcp as { roles?: unknown } | undefined)?.roles].some((r) => isMap(r) && Object.keys(r).length > 0);
    if (byRoot) no(RUNTIME_REFUSALS.roles);
  }
  // A start token is as powerful as the role the machine holds, so no other job is given it.
  const start = Array.isArray(s.apply.runtime.secrets) ? s.apply.runtime.secrets : [];
  const passed = start.filter((n) => isMap(s.pass) && Array.isArray(s.pass.secrets) && s.pass.secrets.includes(n));
  if (passed.length > 0) out.push(`${at}.secrets: ${passed.join(", ")} ${passed.length === 1 ? "is" : "are"} in ${where}.pass.secrets too, which gives every plan job the token that starts the machine; name it in one place, here`);
  const own = isMap(s.environments) ? Object.entries(s.environments).filter(([, e]) => isMap(e) && e.oidc !== undefined).map(([n]) => n) : [];
  if (own.length > 0) out.push(`${at}: ${own.map((n) => `environments.${n}`).join(", ")} ${own.length === 1 ? "has" : "have"} an identity of its own, and ${RUNTIME_REFUSALS.roles}`);
  return out;
}

/** What `apply.runtime` does not go with in the repo itself: roots a command writes (`kind`, the repo's shape), and state migrations. */
export function applyRuntimeRepoProblems(s: Pick<ProjectSettings, "apply">, repo: { kind: string; migrations: boolean }, where: string): string[] {
  if (!s.apply?.runtime) return [];
  const at = `${where}.apply.runtime`;
  return [...(repo.kind === "roots" ? [] : [`${at}: ${RUNTIME_REFUSALS.shape}`]), ...(repo.migrations ? [`${at}: ${RUNTIME_REFUSALS.migrations}`] : [])];
}

/** The runtime of the settings, when the waves of a merge apply on one. */
export const applyRuntimeOf = (s: Pick<ProjectSettings, "apply">): ApplyRuntimeSettings | undefined => s.apply?.runtime;

/** `runtime` as the committed spec's waves name it: the lexicon and its profile. */
export const waveRuntime = (r: ApplyRuntimeSettings): { name: string; profile?: string } => ({ name: r.name, ...(r.profile !== undefined ? { profile: r.profile } : {}) });

/** The profile `apply.runtime` picks, from the settings chant.config.ts holds under the lexicon's key: the named one, else its `defaultProfile`. */
export function runtimeProfile(r: ApplyRuntimeSettings, settings: unknown): Record<string, unknown> | undefined {
  if (!isMap(settings)) return undefined;
  const name = r.profile ?? settings.defaultProfile;
  const profile = typeof name === "string" && isMap(settings.profiles) ? settings.profiles[name] : undefined;
  return isMap(profile) ? profile : undefined;
}

/** What init says about a runtime the repo still has to set up: its profile in chant.config.ts, and the image the jobs and the machine run in. */
export function runtimeNotes(r: ApplyRuntimeSettings, o: { mine: boolean; profiles: unknown; image: boolean; forge: ForgeName }): string[] {
  const out: string[] = [];
  const profile = r.profile !== undefined ? `profile ${r.profile}` : "default profile";
  if (!o.mine && o.profiles === undefined) out.push(`apply.runtime is set and chant.config.ts is the repo's own: it needs ${JSON.stringify(r.name)} in its lexicons and the ${profile} under ${r.name}.profiles`);
  else if (!runtimeProfile(r, o.profiles)) out.push(`apply.runtime is set: write the ${profile} under ${r.name}.profiles in chant.config.ts, with the image and the identity the machine applies with; terragucci init keeps it`);
  if (!o.image) out.push(`apply.runtime is set: the applying jobs load @intentius/chant-lexicon-${r.name}, so set image to one built FROM terragucci's that installs it`);
  if (r.secrets?.length) out.push(`apply.runtime.secrets: whoever holds ${r.secrets.join(", ")} can use the machine's identity, so keep ${r.secrets.length === 1 ? "it" : "them"} ${o.forge === "github" ? "in the apply jobs' protected environment" : o.forge === "gitlab" ? "protected, masked and scoped to the apply jobs' environment" : "to this repository, with the default branch protected"}`);
  return out;
}

/**
 * The variables the applying jobs alone get: each secret of
 * `apply.runtime.secrets` under its name, and the job's own token as
 * `CHANT_GIT_TOKEN`, with which the machine clones the repository and pushes
 * its record to `chant/lifecycle`. A CodeBuild build reads a token its
 * profile names, so `aws` gets none. GitLab hands every job the project's
 * variables, so there only the git token is named.
 */
export function runtimeVariables(r: ApplyRuntimeSettings, forge: ForgeName, tokenEnv: string | undefined): Record<string, string> {
  const secrets = r.secrets ?? [];
  const git: Record<string, string> = r.name === "aws" || secrets.includes(GIT_TOKEN_VARIABLE) ? {} : { [GIT_TOKEN_VARIABLE]: forge === "gitlab" ? `$${tokenEnv ?? "GITLAB_TOKEN"}` : "${{ github.token }}" };
  return { ...(forge === "gitlab" ? {} : Object.fromEntries(secrets.map((s) => [s, `\${{ secrets.${s} }}`]))), ...git };
}
