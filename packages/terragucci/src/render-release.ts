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
 * the commit the release was cut from (./release-run.ts). Where a command
 * writes the roots (`synth`), the line carries it as `--after-checkout`, so
 * the waves plan the roots it writes on that commit.
 *
 * With `apply.runtime` a promote is several jobs. The environment's promote
 * job decides whether the release may enter, each wave has a job that plans
 * it and settles its gate and a job that starts the machine applying it, and
 * `promote-<env>-finish` records how it ended. The jobs that decide take the
 * plan identities, and no job takes the apply identities.
 */
import type { PipelineSpec } from "@intentius/chant/pipeline";
import { generatePipeline } from "@intentius/chant/pipeline/generate";
import { gitlabRefuseStartCredentials, withGitlabStartCredentials, type GitlabStart } from "@intentius/chant/ci-gitlab-secrets";
import type { CloudTradeSpec } from "@intentius/chant/ci-identity";
import type { EnvironmentSets } from "@intentius/chant/components";
import type { LexiconPlugin } from "@intentius/chant/lexicon";
import type { OpWavesSpec } from "@intentius/chant/op";
import { generateGithubPipelinePromote } from "@intentius/chant-lexicon-github/components/generate-pipeline-promote";
import { generateGithubPipelineReleaseCut } from "@intentius/chant-lexicon-github/components/generate-pipeline-release-cut";
import { generateGitlabPipelinePromote } from "@intentius/chant-lexicon-gitlab/components/generate-pipeline-promote";
import { generateGitlabPipelineReleaseCut } from "@intentius/chant-lexicon-gitlab/components/generate-pipeline-release-cut";
import { generateForgejoPipelinePromote } from "@intentius/chant-lexicon-forgejo/components/generate-pipeline-promote";
import { generateForgejoPipelineReleaseCut } from "@intentius/chant-lexicon-forgejo/components/generate-pipeline-release-cut";
import { requireRunnerStartInPromotes } from "./check-runner";
import { TERRAGUCCI_WORDS } from "./ci-words";
import type { ForgeName, RunnerSpec } from "./config";
import { startEnvironment } from "./cloud-login";
import { mapGitlabEntries, refusingStarts } from "./render-waves";

/** The release cut's and the promotes' files on each forge. On GitLab the pipeline includes both. */
export const RELEASE_PATHS: Record<ForgeName, { release: string; promote: string }> = {
  github: { release: ".github/workflows/terragucci-release.yml", promote: ".github/workflows/terragucci-promote.yml" },
  gitlab: { release: ".gitlab/terragucci-release.yml", promote: ".gitlab/terragucci-promote.yml" },
  forgejo: { release: ".forgejo/workflows/terragucci-release.yml", promote: ".forgejo/workflows/terragucci-promote.yml" },
};

/** GitLab: the schedule that reads merge request notes (render.ts `SCHEDULE_VAR`), whose pipelines start no recheck. */
const NOTE_SCHEDULE = { variable: "TERRAGUCCI_SCHEDULE", value: "comments" };
/** GitLab, with `apply.runtime`: the value of that variable on the one schedule that starts the rechecks. */
export const RECHECK_SCHEDULE = "recheck";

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
  /**
   * `apply.runtime`: the environment's waves apply on a machine. `cloud` is
   * then the plan identities', for the jobs that decide, and a job that
   * starts a machine holds these alone: the role that starts one, when there
   * is one, and the start secrets.
   */
  start?: { cloud?: CloudTradeSpec; variables: Record<string, string> };
}

/** What the pipeline hands these workflows. */
export interface ReleaseJobs {
  image: string;
  runner?: RunnerSpec;
  /** `runner.apply.require: ephemeral`: each promote job first checks that its runner was started for it (./check-runner.ts). */
  started?: boolean;
  /** `synth`: the command that writes the roots. chant runs it on the release's commit, before the waves of a promote or a recheck. */
  synth?: string;
  /** Each environment of `promotion`, by name. */
  stages: Record<string, ReleaseStageJob>;
  /** GitLab, with `apply.runtime`: the CI/CD variables that start a machine. */
  startNames?: string[];
  /** `agent.verify-failed`: the relay key's secret, for a failed verify or soak check of a promote. */
  relayKeyEnv?: string;
}

/**
 * The `synth` command as the one shell line `--after-checkout` takes, which
 * chant runs with `sh -e` on the release's commit. A command of several lines
 * goes to one bash, as the pipeline's other jobs run it.
 */
export function afterCheckout(synth: string): string {
  const lines = synth.trim().split(/\r?\n/);
  if (lines.length === 1) return lines[0]!;
  return `bash -e -c "$(printf '%s\\n' ${lines.map((l) => `'${l.replaceAll("'", "'\\''")}'`).join(" ")})"`;
}

/** A stage's waves with what their jobs hold: a deciding job the plan identities, an applying job the runtime's start credentials. */
function onMachines(spec: OpWavesSpec, own: ReleaseStageJob): OpWavesSpec {
  const { cloud: starts, variables } = own.start!;
  return {
    ...spec,
    waves: spec.waves.map((w) => ({
      ...w,
      ...(own.cloud ? { cloud: own.cloud } : {}),
      ...(w.runtime ? { runtime: { ...w.runtime, ...(starts ? { cloud: starts } : {}), ...(Object.keys(variables).length > 0 ? { variables } : {}) } } : {}),
    })),
  };
}

type PromoteInput = Parameters<typeof generateGithubPipelinePromote>[0];
type CutInput = Parameters<typeof generateGithubPipelineReleaseCut>[0];
type Files = { name: string; yaml: string }[];

const PROMOTES: Record<ForgeName, (input: PromoteInput) => Files> = { github: generateGithubPipelinePromote, gitlab: generateGitlabPipelinePromote, forgejo: generateForgejoPipelinePromote };
const CUTS: Record<ForgeName, (input: CutInput) => Files> = { github: generateGithubPipelineReleaseCut, gitlab: generateGitlabPipelineReleaseCut, forgejo: generateForgejoPipelineReleaseCut };

/** Render both files for a folded pipeline. `header` goes on top of each. Throws chant's reason when it refuses. */
export async function releaseFiles(forge: ForgeName, spec: PipelineSpec, jobs: ReleaseJobs, o: { header: string; environmentSets?: EnvironmentSets; readsReview?: boolean }): Promise<{ path: string; content: string }[]> {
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
            setup: [...own.setup, ...(s.setup ?? [])],
            ...(s.waves && own.start ? { waves: { ...s.waves, spec: onMachines(s.waves.spec, own) } } : {}),
          };
        }),
      }),
    generatePipelineReleaseCut: (input: CutInput) => CUTS[forge](input),
  } as unknown as LexiconPlugin;
  const hosted = Object.values(jobs.stages).some((s) => s.start !== undefined);
  const made = await generatePipeline(
    { ...spec, defaults: { ...spec.defaults, defaultBranch: true, ...(jobs.runner !== undefined ? { runner: jobs.runner } : {}) } },
    forge,
    {
      bin: "terragucci",
      words: TERRAGUCCI_WORDS,
      image: jobs.image,
      // On a runtime the machine runs the line too, with the shell the pipeline's other jobs run synth in.
      ...(jobs.synth ? { promoteAfterCheckout: afterCheckout(jobs.synth), ...(hosted ? { promoteAfterCheckoutShell: "bash" as const } : {}) } : {}),
      ...(o.environmentSets ? { environmentSets: o.environmentSets } : {}),
      // risk.questions: a promote's waves read the answers from the artifact the review's run kept (./risk-questions.ts).
      ...(o.readsReview ? { promoteReviewRead: { artifacts: true } } : {}),
      ...(jobs.relayKeyEnv ? { agentFacts: { relayKeyEnv: jobs.relayKeyEnv, triggers: ["verify-failed"] } } : {}),
      // GitLab: the cut runs in the merge's own pipeline, whose check it counts as the commit's.
      ...(forge === "gitlab" ? { releaseCut: { ownRunJobs: ["check"] }, noteSchedule: NOTE_SCHEDULE } : {}),
      ...(forge === "gitlab" && hosted ? { recheckSchedule: { variable: NOTE_SCHEDULE.variable, value: RECHECK_SCHEDULE } } : {}),
    },
    plugin,
  );
  if (!made.success) throw new Error(made.error);
  return (made.files ?? []).map((f) => {
    const promote = f.name.includes("-promote.");
    const yaml = forge !== "gitlab" || !jobs.startNames?.length ? f.yaml : promote ? refuseStartSecrets(f.yaml, jobs.startNames) : refusingStarts(f.yaml, gitlabRefuseStartCredentials(TERRAGUCCI_WORDS.product, releaseStarts(jobs)));
    return { path: RELEASE_PATHS[forge][promote ? "promote" : "release"], content: `${o.header}${promote && jobs.started ? requireRunnerStartInPromotes(yaml, forge) : yaml}` };
  });
}

/** GitLab: the names that start a machine, once per environment a promoted stage's starting job runs in; none without them. */
export function releaseStarts(jobs: ReleaseJobs): GitlabStart[] {
  const names = jobs.startNames ?? [];
  if (names.length === 0) return [];
  const environments = Object.values(jobs.stages).flatMap((s) => (s.start ? [startEnvironment("gitlab", s.environment?.name, true)!] : []));
  return [...new Set(environments)].map((environment) => ({ names: [...names], environment }));
}

/** GitLab: each promote job but the ones that start a machine ends when a variable that starts one reaches it (chant's withGitlabStartCredentials). */
const refuseStartSecrets = (yaml: string, names: readonly string[]): string =>
  mapGitlabEntries(yaml, (entries) => withGitlabStartCredentials(entries, TERRAGUCCI_WORDS.product, new Map(entries.filter(([, job]) => STARTS_MACHINE.test(JSON.stringify(job))).map(([name]) => [name, names]))));

/** The line of a promote job that starts a machine. */
const STARTS_MACHINE = /terragucci run wave [^"\\]*--on /;
