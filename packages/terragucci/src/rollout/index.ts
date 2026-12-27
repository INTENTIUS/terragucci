/**
 * tf-rollout: roll a module version, or a provider version, out as one pull
 * request per wave, in every project the wave reaches.
 *
 *   terragucci rollout <module> [<version>]            move a module's pin
 *   terragucci rollout --provider <address> <version>  move the lock file
 *
 * chant's rollout (`@intentius/chant/rollout`) is the walk: it reads every
 * root on each project's default branch, plans the waves, and takes at most
 * one step a run, opening a wave's pull requests only once the wave before it
 * merged, applied and soaked. terragucci supplies what is Terraform's and its
 * own: how a root pins a module or a provider (./engine.ts), the version to
 * move to when none is named (./discover.ts, ./template.ts), the projects of
 * a control repo, `rollouts.soak` (./wave-soak.ts), the pull request's words
 * and the tips for a root that cannot move.
 *
 * Nothing here writes a default branch or merges anything.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, posix } from "node:path";
import type { Hcl2Json } from "@intentius/chant/terraform/parse";
import { gitGateLedgerPort, type GateLedgerPort } from "@intentius/chant/op/gate";
import type { SoakCheckReader } from "@intentius/chant/pipeline/soak";
import { soakCheckReader } from "@intentius/chant/pipeline/soak-checks";
import {
  continueExit as chantContinueExit,
  continueRollouts as chantContinueRollouts,
  openRolloutCheckout,
  RolloutError,
  rolloutWaveBranch,
  runRollout,
  type PinUse,
  type RolloutCheckout,
  type RolloutInFlight,
  type RolloutPartState,
  type RolloutPartStatus,
  type RolloutResult as ChantRolloutResult,
  type RolloutRootStatus,
  type RolloutTextInput,
  type RolloutWaveStatus,
} from "@intentius/chant/rollout";
import { PinWavePlanError } from "@intentius/chant/rollout/waves";
import { terragruntDependencies } from "@intentius/chant-lexicon-terraform/pin";
import { productWords, TERRAGUCCI_WORDS } from "../ci-words";
import { detectShape } from "../shape";
import { checkMode, ConfigError, findConfig, forgeFromHost, loadConfig, parseProjectKey, resolveProject, resolveRepo, rolloutsRepositories, rolloutsSoak, type ResolvedSettings, type SoakSettings, type TerragucciConfig } from "../config";
import { detectBinary, detectForge, findRoots, rootDependencies } from "../detect";
import { remoteRepository } from "../remote";
import { DEFAULT_TOKEN_ENV, targetAt, type Fetch, type ForgeTarget } from "../forge";
import type { Fetch as RegistryFetch } from "../publish/oci";
import { parseRegistrySource } from "../publish/registry";
import { compareSemver, parseSemver } from "../publish/semver";
import { where, withToken } from "../reconcile";
import { newestPublished, ociRepoFor, registryAliases } from "./discover";
import { lockFileOf, terraformEngine } from "./engine";
import { fetchForge, type RolloutForge } from "./forge";
import { binaryLocker, LOCK_FILE, type Locker } from "./lock";
import { loadHclParser } from "./parser";
import { isRange, moduleCalls, pinVersion, type ModuleCall } from "./pins";
import { appOf, changelogLines, movesYanked, templateContext, templateTarget, templateTitle, type RolloutTemplate, type TemplateContext } from "./template";
import { LOCAL_FROM, pinnedSource, type AdoptTarget } from "./adopt";
import { UNVERSIONED } from "./range";
import { canaryRoots } from "./waves";
import { chantSoakOf, forgeSources, rolloutNames, soakStatus, type SoakStatus } from "./wave-soak";

export { rolloutExit } from "@intentius/chant/rollout";

export type RolloutKind = "module" | "provider";

export interface RolloutOptions {
  kind: RolloutKind;
  /** The module (a path such as `modules/network`, or its source without the pin), or the provider's address. */
  name: string;
  /** The new version. A module's newest published version when absent. */
  to?: string;
  /** The version being replaced. Read from the roots when they agree on one. */
  from?: string;
  /** `dry-run` (the default) opens nothing; `apply` opens the next wave's pull requests when they are due. */
  mode?: "dry-run" | "apply";
  /** The config file. Default: the repository's own. */
  config?: string;
  fetch?: Fetch;
  env?: Record<string, string | undefined>;
  /** For tests: the forge each project answers through. */
  forge?: (project: { key: string; target?: ForgeTarget }) => RolloutForge;
  /** For tests: the URL a repository of `rollouts.repositories` is cloned from. */
  cloneUrl?: (repository: string) => string;
  parser?: Hcl2Json;
  /** For tests: writes a root's lock file. Default: the project's binary. */
  locker?: (binary: string) => Locker;
  /** For tests: the registry client for OCI and module registry discovery. */
  registryFetch?: RegistryFetch;
  /**
   * Only these roots are in the rollout; every other root reads as absent. A
   * `from` that is a constraint resolved to a different version in each root,
   * so `terragucci pin modules` names the roots one `to` is right for.
   */
  only?: string[];
  /** The soak the rollout is under. Default: the config's `rollouts.soak`; `false` for none. A control repo's rollout has none from the config. */
  soak?: SoakSettings | false;
  /** For tests: what the soak's checks read. Default: the forge, and the gate ledger. */
  soakRead?: SoakCheckReader;
  /** For tests: where a `/terragucci skip-soak` is recorded. Default: the repository's gate ledger. A dry run records nothing. */
  gates?: GateLedgerPort;
  /** For tests: the time now, in milliseconds. */
  clock?: () => number;
  /**
   * The module is a local directory the roots call by relative path, and the
   * rollout moves each call to the source it is published at: `name` is the
   * directory, `to` the version, and `from` reads as `LOCAL_FROM`
   * (`terragucci modules adopt`).
   */
  adopt?: AdoptTarget;
}

export interface RootStatus extends RolloutRootStatus {
  /** In a template's rollout: the app the root is, by `templates.apps`. */
  app?: string;
}

export interface PartStatus extends RolloutPartStatus {
  /** In a template's rollout: the apps the part moves, by name (`orders`), or a root's path when it is no app. */
  apps?: string[];
}

export interface WaveStatus extends RolloutWaveStatus {
  parts: PartStatus[];
  soak?: SoakStatus;
}

export interface Tip {
  rule: string;
  project: string;
  root: string;
  message: string;
}

export interface RolloutResult extends ChantRolloutResult {
  kind: RolloutKind;
  /** Where `to` came from, when the rollout found it. */
  discovered?: string;
  /** Set when the release catalog lists the module as a template: its address and short name. */
  template?: RolloutTemplate;
  /** Things the run could not read, such as the release catalog. */
  notes?: string[];
  waves: WaveStatus[];
  roots: RootStatus[];
  tips: Tip[];
}

// ── projects ─────────────────────────────────────────────────────────────────

/** What opening a project reads from the caller's options: the forge, its token and the mode. */
export type ProjectOptions = Pick<RolloutOptions, "env" | "forge" | "fetch" | "cloneUrl"> & { mode: "dry-run" | "apply" };

/** One repository, and a checkout of its default branch, which the rollout may write. */
export interface Project extends RolloutCheckout {
  key: string;
  settings: ResolvedSettings;
  forge: RolloutForge;
  /** Set for a repository of `rollouts.repositories`. */
  listed?: { canary: boolean };
}

/** Who a rollout's commits are by. */
const AUTHOR = { name: "terragucci", email: "terragucci@users.noreply.intentius.io" };

const git = (dir: string, args: string[]): string => execFileSync("git", ["-C", dir, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function toplevel(cwd: string, command: string): string {
  try {
    return git(cwd, ["rev-parse", "--show-toplevel"]);
  } catch {
    throw new ConfigError(`terragucci ${command} runs in a git repository`);
  }
}

/** The forge API target for a remote URL: its host's origin and its path. */
export function targetOfRemote(remote: string): { origin: string; path: string; host: string } | undefined {
  const at = remoteRepository(remote);
  return at && { origin: at.web, path: at.path, host: at.host };
}

interface Target {
  key: string;
  settings: ResolvedSettings;
  forge: RolloutForge;
  token: string;
  /** Set for a control repo's project, and for a repository of `rollouts.repositories`, which are cloned. */
  cloneUrl?: string;
  /** Set for a repository of `rollouts.repositories`: whether its roots move in the first wave. Its settings are read from the clone. */
  listed?: { canary: boolean };
}

const forgeOf = (key: string, target: ForgeTarget, settings: ResolvedSettings, options: ProjectOptions): RolloutForge =>
  options.forge ? options.forge({ key, target }) : fetchForge(options.fetch ?? globalThis.fetch, target, { ...(settings.comment_allow ? { allow: settings.comment_allow } : {}), ...(options.env ? { env: options.env } : {}) });

/**
 * This repository's forge, from terragucci.yml's forge and url or the origin
 * remote, and after it each repository of `rollouts.repositories`: on the same
 * forge, reached with the same token.
 */
function repositoryTargets(repo: string, settings: ResolvedSettings, options: ProjectOptions): Target[] {
  let remote: string;
  try {
    remote = git(repo, ["remote", "get-url", "origin"]);
  } catch {
    throw new ConfigError("this repository has no origin remote, so there is nowhere to open a pull request");
  }
  const forgeName = settings.forge ?? detectForge(repo)?.value;
  const at = targetOfRemote(settings.url ?? remote);
  const key = at ? `${at.host}/${at.path}` : ".";
  const others = rolloutsRepositories(settings.rollouts).filter((r) => r.path !== at?.path);
  if (!forgeName || !at) {
    if (options.forge) return [{ key, settings, forge: options.forge({ key }), token: "" }, ...others.map(({ path, canary }) => ({ key: path, settings, forge: options.forge!({ key: path }), token: "", cloneUrl: options.cloneUrl?.(path) ?? path, listed: { canary } }))];
    throw new ConfigError("cannot tell which forge this repository's origin is on; set forge (and url) in terragucci.yml");
  }
  const tokenEnv = settings.token_env ?? DEFAULT_TOKEN_ENV[forgeName];
  const token = (options.env ?? process.env)[tokenEnv] ?? "";
  if (options.mode === "apply" && !options.forge && !token) throw new ConfigError(`${tokenEnv} is not set; it holds the forge token`);
  const target = (path: string) => ({ key: `${at.host}/${path}`, settings, forge: forgeOf(`${at.host}/${path}`, targetAt(forgeName, at.origin, path, token), settings, options), token });
  return [target(at.path), ...others.map(({ path, canary }) => ({ ...target(path), cloneUrl: options.cloneUrl?.(path) ?? `${at.origin}/${path}.git`, listed: { canary } }))];
}

/**
 * The settings of a repository of `rollouts.repositories`, from the config on
 * its default branch: its roots, its binary, its shape. A terragucci.ts is
 * code of another repository, and this process holds the token that writes
 * them all, so it is not run. What the repository publishes stays its own
 * matter: the versions to move to come from here.
 */
async function listedSettings(key: string, dir: string): Promise<ResolvedSettings> {
  const file = findConfig(dir);
  if (file?.endsWith(".ts")) throw new ConfigError(`${key} is in rollouts.repositories and keeps its settings in ${basename(file)}, which a rollout does not run; keep them in terragucci.yml there`);
  const { modules: _modules, ...settings } = resolveRepo(file ? await loadConfig(file) : {});
  return settings;
}

/** A control repo's project's forge. */
function controlTarget(config: TerragucciConfig, key: string, options: ProjectOptions): Target {
  const settings = resolveProject(config, key);
  const pk = parseProjectKey(key);
  const forgeName = settings.forge ?? forgeFromHost(pk.host);
  if (!forgeName) throw new ConfigError(`cannot tell which forge ${pk.host} is; set forge for this project`);
  const tokenEnv = settings.token_env ?? DEFAULT_TOKEN_ENV[forgeName];
  const token = (options.env ?? process.env)[tokenEnv] ?? "";
  if (options.mode === "apply" && !options.forge && !token) throw new ConfigError(`${tokenEnv} is not set; it holds the token for ${pk.host}`);
  const { cloneUrl, origin } = where(key, settings.url);
  return { key, settings, forge: forgeOf(key, targetAt(forgeName, origin, pk.path, token), settings, options), token, cloneUrl };
}

/** Every repository the config names: a control repo's projects, or this one and its `rollouts.repositories`. `command` is named when the repository's shape refuses rollouts. */
function targetsOf(repo: string, config: TerragucciConfig, options: ProjectOptions, command: string): Target[] {
  if (config.projects) return Object.keys(config.projects).map((key) => controlTarget(config, key, options));
  const settings = resolveRepo(config);
  const refused = detectShape(repo, settings).refuses("rollouts");
  if (refused) throw new ConfigError(`terragucci ${command}: ${refused}`);
  return repositoryTargets(repo, settings, options);
}

/**
 * The checkout of each project's default branch a rollout reads and writes:
 * every project of a control repo, or the one repository, first, and the ones
 * its `rollouts.repositories` lists. `opened` receives
 * each as it opens, so a caller that fails midway still cleans up the ones
 * made; the caller cleans up the returned list.
 */
export async function openProjects(repo: string, config: TerragucciConfig, options: ProjectOptions, opened: Project[] = []): Promise<Project[]> {
  for (const { key, settings, forge, token, cloneUrl, listed } of targetsOf(repo, config, options, "rollout")) {
    const at = await openRolloutCheckout(repo, forge, { identity: AUTHOR, ...(cloneUrl !== undefined ? { cloneUrl: withToken(cloneUrl, token || undefined) } : {}), ...(token ? { token } : {}) });
    const project: Project = { ...at, key, settings, forge, ...(listed ? { listed } : {}) };
    opened.push(project);
    if (listed) project.settings = await listedSettings(key, at.dir);
  }
  return opened;
}

// ── roots ────────────────────────────────────────────────────────────────────

const SKIP = new Set(["node_modules", ".terraform", ".terragrunt-cache"]);

/** Directories with a `terragrunt.hcl`, which `findRoots` does not count. */
function terragruntUnits(repo: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    const abs = join(repo, rel);
    for (const name of readdirSync(abs)) {
      if (name.startsWith(".") || SKIP.has(name)) continue;
      const child = rel ? posix.join(rel, name) : name;
      if (statSync(join(abs, name)).isDirectory()) walk(child);
      else if (name === "terragrunt.hcl" && rel) out.push(rel);
    }
  };
  walk("");
  return out;
}

export function rootsOf(project: Project): string[] {
  return [...new Set([...findRoots(project.dir, project.settings.roots), ...terragruntUnits(project.dir)])].sort();
}

/** The roots each of `roots` reads, among all the project's: remote state, and a unit's `dependency` blocks for the roots the rollout is about. */
async function dependenciesOf(project: Project, all: string[], using: string[], parser: Hcl2Json | undefined): Promise<Map<string, Set<string>>> {
  if (using.length === 0) return new Map();
  const deps = rootDependencies(project.dir, all);
  for (const r of using) {
    const tg = join(project.dir, r, "terragrunt.hcl");
    if (existsSync(tg)) for (const d of await terragruntDependencies(r, readFileSync(tg, "utf-8"), parser!)) deps.get(r)?.add(d) ?? deps.set(r, new Set([d]));
  }
  return deps;
}

// ── tips ─────────────────────────────────────────────────────────────────────

function tipFor(r: RootStatus, to: string): Tip | undefined {
  if (r.state !== "refused" || !r.reason) return undefined;
  const base = { project: r.project, root: r.root };
  if (/^cannot adopt:/.test(r.reason)) {
    return { ...base, rule: "rollout-adopt", message: `${r.root}: ${r.reason}. Change the call by hand so that its source is a plain relative path, or leave the root out with --root, and a later run moves it.` };
  }
  if (/is a constraint/.test(r.reason)) {
    return { ...base, rule: "rollout-floating-pin", message: `${r.root}: ${r.reason}. Pin one version, such as version = "${to}", so a rollout can move it and the diff shows which roots it moves.` };
  }
  if (/is an expression/.test(r.reason)) {
    return { ...base, rule: "rollout-literal-pin", message: `${r.root}: ${r.reason}. Write the pin as a literal: a pin set from a variable or local cannot be read from the diff, so a rollout cannot tell which roots it moves.` };
  }
  if (/no \.terraform\.lock\.hcl/.test(r.reason)) {
    return { ...base, rule: "rollout-lock-file", message: `${r.root}: ${r.reason}. Commit ${LOCK_FILE} so a provider bump is a reviewed change.` };
  }
  if (/more than one version/.test(r.reason)) {
    return { ...base, rule: "rollout-one-pin", message: `${r.root}: ${r.reason}. Pin every call of the module at one version.` };
  }
  return { ...base, rule: "rollout-pin", message: `${r.root}: ${r.reason}. Pin it to one version (a ?ref=, ?tag= or version) so a rollout can move it.` };
}

// ── the run ──────────────────────────────────────────────────────────────────

/** Two constraints on one module can resolve to one version: the constraint, hashed, keeps their branches apart. */
const branchSuffix = (from: string | undefined): string => (isRange(from) ? `-from-${createHash("sha1").update(from).digest("hex").slice(0, 8)}` : "");

export const waveBranch = (name: string, to: string, wave: number, from?: string): string => rolloutWaveBranch(name, to, wave, TERRAGUCCI_WORDS, branchSuffix(from));

export async function rollout(cwd: string, options: RolloutOptions): Promise<RolloutResult> {
  const mode = options.mode ?? "dry-run";
  const repo = toplevel(cwd, "rollout");
  const configPath = options.config ?? findConfig(repo);
  const config = configPath ? await loadConfig(configPath) : {};
  if (options.kind === "provider" && !options.to) throw new ConfigError("a provider rollout needs the version to move to");
  if (options.adopt && !options.to) throw new ConfigError("adopting a local module needs the version it is published at");

  // Load the parser before any forge is asked, so a missing one fails first.
  const parser = options.parser ?? (options.kind === "module" || isRange(options.from) ? await loadHclParser() : undefined);
  const projects: Project[] = [];
  try {
    await openProjects(repo, config, { ...options, mode }, projects);
    return await run(repo, config, projects, { ...options, mode, ...(parser ? { parser } : {}), ...(options.adopt ? { from: LOCAL_FROM } : {}) });
  } catch (e) {
    if (e instanceof RolloutError || e instanceof PinWavePlanError) throw new ConfigError(e.message);
    throw e;
  } finally {
    for (const p of projects) p.cleanup();
  }
}

/** The version to move to: the one named, a template's target, or the newest published. */
async function targetVersion(repo: string, config: TerragucciConfig, projects: Project[], options: RolloutOptions, calls: ModuleCall[], aliases: string[], tmpl: TemplateContext | undefined): Promise<{ version: string; from?: string }> {
  // A template's target passes the signing check a request makes (templates.require).
  if (tmpl) return templateTarget(tmpl, options.to);
  if (options.to) return { version: options.to };
  const oci = new Set<string>();
  for (const p of [...projects.map((p) => p.settings), config.defaults ?? {}]) {
    const publish = p.modules?.publish;
    for (const t of Array.isArray(publish) ? publish : publish ? [publish] : []) if (t.startsWith("oci://")) oci.add(ociRepoFor(t, options.name));
  }
  const registries = new Set(aliases);
  for (const c of calls) {
    if (c.pin.module.startsWith("oci://")) oci.add(c.pin.module.split("?")[0]!);
    if (c.pin.at === "version" && parseRegistrySource(c.pin.module)) registries.add(c.pin.module);
  }
  const found = await newestPublished({ module: options.name, repos: [repo, ...projects.map((p) => p.dir)], oci: [...oci], registries: [...registries], env: options.env, fetch: options.registryFetch });
  if (!found) throw new ConfigError(`found no published version of ${options.name}; name the version to roll out`);
  return found;
}

/** The version that moves, when the caller names none. The branch of a wave holds it, so it is read before the walk. */
function versionThatMoves(name: string, uses: Iterable<readonly PinUse[]>, to: string, tmpl: TemplateContext | undefined): string | undefined {
  const seen = new Set<string>();
  for (const u of uses) for (const { version } of u) if (version !== null && version !== to) seen.add(version);
  // A yanked pin joins the rollout from its own version, so it decides which version moves only when no other is there.
  const kept = [...seen].filter((v) => !movesYanked(tmpl, v, to));
  if (kept.length > 1) throw new ConfigError(`${name} is at ${[...seen].sort().join(", ")} across the roots; pass --from to say which version moves`);
  return kept[0] ?? [...seen].sort((a, b) => compareSemver(parseSemver(b)!, parseSemver(a)!))[0];
}

async function run(repo: string, config: TerragucciConfig, projects: Project[], options: RolloutOptions & { mode: "dry-run" | "apply" }): Promise<RolloutResult> {
  const { kind, name, adopt } = options;
  const moduleRun = kind === "module" && !adopt;
  const parser = options.parser ?? (projects.some((p) => terragruntUnits(p.dir).length > 0) ? await loadHclParser() : undefined);
  // A module named by its path is also every registry address modules.registry publishes it at.
  const aliases = moduleRun ? registryAliases(name, [...projects.map((p) => p.settings), config.defaults ?? {}]) : [];

  // A project whose shape refuses rollouts (synth, Atmos) has no root in its checkout to move: it is listed refused, with why.
  const refusedOf = new Map(projects.map((p) => [p.key, detectShape(p.dir, p.settings).refuses("rollouts")]));
  const roots = new Map(projects.map((p) => [p, refusedOf.get(p.key) ? [] : rootsOf(p).filter((r) => options.only === undefined || options.only.includes(r))]));

  // A template (the catalog says so): the rollout names apps, reads the changelog and moves yanked pins.
  const notes: string[] = [];
  let tmpl: TemplateContext | undefined;
  if (moduleRun && projects.length > 0) {
    const first = projects[0]!;
    const got = await templateContext(first.dir, config.projects ? resolveRepo(config.defaults ?? {}) : first.settings, name);
    tmpl = got.context;
    if (got.note) notes.push(got.note);
  }
  const calls: ModuleCall[] = [];
  if (moduleRun && !tmpl && !options.to) for (const [p, list] of roots) for (const r of list) calls.push(...(await moduleCalls(p.dir, r, name, parser!, aliases)));
  const target = await targetVersion(repo, config, projects, options, calls, aliases, tmpl);
  const to = kind === "module" ? pinVersion(target.version) : target.version;

  const engine = terraformEngine({
    kind,
    aliases,
    ...(parser ? { parser } : {}),
    ...(adopt ? { adopt } : {}),
    locker(dir) {
      const p = projects.find((x) => x.dir === dir)!;
      return (options.locker ?? binaryLocker)(p.settings.binary ?? detectBinary(p.dir, roots.get(p)!).value);
    },
  });
  const given = options.from !== undefined && !isRange(options.from) ? pinVersion(options.from) : options.from;
  const uses = new Map<string, readonly PinUse[]>();
  const at = (dir: string, root: string) => `${dir}\0${root}`;
  for (const [p, list] of roots) for (const r of list) uses.set(at(p.dir, r), await engine.find(p.dir, r, { kind, name }, { ...(given !== undefined ? { from: given } : {}), to }));
  const from = given ?? versionThatMoves(name, uses.values(), to, tmpl);

  // The soak: a config of a single repo's rollouts; a control repo's rollouts are refused, so it has none unless the caller names one.
  const soak = chantSoakOf(options.soak === false ? undefined : (options.soak ?? (config.projects ? undefined : rolloutsSoak(resolveRepo(config).rollouts))), kind);
  const gates = options.gates ?? (options.mode === "apply" ? gitGateLedgerPort({ cwd: repo }) : undefined);
  const byKey = new Map(projects.map((p) => [p.key, p]));
  const walkable = [];
  for (const [p, list] of roots) {
    const refused = refusedOf.get(p.key);
    const using = list.filter((r) => uses.get(at(p.dir, r))!.length > 0);
    walkable.push({ ...p, roots: list, dependsOn: await dependenciesOf(p, list, using, parser), canary: p.listed ? (p.listed.canary ? list : []) : canaryRoots(list, p.settings.waves?.canary ?? []), ...(refused ? { refused } : {}) });
  }

  const walked = await runRollout({
    kind,
    name,
    to,
    ...(from !== undefined ? { from } : {}),
    mode: options.mode,
    engine: { ...engine, find: async (dir, root) => uses.get(at(dir, root))! },
    projects: walkable,
    aliases: rolloutNames(kind, name, aliases),
    ...(options.only ? { only: options.only } : {}),
    ...(tmpl ? { yanked: tmpl.yanked } : {}),
    ...(soak ? { soak, soakRead: options.soakRead ?? soakCheckReader(forgeSources(byKey, repo)) } : {}),
    ...(gates ? { gates } : {}),
    ...(options.clock ? { now: options.clock } : {}),
    words: productWords(),
    text: (w) => pullRequestText(w, options, tmpl),
    ...(adopt ? { carry: { adopt } } : {}),
    branchSuffix: branchSuffix(from),
  });
  return told(walked, { kind, discovered: target.from, tmpl, notes, refused: (key) => refusedOf.get(key) !== undefined, settings: (key) => byKey.get(key)?.settings, provider: kind === "provider" && !isRange(from) });
}

/** chant's result with what terragucci adds: the template and its apps, the soak's fields, the lock files of a dry run, and the tips. */
function told(walked: ChantRolloutResult, o: { kind: RolloutKind; discovered: string | undefined; tmpl: TemplateContext | undefined; notes: string[]; refused(project: string): boolean; settings(project: string): ResolvedSettings | undefined; provider: boolean }): RolloutResult {
  const { tmpl } = o;
  const moving = (p: RolloutPartStatus) => p.roots.filter((r) => walked.roots.some((s) => s.project === p.project && s.root === r && s.state === "from"));
  return {
    ...walked,
    kind: o.kind,
    ...(o.discovered ? { discovered: o.discovered } : {}),
    ...(tmpl ? { template: { template: tmpl.template, name: tmpl.name } } : {}),
    ...(o.notes.length > 0 ? { notes: o.notes } : {}),
    waves: walked.waves.map(({ soak, ...w }) => ({
      ...w,
      parts: w.parts.map((p) => ({
        ...p,
        // The binary writes the lock file; a dry run names the files without running it.
        ...(o.provider && p.state === "would-open" ? { files: moving(p).map(lockFileOf).sort() } : {}),
        ...(tmpl ? { apps: p.roots.map((r) => appOf(tmpl, r)) } : {}),
      })),
      ...(soak ? { soak: soakStatus(soak) } : {}),
    })),
    roots: walked.roots.map((r) => ({ ...r, ...(tmpl && !o.refused(r.project) ? { app: appOf(tmpl, r.root) } : {}) })),
    // A project refused whole is listed with why, and there is no pin to tip about.
    tips: walked.roots.flatMap((r) => (o.refused(r.project) || o.settings(r.project)?.tips === false ? [] : (tipFor(r, walked.to) ?? []))),
  };
}

/** A wave's pull request: its title and the lines before what is left out and when the next wave opens. */
function pullRequestText(w: RolloutTextInput, options: RolloutOptions, tmpl: TemplateContext | undefined): { title: string; lines: string[] } {
  const { from, to, moving } = w;
  const head = `Wave ${w.wave} of ${w.waves}${w.canary ? " (canaries)" : ""}`;
  const roots = moving.map((m) => `- \`${m.root}\``);
  if (tmpl) {
    // The lowest version a moved root leaves, so the changelog covers a yanked pin's versions too.
    const lowest = moving.map((m) => m.from).sort((a, b) => compareSemver(parseSemver(a) ?? parseSemver("0.0.0")!, parseSemver(b) ?? parseSemver("0.0.0")!))[0] ?? from;
    const lines = moving.map((m, i) => {
      const app = appOf(tmpl, m.root);
      const why = tmpl.yanked.get(m.from);
      const said = [...(app !== m.root ? [app] : []), ...(movesYanked(tmpl, m.from, to) ? [`on ${m.from}, which is yanked${why ? `: ${why}` : ""}`] : [])];
      return `${roots[i]}${said.length > 0 ? ` (${said.join(", ")})` : ""}`;
    });
    return {
      title: templateTitle(tmpl, to, moving.map((m) => m.root), w.wave, w.waves),
      lines: [`${head}: upgrade the apps built from ${tmpl.template} from ${from} to ${to}.`, "", "This pull request moves the template's pin for these apps and changes no other file:", "", ...lines, "", ...changelogLines(tmpl, lowest, to)],
    };
  }
  const what = options.adopt ? `adopt ${options.name} at ${to}` : options.kind === "module" ? `${options.name} ${from} -> ${to}` : `provider ${options.name} ${from} -> ${to}`;
  const title = `terragucci rollout: ${what}, wave ${w.wave} of ${w.waves}`;
  if (options.adopt) {
    return {
      title,
      lines: [
        `${head}: adopt \`${options.name}\` at ${to}.`,
        "",
        `This pull request changes the \`source\` of each call of \`${options.name}\` in these roots from the local path to \`${pinnedSource(options.adopt, to)}\` and changes no other file:`,
        "",
        ...roots,
        "",
        "The published release holds the same files as the directory, so each root's plan should show no changes: that is the proof. After the last wave, an ordinary `terragucci rollout` moves the module.",
      ],
    };
  }
  return {
    title,
    lines: [
      `${head}: ${what}.`,
      "",
      `This pull request moves ${options.kind === "module" ? "the pin" : isRange(from) ? "the provider's version constraint" : `\`${LOCK_FILE}\``} for these roots and changes no other file:`,
      "",
      ...roots,
      ...(isRange(from) ? ["", `${from === UNVERSIONED ? "Each root declares no `version` here; it gains" : `Each root's \`version = "${from}"\` becomes`} the version init resolved for it, ${to}. Its plan should show no changes: that is the proof the pin is the version the root already runs.`] : []),
    ],
  };
}

// ── continuing every rollout in flight ───────────────────────────────────────

export interface InFlight extends RolloutInFlight {
  result?: RolloutResult;
}

export interface ContinueResult {
  mode: "dry-run" | "apply";
  rollouts: InFlight[];
}

/** 1 when a rollout's run failed, else 0: a rollout waiting or stopped is nothing to do. */
export const continueExit = (result: ContinueResult): number => chantContinueExit(result.rollouts);

/**
 * Every rollout in flight, taken one step further, as chant's
 * `continueRollouts` finds them: from the pull requests' branches and the
 * marker each body carries. So a run on a schedule continues each rollout
 * within one interval of its wave applying, and opens nothing a person would
 * not.
 */
export async function continueRollouts(cwd: string, options: Omit<RolloutOptions, "kind" | "name" | "to" | "from"> = {}): Promise<ContinueResult> {
  const mode = options.mode ?? "dry-run";
  const repo = toplevel(cwd, "respond rollout");
  const configPath = options.config ?? findConfig(repo);
  const config = configPath ? await loadConfig(configPath) : {};
  const forges = targetsOf(repo, config, { ...options, mode }, "respond rollout").map((t) => t.forge);
  const rollouts = await chantContinueRollouts(
    forges,
    async (m) => {
      if (m.kind !== "module" && m.kind !== "provider") throw new ConfigError(`terragucci rolls out a module or a provider, not a ${m.kind}`);
      // A marker written before chant's rollout carries `adopt` beside its other fields.
      const adopt = (m.carry?.adopt ?? m.adopt) as AdoptTarget | undefined;
      return rollout(repo, { ...options, mode, kind: m.kind, name: m.name, to: m.to, ...(m.from !== undefined ? { from: m.from } : {}), ...(m.scope ? { only: m.scope } : {}), ...(adopt ? { adopt } : {}) });
    },
    productWords(),
  );
  // Each result is the rollout() above. A marker of any other kind is not a rollout of terragucci's.
  return { mode, rollouts: rollouts.filter((r) => r.kind === "module" || r.kind === "provider") as InFlight[] };
}

export function describeContinue(result: ContinueResult): string {
  if (result.rollouts.length === 0) return "no rollout in flight";
  return result.rollouts
    .map((r) => {
      if (r.result) return describeRollout(r.result);
      const what = r.kind === "module" ? r.name : `provider ${r.name}`;
      return `${what} ${r.from ?? "?"} -> ${r.to}: ${r.action} (${r.reason})`;
    })
    .join("\n");
}

// ── output ───────────────────────────────────────────────────────────────────

const PART_TEXT: Record<RolloutPartState, string> = {
  applied: "merged and applied",
  soaking: "next; held until the soak before it is up",
  "nothing-to-move": "nothing to move",
  opened: "pull request opened",
  "would-open": "next; would open its pull request",
  open: "pull request open, waiting for merge",
  "waiting-apply": "merged, waiting for apply",
  failed: "failed",
  closed: "pull request closed without merging",
  "not-reached": "not opened",
};

function soakLines(s: SoakStatus): string[] {
  const head = s.state === "skipped" ? `soak skipped by ${s.skippedBy!.by}${s.skippedBy!.url ? ` (${s.skippedBy!.url})` : ""}` : s.state === "passed" ? `soaked ${s.after} since ${s.since}` : `soaking, ${s.after} after ${s.since ?? "its merge"}${s.due ? `; the next wave is due ${s.due}` : ""}`;
  return [`    ${head}`, ...s.waitingFor.map((w) => `      waiting for: ${w}`)];
}

export function describeRollout(result: RolloutResult): string {
  const what = result.kind === "module" ? (result.template ? `${result.name} (template ${result.template.name})` : result.name) : `provider ${result.name}`;
  const lines = [`${what} ${result.from ?? "?"} -> ${result.to}${result.discovered ? ` (newest published: ${result.discovered})` : ""}: ${result.status}${result.stop ? ` (${result.stop})` : ""}`];
  const multi = new Set(result.waves.flatMap((w) => w.parts.map((p) => p.project))).size > 1;
  for (const w of result.waves) {
    lines.push(`  wave ${w.wave}${w.canary ? " (canaries)" : ""}`);
    for (const p of w.parts) {
      lines.push(`    ${multi ? `${p.project}: ` : ""}${PART_TEXT[p.state]}${p.pullRequest ? ` ${p.pullRequest}` : ""}${p.reason ? ` (${p.reason})` : ""}`);
      lines.push(`      roots: ${p.roots.join(", ")}`);
      if (p.apps?.length) lines.push(`      apps: ${p.apps.join(", ")}`);
      if (p.pending?.length) lines.push(`      apply pending: ${p.pending.join(", ")}`);
      if (p.failed?.length) lines.push(`      apply failed: ${p.failed.join(", ")}`);
      if (p.files?.length) lines.push(`      files: ${p.files.join(", ")}`);
    }
    if (w.soak) lines.push(...soakLines(w.soak));
  }
  for (const r of result.roots.filter((r) => r.state === "refused" || r.state === "elsewhere")) {
    lines.push(`  not in the rollout: ${multi ? `${r.project} ` : ""}${r.root}: ${r.reason}`);
  }
  for (const t of result.tips) lines.push(`  tip (${t.rule}): ${t.message}`);
  for (const n of result.notes ?? []) lines.push(`  note: ${n}`);
  if (result.mode === "dry-run" && (result.status === "would-open" || result.status === "complete" || result.status === "soaking")) lines.push("dry run: nothing was opened");
  return lines.join("\n");
}

// ── the command line ─────────────────────────────────────────────────────────

/** `terragucci rollout` arguments as options. `--mode <value>` is the earlier spelling of `--apply`, still read; `notice` takes the line that says so. */
export function rolloutArgs(args: string[], flags: Record<string, string | true>, notice: (line: string) => void = () => {}): RolloutOptions {
  const value = (k: string): string | undefined => {
    const v = flags[k];
    if (v === true) throw new ConfigError(`--${k} needs a value`);
    return v;
  };
  if (flags.apply !== undefined && flags.apply !== true) throw new ConfigError("--apply takes no value");
  const earlier = value("mode");
  if (earlier !== undefined) notice(checkMode(earlier) === "apply" ? "--mode apply is now --apply" : "--mode dry-run is now the rollout without --apply");
  if (flags.apply && (earlier === "dry-run" || flags["dry-run"] === true)) throw new ConfigError("rollout takes --apply or a dry run, not both");
  const mode = flags.apply || earlier === "apply" ? "apply" : "dry-run";
  const provider = value("provider");
  const usage = "usage: terragucci rollout <module> [<version>] [--apply] | terragucci rollout --provider <address> <version> [--apply]";
  if (provider) {
    if (args.length !== 1) throw new ConfigError(usage);
    return { kind: "provider", name: provider, to: args[0], from: value("from"), mode, config: value("config") };
  }
  if (args.length < 1 || args.length > 2) throw new ConfigError(usage);
  return { kind: "module", name: args[0]!, to: args[1], from: value("from"), mode, config: value("config") };
}
