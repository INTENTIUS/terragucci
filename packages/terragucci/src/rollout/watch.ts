/**
 * `rollouts.watch`: start a rollout when a module or provider a root uses has
 * a newer release.
 *
 * The `rollouts` job runs this after it has continued the rollouts in flight.
 * It reads each root on the default branch for the module calls that pin an
 * exact version and the providers its lock file holds, and keeps the ones a
 * rule of `rollouts.watch` names. chant's `watchReleases` does the rest: it
 * asks for the releases, picks the newest one the rule follows that is old
 * enough, takes a Renovate or Dependabot pull request for the same bump as
 * the canary, and starts an ordinary rollout from the version the roots are
 * at.
 *
 * A module call whose `version` is a constraint is not followed: the
 * constraint already floats, and a release outside it needs the constraint
 * changed. `terragucci pin modules` turns those into exact pins, and the
 * watch follows them from then on.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Hcl2Json } from "@intentius/chant/terraform/parse";
import { mergeApplied, watchReleases, type CommitCheck, type RolloutForge, type WatchAction, type WatchedPackage } from "@intentius/chant/rollout";
import { isTerragruntFile, readModulePin } from "@intentius/chant-lexicon-terraform/pin";
import { productWords } from "../ci-words";
import { ConfigError, FOLLOW_DEFAULT, findConfig, loadConfig, resolveRepo, rolloutsWatch, ttlMs, type WatchRule } from "../config";
import { globMatch } from "../detect";
import { parseSemver } from "../publish/semver";
import { detectShape } from "../shape";
import { loadHclParser } from "./parser";
import { continueRollouts, openProjects, rollout, rootsOf, type InFlight, type RolloutOptions, type RolloutResult } from "./index";
import { LOCK_FILE, readLock } from "./lock";
import { pinFiles, pinVersion } from "./pins";
import { inMinAgeWords, namesOf, registrySources, type ReleaseSources, type Subject } from "./releases";

export type { WatchAction } from "@intentius/chant/rollout";

export interface WatchOptions extends Omit<RolloutOptions, "kind" | "name" | "to" | "from" | "only"> {
  /** The rules. Default: the config's `rollouts.watch`. */
  watch?: WatchRule[];
  /** The releases a subject has and when. Default: the registries. */
  sources?: ReleaseSources;
  /** The rollouts in flight, when the caller has just read them. */
  inFlight?: InFlight[];
  now?: Date;
}

export interface Watched extends Omit<WatchedPackage, "ranges"> {
  kind: Subject["kind"];
  action: WatchAction;
  /** Roots whose call names a constraint, which the watch does not follow. */
  constraints?: string[];
  result?: RolloutResult;
}

export interface WatchResult {
  mode: "dry-run" | "apply";
  watched: Watched[];
}

/** 1 when a watched subject's run threw. */
export const watchExit = (r: WatchResult): number => (r.watched.some((w) => w.action === "failed") ? 1 : 0);

interface Seen {
  subject: Subject;
  rule: WatchRule;
  /** Roots by the exact version they pin. */
  pins: Map<string, string[]>;
  constraints: string[];
}

const isLocal = (source: string): boolean => /^\.\.?\//.test(source);

/** Every remote module call that pins an exact version or names a constraint, and every locked provider, by root. */
async function scan(dir: string, roots: string[], rules: WatchRule[], parser: Hcl2Json): Promise<Seen[]> {
  const found = new Map<string, Seen>();
  const ruleFor = (subject: Subject): WatchRule | undefined =>
    rules.find((r) => (subject.kind === "module" ? r.module : r.provider) !== undefined && namesOf(subject).some((n) => globMatch((subject.kind === "module" ? r.module : r.provider)!, n)));
  const seen = (subject: Subject): Seen | undefined => {
    const id = `${subject.kind}\0${subject.name}`;
    const held = found.get(id);
    if (held) return held;
    const rule = ruleFor(subject);
    if (!rule) return undefined;
    const s: Seen = { subject, rule, pins: new Map(), constraints: [] };
    found.set(id, s);
    return s;
  };
  for (const root of roots) {
    for (const file of pinFiles(dir, root)) {
      const tree = (await parser.parse(file, readFileSync(join(dir, file), "utf-8"))) as Record<string, unknown>;
      const bodies: Record<string, unknown>[] = isTerragruntFile(file)
        ? ((tree.terraform as Record<string, unknown>[] | undefined) ?? [])
        : Object.values((tree.module as Record<string, Record<string, unknown>[]> | undefined) ?? {}).flat();
      for (const body of bodies) {
        if (typeof body.source !== "string" || isLocal(body.source)) continue;
        const pin = readModulePin(body.source, typeof body.version === "string" ? body.version : undefined);
        const s = seen({ kind: "module", name: pin.module });
        if (!s) continue;
        if (pin.pin !== null) {
          const v = pinVersion(pin.pin);
          if (parseSemver(v)) s.pins.set(v, [...new Set([...(s.pins.get(v) ?? []), root])]);
        } else if (pin.at === "version" && /is a constraint/.test(pin.unpinned ?? "")) s.constraints.push(root);
      }
    }
    const lock = join(dir, root, LOCK_FILE);
    if (existsSync(lock)) {
      for (const [address, version] of readLock(readFileSync(lock, "utf-8"))) {
        const s = seen({ kind: "provider", name: address });
        if (s && parseSemver(version)) s.pins.set(version, [...new Set([...(s.pins.get(version) ?? []), root])]);
      }
    }
  }
  return [...found.values()].sort((a, b) => (a.subject.name < b.subject.name ? -1 : a.subject.name > b.subject.name ? 1 : 0));
}

/** Whether a merge commit's apply has finished: per-root `apply/<root>` checks when there are some, else the apply jobs. */
export const botApply = (checks: CommitCheck[]): CommitCheck["state"] => mergeApplied(checks, productWords());

export async function watchRollouts(cwd: string, options: WatchOptions = {}): Promise<WatchResult> {
  const mode = options.mode ?? "dry-run";
  let repo: string;
  try {
    repo = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    throw new ConfigError("terragucci rollouts.watch runs in a git repository");
  }
  const configPath = options.config ?? findConfig(repo);
  const config = configPath ? await loadConfig(configPath) : {};
  const rules = options.watch ?? (config.projects ? [] : rolloutsWatch(resolveRepo(config).rollouts));
  if (rules.length === 0) return { mode, watched: [] };
  if (config.projects) throw new ConfigError("rollouts.watch reads the roots of one repository, so it runs in a repository with its roots, not a control repository");
  const refused = detectShape(repo, resolveRepo(config)).refuses("rollouts");
  if (refused) throw new ConfigError(`terragucci rollouts.watch: ${refused}`);

  const { watch: _watch, sources: given, inFlight: read, now, mode: _mode, ...rest } = options;
  const inFlight = read ?? (await continueRollouts(repo, { ...rest, mode: "dry-run" })).rollouts;
  const parser = options.parser ?? (await loadHclParser("terragucci rollouts.watch reads module calls"));

  const projects: Awaited<ReturnType<typeof openProjects>> = [];
  let seen: Seen[];
  let forge: RolloutForge;
  try {
    await openProjects(repo, config, { ...rest, mode }, projects);
    const project = projects[0]!;
    seen = await scan(project.dir, rootsOf(project), rules, parser);
    forge = project.forge;
  } finally {
    for (const p of projects) p.cleanup();
  }

  const packages = await watchReleases({
    subjects: seen.map((s) => ({
      ...s.subject,
      names: namesOf(s.subject),
      pins: s.pins,
      ranges: s.constraints,
      rule: { follow: s.rule.follow ?? FOLLOW_DEFAULT, ...(s.rule.min_age !== undefined ? { minAgeMs: ttlMs(s.rule.min_age)! } : {}) },
    })),
    sources: (given ?? registrySources({ fetch: options.registryFetch })) as Parameters<typeof watchReleases>[0]["sources"],
    inFlight,
    forge,
    start: (subject, from, to) => rollout(repo, { ...rest, kind: subject.kind as Subject["kind"], name: subject.name, from, to, mode }),
    ...(now ? { now } : {}),
    words: productWords(),
  });
  return { mode, watched: packages.map((w, i) => told(w, seen[i]!, inFlight)) };
}

/** chant's answer for one package with terragucci's words: the setting's name, the constraints it leaves alone, and the command that moves what a finished rollout left behind. */
function told({ ranges, ...w }: WatchedPackage, s: Seen, inFlight: readonly InFlight[]): Watched {
  const { kind, name } = s.subject;
  const base = { ...w, kind, ...(ranges ? { constraints: ranges } : {}) } as Watched;
  const ran = w.action === "skipped" && !w.result && w.to !== undefined && inFlight.some((r) => r.kind === kind && r.name === name && r.to === w.to && r.action === "done");
  if (ran) {
    const left = s.pins.get(w.from!)?.length ?? 0;
    return { ...base, reason: `a rollout to ${w.to} already ran; ${left} root${left === 1 ? " is" : "s are"} still at ${w.from}, and terragucci rollout ${kind === "provider" ? "--provider " : ""}${name} ${w.to} --from ${w.from} moves them` };
  }
  const n = s.constraints.length;
  const note = n > 0 && ["skipped", "held", "up-to-date", "started", "would-start"].includes(w.action) ? `. ${n === 1 ? "One root names" : `${n} roots name`} a version constraint, which the watch does not follow; terragucci pin modules makes it an exact pin.` : "";
  return w.reason === undefined ? base : { ...base, reason: `${inMinAgeWords(w.reason)}${note}` };
}

export function describeWatch(r: WatchResult): string {
  if (r.watched.length === 0) return "rollouts.watch names no module or provider the roots use";
  return r.watched
    .map((w) => {
      const what = w.kind === "module" ? w.name : `provider ${w.name}`;
      const move = w.to ? `${w.from} -> ${w.to}` : `at ${w.at.join(", ") || "no exact pin"}${w.latest ? `, newest ${w.latest}` : ""}`;
      return `${what} ${move}: ${w.action}${w.reason ? ` (${w.reason})` : ""}`;
    })
    .join("\n");
}
