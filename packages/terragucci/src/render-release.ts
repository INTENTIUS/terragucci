/**
 * The workflows of `apply.when: release` (terragucci issue 1600): chant's
 * `generatePipeline` over `.chant/pipeline.ts`, whose `promote.first` makes
 * the release cut a job of its own on a merge and gives every environment of
 * `promotion` a promote job, the first one included.
 *
 *   terragucci-release   on a push to the default branch, `terragucci release
 *                        cut`, once the merge commit's checks passed
 *   terragucci-promote   started by a person with an environment and a
 *                        release, `terragucci components promote`, which
 *                        plans and applies the environment's waves
 *
 * chant writes the jobs. terragucci adds what its wave jobs carry to each
 * promote job: the environment's apply identities and runner, the pinned
 * installs, and the job's variables. A promote's waves plan the files of the
 * checkout, so chant's line carries `--checkout-release`, which runs them on
 * the commit the release was cut from (./release-run.ts).
 */
import type { PipelineSpec } from "@intentius/chant/pipeline";
import { generatePipeline } from "@intentius/chant/pipeline/generate";
import type { CloudTradeSpec } from "@intentius/chant/ci-identity";
import type { EnvironmentSets } from "@intentius/chant/components";
import type { LexiconPlugin } from "@intentius/chant/lexicon";
import { generateGithubPipelinePromote } from "@intentius/chant-lexicon-github/components/generate-pipeline-promote";
import { generateGithubPipelineReleaseCut } from "@intentius/chant-lexicon-github/components/generate-pipeline-release-cut";
import { generateGitlabPipelinePromote } from "@intentius/chant-lexicon-gitlab/components/generate-pipeline-promote";
import { generateGitlabPipelineReleaseCut } from "@intentius/chant-lexicon-gitlab/components/generate-pipeline-release-cut";
import { generateForgejoPipelinePromote } from "@intentius/chant-lexicon-forgejo/components/generate-pipeline-promote";
import { generateForgejoPipelineReleaseCut } from "@intentius/chant-lexicon-forgejo/components/generate-pipeline-release-cut";
import { requireRunnerStartInPromotes } from "./check-runner";
import { TERRAGUCCI_WORDS } from "./ci-words";
import type { ForgeName, RunnerSpec } from "./config";

/** The release cut's and the promotes' files on each forge. On GitLab the pipeline includes both. */
export const RELEASE_PATHS: Record<ForgeName, { release: string; promote: string }> = {
  github: { release: ".github/workflows/terragucci-release.yml", promote: ".github/workflows/terragucci-promote.yml" },
  gitlab: { release: ".gitlab/terragucci-release.yml", promote: ".gitlab/terragucci-promote.yml" },
  forgejo: { release: ".forgejo/workflows/terragucci-release.yml", promote: ".forgejo/workflows/terragucci-promote.yml" },
};

/** What one environment's promote job carries beside chant's own lines. */
export interface ReleaseStageJob {
  /** The forge environment the job runs in, as the merge's apply jobs do. */
  environment?: { name: string };
  /** The runner the environment's promote and recheck jobs run on (`environments.<name>.runner`); unset, the pipeline's. */
  runner?: RunnerSpec;
  /** The environment's apply identities, traded before the checkout. */
  cloud?: CloudTradeSpec;
  /** `oidc.azure`: the tokens the job's own login reads, by variable. */
  idTokens?: Record<string, string>;
  /** Shell lines before the promote, in its step: the login and the installs. */
  setup: string[];
  /** The promote step's variables. */
  variables: Record<string, string>;
}

/** What the pipeline hands these workflows. */
export interface ReleaseJobs {
  image: string;
  runner?: RunnerSpec;
  /** `runner.apply.require: ephemeral`: each promote job first checks that its runner was started for it (./check-runner.ts). */
  started?: boolean;
  /** A command in `setup` writes the roots, so the job is on the release's commit before it runs. */
  writesRoots?: boolean;
  /** Each environment of `promotion`, by name. */
  stages: Record<string, ReleaseStageJob>;
  /** `agent.verify-failed`: the relay key's secret, for a failed verify or soak check of a promote. */
  relayKeyEnv?: string;
}

/**
 * Where a command writes the roots (`synth`), the line that puts the job on
 * the commit its release was cut from before that command runs, by the
 * release's tag. A release named by its digest has no tag, and the scheduled
 * recheck names no release: those stay on the default branch, and the promote
 * refuses a release cut from another commit.
 */
export const CHECKOUT_RELEASE = [
  'if [ -n "${CHANT_PROMOTE_RELEASE:-}" ] && git rev-parse --verify --quiet "refs/tags/release/$CHANT_PROMOTE_RELEASE^{commit}" >/dev/null; then',
  '  git checkout --quiet --detach "refs/tags/release/$CHANT_PROMOTE_RELEASE"',
  "fi",
].join("\n");

type PromoteInput = Parameters<typeof generateGithubPipelinePromote>[0];
type CutInput = Parameters<typeof generateGithubPipelineReleaseCut>[0];
type Files = { name: string; yaml: string }[];

const PROMOTES: Record<ForgeName, (input: PromoteInput) => Files> = { github: generateGithubPipelinePromote, gitlab: generateGitlabPipelinePromote, forgejo: generateForgejoPipelinePromote };
const CUTS: Record<ForgeName, (input: CutInput) => Files> = { github: generateGithubPipelineReleaseCut, gitlab: generateGitlabPipelineReleaseCut, forgejo: generateForgejoPipelineReleaseCut };

/** Render both files for a folded pipeline. `header` goes on top of each. Throws chant's reason when it refuses. */
export async function releaseFiles(forge: ForgeName, spec: PipelineSpec, jobs: ReleaseJobs, o: { header: string; environmentSets?: EnvironmentSets }): Promise<{ path: string; content: string }[]> {
  const plugin = {
    name: forge,
    generateOpWavesPipeline: () => {
      throw new Error("a merge applies nothing under apply.when: release, so it has no waves");
    },
    generatePipelinePromote: (input: PromoteInput) =>
      PROMOTES[forge]({
        ...input,
        stages: input.stages.map((s) => {
          const own = jobs.stages[s.name];
          if (!own) return s;
          return {
            ...s,
            ...(own.environment ? { environment: own.environment } : {}),
            ...(own.cloud ? { cloud: own.cloud } : {}),
            ...(own.idTokens ? { idTokens: own.idTokens } : {}),
            variables: { ...own.variables, ...(s.variables ?? {}) },
            ...(own.runner !== undefined ? { runner: own.runner } : {}),
            setup: [...(jobs.writesRoots ? [CHECKOUT_RELEASE] : []), ...own.setup, ...(s.setup ?? [])],
          };
        }),
      }),
    generatePipelineReleaseCut: (input: CutInput) => CUTS[forge](input),
  } as unknown as LexiconPlugin;
  const made = await generatePipeline(
    { ...spec, defaults: { ...spec.defaults, defaultBranch: true, ...(jobs.runner !== undefined ? { runner: jobs.runner } : {}) } },
    forge,
    {
      bin: "terragucci",
      words: TERRAGUCCI_WORDS,
      image: jobs.image,
      ...(o.environmentSets ? { environmentSets: o.environmentSets } : {}),
      ...(jobs.relayKeyEnv ? { agentFacts: { relayKeyEnv: jobs.relayKeyEnv, triggers: ["verify-failed"] } } : {}),
      // GitLab: the cut runs in the merge's own pipeline, whose check it counts as the commit's.
      ...(forge === "gitlab" ? { releaseCut: { ownRunJobs: ["check"] } } : {}),
    },
    plugin,
  );
  if (!made.success) throw new Error(made.error);
  return (made.files ?? []).map((f) => {
    const promote = f.name.includes("-promote.");
    return { path: RELEASE_PATHS[forge][promote ? "promote" : "release"], content: `${o.header}${promote && jobs.started ? requireRunnerStartInPromotes(f.yaml, forge) : f.yaml}` };
  });
}
