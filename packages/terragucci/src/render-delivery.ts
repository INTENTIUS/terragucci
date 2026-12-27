/**
 * The `request` and `rollout` jobs, in files of their own, from chant's
 * delivery-job generators (`@intentius/chant/ci-delivery-jobs`):
 *
 *   templates   terragucci-request: started by hand or by a form, it runs
 *               `terragucci request`, which pushes the app's branch and opens
 *               its pull request
 *   rollouts    terragucci-rollout: on the cron it runs `terragucci respond
 *               rollout --mode apply`, and started with a module,
 *               `terragucci rollout --apply <module> [<version>]`
 *
 * chant decides the job: it runs from the default branch alone, its checkout
 * keeps no credential, and the last step alone holds the token. With
 * `token_env` that is the named secret, and the job's own token reads the
 * contents only. Terragucci adds its config's environment, Forgejo's token
 * under the name it reads there, and `module`, the rollout input's earlier
 * name, which forms already send.
 *
 * On GitHub and Forgejo each file is a workflow. On GitLab `.gitlab/terragucci.yml`
 * includes it and lists its stage, and leaves its own jobs out of a pipeline
 * started for a request or a rollout (DELIVERY_START_VARS).
 */
import { ROLLOUT_INPUTS, type DeliveryJobSettings, type RequestJobSettings, type RolloutJobSettings } from "@intentius/chant/ci-delivery-jobs";
import { buildGithubRequestDoc, buildGithubRolloutDoc } from "@intentius/chant-lexicon-github/components/delivery-jobs";
import { emitOpPipelineYAML, type GithubOpPipelineDoc } from "@intentius/chant-lexicon-github/components/generate-op-pipeline";
import { transformWorkflowObject } from "@intentius/chant-lexicon-forgejo/dialect";
import { generateGitlabRequest, generateGitlabRollout } from "@intentius/chant-lexicon-gitlab/components/delivery-jobs";
import type { ForgeName } from "./config";
import { DEFAULT_TOKEN_ENV } from "./forge";

export type DeliveryJob = "request" | "rollout";

/** The file of each job. A form dispatches GitHub's and Forgejo's by its name. */
export const REQUEST_PATHS: Record<ForgeName, string> = {
  github: ".github/workflows/terragucci-request.yml",
  forgejo: ".forgejo/workflows/terragucci-request.yml",
  gitlab: ".gitlab/terragucci-request.yml",
};
export const ROLLOUT_PATHS: Record<ForgeName, string> = {
  github: ".github/workflows/terragucci-rollout.yml",
  forgejo: ".forgejo/workflows/terragucci-rollout.yml",
  gitlab: ".gitlab/terragucci-rollout.yml",
};

/** GitLab: the variable that starts a pipeline of the default branch for the job, which terragucci's other jobs sit out. */
export const DELIVERY_START_VARS: Record<DeliveryJob, string> = { request: "CHANT_REQUEST_TEMPLATE", rollout: ROLLOUT_INPUTS[0]!.variable };

/** The rollout input `package`'s earlier name. */
export const ROLLOUT_MODULE_INPUT = "module";

export interface DeliveryRender {
  forge: ForgeName;
  image: string;
  /** `token_env`. */
  tokenEnv?: string;
  /** The config's environment, for every job. */
  env: Record<string, string>;
  runner?: DeliveryJobSettings["runner"];
}

export interface RolloutRender extends DeliveryRender {
  /** The `rollouts` cron. */
  schedule: string;
  /** The rollouts' soak has a `drift` check. */
  driftSoak?: boolean;
  /** The line that installs a pinned binary the image does not carry: a provider's rollout writes lock files with it. */
  install?: string;
  /** `comment_allow` names a team, so the job reads members with TG_TEAM_TOKEN. */
  teamToken?: boolean;
  /** GitLab: the pipeline schedule's variable and value. */
  gitlabSchedule: { variable: string; value: string };
}

const shellWord = (v: string): string => `"${v.replace(/(["\\`])/g, "\\$1")}"`;

function shared(i: DeliveryRender, o: { install?: string; secrets?: string[] } = {}): DeliveryJobSettings {
  // GitLab has no workflow-level environment, and the job's file takes none, so its script sets it.
  const before = [...(i.forge === "gitlab" ? Object.entries(i.env).map(([k, v]) => `export ${k}=${shellWord(v)}`) : []), ...(o.install ? [o.install] : [])];
  return {
    product: "terragucci",
    image: i.image,
    ...(i.tokenEnv ? { tokenEnv: i.tokenEnv } : {}),
    ...(o.secrets?.length ? { secrets: o.secrets } : {}),
    ...(before.length ? { beforeScript: before } : {}),
    ...(i.runner !== undefined ? { runner: i.runner } : {}),
  };
}

/** The workflow with the config's environment and, on Forgejo, the token under the name terragucci reads there. */
function workflow(i: DeliveryRender, job: DeliveryJob, doc: GithubOpPipelineDoc): string {
  const out: GithubOpPipelineDoc = { ...doc, ...(Object.keys(i.env).length ? { env: { ...i.env } } : {}) };
  if (i.forge !== "forgejo") return emitOpPipelineYAML(out);
  const env = (out.jobsDoc[job] as { steps: { env?: Record<string, string> }[] }).steps.at(-1)!.env!;
  if (!i.tokenEnv) env[DEFAULT_TOKEN_ENV.forgejo] = env.GITHUB_TOKEN!;
  // Neither job has a forge environment or trades a token, so chant's dialect is the whole difference; the runner reads no permissions.
  return emitOpPipelineYAML({ ...(transformWorkflowObject(out).value as GithubOpPipelineDoc), permissions: {} });
}

/** The request job's file, without terragucci's header. */
export function requestFile(i: DeliveryRender): string {
  const settings: RequestJobSettings = { ...shared(i), command: ["terragucci", "request"] };
  return i.forge === "gitlab" ? generateGitlabRequest(settings).yaml : workflow(i, "request", buildGithubRequestDoc(settings));
}

/** The rollout job's file, without terragucci's header. */
export function rolloutFile(i: RolloutRender): string {
  const settings: RolloutJobSettings = {
    ...shared(i, { ...(i.install ? { install: i.install } : {}), ...(i.teamToken ? { secrets: ["TG_TEAM_TOKEN"] } : {}) }),
    schedule: i.schedule,
    continue: ["terragucci", "respond", "rollout", "--mode", "apply"],
    start: ["terragucci", "rollout", "--apply"],
    ...(i.driftSoak ? { driftSoak: true } : {}),
    gitlabSchedule: i.gitlabSchedule,
  };
  if (i.forge === "gitlab") return generateGitlabRollout(settings).yaml;
  const doc = buildGithubRolloutDoc(settings);
  const [pkg] = ROLLOUT_INPUTS;
  const dispatch = (doc.on as { workflow_dispatch: { inputs: Record<string, unknown> } }).workflow_dispatch;
  dispatch.inputs = { ...dispatch.inputs, [ROLLOUT_MODULE_INPUT]: { description: `The earlier name of ${pkg!.name}, still read`, required: false, type: "string" } };
  const step = (doc.jobsDoc.rollout as { steps: { env?: Record<string, string> }[] }).steps.at(-1)!;
  step.env![pkg!.variable] = `\${{ github.event.inputs.${pkg!.name} || github.event.inputs.${ROLLOUT_MODULE_INPUT} }}`;
  return workflow(i, "rollout", doc);
}
