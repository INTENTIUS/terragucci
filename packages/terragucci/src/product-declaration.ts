/**
 * terragucci against chant's product contract (`@intentius/chant/product/contract`,
 * chant#5708): how terragucci stands on each capability, and the adapter the
 * conformance suite runs terragucci through (test/conformance.test.ts). The CLI
 * does not import this module.
 *
 * A capability is supported, refused with the reason, or a gap naming the
 * issue that tracks it. A gap whose check starts to pass fails the suite, so
 * the entry goes with the change that closes it. For a choice that waits on a
 * ruling the suite holds terragucci to today's value.
 *
 * `render` runs `terragucci init` in a repository with two roots. Job names and
 * files are read from what it writes, statuses from the commands the jobs run,
 * and a job's credential from the role its block names.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { planIdentityJobName } from "@intentius/chant/ci-identity-handover";
import { jobBlocks } from "@intentius/chant/ci-own-jobs";
import { productStatusContext, resolveProductWords, type CiProductStage } from "@intentius/chant/ci-product";
import { supported, type JobIdentity, type ProductCliResult, type ProductDeclaration, type ProductScenario, type RenderedProduct, type Support } from "@intentius/chant/product/contract";
import { configSupport } from "@intentius/chant/product/conformance";
import { agentCommentInput } from "./agent-comment";
import { quorumOf } from "./approval";
import { commitWords, TERRAGUCCI_WORDS } from "./ci-words";
import { main } from "./cli";
import { CHANT_EXIT } from "@intentius/chant/exit-codes";
import { applyWhenOf, BUILT_IN, defaultApprovalOf, EPHEMERAL_TTL, LOCKS, MERGE_APPROVALS, PROMOTE_APPROVALS, RESPONSES, responseTo, type ForgeName, type RespondEvent } from "./config";
import { configSchema } from "./config-schema";
import { envelope } from "./envelope";
import { CHANT_DRIFT_EXIT } from "./render-chant-drift";
import { reviewInput } from "./review-agent";
import { templatesSettings } from "./templates";

const SRC = dirname(fileURLToPath(import.meta.url));

/** terragucci's words with the comment commands a terragucci pipeline answers: `action`, and `fmt` under respond.commit, too. */
const WORDS = { ...TERRAGUCCI_WORDS, commands: { ...commitWords().commands, action: "action" as const } };

const SUPPORT: Readonly<Record<string, Support>> = {
  ...supported(
    "stage.plan", "stage.apply", "stage.check", "stage.drift", "stage.apply on-merge", "stage.apply before-merge", "stage.apply release", "stage.apply on a runtime", "stage.apply before-merge on a runtime",
    "stage.approval coverage", "stage.merge approval coverage", "stage.approval source with rules", "stage.drift issue per", "stage.wave order",
  ),
  ...supported("stage.release plans", "stage.release targets"),
  ...supported(
    "command.init", "command.init --forge", "command.init --gate", "command.init --dry-run", "command.init --no-bucket-check",
    // `config identities` narrows to one environment with the shared --env. --project is terragucci's own flag beside it: it names the project of a control repository's terragucci.yml, a file plywood has no kind of.
    "command.config check", "command.config check --config", "command.config identities", "command.config identities --config", "command.config identities narrow", "command.config identities project",
    "command.forge check", "command.forge check --forge", "command.forge check --repo", "command.forge check --default-branch", "command.forge check --require-clouds",
    "command.approve", "command.approve --plan", "command.approve ephemeral",
    "command.override", "command.override --rule", "command.override --reason",
    "command.reject", "command.reject --plan", "command.reject --reason",
    "command.pause", "command.pause --reason", "command.resume", "command.resume --reason",
    "command.promote", "command.promote --to", "command.promote --release", "command.promote --from", "command.promote --allow-skip", "command.promote --urgent", "command.promote --reason",
    "command.rollback", "command.rollback --release", "command.action",
    "command.estate", "command.estate bucket",
    "command.view", "command.view --export", "command.view --port", "command.view --no-open",
    "command.mcp", "command.mcp --propose",
    "command.plan", "command.apply", "command.apply --wave", "command.drift", "command.write ci",
    "command.import", "command.state export", "command.state export --out", "command.state unlock", "command.guard", "command.guard install",
    "command.query", "command.query --where", "command.query --since", "command.query --at", "command.query --sql", "command.query --config",
    "command.audit", "command.audit --since", "command.audit --where", "command.audit record", "command.audit record --check", "command.audit record --bucket",
  ),
  ...supported(
    "command.check", "command.check --base", "command.notify relay", "command.control init", "command.control init --forge",
    "command.control put", "command.control put settings", "command.control import", "command.control retire", "command.control list",
    "command.control reconcile", "command.control reconcile write",
    "command.config identities --default-branch", "command.forge check --config",
  ),
  // Delivery: modules and templates other repositories use, and a version moved across many roots.
  ...supported(
    "command.publish", "command.publish --dry-run",
    "command.packages", "command.packages --registry", "command.packages deprecate", "command.packages deprecate --reason", "command.packages deprecate --use",
    "command.packages yank", "command.packages yank --reason", "command.packages yank --use", "command.packages restore", "command.packages consumers", "command.packages consumers --check",
    "command.templates", "command.templates --registry", "command.templates apps", "command.templates apps --template",
    "command.request", "command.request --name", "command.request --app", "command.request --version", "command.request --input", "command.request --dry-run",
    "command.rollout", "command.rollout --from", "command.rollout write", "command.rollout --provider",
    "command.registry edge", "command.image recipe",
    "config.packages publish", "config.packages attest", "config.packages require", "config.registry protocol", "config.provider mirror", "config.unit versions",
  ),

  ...configSupport("terragucci"),
  ...supported("config.image.base", "config.identity roles", "config.review instructions", "config.lookup"),
  ...supported("config.promote.approval", "config.release.first", "config.environments.<name>.targets.<member>"),
  ...supported("config.cost.format", "config.cost.currency"),
  ...supported("config.labels.<label>", "stage.promote on a runtime"),
  ...supported("config.rollouts.repositories", "config.rollouts.canary"),
  ...supported("config.apply.merge_method"),
  ...supported("config.risk.questions"),
  ...supported("config.approval_rules.<rule>.all", "config.approval_rules.<rule>.any", "config.telemetry.endpoint"),
  ...supported("config.apply.approval"),
  "config.locks.grain": { refused: "a Terraform state locks as a whole, so one lock covers a root" },
  "config.forges": { refused: "one repository has one forge, which `forge` names or the origin remote settles" },

  ...supported(
    "verb.noun", "verb.approve line", "verb.override line", "verb.reject line",
    "verb.comment plan", "verb.comment apply", "verb.comment lock", "verb.comment unlock", "verb.comment agent", "verb.comment action", "verb.comment commit", "verb.wave label",
  ),
  "verb.comment reject": { supported: true, except: { gitlab: "a merge request note is answered with the `terragucci reject` line, which records the rejection from a checkout" } },

  ...supported("forge.github", "forge.gitlab", "forge.forgejo"),
  ...supported("artifact.github workflow", "artifact.forgejo workflow", "artifact.gitlab pipeline", "artifact.stage graph", "artifact.agent guard"),
  ...supported("exit.table", "exit.help", "exit.usage", "exit.no arguments", "exit.drift", "exit.guard"),
  ...supported("json.command", "json.schema", "json.status", "json.results", "json.error", "json.exit code", "json.ok", "json.status of 0"),
  ...supported("job.plan", "job.plan note", "job.replan", "job.replan note"),
  ...supported("status.plan", "status.apply", "status.approval", "status.lock"),
  ...supported("credential.plan", "credential.plan before merge", "credential.plan note", "credential.apply", "credential.drift", "credential.ephemeral"),
};

/** The roles the rendered pipelines name, by the stage that takes them. */
const PLAN_ROLE = "arn:aws:iam::111111111111:role/conformance-plan";
const APPLY_ROLE = "arn:aws:iam::111111111111:role/conformance-apply";

/** One command line, run in process from `cwd`. */
async function run(argv: string[], cwd: string): Promise<ProductCliResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const was = { cwd: process.cwd(), log: console.log, error: console.error };
  process.chdir(cwd);
  console.log = (...a: unknown[]) => void stdout.push(a.join(" "));
  console.error = (...a: unknown[]) => void stderr.push(a.join(" "));
  try {
    const code = await main(argv);
    return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  } finally {
    Object.assign(console, { log: was.log, error: was.error });
    process.chdir(was.cwd);
  }
}

/** The files under `root`, by their path from it. */
function filesUnder(root: string, dir = root): Record<string, string> {
  return Object.assign({}, ...readdirSync(dir).filter((f) => f !== ".git").map((f) => {
    const path = join(dir, f);
    return statSync(path).isDirectory() ? filesUnder(root, path) : { [relative(root, path)]: readFileSync(path, "utf8") };
  })) as Record<string, string>;
}

/** A scenario's config in terragucci.yml's spelling, with the roots each environment and each pull request's copy holds. */
function terragucciConfig(forge: ForgeName, scenario: ProductScenario): Record<string, unknown> {
  const { environments, ephemeral, apply: chosen, ...rest } = structuredClone(scenario.config) as Record<string, Record<string, unknown> | undefined>;
  // A scenario on a machine names the runtime that starts it, which terragucci.yml spells apply.runtime.
  const apply = scenario.host ? { ...chosen, runtime: { on: scenario.host } } : chosen;
  // A scenario that promotes and applies on a merge says so, since promotion alone means release. A release takes the approval the scenario chose.
  const merges = rest.promotion !== undefined && scenario.applyMode === "on-merge" && apply === undefined;
  const approval = scenario.applyMode === "release" ? scenario.rulings["stage.approval coverage"] : undefined;
  // A merge's scenario that chose the waves one approval covers.
  const covers = scenario.rulings["stage.merge approval coverage"];
  const onSchedule = scenario.applyMode === "before-merge" && forge === "gitlab";
  return {
    forge,
    identity: { plan_role: PLAN_ROLE, apply_role: APPLY_ROLE },
    ...rest,
    // A merge request note starts no pipeline, so GitLab reads `/terragucci apply` on a schedule, which merges with a token.
    ...(onSchedule ? { comments: "*/5 * * * *", apply: { ...apply, merge_token_env: "MERGE_TOKEN" } } : apply ? { apply } : merges ? { apply: { when: "merge" } } : {}),
    ...(covers !== undefined ? { apply: { ...apply, when: "merge", approval: covers } } : {}),
    ...(approval !== undefined ? { promote: { ...rest.promote, approval } } : {}),
    ...(environments ? { environments: Object.fromEntries(Object.entries(environments).map(([name, e]) => [name, { roots: [name], ...(e as object) }])) } : {}),
    ...(ephemeral ? { ephemeral: { roots: ["dev"], ...ephemeral } } : {}),
  };
}

/** The stage whose status each command posts, as the generated jobs run them. */
const POSTS: ReadonlyArray<readonly [RegExp, CiProductStage]> = [
  [/ components pr-post .*--context terragucci\/plan\b/, "plan"],
  [/ --apply-status terragucci\/apply\b/, "apply"],
  [/ terragucci approval-status /, "approval"],
  [/ terragucci pr-lock /, "lock"],
];

/** The cloud identity a job's block names. */
const identityOf = (block: string): JobIdentity => (block.includes(APPLY_ROLE) ? "apply" : block.includes(PLAN_ROLE) ? "plan" : "none");

/** What a pull request's copy is made with: `plan-then-apply` when one job plans it with the plan identity, another with none reads the approval, and the job that applies it waits for that one. */
function ephemeralHeld(held: (name: RegExp) => JobIdentity | undefined): JobIdentity | undefined {
  const up = held(/^ephemeral$/);
  return up === "apply" && held(/^ephemeral-plan$/) === "plan" && held(/^ephemeral-check$/) === "none" ? "plan-then-apply" : up;
}

/** A job's block with the scripts it runs from `.chant/`: the drift job logs in inside one. */
const withScripts = (block: string, files: Record<string, string>): string =>
  [block, ...Object.entries(files).filter(([f]) => f.endsWith(".sh") && block.includes(f)).map(([, text]) => text)].join("\n");

async function render(forge: ForgeName, scenario: ProductScenario): Promise<RenderedProduct> {
  const root = mkdtempSync(join(tmpdir(), "terragucci-conformance-"));
  for (const env of ["dev", "prod"]) {
    mkdirSync(join(root, env));
    writeFileSync(join(root, env, "main.tf"), `terraform {\n  backend "s3" {\n    bucket = "state"\n    key    = "${env}.tfstate"\n  }\n}\n`);
  }
  writeFileSync(join(root, "terragucci.yml"), JSON.stringify(terragucciConfig(forge, scenario)));
  const r = await run(["init", "--binary", "tofu", "--no-bucket-check"], root);
  if (r.code !== 0) throw new Error(`terragucci init exits ${r.code}: ${r.stderr}`);
  const files = filesUnder(root);
  const jobs = new Map(Object.entries(files).filter(([f]) => /^\.(github|forgejo)\/workflows\/|^\.gitlab\/|gitlab-ci\.yml$/.test(f)).flatMap(([, text]) => [...jobBlocks(text, forge)]).map(([job, block]) => [job, withScripts(block, files)]));
  const words = resolveProductWords(WORDS);
  const all = [...jobs.values()].join("\n");
  const held = (name: RegExp): JobIdentity | undefined => {
    const found = [...jobs].find(([job]) => name.test(job));
    if (found === undefined) return undefined;
    // On Forgejo a job that runs a pull request's code holds the identity its `<job>-identity` job traded for (./cloud-login.ts splitIdentity).
    const traded = forge === "forgejo" ? jobs.get(planIdentityJobName(found[0])) : undefined;
    return identityOf([found[1], traded ?? ""].join("\n"));
  };
  const credentials = { plan: held(/^plan$/), "before-merge-plan": held(/^apply-wave-1-plan$/), "plan-note": held(/^plan-note$/), apply: held(!scenario.host ? /^apply-wave-1$/ : scenario.applyMode === "release" ? /^promote-.*-share-1$/ : /^apply-wave-1-share-1$/), drift: held(/drift/), ephemeral: ephemeralHeld(held) };
  return {
    jobs: [...jobs.keys()],
    statuses: POSTS.filter(([line]) => line.test(all)).map(([, stage]) => productStatusContext(words, stage)),
    files,
    credentials: Object.fromEntries(Object.entries(credentials).filter(([, v]) => v !== undefined)),
  };
}

/** An approval rule and a review agent terragucci.yml says nothing more about. */
const [RULE] = quorumOf([{ roots: ["*"] }]) as [{ count?: number; notAuthor?: boolean }];
const REVIEW = reviewInput({ review: { agent: true } })!;

export const declaration: ProductDeclaration = {
  product: "terragucci",
  words: WORDS,
  support: SUPPORT,
  configSchema: configSchema(),
  defaults: (config) => ({
    gate: BUILT_IN.gate,
    approval: defaultApprovalOf(config),
    "approval_rules.<rule>.count": RULE.count,
    "approval_rules.<rule>.not_author": RULE.notAuthor ?? false,
    // Release where `promotion` orders the environments, else the merge.
    "apply.when": applyWhenOf(config),
    // Each wave's gate decides its own plan when `promote.approval` is unset (chant's `promoteApprovalOf`).
    "promote.approval": "per-wave",
    "apply.merge": "manual",
    "locks.when": LOCKS[0],
    "policy.engine": "conftest",
    ...Object.fromEntries((Object.keys(RESPONSES) as RespondEvent[]).map((e) => [`respond.${e}`, responseTo({}, e)])),
    "respond.commit": false,
    "ephemeral.ttl": EPHEMERAL_TTL,
    "review.key_secret": REVIEW.keySecret,
    "review.timeout": REVIEW.timeout,
    "agent.key_secret": agentCommentInput({ agent: { token_env: "AGENT_TOKEN", comment: true } })?.keySecret,
    "templates.apps": templatesSettings({}).apps,
    "templates.require": templatesSettings({}).require,
    // Choices no key sets.
    "stage.approval source with rules": defaultApprovalOf({ approval_rules: [{ roots: ["*"] }] }),
    "stage.drift issue per": "target",
    "stage.wave order": "environment",
    "command.query": "table",
    "command.audit": "reads",
    "command.audit record": "writes",
    "config.review instructions": REVIEW.instructions,
    "config.lookup": "repository",
    "artifact.agent guard": ".claude/settings.json",
    "exit.drift": CHANT_DRIFT_EXIT,
    "exit.guard": CHANT_EXIT.failed,
    "json.status of 0": envelope("config check", 0, {}).status,
  }),
  // promote.approval and apply.approval select another than their default, per-wave, which the words carry for a merge (./ci-words.ts `approval`).
  choices: { "stage.approval coverage": PROMOTE_APPROVALS, "stage.merge approval coverage": MERGE_APPROVALS },
  cli: (argv, { cwd }) => run(argv, cwd),
  render: (forge, scenario) => render(forge as ForgeName, scenario),
  manifests: [join(SRC, "../../../package.json"), join(SRC, "../package.json")],
  sourceDir: SRC,
};
