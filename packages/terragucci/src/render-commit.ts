/**
 * `respond.commit: true` on chant's commit job: `/terragucci fmt` on a pull
 * request runs `terragucci fmt` on its head and commits what changed to its
 * branch. Off by default, and then `init` writes no job and no command word.
 *
 * It is the asked-for side of `respond.fmt: commit`, which commits the same
 * command's change after a push whose check found formatting. Both run
 * ./fmt.ts's command over ./fmt.ts's files, so a head one of them formatted
 * leaves the other nothing to commit. They differ in what starts them, who
 * may, and the token that pushes: the push response uses the job's own (the
 * project token on GitLab), whose commit starts no run on GitHub and
 * Forgejo. The comment's push uses `TERRAGUCCI_COMMIT_TOKEN`, so the new
 * head is checked and planned.
 *
 * The jobs are chant's (`commits` of productPipelineJobs) and take no cloud
 * identity:
 *
 *   GitHub, Forgejo  .github/workflows/terragucci-commit.yml (or .forgejo/),
 *                    on issue_comment, beside the pipeline
 *   GitLab           .gitlab/terragucci-commit.yml, which the pipeline's file
 *                    includes. The comments schedule's job starts it on the
 *                    default branch with CHANT_COMMIT_PR, CHANT_COMMIT_NOTE
 *                    and CHANT_COMMIT.
 *
 * `comment_allow.commit` limits who may ask: the commit job checks it on
 * GitHub and Forgejo, and the comments job on GitLab.
 */
import type { CiProductWordsInput } from "@intentius/chant/product/api";
import { productPipelineJobs } from "@intentius/chant/ci-product";
import { COMMIT_WORD, commitWords } from "./ci-words";
import type { Binary, ForgeName, RunnerSpec } from "./config";
import { fmtCommitSpec } from "./fmt";
import { opWorkflow } from "./render-chant-agent";

/** The commit comment's Op name: its workflow, its jobs, and its runs on the ledger. */
export const COMMIT_OP = "terragucci-commit";

/** Where the Op spec is written, for `chant run --generate <forge> --spec`. */
export const COMMIT_SPEC_FILE = ".chant/ops/terragucci-commit.spec.json";

/** The secret (a CI/CD variable on GitLab) holding the token the push job pushes with. */
export const COMMIT_TOKEN = "TERRAGUCCI_COMMIT_TOKEN";

/** The commit comment's workflow file per forge. */
export const COMMIT_PATHS: Record<ForgeName, string> = {
  github: ".github/workflows/terragucci-commit.yml",
  forgejo: ".forgejo/workflows/terragucci-commit.yml",
  gitlab: ".gitlab/terragucci-commit.yml",
};

/** The stage the GitLab jobs share: the comments job's, which terragucci's stages list already. */
const COMMENTS_STAGE = "comments";

export interface CommitCommentInput {
  forge: ForgeName;
  image: string;
  binary: Binary;
  terragrunt: boolean;
  /** The first line every file terragucci writes starts with. */
  marker: string;
  /** The binary's install, where the image does not carry the version the config names. */
  install?: string;
  /** `runner.default`, where every job that plans and applies nothing runs. */
  runner?: RunnerSpec;
  /** `comment_allow` as chant's jobs take it (./comment-allow.ts chantCommentAllow). Undefined on GitLab, where the comments job checks it. */
  allow?: { allow: Record<string, string[]>; tokenSecret?: string };
  /** GitLab: the variable the job reads the merge request and the note with. */
  tokenEnv?: string;
  /** GitLab: the variables that hold the models' keys, which the commit job drops before its command runs. */
  modelKeys?: readonly string[];
}

/** The commit comment's files: the spec and the workflow. */
export function commitCommentFiles(i: CommitCommentInput): { path: string; content: string }[] {
  const all = commitWords();
  // The words name the commands this spec has jobs for alone: the plan, which every pipeline has, and the commit.
  const words: CiProductWordsInput = { ...all, commands: Object.fromEntries(Object.entries(all.commands).filter(([, c]) => c === "plan" || c === "commit")), aliases: [] };
  const { on: _on, findings: _findings, jobToken: _job, tokenEnv: _token, ...command } = fmtCommitSpec(i.binary, i.terragrunt, []);
  const listed = Object.fromEntries(Object.entries(i.allow?.allow ?? {}).filter(([k]) => k === "commit" || k === "default"));
  const jobs = productPipelineJobs(i.forge, "default", {
    words,
    respond: { commit: true },
    commits: [{ ...command, name: COMMIT_OP, word: COMMIT_WORD, tokenEnv: COMMIT_TOKEN, ...(i.runner !== undefined ? { runner: i.runner } : {}) }],
    ...(Object.keys(listed).length > 0 ? { commentAllow: { allow: listed, ...(i.allow?.tokenSecret ? { tokenSecret: i.allow.tokenSecret } : {}) } } : {}),
  });
  const spec = jobs.commits?.[0]?.spec;
  if (!spec) throw new Error("respond.commit: chant's product pipeline wrote no commit job");
  const before = [
    ...(i.install ? [i.install] : []),
    // The commit job reads the note that asked; chant drops the token before the command runs.
    ...(i.forge === "gitlab" && i.tokenEnv && i.tokenEnv !== "GITLAB_TOKEN" ? [`export CHANT_GITLAB_TOKEN="$${i.tokenEnv}"`] : []),
  ];
  const options = { image: i.image, ...(before.length > 0 ? { beforeScript: before } : {}), ...(i.forge === "gitlab" ? { opsStage: COMMENTS_STAGE, opsFileName: "terragucci-commit.yml", ...(i.modelKeys?.length ? { modelKeys: i.modelKeys } : {}) } : {}) };
  const yaml = opWorkflow(i.forge, words, spec, options);
  if (!yaml) throw new Error("respond.commit: chant's generator wrote no workflow");
  return [
    { path: COMMIT_SPEC_FILE, content: JSON.stringify({ ops: [spec], options }, null, 2) + "\n" },
    { path: COMMIT_PATHS[i.forge], content: `${i.marker} The commit jobs are chant's, from ${COMMIT_SPEC_FILE}: edit terragucci.yml's respond.commit and run terragucci init.\n${yaml}` },
  ];
}
