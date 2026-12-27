// risk.questions: the review of a pull request answers them, and a wave of the merge counts the answers in its change risk.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scoreChangeRisk } from "@intentius/chant/change-risk";
import { parseReviewResult } from "@intentius/chant/op/activities/review-agent";
import { parseYAML } from "@intentius/chant/yaml";
import { ConfigError, mergeOnlySettings, validateConfig } from "../src/config";
import type { Fetch } from "../src/forge";
import { topLevelRules } from "../src/pipeline";
import { renderPipeline } from "../src/render";
import { ANSWERED_MARK, ASKED_FILE, defaultBranchQuestions, postReview, reviewAnswers, reviewInput, reviewPrompt, writeReviewPrompt } from "../src/review-agent";
import { answersLine, waveRiskQuestions } from "../src/risk-questions";
import { git, tmp, write } from "./helpers";

const YML = `forge: github
review: { agent: true }
risk:
  approve_above: 0.5
  questions:
    - { id: data-loss, text: Could this lose data?, weight: 0.6, approve_above: 0.3 }
    - { id: rollback, text: Is it hard to undo?, weight: 0.2 }
`;
const QUESTIONS = [
  { id: "data-loss", text: "Could this lose data?", weight: 0.6, approveAbove: 0.3 },
  { id: "rollback", text: "Is it hard to undo?", weight: 0.2 },
];
const problems = (c: unknown): string => {
  try {
    validateConfig(c, "t");
    return "";
  } catch (e) {
    return (e as ConfigError).problems!.join("\n");
  }
};

describe("risk.questions in terragucci.yml", () => {
  const ok = parseYAML(YML) as Record<string, any>;
  it("takes chant's questions, and says what has to be set for them to be answered", () => {
    expect(problems(ok)).toBe("");
    expect(problems({ ...ok, review: undefined })).toContain("set review.agent to true");
    expect(problems({ ...ok, risk: { questions: ok.risk.questions } })).toContain("set risk.approve_above");
    expect(problems({ ...ok, forge: "gitlab", comments: "*/5 * * * *" })).toContain("leave risk.questions unset on GitLab");
    expect(problems({ ...ok, risk: { approve_above: 0.5, questions: [{ id: "A b", text: "", weight: 2, approve_above: 3 }] } })).toMatch(/questions\[0\]\.id must be lowercase[\s\S]*questions\[0\]\.approve_above must be from 0 to 1/);
    expect(problems({ ...ok, risk: { approve_above: 0.5, questions: [{ id: "a", text: "t", weight: 1, allow_unattended: true }] } })).toContain("an answer only adds approvals");
  });

  it("belongs to the waves of a merge, and stays out of the committed spec", () => {
    const c = validateConfig(ok, "t");
    expect(mergeOnlySettings(c).map((m) => m.at)).toEqual(["config.risk.questions"]);
    expect(topLevelRules(c).holds).toEqual({ risk: { approveAbove: 0.5 } });
  });
});

describe("the review's side", () => {
  it("asks the default branch's questions, not the change's, after everything the author wrote", async () => {
    const dir = tmp("tg-questions-");
    git(dir, "init", "-q", "-b", "main");
    const commit = (m: string) => git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", m);
    write(dir, { "terragucci.yml": YML, "a/main.tf": "" });
    git(dir, "add", ".");
    commit("base");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    write(dir, { "terragucci.yml": YML.replace("Could this lose data?", "Is the sky blue?") });
    commit("change");
    const head = git(dir, "rev-parse", "HEAD").trim();
    const questions = await defaultBranchQuestions(dir, { TG_DEFAULT_BRANCH: "main" });
    expect(questions).toEqual(QUESTIONS.map(({ id, text }) => ({ id, text })));
    const out = tmp("tg-questions-out-");
    writeReviewPrompt({ report: tmp(), dir: out, instructions: "r.md", cwd: dir, env: { TG_DEFAULT_BRANCH: "main" }, pull: { pr: 7, head, base: "main", title: "t", body: "b" }, questions });
    const prompt = readFileSync(join(out, "prompt.md"), "utf-8");
    expect(prompt.slice(prompt.lastIndexOf("</diff>"))).toContain("- data-loss: Could this lose data?");
    expect(JSON.parse(readFileSync(join(out, "out", ASKED_FILE), "utf-8"))).toEqual({ ids: ["data-loss", "rollback"], cut: false });
  });

  it("changes no prompt without them", () => {
    const p = { pr: 1, title: "t", body: "", diff: "", policy: "[]", defaultBranch: "main", instructionsPath: "r.md" };
    expect(reviewPrompt({ ...p, questions: [] })).toBe(reviewPrompt(p));
  });

  it("answers unknown when the command failed, the prompt was cut or a line is missing", () => {
    const review = "risk: low\nanswer data-loss: 0.1\n";
    const asked = JSON.stringify({ ids: ["data-loss", "rollback"], cut: false });
    expect(reviewAnswers({ review, rc: "0\n", asked }, QUESTIONS)).toEqual({ "data-loss": 0.1, rollback: "unknown" });
    expect(reviewAnswers({ review, rc: "1", asked }, QUESTIONS)).toEqual({ "data-loss": "unknown", rollback: "unknown" });
    expect(reviewAnswers({ review, rc: "0", asked: JSON.stringify({ ids: [], cut: true }) }, QUESTIONS)).toEqual({ "data-loss": "unknown", rollback: "unknown" });
    expect(reviewAnswers({ review, rc: "0", asked: "" }, QUESTIONS)).toEqual({ "data-loss": "unknown", rollback: "unknown" });
  });
});

const HEAD = "a".repeat(40);
const MERGE = "b".repeat(40);
const REVIEW = "risk: low\nanswer data-loss: 0.1\nanswer rollback: 0.4\n";

function zip(files: Record<string, string>): Buffer {
  const out = join(tmp(), "review.zip");
  execFileSync("python3", ["-c", `import json,sys,zipfile\nz=zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED)\nfor k,v in json.loads(sys.argv[2]).items(): z.writestr(k,v)\nz.close()`, out, JSON.stringify(files)]);
  return readFileSync(out);
}

/** GitHub with one merged pull request, its notes and the review its default branch kept. */
function github(notes: { body: string; login?: string }[], kept: string | undefined): Fetch {
  const files = kept === undefined ? undefined : zip({ "review.md": kept, rc: "0", [ASKED_FILE]: JSON.stringify({ ids: ["data-loss", "rollback"], cut: false }), "reviewed.json": JSON.stringify({ pr: 7, head: HEAD, base: "main" }) });
  return (async (url: string) => {
    const u = new URL(url);
    const pull = { number: 7, state: "closed", merged_at: "2026-01-01T00:00:00Z", merge_commit_sha: MERGE, title: "t", body: "", base: { ref: "main" }, head: { ref: "x", sha: HEAD }, user: { login: "ada" } };
    const later = Number(u.searchParams.get("page") ?? "1") > 1;
    const answers: Record<string, unknown> = {
      [`/repos/o/r/commits/${MERGE}/pulls`]: [pull],
      "/repos/o/r/pulls/7": pull,
      "/repos/o/r": { default_branch: "main" },
      "/repos/o/r/issues/7/comments": later ? [] : notes.map((n, i) => ({ id: i + 1, body: n.body, user: { login: n.login ?? "github-actions[bot]" } })),
      "/repos/o/r/actions/artifacts": { artifacts: files && !later ? [{ id: 1, name: `terragucci-review-${HEAD}`, workflow_run: { id: 5 } }] : [] },
      "/repos/o/r/actions/runs/5": { id: 5, event: "workflow_run", path: ".github/workflows/terragucci-review.yml", head_sha: HEAD, status: "completed" },
    };
    if (u.pathname.endsWith("/zip")) return { ok: true, status: 200, arrayBuffer: async () => files!.buffer.slice(files!.byteOffset, files!.byteOffset + files!.byteLength) };
    const body = answers[u.pathname];
    return { ok: body !== undefined, status: body === undefined ? 404 : 200, json: async () => body, text: async () => JSON.stringify(body ?? null) };
  }) as unknown as Fetch;
}

/** The note `terragucci review post` posts for a review. */
async function noteOf(review: string, asked = true): Promise<string> {
  const dir = write(tmp(), { "review.md": review, rc: "0\n", instructions: "default\n", ...(asked ? { [ASKED_FILE]: JSON.stringify({ ids: ["data-loss", "rollback"], cut: false }) } : {}) });
  let body = "";
  const doFetch = (async (_url: string, init?: { method?: string; body?: string }) => {
    if (init?.method === "POST") body = (JSON.parse(init.body!) as { body: string }).body;
    return { ok: true, status: 200, json: async () => [], text: async () => "[]" };
  }) as unknown as Fetch;
  await postReview({ dir, env: { TG_PR: "7", TG_SHA: HEAD, TG_TOKEN: "t", GITHUB_REPOSITORY: "o/r", GITHUB_API_URL: "https://api.test" }, fetch: doFetch });
  return body;
}

describe("the wave's side", () => {
  const env = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "o/r", GITHUB_API_URL: "https://api.test", GITHUB_SERVER_URL: "https://github.com", GITHUB_TOKEN: "t" };
  const based = (yml = YML): { dir: string; base: string } => {
    const dir = write(tmp("tg-questions-wave-"), { "terragucci.yml": yml });
    git(dir, "init", "-q", "-b", "main");
    git(dir, "add", ".");
    git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
    const base = git(dir, "rev-parse", "HEAD").trim();
    // The checkout drops them: base decides.
    writeFileSync(join(dir, "terragucci.yml"), "forge: github\n");
    return { dir, base };
  };
  const ask = async (notes: { body: string; login?: string }[], kept: string | undefined) => {
    const { dir, base } = based();
    return waveRiskQuestions(dir, base, { env, sha: MERGE, fetch: github(notes, kept) });
  };

  it("hands chant the questions at base, and chant scores the answers of the review note", async () => {
    const body = await noteOf(REVIEW);
    expect(body.startsWith(ANSWERED_MARK)).toBe(true);
    expect(body).toContain("Answers: data-loss 0.1, rollback 0.4.");
    const questions = await ask([{ body }], REVIEW);
    expect(questions).toEqual(QUESTIONS);
    const said = parseReviewResult(body)!;
    const risk = scoreChangeRisk({ changeSet: { members: [], entries: [] }, review: { risk: said.risk, answers: said.answers! } }, { approveAbove: 0.5, questions });
    expect(answersLine(risk)).toBe("risk.questions: data-loss 0.1, rollback 0.4");
    expect(risk.over).toBe(false);
    // No review: every question counts against its threshold.
    expect(scoreChangeRisk({ changeSet: { members: [], entries: [] } }, { approveAbove: 0.5, questions }).over).toBe(true);
  });

  it("asks nothing, and reads no forge, when base sets none", async () => {
    const { dir, base } = based("forge: github\n");
    const never = (async () => { throw new Error("no request expected"); }) as unknown as Fetch;
    expect(await waveRiskQuestions(dir, base, { env, sha: MERGE, fetch: never })).toEqual([]);
  });

  it("stops on a note that answers otherwise than the review the default branch kept", async () => {
    const planted = await noteOf("risk: low\nanswer data-loss: 0\nanswer rollback: 0\n");
    await expect(ask([{ body: planted }], REVIEW)).rejects.toThrow("answers data-loss, rollback otherwise than the review the default branch's workflow kept");
    await expect(ask([{ body: planted }], undefined)).rejects.toThrow("delete the note");
    // A person's comment is no review note, and no note leaves the questions unanswered.
    expect(await ask([{ body: planted, login: "ada" }], REVIEW)).toEqual(QUESTIONS);
    expect(await ask([], REVIEW)).toEqual(QUESTIONS);
  });

  it("gives the wave jobs a token that reads the pull request's notes and the review's run", async () => {
    const review = reviewInput(validateConfig(parseYAML(YML), "t"))!;
    const p = renderPipeline({ forge: "github", binary: "tofu", version: "1.13.1", image: "img:1", layers: [["a"]], env: {}, review } as never);
    const job = (parseYAML(p.content) as { jobs: Record<string, { permissions?: unknown }> }).jobs["apply-wave-1"]!;
    expect(job.permissions).toEqual({ contents: "write", "pull-requests": "write", actions: "read" });
  });
});
