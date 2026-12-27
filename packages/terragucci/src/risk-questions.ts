/**
 * `risk.questions`: questions a team writes for the review of each pull
 * request (./review-agent.ts), answered from 0 to 1, whose answers count in
 * a wave's change risk. chant asks them (`riskQuestions` on its wave hook),
 * reads the answers from the review note and scores them; an answer that is
 * missing counts as 1.
 *
 * The questions come from the config at base, so a change can neither drop
 * nor reword one it has to answer. A note alone is no proof, since the token
 * of any run in the repository can post one: before a wave takes the answers,
 * the note is compared with the review the forge says a run of the default
 * branch's review workflow kept (reviewOfPull), and a note that says anything
 * else stops the wave.
 */
import { changeRiskAnswers, type ChangeRisk, type ChangeRiskQuestion } from "@intentius/chant/change-risk";
import { parseReviewResult, REVIEW_MARKER_PREFIX } from "@intentius/chant/op/activities/review-agent";
import { TOKEN_USERS } from "./comment-apply";
import { ConfigError, riskQuestionsOf } from "./config";
import type { Fetch } from "./forge";
import { configAtBase } from "./report/policy";
import { artifactBytes, reviewOfPull, type FetchBytes } from "./review-agent";
import { pullOf, reviewForge } from "./review";

export interface WaveQuestions {
  env: NodeJS.ProcessEnv;
  /** The commit the wave applies. */
  sha: string;
  forge?: string;
  /** The config file's path. */
  config?: string;
  fetch?: Fetch;
  log?: (line: string) => void;
}

/** The questions a wave asks, from the config at `base`, once the note that answers them is known to be the review's. */
export async function waveRiskQuestions(repo: string, base: string, o: WaveQuestions): Promise<ChangeRiskQuestion[]> {
  const read = await configAtBase(repo, base, o.config ? { config: o.config } : {});
  if ("error" in read) throw new ConfigError(`risk.questions could not be read at ${base.slice(0, 12)}: ${read.error}`);
  const questions = riskQuestionsOf(read.config);
  if (questions.length > 0) await checkAnswerNote(questions, o);
  return questions;
}

/** Throws when the pull request's review note gives answers its review did not give. No pull request, or no note, leaves every question unanswered, which chant counts as 1. */
async function checkAnswerNote(questions: readonly ChangeRiskQuestion[], o: WaveQuestions): Promise<void> {
  const on: "github" | "forgejo" = o.forge === "forgejo" || o.env.GITEA_ACTIONS === "true" || o.env.FORGEJO_ACTIONS === "true" ? "forgejo" : "github";
  const f = reviewForge(on, o.env, o.fetch);
  const pr = await pullOf(f, o.env, o.sha);
  if (!pr) return;
  const note = await f.client.findComment(pr.number, REVIEW_MARKER_PREFIX, { author: [...TOKEN_USERS] });
  if (!note) return;
  const said = parseReviewResult(note.body);
  const kept = await reviewOfPull(f, pr, artifactBytes(o.env, (o.fetch ?? fetch) as unknown as FetchBytes), on, questions);
  const differs = questions.filter((q) => (said?.answers?.[q.id] ?? "unknown") !== (kept.answers?.[q.id] ?? "unknown")).map((q) => q.id);
  if (differs.length === 0 && (said === undefined || said.head === pr.head)) return;
  const why = said && said.head !== pr.head ? `is of ${said.head.slice(0, 8)}, not of the head ${pr.head.slice(0, 8)}` : `answers ${differs.join(", ")} otherwise than the review the default branch's workflow kept`;
  throw new Error(`the review note on pull request ${pr.number} ${why}, so its answers to risk.questions do not count; delete the note and run this job again, and the wave waits for an approval`);
}

/** The log line for a wave's answers, or undefined when its risk asked no question. */
export function answersLine(risk: Pick<ChangeRisk, "reasons">): string | undefined {
  const answers = Object.entries(changeRiskAnswers(risk));
  return answers.length > 0 ? `risk.questions: ${answers.map(([id, a]) => `${id} ${a}`).join(", ")}` : undefined;
}
