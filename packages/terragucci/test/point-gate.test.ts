/**
 * A wave gate that asks a decision point (`apply.point`, which chant's op
 * waves ask: ./src/point-gate.ts), answered from chat through chant's relay
 * (`terragucci notify relay`, ./src/relay-host.ts), against the chant bin terragucci installs: the question
 * is held on chant/lifecycle, a chat approval answers it, the answer shows in
 * `chant workspace records`, and the wave passes on it. An agent's approval
 * does not meet a human quorum, and an answer over MCP or ACP is refused.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { applyWave, EXIT, readLedger } from "../src/apply";
import { chantCommand } from "@intentius/chant/chant-install";
import { pointQuestions } from "../src/point-gate";
import { planGateResumes } from "@intentius/chant/op/gate-resume-plan";
import { relayToken } from "@intentius/chant/notify";
import { decideRelayClick } from "@intentius/chant/notify-relay";
import { checkoutRelayDeps } from "@intentius/chant/cli/handlers/notify-relay";
import { relayCheckout } from "@intentius/chant/notify-relay-repo";
import { createWorkspaceTools } from "@intentius/chant/cli/mcp/workspace-tools";
import { resetGateOrigin, setGateOrigin } from "@intentius/chant/lifecycle/gate-origin";
import { git, tmp, write } from "./helpers";

/** chant's checkout of the default branch, as `terragucci notify relay` gets it. */
async function checkedOut(url: string): Promise<string> {
  const r = await relayCheckout(url, "main", process.env);
  if ("error" in r) throw new Error(r.error);
  return r.dir;
}

/** A fake tofu, run as chant's step runs it in the root's own directory: plans one resource to create, and logs each apply to $LOG. */
const TOFU = `#!/usr/bin/env bash
case "$1" in
  init) exit 0 ;;
  version) echo '{"terraform_version":"1.8.0"}' ;;
  plan) for a in "$@"; do case "$a" in -out=*) echo x > "\${a#-out=}" ;; esac; done; echo "Plan: 1 to add" ;;
  show) if [ -f "\${@: -1}" ]; then echo '{"resource_changes":[{"address":"terraform_data.x","mode":"managed","type":"terraform_data","name":"x","change":{"actions":["create"],"before":null,"after":{"input":"1"},"after_unknown":{}}}]}'; else echo '{"values":{}}'; fi ;;
  apply) echo applied >> "$LOG"; echo "Apply complete! Resources: 1 added, 0 changed, 0 destroyed." ;;
  output) echo "{}" ;;
esac
exit 0
`;

const KEY = "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const SIGNERS = `alice@acme.com,slack:T1/U1 ssh-ed25519 ${KEY}\nbot@acme.com,slack:T1/B1 ssh-ed25519 ${KEY}\n`;
const SCHEMA = join(import.meta.dirname, "../../../node_modules/@intentius/chant/dist/workspace/point-answer.schema.json");

const POINTS = {
  points: {
    "prod-apply": {
      title: "Apply this wave's plans",
      question: { type: "noul", instructions: "Should these plans be applied?", criteria: { true: "Apply them.", false: "Do not apply them." } },
      inputs: { "gate.component": "the op", "gate.name": "the wave's gate", "gate.planDigest": "the plans the gate binds" },
      deciders: [{ kind: "quorum", count: 1 }],
    },
  },
};

const KIND = `export const recordKind = {
  name: "answer",
  location: { dir: ".", match: "^[a-z][a-z0-9-]*-[0-9a-f]{12}\\\\.md$" },
  format: "markdown-front-matter",
  schema: { id: "urn:intentius:chant:point-answer:1", path: "answer.schema.json" },
  idField: "id",
  stateField: "state",
  states: ["escalated", "proposed", "answered"],
  closedStates: ["answered"],
  constrains: { field: "constrains" },
  source: { field: "source" },
  answers: { points: "../decisions/points.json" },
};
`;

const ID = ["-c", "user.name=t", "-c", "user.email=t@t"];

/** A repo whose workspace declares the point, pushed to a bare origin, and a checkout of it as the wave's job has. */
function repo(): { dir: string; origin: string; job: string } {
  const dir = tmp("tg-point-");
  const origin = join(dir, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const job = join(dir, "job");
  git(dir, "init", "-q", "-b", "main", job);
  write(job, {
    "terragucci.yml": "binary: tofu\ngate: always\napply:\n  point: prod-apply\n",
    "chant.workspace.json": JSON.stringify({ name: "infra", schema: 1, members: [{ name: "envs", dir: "envs", kind: "other", because: "the Terraform roots" }], records: [{ kind: "answers/answer.kind.mjs" }] }, null, 2),
    "envs/prod/main.tf": "terraform {}\n",
    "decisions/points.json": JSON.stringify(POINTS, null, 2),
    "answers/answer.kind.mjs": KIND,
    "answers/answer.schema.json": readFileSync(SCHEMA, "utf-8"),
    ".chant/allowed_signers": SIGNERS,
    ".chant/trust.json": JSON.stringify({ schema: 1, roles: { agent: ["bot@acme.com"] } }),
  });
  git(job, "add", "-A");
  git(job, ...ID, "commit", "-q", "-m", "main");
  // The commit applied: its base, the commit before, holds the files. A first commit's base is the empty tree.
  git(job, ...ID, "commit", "-q", "--allow-empty", "-m", "head");
  git(job, "remote", "add", "origin", origin);
  git(job, "push", "-q", "origin", "main");
  return { dir, origin, job };
}

/** Wave 1 of the repo's one root, as the pipeline's job runs it, with its outcome written to `outcome`. */
const wave = (job: string, bin: string, outcome: string) =>
  applyWave(job, { wave: 1, layers: [["envs/prod"]], binary: bin, gate: "always", env: { ...process.env, CI: "true", TG_OUTCOME_JSON: outcome, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

const RELAY_KEY = "relay-key-for-tests";
/** A click on chant's Approve button for wave 1's plans, signed with the relay key as notify signs it. */
const click = (user: string, plan: string) => ({
  app: "slack" as const,
  chatUser: user,
  display: user,
  action: "approve" as const,
  token: relayToken(RELAY_KEY, { id: "e1", source: "terragucci", at: new Date().toISOString(), gate: "wave-1", digest: plan }),
});

const chantJson = (cwd: string, ...args: string[]): any => {
  let out: string;
  try {
    out = execFileSync(chantCommand({ from: [cwd] }), args, { cwd, encoding: "utf-8", env: { ...process.env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    out = String((e as { stdout?: string }).stdout ?? "");
  }
  return JSON.parse(out);
};

describe("a wave gate that asks a decision point, answered from chat", () => {
  it("waits on a question held on chant/lifecycle, takes a chat approval as the answer, and passes on it; an agent's approval does not count", async () => {
    const { dir, origin, job } = repo();
    const env = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
    Object.assign(process.env, env);
    const bin = join(dir, "tofu");
    writeFileSync(bin, TOFU);
    chmodSync(bin, 0o755);
    const log = join(dir, "apply.log");
    vi.stubEnv("LOG", log);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const outcome = join(dir, "outcome.json");

    // The wave asks, and waits on the open question chant records on the ledger.
    expect(await wave(job, bin, outcome)).toBe(EXIT.waiting);
    const ledger = readLedger(job);
    expect(ledger.pending).toHaveLength(1);
    const pending = ledger.pending[0]!;
    const D = pending.planDigest!;
    expect(pending).toMatchObject({ op: "tf-apply", gate: "wave-1", neverOverMcp: true, commit: git(job, "rev-parse", "HEAD").trim(), members: [{ member: "envs/prod", planDigest: expect.any(String) }], answer: { point: "prod-apply" } });
    const id = pending.answer!.id;
    expect(JSON.parse(readFileSync(outcome, "utf-8"))).toMatchObject({ status: "waiting", exit: 3, approve_command: `chant workspace points answer ${id} --answer true --by <name>` });
    expect(existsSync(log)).toBe(false);
    // The question is on chant/lifecycle, not in the job's tree.
    expect(git(dir, "--git-dir", origin, "ls-tree", "-r", "--name-only", "chant/lifecycle")).toContain(`${id}.md`);

    // An answer over MCP or ACP is refused: the wave's pending fact says neverOverMcp.
    git(job, "fetch", "-q", "origin", "chant/lifecycle:chant/lifecycle");
    const answerTool = createWorkspaceTools({ cwd: job }).find((t) => t.definition.name === "points-answer")!;
    for (const channel of ["mcp", "acp"] as const) {
      setGateOrigin(channel);
      try {
        const r = (await answerTool.handler({ id, answer: true, by: ["alice@acme.com"] }, {} as never)) as { error?: { code: string } };
        expect(r.error?.code).toBe("answer-never-over-mcp");
      } finally {
        resetGateOrigin();
      }
    }

    // chant's relay, in its own checkout of the default branch, as `terragucci notify relay` runs it: an agent's click does not answer the question.
    const relay = await checkedOut(origin);
    const deps = checkoutRelayDeps(relay, "terragucci-relay");
    const here = process.cwd();
    process.chdir(relay);
    let bot, alice;
    try {
      bot = await decideRelayClick(click("slack:T1/B1", D), { key: RELAY_KEY }, deps);
      // A person's click answers it, relayed by the relay.
      alice = await decideRelayClick(click("slack:T1/U1", D), { key: RELAY_KEY }, deps);
    } finally {
      process.chdir(here);
    }
    expect(bot.ok).toBe(false);
    expect(bot.text).toContain("quorum-not-met");
    expect(alice).toMatchObject({ ok: true });

    // The answer record shows in chant workspace records, read from a fresh clone, which fetches chant/lifecycle itself.
    const reader = join(dir, "reader");
    git(dir, "clone", "-q", origin, reader);
    const records = chantJson(reader, "workspace", "records", "--json");
    const listed = records.kinds.flatMap((k: { records: { id: string }[] }) => k.records).find((r: { id: string }) => r.id === id);
    expect(listed).toMatchObject({ id, state: "answered", ledger: expect.stringMatching(/^chant\/lifecycle:/) });
    const points = chantJson(reader, "workspace", "points", "--json");
    expect(points.questions.find((q: { id: string }) => q.id === id)).toMatchObject({ state: "answered", answer: true, answeredBy: ["alice@acme.com"], relayedBy: "terragucci-relay", subject: "gate:tf-apply/wave-1" });

    // chant's resume, in the job's checkout, sees the answer pass the gate and resumes wave 1.
    const ledgerNow = readLedger(job);
    const questions = await pointQuestions(job, ledgerNow);
    expect(questions?.get(id)).toMatchObject({ state: "answered", answer: true });
    const resumes = planGateResumes({ op: "tf-apply", pending: ledgerNow.pending as never, resolutions: ledgerNow.resolutions as never, applied: (ledgerNow.applied ?? []) as never, finished: (ledgerNow.finished ?? []) as never, now: new Date().toISOString(), ...(questions ? { questions } : {}) }).filter((c) => c.resumable);
    expect(resumes).toMatchObject([{ gate: "wave-1", planDigest: D, approvedBy: "alice@acme.com" }]);

    // The wave's next run passes on the answer, records the resolution that cites it once, and applies.
    expect(await wave(job, bin, outcome)).toBe(EXIT.applied);
    expect(readFileSync(log, "utf-8")).toContain("applied");
    const after = readLedger(job);
    expect(after.resolutions).toMatchObject([{ gate: "wave-1", resolvedBy: "alice@acme.com", planDigest: D, answer: { id, answer: true, answeredBy: ["alice@acme.com"] } }]);
    expect(await wave(job, bin, outcome)).toBe(EXIT.applied);
    expect(readLedger(job).resolutions).toHaveLength(1);
  }, 180_000);
});
