/**
 * `rollouts.soak` on chant's rollout soak: a wave that applied waits before
 * the next one opens, and what must hold on its roots meanwhile.
 *
 * chant decides, records a `/terragucci skip-soak` comment on the gate ledger
 * and words the wait (`@intentius/chant/rollout`). This file maps terragucci's
 * keys onto chant's soak and chant's status back onto the fields a script
 * reads:
 *
 * - `rollouts.soak` takes the stage soak's words (`duration`, and `checks`
 *   with `kind` and `on_fail`), and each check goes to chant as written. The
 *   earlier spelling still reads: `after` is the `duration`, and each
 *   `conditions` entry is a check of that kind with `onFail: "hold"`, so a
 *   finding holds the next wave and keeps the time elapsed;
 * - an `overrides` entry takes its `module` (or `provider`) glob as a member
 *   glob, matched against the rollout's name with and without the registry
 *   host and its aliases;
 * - the policy check reads the denials on the gate ledger of the user's
 *   repository. Drift and apply read the forge, as chant reads them.
 */
import { execFileSync } from "node:child_process";
import type { GateLedgerPort } from "@intentius/chant/op/gate";
import type { Soak, SoakCheck, SoakCheckReader, SoakOverride as ChantOverride } from "@intentius/chant/pipeline/soak";
import { soakCheckReader, type SoakSources } from "@intentius/chant/pipeline/soak-checks";
import { decideRolloutSoak, rolloutSoakOp, rolloutSoakRule, rolloutSoakSources, type RolloutForge, type RolloutSoakStatus, type SoakedWave } from "@intentius/chant/rollout";
import { productWords, TERRAGUCCI_WORDS } from "../ci-words";
import type { RolloutSoakCheck, SoakCondition, SoakSettings } from "../config";
import { namesOf } from "./releases";

export { rolloutSoakGate } from "@intentius/chant/rollout";

/** The op a rollout's soak gates are recorded under on the gate ledger. */
export const ROLLOUT_SOAK_OP = rolloutSoakOp(TERRAGUCCI_WORDS);

/** The soak a rollout is under: the wait, and the conditions. */
export interface SoakRule {
  /** The duration as written (`24h`). */
  after: string;
  afterMs: number;
  conditions: SoakCondition[];
}

/** A soak map's checks for chant: `checks` as written (chant's `onFail`, its default when unset), else the earlier `conditions`, each holding. */
const chantChecks = (s: { checks?: RolloutSoakCheck[]; conditions?: SoakCondition[] }): SoakCheck[] | undefined =>
  s.checks ? s.checks.map((c) => ({ kind: c.kind, ...(c.on_fail ? { onFail: c.on_fail } : {}) })) : s.conditions?.map((kind) => ({ kind, onFail: "hold" as const }));

/**
 * `rollouts.soak` as chant's soak, for a rollout of `kind`. An override of the
 * other kind can never name the rollout and is left out.
 */
export function chantSoakOf(soak: SoakSettings | undefined, kind: "module" | "provider"): Soak | undefined {
  if (!soak) return undefined;
  const overrides: ChantOverride[] = (soak.overrides ?? [])
    .filter((o) => (kind === "module" ? o.module : o.provider) !== undefined)
    .map((o) => ({
      members: [(kind === "module" ? o.module : o.provider)!],
      ...(o.after !== undefined ? { duration: o.after } : {}),
      ...(chantChecks(o) ? { checks: chantChecks(o)! } : {}),
    }));
  const checks = chantChecks(soak);
  return { duration: soak.after, ...(checks ? { checks } : {}), ...(overrides.length > 0 ? { overrides } : {}) };
}

/** The spellings of a rollout an override glob may match. */
export const rolloutNames = (kind: "module" | "provider", name: string, aliases: string[] = []): string[] => [...new Set([...namesOf({ kind, name }), ...aliases])];

/** The rule for a rollout: the soak's own `after` and `conditions`, then the first override whose glob names it. */
export function soakRuleFor(soak: SoakSettings | undefined, kind: "module" | "provider", name: string, aliases: string[] = []): SoakRule | undefined {
  const chant = chantSoakOf(soak, kind);
  if (!chant) return undefined;
  const rule = rolloutSoakRule(chant, { names: rolloutNames(kind, name, aliases) });
  return { after: rule.duration, afterMs: rule.durationMs, conditions: rule.checks.map((c) => c.kind as SoakCondition) };
}

/** One thing a condition found that holds the next wave. */
export interface Finding {
  condition: SoakCondition;
  project: string;
  roots: string[];
  detail: string;
}

/** Where a rollout stands against its soak: chant's status, with `after`, `conditions` and `findings` as scripts read them. */
export interface SoakStatus extends RolloutSoakStatus {
  after: string;
  conditions: SoakCondition[];
  findings: Finding[];
}

export function soakStatus(s: RolloutSoakStatus): SoakStatus {
  const findings = s.state !== "soaking" ? [] : s.decision.holds.flatMap((h): Finding[] => (h.reason === "time" || h.reason === "clock-unknown" ? [] : [{ condition: h.kind as SoakCondition, project: h.member ?? "", roots: h.targets ?? [], detail: h.detail }]));
  return { ...s, after: s.duration, conditions: s.checks as SoakCondition[], findings };
}

/** A project of the rollout: its checkout of the default branch, and its forge. */
export interface SoakProject {
  key: string;
  dir: string;
  forge: RolloutForge;
}

/** Each project with the commit its checkout is at, read when a check asks for it. */
const withHead = (projects: ReadonlyMap<string, SoakProject>) =>
  new Map([...projects].map(([key, p]) => [key, { forge: p.forge, get head() { return execFileSync("git", ["-C", p.dir, "rev-parse", "HEAD"], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim(); } }]));

/** The sources chant's drift, apply and policy checks read: the forge, and the denials on the gate ledger of `repo`. */
export function forgeSources(projects: ReadonlyMap<string, SoakProject>, repo: string): SoakSources {
  return rolloutSoakSources({
    projects: withHead(projects),
    words: productWords(),
    async denials(_env, _member, targets) {
      const { readLedger } = await import("../apply");
      const { OVERRIDE_LEDGER, recordedDenials } = await import("../override");
      return recordedDenials(readLedger(repo, OVERRIDE_LEDGER))
        .filter((d) => targets.includes(d.gate))
        .map((d) => ({ target: d.gate, at: d.timestamp, rules: d.rules ?? [] }));
    },
  });
}

/** What a rollout's soak reads and records. */
export interface SoakContext {
  kind: "module" | "provider";
  name: string;
  aliases?: string[];
  now: number;
  projects: Map<string, SoakProject>;
  /** The user's repository, where the gate ledger is read. */
  repo: string;
  /** What the checks read. Default: the forge and the gate ledger. */
  read?: SoakCheckReader;
  /** Where a skip is recorded. Absent, it is not (a dry run). */
  gates?: GateLedgerPort;
}

/** Decide the soak of one wave that applied, at `ctx.now`, outside a rollout's run. */
export async function soakOf(_rule: SoakRule, soaked: SoakedWave, ctx: SoakContext, settings: SoakSettings): Promise<SoakStatus> {
  return soakStatus(
    await decideRolloutSoak(chantSoakOf(settings, ctx.kind)!, soaked, {
      words: productWords(),
      kind: ctx.kind,
      name: ctx.name,
      names: rolloutNames(ctx.kind, ctx.name, ctx.aliases),
      now: ctx.now,
      projects: withHead(ctx.projects),
      read: ctx.read ?? soakCheckReader(forgeSources(ctx.projects, ctx.repo)),
      ...(ctx.gates ? { gates: ctx.gates } : {}),
    }),
  );
}
