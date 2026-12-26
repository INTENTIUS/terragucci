/**
 * The pipeline's jobs for a Terragrunt repo. The jobs are the same three as
 * for plain roots; what they run differs:
 *
 * check  `terragrunt hcl fmt --check`, `terragrunt hcl validate --inputs`, and
 *        `terragucci check-pins` for `modules.require: attested`. With
 *        `sources:`, `terragucci check-sources --units` before the validate,
 *        which fetches each unit's source.
 * plan   `terragucci stage tf-plan --terragrunt`: one `run --all` per wave.
 * apply  `terragucci stage tf-apply --terragrunt`, one job per wave: a wave
 *        is one dependency layer of the units, cut from `terragrunt find`
 *        when the job runs. The wave's units planned with one `run --all`,
 *        each plan saved, the wave's gate decided on their set digest, then
 *        the saved plans applied with one `run --all` over exactly those
 *        units. The last job runs with `--rest`, so a layer added after init
 *        wrote the pipeline applies there, behind its own gate.
 *
 * Every job runs Terragrunt with `TG_NON_INTERACTIVE`, `TG_PARALLELISM`, the
 * project's binary as `TG_TF_PATH`, and Terragrunt's provider cache. Sources
 * and providers live under `.terragrunt-cache/` at the repo root, which the
 * forge caches between runs and Terragrunt's discovery skips.
 *
 * Credentials: with `oidc`, every unit runs as its role. With
 * `terragrunt.credentials`, a generated auth-provider-cmd
 * (`terragucci auth-provider`) gives each unit the plan or apply role its
 * path maps to, over the job's OIDC token. A unit that sets its own
 * `iam_role` keeps it, and Terragrunt gets the token to assume it with.
 * terragucci never sets `TG_IAM_ASSUME_ROLE`.
 */
import { FMT_FINDING } from "./fmt";
import { excludeFilter, TERRAGRUNT_DISCOVERY_EXCLUDES } from "@intentius/chant-lexicon-terraform/terragrunt/units";
import type { Binary, ForgeName, RolePair } from "./config";
import type { Tool } from "./install";
import { ROLES_ENV, rolesFor } from "./terragrunt";
import { NO_FETCH_FROM_STATE } from "./tg-preview";
import { CACHE_RESTORE, CACHE } from "./action-pins";

export interface TerragruntPipelineInput {
  /** The Terragrunt release the jobs run. */
  version: string;
  parallelism: number;
  /** Unit globs discovery leaves out, beside catalog templates and the module cache. */
  exclude: string[];
  /** Plan and apply roles by unit glob, through the generated auth-provider-cmd. */
  credentials?: Record<string, RolePair>;
  /** The repo has explicit stacks: the check job generates their units before it validates them. */
  stacks?: boolean;
  /** `generate` is set: the check job runs `terragucci generate --check`, which refuses a terragucci.hcl out of line with terragucci.yml. */
  generate?: boolean;
  /** `sources` is set: the check job runs `terragucci check-sources --units` before its validate fetches any unit's source. */
  sources?: boolean;
  /** `image.mirror` is set: the check job runs `terragucci check-mirror` first, as a plain repo's does. */
  mirror?: boolean;
}

/** Where sources and providers are kept: under the repo, in a directory Terragrunt's discovery skips. */
export const TG_CACHE_DIR = ".terragrunt-cache";

const sh = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** The variables every Terragrunt job gets. */
export function terragruntJobEnv(binary: Binary, tg: TerragruntPipelineInput): Record<string, string> {
  return {
    TG_TF_PATH: binary,
    TG_NON_INTERACTIVE: "true",
    TG_PARALLELISM: String(tg.parallelism),
    TG_PROVIDER_CACHE: "1",
    // Terragrunt 1.2 reads an upstream's outputs straight from its s3, gcs or azurerm state, past TG_TF_PATH; a preview hands
    // each unit its upstream's planned outputs through TG_TF_PATH, so every job reads them through the binary.
    [NO_FETCH_FROM_STATE]: "true",
  };
}

/** Shell that points Terragrunt's downloads and provider cache at the cached directory. */
export function cacheExports(): string {
  return `export TG_DOWNLOAD_DIR="$PWD/${TG_CACHE_DIR}/sources" TG_PROVIDER_CACHE_DIR="$PWD/${TG_CACHE_DIR}/providers"`;
}

/**
 * The tools a job installs because the image does not carry them at the
 * versions asked for. `carried` is what the job's image holds: the Terragrunt
 * image carries Terragrunt and tofu, the choudoufu image choudoufu alone.
 */
export function terragruntInstalls(
  binary: Binary,
  binaryVersion: string,
  tgVersion: string,
  carried: Partial<Record<"tofu" | "terragrunt" | "choudoufu", string>>,
): { tool: Tool; version: string }[] {
  const out: { tool: Tool; version: string }[] = [];
  if (tgVersion !== carried.terragrunt) out.push({ tool: "terragrunt", version: tgVersion });
  if (binaryVersion !== carried[binary as keyof typeof carried]) out.push({ tool: binary, version: binaryVersion });
  return out;
}

const filters = (exclude: string[]): string =>
  [...TERRAGRUNT_DISCOVERY_EXCLUDES, ...exclude].map((g) => `--filter ${sh(excludeFilter(g))}`).join(" ");

export function terragruntCheckScript(tg: TerragruntPipelineInput, binary: Binary): string {
  return [
    "set -eu",
    cacheExports(),
    // The modules units call are plain Terraform: the binary formats them, Terragrunt formats its own files.
    // Formatting found exits FMT_FINDING, which starts chant's commit job (chant#4749).
    `${binary} fmt -check -recursive -diff . || exit ${FMT_FINDING}`,
    `terragrunt hcl fmt --check --diff --no-color || exit ${FMT_FINDING}`,
    // With `generate` set, terragucci.hcl must be what terragucci generate writes, and every unit must include it.
    ...(tg.generate ? ["terragucci generate --check"] : []),
    // With image.mirror set, the image's provider mirror must cover every lock file: a gap warns once, then fails.
    ...(tg.mirror ? ["terragucci check-mirror"] : []),
    // An explicit stack's units are generated, not committed: generate them, then validate them with the rest.
    ...(tg.stacks ? ["terragrunt stack generate --non-interactive --no-color"] : []),
    // With `sources` set, a unit using a module or provider outside the list at base is refused before the validate fetches its source.
    ...(tg.sources ? ["terragucci check-sources --units"] : []),
    `terragrunt hcl validate --inputs --no-color ${filters(tg.exclude)}`,
    'echo "every unit is formatted and its inputs match its module"',
    // With `modules.require: attested`, each unit's terraform source must pin an attested release; without it, prints nothing.
    "terragucci check-pins",
    // With `policy:` set, the policy's own tests; no `policy:` key prints nothing.
    "terragucci check-policy",
  ].join("\n");
}

/**
 * Shell that sets up the auth provider for one phase, after the step's
 * login wrote the AWS token file (with no AWS role in `oidc`, the file
 * alone: ../render.ts, LoginOidc).
 */
export function credentialsScript(
  credentials: Record<string, RolePair>,
  phase: "plan" | "apply",
  traded = false,
): string {
  return [
    `export TERRAGUCCI_REPO="$PWD" TERRAGUCCI_PHASE=${phase} ${ROLES_ENV}=${sh(JSON.stringify(rolesFor(credentials, phase)))}`,
    'export TG_AUTH_PROVIDER_CMD="terragucci auth-provider"',
    // A re-plan's plan step holds no token: the auth provider hands each unit its role's traded keys (../oidc-trade.ts).
    ...(traded ? [] : ['export TG_IAM_ASSUME_ROLE_WEB_IDENTITY_TOKEN="$AWS_WEB_IDENTITY_TOKEN_FILE"']),
  ].join("\n");
}

/** The forge's cache for sources and providers, keyed by every `.hcl` file, lock files included. */
export const GITHUB_CACHE_KEY = "terragucci-tg-${{ hashFiles('**/*.hcl') }}";

export function forgeCache(forge: "gitlab"): { cache: { key: string; paths: string[] }[] };
export function forgeCache(forge: Exclude<ForgeName, "gitlab">): { uses: string; with: Record<string, string> };
export function forgeCache(forge: ForgeName): object {
  return forge === "gitlab"
    ? { cache: [{ key: "terragucci-terragrunt", paths: [`${TG_CACHE_DIR}/`] }] }
    : { uses: CACHE, with: { path: TG_CACHE_DIR, key: GITHUB_CACHE_KEY, "restore-keys": "terragucci-tg-" } };
}

/**
 * The same cache, restored and never saved, for a job that runs a pull request's code from the default branch's
 * workflow (the re-plan): what it leaves in `.terragrunt-cache` never reaches the cache the apply jobs restore.
 * Forgejo resolves actions/cache/restore as GitHub does.
 */
export function forgeCacheRestore(): Record<string, unknown> {
  return { uses: CACHE_RESTORE, with: { path: TG_CACHE_DIR, key: GITHUB_CACHE_KEY, "restore-keys": "terragucci-tg-" } };
}
