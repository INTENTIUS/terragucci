/** `respond.commit`: `/terragucci fmt` on chant's commit jobs, on three forges, and nothing at all without it. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { memoryNoteLog } from "@intentius/chant/ci-note-commands";
import { pollGitLabComments } from "../src/comment-gitlab";
import { validateConfig, type ForgeName } from "../src/config";
import { init } from "../src/init";
import { COMMIT_PATHS, COMMIT_SPEC_FILE, COMMIT_TOKEN } from "../src/render-commit";
import type { Fetch } from "../src/forge";
import { git, tmp, write } from "./helpers";

const FORGES = ["github", "forgejo", "gitlab"] as const;
const ROOT = 'terraform {\n  backend "s3" {\n    bucket = "state"\n    key    = "a.tfstate"\n  }\n}\n';

/** The files `init` writes for `config`, by path. */
async function written(forge: ForgeName, config: Record<string, unknown>): Promise<Record<string, string>> {
  const dir = tmp();
  mkdirSync(join(dir, "a"));
  writeFileSync(join(dir, "a", "main.tf"), ROOT);
  writeFileSync(join(dir, "terragucci.yml"), JSON.stringify({ forge, binary: "tofu", ...(forge === "gitlab" ? { comments: "*/5 * * * *" } : {}), ...config }));
  const r = await init(dir, { dryRun: true, noBucketCheck: true } as never);
  return Object.fromEntries(r.files.map((f) => [f.path.replace(`${dir}/`, ""), f.content ?? ""]));
}

describe.each(FORGES)("respond.commit on %s", (forge) => {
  it("changes no byte when it is unset or false", async () => {
    const none = await written(forge, { respond: { drift: "issue" } });
    expect(await written(forge, { respond: { drift: "issue", commit: false } })).toEqual(none);
    expect(Object.keys(none).filter((p) => p.includes("terragucci-commit"))).toEqual([]);
    expect(Object.values(none).join("\n")).not.toMatch(/terragucci fmt'|CHANT_COMMIT_PR|TERRAGUCCI_COMMIT_TOKEN/);
  });

  it("writes one more workflow, with no cloud identity, which pushes with the named token", async () => {
    const files = await written(forge, { respond: { commit: true }, identity: { plan_role: "arn:aws:iam::111111111111:role/plan", apply_role: "arn:aws:iam::111111111111:role/apply" } });
    const spec = JSON.parse(files[COMMIT_SPEC_FILE]!).ops[0];
    expect(spec).toMatchObject({ name: "terragucci-commit", commit: { on: "comment", comment: "/terragucci fmt", command: ["terragucci", "fmt", "--binary", "tofu"], allowedFiles: ["*.tf", "*.tofu", "*.tfvars", "*.hcl"], tokenEnv: COMMIT_TOKEN } });
    const flow = files[COMMIT_PATHS[forge]]!;
    expect(flow).not.toMatch(/role\/(plan|apply)|id-token|id_tokens/);
    expect(flow).toContain("terragucci commit land");
    expect(flow).toContain(COMMIT_TOKEN);
  });

  it("limits who may ask to comment_allow.commit, else default", async () => {
    const files = await written(forge, { respond: { commit: true }, comment_allow: { commit: ["alice"], agent: ["bob"], default: ["carol"] }, agent: { via: "forge", token_env: "T", comment: true } });
    const listed = (JSON.parse(files[COMMIT_SPEC_FILE]!).ops[0].commit as { commentAllow?: unknown }).commentAllow;
    // On GitLab the comments job reads the list from the default branch before it starts the commit's pipeline.
    expect(listed).toEqual(forge === "gitlab" ? undefined : { commit: ["alice"], default: ["carol"] });
  });

  it("answers the comment beside respond.fmt, whichever way that is set", async () => {
    const both = await written(forge, { respond: { commit: true } });
    const asked = await written(forge, { respond: { commit: true, fmt: "off" } });
    expect(both[COMMIT_PATHS[forge]]).toBe(asked[COMMIT_PATHS[forge]]);
    const pipeline = (f: Record<string, string>): string => Object.entries(f).find(([p]) => /workflows\/terragucci\.yml$|\.gitlab\/terragucci\.yml$|terragucci\.gitlab-ci\.yml$/.test(p))![1];
    expect(pipeline(both)).toMatch(/^ {0,2}fmt-push:/m);
    expect(pipeline(asked)).not.toMatch(/^ {0,2}fmt-push:/m);
  });
});

describe("respond.commit's runner", () => {
  it("is runner.default's", async () => {
    const runner = { default: "house", apply: "apply-only" };
    expect((await written("github", { respond: { commit: true }, runner }))[COMMIT_PATHS.github]!.match(/runs-on: .*/g)).toEqual(["runs-on: house", "runs-on: house"]);
    expect((await written("gitlab", { respond: { commit: true }, runner }))[COMMIT_PATHS.gitlab]!.match(/tags:\n +- .*/g)).toHaveLength(3);
  });
});

describe("respond.commit's permissions", () => {
  it("on GitHub neither job's own token writes", async () => {
    const flow = (await written("github", { respond: { commit: true } }))[COMMIT_PATHS.github]!;
    expect([...flow.matchAll(/permissions:\n((?: {6}.*\n)+)/g)].map((m) => m[1]!.trim().split(/\n\s*/))).toEqual([["contents: read", "pull-requests: read"], ["contents: read"]]);
  });

  it("the re-plan job leaves the comment to it", async () => {
    const pipeline = (await written("github", { respond: { commit: true } }))[".github/workflows/terragucci.yml"]!;
    expect(pipeline).toContain("/terragucci fmt");
  });
});

describe("respond.commit on GitLab", () => {
  it("init says which token starts the merge request's pipeline, and the scope it needs", async () => {
    const dir = write(tmp(), { "terragucci.yml": 'forge: gitlab\ncomments: "*/5 * * * *"\ntoken_env: INFRA_TOKEN\nrespond: { commit: true }\n', "app/main.tf": ROOT });
    git(dir, "init", "-q", "-b", "main");
    const { notes } = await init(dir, { bucketCheck: false, dryRun: true });
    expect(notes.find((n) => n.includes("terragucci-commit-run"))).toMatch(/starts with INFRA_TOKEN; give that token the api scope .*; with gitlab: \{ token: protected \}/);
  });
});

describe("respond.commit in the config", () => {
  const problems = (c: unknown): string => {
    try {
      validateConfig(c, "t");
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };

  it("is true or false, and comment_allow.commit goes with it", () => {
    expect(problems({ respond: { commit: "commit" } })).toContain("respond.commit must be true or false; the response to a push whose check found formatting is respond.fmt");
    expect(problems({ comment_allow: { commit: ["alice"] } })).toContain("comment_allow.commit is not read here: it limits `/terragucci fmt`, which respond.commit: true turns on");
    expect(problems({ respond: { commit: true }, comment_allow: { commit: ["alice"] } })).toBe("");
  });

  it("needs the comments schedule on GitLab", () => {
    expect(problems({ forge: "gitlab", respond: { commit: true } })).toContain("respond.commit on GitLab needs comments: <cron>");
  });
});

describe("a /terragucci fmt note on GitLab", () => {
  const SHA = "a".repeat(40);
  const now = new Date("2026-12-26T12:00:00.000Z");
  const at = "2026-12-26T11:59:00.000Z";

  /** A project with one open merge request and one note, and the requests that wrote something. */
  function project(note: Record<string, unknown> = {}): { fetch: Fetch; wrote: { url: string; body: any }[] } {
    const wrote: { url: string; body: any }[] = [];
    const mr = { iid: 7, state: "opened", title: "t", description: "", source_branch: "change", target_branch: "main", source_project_id: 1, target_project_id: 1, project_id: 1, sha: SHA, author: { id: 2, username: "alice" }, updated_at: at, web_url: "https://gl/x/-/merge_requests/7", labels: [], draft: false };
    const answers: [RegExp, unknown][] = [
      [/\/user$/, { id: 9, username: "bot" }],
      [/\/merge_requests\/7\/notes/, [{ id: 70, body: "/terragucci fmt", system: false, author: { id: 2, username: "alice" }, created_at: at, updated_at: at, ...note }]],
      [/\/merge_requests\/7(\?|$)/, mr],
      [/\/merge_requests\?/, [mr]],
      [/\/members\/all/, [{ id: 2, username: "alice", access_level: 30, state: "active" }]],
      [/\/users\?/, [{ id: 2, username: "alice" }]],
    ];
    const fetch = (async (url: string, init?: { method?: string; body?: string }) => {
      const answer = (status: number, body: unknown) => ({ ok: status < 300, status, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) });
      if ((init?.method ?? "GET") !== "GET") {
        wrote.push({ url, body: JSON.parse(init?.body ?? "{}") });
        return answer(201, { id: 500, web_url: "https://gl/x/-/pipelines/500" });
      }
      const found = answers.find(([re]) => re.test(url));
      if (found && /\/members\/all\/\d+/.test(url)) return answer(200, (found[1] as unknown[])[0]);
      return found ? answer(200, found[1]) : answer(404, {});
    }) as unknown as Fetch;
    return { fetch, wrote };
  }
  const env = { CI_API_V4_URL: "https://gl/api/v4", CI_PROJECT_ID: "1", CI_PROJECT_PATH: "g/x", CI_SERVER_URL: "https://gl", CI_DEFAULT_BRANCH: "main", CI_JOB_TOKEN: "job", TG_TOKEN: "token" };
  const poll = (p: { fetch: Fetch }, o: Record<string, unknown> = {}) => pollGitLabComments({ layers: [["a"]], env, fetch: p.fetch, now, log: memoryNoteLog(), ...o });

  it("starts the commit's pipeline on the default branch, with the job's own token", async () => {
    const p = project();
    const r = await poll(p, { commit: true });
    expect(r.outcomes).toMatchObject([{ mr: 7, note: 70, ran: true }]);
    const started = p.wrote.find((w) => w.url.endsWith("/trigger/pipeline"));
    expect(started?.body).toEqual({ token: "job", ref: "main", variables: { CHANT_COMMIT_PR: "7", CHANT_COMMIT_NOTE: "70", CHANT_COMMIT: "fmt" } });
  });

  it("starts nothing for someone comment_allow.commit leaves out, or with the setting off", async () => {
    const listed = project();
    const r = await poll(listed, { commit: true, allow: { commit: ["bob"] } });
    expect(r.outcomes[0]).toMatchObject({ ran: false });
    expect(listed.wrote.filter((w) => w.url.includes("pipeline"))).toEqual([]);
    expect(JSON.stringify(listed.wrote)).toContain("alice may not run `/terragucci fmt` here");
    const off = project();
    await poll(off);
    expect(off.wrote.filter((w) => w.url.includes("pipeline"))).toEqual([]);
  });

  it("starts nothing for an edited note", async () => {
    const p = project({ updated_at: "2026-12-26T11:59:30.000Z" });
    await poll(p, { commit: true });
    expect(p.wrote.filter((w) => w.url.includes("pipeline"))).toEqual([]);
  });
});
