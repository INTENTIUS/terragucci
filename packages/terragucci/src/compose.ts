/**
 * The composed run (`waves.compose: true`), opt-in beside the waves: the
 * plain roots a change reaches, and the roots they read, plan as one plan and
 * apply as one apply of the stock binary, each root a module of a temporary
 * root. A value one root reads from another that is unknown at plan time is
 * then computed in the same apply, after the resources that make it, rather
 * than in a later wave that plans again.
 *
 * Without the key nothing here runs, and the waves are as they were: one run
 * per root, its own state, applied in dependency order.
 *
 * The composed run is chant's (the Terraform lexicon's `compositionFor`,
 * `ComposedRun` and `EstateRun`, lifted from this file in chant#4424 and
 * described in chant's guide/composed-runs). What is left here is
 * terragucci's side of it:
 *
 * - each root of the pipeline becomes a chant component with one
 *   `terraform-apply` step, `waves.after` and the roots it reads its
 *   `dependsOn`, and `oidc.roles` with the apply groups its identity;
 * - part of a change can compose (terragucci#1276): the roots chant keeps
 *   are one run, and each root it leaves out applies in its own wave with
 *   chant's reason. The run sits after every wave a left-out root it reads
 *   applies in, and when that would put it after a root that reads it, the
 *   whole change applies in waves;
 * - the wave a composed run sits in, its target for chant's spec, and the
 *   report's `compose`;
 * - `ci.hooks` and the sources check around each member, and the results
 *   cut back into the shapes apply.ts and report/stage.ts read.
 *
 * chant's names hold (terragucci#1268 ruling): the composed root is
 * `.chant-compose/`, a state a run could not write is kept as
 * `<key>.chant-unwritten`, and the locks name `chant terraform.compose`. A
 * state an older terragucci kept as `<key>.terragucci-unwritten` is still
 * read and written first by the next run.
 */
import { join, resolve } from "node:path";
// chant's composed run is loaded on first use (./chant-next.ts): chant 0.124.52 and earlier have none, and
// with one of those `waves.compose` applies in waves. Subpaths, not the lexicon's index: the index carries its lint plugin, which
// imports typescript, and the CLI bundle leaves typescript out (scripts/cli-bundle.mjs).
import * as composeLib from "@intentius/chant-lexicon-terraform/compose";
import * as composeRunLib from "@intentius/chant-lexicon-terraform/compose/run";
import * as composeEstateLib from "@intentius/chant-lexicon-terraform/compose/estate";
import * as composeRootLib from "@intentius/chant-lexicon-terraform/compose/root";
import * as composeSliceLib from "@intentius/chant-lexicon-terraform/compose/slice";
import type { StateRunPlan } from "@intentius/chant-lexicon-terraform/product";
import { type ChantCompose, type ChantComposedRoot, type ChantComposeRun, type ChantComposition, type ChantFallbackKind, type ChantMemberRead, type ChantRunner, type ChantStateRunApply } from "./chant-next";
import type { TerraformConfig } from "@intentius/chant-lexicon-terraform/config";
import type { DriverComponent } from "@intentius/chant/components";
import { backendConfigArgs, explicitOrder, initBackendConfigs, type WavesAfter } from "./detect";
import { rootWorkspace } from "./workspace";
import { rootDir } from "./root-config";
import { rootRoleEnv } from "./cloud-identity";
import type { BinaryExec } from "./migrate";
import type { ReportCompose, ReportComposedMember, ReportRead } from "./report/schema";
import type { HookMoment } from "./hooks";

/** Where the composed root is written, in the checkout: chant's `.chant-compose/`. */
export const COMPOSE_DIR = ".chant-compose";
/** Where a state is kept, under the job's report directory (kept out of the reports bucket), when its own backend could not take it either. */
export const UNWRITTEN_REPORT_DIR = "terragucci-report";
export const DEFAULT_COMPOSE_MAX = 10;
/** chant's composition (`/compose`) and its composed and estate runs (`/compose/run`, `/estate`, `/root`, `/slice`). */
const chantCompose: ChantCompose = composeLib;
const chantComposeRun: ChantComposeRun = { ...composeSliceLib, ...composeRootLib, ...composeEstateLib, ...composeRunLib };

/** The run target a wave's composed run is to chant: one run, one digest, in place of its roots. */
export const composeTarget = (wave: number): string => `compose:wave-${wave}`;
export const isComposeTarget = (target: string): boolean => /^compose:wave-\d+$/.test(target);

/** Why a change applies in waves although `waves.compose` is on: chant's kinds. */
export type ComposeFallbackKind = ChantFallbackKind;

export interface ComposeFallback {
  kind: ComposeFallbackKind;
  root?: string;
  reason: string;
}

/** One `terraform_remote_state` or `terraform_estate_outputs` block of a member that reads another member. */
export interface ComposedReadBlock {
  /** The block's label. */
  name: string;
  upstream: string;
}

/** What `waves.compose` comes to for one change. */
export interface Composition {
  /** The roots of the run: the roots the change reaches plus the roots they read, followed upstream, sorted, less those chant left out. Every one of them when the change applies in waves. */
  roots: string[];
  /** The roots chant left out of a run that composes the rest, each with its reason: each applies in its own wave. */
  leftOut?: ComposeFallback[];
  /** The same roots, each after every root it reads. */
  order: string[];
  /** `waves.compose_max`. */
  max: number;
  /** The wave whose job runs it: the earliest wave its roots are in, or the one after the last wave a left-out root it reads applies in. Absent when the change applies in waves. */
  wave?: number;
  /** Why the change applies in waves. */
  fallback?: ComposeFallback;
  /** Each member's module name in the composed root. */
  modules: Map<string, string>;
  /** Each member's reads of another member. */
  reads: Map<string, ComposedReadBlock[]>;
  /** The wave each member is in on its own. */
  ownWave: Map<string, number>;
  /** Every member runs choudoufu: the run is one choudoufu run over estates, with no state to pull, split or write back. */
  estate?: boolean;
  /** chant's composition, which its run takes. Absent on a composition made by hand. */
  chant?: ChantComposition;
  /** The `terraform` config chant's composition was made from. */
  terraform?: TerraformConfig;
}

/** The binary a root runs, as RootBinaries.expected names it before anything is installed. */
export interface ExpectedBinary {
  name: string;
  version?: string;
  pin?: string;
}

export interface CompositionInput {
  /** Every root the pipeline lists. */
  all: string[];
  /** The roots the change reaches (affectedRoots); undefined when every root plans. */
  selected?: ReadonlySet<string>;
  /** The apply's waves, canary first. */
  waves: readonly string[][];
  max?: number;
  env: NodeJS.ProcessEnv;
  /** Each root's binary, before anything is installed. */
  binary: (root: string) => ExpectedBinary;
  /** The roots each root reads (rootDependencies). */
  deps: ReadonlyMap<string, ReadonlySet<string>>;
  after?: WavesAfter;
  /** Apply groups by name, when the wave applies one job per identity: every member has to be in one. */
  groupOf?: (root: string) => string;
}

const BINARIES = ["terraform", "tofu", "choudoufu"] as const;

/** The `key=value` pairs of the `-backend-config` arguments every root's init takes, which say where a root's state is. */
function backendConfigPairs(repo: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of initBackendConfigs(repo)) {
    const m = a.match(/^([A-Za-z_][\w-]*)=(.*)$/);
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}

/**
 * The project chant composes: `terraform.roots` keyed by each root's path in
 * the repo, and one component per root, deployed by one `terraform-apply`
 * step of that root, after the roots `waves.after` and its reads name.
 */
export function chantProject(repo: string, input: Pick<CompositionInput, "all" | "max" | "env" | "binary" | "deps" | "after">): { terraform: TerraformConfig; components: DriverComponent[] } {
  const backendConfig = { ...backendConfigPairs(repo), ...backendConfigArgsOf(input.env) };
  const names = new Set(input.all.map((r) => input.binary(r).name));
  const one = names.size === 1 ? [...names][0] : undefined;
  const binary = BINARIES.find((b) => b === one);
  const roots: TerraformConfig["roots"] = {};
  for (const r of input.all) {
    const dir = rootDir(repo, r);
    const ws = rootWorkspace(join(repo, dir));
    roots[r] = { dir: dir === "" ? "." : dir, ...(ws ? { workspace: ws } : {}), ...(Object.keys(backendConfig).length ? { backendConfig } : {}) };
  }
  const ups = upstreamsOf(input);
  const components: DriverComponent[] = input.all.map((r) => {
    const dependsOn = [...(ups.get(r) ?? [])].sort();
    return { name: r, ...(dependsOn.length ? { dependsOn } : {}), deploy: [{ phase: "deploy", steps: [{ kind: "terraform-apply", root: r }] }] };
  });
  const terraform = { roots, compose: { enabled: true, max: input.max ?? DEFAULT_COMPOSE_MAX }, ...(binary ? { binary } : {}) } as TerraformConfig;
  return { terraform, components };
}

/** Each root's upstreams among the pipeline's roots: the roots it reads and the roots `waves.after` puts before it. */
function upstreamsOf(input: Pick<CompositionInput, "all" | "deps" | "after">): Map<string, Set<string>> {
  const order = explicitOrder(input.after, input.all);
  return new Map(input.all.map((r) => [r, new Set([...(order.get(r) ?? []), ...(input.deps.get(r) ?? [])].filter((u) => u !== r && input.all.includes(u)))] as const));
}

/** Every root `from` reaches by following `next`, `from` left out. */
function reach(from: string, next: (r: string) => Iterable<string>): Set<string> {
  const seen = new Set<string>();
  const queue = [...next(from)];
  while (queue.length > 0) {
    const r = queue.pop()!;
    if (seen.has(r) || r === from) continue;
    seen.add(r);
    queue.push(...next(r));
  }
  return seen;
}

export interface RunPlacement {
  /** The wave the run sits in. */
  wave?: number;
  /** Why it has none: a root outside the run that reads it would apply before it. */
  fallback?: ComposeFallback;
}

/**
 * Where a run of `members` sits in the apply's waves (terragucci#1276): the
 * earliest wave a member is in, unless a root outside the run that a member
 * reads, directly or through other roots outside it, applies in that wave or
 * later; then the wave after the last of those. A root outside the run that
 * reads a member must apply after the run: when it is in the run's wave or
 * earlier, the run has no place, and the fallback names that root.
 */
export function placeRun(members: readonly string[], waves: readonly string[][], upstreams: ReadonlyMap<string, ReadonlySet<string>>): RunPlacement {
  const waveOf = new Map(waves.flatMap((w, i) => w.map((r) => [r, i + 1] as const)));
  const inRun = new Set(members);
  const earliest = Math.min(...members.map((r) => waveOf.get(r) ?? Number.POSITIVE_INFINITY));
  if (!Number.isFinite(earliest)) return { fallback: { kind: "one-root", reason: "none of its roots is in a wave of this apply" } };
  // The roots outside the run its members read, followed upstream.
  const outsideUp = new Set<string>();
  for (const m of members) for (const u of reach(m, (r) => upstreams.get(r) ?? [])) if (!inRun.has(u)) outsideUp.add(u);
  const before = [...outsideUp].filter((u) => waveOf.has(u)).sort((a, b) => waveOf.get(b)! - waveOf.get(a)! || (a < b ? -1 : 1));
  const after = before.length && waveOf.get(before[0]!)! >= earliest ? before[0] : undefined;
  const wave = after ? waveOf.get(after)! + 1 : earliest;
  // A root outside the run that reads one of its members, directly or through other roots outside it.
  const downs = new Map<string, Set<string>>();
  for (const [r, us] of upstreams) for (const u of us) downs.set(u, (downs.get(u) ?? new Set()).add(r));
  for (const m of [...members].sort()) {
    for (const d of [...reach(m, (r) => (inRun.has(r) && r !== m ? [] : (downs.get(r) ?? [])))].sort()) {
      if (inRun.has(d)) continue;
      const k = waveOf.get(d);
      if (k !== undefined && k <= wave) {
        const why = after ? `, since it waits for \`${after}\`, a root left out of it that it reads, in wave ${waveOf.get(after)}` : "";
        return { fallback: { kind: "split", root: d, reason: `\`${d}\` reads \`${m}\` of the composed run and applies in wave ${k}, before the run, which applies in wave ${wave}${why}` } };
      }
    }
  }
  return { wave };
}

/** The `key=value` `-backend-config` pairs of the job's own `TF_CLI_ARGS` and `TF_CLI_ARGS_init`. */
function backendConfigArgsOf(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of [env.TF_CLI_ARGS, env.TF_CLI_ARGS_init]) {
    if (typeof v !== "string") continue;
    for (const a of backendConfigArgs(v)) {
      const m = a.match(/^([A-Za-z_][\w-]*)=(.*)$/);
      if (m) out[m[1]!] = m[2]!;
    }
  }
  return out;
}

/** The identity a root's binary runs with: the variables `oidc.roles` sets or drops for it. */
function identityOf(env: NodeJS.ProcessEnv, root: string): string {
  let renv: NodeJS.ProcessEnv;
  try {
    renv = rootRoleEnv(env, root);
  } catch (e) {
    return `error: ${(e as Error).message}`;
  }
  const keys = [...new Set([...Object.keys(env), ...Object.keys(renv)])].filter((k) => env[k] !== renv[k]).sort();
  return JSON.stringify(keys.map((k) => [k, renv[k] ?? null]));
}

/** The members a composed run covers: those of `all` the change reaches and every one of `all` they read, followed upstream. chant's, kept here so a change that applies in waves still names them. */
export function composeSet(all: readonly string[], selected: ReadonlySet<string> | undefined, deps: ReadonlyMap<string, ReadonlySet<string>>): string[] {
  const set = new Set(selected ? [...selected].filter((r) => all.includes(r)) : all);
  const queue = [...set];
  while (queue.length > 0) {
    const r = queue.pop()!;
    for (const u of deps.get(r) ?? []) {
      if (!set.has(u) && all.includes(u)) {
        set.add(u);
        queue.push(u);
      }
    }
  }
  return [...set].sort();
}

/** chant's reason in terragucci's terms: its config keys where chant names its own. */
function inTerragucciTerms(f: { kind: string; reason: string }): string {
  if (f.kind === "identity") return f.reason.replace(/applies under another cloud identity \(`ci\.identity\.cloud`\)/, "runs under another role (`oidc.roles`) or apply group");
  return f.reason
    .replace("`terraform.compose.max`", "`waves.compose_max`")
    .replace(/\(`dependsOn`\)/, "(`waves.after`, or a read a composed run cannot rewrite)")
    .replace(/terraform-apply step/g, "root");
}

/**
 * What `waves.compose` comes to for a change: chant's composition of the
 * pipeline's roots, the wave that runs it and each root's module, or why it
 * applies in waves. A change that cannot compose whole applies wholly in
 * waves: the first root chant leaves out gives the reason.
 */
export async function compositionFor(repo: string, input: CompositionInput): Promise<Composition> {
  const max = input.max ?? DEFAULT_COMPOSE_MAX;
  const ownWaves = (roots: readonly string[]) => new Map(input.waves.flatMap((w, i) => w.map((r) => [r, i + 1] as const)).filter(([r]) => roots.includes(r)));
  const lib = chantCompose;
  const { terraform, components } = chantProject(repo, input);
  const identity = (r: string): string => `${identityOf(input.env, r)}${input.groupOf ? `\ngroup ${input.groupOf(r)}` : ""}`;
  const chant = lib.compositionFor({
    projectRoot: resolve(repo),
    terraform,
    components,
    ...(input.selected ? { selected: input.selected } : {}),
    env: input.env,
    identity,
    binary: (r) => {
      const b = input.binary(r);
      return { name: b.name, ...(b.version ? { version: b.version } : {}) };
    },
  });
  const fallbackOf = (f: { kind: ChantFallbackKind; member?: string; reason: string }): ComposeFallback => ({ kind: f.kind, ...(f.member ? { root: f.member } : {}), reason: inTerragucciTerms(f) });
  const upstreams = upstreamsOf(input);
  // chant judges each member first and the whole change after. Its `one-root` over a change of two or more roots means
  // its checks left one or none: the first root left out is the reason. A whole-change reason chant gives over the roots
  // themselves (`cli-args`, `too-many-roots`, one root reached) stands.
  if (chant.fallback || chant.members.length < 2) {
    const roots = chant.candidates;
    const whole = chant.fallback && !(chant.fallback.kind === "one-root" && roots.length > 1) ? chant.fallback : undefined;
    const first = whole ?? chant.fallbacks[0] ?? chant.fallback ?? { kind: "one-root" as const, reason: "fewer than two of its roots compose" };
    return { roots, order: chant.order.length ? chant.order : lib.readOrder(roots, input.deps), max, modules: chant.modules.size ? chant.modules : lib.moduleNames(roots), reads: readsOf(chant, roots), ownWave: ownWaves(roots), chant, terraform, fallback: fallbackOf(first) };
  }
  // Part of the change composes (terragucci#1276): chant's members are the run, and each root it left out applies in its own wave.
  const roots = [...chant.members].sort();
  const leftOut = chant.fallbacks.filter((f) => f.member !== undefined).map(fallbackOf);
  const base = {
    roots,
    ...(leftOut.length ? { leftOut } : {}),
    order: chant.order.length ? chant.order : lib.readOrder(roots, input.deps),
    max,
    modules: chant.modules.size ? chant.modules : lib.moduleNames(roots),
    reads: readsOf(chant, roots),
    ownWave: ownWaves(roots),
    // chant composes the members it kept as estates.
    ...(chant.estate ? { estate: true } : {}),
    chant,
    terraform,
  };
  const placed = placeRun(roots, input.waves, upstreams);
  return placed.wave === undefined ? { ...base, fallback: placed.fallback! } : { ...base, wave: placed.wave };
}

/** Each member's reads of another member, as the run rewrites them. */
function readsOf(chant: ChantComposition, roots: readonly string[]): Map<string, ComposedReadBlock[]> {
  return new Map(roots.map((r) => [r, (chant.reads.get(r) ?? []).flatMap((x) => (x.via === "vars" ? [] : [{ name: x.name, upstream: x.upstream }]))] as const));
}

/** The one line a note, a log and the report's fallback reason say for a change that applies in waves. */
export function fallbackLine(f: ComposeFallback): string {
  return `**Applies in waves** (\`waves.compose\`): ${f.reason}.`;
}

/** The composed root of an estate run, written into the checkout: chant's, one `module` call per estate. */
export async function writeEstateRoot(repo: string, c: Composition): Promise<ChantComposedRoot> {
  if (!c.chant) throw new Error("the composition was not made by compositionFor");
  return chantComposeRun.writeEstateRoot({ projectRoot: resolve(repo), composition: c.chant });
}

// ── the run ───────────────────────────────────────────────────────────────

/** What a composed run calls out to for each member: its `ci.hooks`, and the sources check after its init. */
export interface ComposeHooks {
  /** Run one moment's hooks for a member; the error when one failed it. A hook given the plan file gets the composed one. */
  step?: (root: string, when: HookMoment, planFile?: string) => Promise<string | undefined>;
  /** After a member's init, before anything of it plans: the error when the sources check refuses what init fetched. */
  afterInit?: (root: string, env: NodeJS.ProcessEnv) => Promise<string | undefined>;
  log: (line: string) => void;
}

export interface ComposeRunOptions {
  repo: string;
  composition: Composition;
  /** The binary every member runs: its path and its name. */
  binary: { path: string; name: string };
  /** The job's environment, with the shared provider cache. Each member's own role is added to it. */
  env: NodeJS.ProcessEnv;
  /** A directory of the job's own for the plan file and the states it writes. */
  work: string;
  /** Take each state's lock (an apply); a plan takes none. */
  lock: boolean;
  /** Names the run in the locks it takes. */
  runId?: string;
  hooks: ComposeHooks;
  exec?: BinaryExec;
  /** How long to wait before each retry of a state's write. Default chant's: five retries, inside the lock timeout of 5 minutes. */
  retryDelays?: number[];
  /** The init of each member, one at a time when they share a provider cache. */
  initTurn?: <T>(fn: () => Promise<T>) => Promise<T>;
}

/** The composed plan, cut back into each member's part. */
export interface ComposedPlan {
  /** Why it did not plan, and the member it is about when there is one. */
  error?: string;
  root?: string;
  plan?: unknown;
  planFile: string;
  text?: string;
  /** The digest the gate binds: chant's digest of the composed plan, joined with the generated files. Empty when it failed. */
  digest: string;
  generated: [string, string][];
  /** Each member's part of the plan JSON and of its text. */
  slices: Map<string, unknown>;
  texts: Map<string, string>;
  /** Each member's reads of another member. */
  reads: Map<string, ReportRead[]>;
  /** The members that read a value of another member unknown at plan time. */
  unknown: string[];
  changes: number;
  destroys: number;
  /** The binary's `Plan:` line for the whole run. */
  summary: string;
}

/** How a composed apply ended. */
export interface ComposedApply {
  ok: boolean;
  members: ReportComposedMember[];
  /** The members whose state the run wrote or left as it was: their backend holds what applied to them. */
  settled: string[];
  /** `show -json` of each member's part of the working state, as if the member had applied alone: where the report reads the values its plan left unknown. */
  shown?: Map<string, unknown>;
  error?: string;
}

/** A member's read of another member, as the report names it. */
function reportRead(r: ChantMemberRead): ReportRead {
  return { upstream: r.upstream, data: r.name, outputs: "planned", ...(r.unknown.length ? { unknown: [...r.unknown] } : {}), composed: true };
}

/**
 * One composed run: plan it (`plan`), then apply it once the gate lets it
 * through (`apply`), then `release` whatever happened. chant's run does the
 * work; this runs terragucci's hooks and sources check around each member and
 * says what came of it in terragucci's shapes.
 */
export class ComposedRun {
  private inner?: ChantRunner;
  private readonly lib: ChantComposeRun = chantComposeRun;
  private planned?: ComposedPlan;

  constructor(private readonly o: ComposeRunOptions) {}

  private get c(): Composition {
    return this.o.composition;
  }

  /** A member's environment: the job's with its role. */
  rootEnv(root: string): NodeJS.ProcessEnv {
    return rootRoleEnv(this.o.env, root);
  }

  private get estate(): boolean {
    return this.c.chant?.estate === true;
  }

  /** chant's run, made once. Throws for a composition chant did not make or that falls back, or when the installed chant has no composed run. */
  private async runner(): Promise<ChantRunner> {
    if (this.inner) return this.inner;
    const { chant, terraform } = this.c;
    if (!chant || !terraform) throw new Error("the composition was not made by compositionFor");
    const lib = this.lib;
    const { EstateRun, ComposedRun: ChantComposedRun } = lib;
    const log = (l: string) => this.o.hooks.log(l);
    if (chant.estate) {
      this.inner = new EstateRun({ projectRoot: resolve(this.o.repo), composition: chant, terraform, env: this.o.env, binary: this.o.binary.path, work: this.o.work, ...(this.o.exec ? { exec: this.o.exec } : {}), log });
      return this.inner;
    }
    // Every member has the same role, or the change would not compose: the first member's is the run's.
    const env = rootRoleEnv(this.o.env, this.c.order[0]!);
    // Each root's init reads TF_CLI_ARGS_init for its backend settings, as a root planned alone does: chant passes no -backend-config of its own.
    const runTerraform = { ...terraform, roots: Object.fromEntries(Object.entries(terraform.roots).map(([k, r]) => [k, { dir: r.dir }])) } as TerraformConfig;
    this.inner = new ChantComposedRun({
      projectRoot: resolve(this.o.repo),
      composition: chant,
      terraform: runTerraform,
      binary: { path: this.o.binary.path, name: this.o.binary.name },
      env,
      work: this.o.work,
      lock: this.o.lock,
      ...(this.o.runId ? { runId: this.o.runId } : {}),
      ...(this.o.exec ? { exec: this.o.exec } : {}),
      ...(this.o.retryDelays ? { retryDelays: this.o.retryDelays } : {}),
      ...(this.o.initTurn ? { initTurn: this.o.initTurn } : {}),
      reportDir: join(this.o.repo, UNWRITTEN_REPORT_DIR),
      hook: (member, moment, planFile) => this.hook(member, moment, planFile),
      log,
    });
    return this.inner;
  }

  /**
   * A member's hooks at one moment. The sources check runs at its
   * `before-plan`: chant inits every member, takes the locks and pulls the
   * states first, and nothing of it has planned yet.
   */
  private async hook(member: string, moment: HookMoment, planFile?: string): Promise<string | undefined> {
    if (moment === "before-plan" && this.o.hooks.afterInit) {
      const e = await this.o.hooks.afterInit(member, this.rootEnv(member));
      if (e) return e;
    }
    return this.o.hooks.step ? this.o.hooks.step(member, moment, planFile) : undefined;
  }

  private failedPlan(error: string, root?: string): ComposedPlan {
    return { error, ...(root ? { root } : {}), planFile: join(this.o.work, "composed.tfplan"), digest: "", generated: [], slices: new Map(), texts: new Map(), reads: new Map(), unknown: [], changes: 0, destroys: 0, summary: "" };
  }

  /**
   * An estate run's members before chant plans them: each member's
   * `before-observe` hooks, its init in its own directory (which fetches what
   * the sources check reads), the sources check and its `before-plan` hooks.
   * chant's estate run inits only the composed root.
   */
  private async estateBefore(): Promise<ComposedPlan | undefined> {
    const turn = this.o.initTurn ?? ((fn) => fn());
    const exec = this.o.exec ?? (await import("./migrate")).runBinary;
    for (const r of this.c.order) {
      const env = this.rootEnv(r);
      let e = await this.o.hooks.step?.(r, "before-observe");
      if (e) return this.failedPlan(e, r);
      const init = await turn(() => exec(this.o.binary.path, ["init", "-input=false", "-no-color"], join(this.o.repo, r), env));
      if (init.code !== 0) return this.failedPlan(`init failed\n${init.out.trim().split("\n").slice(-40).join("\n")}`, r);
      e = await this.hook(r, "before-plan");
      if (e) return this.failedPlan(e, r);
    }
    return undefined;
  }

  /** Plan the composed run once, cut back into each member's part. */
  async plan(): Promise<ComposedPlan> {
    let runner: ChantRunner;
    try {
      runner = await this.runner();
    } catch (e) {
      return this.failedPlan((e as Error).message);
    }
    if (this.estate) {
      const stop = await this.estateBefore();
      if (stop) return stop;
    }
    const p = await runner.plan();
    if (p.fallback) return this.failedPlan(p.fallback.reason, p.fallback.member);
    if (p.error || p.plan === undefined) return this.failedPlan(p.error ?? "the composed run did not plan", p.member);
    if (this.estate) {
      for (const r of this.c.order) {
        const e = await this.o.hooks.step?.(r, "after-plan", p.planFile);
        if (e) return this.failedPlan(e, r);
      }
    }
    const slices = new Map<string, unknown>();
    const texts = new Map<string, string>();
    const reads = new Map<string, ReportRead[]>();
    for (const r of this.c.order) {
      const m = p.members[r];
      slices.set(r, m?.slice);
      texts.set(r, p.texts[r] ?? "");
      if (m?.reads.length) reads.set(r, m.reads.map(reportRead));
    }
    const unknown = (p as Partial<StateRunPlan>).unknownReads ?? this.c.order.filter((r) => (p.members[r]?.reads ?? []).some((x) => x.unknown.length > 0)).sort();
    const planned: ComposedPlan = { plan: p.plan, planFile: p.planFile, text: p.text, digest: p.digest, generated: p.generated, slices, texts, reads, unknown, changes: p.counts.changes, destroys: p.counts.destroys, summary: p.summary };
    this.planned = planned;
    return planned;
  }

  /**
   * Apply the saved plan. chant splits the working state by module and
   * writes each changed state, upstreams first, whether the apply finished or
   * not; a state it could not write is kept beside it with its lock held.
   */
  async apply(): Promise<ComposedApply> {
    const p = this.planned;
    const module = (r: string): string => `module.${this.c.modules.get(r)}`;
    const notStarted = (error: string, root?: string, rootError?: string): ComposedApply => ({
      ok: false,
      members: this.c.order.map((r) => ({ root: r, module: module(r), apply: "not-started" as const, ...(r === root && rootError ? { error: rootError } : {}) })),
      settled: [],
      error,
    });
    if (!p?.plan || !this.inner) return { ok: false, members: this.c.order.map((r) => ({ root: r, module: module(r) })), settled: [], error: "the composed run did not plan" };
    if (this.estate) {
      for (const r of this.c.order) {
        const e = await this.o.hooks.step?.(r, "before-apply", p.planFile);
        if (e) return notStarted(`a step before the apply of ${r} failed, so nothing applied`, r, e);
      }
    }
    const a = await this.inner.apply();
    const state = "settled" in a ? (a as ChantStateRunApply) : undefined;
    const members: ReportComposedMember[] = this.c.order.map((r) => {
      const o = a.members[r];
      if (!o) return { root: r, module: module(r) };
      const s = state?.members[r];
      const written = s ? s.state : o.done > 0 ? "written" : "unchanged";
      return {
        root: r,
        module: module(r),
        apply: o.status,
        changes: { done: o.done, planned: o.planned },
        state: written,
        ...(s?.kept ? { kept: s.kept } : {}),
        ...(s?.lockHeld ? { lock_held: true } : {}),
        ...(o.error ? { error: o.error } : {}),
      };
    });
    let ok = a.ok;
    if (this.estate) {
      for (const row of members) {
        if (row.apply !== "applied" && row.apply !== "no-changes") continue;
        const e = await this.o.hooks.step?.(row.root, "after-apply");
        if (e) {
          row.error = e;
          ok = false;
        }
      }
    }
    const shown = new Map<string, unknown>();
    if (state) for (const [r, v] of Object.entries(state.shown)) shown.set(r, v);
    else {
      // What each estate holds after the apply: the post-apply plan's prior state, which choudoufu builds from the records and the live system, cut per member.
      const prior = (a.after as { prior_state?: { values?: unknown } } | undefined)?.prior_state;
      if (prior) for (const r of this.c.order) shown.set(r, { ...prior, values: this.lib.moduleValues(prior.values, this.c.modules.get(r)!, {}) });
    }
    const settled = state ? state.settled : [...this.c.order];
    const error = ok ? undefined : (a.error ?? members.find((m) => m.error)?.error ?? "the composed apply failed");
    return { ok, members, settled, ...(shown.size ? { shown } : {}), ...(error ? { error } : {}) };
  }

  /** Release every lock but those held on purpose for a state that could not be written, and take the composed root away. */
  async release(): Promise<void> {
    await this.inner?.release();
  }
}

/**
 * The apply's waves with a composed run in the earliest wave its roots are
 * in: its roots taken out of every wave, and in that wave either the run's
 * target (`target`, as chant's spec holds it) or its roots, upstreams first
 * (as the run view and the gates read them). A wave left with none stays,
 * empty: it finds nothing to apply.
 */
export function wavesWithRun(waves: readonly string[][], c: Composition | undefined, target: boolean): string[][] {
  if (!c || c.wave === undefined || c.fallback) return waves.map((w) => [...w]);
  const inRun = new Set(c.roots);
  return waves.map((w, i) => [...w.filter((r) => !inRun.has(r)), ...(i + 1 === c.wave ? (target ? [composeTarget(c.wave)] : c.order) : [])]);
}

/**
 * The waves as chant's spec holds them: wavesWithRun's, with each wave the
 * run emptied listing the run's target, where its roots apply. chant refuses
 * a wave with no runs, and it numbers waves by their place in the spec, so
 * leaving one out would move every later wave onto another gate. A job runs
 * only its own wave of the spec, and an emptied wave's job ends before it
 * asks chant (apply.ts runWaves), so only the composed wave's job runs it.
 */
export function specWavesWithRun(waves: readonly string[][], c: Composition | undefined): string[][] {
  const out = wavesWithRun(waves, c, true);
  if (!c || c.wave === undefined || c.fallback) return out;
  const target = composeTarget(c.wave);
  return out.map((w, i) => (w.length === 0 && waves[i]!.length > 0 ? [target] : w));
}

/**
 * The waves as a spec on chant's step holds them (terragucci#1303): the
 * composed wave lists the run's roots, upstreams first, which chant plans
 * and applies together as one composed run, and each wave the run emptied
 * keeps the run's target so it keeps its place (its job ends before it asks
 * chant).
 */
export function stepWavesWithRun(waves: readonly string[][], c: Composition | undefined): string[][] {
  const out = specWavesWithRun(waves, c);
  if (!c || c.wave === undefined || c.fallback) return out;
  const target = composeTarget(c.wave);
  return out.map((w, i) => (i + 1 === c.wave ? w.flatMap((r) => (r === target ? c.order : [r])) : w));
}

/** The log line that says what `waves.compose` came to. */
export function compositionLine(c: Composition): string {
  if (c.fallback || c.wave === undefined) return `compose: ${c.fallback?.reason ?? "no wave runs it"}, so the change applies in waves`;
  const left = c.leftOut?.length ? `; ${c.leftOut.map((f) => `${f.root} applies in its own wave (${f.reason})`).join("; ")}` : "";
  return `compose: ${c.order.join(", ")} apply as one composed run in wave ${c.wave} (${composeTarget(c.wave)})${left}`;
}

/** `Report.compose` from a composition. */
export function reportCompose(c: Composition): ReportCompose {
  const run = c.wave !== undefined && !c.fallback;
  return { roots: c.roots, max: c.max, ...(run ? { wave: c.wave } : {}), ...(run && c.leftOut?.length ? { left_out: c.leftOut } : {}), ...(c.estate ? { estate: true as const } : {}), ...(c.fallback ? { fallback: c.fallback } : {}) };
}
