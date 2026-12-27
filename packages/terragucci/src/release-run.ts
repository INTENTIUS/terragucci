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
 * commit the release was cut from. With `--checkout-release`, which the
 * generated promote and recheck jobs pass, chant puts it there for the waves
 * and back afterwards, and the wave reports are written on the release's
 * files too. Without it a promote refuses anywhere else (exit 1) and prints
 * the line that does.
 *
 * Where a command writes the roots (`synth`), git holds none of them, so a
 * checkout of another commit keeps the roots already on disk. There the flag
 * goes with `--after-checkout <command>`, which chant runs on the release's
 * commit before the waves, in a recheck as in a promote.
 *
 * With `apply.runtime` the environment's waves apply on machines, so a
 * promote is the workflow's jobs: `--decide` here, `terragucci run wave
 * --promotion` for each wave (./run-wave.ts), then `--finish`. A line with
 * neither flag is refused, since this process holds no apply identity.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runChantInProcess } from "@intentius/chant/ci-product";
import { opWaveReleaseCommitPath } from "@intentius/chant/op/op-waves";
import { stageWavesSpec, type PipelineSpec } from "@intentius/chant/pipeline";
import { runWaveJob } from "./apply";
import { TERRAGUCCI_WORDS } from "./ci-words";
import { ConfigError, findConfig, loadConfig, resolveRepo } from "./config";
import { deliversByRelease, promotePipeline } from "./pipeline";
import { stageRollbackArgv } from "./promotion";
import { afterCheckout } from "./render-release";
import { detectShape } from "./shape";

const MOVE = "--checkout-release";
const AFTER = "--after-checkout";

const flag = (argv: readonly string[], name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
};

const git = (repo: string, ...argv: string[]) => spawnSync("git", argv, { cwd: repo, encoding: "utf-8" });
const commitOf = (repo: string, ref: string): string | undefined => git(repo, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`).stdout.trim() || undefined;

/** Why a promote of `release` cannot run in this checkout, or undefined. A release with no tag here, such as one named by its digest, is chant's to find. */
export function releaseCheckoutProblem(repo: string, release: string | undefined, o: { movable?: boolean } = {}): string | undefined {
  const at = release ? commitOf(repo, `refs/tags/release/${release}`) : undefined;
  const head = commitOf(repo, "HEAD");
  if (!at || at === head) return undefined;
  return `release ${release} was cut from ${at.slice(0, 12)} and this checkout is at ${head?.slice(0, 12)}; a promote plans the files checked out, so ${o.movable ? `add ${MOVE}, or ` : ""}run git checkout release/${release} first`;
}

/** The command that writes the repo's roots, when git does not hold them as they are planned. */
async function rootsWrittenBy(repo: string): Promise<string | undefined> {
  const path = findConfig(repo);
  return detectShape(repo, resolveRepo(path ? await loadConfig(resolve(path)) : {})).prepare;
}

/** Put the checkout on `commit`, a release's, for the wave reports read the roots' files. Gives back what returns it. */
export function onReleaseCommit(repo: string, commit: string): (() => void) | undefined {
  const head = commitOf(repo, "HEAD");
  if (!commit || !head || commit === head) return undefined;
  const branch = git(repo, "symbolic-ref", "--short", "-q", "HEAD").stdout.trim();
  if (git(repo, "checkout", "--quiet", "--detach", commit).status !== 0) {
    console.log(`the wave reports read the files at ${head.slice(0, 12)}: ${commit.slice(0, 12)}, the release's commit, could not be checked out again`);
    return undefined;
  }
  return () => {
    const back = git(repo, "checkout", "--quiet", ...(branch ? [branch] : ["--detach", head]));
    if (back.status !== 0) console.log(`the checkout stays at ${commit.slice(0, 12)}, the release's commit: ${back.stderr.trim()}`);
  };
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
  let argv = rollback ? stageRollbackArgv(given) : [...given];
  const env = flag(argv, "--to");
  const stage = pipeline.spec.stages.find((s) => s.name === env);
  // Every gate the promote stops at is approved by the same line.
  const words = { ...TERRAGUCCI_WORDS, approve: `terragucci approve release ${env} {sign}` };
  // The job that finishes a promotion whose waves applied on machines reads how they ended and plans nothing.
  if (!env || !stage || argv.includes("--dry-run") || argv.includes("--finish")) return runChantInProcess(argv, words);
  const release = flag(argv, "--release");
  const machine = stage.waves.find((w) => w.runtime !== undefined)?.runtime?.name;
  if (machine !== undefined && !argv.includes("--decide")) {
    throw new ConfigError(`apply.runtime is ${machine}, so ${env}'s waves apply on machines the terragucci-promote ${existsSync(join(repo, ".gitlab")) ? "pipeline" : "workflow"} starts, and nothing was applied here; start it with ${env} and ${release ?? "the release"}${rollback && stage.pauseAfterRollback === true ? `, then pause the environment with terragucci stage pause ${env}` : ""}`);
  }
  const moves = argv.includes(MOVE);
  // Git holds no root a command writes, so chant writes the release's own before the waves. The generated jobs name the command; a person's line need not.
  const writer = moves && !argv.includes(AFTER) ? await rootsWrittenBy(repo) : undefined;
  if (writer) argv = [...argv, AFTER, afterCheckout(writer)];
  const elsewhere = moves ? undefined : releaseCheckoutProblem(repo, release, { movable: !rollback });
  if (elsewhere) throw new ConfigError(elsewhere);
  const waves = stageWavesSpec(pipeline.spec, env);
  // chant names the release's commit here once the checkout is on it, and returns the checkout before the reports are written.
  const commitFile = join(repo, opWaveReleaseCommitPath(waves));
  if (moves && existsSync(commitFile)) writeFileSync(commitFile, "");
  let back: (() => void) | undefined;
  let code: number;
  try {
    code = await runWaveJob(repo, { wave: 1, spec: waves, base: pipeline.base }, async (hook) => {
      const ran = await runChantInProcess(argv, words, hook ? { wave: hook } : {});
      if (moves) back = onReleaseCommit(repo, existsSync(commitFile) ? readFileSync(commitFile, "utf-8").trim() : "");
      return ran;
    });
  } finally {
    back?.();
  }
  if (!rollback || code !== 0 || stage.pauseAfterRollback !== true) return code;
  return runChantInProcess(["stage", "pause", env, "--reason", `rolled back to release ${release}`], TERRAGUCCI_WORDS);
}
