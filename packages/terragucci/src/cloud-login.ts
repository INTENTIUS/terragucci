/**
 * The generated jobs' cloud logins, and the two things chant's `applyStage`
 * (`@intentius/chant/ci-apply-stage`) gives a job that takes an identity a
 * pull request's plan must not: on GitHub the deployment environment it
 * declares, and on GitLab and Forgejo the audience of its token. Every call
 * of applyStage in terragucci is here ({@link appliedLogin},
 * {@link jobEnvironment} and {@link startEnvironment}); the wave and promote jobs get theirs from chant's
 * generators, which call it themselves. ./identities.ts builds each job's
 * trust from the same two functions.
 *
 *   apply      the wave, promote, action and resumed action jobs:
 *              `terragucci-apply`, or `<audience>/apply`
 *   ephemeral  the jobs of a pull request's copy: `terragucci-review`, or
 *              `<audience>/review`, with `identity.ephemeral`'s identities
 */
import { applyStage } from "@intentius/chant/ci-apply-stage";
import { TRADE_SPEC_ENV, type CloudTradeSpec } from "@intentius/chant/ci-identity";
import { PLAN_IDENTITY_KEY, splitPlanIdentity } from "@intentius/chant/ci-identity-handover";
import { cloudLogin, type CloudLoginSpec } from "@intentius/chant/ci-login";
import type { OpEnvironment } from "@intentius/chant/lexicon";
import { gitlabStartEnvironment } from "@intentius/chant-lexicon-gitlab/components/generate-pipeline-promote";
import { TERRAGUCCI_WORDS } from "./ci-words";
import { rootRoles } from "./cloud-identity";
import type { AudienceStage, ForgeName, OidcSettings, RolePair } from "./config";
import { applyTrade, planTrade } from "./product-plan";

/** The kinds of job that take an identity of their own: chant's stage names, with a pull request's copy apart. */
export type LoginStage = "plan" | "apply" | "ephemeral";

const AUDIENCE = "sts.amazonaws.com";

/** The AWS token's audience for a job of `stage`: `oidc.audience` as a string for every job, or its map's entry for the stage, else `sts.amazonaws.com`. */
export function stageAudience(oidc: OidcSettings | undefined, stage: AudienceStage): string {
  const a = oidc?.audience;
  if (a === undefined) return AUDIENCE;
  return typeof a === "string" ? a : (a[stage] ?? AUDIENCE);
}

/**
 * The audiences of a job that applies, as chant's trade and login take them:
 * the stage's own, and `applyAudience` when the config names one for the
 * apply alone (`oidc.audience.apply`, or `own`, an environment's
 * `oidc.audience`), which such a job's token then carries as it is. An
 * audience another stage's token carries too is not the apply's own, and
 * chant adds to it.
 */
export function applyAudiences(oidc: OidcSettings | undefined, own?: string): { audience: string; applyAudience?: string } {
  const named = own ?? (typeof oidc?.audience === "object" ? oidc.audience.apply : undefined);
  const shared = named === undefined || named === stageAudience(oidc, "plan") || named === stageAudience(oidc, "drift");
  return { audience: own ?? stageAudience(oidc, "apply"), ...(shared ? {} : { applyAudience: named }) };
}

/** The audience GCP's Workload Identity Federation accepts by default: the provider's full name. */
export const gcpAudience = (provider: string): string => `https://iam.googleapis.com/${provider}`;

/** The audience Entra ID accepts on a federated credential in the public cloud; `oidc.azure.audience` names a sovereign cloud's. */
export const AZURE_AUDIENCE = "api://AzureADTokenExchange";

/** Whether `oidc` names AWS roles: a pair for every root, or roles by root glob. */
const hasAws = (oidc: OidcSettings | undefined): boolean => Boolean((oidc?.plan_role && oidc.apply_role) || hasRootRoles(oidc));

const hasRootRoles = (oidc: OidcSettings | undefined): boolean => Boolean(oidc?.roles && Object.keys(oidc.roles).length > 0);

/**
 * `oidc` as the pipeline's steps log in with it. `terragruntToken`: a
 * Terragrunt repo's `credentials` name roles and `oidc` names no AWS role,
 * so the login writes the AWS token file alone, which the auth provider
 * assumes each unit's role with.
 */
export type LoginOidc = OidcSettings & { terragruntToken?: boolean };

/** `oidc`, with the AWS token file alone added when a Terragrunt repo's `credentials` need it and `oidc` names no AWS role. */
export function withTerragruntToken(oidc: OidcSettings | undefined, credentials: Record<string, RolePair> | undefined): LoginOidc | undefined {
  return credentials && Object.keys(credentials).length > 0 && !hasAws(oidc) ? { ...(oidc ?? {}), terragruntToken: true } : oidc;
}

/** The glob rules of one stage, as chant's login takes a cloud's `targets`. */
const loginTargets = <K extends string>(roles: Record<string, RolePair> | undefined, stage: "plan" | "apply", key: K): Array<{ targets: string[] } & Record<K, string>> | undefined =>
  roles && Object.keys(roles).length > 0 ? rootRoles(roles, stage).map(([glob, id]) => ({ targets: [glob], [key]: id }) as { targets: string[] } & Record<K, string>) : undefined;

/**
 * A stage's identities as chant's login spec (`@intentius/chant/ci-login`):
 * the AWS role, the GCP service account and the Azure client `oidc` names
 * for it, and with `roles` (under `oidc`, `gcp` or `azure`) the stage's
 * identities by root glob as each cloud's `targets`, which chant writes to
 * the CHANT_CLOUD_TARGETS file and rootRoleEnv hands each root (chant's
 * targetCloudEnv). Drift takes the plan identities. The AWS token carries
 * the audience of `audienceStage`, the job's stage (jobStage): drift's for
 * drift, and apply's for confirm, which plans with the plan identities from
 * an apply job. `oidc.gcp.token_url` is chant's `stsEndpoint`.
 */
export function loginSpec(oidc: LoginOidc | undefined, stage: "plan" | "apply", session: string, audienceStage: AudienceStage = stage): CloudLoginSpec {
  if (!oidc) return {};
  const plan = stage === "plan";
  const spec: CloudLoginSpec = {};
  if (hasAws(oidc) || oidc.terragruntToken) {
    const role = hasAws(oidc) ? (plan ? oidc.plan_role : oidc.apply_role) : undefined;
    const targets = loginTargets(oidc.roles, stage, "role");
    spec.aws = { ...(role ? { role } : {}), ...(targets ? { targets } : {}), ...(plan ? { audience: stageAudience(oidc, audienceStage) } : applyAudiences(oidc)), sessionName: session };
  }
  if (oidc.gcp) {
    const targets = loginTargets(oidc.gcp.roles, stage, "serviceAccount");
    spec.gcp = {
      provider: oidc.gcp.workload_identity_provider,
      serviceAccount: plan ? oidc.gcp.plan_service_account : oidc.gcp.apply_service_account,
      ...(targets ? { targets } : {}),
      ...(oidc.gcp.token_url ? { stsEndpoint: oidc.gcp.token_url } : {}),
    };
  }
  if (oidc.azure) {
    const targets = loginTargets(oidc.azure.roles, stage, "clientId");
    spec.azure = {
      tenantId: oidc.azure.tenant_id,
      clientId: plan ? oidc.azure.plan_client_id : oidc.azure.apply_client_id,
      subscriptionId: oidc.azure.subscription_id,
      ...(targets ? { targets } : {}),
      ...(oidc.azure.audience ? { audience: oidc.azure.audience } : {}),
    };
  }
  return spec;
}

/** The deployment environment a job that applies declares: on GitHub `named`, or chant's for the product when the job takes a cloud identity. */
export function jobEnvironment(forge: ForgeName, review: boolean, cloud: boolean, named?: string): OpEnvironment | undefined {
  // applyStage reads whether the job takes a cloud, not which.
  const some: CloudTradeSpec | undefined = cloud ? { aws: { region: "-", audience: "-" } } : undefined;
  return applyStage(forge, some, { product: TERRAGUCCI_WORDS.product, review, ...(named !== undefined && forge !== "forgejo" ? { environment: { name: named } } : {}) }).environment;
}

/**
 * `apply.runtime`: the forge environment chant's generators run a job that
 * starts a machine in, which holds what starts it: `named`, else
 * `terragucci-apply`. A GitLab promote's (`promotes`) is `<named>-apply`,
 * since the jobs that decide run in `named`. Forgejo has none.
 */
export function startEnvironment(forge: ForgeName, named?: string, promotes = false): string | undefined {
  if (forge === "gitlab" && promotes) return gitlabStartEnvironment(TERRAGUCCI_WORDS.product, named);
  return applyStage(forge, undefined, { product: TERRAGUCCI_WORDS.product, starts: true, ...(named !== undefined && forge !== "forgejo" ? { environment: { name: named } } : {}) }).environment?.name;
}

/** `spec` as a job that applies on `forge` logs in with it: chant's audience for the stage. The audiences the login fills in are filled here first, since the stage's is made from them. */
export function appliedLogin(forge: ForgeName, spec: CloudLoginSpec, review = false): CloudLoginSpec {
  const filled = {
    ...(spec.aws ? { aws: { ...spec.aws, audience: spec.aws.audience ?? AUDIENCE } } : {}),
    ...(spec.gcp ? { gcp: { ...spec.gcp, audience: spec.gcp.audience ?? gcpAudience(spec.gcp.provider) } } : {}),
    ...(spec.azure ? { azure: { ...spec.azure, audience: spec.azure.audience ?? AZURE_AUDIENCE } } : {}),
  } as CloudTradeSpec;
  const { cloud } = applyStage(forge, filled, { product: TERRAGUCCI_WORDS.product, review });
  // The login takes one audience; the apply's own has done its work.
  return Object.fromEntries(Object.entries(cloud ?? {}).map(([k, v]) => { const { applyAudience: _, ...rest } = v as Record<string, unknown>; return [k, rest]; })) as CloudLoginSpec;
}

/**
 * A stage's login spec on `forge`: loginSpec's, with the apply's audience
 * (appliedLogin) where the job takes the apply identities. `confirm` asks
 * for the apply stage's audience with the plan identities, and keeps it as
 * it is.
 */
export function stageLogin(forge: ForgeName, oidc: LoginOidc | undefined, stage: "plan" | "apply", session: string, audienceStage: AudienceStage = stage): CloudLoginSpec {
  const spec = loginSpec(oidc, stage, session, audienceStage);
  return stage === "apply" && Object.keys(spec).length > 0 ? appliedLogin(forge, spec) : spec;
}

/**
 * A step's cloud login, chant's (chant issues 4788, 4912 and 4930): per
 * cloud the forge's OIDC token in a file of its own and the variables the
 * cloud's tools read, in the step that runs them. On GitHub and Forgejo the
 * step logs in once, then starts again from its first line without the
 * token-request variables (ACTIONS_ID_TOKEN_REQUEST_URL and _TOKEN), so the
 * change's code (the synth command among it) and the binary cannot ask for
 * another token, on Forgejo the run's runtime token among them: the lines
 * go before any of that code (loginFirst), and a line above them that must
 * run once goes in onceBeforeLogin. On GitLab the job's `id_tokens` are read
 * and unset where the lines stand (loginInline). Nothing when the stage
 * names no identity.
 */
export function cloudLoginLines(forge: ForgeName, oidc: LoginOidc | undefined, stage: "plan" | "apply", session: string, audienceStage: AudienceStage = stage): string[] {
  const spec = stageLogin(forge, oidc, stage, session, audienceStage);
  if (Object.keys(spec).length === 0) return [];
  return cloudLogin(forge, spec, forge === "gitlab" ? { sameStep: true } : { restart: true }).steps.flatMap((s) => s.run);
}

/** A GitLab job's `id_tokens:` for a stage's login, each `{ aud }`; none when the stage names no identity. */
export function loginIdTokens(oidc: LoginOidc | undefined, stage: "plan" | "apply", audienceStage: AudienceStage = stage): Record<string, { aud: string }> {
  return idTokensOf(stageLogin("gitlab", oidc, stage, "terragucci", audienceStage));
}

const idTokensOf = (spec: CloudLoginSpec): Record<string, { aud: string }> =>
  Object.keys(spec).length === 0 ? {} : Object.fromEntries(Object.entries(cloudLogin("gitlab", spec).idTokens).map(([v, aud]) => [v, { aud }]));

// ── a pull request's copy ──────────────────────────────────────────────────

/** `oidc` as the jobs that apply or destroy a pull request's copy take it: in each cloud `ephemeral` names an identity for, that one for every root. */
export function ephemeralOidc(oidc: OidcSettings | undefined): OidcSettings | undefined {
  const own = oidc?.ephemeral;
  if (!oidc || !own) return oidc;
  const { roles, plan_role, apply_role, ...rest } = oidc;
  return {
    ...rest,
    ...(own.aws ? { plan_role: own.aws, apply_role: own.aws } : { ...(roles ? { roles } : {}), ...(plan_role ? { plan_role } : {}), ...(apply_role ? { apply_role } : {}) }),
    ...(oidc.gcp && own.gcp ? { gcp: { ...without(oidc.gcp, "roles"), apply_service_account: own.gcp } } : {}),
    ...(oidc.azure && own.azure ? { azure: { ...without(oidc.azure, "roles"), apply_client_id: own.azure } } : {}),
  };
}

const without = <T extends object, K extends keyof T>(o: T, key: K): Omit<T, K> => {
  const { [key]: _, ...rest } = o;
  return rest;
};

/** The login of a job of a pull request's copy, which runs that pull request's code. */
export interface EphemeralLogin {
  /** The step's lines, above the pull request's code. */
  lines: string[];
  /** GitLab's `id_tokens:`. */
  idTokens: Record<string, { aud: string }>;
  /** A Terragrunt repo's unit roles the step sets up its auth provider with, and whether they are traded already. */
  credentials?: Record<string, RolePair>;
  traded: boolean;
  /** Forgejo: what the job before this one trades for or asks for, since this job may ask for no token ({@link splitIdentity}). */
  handed?: { trade?: CloudTradeSpec; idTokens?: Record<string, string> };
}

/**
 * How the jobs of a pull request's copy log in. The login trades the job's
 * token for each cloud's short-lived credentials itself (chant's `keys`), so
 * no file holds a token while the pull request's code runs. With
 * `oidc.azure` the azurerm provider reads the token from a file, so Azure's
 * stays in one: the apply identity's trust refuses that token.
 *
 * Forgejo's token names no job, and a job that may ask for one picks its
 * audience, so there the job before it takes the identity
 * ({@link splitIdentity}): it trades, or with `oidc.azure` hands on tokens of
 * this stage's audience, which the login here reads in place of asking.
 */
export function ephemeralLogin(forge: ForgeName, stage: "plan" | "ephemeral", o: { oidc: OidcSettings | undefined; credentials?: Record<string, RolePair>; env: Record<string, string> }): EphemeralLogin {
  const plans = stage === "plan";
  const oidc = plans ? o.oidc : ephemeralOidc(o.oidc);
  // A role of the copies' own is every unit's too.
  const credentials = !plans && o.oidc?.ephemeral?.aws ? undefined : o.credentials;
  const session = "terragucci-ephemeral";
  const trade = plans ? planTrade(oidc, credentials, undefined, o.env, stageAudience(oidc, "plan")) : applyTrade(oidc, credentials, undefined, o.env, stageAudience(oidc, "apply"));
  let spec: CloudLoginSpec = trade ? { ...trade, ...(trade.aws ? { aws: { ...trade.aws, sessionName: session } } : {}) } as CloudLoginSpec : loginSpec(withTerragruntToken(oidc, credentials), plans ? "plan" : "apply", session);
  if (Object.keys(spec).length === 0) return { lines: [], idTokens: {}, traded: false, ...(credentials ? { credentials } : {}) };
  if (!plans) spec = appliedLogin(forge, spec, true);
  let keys: true | ("aws" | "gcp")[] = true;
  if (!trade) {
    // The keys and the token files write one targets file, so with Azure clients by root glob the other clouds' globs keep files too.
    const shares = Boolean(spec.azure?.targets?.length);
    keys = (["aws", "gcp"] as const).filter((c) => spec[c] !== undefined && !(shares && spec[c]!.targets?.length) && !(c === "aws" && !spec.aws!.role && !spec.aws!.targets?.length));
    if (keys.includes("aws") && spec.aws!.targets?.length) spec.aws = { ...spec.aws!, region: o.env.AWS_REGION || o.env.AWS_DEFAULT_REGION || "us-east-1" };
  }
  const rest = { traded: trade !== undefined, ...(credentials ? { credentials } : {}) };
  if (forge === "forgejo" && trade) {
    const { aws, ...others } = spec;
    const { sessionName: _, ...own } = aws ?? {};
    return { lines: [], idTokens: {}, handed: { trade: { ...others, ...(aws ? { aws: own } : {}) } as CloudTradeSpec }, ...rest };
  }
  const handed = forge === "forgejo" ? { handed: { idTokens: cloudLogin("gitlab", spec).idTokens } } : {};
  const restart = handed.handed ? { also: Object.keys(handed.handed.idTokens) } : true;
  const lines = cloudLogin(forge, spec, forge === "gitlab" ? { sameStep: true, keys } : { restart, keys }).steps.flatMap((s) => s.run);
  return { lines, idTokens: forge === "gitlab" ? idTokensOf(spec) : {}, ...handed, ...rest };
}

/**
 * A Forgejo job that runs a pull request's code, as chant's two
 * (`@intentius/chant/ci-identity-handover`): `<job>-identity`, which may ask
 * for tokens, checks nothing out and hands the credentials on, and the job,
 * which may ask for none. `job` has plain steps. The identity job gets none
 * of the job's variables.
 */
export function splitIdentity(name: string, job: Record<string, unknown>, handed: NonNullable<EphemeralLogin["handed"]>): Array<[string, Record<string, unknown>]> {
  const trade = handed.trade ? [{ env: { [TRADE_SPEC_ENV]: JSON.stringify(handed.trade) } }] : [];
  const both = splitPlanIdentity({ [name]: { ...job, steps: [...trade, ...(job.steps as unknown[])], [PLAN_IDENTITY_KEY]: { ...(handed.idTokens ? { idTokens: handed.idTokens } : {}) } } });
  return Object.entries(both).map(([n, j]) => {
    if (n === name) return [n, j as Record<string, unknown>];
    const { env: _, ...identity } = j as Record<string, unknown>;
    return [n, { ...identity, "enable-openid-connect": true }];
  });
}
