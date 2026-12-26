/**
 * A promote or rollback of a repo that delivers by release (`apply.when:
 * release`, terragucci issue 1600): chant's `components promote`, which runs
 * the environment's waves from `.chant/pipeline.ts` at the default branch,
 * with the wave hook a `terragucci run wave` job hands chant (runWaveJob in
 * ./apply.ts). So each root plans and applies with its own binary,
 * variables and identity, and the policy, the cost and the reports work as
 * they do in the waves of a merge.
 *
 * The waves plan the files of the checkout, so the checkout has to be the
 * commit the release was cut from. The generated promote job checks it out;
 * here a promote refuses anywhere else and prints the line that does.
 */
import { spawnSync } from "node:child_process";
import { runChantInProcess } from "@intentius/chant/ci-product";
import { stageWavesSpec, type PipelineSpec } from "@intentius/chant/pipeline";
import { runWaveJob } from "./apply";
import { TERRAGUCCI_WORDS } from "./ci-words";
import { ConfigError } from "./config";
import { deliversByRelease, promotePipeline } from "./pipeline";
import { stageRollbackArgv } from "./promotion";

const flag = (argv: readonly string[], name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
};

const commitOf = (repo: string, ref: string): string | undefined => spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: repo, encoding: "utf-8" }).stdout.trim() || undefined;

/** Why a promote of `release` cannot run in this checkout, or undefined. A release with no tag here, such as one named by its digest, is chant's to find. */
export function releaseCheckoutProblem(repo: string, release: string | undefined): string | undefined {
  const at = release ? commitOf(repo, `refs/tags/release/${release}`) : undefined;
  const head = commitOf(repo, "HEAD");
  if (!at || at === head) return undefined;
  return `release ${release} was cut from ${at.slice(0, 12)} and this checkout is at ${head?.slice(0, 12)}; a promote plans the files checked out, so run git checkout release/${release} first`;
}

/** The pipeline a promote from `repo` reads, when it delivers by release. */
export function releasePipeline(repo: string): { base: string; spec: PipelineSpec } | undefined {
  const at = promotePipeline(repo);
  return at && deliversByRelease(at.spec) ? at : undefined;
}

/**
 * Run chant's `components promote` line through the waves of the stage it
 * names, or with `components rollback` a promote of the earlier release,
 * which then pauses a stage that sets `pause_after_rollback`. Returns the
 * exit code: 3 while an approval is waited for, 4 when the plans an approval
 * covers moved.
 */
export async function runRelease(repo: string, given: readonly string[], pipeline: { base: string; spec: PipelineSpec }): Promise<number> {
  const rollback = given[1] === "rollback";
  const argv = rollback ? stageRollbackArgv(given) : [...given];
  const env = flag(argv, "--to");
  const stage = pipeline.spec.stages.find((s) => s.name === env);
  // Every gate the promote stops at is approved by the same line.
  const words = { ...TERRAGUCCI_WORDS, approve: `terragucci approve release ${env} {sign}` };
  if (!env || !stage || argv.includes("--dry-run")) return runChantInProcess(argv, words);
  const release = flag(argv, "--release");
  const elsewhere = releaseCheckoutProblem(repo, release);
  if (elsewhere) throw new ConfigError(elsewhere);
  const code = await runWaveJob(repo, { wave: 1, spec: stageWavesSpec(pipeline.spec, env), base: pipeline.base }, (hook) => runChantInProcess(argv, words, hook ? { wave: hook } : {}));
  if (!rollback || code !== 0 || stage.pauseAfterRollback !== true) return code;
  return runChantInProcess(["stage", "pause", env, "--reason", `rolled back to release ${release}`], TERRAGUCCI_WORDS);
}
