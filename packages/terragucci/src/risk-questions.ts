/**
 * `risk.questions`: questions a team writes for the review of each pull
 * request (./review-agent.ts), answered from 0 to 1, whose answers count in
 * a wave's change risk. chant asks them (`riskQuestions` on its wave hook)
 * and scores the answers terragucci hands it (`review`); an answer that is
 * missing counts as 1.
 *
 * The questions come from the config at base, so a change can neither drop
 * nor reword one it has to answer. The answers come from the review the forge
 * says a run of the default branch kept (reviewOfPull, and gitlabReviewOf on
 * GitLab), never from the note, since the token of any run in the repository
 * can post one.
 */
import { changeRiskAnswers, type ChangeRisk, type ChangeRiskQuestion } from "@intentius/chant/change-risk";
import type { RunOpWaveOptions } from "@intentius/chant/op";
import { ConfigError, riskQuestionsOf } from "./config";
import type { Fetch } from "./forge";
import { gitlabReviewCalls, gitlabReviewOf } from "./gitlab-agent";
import { configAtBase } from "./report/policy";
import { artifactBytes, reviewOfPull, type FetchBytes } from "./review-agent";
import { jobForge, pullOf, reviewForge } from "./review";

/** The review as chant's wave hook takes it. */
type WaveReview = Awaited<ReturnType<NonNullable<RunOpWaveOptions["review"]>>>;

export interface WaveQuestions {
  env: NodeJS.ProcessEnv;
  /** The commit the wave applies. */
  sha: string;
  forge?: string;
  fetch?: Fetch;
}

/** The questions a wave asks, from the config at `base`; `config` is the file's path. */
export async function waveRiskQuestions(repo: string, base: string, o: { config?: string } = {}): Promise<ChangeRiskQuestion[]> {
  const read = await configAtBase(repo, base, o.config ? { config: o.config } : {});
  if ("error" in read) throw new ConfigError(`risk.questions could not be read at ${base.slice(0, 12)}: ${read.error}`);
  return riskQuestionsOf(read.config);
}

/** The forge the wave's job runs on. */
function forgeOf(o: WaveQuestions): "github" | "forgejo" | "gitlab" {
  if (o.env.GITLAB_CI === "true" || o.forge === "gitlab") return "gitlab";
  return o.forge === "forgejo" || o.env.GITEA_ACTIONS === "true" || o.env.FORGEJO_ACTIONS === "true" ? "forgejo" : "github";
}

/** The answers to `questions` in the review of the pull request the wave's commit came from. No pull request, or no review the default branch kept, answers none. */
export async function waveRiskReview(questions: readonly ChangeRiskQuestion[], o: WaveQuestions): Promise<WaveReview> {
  const none = (reason: string): WaveReview => ({ found: false, risk: "unknown", head: null, reason });
  const on = forgeOf(o);
  const pr = await pullOf(jobForge(on, o.env, o.fetch), o.env, o.sha);
  if (!pr) return none(`no pull request made ${o.sha.slice(0, 8) || "this commit"}`);
  const kept = on === "gitlab"
    ? await gitlabReviewOf(gitlabReviewCalls(o.env, o.fetch), pr, questions)
    : await reviewOfPull(reviewForge(on, o.env, o.fetch), pr, artifactBytes(o.env, (o.fetch ?? fetch) as unknown as FetchBytes), on, questions);
  if (!kept.found) return none(`no review of ${on === "gitlab" ? "!" : "#"}${pr.number}'s head ${pr.head.slice(0, 8)} was kept by a run of the default branch`);
  return { found: true, risk: kept.risk, head: kept.head, ...(kept.answers ? { answers: kept.answers } : {}) };
}

/** The log line for a wave's answers, or undefined when its risk asked no question. */
export function answersLine(risk: Pick<ChangeRisk, "reasons">): string | undefined {
  const answers = Object.entries(changeRiskAnswers(risk));
  return answers.length > 0 ? `risk.questions: ${answers.map(([id, a]) => `${id} ${a}`).join(", ")}` : undefined;
}
