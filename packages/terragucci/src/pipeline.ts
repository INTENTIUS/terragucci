/**
 * `.chant/pipeline.ts` from terragucci.yml: `promotion`, `environments` and
 * `waves` mapped onto chant's pipeline declaration (`@intentius/chant/pipeline`).
 *
 * terragucci maps and chant does the rest. `pipelineFromConfig` reads the
 * stage keys of chant's vocabulary page as terragucci.yml spells them under
 * `environments.<name>` (`hold`, `freeze`, `failure_tolerance`, `after`,
 * `queue`, `urgent`, `pause_after_rollback`, `on_verify_fail`, `canary`,
 * `soak`, `publish`, `reads`, `agent_steps`, `approval_rules`, `risk`,
 * `replan_dependents`), and this file gives it the rest:
 *
 * - each stage's waves: the waves of the committed waves spec
 *   (`.chant/op-waves/tf-apply.spec.json`, which `terragucci init` writes)
 *   cut to the roots of that environment, in the same order. A stage's first
 *   wave is its canary when every root in it matches `waves.canary` and the
 *   stage's soak has a check, so the canary maps the existing key and has
 *   none of its own;
 * - the top-level `risk` and `replan_dependents`, which every stage takes;
 * - `release` as written, with terragucci as the bin its cut runs as, and
 *   `recheck` as it is. With `promotion`, the merge path's last wave runs
 *   chant's release cut after its apply (firstStageRules), so each later
 *   stage promotes that release; `release.cut: false` turns the cut off.
 *
 * With `apply.when: release` (applyWhenOf) the declaration also says how a
 * release is delivered: every stage, the first one included, takes it by a
 * promote through the stage's waves (`promote: { through: "waves", first:
 * true }`), a merge applies nothing and only cuts the release, and
 * `promote.approval` is what an approval covers. The rules the merge path
 * renders at base (./waves-spec.ts) are then the pipeline's `defaults`, since
 * a promote reads its stage's spec from this file alone (releaseDefaults).
 *
 * Which root a component of a release is in each environment is chant's
 * `releaseTargets`, over `environments.<name>.roots` and `.targets`
 * (rootTargets): the stages' waves and terragucci.component.ts both take it.
 *
 * `environments.<name>.hooks.<when>` (chant#5421) reaches `pipelineFromConfig`
 * as written, which maps each `<when>` onto the stage's `hooks`; the merge
 * path's waves, the first stage's, run its hooks beside terragucci's own
 * (firstStageRules).
 *
 * A rule's `roots` is chant's `targets`, as in the top-level `approval_rules`.
 *
 * `terragucci init` writes the file beside the components it writes, and
 * `terragucci ci` writes it again on its own, both with chant's
 * `pipelineSource`; `terragucci ci --check` fails with chant's
 * `checkPipelineFile` when the committed file is not the one the config
 * writes now. With no `promotion`, no file is written: the pipeline is off
 * until a config sets it.
 *
 * Each stage's gate is the one approval a promote into it takes
 * (`pipelineGatedStages`): `terragucci init` writes no component gate for an
 * environment the pipeline gates, and `terragucci promote` and `rollback`
 * check the pipeline chant reads gates that environment before they deploy
 * (`stageGateAtBase`).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkPipelineFile,
  foldPipelineSource,
  pipelineFromConfig,
  wavesPerStage,
  pipelineSoakSection,
  pipelineSource,
  laterStageRisk,
  laterStageRiskLines,
  promoteBase,
  readPipelineAt,
  releaseTargetRun,
  stageWavesSpec,
  writePipelineFile,
  PIPELINE_FILE,
  type ReleaseTargets,
  type PipelineDeclaration,
  type PipelineFailureTolerance,
  type Soak,
  type PipelineEnvironmentConfig,
  type PipelineSpec,
  type PipelineWave,
  type PipelineConfigInput,
  type ApprovalRuleConfig,
  type RiskConfig,
} from "@intentius/chant/pipeline";
import { releaseTargets } from "@intentius/chant-lexicon-terraform/release-targets";
import type { ApprovalGroupConfig } from "@intentius/chant/product/api";
import type { OpWavesSpec } from "@intentius/chant/product/api";
import type { OpWaveHolds, OpWaveHook, OpWaveHooks } from "@intentius/chant/op";
import { environmentSetsProblems, type EnvironmentSet, type EnvironmentSets } from "@intentius/chant/components";
import { applyRuntimeOf, waveRuntime } from "./apply-runtime";
import { globMatch } from "./detect";
import { WAVES_APPROVALS, WAVES_OP, WAVES_SPEC, waveName } from "./chant-waves";
import { approveAbove, costHold, costHoldEnv } from "./cost";
import { applyWhenOf, approvalModeOf, ConfigError, ENVIRONMENT_STAGE_KEYS, normalizeGate, type ApprovalRuleNode, type Gate, type EnvironmentSetSettings, type ProjectSettings, type RiskSettings, type StageApprovalRule } from "./config";
import { environmentOf, topGate } from "./environments";

/** The bin the release cut and the artifacts publish run as on the merge path: `terragucci release cut`, `terragucci pipeline artifacts publish`. */
export const RELEASE_BIN = ["terragucci"] as const;

/** The command that writes the file, as its header and `--check` name it. */
export const PIPELINE_COMMAND = "terragucci ci";
const SOURCE_OPTIONS = { product: "terragucci", config: "terragucci.yml", command: PIPELINE_COMMAND } as const;

/** A stage rule (or group) in chant's words: `roots` is `targets`, the rest as written. */
function stageRule(r: StageApprovalRule): ApprovalRuleConfig | ApprovalGroupConfig {
  if ("all" in r) return { ...(r.name ? { name: r.name } : {}), all: r.all.map(stageRule) };
  if ("any" in r) return { ...(r.name ? { name: r.name } : {}), any: r.any.map(stageRule) };
  const { roots, ...rest } = r;
  return { ...rest, ...(roots?.length ? { targets: [...roots] } : {}) };
}

/** The top-level `approval_rules` (each with `roots`, and one approval unless `count` says more) in chant's words. */
function topRules(rules: readonly ApprovalRuleNode[]): (ApprovalRuleConfig | ApprovalGroupConfig)[] {
  return rules.map((r) => {
    if ("all" in r) return { ...(r.name ? { name: r.name } : {}), all: topRules(r.all) };
    if ("any" in r) return { ...(r.name ? { name: r.name } : {}), any: topRules(r.any) };
    const { roots, count = 1, ...rest } = r;
    return { ...rest, count, targets: [...roots] };
  });
}

/** A `risk` map with its rules in chant's words. `questions` stay out: the wave hands chant its own at base (`riskQuestions`, ./risk-questions.ts). */
const riskConfig = ({ approval_rules, questions: _asked, ...rest }: RiskSettings): RiskConfig => ({ ...rest, ...(approval_rules?.length ? { approval_rules: approval_rules.map(stageRule) } : {}) });

/**
 * The root each component of a release is in each environment of
 * `promotion`: chant's map (`releaseTargets`), with a root in the environment
 * whose globs match it. Where two roots of an environment make one component,
 * `environments.<name>.targets` picks the one a release applies. Its problems
 * name terragucci.yml's keys.
 */
export function rootTargets(promotion: readonly string[], roots: readonly string[], settings: Pick<ProjectSettings, "environments">): ReleaseTargets {
  const targets = Object.fromEntries(promotion.flatMap((env) => (settings.environments?.[env]?.targets ? [[env, settings.environments[env]!.targets!]] : [])));
  return releaseTargets({
    environments: promotion,
    units: roots.filter((r) => promotion.includes(environmentOf(r, settings) ?? "")),
    ...(Object.keys(targets).length ? { targets } : {}),
    environmentOf: (root) => environmentOf(root, settings),
    targetKey: (env, component) => `environments.${env}.targets${component === undefined ? "" : `.${component}`}`,
  });
}

/** The roots no environment of `promotion` applies, which only a merge's waves reach. */
export function rootsOutsidePromotion(map: ReleaseTargets, roots: readonly string[]): string[] {
  const held = new Set(map.components.flatMap((c) => Object.values(c.byEnvironment)));
  return roots.filter((r) => !held.has(r));
}

/**
 * Each stage's waves, by chant's `wavesPerStage`: `layers` (the merge path's
 * waves, canary first) cut to the stage's roots, renumbered from 1. The first
 * wave is marked the canary when `waves.canary` names every root in it, and
 * chant takes the mark off where no wave can wait on it.
 *
 * With `released` each run names its component, which its release record goes
 * under, as the record of a promote by components does. On the merge path
 * the later stages deploy by component already and the runs name none.
 */
function stageWaves(promotion: readonly string[], layers: readonly string[][], settings: Pick<ProjectSettings, "environments" | "waves" | "apply">, released: boolean): Record<string, PipelineWave[]> {
  const canary = settings.waves?.canary ?? [];
  // apply.runtime: each wave of a promote names the runtime its applying jobs start a machine on, with the environment's profile.
  const runtime = released ? applyRuntimeOf(settings) : undefined;
  const map = rootTargets(promotion, layers.flat(), settings);
  if (map.problems.length) throw new ConfigError(`promotion: ${map.problems.join("; ")}`, map.problems);
  const at = releaseTargetRun(map);
  if (released) {
    // A merge applies nothing, so a root no stage holds would never apply.
    const left = rootsOutsidePromotion(map, layers.flat());
    if (left.length) throw new ConfigError(`promotion: ${left.join(", ")} ${left.length === 1 ? "is" : "are"} in no environment of promotion, and with apply.when: release each root applies in its environment's promote; put ${left.length === 1 ? "it" : "them"} in an environment promotion lists, or set apply: { when: merge } in terragucci.yml to apply every root on merge`);
  }
  return wavesPerStage({
    stages: promotion,
    waves: layers.map((roots, i) => ({ name: waveName(i + 1), runs: roots.map((target) => ({ target })) })),
    run: (r, stage) => {
      const there = at(r, stage);
      return there && !released ? { target: there.target } : there;
    },
    empty: "drop",
    name: waveName,
    sort: true,
    wave: (_wave, _runs, stage) => (runtime ? { runtime: waveRuntime(runtime, stage) } : {}),
    ...(canary.length > 0 ? { canary: (root: string) => canary.some((g) => globMatch(g, root)) } : {}),
  });
}

/**
 * What a promote's waves take in place of the rules the merge path renders at
 * base (./waves-spec.ts): the spend rules, who counts at a gate, the notify
 * settings and the cost hold. An approval of the whole promotion is counted
 * at the stage's gate, where chant takes no `involved` rule.
 */
function releaseDefaults(settings: ProjectSettings): NonNullable<PipelineConfigInput["defaults"]> {
  const agent = settings.agent?.login;
  const over = settings.cost ? approveAbove(settings.cost) : undefined;
  const n = settings.notify;
  const notify = n
    ? {
        ...(n.slack ? { slack: n.slack } : {}),
        ...(n.teams ? { teams: n.teams } : {}),
        ...(n.webhook ? { webhook: n.webhook, ...(n.webhook_key ? { key: n.webhook_key } : {}) } : {}),
        ...(n.relay_key ? { relay: n.relay_key } : {}),
        ...(n.relay ? { relayName: n.relay } : {}),
      }
    : {};
  return {
    approvals: {
      ...WAVES_APPROVALS,
      ...(agent && settings.promote?.approval !== "promotion" ? { involved: { agents: [agent], exclude: true } } : {}),
      ...(settings.promote?.approval === "pull-request" ? { pullRequest: { gate: PULL_REQUEST_GATE } } : {}),
    },
    ...(Object.keys(notify).length ? { notify } : {}),
    ...(settings.cost && over !== undefined ? { holds: { cost: costHold(settings.cost, over, costHoldEnv(settings)) } } : {}),
  };
}

/** The gate of a pull request's approval on the `tf-apply` ledger, which `promote.approval: pull-request` reads. */
export const PULL_REQUEST_GATE = "pull-request";

/** The stage keys of one environment, as `pipelineFromConfig` reads them, with its rules in chant's words. */
function stageConfig(e: NonNullable<ProjectSettings["environments"]>[string]): PipelineEnvironmentConfig {
  const picked = Object.fromEntries((ENVIRONMENT_STAGE_KEYS as readonly string[]).filter((k) => (e as unknown as Record<string, unknown>)[k] !== undefined).map((k) => [k, (e as unknown as Record<string, unknown>)[k]]));
  // Read by the mapping below or by chant elsewhere: not keys of pipelineFromConfig.
  for (const k of ["config", "secrets", "imports"]) delete picked[k];
  return {
    ...picked,
    ...(e.gate !== undefined ? { gate: normalizeGate(e.gate) } : {}),
    ...(e.forge_environment !== undefined ? { forge_environment: e.forge_environment } : {}),
    ...(e.approval_rules ? { approval_rules: e.approval_rules.map(stageRule) } : {}),
    ...(e.risk ? { risk: riskConfig(e.risk) } : {}),
  } as PipelineEnvironmentConfig;
}

/**
 * The declaration terragucci.yml makes, or undefined with no `promotion`.
 * `layers` are the merge path's waves, as the committed waves spec lists
 * their roots. `step` is that spec's `step`, which each stage's waves plan
 * and apply through: chant's `stageWavesSpec` refuses a stage with no step,
 * so the merge path could not take its first stage's rules without it.
 * Throws when chant refuses it.
 */
export function pipelineDeclaration(settings: ProjectSettings, layers: readonly string[][], step?: OpWavesSpec["step"]): PipelineDeclaration | undefined {
  const promotion = settings.promotion;
  if (!promotion?.length) return undefined;
  const environments = settings.environments ?? {};
  const released = applyWhenOf(settings) === "release";
  const waves = stageWaves(promotion, layers, settings, released);
  const empty = promotion.filter((stage) => waves[stage]!.length === 0);
  if (empty.length) throw new ConfigError(`promotion: ${empty.join(", ")} ${empty.length === 1 ? "has" : "have"} no roots in the committed waves spec (${WAVES_SPEC}); run terragucci init after adding the environment's roots`);
  const approval = approvalModeOf(settings.approval);
  const input: PipelineConfigInput = {
    name: WAVES_OP,
    promotion,
    environments: Object.fromEntries(promotion.map((stage) => [stage, environments[stage] ? stageConfig(environments[stage]!) : {}])),
    gate: topGate(settings),
    ...(approval ? { approval: approval as NonNullable<PipelineConfigInput["approval"]> } : {}),
    ...(settings.approval_rules?.length ? { approvalRules: topRules(settings.approval_rules) } : {}),
    ...(settings.risk ? { risk: riskConfig(settings.risk) } : {}),
    ...(settings.replan_dependents?.length ? { replanDependents: settings.replan_dependents } : {}),
    waves,
    // A canary mark no wave can wait on (the stage's only wave, or no soak check) is taken off, never refused.
    canary: "where-it-holds",
    defaults: { op: WAVES_OP, ...(step ? { step: structuredClone(step) } : {}), ...(released ? releaseDefaults(settings) : {}) },
    // The merge applies the first stage and cuts a release (chant#5324): `release.cut: false` turns it off. The cut
    // and the artifacts publish run as terragucci, which the wave jobs have, and terragucci hands them to chant.
    release: { ...(settings.release ?? {}), bin: [...RELEASE_BIN] },
    // chant#5677: every stage takes the release by a promote through its waves, and the merge only cuts it.
    ...(released ? { promote: { through: "waves" as const, first: true, ...(settings.promote?.approval ? { approval: settings.promote.approval } : {}) } } : {}),
    ...(settings.recheck ? { recheck: { schedule: settings.recheck.schedule } } : {}),
  };
  let declaration: PipelineDeclaration;
  try {
    declaration = pipelineFromConfig(input);
  } catch (e) {
    throw new ConfigError(`promotion: chant refuses the pipeline terragucci.yml makes: ${(e as Error).message}`);
  }
  // A stage's own risk hold replaces the pipeline's holds, so it takes the cost hold with it.
  const cost = declaration.defaults?.holds?.cost;
  if (cost) for (const s of declaration.stages) if (s.gate?.holds && !s.gate.holds.cost) s.gate.holds = { ...s.gate.holds, cost };
  return pipeline(declaration);
}

/** chant's own check of a declaration, after the product's additions: fold its source and take the spec. */
function pipeline(declaration: PipelineDeclaration): PipelineDeclaration {
  const folded = foldPipelineSource(pipelineSource(declaration, SOURCE_OPTIONS), PIPELINE_FILE);
  if ("finding" in folded) throw new ConfigError(`promotion: chant refuses the pipeline terragucci.yml makes: ${folded.finding.message}`);
  // The merge path takes its rules from the first stage's op-waves spec: with the step known, that spec must build.
  const first = folded.spec.stages[0];
  if (declaration.defaults?.step && first) {
    try {
      stageWavesSpec(folded.spec, first.name);
    } catch (e) {
      throw new ConfigError(`promotion: chant refuses the merge path's spec for ${first.name}: ${(e as Error).message}`);
    }
  }
  return declaration;
}

/** The waves spec's text as the pipeline reads it: its `waves` and its `step`. */
type WavesSpecFile = { waves?: { runs?: { target: string }[]; discover?: unknown }[]; step?: unknown };

/** The step a waves spec's text plans and applies through, which each stage's waves take (`defaults.step`). */
export function specStep(text: string): OpWavesSpec["step"] {
  const step = (JSON.parse(text) as WavesSpecFile).step;
  return step && typeof step === "object" ? (step as OpWavesSpec["step"]) : undefined;
}

/** The merge path's waves as a waves spec's text lists their roots, or why they cannot be read. */
export function specLayers(text: string): string[][] {
  const spec = JSON.parse(text) as WavesSpecFile;
  if (!Array.isArray(spec.waves) || spec.waves.some((w) => w.discover)) throw new ConfigError(`promotion: ${WAVES_SPEC} lists waves found at plan time, and a stage needs its roots named; promotion takes plain roots`);
  return spec.waves.map((w) => (w.runs ?? []).map((r) => r.target));
}

/** The step the committed waves spec plans and applies through, which each stage's waves take (`defaults.step`). */
export function committedStep(repo: string): OpWavesSpec["step"] {
  const path = join(repo, WAVES_SPEC);
  return existsSync(path) ? specStep(readFileSync(path, "utf-8")) : undefined;
}

/** The merge path's waves as the committed waves spec lists their roots, or why it cannot be read. */
export function committedLayers(repo: string): string[][] {
  const path = join(repo, WAVES_SPEC);
  if (!existsSync(path)) throw new ConfigError(`${WAVES_SPEC} is missing; run terragucci init first, which writes the waves each stage is cut from`);
  return specLayers(readFileSync(path, "utf-8"));
}

/** The text of `.chant/pipeline.ts` for `settings`, or undefined with no `promotion`. */
export function pipelineText(repo: string, settings: ProjectSettings): string | undefined {
  if (!settings.promotion?.length) return undefined;
  const layers = committedLayers(repo);
  return pipelineTextFromSpec(settings, readFileSync(join(repo, WAVES_SPEC), "utf-8"), layers);
}

/** The text of `.chant/pipeline.ts` for `settings` cut from the waves spec `specText`, as init writes it beside that spec; undefined with no `promotion`. */
export function pipelineTextFromSpec(settings: ProjectSettings, specText: string, layers: string[][] = specLayers(specText)): string | undefined {
  if (!settings.promotion?.length) return undefined;
  const declaration = pipelineDeclaration(settings, layers, specStep(specText));
  return declaration ? pipelineSource(declaration, SOURCE_OPTIONS) : undefined;
}

/** The first line of a `.chant/pipeline.ts` terragucci wrote, from chant's `pipelineSource`. */
export const PIPELINE_MARKER = `// Written by ${SOURCE_OPTIONS.product} from ${SOURCE_OPTIONS.config}.`;

/** Whether `text` is a `.chant/pipeline.ts` terragucci wrote. */
export const pipelineWrittenByTerragucci = (text: string): boolean => text.startsWith(PIPELINE_MARKER);

/** The gate `.chant/pipeline.ts` gives `stage`: its environment's gate, else the top-level one, as pipelineDeclaration hands them to chant. */
export function stageGatePolicy(settings: Pick<ProjectSettings, "environments" | "gate">, stage: string): Gate {
  return normalizeGate(settings.environments?.[stage]?.gate) ?? topGate(settings);
}

/**
 * The stages of `promotion` whose gate in the pipeline terragucci.yml writes
 * waits for a person: each whose gate is not `never`. chant's promote waits
 * at such a stage's gate whether it is `always` or `on-destructive`, since a
 * promote has no plan to call destructive before it is gated.
 */
export function pipelineGatedStages(settings: Pick<ProjectSettings, "promotion" | "environments" | "gate">): string[] {
  return (settings.promotion ?? []).filter((stage) => stageGatePolicy(settings, stage) !== "never");
}

/**
 * Whether the pipeline a promote into `stage` reads gates it: chant reads
 * `.chant/pipeline.ts` at the default branch's tip (`promoteBase`), so this
 * reads it there too. `gated` with the stage's `pauseAfterRollback`, or why
 * the stage's gate is not there: no pipeline at that commit, one that does
 * not fold, one with no such stage, or a stage whose gate is `never`.
 */
export function stageGateAtBase(repo: string, stage: string): { gated: true; pauseAfterRollback: boolean } | { gated: false; why: string } {
  const base = promoteBase(repo);
  if (!base) return { gated: false, why: "the repo has no commit to read .chant/pipeline.ts at" };
  const at = `${PIPELINE_FILE} at ${base.slice(0, 12)}`;
  const read = readPipelineAt(base, repo);
  if (read.status === "absent") return { gated: false, why: `there is no ${at}` };
  if (read.status === "refused") return { gated: false, why: `${at} does not fold: ${read.line}` };
  const found = read.spec.stages.find((s) => s.name === stage);
  if (!found) return { gated: false, why: `${at} has no stage ${stage}` };
  if (found.gate?.policy === "never") return { gated: false, why: `${at} sets ${stage}'s gate to never` };
  return { gated: true, pauseAfterRollback: found.pauseAfterRollback === true };
}

/**
 * `terragucci ci` and `terragucci ci --check`: write `.chant/pipeline.ts`
 * from terragucci.yml, or fail (exit 1) when the committed one is stale or
 * missing. With no `promotion`, there is nothing to write or check.
 */
export function pipelineCommand(repo: string, settings: ProjectSettings, o: { check?: boolean; log?: (line: string) => void } = {}): number {
  const log = o.log ?? ((l: string) => console.log(l));
  const sets = setsCommand(repo, settings, o.check === true, log);
  const text = pipelineText(repo, settings);
  if (text === undefined) {
    log(`terragucci ci: promotion is not set in terragucci.yml, so there is no ${PIPELINE_FILE} to ${o.check ? "check" : "write"}`);
    return sets;
  }
  if (o.check) {
    const found = checkPipelineFile(repo, text, { command: PIPELINE_COMMAND });
    if (found.status === "current") {
      log(`terragucci ci --check: ${PIPELINE_FILE} is what terragucci.yml writes`);
      return sets;
    }
    log(`terragucci ci --check: ${found.message}`);
    if (found.status === "stale") for (const line of found.diff) log(line);
    return 1;
  }
  log(writePipelineFile(repo, text) ? `terragucci ci: wrote ${PIPELINE_FILE}` : `terragucci ci: ${PIPELINE_FILE} is already what terragucci.yml writes`);
  return sets;
}

/** `ci.environmentSets` in chant.workspace.json: written, or with `check` compared; 1 when it is stale. */
function setsCommand(repo: string, settings: ProjectSettings, check: boolean, log: (line: string) => void): number {
  const path = join(repo, WORKSPACE_DECLARATION);
  const text = existsSync(path) ? readFileSync(path, "utf-8") : undefined;
  const want = workspaceWithSets(text, environmentSetsOf(settings));
  if (want === undefined || want === text) return 0;
  if (check) {
    log(`terragucci ci --check: ${WORKSPACE_DECLARATION} ci.environmentSets is not what terragucci.yml writes; run \`${PIPELINE_COMMAND}\` and commit it`);
    return 1;
  }
  writeFileSync(path, want);
  log(`terragucci ci: wrote ci.environmentSets in ${WORKSPACE_DECLARATION}`);
  return 0;
}

/** Whether a folded pipeline delivers by release: every stage takes one by a promote through its waves. */
export const deliversByRelease = (spec: Pick<PipelineSpec, "promote"> | undefined): boolean => spec?.promote?.first === true && spec.promote.through === "waves";

/** The pipeline a promote from `repo` reads, at the default branch's tip (chant's `promoteBase`), with that commit; undefined when there is none or it does not fold. */
export function promotePipeline(repo: string): { base: string; spec: PipelineSpec } | undefined {
  const base = promoteBase(repo);
  const read = base ? readPipelineAt(base, repo) : undefined;
  return base && read?.status === "folded" ? { base, spec: read.spec } : undefined;
}

/** The committed pipeline in `dir`, folded, or undefined when there is none or it does not fold. */
export function committedPipeline(dir: string): PipelineSpec | undefined {
  const path = join(dir, PIPELINE_FILE);
  if (!existsSync(path)) return undefined;
  const folded = foldPipelineSource(readFileSync(path, "utf-8"), PIPELINE_FILE);
  return "spec" in folded ? folded.spec : undefined;
}

/**
 * The plan note's lines for the pipeline at `dir`: chant's soak section (the
 * soaks a change passes through once it merges) and, with a score, how each
 * later stage reads it. One notice a line; empty when the pipeline sets
 * neither.
 */
export function pipelineNoteLines(spec: PipelineSpec | undefined, score?: number): string[] {
  if (!spec) return [];
  const soak = pipelineSoakSection(spec);
  const risk = score !== undefined ? laterStageRiskLines(laterStageRisk(spec, { score, reasons: [] }), score) : [];
  return [...(soak ? soak.split("\n") : []), ...risk].filter((l) => l.trim() !== "");
}

/** What the merge path's waves spec takes from the first stage of the pipeline committed at base. */
export interface FirstStageRules {
  /** The stage's holds (`risk`), else the pipeline's defaults. */
  holds?: OpWaveHolds;
  /** The stage's `replanDependents`, else the pipeline's defaults. */
  replanDependents?: string[];
  /** The canary wave's soak: the stage's, when its first wave is the canary. */
  canarySoak?: Soak;
  /** The stage's `failureTolerance`, for each wave. */
  failureTolerance?: PipelineFailureTolerance;
  /** The stage's `hooks` (`environments.<name>.hooks.<when>`, chant#5421), which the merge path's waves run beside terragucci's own. */
  hooks?: OpWaveHooks;
  /**
   * The hooks chant puts after the apply of the first stage's last wave
   * (`stageWavesSpec`): the release cut and, when the stage publishes, the
   * artifacts publish. Empty with `release.cut: false`.
   */
  releaseHooks?: OpWaveHook[];
}

/**
 * Two hook sets as one: each moment's hooks of `first`, then those of
 * `then`, as chant joins a stage's hooks onto the pipeline's defaults.
 */
export function joinHooks(first: OpWaveHooks | undefined, then: OpWaveHooks | undefined): OpWaveHooks | undefined {
  if (!first) return then;
  if (!then) return first;
  const both = (k: "before" | "after"): Record<string, OpWaveHook[]> | undefined => {
    const a = (first[k] ?? {}) as Record<string, OpWaveHook[]>;
    const b = (then[k] ?? {}) as Record<string, OpWaveHook[]>;
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    return keys.length === 0 ? undefined : Object.fromEntries(keys.map((m) => [m, [...(a[m] ?? []), ...(b[m] ?? [])]]));
  };
  const before = both("before");
  const after = both("after");
  const apply = then.apply ?? first.apply;
  return { ...(before ? { before } : {}), ...(after ? { after } : {}), ...(apply ? { apply } : {}) } as OpWaveHooks;
}

/**
 * Whether the run is a follow-on: it carries a commit (`CHANT_WAVES_COMMIT`), or
 * its wave (`CHANT_WAVES_WAVE`) is past the stage's last. The same rule as
 * chant's `renderedInFollowOn` (`chant pipeline spec`), which the package does not export.
 */
export function renderedInFollowOn(lastWave: number, env: Record<string, string | undefined> = process.env): boolean {
  const wave = env.CHANT_WAVES_WAVE?.trim();
  const commit = env.CHANT_WAVES_COMMIT?.trim();
  return Boolean(commit) || (Boolean(wave) && Number(wave) > lastWave);
}

/**
 * The rules the merge path's waves take from the pipeline committed at
 * `sha`, folded by chant (`readPipelineAt`) and cut to its first stage by
 * chant's `stageWavesSpec`, so the spec terragucci renders carries the folded
 * one's holds, replan and soak. `ownRunJobs` are the jobs of the run the
 * release cut counts, which the workflow names (`waves-spec --own-run-jobs`). Undefined when the commit has no pipeline.
 * Throws when the committed pipeline does not fold, so the wave fails
 * rather than run without its rules.
 */
export function firstStageRules(repo: string, sha: string, ownRunJobs: readonly string[] = [], env: Record<string, string | undefined> = process.env): FirstStageRules | undefined {
  const read = readPipelineAt(sha, repo);
  if (read.status === "absent") return undefined;
  if (read.status === "refused") throw new ConfigError(`the waves' rules are read from ${PIPELINE_FILE} at ${sha.slice(0, 12)}, and it does not fold: ${read.line}`);
  const first = read.spec.stages[0];
  if (!first) return undefined;
  // terragucci#1531: the release cut counts the jobs of its own run that the wave depended on (`--own-run-jobs`).
  let stage = stageWavesSpec(read.spec, first.name, ownRunJobs.length > 0 ? { ownRunJobs } : {});
  // A follow-on or resumed run has none of the first run's jobs: its cut names no own-run jobs, and needs a check from another workflow.
  if (ownRunJobs.length > 0 && renderedInFollowOn(stage.waves.length, env)) stage = stageWavesSpec(read.spec, first.name);
  const canary = stage.waves[0]?.canary === true ? stage.waves[0].soak : undefined;
  // chant#5324: the merge applies the first stage and cuts a release, which each later stage promotes.
  const releaseHooks = structuredClone(stage.waves.at(-1)?.hooks?.after?.apply ?? []);
  return {
    ...(stage.holds ? { holds: stage.holds } : {}),
    ...(stage.replanDependents?.length ? { replanDependents: [...stage.replanDependents] } : {}),
    ...(canary ? { canarySoak: canary } : {}),
    ...(first.failureTolerance !== undefined ? { failureTolerance: first.failureTolerance } : {}),
    ...(stage.hooks ? { hooks: structuredClone(stage.hooks) } : {}),
    ...(releaseHooks.length ? { releaseHooks } : {}),
  };
}

/** `risk.approve_above` and `replan_dependents` as the merge path's spec takes them when no pipeline is committed. */
export function topLevelRules(settings: Pick<ProjectSettings, "risk" | "replan_dependents">): FirstStageRules {
  const approveAbove = settings.risk?.approve_above;
  return { ...(approveAbove !== undefined ? { holds: { risk: { approveAbove } } } : {}), ...(settings.replan_dependents?.length ? { replanDependents: [...settings.replan_dependents] } : {}) };
}

/** A set's secret place in chant's words: a forge secret's name as it is, a map's snake_case keys in camelCase. */
const SET_SECRET_WORDS: Record<string, string> = { forge_secret: "forgeSecret", aws_secrets_manager: "awsSecretsManager", gcp_secret_manager: "gcpSecretManager", azure_key_vault: "azureKeyVault", json_key: "jsonKey" };

function setOf(s: EnvironmentSetSettings): EnvironmentSet {
  return {
    ...(s.imports?.length ? { imports: [...s.imports] } : {}),
    ...(s.config && Object.keys(s.config).length ? { config: { ...s.config } } : {}),
    ...(s.secrets && Object.keys(s.secrets).length
      ? { secrets: Object.fromEntries(Object.entries(s.secrets).map(([k, v]) => [k, typeof v === "string" ? v : Object.fromEntries(Object.entries(v).map(([w, x]) => [SET_SECRET_WORDS[w] ?? w, x]))])) as EnvironmentSet["secrets"] }
      : {}),
  };
}

/**
 * `environments.<name>.config`, `.secrets` and `.imports`, and `config_sets`,
 * as chant's `EnvironmentSets` (chant#5348). Undefined when no environment
 * sets any. chant checks them (`environmentSetsProblems`).
 */
export function environmentSetsOf(settings: Pick<ProjectSettings, "environments" | "config_sets">): EnvironmentSets | undefined {
  const named = Object.entries(settings.environments ?? {}).filter(([, e]) => e.config !== undefined || e.secrets !== undefined || e.imports !== undefined);
  if (named.length === 0 && !settings.config_sets) return undefined;
  const sets: EnvironmentSets = {
    environments: Object.fromEntries(Object.keys(settings.environments ?? {}).map((name) => [name, setOf(settings.environments![name]!)])),
    ...(settings.config_sets ? { configSets: Object.fromEntries(Object.entries(settings.config_sets).map(([k, v]) => [k, setOf(v)])) } : {}),
  };
  const [problem] = environmentSetsProblems(sets);
  if (problem) throw new ConfigError(`environments: chant refuses the config and secret sets: ${problem}`);
  return sets;
}

/** The workspace declaration chant reads `ci.environmentSets` from. */
export const WORKSPACE_DECLARATION = "chant.workspace.json";

/**
 * chant.workspace.json's text with `ci.environmentSets` set to `sets`, or
 * taken out with none; undefined when the file is missing and there is
 * nothing to write.
 */
export function workspaceWithSets(text: string | undefined, sets: EnvironmentSets | undefined): string | undefined {
  if (text === undefined && !sets) return undefined;
  if (text === undefined) throw new ConfigError(`${WORKSPACE_DECLARATION} is missing, and the environments' config and secrets go in its ci.environmentSets; run terragucci init first`);
  const decl = JSON.parse(text) as { ci?: Record<string, unknown> };
  if (!sets && decl.ci?.environmentSets === undefined) return text;
  const ci = { ...(decl.ci ?? {}) };
  if (sets) ci.environmentSets = sets;
  else delete ci.environmentSets;
  const out = { ...decl, ...(Object.keys(ci).length || decl.ci ? { ci } : {}) };
  return `${JSON.stringify(out, null, 2)}\n`;
}
